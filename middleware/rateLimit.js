// middleware/rateLimit.js
const rateLimit = require('express-rate-limit');

const opts = (max, message, extra = {}) => ({
  windowMs: 15 * 60 * 1000,
  max,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: message, code: 'RATE_LIMITED' },
  ...extra,
});

// Whole API, per visitor IP. One page of the dashboard makes 3-8 calls, so 200 was reachable by an
// ordinary user clicking around (or a whole office sharing one IP); 1000 still stops scripted abuse.
const limiter = rateLimit(opts(1000, 'Too many requests, please try again later.'));

// Password guessing: only failed attempts count, so people who sign in normally never hit it.
limiter.credentials = rateLimit(opts(20, 'Too many failed attempts. Please wait 15 minutes and try again.', { skipSuccessfulRequests: true }));

// Endpoints that send an email (verification code, password reset): stop inbox flooding.
limiter.emails = rateLimit(opts(10, 'Too many codes requested. Please wait 15 minutes and try again.'));

module.exports = limiter;
