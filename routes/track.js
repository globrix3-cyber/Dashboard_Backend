const express   = require('express');
const rateLimit = require('express-rate-limit');
const logger    = require('../utils/logger');
const { optionalAuth } = require('../middleware/auth');
const { recordView } = require('../utils/traffic');

const router = express.Router();

// Generous per-IP cap: a person clicking around sends a few views a minute, not hundreds.
const trackLimiter = rateLimit({ windowMs: 60 * 1000, max: 120, standardHeaders: false, legacyHeaders: false, message: { ok: false } });

// POST /api/track  { path, ref, utm, vid } — one anonymous page view from the website.
// Always answers 204 quickly; counting problems are logged, never shown to visitors.
router.post('/', trackLimiter, optionalAuth, (req, res) => {
  const b = req.body || {};
  res.status(204).end();
  recordView(req, {
    path: typeof b.path === 'string' ? b.path : '',
    ref:  typeof b.ref === 'string' ? b.ref.slice(0, 500) : '',
    utm:  typeof b.utm === 'string' ? b.utm : '',
    vid:  typeof b.vid === 'string' ? b.vid : '',
    member: !!req.user,
  }).catch((err) => logger.warn('page view not counted', { message: err.message }));
});

module.exports = router;
