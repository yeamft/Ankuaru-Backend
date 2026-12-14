-- Listings imported from the old site stored their product as
-- "Export Coffee / ኤክስፖርት ቡና". Link each to its catalog product where the
-- English name matches, and keep only the English name otherwise, so pages
-- show the product in the reader's language only.
UPDATE listings l
SET product = cp.key, product_id = cp.id
FROM catalog_products cp
WHERE l.product LIKE '% / %'
  AND cp.category_id = l.category
  AND lower(cp.name) = lower(trim(split_part(l.product, ' / ', 1)));

UPDATE listings
SET product = trim(split_part(product, ' / ', 1))
WHERE product LIKE '% / %';
