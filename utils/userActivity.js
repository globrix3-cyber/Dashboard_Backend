// Records what signed-in users do, for Admin → Users. Never blocks or fails a request:
// writes are fire-and-forget and errors are only logged. Guests are never recorded.
// Table: scripts/sql/2026-12-20-user-events.sql

const pool   = require('../config/db');
const logger = require('./logger');

const ACTIVE_EVERY_MS = 30 * 60 * 1000; // one "active" row per user per 30 min at most
const VIEW_EVERY_MS   = 30 * 60 * 1000; // the same product counts once per 30 min per user
const MAX_KEYS        = 50000;

const lastActive = new Map();
const lastView   = new Map();

// Cloudflare adds the visitor's country (two letters); XX = unknown, T1 = Tor.
function countryOf(req) {
  const c = String(req.get('cf-ipcountry') || '').toUpperCase();
  return /^[A-Z]{2}$/.test(c) && c !== 'XX' && c !== 'T1' ? c : null;
}

function deviceOf(req) {
  const ua = String(req.get('user-agent') || '');
  if (!ua) return null;
  const os = /iPhone|iPad|iPod/.test(ua) ? 'iOS'
    : /Android/.test(ua) ? 'Android'
    : /Macintosh|Mac OS X/.test(ua) ? 'Mac'
    : /Windows/.test(ua) ? 'Windows'
    : /CrOS/.test(ua) ? 'ChromeOS'
    : /Linux/.test(ua) ? 'Linux' : 'Other';
  const browser = /Edg\//.test(ua) ? 'Edge'
    : /OPR\/|Opera/.test(ua) ? 'Opera'
    : /SamsungBrowser/.test(ua) ? 'Samsung Internet'
    : /Firefox\/|FxiOS/.test(ua) ? 'Firefox'
    : /Chrome\/|CriOS/.test(ua) ? 'Chrome'
    : /Safari\//.test(ua) ? 'Safari' : 'Other';
  const kind = /iPad|Tablet/.test(ua) ? 'Tablet' : /Mobi|iPhone|Android/.test(ua) ? 'Mobile' : 'Desktop';
  return `${kind} · ${os} · ${browser}`;
}

function record(userId, event, req, productId = null) {
  if (!userId) return;
  pool.query(
    `INSERT INTO user_events (user_id, event, product_id, country, device) VALUES ($1, $2, $3, $4, $5)`,
    [userId, event, productId, countryOf(req), deviceOf(req)]
  ).catch((err) => logger.warn('user activity not recorded', { event, message: err.message }));
}

function throttled(map, key, everyMs) {
  const now = Date.now();
  if (now - (map.get(key) || 0) < everyMs) return true;
  if (map.size > MAX_KEYS) map.clear();
  map.set(key, now);
  return false;
}

// Called by the auth middleware on every signed-in request.
function touchActive(req) {
  const id = req.user?.user_id;
  if (!id || throttled(lastActive, id, ACTIVE_EVERY_MS)) return;
  record(id, 'active', req);
}

function productView(req, productId) {
  const id = req.user?.user_id;
  if (!id || !productId || req.user.role === 'admin' || throttled(lastView, `${id}:${productId}`, VIEW_EVERY_MS)) return;
  record(id, 'product_view', req, productId);
}

const recordLogin  = (req, userId) => { lastActive.set(userId, Date.now()); record(userId, 'login', req); };
const recordSignup = (req, userId) => record(userId, 'signup', req);

module.exports = { touchActive, productView, recordLogin, recordSignup, countryOf, deviceOf };
