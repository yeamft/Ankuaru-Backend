-- Blockchain integration: wallets linked to accounts, and the outbox of
-- transactions the chain worker sends (batch registration, event attestation,
-- custody transfers, recalls).

-- A self-custody wallet, linked only after the account signs a nonce with it.
ALTER TABLE accounts ADD COLUMN wallet_address TEXT UNIQUE
  CHECK (wallet_address ~ '^0x[0-9a-f]{40}$');
ALTER TABLE accounts ADD COLUMN wallet_linked_at TIMESTAMPTZ;

-- One-time messages to sign. The exact message is kept, so verification never parses it.
CREATE TABLE wallet_nonces (
  nonce TEXT PRIMARY KEY CHECK (nonce ~ '^[A-Za-z0-9]{16,64}$'),
  purpose TEXT NOT NULL CHECK (purpose IN ('link', 'sign_in')),
  address TEXT NOT NULL CHECK (address ~ '^0x[0-9a-f]{40}$'),
  -- The signed-in account a link is for; null for sign-in.
  account_id TEXT REFERENCES accounts(id) ON DELETE CASCADE,
  message TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  CONSTRAINT wallet_nonces_account_check CHECK ((purpose = 'link') = (account_id IS NOT NULL))
);
CREATE INDEX wallet_nonces_expiry_idx ON wallet_nonces (expires_at);

-- Written in the same transaction as the operation it anchors. The worker sends
-- a job only once every earlier job touching any of the same lots is confirmed,
-- so the chain sees each lot's history (and its parents' before it) in order.
CREATE TABLE chain_jobs (
  id BIGSERIAL PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN (
    'originate', 'process', 'split', 'combine', 'dispatch', 'receive',
    'transfer_ownership', 'close', 'recall'
  )),
  operation_id UUID NOT NULL UNIQUE REFERENCES lot_operations(id),
  lot_ids UUID[] NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'submitted', 'confirmed', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  tx_hash TEXT CHECK (tx_hash ~ '^0x[0-9a-f]{64}$'),
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX chain_jobs_ready_idx ON chain_jobs (next_attempt_at, id) WHERE status IN ('pending', 'submitted');
CREATE INDEX chain_jobs_lots_idx ON chain_jobs USING GIN (lot_ids);
CREATE INDEX chain_jobs_status_idx ON chain_jobs (status, id DESC);

INSERT INTO role_permissions (role, permission)
VALUES ('platform_admin', 'chain.manage')
ON CONFLICT DO NOTHING;
