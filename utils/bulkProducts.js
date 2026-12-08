// Bulk product upload (spreadsheet rows): row validation and copying photo links into Cloudinary.
// The browser parses the Excel file and sends plain rows; this module is the authority on what is valid.

const crypto     = require('crypto');
const cloudinary = require('cloudinary').v2;

const { MAX_IMAGES } = require('./productImages');

const UNITS = ['pieces', 'kg', 'meters', 'liters', 'boxes', 'sets', 'pairs', 'dozen', 'tons'];
const UNIT_ALIASES = {
  piece: 'pieces', pcs: 'pieces', pc: 'pieces', nos: 'pieces', units: 'pieces', unit: 'pieces',
  kgs: 'kg', kilogram: 'kg', kilograms: 'kg', meter: 'meters', metre: 'meters', metres: 'meters', m: 'meters',
  liter: 'liters', litre: 'liters', litres: 'liters', l: 'liters', box: 'boxes', set: 'sets', pair: 'pairs',
  ton: 'tons', tonne: 'tons', tonnes: 'tons',
};
const STATUS_ALIASES = {
  active: 'active', live: 'active', publish: 'active', published: 'active', yes: 'active',
  draft: 'draft', hidden: 'inactive', hide: 'inactive', inactive: 'inactive', no: 'inactive',
};

const MAX_ROWS        = 1000;   // one dry-run check
const MAX_IMPORT_ROWS = 10;     // one save request (photo copying is slow; the browser sends batches)

// Same cap as browser uploads (routes/uploads.js: c_limit,h_2400,q_auto,w_2400).
const TRANSFORMATION  = [{ crop: 'limit', width: 2400, height: 2400, quality: 'auto' }];
const ALLOWED_FORMATS = ['jpg', 'jpeg', 'png', 'webp', 'heic', 'heif'];

const text = (v) => (v === undefined || v === null ? '' : String(v).trim());

function parseNumber(v) {
  const s = text(v).replace(/,/g, '').replace(/^(₹|rs\.?|inr|\$|usd)\s*/i, '');
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : NaN;
}

// Splits a cell of photo links (comma, space or new line separated) into URLs.
function splitLinks(v) {
  return text(v).split(/[\s,;]+/).map(s => s.trim()).filter(Boolean);
}

// Google Drive share links point at a viewer page; this turns them into the file itself.
function directImageUrl(url) {
  const drive = url.match(/^https:\/\/drive\.google\.com\/(?:file\/d\/([\w-]{10,})|open\?id=([\w-]{10,})|uc\?(?:[^#]*&)?id=([\w-]{10,}))/);
  if (drive) return `https://drive.google.com/uc?export=download&id=${drive[1] || drive[2] || drive[3]}`;
  const dropbox = url.match(/^https:\/\/(www\.)?dropbox\.com\/.+/);
  if (dropbox) return url.replace(/([?&])dl=0/, '$1dl=1').replace(/^(https:\/\/[^?]+)$/, '$1?dl=1');
  return url;
}

function isHttpUrl(s) {
  try {
    const u = new URL(s);
    return (u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password;
  } catch { return false; }
}

/** Builds lookup of category name/slug (lower-case) -> category. */
function categoryIndex(categories) {
  const index = new Map();
  for (const c of categories) {
    index.set(c.name.toLowerCase(), c);
    index.set(c.slug.toLowerCase(), c);
  }
  return index;
}

/**
 * Validates one spreadsheet row. Returns { errors, warnings, product } where product is the
 * body for productModel.create (images as source links, copied later).
 */
function validateRow(raw, { categories, existingNames, seenNames }) {
  const errors = [];
  const warnings = [];
  const r = raw && typeof raw === 'object' ? raw : {};
  let skip = null;

  const name = text(r.name);
  if (!name) errors.push('Product name is missing');
  else if (name.length > 255) errors.push('Product name is longer than 255 characters');
  else {
    const key = name.toLowerCase();
    // Already listed (e.g. the same file uploaded again after a partial import): skipped, not an error.
    if (existingNames.has(key)) skip = 'Already in your catalog — skipped';
    else if (seenNames.has(key)) errors.push(`Same product name as row ${seenNames.get(key)}`);
  }

  const catText = text(r.category);
  const category = catText ? categories.get(catText.toLowerCase()) : null;
  if (!catText) errors.push('Category is missing');
  else if (!category) errors.push(`Category "${catText}" not found — pick one from the list`);

  const description = text(r.description);
  if (!description) errors.push('Description is missing');
  else if (description.length > 20000) errors.push('Description is too long (over 20,000 characters)');

  const price = parseNumber(r.price);
  if (price === null) errors.push('Price is missing');
  else if (Number.isNaN(price) || price < 0) errors.push(`Price "${text(r.price)}" is not a valid number`);

  const moq = parseNumber(r.moq);
  if (moq === null) errors.push('Minimum order quantity is missing');
  else if (Number.isNaN(moq) || moq <= 0) errors.push(`Minimum order quantity "${text(r.moq)}" must be a number above 0`);

  let unit = text(r.unit).toLowerCase();
  if (!unit) unit = 'pieces';
  else {
    unit = UNIT_ALIASES[unit] || unit;
    if (!UNITS.includes(unit)) errors.push(`Unit "${text(r.unit)}" is not allowed — use one of: ${UNITS.join(', ')}`);
  }

  const currency = text(r.currency).toUpperCase() || 'INR';
  if (!/^[A-Z]{3}$/.test(currency)) errors.push(`Currency "${text(r.currency)}" must be a 3-letter code like INR or USD`);

  const lead = parseNumber(r.lead_time_days);
  if (lead !== null && (Number.isNaN(lead) || !Number.isInteger(lead) || lead < 0 || lead > 3650)) {
    errors.push(`Lead time "${text(r.lead_time_days)}" must be a whole number of days`);
  }

  const hs = text(r.hs_code);
  if (hs.length > 20) errors.push('HS code is longer than 20 characters');

  let origin = text(r.country_of_origin).toUpperCase() || 'IN';
  if (origin === 'INDIA') origin = 'IN';
  if (!/^[A-Z]{2}$/.test(origin)) errors.push(`Country of origin "${text(r.country_of_origin)}" must be a 2-letter code like IN`);

  let status = 'active';
  const statusText = text(r.status).toLowerCase();
  if (statusText) {
    status = STATUS_ALIASES[statusText];
    if (!status) errors.push(`Status "${text(r.status)}" must be Active or Draft`);
  }

  const links = splitLinks(r.images);
  if (links.length > MAX_IMAGES) errors.push(`At most ${MAX_IMAGES} photo links per product`);
  const badLink = links.find(l => !isHttpUrl(l));
  if (badLink) errors.push(`Photo link "${badLink.slice(0, 60)}" is not a web link (must start with https://)`);
  if (!links.length && status === 'active') {
    status = 'draft';
    warnings.push('No photo — saved as Draft; add photos with Edit, then publish');
  }

  return {
    errors,
    warnings,
    skip,
    product: {
      name,
      category_id:        category?.id,
      category_name:      category?.name,
      description,
      base_price:         price,
      min_order_quantity: moq,
      moq_unit:           unit,
      currency,
      lead_time_days:     lead,
      hs_code:            hs || null,
      country_of_origin:  origin,
      status,
      image_links:        links,
    },
  };
}

function validateRows(rows, { categories, existingNames }) {
  const index = categoryIndex(categories);
  const seenNames = new Map();
  return rows.map((raw, i) => {
    const rowNumber = Number.isInteger(raw?.row) ? raw.row : i + 2;
    const result = validateRow(raw, { categories: index, existingNames, seenNames });
    if (result.product.name) {
      const key = result.product.name.toLowerCase();
      if (!seenNames.has(key)) seenNames.set(key, rowNumber);
    }
    return { row: rowNumber, ...result };
  });
}

// Photo copies cost Cloudinary credits, so they are capped per supplier and across the server.
const DAILY_IMAGE_QUOTA = 3000;               // per supplier per 24 h (1,000 products x 3 photos)
const MAX_PARALLEL      = 4;                  // copies running at once on this server
const quota = new Map();                      // userId -> { start, used }

function takeQuota(userId, count) {
  const now = Date.now();
  let q = quota.get(userId);
  if (!q || now - q.start > 24 * 60 * 60 * 1000) { q = { start: now, used: 0 }; quota.set(userId, q); }
  if (q.used + count > DAILY_IMAGE_QUOTA) {
    const err = new Error(`Daily photo limit reached (${DAILY_IMAGE_QUOTA} photos per day). Save the rest tomorrow or add photos with Edit.`);
    err.status = 429;
    throw err;
  }
  q.used += count;
  return q.start;
}

// Fair sharing: one supplier gets at most PER_USER of the slots; the queue is bounded and
// waits time out, so nobody can tie up photo copying for everyone else.
const PER_USER        = 2;
const MAX_WAITING     = 40;                   // queued copies, all suppliers
const MAX_USER_WAIT   = 10;                   // queued copies, one supplier (one product's photos)
const WAIT_MS         = 60 * 1000;

let running = 0;
const active  = new Map();                    // userId -> running copies
const waiting = [];                           // { userId, resolve, reject, timer }

function busyError() {
  const err = new Error('The server is busy copying photos. Upload the same file again in a minute — saved products are skipped.');
  err.status = 429;
  err.notStarted = true;   // turned away before any upload began
  return err;
}
const canRun = (userId) => running < MAX_PARALLEL && (active.get(userId) || 0) < PER_USER;
function start(userId) { running++; active.set(userId, (active.get(userId) || 0) + 1); }

function release(userId) {
  running--;
  const left = active.get(userId) - 1;
  if (left) active.set(userId, left); else active.delete(userId);
  const next = waiting.findIndex(w => canRun(w.userId));
  if (next !== -1) {
    const [w] = waiting.splice(next, 1);
    clearTimeout(w.timer);
    start(w.userId);
    w.resolve();
  }
}

function acquire(userId) {
  if (canRun(userId)) { start(userId); return Promise.resolve(); }
  if (waiting.length >= MAX_WAITING || waiting.filter(w => w.userId === userId).length >= MAX_USER_WAIT) {
    return Promise.reject(busyError());
  }
  return new Promise((resolve, reject) => {
    const w = { userId, resolve, reject };
    w.timer = setTimeout(() => {
      const i = waiting.indexOf(w);
      if (i !== -1) waiting.splice(i, 1);
      reject(busyError());
    }, WAIT_MS);
    waiting.push(w);
  });
}

/** Copies one public photo link into the user's Cloudinary product folder; returns the stored URL. */
async function importImage(link, userId) {
  await acquire(userId);
  try { return await uploadRemote(link, userId); } finally { release(userId); }
}

async function uploadRemote(link, userId) {
  const result = await cloudinary.uploader.upload(directImageUrl(link), {
    folder:          `globrixa/products/${userId}`,
    public_id:       crypto.randomUUID(),
    overwrite:       false,
    resource_type:   'image',
    allowed_formats: ALLOWED_FORMATS,
    transformation:  TRANSFORMATION,
    timeout:         30000,
  });
  return result.secure_url;
}

/** Copies all links of one product; throws an Error naming the first link that failed. */
async function importImages(links, userId) {
  const window = takeQuota(userId, links.length);
  const settled = await Promise.allSettled(links.map(l => importImage(l, userId)));
  const failed = settled.findIndex(s => s.status === 'rejected');
  if (failed !== -1) {
    const uploaded = settled.filter(s => s.status === 'fulfilled').map(s => s.value);
    // Don't leave orphaned copies of the photos that did work.
    await Promise.allSettled(uploaded.map(url => {
      const publicId = url.split('/upload/')[1]?.replace(/^v\d+\//, '').replace(/\.[a-z0-9]+$/i, '');
      return publicId ? cloudinary.uploader.destroy(publicId) : null;
    }));
    // Photos turned away by the busy queue never reached Cloudinary: give back only those,
    // and only within the same quota window.
    const turnedAway = settled.filter(s => s.status === 'rejected' && s.reason?.notStarted).length;
    const q = quota.get(userId);
    if (turnedAway && q && q.start === window) q.used = Math.max(0, q.used - turnedAway);
    const busy = settled.find(s => s.status === 'rejected' && s.reason?.notStarted);
    if (busy) throw busy.reason;
    const reason = settled[failed].reason?.message || settled[failed].reason?.error?.message || '';
    const err = new Error(`Photo ${failed + 1} could not be downloaded — make sure the link is public${reason ? ` (${reason.slice(0, 120)})` : ''}`);
    err.status = 422;
    throw err;
  }
  return settled.map(s => s.value);
}

module.exports = { validateRows, importImages, directImageUrl, MAX_ROWS, MAX_IMPORT_ROWS, UNITS };
