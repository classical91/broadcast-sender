# Broadcast Ledger

Content acquisition, management and distribution to Telegram.

## Services

| Service | Path | What it does |
|---|---|---|
| **Broadcaster** (web app + API) | repo root (`server.js`, `index.html`) | PWA to broadcast text, photos and library media to groups of Telegram chats/topics. Owns the Media Library. |
| **Media downloader** | `services/media-downloader/` | Standalone yt-dlp wrapper for Instagram, TikTok, X and YouTube links. |

They're deployed as **separate Railway services from this one repo**. If a platform changes
something and the downloader breaks or crashes, broadcasting keeps working; only the Media
Library's "Get" button is affected.

```
link ──▶ Broadcaster /api/media/import ──▶ media-downloader (yt-dlp) 
                     ▲   copies finished files            │
                     └──────────── /data/media ◀──────────┘
Media Library ──▶ caption in composer ──▶ 📡 broadcast to enabled groups
```

Use it only for media you own or have permission to republish, and within each
platform's terms.

## Railway setup

### 1. Broadcaster (existing service)
No change to how it deploys (root directory, root `Dockerfile`). Add these variables:

| Variable | Example |
|---|---|
| `MEDIA_DOWNLOADER_URL` | `http://media-downloader.railway.internal:3001` (private networking) |
| `MEDIA_DOWNLOADER_KEY` | same value as `DOWNLOADER_API_KEY` below |

The library is stored in the existing `/data` volume under `/data/media`.

### 2. Media downloader (new service)
New service → same GitHub repo → **Settings → Root Directory: `services/media-downloader`**.
It builds from its own `Dockerfile` (Node + yt-dlp + ffmpeg). Optionally attach a volume at `/data`.

| Variable | Default | Notes |
|---|---|---|
| `DOWNLOADER_API_KEY` | none | **Set this.** Long random string; required as a Bearer token. |
| `PORT` | `3001` | |
| `ALLOWED_HOSTS` | `instagram.com,tiktok.com,x.com,twitter.com,youtube.com,youtu.be` | `*` allows any site yt-dlp supports |
| `MAX_FILESIZE` | `50M` | Telegram bot upload limit is 50 MB |
| `MAX_ITEMS` | `10` | Max items from a carousel |
| `CONCURRENCY` | `2` | Parallel downloads |
| `JOB_TIMEOUT_SEC` | `600` | |
| `FILE_TTL_HOURS` | `24` | Leftover downloads are swept after this |
| `YTDLP_COOKIES` / `YTDLP_COOKIES_B64` | none | Netscape `cookies.txt` for a logged-in session (Instagram/X often need one) |

Redeploy the downloader now and then to pick up a fresh yt-dlp; the platforms change often.

## Local development

```bash
# terminal 1: downloader (needs yt-dlp + ffmpeg on PATH)
cd services/media-downloader && npm install && DOWNLOADER_API_KEY=dev PORT=3001 npm start
# terminal 2: broadcaster
npm install && MEDIA_DOWNLOADER_URL=http://localhost:3001 MEDIA_DOWNLOADER_KEY=dev npm start
```

## Roadmap

- [x] Media downloader service
- [x] Media Library: import, preview, caption reuse, broadcast (videos, photos, carousels as albums)
- [ ] Telegram bot intake: send a link to the bot / a "📥 Inbox" topic to import it
- [ ] Drafts and a scheduled publishing queue
- [ ] Broadcast history and per-post logs, mirrored to a "⚙️ System Logs" topic
- [ ] Access control for the web app (currently anyone with the URL can use it)
