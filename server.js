const express = require("express");
const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const os = require("os");
const crypto = require("crypto");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

// ---------- helpers ----------

function isBlockedHost(hostname) {
  const host = hostname.toLowerCase();
  const normalized = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;

  if (
    normalized === "localhost" ||
    normalized.endsWith(".local") ||
    normalized === "0.0.0.0" ||
    normalized === "::1" ||
    normalized === "[::1]"
  ) {
    return true;
  }

  return (
    /^127\./.test(normalized) ||
    /^10\./.test(normalized) ||
    /^192\.168\./.test(normalized) ||
    /^169\.254\./.test(normalized) ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(normalized) ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(normalized)
  );
}

function validateUrl(raw) {
  if (typeof raw !== "string") return null;

  const value = raw.trim();
  if (!value) return null;

  let u;
  try {
    u = new URL(value);
  } catch {
    return null;
  }

  if (!["http:", "https:"].includes(u.protocol)) return null;
  if (isBlockedHost(u.hostname)) return null;

  return u.toString();
}

// very simple in-memory rate limiter (per IP, per minute)
const hits = new Map();
function rateLimit(max) {
  return (req, res, next) => {
    const now = Date.now();
    const key = req.ip || "unknown";
    const list = (hits.get(key) || []).filter((t) => now - t < 60_000);
    if (list.length >= max) {
      return res.status(429).json({ error: "Too many requests. Try again in a minute." });
    }
    list.push(now);
    hits.set(key, list);
    next();
  };
}

function safeName(s) {
  return String(s || "download")
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/[^\w\-. ]+/g, "")
    .trim()
    .slice(0, 80) || "download";
}
