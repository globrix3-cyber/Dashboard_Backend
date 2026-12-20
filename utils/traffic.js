// Anonymous website traffic for Admin → Website traffic. Counts live in Redis (append-only file on),
// one set of keys per India-time day, kept for 400 days. No names, emails or IP addresses are stored:
// visitors are a random browser id counted with HyperLogLog and a short-lived "seen today" flag.

const crypto = require('crypto');
const redis = require('../config/redis');
const pool  = require('../config/db');
const { countryOf } = require('./userActivity');

const KEEP_SEC = 400 * 24 * 3600;
const BOT_RE = /bot|crawl|spider|slurp|headless|lighthouse|preview|curl|wget|python|go-http|java\/|node-fetch|axios|okhttp|monitor|scan|facebookexternalhit|whatsapp\/|telegram|discord|semrush|ahrefs|petal|yandex|bingpreview/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VID_RE = /^[A-Za-z0-9_-]{8,64}$/;

// India-time date, e.g. 2026-12-20.
const dayKey = (d = new Date()) => new Date(d.getTime() + 5.5 * 3600e3).toISOString().slice(0, 10);

function deviceKind(ua) {
  if (/iPad|Tablet/.test(ua)) return 'Tablet';
  if (/Mobi|iPhone|Android/.test(ua)) return 'Mobile';
  return 'Desktop';
}

// Well-known places visitors come from. Anything else keeps its hostname but only counts
// when it brings a new visitor (see recordView), so it can't be used to flood the list.
const KNOWN_HOSTS = [
  [/mail\.google\.com$|outlook\.|mail\.yahoo\./, 'Email'],
  [/google\./, 'Google'], [/bing\.com$/, 'Bing'], [/duckduckgo\.com$/, 'DuckDuckGo'], [/yahoo\./, 'Yahoo'],
  [/instagram\.com$/, 'Instagram'], [/facebook\.com$|fb\.com$|fb\.me$/, 'Facebook'], [/linkedin\.com$|lnkd\.in$/, 'LinkedIn'],
  [/whatsapp\.com$|wa\.me$/, 'WhatsApp'], [/t\.co$|twitter\.com$|x\.com$/, 'X (Twitter)'], [/youtube\.com$|youtu\.be$/, 'YouTube'],
  [/pinterest\./, 'Pinterest'], [/chatgpt\.com$|openai\.com$/, 'ChatGPT'],
];
const KNOWN_SOURCES = new Set(KNOWN_HOSTS.map(([, name]) => name));

// Where the visit came from: a utm_source tag, else the referring site's name, else Direct.
function sourceOf(ref, utm) {
  if (utm) return String(utm).toLowerCase().replace(/[^a-z0-9._-]/g, '').slice(0, 40) || 'Other';
  if (!ref) return 'Direct';
  let host = '';
  try { host = new URL(ref).hostname.toLowerCase().replace(/^www\.|^m\.|^l\./, ''); } catch { return 'Other'; }
  if (!host || /(^|\.)globrixa\.com$/.test(host)) return null; // internal click — not a new source
  const hit = KNOWN_HOSTS.find(([re]) => re.test(host));
  return hit ? hit[1] : host.slice(0, 60);
}

// Normalise a page address: no query string, product ids collapsed, trailing slash dropped.
// Only the site's real page types are kept, so made-up addresses can't grow the stored data.
const KNOWN_PAGES = new Set(['/', '/products', '/categories', '/about', '/contact', '/blog', '/policies', '/careers',
  '/buyer-dashboard', '/supplier-dashboard', '/edit-profile']);
function pageOf(path) {
  const p = String(path || '').split(/[?#]/)[0].slice(0, 200).replace(/\/+$/, '') || '/';
  if (!p.startsWith('/')) return null;
  if (/^\/(admin-dashboard|api)(\/|$)/.test(p)) return null;
  const m = p.match(/^\/products\/([0-9a-f-]{36})$/i);
  if (m) return { page: '/products/:id', productId: UUID_RE.test(m[1]) ? m[1].toLowerCase() : null };
  if (KNOWN_PAGES.has(p)) return { page: p, productId: null };
  if (/^\/blog\/[^/]+$/.test(p)) return { page: '/blog/:post', productId: null };
  if (/^\/(buyer|supplier)-dashboard\//.test(p)) return { page: p.startsWith('/buyer') ? '/buyer-dashboard/*' : '/supplier-dashboard/*', productId: null };
  return { page: 'Other', productId: null };
}

// Caps so nobody can flood the counter with endless distinct values (per India-time day).
const CAP = { sources: 200, products: 2000, countries: 260, newVisitors: 50000 };
// Real product ids, refreshed every 10 minutes, so made-up ids are never counted.
let productIds = new Set();
let productIdsAt = 0;
async function isRealProduct(id) {
  if (Date.now() - productIdsAt > 10 * 60 * 1000) {
    productIdsAt = Date.now();
    try {
      const { rows } = await pool.query('SELECT id::text FROM products');
      productIds = new Set(rows.map((r) => r.id));
    } catch { /* keep the last list */ }
  }
  return productIds.has(id);
}

// One network can add at most 30 new visitors a day, so a single source can't skew country/source/device.
async function ipAllowsNewVisitor(req, d) {
  const ipKey = `tv:ipnew:${d}:${crypto.createHash('sha256').update(String(req.ip || '')).digest('hex').slice(0, 16)}`;
  const n = await redis.incr(ipKey);
  if (n === 1) await redis.expire(ipKey, 2 * 24 * 3600);
  return n <= 30;
}

// Check-then-add is not atomic, so a cap can be passed by a handful under heavy load; that is harmless here.
async function capped(key, member, max) {
  if ((await redis.zScore(key, member)) !== null) return member;
  return (await redis.zCard(key)) < max ? member : 'Other';
}

async function recordView(req, { path, ref, utm, vid, member }) {
  const ua = String(req.get('user-agent') || '');
  if (!ua || BOT_RE.test(ua)) return false;
  const pg = pageOf(path);
  if (!pg) return false;
  const visitor = VID_RE.test(String(vid || '')) ? String(vid) : null;
  if (!visitor) return false;

  const d = dayKey();
  const k = (s) => `tv:${d}:${s}`;
  const keys = [k('n'), k('uv'), k('pages'), k('products'), k('countries'), k('sources'), k('devices')];
  // One short-lived flag per visitor per day. Order matters: a visitor already flagged today is returning;
  // otherwise the network's own limit (30 a day) is checked before any flag is written or counted toward
  // the site-wide cap, so one network can neither fill Redis nor use up everyone else's allowance.
  const seenKey = `tv:seen:${d}:${visitor}`;
  let newToday = false;
  if (!(await redis.exists(seenKey))) {
    const flagsSoFar = Number(await redis.hGet(k('n'), 'seen_flags')) || 0;
    if (flagsSoFar < CAP.newVisitors && await ipAllowsNewVisitor(req, d)) {
      newToday = !!(await redis.set(seenKey, '1', { NX: true, EX: 2 * 24 * 3600 }));
      if (newToday) await redis.hIncrBy(k('n'), 'seen_flags', 1);
    }
  }
  const rawSource = sourceOf(ref, utm);
  // Well-known sources always count; any other website only when it brings a new visitor.
  const knownSource = KNOWN_SOURCES.has(rawSource);
  const source = !rawSource || rawSource === 'Direct' || knownSource ? rawSource
    : newToday ? await capped(k('sources'), rawSource, CAP.sources) : null;
  const productId = pg.productId && await isRealProduct(pg.productId) ? await capped(k('products'), pg.productId, CAP.products) : null;
  const country = newToday ? await capped(k('countries'), countryOf(req) || '??', CAP.countries) : null;

  const m = redis.multi()
    .set('tv:since', d, { NX: true })
    .hIncrBy(k('n'), 'views', 1)
    .pfAdd(k('uv'), visitor)
    .zIncrBy(k('pages'), 1, pg.page);
  if (member) m.hIncrBy(k('n'), 'member_views', 1);
  if (productId && productId !== 'Other') m.zIncrBy(k('products'), 1, productId);
  if (newToday) {
    m.hIncrBy(k('n'), 'new_visitors', 1)
      .zIncrBy(k('countries'), 1, country)
      .zIncrBy(k('sources'), 1, source || 'Direct')
      .zIncrBy(k('devices'), 1, deviceKind(ua));
  } else if (source && source !== 'Direct') {
    // A returning visitor arriving from a new outside link still counts for that source.
    m.zIncrBy(k('sources'), 1, source);
  }
  keys.forEach((key) => m.expire(key, KEEP_SEC));
  await m.exec();
  return true;
}

const lastDays = (n) => Array.from({ length: n }, (_, i) => dayKey(new Date(Date.now() - (n - 1 - i) * 864e5)));

async function sumZ(days, name, top = 10) {
  const totals = new Map();
  for (const d of days) {
    const rows = await redis.zRangeWithScores(`tv:${d}:${name}`, 0, 199, { REV: true }); // top 200 per day
    rows.forEach(({ value, score }) => totals.set(value, (totals.get(value) || 0) + score));
  }
  return [...totals.entries()].sort((a, b) => b[1] - a[1]).slice(0, top).map(([key, count]) => ({ key, count }));
}

async function report(rangeDays = 30) {
  const days = lastDays(rangeDays);
  const daily = [];
  for (const d of days) {
    const n = await redis.hGetAll(`tv:${d}:n`);
    daily.push({ day: d, views: Number(n.views || 0), member_views: Number(n.member_views || 0), visitors: await redis.pfCount(`tv:${d}:uv`) });
  }
  const uniq = async (list) => (list.length ? redis.pfCount(list.map((d) => `tv:${d}:uv`)) : 0);
  const views = (list) => daily.filter((r) => list.includes(r.day)).reduce((s, r) => s + r.views, 0);
  const today = days.slice(-1), week = days.slice(-7);
  return {
    since: (await redis.get('tv:since')) || null,
    totals: {
      today: { visitors: await uniq(today), views: views(today) },
      week:  { visitors: await uniq(week),  views: views(week) },
      range: { visitors: await uniq(days),  views: views(days), days: rangeDays },
    },
    daily,
    countries: await sumZ(days, 'countries', 12),
    sources:   await sumZ(days, 'sources', 10),
    devices:   await sumZ(days, 'devices', 5),
    pages:     await sumZ(days, 'pages', 12),
    products:  await sumZ(days, 'products', 10),
  };
}

module.exports = { recordView, report, dayKey, sourceOf, pageOf };
