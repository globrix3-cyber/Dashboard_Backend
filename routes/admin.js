const express = require('express');
const router  = express.Router();
const pool    = require('../config/db');
const { authenticateToken } = require('../middleware/auth');

function adminOnly(req, res, next) {
  if (req.user?.role !== 'admin') {
    return res.status(403).json({ error: 'Admin access required', code: 'FORBIDDEN' });
  }
  next();
}

/* ── Users ─────────────────────────────────────────────────────────────────── */

// GET /api/admin/users
router.get('/users', authenticateToken, adminOnly, async (req, res, next) => {
  try {
    const { page = 1, search, role, status } = req.query;
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 500);
    const offset = (page - 1) * parseInt(limit);

    const conds  = [];
    const vals   = [];
    let   idx    = 1;

    if (search) {
      conds.push(`(u.email ILIKE $${idx} OR u.full_name ILIKE $${idx})`);
      vals.push(`%${search}%`); idx++;
    }
    if (role)              { conds.push(`r.name = $${idx++}`);     vals.push(role); }
    if (status === 'active')    conds.push(`u.is_active = true`);
    if (status === 'suspended') conds.push(`u.is_active = false`);

    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    vals.push(parseInt(limit), offset);

    const { rows } = await pool.query(
      `SELECT u.id, u.email, u.full_name, u.phone_number, u.is_active, u.created_at,
              r.name AS role,
              c.legal_name AS company, c.city,
              GREATEST(ev.last_active, (SELECT max(s.created_at) FROM user_sessions s WHERE s.user_id = u.id)) AS last_active,
              COALESCE(ev.last_country, c.country) AS country,
              COALESCE(ev.views_30d, 0) AS views_30d
       FROM users u
       LEFT JOIN roles r ON r.id = u.role_id
       LEFT JOIN company_users cu ON cu.user_id = u.id AND cu.is_active = true
       LEFT JOIN companies c ON c.id = cu.company_id
       LEFT JOIN LATERAL (
         SELECT max(e.created_at) AS last_active,
                (array_agg(e.country ORDER BY e.created_at DESC) FILTER (WHERE e.country IS NOT NULL))[1] AS last_country,
                count(*) FILTER (WHERE e.event = 'product_view' AND e.created_at > now() - interval '30 days')::int AS views_30d
         FROM user_events e WHERE e.user_id = u.id
       ) ev ON true
       ${where}
       ORDER BY u.created_at DESC
       LIMIT $${idx++} OFFSET $${idx++}`,
      vals
    );

    const { rows: [{ count }] } = await pool.query(`SELECT COUNT(*)::int AS count FROM users`);
    res.json({ data: rows, total: count });
  } catch (err) { next(err); }
});

// PATCH /api/admin/users/:id/suspend
router.patch('/users/:id/suspend', authenticateToken, adminOnly, async (req, res, next) => {
  try {
    const { rows: [user] } = await pool.query(
      `UPDATE users SET is_active = NOT is_active, updated_at = now()
       WHERE id = $1 RETURNING id, email, full_name, is_active`,
      [req.params.id]
    );
    if (!user) return res.status(404).json({ error: 'User not found', code: 'NOT_FOUND' });
    res.json({
      data: user,
      message: user.is_active ? 'User reactivated' : 'User suspended',
    });
  } catch (err) { next(err); }
});

// GET /api/admin/users/:id — full profile + onboarding answers
router.get('/users/:id', authenticateToken, adminOnly, async (req, res, next) => {
  try {
    const { rows: [user] } = await pool.query(
      `SELECT u.id, u.email, u.full_name, u.phone_number, u.is_active, u.created_at,
              r.name AS role,
              c.legal_name AS company, c.city, c.country
       FROM users u
       LEFT JOIN roles r ON r.id = u.role_id
       LEFT JOIN company_users cu ON cu.user_id = u.id AND cu.is_active = true
       LEFT JOIN companies c ON c.id = cu.company_id
       WHERE u.id = $1`,
      [req.params.id]
    );
    if (!user) return res.status(404).json({ error: 'User not found', code: 'NOT_FOUND' });

    const { rows: [onboarding] } = await pool.query(
      `SELECT role, answers FROM onboarding_responses WHERE user_id = $1 LIMIT 1`,
      [req.params.id]
    );

    const activity = await userActivity(user);
    res.json({ data: { ...user, onboarding_answers: onboarding?.answers || null, onboarding_role: onboarding?.role || null, activity } });
  } catch (err) { next(err); }
});

// Everything Admin → Users shows about one person's activity. Events come from user_events
// (scripts/sql/2026-12-20-user-events.sql); RFQs, orders, cart and samples belong to their company.
async function userActivity(user) {
  const id = user.id;
  const q = (sql, vals = [id]) => pool.query(sql, vals).then((r) => r.rows);
  const [[summary], recentViews, timeline, [counts], recentRfqs] = await Promise.all([
    q(`SELECT count(*) FILTER (WHERE event = 'login')::int AS logins,
             count(*) FILTER (WHERE event = 'login' AND created_at > now() - interval '30 days')::int AS logins_30d,
             count(DISTINCT (created_at AT TIME ZONE 'Asia/Kolkata')::date) FILTER (WHERE created_at > now() - interval '30 days')::int AS active_days_30d,
             count(*) FILTER (WHERE event = 'product_view')::int AS product_views,
             count(DISTINCT product_id) FILTER (WHERE event = 'product_view')::int AS products_viewed,
             GREATEST(max(created_at), (SELECT max(s.created_at) FROM user_sessions s WHERE s.user_id = $1)) AS last_active,
             min(created_at) AS tracking_since,
             (array_agg(country ORDER BY created_at DESC) FILTER (WHERE country IS NOT NULL))[1] AS last_country,
             (array_agg(device  ORDER BY created_at DESC) FILTER (WHERE device  IS NOT NULL))[1] AS last_device,
             COALESCE(array_agg(DISTINCT country) FILTER (WHERE country IS NOT NULL), '{}') AS countries,
             COALESCE(array_agg(DISTINCT device)  FILTER (WHERE device  IS NOT NULL), '{}') AS devices
        FROM user_events WHERE user_id = $1`),
    q(`SELECT p.id, p.name, count(*)::int AS times, max(e.created_at) AS last_viewed
        FROM user_events e JOIN products p ON p.id = e.product_id
       WHERE e.user_id = $1 AND e.event = 'product_view'
       GROUP BY p.id, p.name ORDER BY max(e.created_at) DESC LIMIT 20`),
    q(`SELECT * FROM (
        SELECT e.event AS kind, e.created_at AS at, p.name AS detail, e.product_id AS ref, e.country, e.device
          FROM user_events e LEFT JOIN products p ON p.id = e.product_id
         WHERE e.user_id = $1 AND e.event <> 'active'
        UNION ALL
        SELECT 'wishlist', w.created_at, p.name, w.product_id, NULL, NULL
          FROM wishlist_items w JOIN products p ON p.id = w.product_id WHERE w.user_id = $1
        UNION ALL
        SELECT 'rfq', r.created_at, r.title, r.id, NULL, NULL
          FROM rfqs r JOIN company_users cu ON cu.company_id = r.buyer_company_id AND cu.user_id = $1
        UNION ALL
        SELECT 'order', o.created_at, o.order_number, o.id, NULL, NULL
          FROM orders o JOIN company_users cu ON cu.company_id = o.buyer_company_id AND cu.user_id = $1
        UNION ALL
        SELECT 'enquiry', ce.created_at, left(ce.message, 120), NULL, NULL, NULL
          FROM contact_enquiries ce WHERE lower(ce.email) = lower($2)
      ) t ORDER BY at DESC LIMIT 60`, [id, user.email]),
    q(`SELECT
        (SELECT count(*)::int FROM wishlist_items WHERE user_id = $1) AS wishlist,
        (SELECT count(*)::int FROM cart_items ci JOIN company_users cu ON cu.company_id = ci.buyer_company_id AND cu.user_id = $1) AS cart_items,
        (SELECT count(*)::int FROM rfqs r JOIN company_users cu ON cu.company_id = r.buyer_company_id AND cu.user_id = $1) AS rfqs,
        (SELECT count(*)::int FROM orders o JOIN company_users cu ON cu.company_id = o.buyer_company_id AND cu.user_id = $1) AS orders,
        (SELECT count(*)::int FROM sample_requests sr JOIN company_users cu ON cu.company_id = sr.buyer_company_id AND cu.user_id = $1) AS samples,
        (SELECT count(*)::int FROM messages WHERE sender_user_id = $1) AS messages_sent,
        (SELECT count(*)::int FROM rfq_responses rr JOIN company_users cu ON cu.company_id = rr.supplier_company_id AND cu.user_id = $1) AS quotes_sent,
        (SELECT count(*)::int FROM products p JOIN company_users cu ON cu.company_id = p.supplier_company_id AND cu.user_id = $1) AS products_listed,
        (SELECT count(*)::int FROM products p JOIN company_users cu ON cu.company_id = p.supplier_company_id AND cu.user_id = $1 WHERE p.status = 'active') AS products_active,
        (SELECT count(*)::int FROM contact_enquiries WHERE lower(email) = lower($2)) AS enquiries`, [id, user.email]),
    q(`SELECT r.id, r.title, r.status, r.quantity, r.quantity_unit, r.created_at
        FROM rfqs r JOIN company_users cu ON cu.company_id = r.buyer_company_id AND cu.user_id = $1
       ORDER BY r.created_at DESC LIMIT 5`),
  ]);
  return { summary, counts, recent_views: recentViews, recent_rfqs: recentRfqs, timeline };
}

// GET /api/admin/traffic?days=30 — anonymous website traffic (guests and signed-in), from utils/traffic.
router.get('/traffic', authenticateToken, adminOnly, async (req, res, next) => {
  try {
    const days = Math.min(Math.max(parseInt(req.query.days, 10) || 30, 7), 90);
    const data = await require('../utils/traffic').report(days);
    const ids = data.products.map((p) => p.key);
    const { rows } = ids.length
      ? await pool.query('SELECT id::text, name FROM products WHERE id = ANY($1::uuid[])', [ids])
      : { rows: [] };
    const names = Object.fromEntries(rows.map((r) => [r.id, r.name]));
    data.products = data.products.map((p) => ({ ...p, name: names[p.key] || 'Removed product' }));
    res.json({ data });
  } catch (err) { next(err); }
});

/* ── Companies ─────────────────────────────────────────────────────────────── */

// GET /api/admin/companies
router.get('/companies', authenticateToken, adminOnly, async (req, res, next) => {
  try {
    const { page = 1, limit = 20, verified_status, search } = req.query;
    const offset = (page - 1) * parseInt(limit);

    const conds = ['c.is_active = true'];
    const vals  = [];
    let   idx   = 1;

    if (verified_status) { conds.push(`c.verified_status = $${idx++}`); vals.push(verified_status); }
    if (search)          { conds.push(`c.legal_name ILIKE $${idx++}`);  vals.push(`%${search}%`);   }

    vals.push(parseInt(limit), offset);

    const { rows } = await pool.query(
      `SELECT c.*,
         (SELECT COUNT(*)::int FROM products p WHERE p.supplier_company_id = c.id AND p.status = 'active') AS product_count,
         (SELECT u.email FROM company_users cu JOIN users u ON u.id = cu.user_id WHERE cu.company_id = c.id AND cu.is_active = true LIMIT 1) AS owner_email
       FROM companies c
       WHERE ${conds.join(' AND ')}
       ORDER BY c.created_at DESC
       LIMIT $${idx++} OFFSET $${idx++}`,
      vals
    );
    res.json({ data: rows });
  } catch (err) { next(err); }
});

// GET /api/admin/verifications  — pending KYC queue
router.get('/verifications', authenticateToken, adminOnly, async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT c.id, c.legal_name, c.city, c.country, c.verified_status,
              c.created_at, c.employee_count, c.is_buyer, c.is_supplier,
         (SELECT crn.reg_number
          FROM company_registration_numbers crn
          WHERE crn.company_id = c.id AND crn.reg_type = 'gst' LIMIT 1) AS gst_number,
         (SELECT crn.reg_number
          FROM company_registration_numbers crn
          WHERE crn.company_id = c.id AND crn.reg_type = 'pan' LIMIT 1) AS pan_number,
         u.email    AS owner_email,
         u.full_name AS owner_name
       FROM companies c
       LEFT JOIN company_users cu ON cu.company_id = c.id AND cu.is_active = true
       LEFT JOIN users u ON u.id = cu.user_id
       WHERE c.verified_status IN ('pending', 'under_review') AND c.is_active = true
       ORDER BY c.created_at ASC`
    );
    res.json({ data: rows });
  } catch (err) { next(err); }
});

// PATCH /api/admin/companies/:id/verify
router.patch('/companies/:id/verify', authenticateToken, adminOnly, async (req, res, next) => {
  try {
    const { status, notes } = req.body;
    if (!['verified', 'rejected'].includes(status)) {
      return res.status(400).json({ error: 'status must be verified or rejected', code: 'VALIDATION_ERROR' });
    }

    const { rows: [company] } = await pool.query(
      `UPDATE companies
       SET verified_status = $1, review_notes = $2,
           reviewed_at = now(), reviewed_by = $3, updated_at = now()
       WHERE id = $4
       RETURNING id, legal_name, verified_status, city`,
      [status, notes || null, req.user.user_id, req.params.id]
    );
    if (!company) return res.status(404).json({ error: 'Company not found', code: 'NOT_FOUND' });

    req.io?.to(`company:${company.id}`).emit('kyc:updated', { id: company.id, verified_status: company.verified_status });
    res.json({ data: company, message: `Company ${status}` });
  } catch (err) { next(err); }
});

/* ── Catalogue categories ──────────────────────────────────────────────────── */
const { CATALOG_FROM, inCatalogSql, slugify } = require('../utils/catalogCategories');

const httpError = (status, error, code = 'VALIDATION_ERROR') => Object.assign(new Error(error), { status, code });

function cleanName(raw) {
  const name = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
  if (name.length < 2 || name.length > 80) throw httpError(422, 'Category name must be 2 to 80 characters');
  return name;
}

async function assertNameFree(client, name, exceptId = null) {
  const { rows } = await client.query(
    `SELECT 1 FROM categories WHERE parent_id IS NULL AND lower(name) = lower($1) AND ($2::uuid IS NULL OR id <> $2) LIMIT 1`,
    [name, exceptId]
  );
  if (rows.length) throw httpError(409, `A category called "${name}" already exists`, 'DUPLICATE');
}

async function uniqueSlug(client, name) {
  const base = slugify(name);
  for (let n = 1; n < 100; n++) {
    const slug = n === 1 ? base : `${base}-${n}`;
    const { rows } = await client.query('SELECT 1 FROM categories WHERE slug = $1', [slug]);
    if (!rows.length) return slug;
  }
  return `${base}-${Date.now()}`;
}

async function catalogCategory(client, id) {
  const { rows: [cat] } = await client.query(`SELECT * FROM categories c WHERE c.id = $1 AND ${inCatalogSql('c')}`, [id]);
  if (!cat) throw httpError(404, 'Category not found', 'NOT_FOUND');
  return cat;
}

// GET /api/admin/categories — catalogue categories in display order, with how many products use each
router.get('/categories', authenticateToken, adminOnly, async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT c.id, c.name, c.slug, c.sort_order, c.created_at,
              (SELECT COUNT(*)::int FROM products p WHERE p.category_id = c.id OR p.category_id IN (SELECT id FROM categories s WHERE s.parent_id = c.id)) AS product_count,
              (SELECT COUNT(*)::int FROM products p WHERE (p.category_id = c.id OR p.category_id IN (SELECT id FROM categories s WHERE s.parent_id = c.id)) AND p.status = 'active') AS live_count
       FROM categories c WHERE ${inCatalogSql('c')} AND c.is_active
       ORDER BY c.sort_order, c.name`
    );
    res.json({ data: rows });
  } catch (err) { next(err); }
});

// POST /api/admin/categories { name } — added at the end of the list
router.post('/categories', authenticateToken, adminOnly, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const name = cleanName(req.body?.name);
    await client.query('BEGIN');
    await client.query('LOCK TABLE categories IN SHARE ROW EXCLUSIVE MODE');
    await assertNameFree(client, name);
    const { rows: [{ next: sortOrder }] } = await client.query(
      `SELECT GREATEST(COALESCE(MAX(sort_order), $1), $1) + 1 AS next FROM categories c WHERE ${inCatalogSql('c')}`, [CATALOG_FROM]
    );
    const { rows: [cat] } = await client.query(
      `INSERT INTO categories (name, slug, parent_id, sort_order, is_active) VALUES ($1, $2, NULL, $3, true)
       RETURNING id, name, slug, sort_order`,
      [name, await uniqueSlug(client, name), sortOrder]
    );
    await client.query('COMMIT');
    res.status(201).json({ data: { ...cat, product_count: 0, live_count: 0 }, message: 'Category added' });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    next(err);
  } finally { client.release(); }
});

// PATCH /api/admin/categories/:id { name } — rename (products stay in it)
router.patch('/categories/:id', authenticateToken, adminOnly, async (req, res, next) => {
  try {
    const name = cleanName(req.body?.name);
    await catalogCategory(pool, req.params.id);
    await assertNameFree(pool, name, req.params.id);
    const { rows: [cat] } = await pool.query(
      'UPDATE categories SET name = $1 WHERE id = $2 RETURNING id, name, slug, sort_order', [name, req.params.id]
    );
    res.json({ data: cat, message: 'Category renamed' });
  } catch (err) { next(err); }
});

// POST /api/admin/categories/:id/move { direction: 'up' | 'down' } — swap with its neighbour
router.post('/categories/:id/move', authenticateToken, adminOnly, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const up = req.body?.direction === 'up';
    if (!up && req.body?.direction !== 'down') throw httpError(422, 'direction must be up or down');
    await client.query('BEGIN');
    await client.query('LOCK TABLE categories IN SHARE ROW EXCLUSIVE MODE');
    const cat = await catalogCategory(client, req.params.id);
    const { rows: [other] } = await client.query(
      `SELECT id, sort_order FROM categories c WHERE ${inCatalogSql('c')} AND c.is_active AND c.id <> $1
         AND (c.sort_order, c.name) ${up ? '<' : '>'} ($2, $3)
       ORDER BY c.sort_order ${up ? 'DESC' : 'ASC'}, c.name ${up ? 'DESC' : 'ASC'} LIMIT 1`,
      [cat.id, cat.sort_order, cat.name]
    );
    if (other) {
      // Equal sort orders can't swap, so nudge apart first (still within the catalogue range).
      const a = other.sort_order === cat.sort_order ? cat.sort_order + (up ? 1 : -1) : other.sort_order;
      await client.query('UPDATE categories SET sort_order = $1 WHERE id = $2', [a, cat.id]);
      await client.query('UPDATE categories SET sort_order = $1 WHERE id = $2', [cat.sort_order, other.id]);
    }
    await client.query('COMMIT');
    res.json({ data: { moved: Boolean(other) } });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    next(err);
  } finally { client.release(); }
});

// DELETE /api/admin/categories/:id — only when no product or buyer request uses it
router.delete('/categories/:id', authenticateToken, adminOnly, async (req, res, next) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('LOCK TABLE categories IN SHARE ROW EXCLUSIVE MODE');
    const cat = await catalogCategory(client, req.params.id);
    const { rows: [use] } = await client.query(
      `WITH ids AS (SELECT id FROM categories WHERE id = $1 OR parent_id = $1)
       SELECT (SELECT COUNT(*)::int FROM products WHERE category_id IN (SELECT id FROM ids)) AS products,
              (SELECT COUNT(*)::int FROM rfqs     WHERE category_id IN (SELECT id FROM ids)) AS rfqs`,
      [cat.id]
    );
    if (use.products || use.rfqs) {
      const parts = [use.products && `${use.products} product${use.products === 1 ? '' : 's'}`, use.rfqs && `${use.rfqs} buyer request${use.rfqs === 1 ? '' : 's'}`].filter(Boolean);
      throw httpError(409, `"${cat.name}" is used by ${parts.join(' and ')}. Move them to another category first, then remove it.`, 'IN_USE');
    }
    await client.query('DELETE FROM categories WHERE id = $1', [cat.id]);
    await client.query('COMMIT');
    res.json({ message: 'Category removed' });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    next(err);
  } finally { client.release(); }
});

/* ── Platform Stats ─────────────────────────────────────────────────────���───── */

// GET /api/admin/stats — each query is independent so a missing table never kills the whole response
router.get('/stats', authenticateToken, adminOnly, async (req, res, next) => {
  const safe = async (q, fallback) => { try { const r = await pool.query(q); return r.rows[0]; } catch { return fallback; } };

  try {
    const [users, cos, products, orders, kyc] = await Promise.all([
      safe(`SELECT COUNT(*) FILTER (WHERE is_active = true)::int AS active FROM users`,                                                                                                          { active: 0 }),
      safe(`SELECT COUNT(*)::int AS total FROM companies WHERE is_active = true`,                                                                                                                { total: 0 }),
      safe(`SELECT COUNT(*)::int AS total FROM products WHERE status = 'active'`,                                                                                                                { total: 0 }),
      safe(`SELECT COUNT(*)::int AS active_orders, COALESCE(SUM(order_value) FILTER (WHERE created_at >= now() - interval '30 days'),0) AS monthly_revenue FROM orders`, { active_orders: 0, monthly_revenue: 0 }),
      safe(`SELECT COUNT(*)::int AS pending FROM companies WHERE verified_status = 'pending' AND is_active = true`,                                                                              { pending: 0 }),
    ]);

    const rev = Number(orders.monthly_revenue || 0);
    res.json({ data: {
      totalUsers:     users.active,
      totalCompanies: cos.total,
      totalProducts:  products.total,
      activeOrders:   orders.active_orders,
      monthlyRevenue: rev >= 10_000_000 ? `₹${(rev / 10_000_000).toFixed(1)} Cr`
                    : rev >= 100_000    ? `₹${(rev / 100_000).toFixed(1)}L`
                    : `₹${rev.toLocaleString('en-IN')}`,
      pendingKyc:     kyc.pending,
    }});
  } catch (err) { next(err); }
});

module.exports = router;
