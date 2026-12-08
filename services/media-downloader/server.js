// Broadcast Ledger: media downloader service.
//
// A small standalone HTTP service that wraps yt-dlp. It runs as its own
// Railway service so a breakage on Instagram/TikTok/X/YouTube (or a crash
// here) never takes the broadcaster down with it.
//
//   POST   /jobs               { url }  -> 202 { job }
//   GET    /jobs/:id                    -> { job }
//   GET    /jobs/:id/files/:name        -> file bytes
//   DELETE /jobs/:id                    -> removes the job and its files
//   GET    /health                      -> { ok, ytdlp }
//
// Every route except /health requires `Authorization: Bearer $DOWNLOADER_API_KEY`
// when that variable is set.

const express = require('express');
const { spawn, execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const API_KEY = process.env.DOWNLOADER_API_KEY || '';
const YTDLP = process.env.YTDLP_BIN || 'yt-dlp';
const MEDIA_DIR = process.env.MEDIA_DIR || (fs.existsSync('/data') ? '/data/downloads' : path.join(__dirname, 'downloads'));
// Telegram bots can upload at most 50 MB per file, so bigger files are useless downstream.
const MAX_FILESIZE = process.env.MAX_FILESIZE || '50M';
const MAX_ITEMS = parseInt(process.env.MAX_ITEMS || '10', 10); // carousel / playlist cap
const JOB_TIMEOUT_MS = parseInt(process.env.JOB_TIMEOUT_SEC || '600', 10) * 1000;
const FILE_TTL_MS = parseInt(process.env.FILE_TTL_HOURS || '24', 10) * 3600 * 1000;
const CONCURRENCY = parseInt(process.env.CONCURRENCY || '2', 10);
// Comma-separated host list, or "*" for any host yt-dlp supports.
const ALLOWED_HOSTS = (process.env.ALLOWED_HOSTS || 'instagram.com,tiktok.com,x.com,twitter.com,youtube.com,youtu.be')
  .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);

// Instagram and X often need a logged-in session. Paste a Netscape-format
// cookies.txt into YTDLP_COOKIES (or YTDLP_COOKIES_B64) to supply one.
let COOKIES_FILE = process.env.YTDLP_COOKIES_FILE || '';
const cookieText = process.env.YTDLP_COOKIES
  || (process.env.YTDLP_COOKIES_B64 ? Buffer.from(process.env.YTDLP_COOKIES_B64, 'base64').toString('utf8') : '');
if (!COOKIES_FILE && cookieText) {
  COOKIES_FILE = path.join(os.tmpdir(), 'ytdlp-cookies.txt');
  fs.writeFileSync(COOKIES_FILE, cookieText, { mode: 0o600 });
}

fs.mkdirSync(MEDIA_DIR, { recursive: true });

const PLATFORMS = [
  ['instagram', ['instagram.com']],
  ['tiktok', ['tiktok.com']],
  ['x', ['x.com', 'twitter.com']],
  ['youtube', ['youtube.com', 'youtu.be']],
];

function hostMatches(host, domain) {
  return host === domain || host.endsWith('.' + domain);
}

function detectPlatform(host) {
  for (const [name, domains] of PLATFORMS) if (domains.some(d => hostMatches(host, d))) return name;
  return 'other';
}

function parseUrl(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { return { error: 'Invalid URL' }; }
  if (!['http:', 'https:'].includes(u.protocol)) return { error: 'Only http(s) URLs are supported' };
  const host = u.hostname.toLowerCase();
  if (!ALLOWED_HOSTS.includes('*') && !ALLOWED_HOSTS.some(d => hostMatches(host, d))) {
    return { error: 'Host not allowed: ' + host };
  }
  return { url: u.toString(), platform: detectPlatform(host) };
}

const MIME = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mkv': 'video/x-matroska',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif',
  '.m4a': 'audio/mp4', '.mp3': 'audio/mpeg', '.opus': 'audio/ogg', '.ogg': 'audio/ogg', '.aac': 'audio/aac',
};
const mimeOf = name => MIME[path.extname(name).toLowerCase()] || 'application/octet-stream';

// ---- Job store (in memory, files on disk) ----
const jobs = new Map();
const queue = [];
let running = 0;

function publicJob(j) {
  const { proc, dir, ...rest } = j;
  return rest;
}

function createJob(url, platform) {
  const id = crypto.randomBytes(8).toString('hex');
  const job = {
    id, url, platform, status: 'queued', error: null,
    title: '', caption: '', uploader: '', files: [],
    createdAt: new Date().toISOString(), finishedAt: null,
    dir: path.join(MEDIA_DIR, id),
  };
  jobs.set(id, job);
  queue.push(job);
  pump();
  return job;
}

function pump() {
  while (running < CONCURRENCY && queue.length) {
    const job = queue.shift();
    running++;
    runJob(job).finally(() => { running--; pump(); });
  }
}

function runJob(job) {
  return new Promise(resolve => {
    job.status = 'running';
    fs.mkdirSync(job.dir, { recursive: true });
    const args = [
      '--no-playlist', '--playlist-end', String(MAX_ITEMS),
      '--no-progress', '--no-warnings', '--restrict-filenames', '--no-mtime',
      '-f', 'bv*[ext=mp4][vcodec^=avc1]+ba[ext=m4a]/b[ext=mp4]/bv*+ba/b',
      '--merge-output-format', 'mp4',
      '--max-filesize', MAX_FILESIZE,
      '--write-info-json',
      '-P', job.dir,
      '-o', '%(id)s_%(autonumber)s.%(ext)s',
    ];
    if (COOKIES_FILE) args.push('--cookies', COOKIES_FILE);
    args.push('--', job.url);

    let stderr = '';
    const proc = spawn(YTDLP, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    job.proc = proc;
    const timer = setTimeout(() => { stderr += '\nTimed out'; proc.kill('SIGKILL'); }, JOB_TIMEOUT_MS);
    proc.stderr.on('data', d => { stderr = (stderr + d).slice(-4000); });
    proc.on('error', err => { stderr += '\n' + err.message; });
    proc.on('close', code => {
      clearTimeout(timer);
      delete job.proc;
      try { collect(job); } catch (e) { stderr += '\n' + e.message; }
      if (job.files.length) {
        job.status = 'done';
      } else {
        job.status = 'error';
        const lines = stderr.trim().split('\n').filter(l => /error/i.test(l));
        job.error = (lines.pop() || stderr.trim().split('\n').pop() || ('yt-dlp exited with code ' + code)).slice(0, 300);
      }
      job.finishedAt = new Date().toISOString();
      console.log('[job]', job.id, job.platform, job.status, job.files.length + ' file(s)', job.error || '');
      resolve();
    });
  });
}

function collect(job) {
  const names = fs.readdirSync(job.dir);
  for (const n of names.filter(n => n.endsWith('.info.json'))) {
    try {
      const info = JSON.parse(fs.readFileSync(path.join(job.dir, n), 'utf8'));
      if (info._type === 'playlist' && job.title) continue;
      job.title = job.title || info.title || info.fulltitle || '';
      job.caption = job.caption || info.description || '';
      job.uploader = job.uploader || info.uploader || info.channel || info.uploader_id || '';
    } catch {}
  }
  job.files = names
    .filter(n => !n.endsWith('.json') && !n.endsWith('.part') && !n.endsWith('.ytdl') && !n.startsWith('.'))
    .sort()
    .map(n => ({ name: n, size: fs.statSync(path.join(job.dir, n)).size, mimetype: mimeOf(n) }));
}

function removeJob(job) {
  if (job.proc) job.proc.kill('SIGKILL');
  const qi = queue.indexOf(job);
  if (qi >= 0) queue.splice(qi, 1);
  fs.rmSync(job.dir, { recursive: true, force: true });
  jobs.delete(job.id);
}

// Expire old jobs, and sweep directories left over from a previous process.
setInterval(() => {
  const cutoff = Date.now() - FILE_TTL_MS;
  for (const job of jobs.values()) {
    if (job.finishedAt && Date.parse(job.finishedAt) < cutoff) removeJob(job);
  }
  for (const d of fs.readdirSync(MEDIA_DIR)) {
    if (jobs.has(d)) continue;
    const p = path.join(MEDIA_DIR, d);
    try { if (fs.statSync(p).mtimeMs < cutoff) fs.rmSync(p, { recursive: true, force: true }); } catch {}
  }
}, 15 * 60 * 1000).unref();

// ---- HTTP ----
const app = express();
app.use(express.json({ limit: '16kb' }));

app.get('/health', (req, res) => {
  execFile(YTDLP, ['--version'], { timeout: 10000 }, (err, stdout) => {
    res.status(err ? 503 : 200).json({ ok: !err, ytdlp: err ? null : stdout.trim(), queued: queue.length, running });
  });
});

app.use((req, res, next) => {
  if (!API_KEY) return next();
  const got = Buffer.from(req.get('authorization') || '');
  const want = Buffer.from('Bearer ' + API_KEY);
  if (got.length === want.length && crypto.timingSafeEqual(got, want)) return next();
  res.status(401).json({ error: 'Unauthorized' });
});

app.post('/jobs', (req, res) => {
  const parsed = parseUrl(req.body && req.body.url);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  const job = createJob(parsed.url, parsed.platform);
  res.status(202).json({ job: publicJob(job) });
});

app.get('/jobs/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Not found' });
  res.json({ job: publicJob(job) });
});

app.get('/jobs/:id/files/:name', (req, res) => {
  const job = jobs.get(req.params.id);
  const file = job && job.files.find(f => f.name === req.params.name);
  if (!file) return res.status(404).json({ error: 'Not found' });
  res.type(file.mimetype);
  res.sendFile(path.join(job.dir, file.name));
});

app.delete('/jobs/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (job) removeJob(job);
  res.json({ ok: true });
});

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log('Media downloader on port ' + PORT + ', storing in ' + MEDIA_DIR);
  if (!API_KEY) console.warn('WARNING: DOWNLOADER_API_KEY is not set; the API is open to anyone who can reach it.');
});
