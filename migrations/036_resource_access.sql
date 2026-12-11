-- Documents from named providers, some of them restricted. A restricted resource
-- shows its title, provider and summary to everyone; its body and link only to
-- traders whose access request an admin approved.

ALTER TABLE resources
  ADD COLUMN provider TEXT CONSTRAINT resources_provider_check CHECK (char_length(provider) BETWEEN 1 AND 120),
  ADD COLUMN access TEXT NOT NULL DEFAULT 'open' CONSTRAINT resources_access_check CHECK (access IN ('open', 'restricted'));

CREATE TABLE resource_access_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  resource_id UUID NOT NULL REFERENCES resources (id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  -- Why the trader needs the document, for the reviewing admin.
  reason TEXT NOT NULL CONSTRAINT resource_access_requests_reason_check CHECK (char_length(reason) BETWEEN 1 AND 500),
  status TEXT NOT NULL DEFAULT 'Pending'
    CONSTRAINT resource_access_requests_status_check CHECK (status IN ('Pending', 'Approved', 'Rejected')),
  -- Shown to the trader with the decision.
  decision_note TEXT CONSTRAINT resource_access_requests_note_check CHECK (char_length(decision_note) <= 500),
  decided_by TEXT,
  decided_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- One request per trader and document; asking again after a rejection reopens it.
  CONSTRAINT resource_access_requests_unique UNIQUE (resource_id, account_id)
);

CREATE INDEX resource_access_requests_status_idx ON resource_access_requests (status, created_at);
CREATE INDEX resource_access_requests_account_idx ON resource_access_requests (account_id, updated_at DESC);

-- Traders hear about the decision on their request.
ALTER TABLE notifications DROP CONSTRAINT notifications_kind_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_kind_check
  CHECK (kind IN ('listing_alert', 'lot_dispatched', 'lot_discrepancy', 'lot_recall', 'resource_access'));
ALTER TABLE notifications ADD COLUMN resource_id UUID REFERENCES resources (id) ON DELETE CASCADE;
