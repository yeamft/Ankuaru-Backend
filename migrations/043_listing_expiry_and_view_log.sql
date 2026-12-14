-- Traders choose when their listing stops showing on the market. Listings
-- without a date (older and imported ones) stay live until closed.
ALTER TABLE listings ADD COLUMN IF NOT EXISTS expires_at date;
CREATE INDEX IF NOT EXISTS listings_expires_at_idx ON listings (expires_at) WHERE expires_at IS NOT NULL;

-- Owners no longer get a notification for each view. Each view is logged
-- instead, and shown on the owner's Activity page.
CREATE TABLE IF NOT EXISTS listing_views (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  listing_id text NOT NULL REFERENCES listings (id) ON DELETE CASCADE,
  -- The signed-in viewer, or null for a visitor.
  viewer_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS listing_views_listing_idx ON listing_views (listing_id, created_at DESC);

DELETE FROM notifications WHERE kind = 'listing_viewed';
DROP INDEX IF EXISTS notifications_unread_listing_view_idx;

-- For now, verified traders' listings go live without staff approval. Staff
-- can turn approval back on in Settings.
UPDATE platform_settings
SET setting_value = setting_value || '{"autoPublishVerified": true}'::jsonb
WHERE setting_key = 'marketplace';
