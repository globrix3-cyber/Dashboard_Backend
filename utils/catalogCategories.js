// The categories shown to buyers (products sidebar, categories page, seller form, Excel template)
// are the top-level categories with sort_order >= CATALOG_FROM. The client's own list was created
// at 101-112; the older seed categories (1-10) stay for products already filed under them.
// Admins add, rename, reorder and remove catalogue categories from Admin -> Categories.
const CATALOG_FROM = 100;

/** SQL: true when category alias `c` is a catalogue category. */
const inCatalogSql = (alias = 'c') => `(${alias}.parent_id IS NULL AND ${alias}.sort_order >= ${CATALOG_FROM})`;

function slugify(name) {
  return name.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 150) || 'category';
}

module.exports = { CATALOG_FROM, inCatalogSql, slugify };
