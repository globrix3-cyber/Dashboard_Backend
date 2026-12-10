// When a product is visible to buyers: it is Active, its company is active, and no account
// linked to the company is suspended. Admins suspend a supplier by deactivating their user
// account (users.is_active = false); a suspended member hides the whole company's products,
// so a second team account can't keep them listed. Reactivating brings them back unchanged.

/** SQL condition: the product (table alias `p` by default) is publicly listed. */
const listedSql = (alias = 'p') => `(${alias}.status = 'active'
  AND EXISTS (SELECT 1 FROM companies l_co WHERE l_co.id = ${alias}.supplier_company_id AND l_co.is_active)
  AND EXISTS (SELECT 1 FROM company_users l_cu JOIN users l_u ON l_u.id = l_cu.user_id
              WHERE l_cu.company_id = ${alias}.supplier_company_id AND l_cu.is_active AND l_u.is_active)
  AND NOT EXISTS (SELECT 1 FROM company_users l_cs JOIN users l_s ON l_s.id = l_cs.user_id
                  WHERE l_cs.company_id = ${alias}.supplier_company_id AND NOT l_s.is_active))`;

module.exports = { listedSql };
