const express = require('express');
const router = express.Router();
const { body, validationResult } = require('express-validator');

const { authenticateToken: authenticate, optionalAuth } = require('../middleware/auth');
const pool = require('../config/db');
const productModel = require('../models/product');
const logger = require('../utils/logger');
const rateLimit = require('express-rate-limit');
const bulk = require('../utils/bulkProducts');
const { productView } = require('../utils/userActivity');

// Validation helper
function validationGuard(req, res) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(422).json({ 
      error: errors.array()[0].msg, 
      code: 'VALIDATION_ERROR' 
    });
  }
  return false;
}

// Supplier guard
function supplierOnly(req, res, next) {
  if (!req.user || req.user.role !== 'supplier') {
    return res.status(403).json({ error: 'Suppliers only', code: 'FORBIDDEN' });
  }
  next();
}

/* ====================== CATEGORIES ====================== */
// GET /api/products/categories
router.get('/categories', async (req, res, next) => {
  try {
    const categories = await productModel.getCategories();
    res.json({ message: 'Categories fetched', data: categories });
  } catch (err) { 
    next(err); 
  }
});

// GET /api/products/categories/:id/attributes
router.get('/categories/:id/attributes', async (req, res, next) => {
  try {
    const attrs = await productModel.getCategoryAttributes(req.params.id);
    res.json({ message: 'Attributes fetched', data: attrs });
  } catch (err) { 
    next(err); 
  }
});

/* ====================== TAGS ====================== */
// GET /api/products/tags
router.get('/tags', authenticate, async (req, res, next) => {
  try {
    const tags = await productModel.getAllTags();
    res.json({ message: 'Tags fetched', data: tags });
  } catch (err) { 
    next(err); 
  }
});

// POST /api/products/tags
router.post(
  '/tags',
  authenticate,
  supplierOnly,
  body('name').trim().notEmpty().withMessage('Tag name is required'),
  async (req, res, next) => {
    if (validationGuard(req, res)) return;
    try {
      const tag = await productModel.upsertTag(req.body.name);
      res.status(201).json({ message: 'Tag created/updated', data: tag });
    } catch (err) { 
      next(err); 
    }
  }
);

/* ====================== PRODUCTS ====================== */

// GET /api/products — public browsing (Faire-style); personalizes when signed in
router.get('/', optionalAuth, async (req, res, next) => {
  try {
    const requested = Number.parseInt(req.query.limit, 10);
    const products = await productModel.findAll({
      userId: req.user?.user_id,
      role:   req.user?.role,
      limit:  requested > 0 ? Math.min(requested, 100) : null,
    });
    // Lists only need the name, facts and cover photo. The full description and every photo come
    // with ?full=1 (or from GET /:id): this keeps the list about a fifth of the size.
    const full = req.query.full === '1';
    const data = (products || []).map(p => (full ? p : {
      ...p,
      description: undefined,
      images: Array.isArray(p.images) ? p.images.slice(0, 1).map(({ image_url, alt_text, sort_order }) => ({ image_url, alt_text, sort_order })) : p.images,
    }));
    res.json({ message: 'Products fetched', data });
  } catch (err) { 
    next(err); 
  }
});

// POST /api/products
router.post(
  '/',
  authenticate,
  supplierOnly,
  [
    body('name').trim().notEmpty().withMessage('Product name is required'),
    body('category_id').notEmpty().withMessage('Category is required'),
    body('min_order_quantity').isNumeric().withMessage('Min order quantity must be a number'),
  ],
  async (req, res, next) => {
    if (validationGuard(req, res)) return;
    try {
      const product = await productModel.create(req.user.user_id, req.body);
      logger.success(`Product created: ${product?.id}`);
      res.status(201).json({ message: 'Product created', data: product });
    } catch (err) { 
      next(err); 
    }
  }
);

/* ====================== BULK UPLOAD (spreadsheet) ====================== */
// Every /bulk request, counted before the (up to 5 MB) body is read.
const bulkRequestLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 450,
  keyGenerator: (req) => `bulk-all:${req.user.user_id}`,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many uploads in a short time. Please wait a few minutes and continue.', code: 'RATE_LIMITED' },
});

// Checks (dry runs) are cheap but parse up to 1,000 rows; saves carry at most 10 rows each.
const bulkLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: (req) => (req.body?.dryRun === false ? 400 : 40),
  keyGenerator: (req) => `bulk:${req.user.user_id}:${req.body?.dryRun === false ? 'save' : 'check'}`,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many uploads in a short time. Please wait a few minutes and continue.', code: 'RATE_LIMITED' },
});

// POST /api/products/bulk  { rows: [...], dryRun: true|false }
// dryRun (default) only checks every row; with dryRun false, up to 10 rows are saved (photo links
// copied to Cloudinary first). Each row is saved or rejected on its own.
router.post('/bulk', authenticate, supplierOnly, bulkRequestLimiter, express.json({ limit: '5mb' }), bulkLimiter, async (req, res, next) => {
  try {
    const rows   = req.body?.rows;
    const dryRun = req.body?.dryRun !== false;
    const max    = dryRun ? bulk.MAX_ROWS : bulk.MAX_IMPORT_ROWS;
    if (!Array.isArray(rows) || !rows.length) {
      return res.status(422).json({ error: 'The file has no product rows', code: 'VALIDATION_ERROR' });
    }
    if (rows.length > max) {
      return res.status(422).json({ error: `At most ${max} rows at a time`, code: 'VALIDATION_ERROR' });
    }

    const userId = req.user.user_id;
    const { rows: [link] } = await pool.query(`SELECT company_id FROM company_users WHERE user_id = $1 LIMIT 1`, [userId]);
    if (!link) {
      return res.status(403).json({ error: 'Complete your company profile before adding products', code: 'NO_COMPANY' });
    }
    const [categories, { rows: names }] = await Promise.all([
      productModel.getCategories(),
      pool.query(`SELECT lower(name) AS name FROM products WHERE supplier_company_id = $1`, [link.company_id]),
    ]);
    const results = bulk.validateRows(rows, { categories, existingNames: new Set(names.map(n => n.name)) });

    if (dryRun) {
      return res.json({ message: 'Rows checked', data: { rows: results } });
    }

    const saved = [];
    for (const r of results) {
      if (r.skip) { saved.push({ row: r.row, ok: false, skipped: true, errors: [r.skip] }); continue; }
      if (r.errors.length) { saved.push({ row: r.row, ok: false, errors: r.errors }); continue; }
      try {
        const { image_links: links, category_name: _c, ...product } = r.product;
        const urls = links.length ? await bulk.importImages(links, userId) : [];
        product.images = urls.map((image_url, n) => ({ image_url, alt_text: `${product.name} — photo ${n + 1}` }));
        const created = await productModel.create(userId, product);
        saved.push({ row: r.row, ok: true, id: created?.id, warnings: r.warnings });
      } catch (err) {
        if (!err.status || err.status >= 500) logger.error('Bulk product row failed', { row: r.row, message: err.message });
        saved.push({ row: r.row, ok: false, errors: [err.status && err.status < 500 ? err.message : 'Could not save this row — please try again'] });
      }
    }
    logger.info(`Bulk upload by ${userId}: ${saved.filter(s => s.ok).length}/${saved.length} saved`);
    res.json({ message: 'Rows processed', data: { rows: saved } });
  } catch (err) {
    next(err);
  }
});

// GET /api/products/:id — public browsing (Faire-style); personalizes when signed in
router.get('/:id', optionalAuth, async (req, res, next) => {
  try {
    const product = await productModel.findById(req.params.id);
    const notFound = () => res.status(404).json({ error: 'Product not found', code: 'NOT_FOUND' });
    if (!product) return notFound();
    if (product.is_listed) productView(req, product.id); // signed-in buyers only; guests are not recorded
    // Hidden, draft or suspended-supplier listings are visible only to their own supplier and to admins.
    if (!product.is_listed && req.user?.role !== 'admin') {
      if (!req.user) return notFound();
      const { rows: [own] } = await pool.query(
        `SELECT 1 FROM company_users WHERE user_id = $1 AND company_id = $2 LIMIT 1`,
        [req.user.user_id, product.supplier_company_id]
      );
      if (!own) return notFound();
    }
    res.json({ message: 'Product fetched', data: product });
  } catch (err) { 
    next(err); 
  }
});

// PUT /api/products/:id
router.put('/:id', authenticate, supplierOnly, async (req, res, next) => {
  try {
    const product = await productModel.update(req.user.user_id, req.params.id, req.body);
    res.json({ message: 'Product updated', data: product });
  } catch (err) {
    next(err);
  }
});

// DELETE /api/products/:id
router.delete('/:id', authenticate, supplierOnly, async (req, res, next) => {
  try {
    await productModel.remove(req.user.user_id, req.params.id);
    res.json({ message: 'Product deleted successfully' });
  } catch (err) {
    next(err);
  }
});

module.exports = router;