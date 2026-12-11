-- One matching engine for listing alerts. The rules that decide whether a listing
-- answers an alert move out of the trigger into `listing_matches_alert`, so the
-- trigger (which writes notifications) and the alert form's live preview
-- (POST /api/my-alerts/preview) give the same answer.
--
-- Alerts now also skip listings the public cannot see (the same rule as the
-- marketplace pages), so a notification never links to a hidden listing.

-- Whether the marketplace shows a listing: live, and posted by an active trader
-- who is verified (or imported from the old site) and trades on that side.
CREATE FUNCTION listing_is_public(l listings) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT l.status IN ('Active', 'Closing Soon') AND EXISTS (
    SELECT 1 FROM traders t
    WHERE t.id = l.owner_id
      AND t.status = 'Active'
      AND ((t.verified AND t.phone_verified) OR l.source = 'legacy-ankuaru')
      AND CASE WHEN l.intent = 'buy' THEN t.role IN ('buyer', 'both')
               ELSE t.role IN ('seller', 'both') END)
$$;

-- Whether a listing answers an alert's filters. `enabled` and who owns the alert
-- are left to the caller: a paused alert can still be previewed.
CREATE FUNCTION listing_matches_alert(l listings, a listing_alerts) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT coalesce(
    l.status = ANY (a.statuses)
    AND (a.intent IS NULL OR a.intent = l.intent)
    AND (cardinality(a.categories) = 0 OR l.category = ANY (a.categories))
    AND (cardinality(a.products) = 0 OR EXISTS (
      SELECT 1 FROM unnest(a.products) p
      WHERE alert_slug(p) IN (alert_slug(l.product), alert_slug(cp.name), alert_slug(l.product_id))))
    -- Option IDs are searched as words too ("east-wollega" → "east wollega").
    AND (a.keyword IS NULL OR position(lower(a.keyword) IN lower(concat_ws(' ',
      l.product, alert_label(l.product), cp.name, cp.name_am, l.description,
      l.region, alert_label(l.region), l.grade, l.process, alert_label(l.process), l.reference))) > 0)
    AND (cardinality(a.regions) = 0 OR EXISTS (
      SELECT 1 FROM unnest(a.regions) r WHERE alert_slug(r) = alert_slug(l.region)))
    AND (cardinality(a.processes) = 0 OR EXISTS (
      SELECT 1 FROM unnest(a.processes) p WHERE alert_slug(p) = alert_slug(l.process)))
    AND (cardinality(a.transaction_types) = 0 OR EXISTS (
      SELECT 1 FROM unnest(a.transaction_types) x WHERE alert_slug(x) = alert_slug(l.transaction_type)))
    AND (cardinality(a.grades) = 0 OR upper(btrim(l.grade)) = ANY (a.grades))
    -- Listings without a measurable quantity do not match a quantity range.
    AND (a.min_quantity IS NULL OR listing_quantity_quintals(l.quantity) >= a.min_quantity)
    AND (a.max_quantity IS NULL OR listing_quantity_quintals(l.quantity) <= a.max_quantity)
    AND (a.price_currency IS NULL OR (
      l.price_amount IS NOT NULL AND l.price_currency = a.price_currency
      AND (a.min_price IS NULL OR l.price_amount >= a.min_price)
      AND (a.max_price IS NULL OR l.price_amount <= a.max_price)))
    AND (a.seller_verification = 'any'
      OR (a.seller_verification = 'verified') = coalesce(t.verified, false)),
    false)
  FROM (SELECT 1) one
  -- The catalog's name for the product, found the same way the listing pages find it.
  LEFT JOIN LATERAL (
    SELECT c.name, c.name_am FROM catalog_products c
    WHERE c.id = l.product_id OR (c.category_id = l.category AND c.key = l.product)
    LIMIT 1
  ) cp ON true
  LEFT JOIN traders t ON t.id = l.owner_id
$$;

CREATE OR REPLACE FUNCTION notify_listing_alerts() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE
  product_name TEXT;
  created RECORD;
BEGIN
  IF NEW.status NOT IN ('Active', 'Closing Soon') THEN RETURN NULL; END IF;
  IF TG_OP = 'UPDATE' AND OLD.status = NEW.status THEN RETURN NULL; END IF;
  -- Alerts point at listings people can open.
  IF NOT listing_is_public(NEW) THEN RETURN NULL; END IF;

  SELECT c.name INTO product_name FROM catalog_products c
  WHERE c.id = NEW.product_id OR (c.category_id = NEW.category AND c.key = NEW.product)
  LIMIT 1;

  FOR created IN
    WITH inserted AS (
      INSERT INTO notifications (account_id, kind, title, body, listing_id, alert_id, listing_status)
      SELECT DISTINCT ON (a.account_id)
        a.account_id,
        'listing_alert',
        CASE WHEN NEW.status = 'Closing Soon' THEN 'Closing soon: '
             WHEN NEW.intent = 'sell' THEN 'For sale: '
             ELSE 'Wanted: ' END
          || coalesce(product_name, alert_label(btrim(split_part(NEW.product, ' / ', 1)))),
        concat_ws(' · ', alert_label(NEW.region), nullif(btrim(NEW.quantity), ''),
          'Matches "' || a.name || '"'),
        NEW.id,
        a.id,
        NEW.status
      FROM listing_alerts a
      JOIN traders t ON t.id = a.account_id AND t.status = 'Active'
      WHERE a.enabled
        AND a.account_id <> NEW.owner_id
        AND listing_matches_alert(NEW, a)
      ORDER BY a.account_id, a.created_at
      ON CONFLICT (account_id, listing_id, listing_status) WHERE kind = 'listing_alert' DO NOTHING
      RETURNING id, account_id
    )
    SELECT id, account_id FROM inserted
  LOOP
    -- Delivered to open event streams once the transaction commits.
    PERFORM pg_notify('ankuaru_events', json_build_object(
      'id', 'evt_' || created.id,
      'event_type', 'notification.created',
      'recipient_user_id', created.account_id,
      'notification_id', created.id,
      'occurred_at', now()
    )::TEXT);
  END LOOP;
  RETURN NULL;
END;
$$;
