-- Reader comments on published insights (news stories). Commenting needs an
-- account, so every comment can be moderated, but a reader may hide their name:
-- an anonymous comment is shown as "Anonymous" and its author is never sent out.
CREATE TABLE IF NOT EXISTS news_post_comments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  post_id uuid NOT NULL REFERENCES news_posts(id) ON DELETE CASCADE,
  trader_id text NOT NULL REFERENCES traders(id) ON DELETE CASCADE,
  body text NOT NULL CHECK (char_length(body) BETWEEN 2 AND 2000),
  anonymous boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS news_post_comments_post_idx ON news_post_comments (post_id, created_at);
CREATE INDEX IF NOT EXISTS news_post_comments_trader_idx ON news_post_comments (trader_id, created_at);
