-- Messages sent from the public Contact us page, for staff to read and follow up.

CREATE TABLE contact_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  topic TEXT NOT NULL CONSTRAINT contact_messages_topic_check
    CHECK (topic IN ('general', 'support', 'verification', 'partnership', 'advertising', 'feedback')),
  name TEXT NOT NULL CONSTRAINT contact_messages_name_check CHECK (char_length(name) BETWEEN 2 AND 120),
  -- At least one way to reply.
  email TEXT CONSTRAINT contact_messages_email_check CHECK (char_length(email) <= 200),
  phone TEXT CONSTRAINT contact_messages_phone_check CHECK (char_length(phone) <= 40),
  organisation TEXT CONSTRAINT contact_messages_organisation_check CHECK (char_length(organisation) <= 160),
  message TEXT NOT NULL CONSTRAINT contact_messages_message_check CHECK (char_length(message) BETWEEN 10 AND 4000),
  -- The trader who sent it, when they were signed in.
  account_id TEXT REFERENCES accounts (id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'New' CONSTRAINT contact_messages_status_check CHECK (status IN ('New', 'Handled')),
  handled_by TEXT,
  handled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT contact_messages_reply_check CHECK (email IS NOT NULL OR phone IS NOT NULL)
);

CREATE INDEX contact_messages_status_idx ON contact_messages (status, created_at DESC);
