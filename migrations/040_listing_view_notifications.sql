-- Owners hear when their listings are viewed. Each listing keeps at most one
-- unread "listing_viewed" notification, which later views update in place.
ALTER TABLE notifications DROP CONSTRAINT notifications_kind_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_kind_check
  CHECK (kind IN ('listing_alert', 'lot_dispatched', 'lot_discrepancy', 'lot_recall', 'resource_access', 'listing_viewed'));

CREATE UNIQUE INDEX IF NOT EXISTS notifications_unread_listing_view_idx
  ON notifications (account_id, listing_id)
  WHERE kind = 'listing_viewed' AND read_at IS NULL;
