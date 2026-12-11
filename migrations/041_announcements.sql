-- Announcements staff post to traders. Publishing copies one into each
-- recipient's notifications; withdrawing deletes it and those copies.

CREATE TABLE announcements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title TEXT NOT NULL CONSTRAINT announcements_title_check CHECK (char_length(title) BETWEEN 3 AND 140),
  body TEXT NOT NULL CONSTRAINT announcements_body_check CHECK (char_length(body) BETWEEN 1 AND 2000),
  audience TEXT NOT NULL DEFAULT 'all'
    CONSTRAINT announcements_audience_check CHECK (audience IN ('all', 'buyers', 'sellers', 'verified')),
  -- An optional page on the site to open, such as /explore/offers or /resources.
  link TEXT CONSTRAINT announcements_link_check CHECK (link ~ '^/[^/]' AND char_length(link) <= 300),
  created_by TEXT,
  recipients INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX announcements_created_idx ON announcements (created_at DESC);

ALTER TABLE notifications ADD COLUMN announcement_id UUID REFERENCES announcements (id) ON DELETE CASCADE;
CREATE INDEX notifications_announcement_idx ON notifications (announcement_id) WHERE announcement_id IS NOT NULL;

ALTER TABLE notifications DROP CONSTRAINT notifications_kind_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_kind_check
  CHECK (kind IN ('listing_alert', 'lot_dispatched', 'lot_discrepancy', 'lot_recall', 'resource_access',
                  'listing_viewed', 'announcement'));
