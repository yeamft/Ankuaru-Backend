import { sql } from "drizzle-orm";
import {
  bigserial,
  boolean,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { createdAt, updatedAt } from "./columns.js";
import { catalogProducts } from "./catalog.js";
import { traders } from "./identity.js";
import { listings } from "./marketplace.js";

/** A processing run at a facility, or an export shipment (migration 032). Lots stay the traceability identifier. */
export const lotBatches = pgTable("lot_batches", {
  id: uuid("id").primaryKey().defaultRandom(),
  code: text("code").notNull().unique(),
  kind: text("kind").notNull(),
  operatorId: text("operator_id").notNull().references(() => traders.id),
  facility: text("facility"),
  geohash: text("geohash"),
  parameters: jsonb("parameters").$type<BatchParameters>().notNull().default({}),
  shipment: jsonb("shipment").$type<ShipmentDetails | null>(),
  status: text("status").notNull().default("open"),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
  endedAt: timestamp("ended_at", { withTimezone: true }),
  quality: jsonb("quality").$type<BatchQuality | null>(),
  balance: jsonb("balance").$type<BatchBalance | null>(),
  recalledAt: timestamp("recalled_at", { withTimezone: true }),
  recallReason: text("recall_reason"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  index("lot_batches_operator_idx").on(table.operatorId, table.status, table.startedAt.desc()),
]);

export type BatchParameters = Record<string, string | number | boolean>;
export type ShipmentDetails = {
  container_no: string | null;
  ico_mark: string | null;
  buyer_id: string;
  destination: string | null;
  vessel: string | null;
};
export type BatchQuality = {
  cup_score: number | null;
  defects_per_300g: number | null;
  screen_size: string | null;
  moisture_pct: number | null;
  notes: string | null;
};
export type BatchBalance = {
  input_kg: string;
  output_kg: string;
  reject_kg: string;
  loss_kg: string;
  shipped_kg: string;
  balanced: boolean;
  input_lot_ids: string[];
  output_lot_ids: string[];
  operation_count: number;
};

/** One command against the ledger (migration 032); its events share its id. */
export const lotOperations = pgTable("lot_operations", {
  id: uuid("id").primaryKey().defaultRandom(),
  kind: text("kind").notNull(),
  actorId: text("actor_id").notNull(),
  clientEventId: text("client_event_id"),
  lotIds: uuid("lot_ids").array().notNull(),
  batchId: uuid("batch_id").references(() => lotBatches.id),
  createdAt: createdAt(),
}, (table) => [
  index("lot_operations_batch_idx").on(table.batchId).where(sql`${table.batchId} is not null`),
  uniqueIndex("lot_operations_client_idx").on(table.actorId, table.clientEventId)
    .where(sql`${table.clientEventId} is not null`),
]);

/** A quantity of coffee in one processing state. Changed only by operations. */
export const lots = pgTable("lots", {
  id: uuid("id").primaryKey().defaultRandom(),
  code: text("code").notNull().unique(),
  traceCode: text("trace_code").notNull().unique(),
  commodity: text("commodity").notNull().default("coffee"),
  productId: text("product_id").references(() => catalogProducts.id),
  processingState: text("processing_state").notNull(),
  massKg: numeric("mass_kg", { precision: 14, scale: 3 }).notNull(),
  cropYear: integer("crop_year"),
  grade: text("grade"),
  originFarmerId: text("origin_farmer_id").references(() => traders.id),
  originRegion: text("origin_region"),
  originZone: text("origin_zone"),
  originWoreda: text("origin_woreda"),
  originKebele: text("origin_kebele"),
  originGeohash: text("origin_geohash"),
  originatedBy: text("originated_by").notNull().references(() => traders.id),
  ownerId: text("owner_id").notNull().references(() => traders.id),
  custodianId: text("custodian_id").notNull().references(() => traders.id),
  status: text("status").notNull().default("active"),
  closureReason: text("closure_reason"),
  closedAt: timestamp("closed_at", { withTimezone: true }),
  recalledAt: timestamp("recalled_at", { withTimezone: true }),
  recallReason: text("recall_reason"),
  recalledBy: text("recalled_by"),
  listingId: text("listing_id").references(() => listings.id, { onDelete: "set null" }),
  chainLotId: text("chain_lot_id"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  index("lots_custodian_idx").on(table.custodianId, table.status, table.createdAt.desc(), table.id.desc()),
  index("lots_owner_idx").on(table.ownerId, table.status, table.createdAt.desc(), table.id.desc()),
  index("lots_origin_farmer_idx").on(table.originFarmerId),
]);

export const lotLineage = pgTable("lot_lineage", {
  parentLotId: uuid("parent_lot_id").notNull().references(() => lots.id),
  childLotId: uuid("child_lot_id").notNull().references(() => lots.id),
  massKg: numeric("mass_kg", { precision: 14, scale: 3 }).notNull(),
  operationId: uuid("operation_id").notNull().references(() => lotOperations.id),
}, (table) => [
  primaryKey({ columns: [table.parentLotId, table.childLotId] }),
  index("lot_lineage_child_idx").on(table.childLotId),
]);

/** One step in a lot's hash chain. */
export const lotEvents = pgTable("lot_events", {
  id: uuid("id").primaryKey().defaultRandom(),
  lotId: uuid("lot_id").notNull().references(() => lots.id),
  sequence: integer("sequence").notNull(),
  operationId: uuid("operation_id").notNull().references(() => lotOperations.id),
  eventType: text("event_type").notNull(),
  actorId: text("actor_id").notNull(),
  ownerId: text("owner_id").notNull().references(() => traders.id),
  custodianId: text("custodian_id").notNull().references(() => traders.id),
  status: text("status").notNull(),
  massKg: numeric("mass_kg", { precision: 14, scale: 3 }).notNull(),
  processingState: text("processing_state").notNull(),
  location: text("location"),
  geohash: text("geohash"),
  occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
  recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull().defaultNow(),
  details: jsonb("details").$type<Record<string, unknown>>().notNull().default({}),
  inputHashes: text("input_hashes").array().notNull().default(sql`'{}'`),
  previousHash: text("previous_hash"),
  eventHash: text("event_hash").notNull().unique(),
  chainStatus: text("chain_status").notNull().default("pending"),
  chainTxHash: text("chain_tx_hash"),
}, (table) => [
  uniqueIndex("lot_events_sequence_unique").on(table.lotId, table.sequence),
  index("lot_events_operation_idx").on(table.operationId),
  index("lot_events_actor_idx").on(table.actorId, table.lotId),
  index("lot_events_custodian_idx").on(table.custodianId, table.lotId),
  index("lot_events_owner_idx").on(table.ownerId, table.lotId),
]);

export const lotMovements = pgTable("lot_movements", {
  id: uuid("id").primaryKey().defaultRandom(),
  lotId: uuid("lot_id").notNull().references(() => lots.id),
  senderId: text("sender_id").notNull().references(() => traders.id),
  receiverId: text("receiver_id").notNull().references(() => traders.id),
  transporterId: text("transporter_id").references(() => traders.id),
  senderDeclaredKg: numeric("sender_declared_kg", { precision: 14, scale: 3 }).notNull(),
  transportPass: jsonb("transport_pass").$type<TransportPass | null>(),
  sale: jsonb("sale").$type<SaleTerms | null>(),
  status: text("status").notNull().default("in_transit"),
  receiverDeclaredKg: numeric("receiver_declared_kg", { precision: 14, scale: 3 }),
  sealIntact: boolean("seal_intact"),
  dispatchedAt: timestamp("dispatched_at", { withTimezone: true }).notNull().defaultNow(),
  receivedAt: timestamp("received_at", { withTimezone: true }),
  dispatchOperationId: uuid("dispatch_operation_id").notNull().references(() => lotOperations.id),
  receiveOperationId: uuid("receive_operation_id").references(() => lotOperations.id),
}, (table) => [
  uniqueIndex("lot_movements_open_idx").on(table.lotId).where(sql`${table.status} = 'in_transit'`),
  index("lot_movements_receiver_idx").on(table.receiverId, table.status, table.dispatchedAt.desc()),
  index("lot_movements_sender_idx").on(table.senderId, table.status, table.dispatchedAt.desc()),
]);

export type TransportPass = { volume_bags: number; grade: string | null; seal_status: "sealed" | "unsealed" };
export type SaleTerms = { channel: string | null; contract_id: string | null };

export const lotIssues = pgTable("lot_issues", {
  id: uuid("id").primaryKey().defaultRandom(),
  kind: text("kind").notNull(),
  lotId: uuid("lot_id").notNull().references(() => lots.id),
  movementId: uuid("movement_id").references(() => lotMovements.id),
  raisedBy: text("raised_by").notNull(),
  summary: text("summary").notNull(),
  status: text("status").notNull().default("open"),
  disposition: text("disposition"),
  note: text("note"),
  resolvedBy: text("resolved_by"),
  resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  createdAt: createdAt(),
}, (table) => [
  index("lot_issues_lot_idx").on(table.lotId, table.createdAt.desc()),
  index("lot_issues_open_idx").on(table.status, table.createdAt.desc()),
]);

/** Outbox of on-chain transactions (migration 033), one per operation. */
export const chainJobs = pgTable("chain_jobs", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  kind: text("kind").notNull(),
  operationId: uuid("operation_id").notNull().unique().references(() => lotOperations.id),
  lotIds: uuid("lot_ids").array().notNull(),
  status: text("status").notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
  txHash: text("tx_hash"),
  lastError: text("last_error"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  index("chain_jobs_ready_idx").on(table.nextAttemptAt, table.id).where(sql`${table.status} in ('pending', 'submitted')`),
  index("chain_jobs_status_idx").on(table.status, table.id.desc()),
]);
