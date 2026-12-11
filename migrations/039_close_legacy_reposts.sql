-- Sellers often repost the same lot in the Telegram channels, and each post was
-- imported as its own listing. Close an active imported listing when the same
-- seller posted the same lot again within 30 days (same side, product, quantity
-- and grade, and the same region when both name one), keeping the newest post.
-- The importer applies the same rule to new imports (closeReposts in legacy/import.ts).
UPDATE listings AS old
SET status = 'Closed', review_note = 'Replaced by a newer post of the same lot from this seller.'
FROM listings AS new
WHERE new.source = 'legacy-ankuaru'
  AND new.status = 'Active'
  AND old.id <> new.id
  AND old.source = 'legacy-ankuaru'
  AND old.status = 'Active'
  AND old.owner_id = new.owner_id
  AND old.intent = new.intent
  AND lower(trim(old.product)) = lower(trim(new.product))
  AND lower(trim(coalesce(old.quantity, ''))) = lower(trim(coalesce(new.quantity, '')))
  AND lower(trim(coalesce(old.grade, ''))) = lower(trim(coalesce(new.grade, '')))
  AND (old.region IS NULL OR new.region IS NULL OR lower(trim(old.region)) = lower(trim(new.region)))
  AND old.created_at < new.created_at
  AND old.created_at >= new.created_at - interval '30 days';
