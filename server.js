const express = require("express");
const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const os = require("os");
const crypto = require("crypto");
const { lookup } = require("dns").promises;
const archiver = require("archiver");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));

function isBlockedHost(hostname) {
  const host = String(hostname || "").toLowerCase();
  const normalized = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;

  if (
    normalized === "localhost" ||
    normalized.endsWith(".localhost") ||
    normalized.endsWith(".local") ||
    normalized === "0.0.0.0" ||
    normalized === "::1"
  ) return true;

  return (
    /^127\./.test(normalized) ||
    /^10\./.test(normalized) ||
    /^192\.168\./.test(normalized) ||
    /^169\.254\./.test(normalized) ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(normalized) ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(normalized) ||
    /^fc[0-9a-f]{2}:/.test(normalized) ||
    /^fe[89ab]:/.test(normalized)
  );
}

function validateUrl(raw) {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (!value) return null;

  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }

  if (!["http:", "https:"].includes(url.protocol)) return null;
  if (isBlockedHost(url.hostname)) return null;
  return url.toString();
}

async function validateResolvedUrl(raw) {
  const safe = validateUrl(raw);
  if (!safe) return null;

  const url = new URL(safe);
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(url.hostname)) {
    return isBlockedHost(url.hostname) ? null : safe;
  }

  try {
    const addresses = await lookup(url.hostname, { all: true });
    if (addresses.some(({ address }) => isBlockedHost(address))) return null;
  } catch {
    return null;
  }
  return safe;
}

const hits = new Map();
function rateLimit(max) {
  return (req, res, next) => {
    const now = Date.now();
    const key = req.ip || "unknown";
    const list = (hits.get(key) || []).filter((time) => now - time < 60_000);
    if (list.length >= max) {
      return res.status(429).json({ error: "Too many requests. Try again in a minute." });
    }
    list.push(now);
    hits.set(key, list);
    next();
  };
}

setInterval(() => {
  const cutoff = Date.now() - 60_000;
  for (const [key, list] of hits) {
    const active = list.filter((time) => time > cutoff);
    if (active.length) hits.set(key, active);
    else hits.delete(key);
  }
}, 60_000).unref();

function safeName(value) {
  return String(value || "download")
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/[^\w\-. ]+/g, "")
    .trim()
    .slice(0, 80) || "download";
}

function cleanup(dir) {
  fs.rm(dir, { recursive: true, force: true }, () => {});
}

function getYtDlpArgs(extraArgs = [], url = "") {
  const args = [...extraArgs];
  const options = [];
  const cookieFile = process.env.YOUTUBE_COOKIES_FILE;
  const browser = process.env.YOUTUBE_COOKIES_BROWSER;

  if (cookieFile && fs.existsSync(cookieFile)) {
    options.push("--cookies", cookieFile);
  } else if (browser) {
    options.push("--cookies-from-browser", browser);
  }

  if (/instagram\.com|instagr\.am/i.test(url)) {
    options.push("--extractor-args", "instagram:api_backend=v2,try_shortcode=true");
    options.push("--add-header", "User-Agent:Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36");
    options.push("--add-header", "Accept:*/*");
    options.push("--add-header", "Accept-Language:en-US,en;q=0.9");
  }

  const separator = args.indexOf("--");
  args.splice(separator === -1 ? args.length : separator, 0, ...options);
  return args;
}

const IMG_EXTS = ["jpg", "jpeg", "png", "webp", "gif"];
const BROWSER_UA = "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36";

function imageExtMatches(url, ext) {
  const e = String(ext || "").toLowerCase();
  return IMG_EXTS.includes(e) || /\.(jpe?g|png|webp|gif)(?:[?#]|$)/i.test(String(url || ""));
}

function collectEntries(json) {
  if (!json) return [];
  if (Array.isArray(json.entries) && json.entries.length) {
    return json.entries.flatMap((entry) => collectEntries(entry));
  }
  return [json];
}

function collectImageUrls(json, includeThumbnails = false) {
  const urls = [];
  const entries = collectEntries(json);

  for (const entry of entries) {
    if (entry.url && imageExtMatches(entry.url, entry.ext)) urls.push(entry.url);
    if (Array.isArray(entry.formats)) {
      for (const format of entry.formats) {
        if (format && format.url && imageExtMatches(format.url, format.ext)) urls.push(format.url);
      }
    }
  }

  if (!urls.length && includeThumbnails) {
    for (const entry of entries) {
      if (entry.thumbnail) urls.push(entry.thumbnail);
      if (Array.isArray(entry.thumbnails)) {
        for (const thumbnail of entry.thumbnails) {
          if (thumbnail && thumbnail.url) urls.push(thumbnail.url);
        }
      }
    }
  }

  return [...new Set(urls)].filter((url) => {
    try {
      return Boolean(validateUrl(url));
    } catch {
      return false;
    }
  });
}

function hasVideoContent(json) {
  if (!json) return false;
  if (json.vcodec && json.vcodec !== "none") return true;
  if (Array.isArray(json.formats) && json.formats.some((format) => format && format.vcodec && format.vcodec !== "none")) return true;
  if (Array.isArray(json.entries) && json.entries.some(hasVideoContent)) return true;
  return false;
}

function decodeHtml(value) {
  return String(value || "")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#x27;|&#39;/gi, "'")
    .replace(/&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, decimal) => String.fromCodePoint(parseInt(decimal, 10)));
}

async function findPageImage(pageUrl) {
  const safe = await validateResolvedUrl(pageUrl);
  if (!safe) return null;

  const response = await fetch(safe, {
    headers: { "User-Agent": BROWSER_UA, "Accept-Language": "en-US,en;q=0.9" },
    redirect: "follow",
    signal: AbortSignal.timeout(20_000),
  });

  if (!response.ok) return null;
  const html = (await response.text()).slice(0, 600_000);
  const meta = (property) => {
    const escaped = property.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const a = html.match(new RegExp(`<meta[^>]+property=["']${escaped}["'][^>]+content=["']([^"']+)`, "i"));
    const b = html.match(new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+property=["']${escaped}["']`, "i"));
    const match = a || b;
    return match ? decodeHtml(match[1]) : null;
  };

  const image = meta("og:image");
  if (!image) return null;
  return { image, title: meta("og:title") || "Image" };
}

async function fetchResponse(url, timeout = 25_000) {
  let current = await validateResolvedUrl(url);
  for (let redirect = 0; current && redirect <= 5; redirect += 1) {
    const response = await fetch(current, {
      headers: { "User-Agent": BROWSER_UA },
      redirect: "manual",
      signal: AbortSignal.timeout(timeout),
    });

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      if (!location) break;
      current = await validateResolvedUrl(new URL(location, current).toString());
      continue;
    }

    return response;
  }
  return null;
}

async function fetchImage(imageUrl) {
  const response = await fetchResponse(imageUrl);
  if (!response) throw new Error("blocked image link");
  if (!response.ok) throw new Error("image server said " + response.status);

  const type = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (!type.startsWith("image/")) throw new Error("link is not an image");

  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length > 20 * 1024 * 1024) throw new Error("image too big");
  return { buffer, type };
}

function spawnYtDlpJson(url, extraArgs, timeout = 30_000) {
  return new Promise((resolve) => {
    const args = getYtDlpArgs(extraArgs, url);
    const process = spawn("yt-dlp", args);
    let out = "";
    let err = "";
    let settled = false;
    const timer = setTimeout(() => process.kill("SIGKILL"), timeout);

    process.stdout.on("data", (data) => { out += data; });
    process.stderr.on("data", (data) => { err += data; });
    process.on("error", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: null, out, err: "yt-dlp is not installed on the server.", missing: true });
    });
    process.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, out, err });
    });
  });
}

async function getJson(url, extraArgs = []) {
  const normal = await spawnYtDlpJson(url, extraArgs);
  if (normal.code === 0) return normal;
  if (/youtube\.com|youtu\.be/i.test(new URL(url).hostname)) {
    const antiBot = /sign in|not a bot|login required|cookies|rate-limit|player|403/i.test(normal.err);
    if (antiBot) {
      const fallbackArgs = [...extraArgs];
      const separator = fallbackArgs.indexOf("--");
      const insertAt = separator === -1 ? fallbackArgs.length : separator;
      fallbackArgs.splice(insertAt, 0, "--extractor-args", "youtube:player_client=android,web");
      return spawnYtDlpJson(url, fallbackArgs);
    }
  }
  return normal;
}

function isInstagramUrl(url) {
  try {
    return /instagram\.com|instagr\.am/i.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

function isInstagramStoryUrl(url) {
  return isInstagramUrl(url) && /\/stories\/|\/s\/|\/highlights\/|\/stories\/highlights\//i.test(url);
}

function isLoginError(errorText) {
  return /login required|sign in|cookies|authentication|private|session/i.test(errorText);
}

function lastErrorLine(errorText) {
  return String(errorText || "").trim().split(/\r?\n/).pop() || "unknown error";
}

async function sendImageResponse(res, url, title) {
  const safeUrl = validateUrl(url);
  if (!safeUrl) return res.status(400).send("Invalid link.");

  const baseArgs = ["--dump-single-json", "--no-warnings", "--", safeUrl];
  const result = await getJson(safeUrl, baseArgs);

  let imageUrls = [];
  if (result.code === 0) {
    try {
      imageUrls = collectImageUrls(JSON.parse(result.out || "null"), isInstagramUrl(safeUrl));
    } catch {
      imageUrls = [];
    }
  }
  if (!imageUrls.length) {
    const page = await findPageImage(safeUrl);
    if (page) imageUrls = [page.image];
  }

  if (!imageUrls.length) {
    const reason = isInstagramUrl(safeUrl) && isLoginError(result.err)
      ? "Instagram requires a valid login. Update the configured cookie file or browser cookie source."
      : "Could not get the image. " + lastErrorLine(result.err);
    return res.status(404).send(reason);
  }

  if (imageUrls.length === 1) {
    try {
      const { buffer, type } = await fetchImage(imageUrls[0]);
      const ext = type.includes("png") ? "png" : type.includes("webp") ? "webp" : type.includes("gif") ? "gif" : "jpg";
      res.setHeader("Content-Type", type);
      res.setHeader("Content-Disposition", `attachment; filename="${title}.${ext}"`);
      res.setHeader("Content-Length", buffer.length);
      return res.end(buffer);
    } catch (error) {
      return res.status(404).send("Could not get the image. " + error.message);
    }
  }

  res.setHeader("Content-Type", "application/zip");
  res.setHeader("Content-Disposition", `attachment; filename="${title}-images.zip"`);
  const archive = archiver("zip", { zlib: { level: 6 } });
  archive.on("error", (error) => {
    if (!res.headersSent) res.status(500).send("Could not build the archive. " + error.message);
    else res.destroy(error);
  });
  archive.pipe(res);

  let added = 0;
  for (let index = 0; index < imageUrls.length; index += 1) {
    try {
      const { buffer, type } = await fetchImage(imageUrls[index]);
      const ext = type.includes("png") ? "png" : type.includes("webp") ? "webp" : type.includes("gif") ? "gif" : "jpg";
      archive.append(buffer, { name: `${String(index + 1).padStart(2, "0")}.${ext}` });
      added += 1;
    } catch (error) {
      // Continue with the remaining valid images.
    }
  }

  if (!added) {
    archive.abort();
    if (!res.headersSent) res.status(404).send("Could not get the image files.");
  } else {
    archive.finalize();
  }
}

app.get("/api/health", (req, res) => {
  res.json({ status: "ok", service: "media-downloader" });
});

app.post("/api/info", rateLimit(20), async (req, res) => {
  const url = validateUrl(req.body && req.body.url);
  if (!url) return res.status(400).json({ error: "Please enter a valid link." });

  const args = ["--no-warnings", "--dump-single-json", "--", url];
  const result = await getJson(url, args);

  if (result.missing) {
    return res.status(500).json({ error: result.err });
  }

  if (result.code !== 0) {
    if (isInstagramUrl(url) && isLoginError(result.err)) {
      return res.status(422).json({
        error: "Instagram requires login for this content. Update YOUTUBE_COOKIES_FILE or YOUTUBE_COOKIES_BROWSER with a valid session cookie.",
      });
    }

    const host = new URL(url).hostname;
    if (!/youtube\.com|youtu\.be/i.test(host) && isInstagramUrl(url)) {
      const page = await findPageImage(url);
      if (page) {
        return res.json({
          title: page.title,
          thumbnail: page.image,
          site: "instagram",
          imageOnly: true,
          mediaType: isInstagramStoryUrl(url) ? "story" : "photo",
          imageCount: 1,
        });
      }
    }

    return res.status(422).json({ error: "Could not read this link. Reason: " + lastErrorLine(result.err) });
  }

  try {
    const json = JSON.parse(result.out);
    const entries = collectEntries(json);
    const imageUrls = collectImageUrls(json);
    const videos = hasVideoContent(json);
    const story = isInstagramStoryUrl(url);
    const instagram = isInstagramUrl(url);
    const carousel = instagram && entries.length > 1 && imageUrls.length > 1 && !videos;

    return res.json({
      title: json.title || entries[0]?.title || "Untitled",
      thumbnail: imageUrls[0] || json.thumbnail || null,
      duration: json.duration,
      uploader: json.uploader,
      site: json.extractor_key || new URL(url).hostname.replace(/^www\./, ""),
      imageOnly: Boolean(imageUrls.length && !videos),
      mediaType: story ? "story" : carousel ? "carousel" : imageUrls.length && !videos ? "photo" : "video",
      imageCount: imageUrls.length,
      itemCount: entries.length,
    });
  } catch {
    return res.status(500).json({ error: "Unexpected response from downloader." });
  }
});

app.get("/api/image", rateLimit(10), async (req, res) => {
  const url = validateUrl(req.query.url);
  const title = safeName(req.query.title);
  if (!url) return res.status(400).send("Invalid link.");
  await sendImageResponse(res, url, title);
});

function sendDownloadedFile(res, file, title, dir) {
  const outputExt = path.extname(file).slice(1).toLowerCase();
  const outputMime = {
    mp4: "video/mp4",
    webm: "video/webm",
    mov: "video/quicktime",
    mkv: "video/x-matroska",
    mp3: "audio/mpeg",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    png: "image/png",
    webp: "image/webp",
  }[outputExt] || "application/octet-stream";

  if (!fs.existsSync(file)) {
    cleanup(dir);
    return res.status(404).send("Downloaded file was not found.");
  }

  res.setHeader("Content-Type", outputMime);
  res.setHeader("Content-Disposition", `attachment; filename="${title}.${outputExt || "download"}"`);
  res.setHeader("Content-Length", fs.statSync(file).size);
  const stream = fs.createReadStream(file);
  stream.pipe(res);
  stream.on("close", () => cleanup(dir));
  res.on("close", () => cleanup(dir));
}

function sendArchive(res, files, title, dir) {
  if (!files.length) {
    cleanup(dir);
    return res.status(404).send("No downloadable media found.");
  }
  if (files.length === 1) return sendDownloadedFile(res, files[0], title, dir);

  res.setHeader("Content-Type", "application/zip");
  res.setHeader("Content-Disposition", `attachment; filename="${title}-media.zip"`);
  const archive = archiver("zip", { zlib: { level: 6 } });
  archive.on("error", (error) => {
    cleanup(dir);
    if (!res.headersSent) res.status(500).send("Could not build the archive. " + error.message);
    else res.destroy(error);
  });
  archive.pipe(res);

  files.forEach((file, index) => {
    archive.file(file, { name: `${String(index + 1).padStart(2, "0")}${path.extname(file)}` });
  });

  res.on("close", () => cleanup(dir));
  archive.finalize();
}

app.get("/api/download", rateLimit(10), (req, res) => {
  const url = validateUrl(req.query.url);
  const type = req.query.type === "audio" ? "audio" : "video";
  const title = safeName(req.query.title);
  if (!url) return res.status(400).send("Invalid link.");

  const dir = path.join(os.tmpdir(), "dl-" + crypto.randomBytes(8).toString("hex"));
  fs.mkdirSync(dir, { recursive: true });

  if (isInstagramStoryUrl(url)) {
    const outTemplate = path.join(dir, "story%(playlist_index)d.%(ext)s");
    const args = getYtDlpArgs([
      "--yes-playlist",
      "--ignore-errors",
      "--no-warnings",
      "--print", "after_move:filepath",
      "-o", outTemplate,
      "--", url,
    ], url);

    const process = spawn("yt-dlp", args);
    let out = "";
    let err = "";
    let settled = false;
    const timer = setTimeout(() => process.kill("SIGKILL"), 10 * 60_000);

    res.on("close", () => {
      if (!res.writableEnded) process.kill("SIGKILL");
    });
    process.stdout.on("data", (data) => { out += data; });
    process.stderr.on("data", (data) => { err += data; });
    process.on("error", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup(dir);
      if (!res.headersSent) res.status(500).send("yt-dlp is not installed on the server.");
    });
    process.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);

      const printed = out.trim().split(/\r?\n/).map((file) => path.resolve(file)).filter((file) => {
        return file.startsWith(dir + path.sep) && fs.existsSync(file);
      });
      const fallbackFiles = fs.readdirSync(dir).map((file) => path.join(dir, file)).filter((file) => fs.existsSync(file));
      const files = [...new Set(printed.length ? printed : fallbackFiles)];

      if (code !== 0 && !files.length) {
        cleanup(dir);
        const reason = isLoginError(err)
          ? "Instagram requires login. Update YOUTUBE_COOKIES_FILE or YOUTUBE_COOKIES_BROWSER with a valid session cookie."
          : lastErrorLine(err);
        return res.status(422).send("Story download failed. Reason: " + reason);
      }
      return sendArchive(res, files, title, dir);
    });
    return;
  }

  const outTemplate = path.join(dir, "raw.%(ext)s");
  const baseArgs = type === "audio"
    ? [
        "--no-playlist",
        "-f", "bestaudio/best",
        "-x", "--audio-format", "mp3", "--audio-quality", "0",
        "--print", "after_move:filepath",
        "-o", outTemplate, "--", url,
      ]
    : [
        "--no-playlist",
        "-f", "bv*+ba/b",
        "-S", "res:1080,vcodec:h264,acodec:aac",
        "--merge-output-format", "mp4",
        "--print", "after_move:filepath",
        "-o", outTemplate, "--", url,
      ];

  let currentAttempt = 0;
  let out = "";
  let err = "";
  let settled = false;
  let aborted = false;
  let process;
  const timer = setTimeout(() => { if (process) process.kill("SIGKILL"); }, 10 * 60_000);

  res.on("close", () => {
    if (!res.writableEnded) {
      aborted = true;
      if (process) process.kill("SIGKILL");
    }
  });

  function fail(message) {
    cleanup(dir);
    if (!res.headersSent) res.status(500).send(message);
  }

  function startAttempt(fallback) {
    out = "";
    err = "";
    const attemptArgs = fallback
      ? [...baseArgs.slice(0, -2), "--extractor-args", "youtube:player_client=android,web", "--", url]
      : baseArgs;
    process = spawn("yt-dlp", getYtDlpArgs(attemptArgs, url));

    process.stdout.on("data", (data) => { out += data; });
    process.stderr.on("data", (data) => { err += data; });
    process.on("error", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fail("yt-dlp is not installed on the server.");
    });
    process.on("close", (code) => {
      if (aborted) {
        cleanup(dir);
        return;
      }

      const printedPath = out.trim().split(/\r?\n/).pop();
      const resolved = printedPath ? path.resolve(printedPath) : "";
      const raw = resolved && resolved.startsWith(dir + path.sep) && fs.existsSync(resolved)
        ? resolved
        : path.join(dir, "raw." + (type === "audio" ? "mp3" : "mp4"));

      if (code !== 0 && currentAttempt === 0 && /youtube\.com|youtu\.be/i.test(new URL(url).hostname) && /sign in|not a bot|login required|cookies|rate-limit|403/i.test(err)) {
        currentAttempt = 1;
        startAttempt(true);
        return;
      }

      if (settled) return;
      settled = true;
      clearTimeout(timer);

      if (code !== 0 || !fs.existsSync(raw)) {
        console.error("download error:", lastErrorLine(err));
        return fail("Download failed. Reason: " + lastErrorLine(err));
      }

      if (type === "audio") return sendDownloadedFile(res, raw, title, dir);

      const fixed = path.join(dir, "fixed.mp4");
      const ffmpeg = spawn("ffmpeg", [
        "-y", "-i", raw,
        "-map", "0:v:0?", "-map", "0:a:0?",
        "-c:v", "copy", "-c:a", "aac", "-b:a", "192k",
        "-movflags", "+faststart",
        fixed,
      ]);
      let ffErr = "";
      let ffFinished = false;
      const ffTimer = setTimeout(() => ffmpeg.kill("SIGKILL"), 2 * 60_000);
      ffmpeg.stderr.on("data", (data) => { ffErr += data; });
      ffmpeg.on("error", () => {
        clearTimeout(ffTimer);
        if (!aborted) sendDownloadedFile(res, raw, title, dir);
      });
      ffmpeg.on("close", (ffCode) => {
        clearTimeout(ffTimer);
        if (ffFinished) return;
        ffFinished = true;
        if (aborted) return cleanup(dir);
        if (ffCode !== 0 || !fs.existsSync(fixed)) {
          console.error("ffmpeg error:", lastErrorLine(ffErr));
          return sendDownloadedFile(res, raw, title, dir);
        }
        return sendDownloadedFile(res, fixed, title, dir);
      });
    });
  }

  startAttempt(false);
});

if (require.main === module) {
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Downloader running on http://0.0.0.0:${PORT}`);
  });
}

module.exports = {
  app,
  validateUrl,
  getYtDlpArgs,
  collectEntries,
  collectImageUrls,
  hasVideoContent,
  decodeHtml,
  isInstagramUrl,
  isInstagramStoryUrl,
  safeName,
};
