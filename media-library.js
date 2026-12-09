// Broadcast Ledger: media library.
//
// Sends links to the separate media-downloader service, copies the finished
// files into this app's own volume, and broadcasts them to Telegram.
// If the downloader is down or not configured, only these routes are
// affected; text/photo broadcasting keeps working.

const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const POLL_MS = 3000;
const POLL_LIMIT_MS = 15 * 60 * 1000;
const PHOTO_MAX = 10 * 1024 * 1024; // Telegram sendPhoto limit; larger images go as documents

module.exports = function mediaLibrary({ stateDir, downloaderUrl, downloaderKey }) {
  const router = express.Router();
  const LIB_DIR = path.join(stateDir, 'media');
  const INDEX = path.join(LIB_DIR, 'library.json');
  const BASE = (downloaderUrl || '').replace(/\/+$/, '');
  fs.mkdirSync(LIB_DIR, { recursive: true });

  let items = [];
  try { items = JSON.parse(fs.readFileSync(INDEX, 'utf8')); } catch {}
  const save = () => fs.writeFileSync(INDEX, JSON.stringify(items, null, 1), 'utf8');
  const find = id => items.find(i => i.id === id);

  async function dl(method, p, body) {
    if (!BASE) throw new Error('MEDIA_DOWNLOADER_URL is not configured');
    const headers = {};
    if (downloaderKey) headers.Authorization = 'Bearer ' + downloaderKey;
    if (body) headers['Content-Type'] = 'application/json';
    const r = await fetch(BASE + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
    return r;
  }

  async function dlJson(method, p, body) {
    const r = await dl(method, p, body);
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || ('Downloader HTTP ' + r.status));
    return d;
  }

  // Wait for the remote job, then copy its files into the library.
  async function follow(item) {
    const started = Date.now();
    try {
      let job;
      for (;;) {
        await new Promise(r => setTimeout(r, POLL_MS));
        ({ job } = await dlJson('GET', '/jobs/' + item.jobId));
        if (job.status === 'done' || job.status === 'error') break;
        if (Date.now() - started > POLL_LIMIT_MS) throw new Error('Download timed out');
      }
      if (job.status === 'error') throw new Error(job.error || 'Download failed');

      const dir = path.join(LIB_DIR, item.id);
      fs.mkdirSync(dir, { recursive: true });
      const files = [];
      for (const f of job.files) {
        const r = await dl('GET', '/jobs/' + job.id + '/files/' + encodeURIComponent(f.name));
        if (!r.ok) throw new Error('Could not fetch ' + f.name);
        const name = path.basename(f.name);
        fs.writeFileSync(path.join(dir, name), Buffer.from(await r.arrayBuffer()));
        files.push({ name, size: f.size, mimetype: f.mimetype });
      }
      Object.assign(item, {
        status: 'ready', files,
        title: job.title, caption: job.caption, uploader: job.uploader,
      });
    } catch (e) {
      item.status = 'error';
      item.error = e.message;
    }
    dl('DELETE', '/jobs/' + item.jobId).catch(() => {});
    delete item.jobId;
    save();
  }

  // Downloads interrupted by a restart can't be resumed reliably; mark them failed.
  for (const it of items) if (it.status === 'downloading') { it.status = 'error'; it.error = 'Interrupted by restart'; }
  save();

  router.get('/health', async (req, res) => {
    if (!BASE) return res.json({ ok: false, configured: false });
    try {
      const r = await dl('GET', '/health');
      res.json({ configured: true, ...(await r.json()) });
    } catch (e) { res.json({ ok: false, configured: true, error: e.message }); }
  });

  router.get('/', (req, res) => res.json({ items }));

  router.post('/import', async (req, res) => {
    const url = String((req.body && req.body.url) || '').trim();
    if (!url) return res.status(400).json({ error: 'Missing url' });
    try {
      const { job } = await dlJson('POST', '/jobs', { url });
      const item = {
        id: crypto.randomBytes(6).toString('hex'), jobId: job.id,
        url: job.url, platform: job.platform, status: 'downloading', error: null,
        title: '', caption: '', uploader: '', files: [], createdAt: new Date().toISOString(),
      };
      items.unshift(item);
      save();
      follow(item);
      res.status(202).json({ item });
    } catch (e) { res.status(502).json({ error: e.message }); }
  });

  router.get('/:id/files/:name', (req, res) => {
    const item = find(req.params.id);
    const file = item && item.files.find(f => f.name === req.params.name);
    if (!file) return res.status(404).json({ error: 'Not found' });
    res.type(file.mimetype);
    res.sendFile(path.join(LIB_DIR, item.id, file.name));
  });

  router.delete('/:id', (req, res) => {
    const item = find(req.params.id);
    if (item) {
      if (item.jobId) dl('DELETE', '/jobs/' + item.jobId).catch(() => {});
      fs.rmSync(path.join(LIB_DIR, item.id), { recursive: true, force: true });
      items = items.filter(i => i !== item);
      save();
    }
    res.json({ ok: true });
  });

  router.post('/:id/send', async (req, res) => {
    const { token, targets, caption } = req.body || {};
    const item = find(req.params.id);
    const list = Array.isArray(targets) ? targets.filter(t => t.chatId) : [];
    if (!item || item.status !== 'ready') return res.json({ sent: 0, total: 0, errors: ['Media not ready'] });
    if (!token) return res.json({ sent: 0, total: 0, errors: ['Missing bot token'] });
    if (!list.length) return res.json({ sent: 0, total: 0, errors: ['No targets'] });

    const parts = item.files.map(f => ({
      kind: kindOf(f),
      name: f.name, mimetype: f.mimetype,
      path: path.join(LIB_DIR, item.id, f.name),
      fileId: null,
    }));
    const text = String(caption == null ? '' : caption).slice(0, 1024);

    // Upload to the first target that accepts it, then reuse Telegram's
    // file_ids for the rest instead of re-uploading the same bytes.
    const errors = [];
    let sent = 0, rest = list;
    while (rest.length && parts.some(p => !p.fileId)) {
      const t = rest[0]; rest = rest.slice(1);
      try { await tgSendMedia(token, t, parts, text); sent++; }
      catch (e) { errors.push(e.message); }
    }
    const results = await Promise.allSettled(rest.map(t => tgSendMedia(token, t, parts, text)));
    sent += results.filter(r => r.status === 'fulfilled').length;
    errors.push(...results.filter(r => r.status === 'rejected').map(r => r.reason?.message || 'error'));

    item.broadcasts = (item.broadcasts || []).concat({ at: new Date().toISOString(), sent, total: list.length });
    save();
    res.json({ sent, total: list.length, errors });
  });

  return router;
};

function kindOf(f) {
  if (f.mimetype.startsWith('video/')) return 'video';
  if (f.mimetype === 'image/gif') return 'animation';
  if (f.mimetype.startsWith('image/')) return f.size > PHOTO_MAX ? 'document' : 'photo';
  if (f.mimetype.startsWith('audio/')) return 'audio';
  return 'document';
}

const METHOD = { photo: 'sendPhoto', video: 'sendVideo', audio: 'sendAudio', animation: 'sendAnimation', document: 'sendDocument' };

async function tgCall(token, method, form) {
  const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, { method: 'POST', body: form });
  const d = await r.json();
  if (!d.ok) throw new Error(d.description || 'Telegram error');
  return d.result;
}

function baseForm(target) {
  const form = new FormData();
  form.append('chat_id', target.chatId);
  if (target.threadId) form.append('message_thread_id', String(parseInt(target.threadId)));
  return form;
}

function attach(form, field, part) {
  if (part.fileId) return part.fileId;
  form.append(field, new Blob([fs.readFileSync(part.path)], { type: part.mimetype }), part.name);
  return 'attach://' + field;
}

function fileIdOf(msg, kind) {
  if (kind === 'photo') return msg.photo && msg.photo[msg.photo.length - 1].file_id;
  return msg[kind] && msg[kind].file_id;
}

async function tgSendMedia(token, target, parts, caption) {
  const groupable = parts.length > 1 && parts.every(p => p.kind === 'photo' || p.kind === 'video');
  if (groupable) {
    for (let i = 0; i < parts.length; i += 10) {
      const chunk = parts.slice(i, i + 10);
      const form = baseForm(target);
      const media = chunk.map((p, j) => {
        const m = { type: p.kind, media: attach(form, 'f' + j, p) };
        if (i === 0 && j === 0 && caption) m.caption = caption;
        if (p.kind === 'video') m.supports_streaming = true;
        return m;
      });
      form.append('media', JSON.stringify(media));
      const msgs = await tgCall(token, 'sendMediaGroup', form);
      msgs.forEach((msg, j) => { chunk[j].fileId = chunk[j].fileId || fileIdOf(msg, chunk[j].kind); });
    }
  } else {
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      const form = baseForm(target);
      if (p.fileId) form.append(p.kind, p.fileId);
      else form.append(p.kind, new Blob([fs.readFileSync(p.path)], { type: p.mimetype }), p.name);
      if (i === 0 && caption) form.append('caption', caption);
      if (p.kind === 'video') form.append('supports_streaming', 'true');
      const msg = await tgCall(token, METHOD[p.kind], form);
      p.fileId = p.fileId || fileIdOf(msg, p.kind);
    }
  }
  console.log('[tg media]', target.chatId, target.threadId || 'main', 'OK');
}
