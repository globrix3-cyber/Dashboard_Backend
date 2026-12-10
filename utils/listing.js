// When a product is visible to buyers: it is Active AND its supplier is not suspended.
// Admins suspend a supplier by deactivating the user account (users.is_active = false), so
// products drop out of every public list while suspended and come back on reactivation.

/** SQL condition: the product (table alias `p` by default) is publicly listed. */
const listedSql = (alias = 'p') => `(${alias}.status = 'active' AND EXISTS (
  SELECT 1 FROM company_users l_cu
  JOIN users     l_u  ON l_u.id  = l_cu.user_id
  JOIN companies l_co ON l_co.id = l_cu.company_id
  WHERE l_cu.company_id = ${alias}.supplier_company_id
    AND l_cu.is_active AND l_u.is_active AND l_co.is_active))`;

module.exports = { listedSql };
