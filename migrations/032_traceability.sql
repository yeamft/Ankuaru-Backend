-- Lot traceability: the coffee ledger.
--
-- A lot is a physical quantity of coffee in one processing state. Lots are
-- never edited in place: every change is an operation that appends events, and
-- processing, splitting and combining consume their input lots and create new
-- ones, linked in lot_lineage with the mass that flowed. Mass is balanced on
-- every operation. Owner (who has title) and custodian (who physically holds
-- the coffee) are separate; custody only moves when the receiver confirms.
--
-- Each event stores the SHA-256 of its canonical record, which includes the
-- previous event of the same lot and, for a lot's first event, the hashes of
-- the input lots' events. The chain therefore runs across lineage: altering any
-- event breaks every hash after it, on that lot and on everything made from it.
--
-- Lots are the traceability identifier. A batch is the operational record
-- around them: one processing run at a facility (wet milling, drying, dry
-- milling, sorting and grading) or one export shipment. Operations recorded in
-- a batch carry its id, and so does each event's hashed details, so a lot's
-- chain proves which run it went through. A batch keeps the run's settings and
-- quality results and, once closed, its frozen mass balance.

CREATE TABLE lot_batches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT NOT NULL UNIQUE CHECK (code ~ '^BAT-[0-9A-Z]{8}$'),
  kind TEXT NOT NULL CHECK (kind IN ('wet_milling', 'drying', 'dry_milling', 'sorting_grading', 'export_shipment')),
  -- The trader running the batch; only they record operations in it.
  operator_id TEXT NOT NULL REFERENCES traders(id),
  facility TEXT CHECK (length(facility) BETWEEN 1 AND 200),
  geohash TEXT CHECK (geohash ~ '^[0-9b-hjkmnp-z]{1,12}$'),
  -- Process settings: fermentation hours, drying bed, machine, readings.
  parameters JSONB NOT NULL DEFAULT '{}',
  -- Export only: container, ICO mark, buyer, destination.
  shipment JSONB,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at TIMESTAMPTZ,
  -- Recorded at close: cup score, defects, screen size, moisture.
  quality JSONB,
  -- Frozen at close: input, output, reject and loss mass, and the lots in and out.
  balance JSONB,
  recalled_at TIMESTAMPTZ,
  recall_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT lot_batches_close_check CHECK ((status = 'closed') = (ended_at IS NOT NULL AND balance IS NOT NULL)),
  CONSTRAINT lot_batches_shipment_check CHECK ((kind = 'export_shipment') = (shipment IS NOT NULL)),
  CONSTRAINT lot_batches_period_check CHECK (ended_at IS NULL OR ended_at >= started_at)
);
CREATE INDEX lot_batches_operator_idx ON lot_batches (operator_id, status, started_at DESC);

CREATE TABLE lot_operations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind TEXT NOT NULL CHECK (kind IN (
    'originate', 'process', 'split', 'combine', 'dispatch', 'receive',
    'transfer_ownership', 'close', 'recall'
  )),
  actor_id TEXT NOT NULL,
  -- Set by a device that captured the action offline, so a resend is applied once.
  client_event_id TEXT CHECK (length(client_event_id) BETWEEN 1 AND 100),
  -- Lots the operation touched, in order: inputs, then outputs.
  lot_ids UUID[] NOT NULL,
  -- The processing run or shipment this operation was part of.
  batch_id UUID REFERENCES lot_batches(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX lot_operations_client_idx ON lot_operations (actor_id, client_event_id)
  WHERE client_event_id IS NOT NULL;
CREATE INDEX lot_operations_batch_idx ON lot_operations (batch_id) WHERE batch_id IS NOT NULL;

CREATE TABLE lots (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Shown to people, e.g. on bags and receipts.
  code TEXT NOT NULL UNIQUE CHECK (code ~ '^LOT-[0-9A-Z]{8}$'),
  -- Printed in the QR code; the public provenance page is /trace/<code>.
  trace_code TEXT NOT NULL UNIQUE CHECK (trace_code ~ '^[A-Za-z0-9_-]{10,32}$'),
  commodity TEXT NOT NULL DEFAULT 'coffee' CHECK (commodity IN ('coffee')),
  product_id TEXT REFERENCES catalog_products(id),
  processing_state TEXT NOT NULL CHECK (processing_state IN (
    'cherry', 'wet_parchment', 'dry_parchment', 'dried_cherry', 'green_washed', 'green_natural'
  )),
  mass_kg NUMERIC(14, 3) NOT NULL CHECK (mass_kg > 0),
  crop_year INTEGER CHECK (crop_year BETWEEN 2000 AND 2100),
  grade TEXT,
  -- The named farmer; null once lots from several farmers are combined (lineage keeps them).
  origin_farmer_id TEXT REFERENCES traders(id),
  origin_region TEXT,
  origin_zone TEXT,
  origin_woreda TEXT,
  origin_kebele TEXT,
  origin_geohash TEXT CHECK (origin_geohash ~ '^[0-9b-hjkmnp-z]{1,12}$'),
  -- Who created this lot: the farmer for an origin lot, the processor for a derived one.
  originated_by TEXT NOT NULL REFERENCES traders(id),
  owner_id TEXT NOT NULL REFERENCES traders(id),
  custodian_id TEXT NOT NULL REFERENCES traders(id),
  -- consumed: processed, split or combined into other lots. closed: exported, sold domestically or destroyed.
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'in_transit', 'consumed', 'closed')),
  closure_reason TEXT CHECK (closure_reason IN ('fob_export', 'domestic_disposition', 'destroyed')),
  closed_at TIMESTAMPTZ,
  recalled_at TIMESTAMPTZ,
  recall_reason TEXT,
  recalled_by TEXT,
  listing_id TEXT REFERENCES listings(id) ON DELETE SET NULL,
  -- bytes32 id once registered on-chain.
  chain_lot_id TEXT CHECK (chain_lot_id ~ '^0x[0-9a-f]{64}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT lots_closure_check CHECK ((status = 'closed') = (closure_reason IS NOT NULL)),
  CONSTRAINT lots_recall_check CHECK ((recalled_at IS NULL) = (recall_reason IS NULL))
);
CREATE INDEX lots_custodian_idx ON lots (custodian_id, status, created_at DESC, id DESC);
CREATE INDEX lots_owner_idx ON lots (owner_id, status, created_at DESC, id DESC);
CREATE INDEX lots_origin_farmer_idx ON lots (origin_farmer_id);

-- Which lots each lot came from, and how much mass flowed from each.
CREATE TABLE lot_lineage (
  parent_lot_id UUID NOT NULL REFERENCES lots(id),
  child_lot_id UUID NOT NULL REFERENCES lots(id),
  mass_kg NUMERIC(14, 3) NOT NULL CHECK (mass_kg > 0),
  operation_id UUID NOT NULL REFERENCES lot_operations(id),
  PRIMARY KEY (parent_lot_id, child_lot_id),
  CONSTRAINT lot_lineage_self_check CHECK (parent_lot_id <> child_lot_id)
);
CREATE INDEX lot_lineage_child_idx ON lot_lineage (child_lot_id);

CREATE TABLE lot_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  lot_id UUID NOT NULL REFERENCES lots(id),
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  operation_id UUID NOT NULL REFERENCES lot_operations(id),
  event_type TEXT NOT NULL CHECK (event_type IN (
    'ORIGINATED', 'INTAKE', 'PROCESSED', 'SPLIT', 'COMBINED', 'DISPATCHED', 'RECEIVED',
    'OWNERSHIP_TRANSFERRED', 'CLOSED', 'RECALLED'
  )),
  actor_id TEXT NOT NULL,
  -- The lot's state once the event is recorded.
  owner_id TEXT NOT NULL REFERENCES traders(id),
  custodian_id TEXT NOT NULL REFERENCES traders(id),
  status TEXT NOT NULL,
  mass_kg NUMERIC(14, 3) NOT NULL,
  processing_state TEXT NOT NULL,
  location TEXT,
  geohash TEXT CHECK (geohash ~ '^[0-9b-hjkmnp-z]{1,12}$'),
  occurred_at TIMESTAMPTZ NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  details JSONB NOT NULL DEFAULT '{}',
  -- For a lot's first event: the hashes of its input lots' events in the same operation.
  input_hashes TEXT[] NOT NULL DEFAULT '{}',
  previous_hash TEXT CHECK (previous_hash ~ '^[0-9a-f]{64}$'),
  event_hash TEXT NOT NULL UNIQUE CHECK (event_hash ~ '^[0-9a-f]{64}$'),
  chain_status TEXT NOT NULL DEFAULT 'pending' CHECK (chain_status IN ('pending', 'anchored', 'failed')),
  chain_tx_hash TEXT CHECK (chain_tx_hash ~ '^0x[0-9a-f]{64}$'),
  CONSTRAINT lot_events_sequence_unique UNIQUE (lot_id, sequence),
  CONSTRAINT lot_events_chain_check CHECK ((sequence = 1) = (previous_hash IS NULL))
);
CREATE INDEX lot_events_operation_idx ON lot_events (operation_id);
CREATE INDEX lot_events_actor_idx ON lot_events (actor_id, lot_id);
CREATE INDEX lot_events_custodian_idx ON lot_events (custodian_id, lot_id);
CREATE INDEX lot_events_owner_idx ON lot_events (owner_id, lot_id);

-- A dispatch and its receipt. Custody stays with the sender until the receiver confirms.
CREATE TABLE lot_movements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  lot_id UUID NOT NULL REFERENCES lots(id),
  sender_id TEXT NOT NULL REFERENCES traders(id),
  receiver_id TEXT NOT NULL REFERENCES traders(id),
  -- Named on the dispatch; never holds custody.
  transporter_id TEXT REFERENCES traders(id),
  sender_declared_kg NUMERIC(14, 3) NOT NULL CHECK (sender_declared_kg > 0),
  -- Transport pass: bags, grade and seal status at origin.
  transport_pass JSONB,
  -- Set when the owner sells the lot to the receiver with this dispatch.
  sale JSONB,
  status TEXT NOT NULL DEFAULT 'in_transit' CHECK (status IN ('in_transit', 'received')),
  receiver_declared_kg NUMERIC(14, 3) CHECK (receiver_declared_kg > 0),
  seal_intact BOOLEAN,
  dispatched_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  received_at TIMESTAMPTZ,
  dispatch_operation_id UUID NOT NULL REFERENCES lot_operations(id),
  receive_operation_id UUID REFERENCES lot_operations(id),
  CONSTRAINT lot_movements_parties_check CHECK (sender_id <> receiver_id),
  CONSTRAINT lot_movements_receipt_check CHECK ((status = 'received') = (received_at IS NOT NULL))
);
CREATE UNIQUE INDEX lot_movements_open_idx ON lot_movements (lot_id) WHERE status = 'in_transit';
CREATE INDEX lot_movements_receiver_idx ON lot_movements (receiver_id, status, dispatched_at DESC);
CREATE INDEX lot_movements_sender_idx ON lot_movements (sender_id, status, dispatched_at DESC);
CREATE INDEX lot_movements_transporter_idx ON lot_movements (transporter_id) WHERE transporter_id IS NOT NULL;

-- Problems with a lot. A discrepancy is raised automatically at receipt when the
-- weights differ or a seal is broken; a flag is raised by a participant. Issues
-- never block or change the ledger; they record what is wrong and its disposition.
CREATE TABLE lot_issues (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind TEXT NOT NULL CHECK (kind IN ('discrepancy', 'flag')),
  lot_id UUID NOT NULL REFERENCES lots(id),
  movement_id UUID REFERENCES lot_movements(id),
  raised_by TEXT NOT NULL,
  summary TEXT NOT NULL CHECK (length(summary) BETWEEN 1 AND 1000),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  disposition TEXT CHECK (disposition IN ('Resolved', 'Explained', 'Accepted', 'Unresolved', 'Escalated')),
  note TEXT,
  resolved_by TEXT,
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT lot_issues_movement_check CHECK ((kind = 'discrepancy') = (movement_id IS NOT NULL))
);
CREATE INDEX lot_issues_lot_idx ON lot_issues (lot_id, created_at DESC);
CREATE INDEX lot_issues_open_idx ON lot_issues (status, created_at DESC);

-- Receivers hear about incoming lots, senders about discrepancies, everyone downstream about recalls.
ALTER TABLE notifications DROP CONSTRAINT notifications_kind_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_kind_check
  CHECK (kind IN ('listing_alert', 'lot_dispatched', 'lot_discrepancy', 'lot_recall'));
ALTER TABLE notifications ADD COLUMN lot_id UUID REFERENCES lots(id) ON DELETE CASCADE;

-- Staff who may view any lot, resolve any issue and recall.
INSERT INTO role_permissions (role, permission)
VALUES ('platform_admin', 'traceability.manage')
ON CONFLICT DO NOTHING;
