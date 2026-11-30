-- Client: "remove all the demo listings — not even a single demo item".
-- Hides the remaining 13 products created by scripts/seedDemoProducts.js (four seeded demo suppliers,
-- created 2026-06-08). The other six were hidden by 2026-11-27-hide-dummy-listings.sql.
-- Reversible: products are hidden (status 'inactive'), not deleted. The site only lists status = 'active'.
-- Undo: run the same statement with status 'active' / 'inactive' swapped.
UPDATE products
SET    status = 'inactive', updated_at = NOW()
WHERE  status = 'active'
  AND  supplier_company_id IN (
         SELECT id FROM companies
         WHERE  legal_name IN ('Coastal Spice Traders LLP', 'Moradabad Metal Crafts Co.',
                               'Noida Lighting Works Pvt Ltd', 'Saharanpur Woodcraft Exports')
       )
  AND  name IN (
         'Malabar Black Pepper — Whole, Export Grade (650 g/l)',
         'Kashmiri Red Chilli Powder — 1 kg Pouches, Carton of 20',
         'High-Curcumin Organic Turmeric Powder',
         'Premium 1121 Sella Basmati Rice — 25 kg Bags',
         'Hand-Engraved Brass Decorative Bowls — Set of 4',
         'Hammered Copper Moscow Mule Mugs — Bulk Pack of 24',
         'Hand-Carved Wood & Iron Wall Décor Panels',
         '12 W LED Panel Lights — Cool White, Carton of 40',
         'Solar Garden Pathway Lights — Weatherproof, Pack of 20',
         'Smart RGB LED Strip Lights — 5 m Reels, Carton of 30',
         'Sheesham Wood Dining Chair Sets — Set of 6',
         'Foldable Teak Wood Coffee Tables',
         'Hand-Carved Wooden Jewellery Boxes — Bulk Lot of 50'
       );
