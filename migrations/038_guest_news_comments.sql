-- Readers can comment on news stories without an account. A guest comment has
-- no trader; it carries the name the guest gave (or is anonymous), a hash of a
-- random key their browser keeps (so they can delete it again) and a hash of
-- their IP address (so guests can be rate limited). Neither hash is ever sent out.
ALTER TABLE news_post_comments ALTER COLUMN trader_id DROP NOT NULL;
ALTER TABLE news_post_comments ADD COLUMN guest_name text
  CONSTRAINT news_post_comments_guest_name_check CHECK (char_length(guest_name) BETWEEN 2 AND 60);
ALTER TABLE news_post_comments ADD COLUMN guest_key_hash text;
ALTER TABLE news_post_comments ADD COLUMN ip_hash text;
ALTER TABLE news_post_comments ADD CONSTRAINT news_post_comments_author_check
  CHECK (trader_id IS NOT NULL OR guest_key_hash IS NOT NULL);
CREATE INDEX IF NOT EXISTS news_post_comments_ip_idx ON news_post_comments (ip_hash, created_at)
  WHERE ip_hash IS NOT NULL;
