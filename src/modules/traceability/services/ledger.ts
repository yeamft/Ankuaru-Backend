import { randomBytes, randomInt } from "node:crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { Database } from "../../../infrastructure/database/db.js";
import { transaction, type DatabaseTransaction } from "../../../infrastructure/database/transaction.js";
import { lotBatches, lotEvents, lotOperations, lots, traders } from "../../../infrastructure/database/schema.js";
import { ApiError } from "../../../shared/errors.js";
import { enqueueChainJob, type ChainJobKind } from "../../chain/outbox.js";
import { BATCH_OUTPUT_STATES, hashEvent, kgText, type BatchKind, type EventType, type HashedEvent } from "../records.js";
import type { CommonInput } from "../schemas.js";

export type Client = Database | DatabaseTransaction;
export type Lot = typeof lots.$inferSelect;
export type Operation = { id: string; actorId: string; at: CommonInput };

export function notFound(): never {
  throw new ApiError(404, "lot_not_found", "Lot not found.");
}

/** An active, verified trader, or a 403 (for the caller) with `code`. */
export async function requireActiveTrader(client: Client, traderId: string, message: string) {
  const [trader] = await client.select({ role: traders.role, verified: traders.verified, status: traders.status })
    .from(traders).where(eq(traders.id, traderId));
  if (!trader || !trader.verified || trader.status !== "Active") throw new ApiError(403, "verification_required", message);
  return trader;
}

/** A counterparty (receiver, new owner, transporter) that is an active, verified trader, or a 400. */
export async function requireCounterparty(client: Client, traderId: string, field: string) {
  const [trader] = await client.select({ id: traders.id }).from(traders)
    .where(and(eq(traders.id, traderId), eq(traders.verified, true), eq(traders.status, "Active")));
  if (!trader) throw new ApiError(400, "invalid_counterparty", `${field} must be an active, verified trader.`);
}

/** Locks lots in id order (no deadlocks between operations on overlapping lots). Missing lots are a 404. */
export async function lockLots(client: DatabaseTransaction, lotIds: string[]): Promise<Lot[]> {
  const rows = await client.select().from(lots).where(inArray(lots.id, lotIds)).orderBy(lots.id).for("update");
  if (rows.length !== new Set(lotIds).size) notFound();
  const byId = new Map(rows.map((row) => [row.id, row]));
  return lotIds.map((id) => byId.get(id)!);
}

/** The lot must be active (not in transit, consumed or closed) and held and owned by the caller. */
export function requireHeldAndOwned(lot: Lot, userId: string, action: string) {
  if (lot.custodianId !== userId || lot.ownerId !== userId) {
    throw new ApiError(403, "not_owner_and_custodian", `Only a lot's owner, while also holding it, can ${action} it.`);
  }
  requireActive(lot);
}

export function requireActive(lot: Lot) {
  if (lot.status === "in_transit") throw new ApiError(409, "lot_in_transit", `${lot.code} is in transit; actions are locked until the receipt is confirmed.`);
  if (lot.status !== "active") throw new ApiError(409, "lot_not_active", `${lot.code} is ${lot.status} and can no longer change.`);
}

export function requireNotRecalled(lot: Lot) {
  if (lot.recalledAt) throw new ApiError(409, "lot_recalled", `${lot.code} is recalled; it can only be destroyed.`);
}

const CODE_ALPHABET = "0123456789ABCDEFGHJKLMNPQRSTUVWXYZ";
export const newCode = (prefix: "LOT" | "BAT") =>
  `${prefix}-${Array.from({ length: 8 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join("")}`;
const newLotCode = () => newCode("LOT");

export type Batch = typeof lotBatches.$inferSelect;
export type BatchUse = { action: "process"; outputState: string } | { action: "split" | "combine" | "export" };

export function batchNotFound(): never {
  throw new ApiError(404, "batch_not_found", "Batch not found.");
}

/**
 * Records the operation in the caller's open batch, checked against what the
 * batch kind does. Returns the reference every event of the operation carries
 * in its hashed details, or {} when no batch was given. The batch row is
 * share-locked, so closing it waits for operations in flight.
 */
export async function joinBatch(
  client: DatabaseTransaction,
  operation: Operation,
  batchId: string | null,
  use: BatchUse,
): Promise<{ ref: { batch_id?: string; batch_code?: string }; batch: Batch | null }> {
  if (!batchId) return { ref: {}, batch: null };
  const [batch] = await client.select().from(lotBatches).where(eq(lotBatches.id, batchId)).for("share");
  if (!batch || batch.operatorId !== operation.actorId) batchNotFound();
  if (batch.status !== "open") throw new ApiError(409, "batch_closed", `${batch.code} is closed.`);
  if (batch.recalledAt) throw new ApiError(409, "batch_recalled", `${batch.code} is recalled.`);
  const kind = batch.kind as BatchKind;
  const fits = use.action === "export"
    ? kind === "export_shipment"
    : kind !== "export_shipment" && (use.action !== "process" || BATCH_OUTPUT_STATES[kind].includes(use.outputState as never));
  if (!fits) {
    const allowed = kind === "export_shipment" ? "only records FOB exports"
      : BATCH_OUTPUT_STATES[kind].length ? `processes into ${BATCH_OUTPUT_STATES[kind].join(" or ")}, splits and combines`
      : "only splits and combines";
    throw new ApiError(400, "batch_kind_mismatch", `${batch.code} is a ${kind.replaceAll("_", " ")} batch: it ${allowed}.`);
  }
  await client.update(lotOperations).set({ batchId }).where(eq(lotOperations.id, operation.id));
  return { ref: { batch_id: batch.id, batch_code: batch.code }, batch };
}

export async function createLot(client: DatabaseTransaction, values: Omit<typeof lots.$inferInsert, "code" | "traceCode">) {
  const [lot] = await client.insert(lots).values({
    ...values,
    code: newLotCode(),
    traceCode: randomBytes(9).toString("base64url"),
  }).returning();
  return lot;
}

/** The lot's state as an event records it, after the change. */
export type LotState = Pick<Lot, "id" | "ownerId" | "custodianId" | "status" | "massKg" | "processingState">;

/** Appends one hashed event to a lot locked (or created) in this transaction. */
export async function appendEvent(
  client: DatabaseTransaction,
  operation: Operation,
  lot: LotState,
  eventType: EventType,
  details: Record<string, unknown>,
  inputHashes: string[] = [],
) {
  const [last] = await client.select({ sequence: lotEvents.sequence, hash: lotEvents.eventHash })
    .from(lotEvents).where(eq(lotEvents.lotId, lot.id)).orderBy(desc(lotEvents.sequence)).limit(1);
  const hashed: HashedEvent = {
    lot_id: lot.id,
    sequence: (last?.sequence ?? 0) + 1,
    operation_id: operation.id,
    event_type: eventType,
    actor_id: operation.actorId,
    owner_id: lot.ownerId,
    custodian_id: lot.custodianId,
    status: lot.status,
    mass_kg: kgText(lot.massKg),
    processing_state: lot.processingState,
    occurred_at: operation.at.occurred_at ?? new Date(),
    location: operation.at.location,
    geohash: operation.at.geohash,
    details,
    input_hashes: [...inputHashes].sort(),
    previous_hash: last?.hash ?? null,
  };
  const [event] = await client.insert(lotEvents).values({
    lotId: hashed.lot_id,
    sequence: hashed.sequence,
    operationId: hashed.operation_id,
    eventType: hashed.event_type,
    actorId: hashed.actor_id,
    ownerId: hashed.owner_id,
    custodianId: hashed.custodian_id,
    status: hashed.status,
    massKg: hashed.mass_kg,
    processingState: hashed.processing_state,
    occurredAt: hashed.occurred_at,
    location: hashed.location,
    geohash: hashed.geohash,
    details: hashed.details,
    inputHashes: hashed.input_hashes,
    previousHash: hashed.previous_hash,
    eventHash: hashEvent(hashed),
  }).returning({ id: lotEvents.id, eventHash: lotEvents.eventHash });
  return event;
}

export type OperationResult = { operation_id: string; replayed: boolean; lot_ids: string[] };

/**
 * Runs one ledger command in a transaction: records the operation, lets `work`
 * change lots and append events (returning the lots touched, inputs first), and
 * queues its on-chain job. A repeated client_event_id returns the first result.
 */
export async function runOperation(
  database: Database,
  kind: ChainJobKind,
  actorId: string,
  at: CommonInput,
  work: (client: DatabaseTransaction, operation: Operation) => Promise<string[]>,
): Promise<OperationResult> {
  return transaction(database, async (client) => {
    if (at.client_event_id) {
      const [existing] = await client.select({ id: lotOperations.id, kind: lotOperations.kind, lotIds: lotOperations.lotIds })
        .from(lotOperations).where(and(eq(lotOperations.actorId, actorId), eq(lotOperations.clientEventId, at.client_event_id)));
      if (existing) {
        if (existing.kind !== kind) {
          throw new ApiError(409, "client_event_id_taken", "This client_event_id was already used for a different action.");
        }
        return { operation_id: existing.id, replayed: true, lot_ids: existing.lotIds };
      }
    }
    const [created] = await client.insert(lotOperations)
      .values({ kind, actorId, clientEventId: at.client_event_id, lotIds: [] })
      .onConflictDoNothing().returning({ id: lotOperations.id });
    if (!created) throw new ApiError(409, "operation_in_progress", "The same action is being recorded; retry in a moment.");

    const lotIds = await work(client, { id: created.id, actorId, at });
    await client.update(lotOperations).set({ lotIds }).where(eq(lotOperations.id, created.id));
    await enqueueChainJob(client, kind, created.id, lotIds);
    return { operation_id: created.id, replayed: false, lot_ids: lotIds };
  });
}

/** In-app notifications; delivered to open event streams once the transaction commits. */
export async function notify(
  client: DatabaseTransaction,
  accountIds: string[],
  kind: "lot_dispatched" | "lot_discrepancy" | "lot_recall",
  title: string,
  body: string | null,
  lotId: string,
) {
  const recipients = [...new Set(accountIds)];
  if (!recipients.length) return;
  await client.execute(sql`
    with inserted as (
      insert into notifications (account_id, kind, title, body, lot_id)
      select a.id, ${kind}, ${title}, ${body}, ${lotId}::uuid
      from accounts a where a.id in (${sql.join(recipients.map((id) => sql`${id}`), sql`, `)})
      returning id, account_id
    )
    select pg_notify('ankuaru_events', json_build_object(
      'id', 'evt_' || id, 'event_type', 'notification.created',
      'recipient_user_id', account_id, 'notification_id', id, 'occurred_at', now()
    )::text) from inserted`);
}
