const express   = require('express');
const rateLimit = require('express-rate-limit');
const pool      = require('../config/db');
const logger    = require('../utils/logger');
const { authenticateToken } = require('../middleware/auth');
const { sendContactEnquiryAlert } = require('../utils/mailer');

const router = express.Router();

// Table: scripts/sql/2026-11-29-contact-enquiries.sql
// The form asks for "Your name" and "Company name": the name is stored in first_name and the
// company in the surname column (the table predates the change and held no rows when it was made).

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const STATUSES = ['new', 'replied', 'closed'];

const submitLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many messages sent. Please try again in a few minutes.', code: 'RATE_LIMITED' },
});

const clean = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const THANKS = { message: "Thank you — we've received your message and will get back to you soon." };

// POST /api/contact — public Contact us form.
router.post('/', submitLimiter, async (req, res) => {
  const b = req.body || {};
  // Honeypot: hidden from people, bots fill it. Pretend success.
  if (clean(b.website, 200)) return res.json(THANKS);

  const firstName = clean(b.name ?? b.first_name, 80);
  const company   = clean(b.company ?? b.surname, 120);
  const email     = clean(b.email, 254).toLowerCase();
  const phone     = clean(b.phone, 40);
  const message   = clean(b.message, 5000);
  const consent   = b.call_consent === true || b.call_consent === 'yes';

  const errors = [];
  if (!firstName) errors.push('Please enter your name');
  if (!EMAIL_RE.test(email)) errors.push('Please enter a valid email address');
  if (phone && !/^\+?[0-9 ()-]{6,25}$/.test(phone)) errors.push('Please enter a valid phone number');
  if (consent && !phone) errors.push('Please add a phone number so we can call you');
  if (message.length < 2) errors.push('Please write a message');
  if (errors.length) return res.status(422).json({ error: errors[0], errors, code: 'VALIDATION_ERROR' });

  try {
    const { rows: [row] } = await pool.query(
      `INSERT INTO contact_enquiries (first_name, surname, email, phone, call_consent, message, ip, user_agent)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id, created_at`,
      [firstName, company || null, email, phone || null, consent, message, req.ip, clean(req.get('user-agent'), 300) || null]
    );
    // The enquiry is saved; the email alert is a bonus and must not fail the request.
    sendContactEnquiryAlert({ id: row.id, firstName, company, email, phone, consent, message })
      .catch((err) => logger.error('Contact alert email failed', { id: row.id, message: err.message }));
    return res.status(201).json({ ...THANKS, data: { id: row.id } });
  } catch (err) {
    logger.error('Contact enquiry save failed', { message: err.message });
    return res.status(500).json({ error: 'Could not send your message right now. Please try again or email us.', code: 'SERVER_ERROR' });
  }
});

function adminOnly(req, res, next) {
  if (req.user?.role !== 'admin') return res.status(403).json({ error: 'Admin access required', code: 'FORBIDDEN' });
  next();
}

// GET /api/contact/enquiries?status=new — admin inbox, newest first.
router.get('/enquiries', authenticateToken, adminOnly, async (req, res, next) => {
  try {
    const status = STATUSES.includes(req.query.status) ? req.query.status : null;
    const limit  = Math.min(Math.max(parseInt(req.query.limit, 10) || 200, 1), 500);
    const { rows } = await pool.query(
      `SELECT id, first_name, surname AS company, email, phone, call_consent, message, status, created_at, updated_at
         FROM contact_enquiries
        WHERE ($1::text IS NULL OR status = $1)
        ORDER BY created_at DESC, id DESC
        LIMIT $2`,
      [status, limit]
    );
    const { rows: counts } = await pool.query(`SELECT status, count(*)::int AS n FROM contact_enquiries GROUP BY status`);
    res.json({ data: rows, counts: Object.fromEntries(counts.map((c) => [c.status, c.n])) });
  } catch (err) { next(err); }
});

// PATCH /api/contact/enquiries/:id  { status } — mark replied / closed / new.
router.patch('/enquiries/:id', authenticateToken, adminOnly, async (req, res, next) => {
  try {
    const { status } = req.body || {};
    if (!STATUSES.includes(status)) return res.status(422).json({ error: 'Status must be new, replied or closed', code: 'VALIDATION_ERROR' });
    if (!/^\d{1,18}$/.test(req.params.id)) return res.status(404).json({ error: 'Enquiry not found', code: 'NOT_FOUND' });
    const { rows: [row] } = await pool.query(
      `UPDATE contact_enquiries SET status = $1, updated_at = now() WHERE id = $2 RETURNING id, status, updated_at`,
      [status, req.params.id]
    );
    if (!row) return res.status(404).json({ error: 'Enquiry not found', code: 'NOT_FOUND' });
    res.json({ data: row });
  } catch (err) { next(err); }
});

module.exports = router;
