# Media Downloader

An Express and yt-dlp web downloader for public YouTube and Instagram media.

## Supported media

- YouTube video to MP4
- YouTube audio to MP3
- Instagram photo posts and photo carousels
- Public Instagram Stories and highlights
- Login-restricted Instagram media when a valid cookie source is configured

## Requirements

- Node.js 18+
- `yt-dlp` on `PATH`
- `ffmpeg` for MP4/MP3 processing

Install local tools:

```bash
# Ubuntu / Debian
sudo apt install ffmpeg
python3 -m pip install --upgrade yt-dlp

# macOS
brew install yt-dlp ffmpeg

# Windows
winget install yt-dlp ffmpeg
```

## Run locally

```bash
npm install
npm start
```

Open `http://localhost:3000`.

## Cookie configuration

Cookies are optional. Public YouTube and Instagram content normally does not need cookies.

### Netscape cookie file

Set the environment variable to an existing cookie file:

```bash
export YOUTUBE_COOKIES_FILE=/absolute/path/to/cookies.txt
npm start
```

In Docker, mount the file read-only:

```bash
docker run --rm -p 3000:3000 \
  -v "$PWD/cookies.txt:/app/cookies/cookies.txt:ro" \
  -e YOUTUBE_COOKIES_FILE=/app/cookies/cookies.txt \
  media-downloader
```

### Browser cookies

You can also configure an installed browser as the cookie source:

```bash
export YOUTUBE_COOKIES_BROWSER=chrome
npm start
```

The server does not log or expose cookie contents.

## Docker

```bash
docker build -t media-downloader .
docker run --rm -p 3000:3000 media-downloader
```

Open `http://localhost:3000`.

## API

- `POST /api/info` — inspect a URL
- `GET /api/download` — download YouTube video/audio or Instagram Story media
- `GET /api/image` — download an Instagram photo or carousel ZIP

Example:

```bash
curl -X POST http://localhost:3000/api/info \
  -H 'Content-Type: application/json' \
  -d '{"url":"https://www.youtube.com/watch?v=dQw4w9WgXcQ"}'
```

## Deployment

This needs a server with `yt-dlp`, `ffmpeg`, and enough temporary disk space for downloads. Static hosting is not sufficient.

Keep `yt-dlp` updated because YouTube and Instagram extraction formats change frequently.

## Notes

- Only download content you own or have permission to save.
- Login-restricted Instagram Stories require a valid Netscape cookie file or browser cookie source.
- Private and local addresses are blocked to reduce server-side request abuse.
- Temporary download directories are removed after responses or aborts.
