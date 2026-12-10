import { and, desc, eq, sql } from "drizzle-orm";
import type { Database } from "../../../infrastructure/database/db.js";
import { audit } from "../../../infrastructure/database/audit.js";
import { transaction, type DatabaseTransaction } from "../../../infrastructure/database/transaction.js";
import { lotBatches, lotOperations, type BatchBalance } from "../../../infrastructure/database/schema.js";
import { ApiError } from "../../../shared/errors.js";
import { isUuid, oneOf, parse } from "../../../shared/validation.js";
import { gramsToKg, toGrams } from "../records.js";
import { closeBatchSchema, createBatchSchema, recallSchema, updateBatchSchema } from "../schemas.js";
import { recallDownstream, type Viewer } from "./commands.service.js";
import {
  batchNotFound,
  newCode,
  requireActiveTrader,
  requireCounterparty,
  runOperation,
  type Batch,
  type Client,
} from "./ledger.js";

/**
 * Batches are the operational record around lots: a processing run at a
 * facility, or an export shipment. Lots stay the traceability identifier; a
 * batch groups the operations recorded in it (each event of which carries the
 * batch id in its hashed details) and holds the run's settings, its quality
 * results and, once closed, its mass balance.
 */

const MAX_PARAMETERS = 30;
const PARAMETER_NAME = /^[a-z][a-z0-9_]*$/;

function requireBatchId(batchId: string) {
  if (!isUuid(batchId)) batchNotFound();
}

const traderName = (id: unknown) =>
  sql<string | null>`(select coalesce(business_name, display_name) from traders where traders.id = ${id})`;

function present(batch: Batch & { operator_name?: string | null }) {
  return {
    id: batch.id,
    code: batch.code,
    kind: batch.kind,
    operator_id: batch.operatorId,
    operator_name: batch.operator_name ?? null,
    facility: batch.facility,
    geohash: batch.geohash,
    parameters: batch.parameters,
    shipment: batch.shipment,
    status: batch.status,
    started_at: batch.startedAt,
    ended_at: batch.endedAt,
    quality: batch.quality,
    balance: batch.balance,
    recalled_at: batch.recalledAt,
    recall_reason: batch.recallReason,
    created_at: batch.createdAt,
  };
}

/** Opens a batch run by the caller. An export shipment names its buyer. */
export async function createBatch(database: Database, userId: string, body: unknown) {
  const input = parse(createBatchSchema, body, "invalid_batch");
  await requireActiveTrader(database, userId, "Verify your account before recording on the ledger.");
  if (input.shipment) {
    if (input.shipment.buyer_id === userId) throw new ApiError(400, "invalid_counterparty", "You cannot ship to yourself.");
    await requireCounterparty(database, input.shipment.buyer_id, "shipment.buyer_id");
  }
  const [batch] = await database.insert(lotBatches).values({
    code: newCode("BAT"),
    kind: input.kind,
    operatorId: userId,
    facility: input.facility,
    geohash: input.geohash,
    parameters: input.parameters,
    shipment: input.shipment,
    ...(input.started_at ? { startedAt: input.started_at } : {}),
  }).returning();
  return present(batch);
}

async function lockOwnBatch(client: DatabaseTransaction, userId: string, batchId: string) {
  const [batch] = await client.select().from(lotBatches).where(eq(lotBatches.id, batchId)).for("update");
  if (!batch || batch.operatorId !== userId) batchNotFound();
  return batch;
}

/** Changes the facility or settings while the batch is open. A null parameter value removes it. */
export async function updateBatch(database: Database, userId: string, batchId: string, body: unknown) {
  requireBatchId(batchId);
  const input = parse(updateBatchSchema, body, "invalid_batch");
  return transaction(database, async (client) => {
    const batch = await lockOwnBatch(client, userId, batchId);
    if (batch.status !== "open") throw new ApiError(409, "batch_closed", `${batch.code} is closed.`);
    const parameters = { ...batch.parameters };
    for (const [name, value] of Object.entries(input.parameters ?? {})) {
      if (!PARAMETER_NAME.test(name) || name.length > 60) {
        throw new ApiError(400, "invalid_batch", "Parameter names are lower_snake_case, up to 60 characters.");
      }
      if (value === null) delete parameters[name];
      else parameters[name] = value;
    }
    if (Object.keys(parameters).length > MAX_PARAMETERS) {
      throw new ApiError(400, "invalid_batch", `At most ${MAX_PARAMETERS} parameters.`);
    }
    const [updated] = await client.update(lotBatches).set({
      parameters,
      ...(input.facility !== undefined ? { facility: input.facility } : {}),
      updatedAt: new Date(),
    }).where(eq(lotBatches.id, batchId)).returning();
    return present(updated);
  });
}

/**
 * The batch's mass balance from the events of its operations. Lots both made
 * and used up inside the batch (intermediate steps) cancel out, so inputs are
 * the lots that came in and outputs the lots that came out:
 * input = output + reject + loss. An export shipment counts what it shipped.
 */
async function computeBalance(client: Client, batch: Batch): Promise<BatchBalance> {
  const events = await client.execute<{
    lot_id: string; event_type: string; mass_kg: string; details: Record<string, unknown>; operation_id: string;
  }>(sql`
    select e.lot_id::text, e.event_type, e.mass_kg::text, e.details, e.operation_id::text
    from lot_events e join lot_operations o on o.id = e.operation_id
    where o.batch_id = ${batch.id} and e.event_type in ('PROCESSED', 'SPLIT', 'COMBINED', 'CLOSED')
    order by e.recorded_at, e.sequence`);
  const rows = events.rows;
  const inputs = rows.filter((row) => row.details.role === "input");
  const outputs = rows.filter((row) => row.details.role === "output");
  const produced = new Set(outputs.map((row) => row.lot_id));
  const consumed = new Set(inputs.map((row) => row.lot_id));
  const cameIn = inputs.filter((row) => !produced.has(row.lot_id));
  const cameOut = outputs.filter((row) => !consumed.has(row.lot_id));
  const shipped = rows.filter((row) => row.event_type === "CLOSED");
  const grams = (list: typeof rows) => list.reduce((sum, row) => sum + toGrams(row.mass_kg), 0);
  const detailGrams = (key: string) => inputs
    .filter((row) => row.event_type === "PROCESSED")
    .reduce((sum, row) => sum + toGrams(String(row.details[key] ?? 0)), 0);

  const inputGrams = batch.kind === "export_shipment" ? grams(shipped) : grams(cameIn);
  const outputGrams = grams(cameOut);
  const rejectGrams = detailGrams("reject_kg");
  const lossGrams = detailGrams("loss_kg");
  return {
    input_kg: gramsToKg(inputGrams),
    output_kg: gramsToKg(outputGrams),
    reject_kg: gramsToKg(rejectGrams),
    loss_kg: gramsToKg(lossGrams),
    shipped_kg: gramsToKg(grams(shipped)),
    balanced: batch.kind === "export_shipment" || inputGrams === outputGrams + rejectGrams + lossGrams,
    input_lot_ids: (batch.kind === "export_shipment" ? shipped : cameIn).map((row) => row.lot_id),
    output_lot_ids: cameOut.map((row) => row.lot_id),
    operation_count: new Set(rows.map((row) => row.operation_id)).size,
  };
}

/** Ends the run: records its quality results and freezes its mass balance. No more operations join it. */
export async function closeBatch(database: Database, userId: string, batchId: string, body: unknown) {
  requireBatchId(batchId);
  const input = parse(closeBatchSchema, body, "invalid_batch_closure");
  return transaction(database, async (client) => {
    const batch = await lockOwnBatch(client, userId, batchId);
    if (batch.status !== "open") throw new ApiError(409, "batch_closed", `${batch.code} is already closed.`);
    const endedAt = input.ended_at ?? new Date();
    if (endedAt < batch.startedAt) throw new ApiError(400, "invalid_batch_closure", "ended_at cannot be before the batch started.");
    const balance = await computeBalance(client, batch);
    if (!balance.operation_count) {
      throw new ApiError(400, "batch_empty", `Nothing was recorded in ${batch.code}; record its operations before closing it.`);
    }
    if (!balance.balanced) {
      throw new ApiError(500, "batch_unbalanced", `${batch.code} does not balance; contact support.`);
    }
    const [closed] = await client.update(lotBatches).set({
      status: "closed", endedAt, quality: input.quality, balance, updatedAt: new Date(),
    }).where(eq(lotBatches.id, batchId)).returning();
    return present(closed);
  });
}

/**
 * Recalls every lot the batch produced or shipped, and everything made from
 * them. Allowed to the batch's operator or staff.
 */
export async function recallBatch(database: Database, viewer: Viewer, batchId: string, body: unknown) {
  requireBatchId(batchId);
  const input = parse(recallSchema, body, "invalid_recall");
  return runOperation(database, "recall", viewer.userId, input, async (client, operation) => {
    const [batch] = await client.select().from(lotBatches).where(eq(lotBatches.id, batchId)).for("update");
    if (!batch || (!viewer.staff && batch.operatorId !== viewer.userId)) batchNotFound();
    if (batch.recalledAt) throw new ApiError(409, "already_recalled", `${batch.code} is already recalled.`);
    const produced = await client.execute<{ id: string }>(sql`
      select distinct e.lot_id::text as id
      from lot_events e join lot_operations o on o.id = e.operation_id
      where o.batch_id = ${batchId} and (e.details->>'role' = 'output' or e.event_type = 'CLOSED')`);
    if (!produced.rows.length) throw new ApiError(400, "batch_empty", `${batch.code} produced no lots to recall.`);

    const affected = await recallDownstream(client, operation, viewer.userId, produced.rows.map((row) => row.id),
      input.reason, { recalled_from_batch_id: batchId }, `Recall: ${batch.code}`);
    const now = new Date();
    await client.update(lotBatches).set({ recalledAt: now, recallReason: input.reason, updatedAt: now })
      .where(eq(lotBatches.id, batchId));
    if (viewer.staff && batch.operatorId !== viewer.userId) await audit(client, viewer.userId, "lot_batch.recall", "lot_batch", batchId);
    return affected;
  });
}

/** The caller's batches, newest first. */
export async function listBatches(database: Database, userId: string, status: unknown) {
  const wanted = status === undefined ? null : oneOf(status, ["open", "closed"], "invalid_status");
  const rows = await database.select().from(lotBatches)
    .where(and(eq(lotBatches.operatorId, userId), wanted ? eq(lotBatches.status, wanted) : undefined))
    .orderBy(desc(lotBatches.startedAt), desc(lotBatches.id)).limit(200);
  return rows.map(present);
}

/**
 * A batch with its operations and the lots in and out. Visible to its operator,
 * staff, and anyone who acted on, owned or held one of its lots (e.g. the farmer
 * whose lot went into the run).
 */
export async function batchDetail(database: Database, viewer: Viewer, batchId: string) {
  requireBatchId(batchId);
  const [batch] = await database.select({ batch: lotBatches, operator_name: traderName(lotBatches.operatorId) })
    .from(lotBatches).where(eq(lotBatches.id, batchId));
  if (!batch) batchNotFound();
  if (!viewer.staff && batch.batch.operatorId !== viewer.userId) {
    const seen = await database.execute(sql`
      select 1 from lot_events e join lot_operations o on o.id = e.operation_id
      where o.batch_id = ${batchId}
        and exists (
          select 1 from lot_events seen
          where seen.lot_id = e.lot_id and ${viewer.userId} in (seen.actor_id, seen.owner_id, seen.custodian_id)
        )
      limit 1`);
    if (!seen.rows.length) batchNotFound();
  }

  const operations = await database.select({
    id: lotOperations.id, kind: lotOperations.kind, lot_ids: lotOperations.lotIds, created_at: lotOperations.createdAt,
  }).from(lotOperations).where(eq(lotOperations.batchId, batchId)).orderBy(lotOperations.createdAt);
  const balance = batch.batch.balance ?? await computeBalance(database, batch.batch);
  const ids = [...new Set([...balance.input_lot_ids, ...balance.output_lot_ids])];
  const lotRows = ids.length ? (await database.execute<{ id: string; code: string; processing_state: string; mass_kg: string; status: string }>(sql`
    select id::text, code, processing_state, mass_kg::text, status from lots
    where id = any(array[${sql.join(ids.map((id) => sql`${id}`), sql`, `)}]::uuid[])`)).rows : [];
  const byId = new Map(lotRows.map((row) => [row.id, row]));

  return {
    ...present({ ...batch.batch, operator_name: batch.operator_name }),
    balance,
    lots_in: balance.input_lot_ids.map((id) => byId.get(id)),
    lots_out: balance.output_lot_ids.map((id) => byId.get(id)),
    operations,
  };
}

/** Public facts of the batches the given events were recorded in, keyed by id. */
export async function publicBatches(database: Database, batchIds: string[]) {
  if (!batchIds.length) return new Map<string, unknown>();
  const rows = await database.select({
    id: lotBatches.id,
    code: lotBatches.code,
    kind: lotBatches.kind,
    facility: lotBatches.facility,
    parameters: lotBatches.parameters,
    started_at: lotBatches.startedAt,
    ended_at: lotBatches.endedAt,
    quality: lotBatches.quality,
    recalled_at: lotBatches.recalledAt,
  }).from(lotBatches).where(sql`${lotBatches.id} = any(array[${sql.join(batchIds.map((id) => sql`${id}`), sql`, `)}]::uuid[])`);
  return new Map(rows.map((row) => [row.id, row]));
}
