import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Database } from "../../../infrastructure/database/db.js";
import { audit } from "../../../infrastructure/database/audit.js";
import { transaction, type DatabaseTransaction } from "../../../infrastructure/database/transaction.js";
import {
  catalogProducts,
  listings,
  lotIssues,
  lotLineage,
  lotMovements,
  lots,
} from "../../../infrastructure/database/schema.js";
import { ApiError } from "../../../shared/errors.js";
import { isUuid, parse } from "../../../shared/validation.js";
import {
  CLOSING_DISPOSITIONS,
  gramsToKg,
  isGreen,
  toGrams,
  TRANSITIONS,
  type ProcessingState,
} from "../records.js";
import {
  closeSchema,
  combineSchema,
  dispatchSchema,
  originateSchema,
  processSchema,
  raiseIssueSchema,
  recallSchema,
  receiveSchema,
  resolveIssueSchema,
  splitSchema,
  transferOwnershipSchema,
} from "../schemas.js";
import {
  appendEvent,
  createLot,
  joinBatch,
  lockLots,
  notFound,
  notify,
  requireActive,
  requireActiveTrader,
  requireCounterparty,
  requireHeldAndOwned,
  requireNotRecalled,
  runOperation,
  type Lot,
  type Operation,
} from "./ledger.js";

/** Staff with traceability.manage act on any lot. */
export type Viewer = { userId: string; staff: boolean };

const VERIFY_FIRST = "Verify your account before recording on the ledger.";

/** What a derived lot keeps from its inputs: values they all share, otherwise null. */
function inherited(inputs: Lot[]) {
  const shared = <K extends keyof Lot>(key: K): Lot[K] | null => {
    const first = inputs[0][key];
    return inputs.every((lot) => lot[key] === first) ? first : null;
  };
  return {
    commodity: inputs[0].commodity,
    productId: shared("productId"),
    cropYear: shared("cropYear"),
    grade: shared("grade"),
    originFarmerId: shared("originFarmerId"),
    originRegion: shared("originRegion"),
    originZone: shared("originZone"),
    originWoreda: shared("originWoreda"),
    originKebele: shared("originKebele"),
    originGeohash: shared("originGeohash"),
  };
}

function requireLotId(lotId: string) {
  if (!isUuid(lotId)) notFound();
}

// ── Origin ────────────────────────────────────────────────────────────

/** A farmer records a harvest at the farm gate; they are the lot's named origin farmer, owner and custodian. */
export async function originateLot(database: Database, userId: string, body: unknown) {
  const input = parse(originateSchema, body, "invalid_lot");
  const trader = await requireActiveTrader(database, userId, VERIFY_FIRST);
  if (trader.role === "buyer") throw new ApiError(403, "trader_role_not_allowed", "Only sellers can record harvests.");
  if (input.product_id) {
    const [product] = await database.select({ id: catalogProducts.id }).from(catalogProducts)
      .where(and(eq(catalogProducts.id, input.product_id), eq(catalogProducts.active, true)));
    if (!product) throw new ApiError(400, "invalid_product", "Choose an active product from the catalog.");
  }
  if (input.listing_id) {
    const [listing] = await database.select({ id: listings.id }).from(listings)
      .where(and(eq(listings.id, input.listing_id), eq(listings.ownerId, userId)));
    if (!listing) throw new ApiError(400, "invalid_listing", "listing_id must be one of your listings.");
  }

  return runOperation(database, "originate", userId, input, async (client, operation) => {
    const lot = await createLot(client, {
      productId: input.product_id,
      listingId: input.listing_id,
      processingState: input.processing_state,
      massKg: gramsToKg(toGrams(input.mass_kg)),
      cropYear: input.crop_year,
      originFarmerId: userId,
      originRegion: input.region,
      originZone: input.zone,
      originWoreda: input.woreda,
      originKebele: input.kebele,
      originGeohash: input.geohash,
      originatedBy: userId,
      ownerId: userId,
      custodianId: userId,
    });
    await appendEvent(client, operation, lot, "ORIGINATED", {
      origin_farmer_id: userId,
      crop_year: input.crop_year,
      product_id: input.product_id,
      region: input.region,
      zone: input.zone,
      woreda: input.woreda,
      kebele: input.kebele,
    });
    return [lot.id];
  });
}

// ── Transformations: process, split, combine ─────────────────────────

/** Input − reject − loss = product. The input lot is consumed; a new lot in the output state is created. */
export async function processLot(database: Database, userId: string, lotId: string, body: unknown) {
  requireLotId(lotId);
  const input = parse(processSchema, body, "invalid_processing");
  await requireActiveTrader(database, userId, VERIFY_FIRST);

  return runOperation(database, "process", userId, input, async (client, operation) => {
    const { ref } = await joinBatch(client, operation, input.batch_id, { action: "process", outputState: input.output_state });
    const [parent] = await lockLots(client, [lotId]);
    requireHeldAndOwned(parent, userId, "process");
    requireNotRecalled(parent);
    const from = parent.processingState as ProcessingState;
    if (!TRANSITIONS[from].includes(input.output_state as ProcessingState)) {
      const allowed = TRANSITIONS[from];
      throw new ApiError(400, "invalid_transition", allowed.length
        ? `${from} can only be processed into ${allowed.join(" or ")}.`
        : `${from} is fully processed.`);
    }
    const inputGrams = toGrams(parent.massKg);
    const rejectGrams = toGrams(input.reject_kg);
    const lossGrams = toGrams(input.loss_kg);
    const outputGrams = inputGrams - rejectGrams - lossGrams;
    if (outputGrams <= 0) throw new ApiError(400, "mass_unbalanced", "Reject and loss leave nothing: the product must be above zero.");
    const byProductGrams = input.by_products.reduce((sum, item) => sum + toGrams(item.mass_kg), 0);
    if (byProductGrams > rejectGrams) {
      throw new ApiError(400, "mass_unbalanced", "By-products come out of the reject mass; they cannot exceed reject_kg.");
    }

    const balance = {
      input_kg: gramsToKg(inputGrams),
      reject_kg: gramsToKg(rejectGrams),
      loss_kg: gramsToKg(lossGrams),
      loss_category: input.loss_category,
      output_kg: gramsToKg(outputGrams),
      moisture_pct: input.moisture_pct,
      by_products: input.by_products.map((item) => ({ kind: item.kind, mass_kg: gramsToKg(toGrams(item.mass_kg)) })),
      from_state: from,
      output_state: input.output_state,
      ...ref,
    };
    await client.update(lots).set({ status: "consumed", updatedAt: new Date() }).where(eq(lots.id, parent.id));
    const consumed = await appendEvent(client, operation, { ...parent, status: "consumed" }, "PROCESSED", { role: "input", ...balance });

    const child = await createLot(client, {
      ...inherited([parent]),
      grade: input.grade ?? parent.grade,
      processingState: input.output_state,
      massKg: gramsToKg(outputGrams),
      originatedBy: userId,
      ownerId: userId,
      custodianId: userId,
    });
    await client.insert(lotLineage).values({ parentLotId: parent.id, childLotId: child.id, massKg: gramsToKg(outputGrams), operationId: operation.id });
    await appendEvent(client, operation, child, "PROCESSED", { role: "output", input_lot_ids: [parent.id], ...balance }, [consumed.eventHash]);
    return [parent.id, child.id];
  });
}

/** Child masses must add up to the parent's exactly. */
export async function splitLot(database: Database, userId: string, lotId: string, body: unknown) {
  requireLotId(lotId);
  const input = parse(splitSchema, body, "invalid_split");
  await requireActiveTrader(database, userId, VERIFY_FIRST);

  return runOperation(database, "split", userId, input, async (client, operation) => {
    const { ref } = await joinBatch(client, operation, input.batch_id, { action: "split" });
    const [parent] = await lockLots(client, [lotId]);
    requireHeldAndOwned(parent, userId, "split");
    requireNotRecalled(parent);
    const childGrams = input.child_masses_kg.map(toGrams);
    const total = childGrams.reduce((sum, grams) => sum + grams, 0);
    if (total !== toGrams(parent.massKg)) {
      throw new ApiError(400, "mass_unbalanced",
        `Child masses add up to ${gramsToKg(total)} kg; they must equal the lot's ${gramsToKg(toGrams(parent.massKg))} kg exactly.`);
    }
    const masses = childGrams.map(gramsToKg);
    await client.update(lots).set({ status: "consumed", updatedAt: new Date() }).where(eq(lots.id, parent.id));
    const consumed = await appendEvent(client, operation, { ...parent, status: "consumed" }, "SPLIT", { role: "input", child_masses_kg: masses, ...ref });

    const children: string[] = [];
    for (const mass of masses) {
      const child = await createLot(client, {
        ...inherited([parent]),
        processingState: parent.processingState,
        massKg: mass,
        originatedBy: userId,
        ownerId: userId,
        custodianId: userId,
      });
      await client.insert(lotLineage).values({ parentLotId: parent.id, childLotId: child.id, massKg: mass, operationId: operation.id });
      await appendEvent(client, operation, child, "SPLIT", { role: "output", input_lot_ids: [parent.id], ...ref }, [consumed.eventHash]);
      children.push(child.id);
    }
    return [parent.id, ...children];
  });
}

/** Two or more lots in the same state become one; values they do not share (e.g. several farmers) become null, lineage keeps them. */
export async function combineLots(database: Database, userId: string, body: unknown) {
  const input = parse(combineSchema, body, "invalid_combine");
  await requireActiveTrader(database, userId, VERIFY_FIRST);

  return runOperation(database, "combine", userId, input, async (client, operation) => {
    const { ref } = await joinBatch(client, operation, input.batch_id, { action: "combine" });
    const parents = await lockLots(client, input.lot_ids);
    for (const lot of parents) {
      requireHeldAndOwned(lot, userId, "combine");
      requireNotRecalled(lot);
    }
    if (new Set(parents.map((lot) => lot.processingState)).size > 1) {
      throw new ApiError(400, "states_differ", "Only lots in the same processing state can be combined.");
    }
    const totalGrams = parents.reduce((sum, lot) => sum + toGrams(lot.massKg), 0);
    const hashes: string[] = [];
    for (const parent of parents) {
      await client.update(lots).set({ status: "consumed", updatedAt: new Date() }).where(eq(lots.id, parent.id));
      const consumed = await appendEvent(client, operation, { ...parent, status: "consumed" }, "COMBINED", { role: "input", ...ref });
      hashes.push(consumed.eventHash);
    }
    const child = await createLot(client, {
      ...inherited(parents),
      processingState: parents[0].processingState,
      massKg: gramsToKg(totalGrams),
      originatedBy: userId,
      ownerId: userId,
      custodianId: userId,
    });
    for (const parent of parents) {
      await client.insert(lotLineage).values({ parentLotId: parent.id, childLotId: child.id, massKg: parent.massKg, operationId: operation.id });
    }
    await appendEvent(client, operation, child, "COMBINED", { role: "output", input_lot_ids: parents.map((lot) => lot.id), ...ref }, hashes);
    return [...parents.map((lot) => lot.id), child.id];
  });
}

// ── Movement and ownership ───────────────────────────────────────────

/** The custodian sends the whole lot; custody stays with them until the receiver confirms. */
export async function dispatchLot(database: Database, userId: string, lotId: string, body: unknown) {
  requireLotId(lotId);
  const input = parse(dispatchSchema, body, "invalid_dispatch");
  await requireActiveTrader(database, userId, VERIFY_FIRST);
  if (input.receiver_id === userId) throw new ApiError(400, "invalid_counterparty", "You already hold this lot.");
  await requireCounterparty(database, input.receiver_id, "receiver_id");
  if (input.transporter_id) await requireCounterparty(database, input.transporter_id, "transporter_id");

  return runOperation(database, "dispatch", userId, input, async (client, operation) => {
    const [lot] = await lockLots(client, [lotId]);
    if (lot.custodianId !== userId) throw new ApiError(403, "not_custodian", "Only the lot's custodian can dispatch it.");
    requireActive(lot);
    requireNotRecalled(lot);
    if (input.sale && lot.ownerId !== userId) throw new ApiError(403, "not_owner", "Only the lot's owner can sell it.");
    if (input.sale && lot.ownerId === input.receiver_id) throw new ApiError(400, "invalid_sale", "The receiver already owns this lot.");

    const [movement] = await client.insert(lotMovements).values({
      lotId,
      senderId: userId,
      receiverId: input.receiver_id,
      transporterId: input.transporter_id,
      senderDeclaredKg: lot.massKg,
      transportPass: input.transport_pass,
      sale: input.sale,
      dispatchOperationId: operation.id,
    }).returning({ id: lotMovements.id });
    await client.update(lots).set({ status: "in_transit", updatedAt: new Date() }).where(eq(lots.id, lotId));
    await appendEvent(client, operation, { ...lot, status: "in_transit" }, "DISPATCHED", {
      movement_id: movement.id,
      receiver_id: input.receiver_id,
      transporter_id: input.transporter_id,
      sender_declared_kg: lot.massKg,
      transport_pass: input.transport_pass,
      sale: input.sale,
    });
    await notify(client, [input.receiver_id], "lot_dispatched", `Incoming: ${lot.code}`,
      `${lot.massKg} kg ${lot.processingState.replaceAll("_", " ")} is on its way. Confirm receipt when it arrives.`, lotId);
    return [lotId];
  });
}

/**
 * The receiver confirms with the weight they measured; custody (and ownership,
 * for a sale) moves to them, and the measured weight becomes the lot's mass.
 * A weight difference or a broken seal raises a discrepancy issue.
 */
export async function receiveMovement(database: Database, userId: string, movementId: string, body: unknown) {
  if (!isUuid(movementId)) throw new ApiError(404, "movement_not_found", "Dispatch not found.");
  const input = parse(receiveSchema, body, "invalid_receipt");
  await requireActiveTrader(database, userId, VERIFY_FIRST);

  return runOperation(database, "receive", userId, input, async (client, operation) => {
    const [movement] = await client.select().from(lotMovements).where(eq(lotMovements.id, movementId)).for("update");
    if (!movement || movement.receiverId !== userId) throw new ApiError(404, "movement_not_found", "Dispatch not found.");
    if (movement.status !== "in_transit") throw new ApiError(409, "already_received", "This dispatch was already received.");
    const sealed = movement.transportPass?.seal_status === "sealed";
    if (sealed && input.seal_intact === null) {
      throw new ApiError(400, "seal_check_required", "This consignment was sealed at origin: say whether the seal is intact.");
    }
    const [lot] = await lockLots(client, [movement.lotId]);

    const sentGrams = toGrams(movement.senderDeclaredKg);
    const receivedGrams = toGrams(input.receiver_declared_kg);
    const discrepancyGrams = receivedGrams - sentGrams;
    const newOwner = movement.sale ? userId : lot.ownerId;
    const after = { ...lot, custodianId: userId, ownerId: newOwner, status: "active", massKg: gramsToKg(receivedGrams) };

    await client.update(lots).set({
      custodianId: userId, ownerId: newOwner, status: "active", massKg: after.massKg, updatedAt: new Date(),
    }).where(eq(lots.id, lot.id));
    await client.update(lotMovements).set({
      status: "received", receiverDeclaredKg: after.massKg, sealIntact: input.seal_intact,
      receivedAt: new Date(), receiveOperationId: operation.id,
    }).where(eq(lotMovements.id, movementId));
    await appendEvent(client, operation, after, "RECEIVED", {
      movement_id: movementId,
      sender_id: movement.senderId,
      sender_declared_kg: gramsToKg(sentGrams),
      receiver_declared_kg: gramsToKg(receivedGrams),
      discrepancy_kg: gramsToKg(discrepancyGrams),
      seal_intact: input.seal_intact,
      sale: movement.sale,
      previous_owner_id: movement.sale ? lot.ownerId : null,
    });

    const problems: string[] = [];
    if (discrepancyGrams !== 0) {
      problems.push(`Sender declared ${gramsToKg(sentGrams)} kg, receiver measured ${gramsToKg(receivedGrams)} kg (${discrepancyGrams > 0 ? "+" : ""}${gramsToKg(discrepancyGrams)} kg).`);
    }
    if (sealed && input.seal_intact === false) problems.push("The seal was broken on arrival.");
    if (problems.length) {
      const summary = problems.join(" ");
      await client.insert(lotIssues).values({ kind: "discrepancy", lotId: lot.id, movementId, raisedBy: userId, summary });
      await notify(client, [movement.senderId], "lot_discrepancy", `Discrepancy on ${lot.code}`, summary, lot.id);
    }
    return [lot.id];
  });
}

/** Title moves; custody does not. */
export async function transferOwnership(database: Database, userId: string, lotId: string, body: unknown) {
  requireLotId(lotId);
  const input = parse(transferOwnershipSchema, body, "invalid_transfer");
  await requireActiveTrader(database, userId, VERIFY_FIRST);
  if (input.new_owner_id === userId) throw new ApiError(400, "invalid_counterparty", "You already own this lot.");
  await requireCounterparty(database, input.new_owner_id, "new_owner_id");

  return runOperation(database, "transfer_ownership", userId, input, async (client, operation) => {
    const [lot] = await lockLots(client, [lotId]);
    if (lot.ownerId !== userId) throw new ApiError(403, "not_owner", "Only the lot's owner can transfer it.");
    requireActive(lot);
    requireNotRecalled(lot);
    await client.update(lots).set({ ownerId: input.new_owner_id, updatedAt: new Date() }).where(eq(lots.id, lotId));
    await appendEvent(client, operation, { ...lot, ownerId: input.new_owner_id }, "OWNERSHIP_TRANSFERRED", {
      previous_owner_id: userId,
      channel: input.channel,
      contract_id: input.contract_id,
    });
    return [lotId];
  });
}

/** Terminal disposition: exported at FOB (green only), sold domestically, or destroyed. The lot stays queryable. */
export async function closeLot(database: Database, userId: string, lotId: string, body: unknown) {
  requireLotId(lotId);
  const input = parse(closeSchema, body, "invalid_closure");
  await requireActiveTrader(database, userId, VERIFY_FIRST);
  if (input.buyer_id) await requireCounterparty(database, input.buyer_id, "buyer_id");

  return runOperation(database, "close", userId, input, async (client, operation) => {
    const { ref, batch } = await joinBatch(client, operation, input.batch_id, { action: "export" });
    const shipmentBuyer = batch?.shipment?.buyer_id ?? null;
    if (shipmentBuyer && input.buyer_id && input.buyer_id !== shipmentBuyer) {
      throw new ApiError(400, "invalid_counterparty", `${batch!.code} ships to a different buyer.`);
    }
    const buyerId = input.buyer_id ?? shipmentBuyer;
    const [lot] = await lockLots(client, [lotId]);
    requireHeldAndOwned(lot, userId, "close");
    if (lot.recalledAt && input.reason !== "destroyed") requireNotRecalled(lot);
    if (input.reason === "fob_export" && !isGreen(lot.processingState)) {
      throw new ApiError(400, "not_exportable", "Only green coffee is exported at FOB.");
    }
    const now = new Date();
    await client.update(lots).set({ status: "closed", closureReason: input.reason, closedAt: now, updatedAt: now })
      .where(eq(lots.id, lotId));
    await appendEvent(client, operation, { ...lot, status: "closed" }, "CLOSED", {
      reason: input.reason,
      buyer_id: buyerId,
      impurity_pct: input.impurity_pct,
      ...ref,
    });
    return [lotId];
  });
}

// ── Recall ────────────────────────────────────────────────────────────

/**
 * Recalls a lot and every lot made from it. Allowed to the lot's owner, the one
 * who created it, or staff. Everyone holding, owning or receiving an affected
 * lot is notified.
 */
export async function recallLot(database: Database, viewer: Viewer, lotId: string, body: unknown) {
  requireLotId(lotId);
  const input = parse(recallSchema, body, "invalid_recall");

  return runOperation(database, "recall", viewer.userId, input, async (client, operation) => {
    const [root] = await lockLots(client, [lotId]);
    if (!viewer.staff && root.ownerId !== viewer.userId && root.originatedBy !== viewer.userId) {
      throw new ApiError(403, "recall_not_allowed", "Only the lot's owner, its creator or platform staff can recall it.");
    }
    if (root.recalledAt) throw new ApiError(409, "already_recalled", `${root.code} is already recalled.`);
    const affected = await recallDownstream(client, operation, viewer.userId, [lotId], input.reason,
      { recalled_from_lot_id: lotId }, `Recall: ${root.code}`);
    if (viewer.staff && root.ownerId !== viewer.userId && root.originatedBy !== viewer.userId) {
      await audit(client, viewer.userId, "lot.recall", "lot", lotId);
    }
    return affected;
  });
}

/**
 * Recalls the given lots and every lot made from them (those not already
 * recalled), appending a RECALLED event to each, and notifies everyone holding,
 * owning or receiving one. Returns the affected lot ids.
 */
export async function recallDownstream(
  client: DatabaseTransaction,
  operation: Operation,
  actorId: string,
  rootIds: string[],
  reason: string,
  source: Record<string, string>,
  title: string,
): Promise<string[]> {
  const descendants = await client.execute<{ id: string }>(sql`
    with recursive downstream(id) as (
      select unnest(array[${sql.join(rootIds.map((id) => sql`${id}`), sql`, `)}]::uuid[])
      union
      select l.child_lot_id from lot_lineage l join downstream d on l.parent_lot_id = d.id
    )
    select id::text from downstream`);
  const affected = (await lockLots(client, descendants.rows.map((row) => row.id))).filter((lot) => !lot.recalledAt);
  if (!affected.length) throw new ApiError(409, "already_recalled", "Every affected lot is already recalled.");

  const now = new Date();
  for (const lot of affected) {
    await client.update(lots).set({ recalledAt: now, recallReason: reason, recalledBy: actorId, updatedAt: now })
      .where(eq(lots.id, lot.id));
    await appendEvent(client, operation, lot, "RECALLED", { reason, ...source });
  }
  const inTransit = await client.select({ receiverId: lotMovements.receiverId }).from(lotMovements)
    .where(and(inArray(lotMovements.lotId, affected.map((lot) => lot.id)), eq(lotMovements.status, "in_transit")));
  const recipients = [
    ...affected.flatMap((lot) => [lot.ownerId, lot.custodianId]),
    ...inTransit.map((row) => row.receiverId),
  ].filter((id) => id !== actorId);
  await notify(client, recipients, "lot_recall", title,
    `${reason} (${affected.length} lot${affected.length === 1 ? "" : "s"} affected)`, rootIds[0]);
  return affected.map((lot) => lot.id);
}

// ── Issues ────────────────────────────────────────────────────────────

/** A participant flags a problem with a lot. Flags never block the ledger. */
export async function raiseIssue(database: Database, viewer: Viewer, lotId: string, body: unknown, canView: (lotId: string) => Promise<boolean>) {
  requireLotId(lotId);
  const input = parse(raiseIssueSchema, body, "invalid_issue");
  if (!(await canView(lotId))) notFound();
  const [issue] = await database.insert(lotIssues)
    .values({ kind: "flag", lotId, raisedBy: viewer.userId, summary: input.summary }).returning();
  return issue;
}

/**
 * Records a disposition. Resolved, Explained and Accepted close the issue;
 * Unresolved and Escalated keep it open. Discrepancies are settled by the
 * sender or receiver, flags by whoever raised them or the lot's owner.
 */
export async function resolveIssue(database: Database, viewer: Viewer, issueId: string, body: unknown) {
  if (!isUuid(issueId)) throw new ApiError(404, "issue_not_found", "Issue not found.");
  const input = parse(resolveIssueSchema, body, "invalid_disposition");
  return transaction(database, async (client) => {
    const [issue] = await client.select({
      id: lotIssues.id, kind: lotIssues.kind, status: lotIssues.status, raisedBy: lotIssues.raisedBy,
      ownerId: lots.ownerId, senderId: lotMovements.senderId, receiverId: lotMovements.receiverId,
    }).from(lotIssues).innerJoin(lots, eq(lots.id, lotIssues.lotId))
      .leftJoin(lotMovements, eq(lotMovements.id, lotIssues.movementId))
      .where(eq(lotIssues.id, issueId)).for("update", { of: lotIssues });
    if (!issue) throw new ApiError(404, "issue_not_found", "Issue not found.");
    const parties = issue.kind === "discrepancy" ? [issue.senderId, issue.receiverId] : [issue.raisedBy, issue.ownerId];
    if (!viewer.staff && !parties.includes(viewer.userId)) {
      throw new ApiError(403, "not_allowed", issue.kind === "discrepancy"
        ? "Only the sender or receiver can settle a discrepancy."
        : "Only whoever raised the flag or the lot's owner can settle it.");
    }
    if (issue.status === "resolved") throw new ApiError(409, "already_resolved", "This issue is already resolved.");
    const closing = CLOSING_DISPOSITIONS.includes(input.disposition);
    const [updated] = await client.update(lotIssues).set({
      disposition: input.disposition,
      note: input.note,
      status: closing ? "resolved" : "open",
      resolvedBy: closing ? viewer.userId : null,
      resolvedAt: closing ? new Date() : null,
    }).where(and(eq(lotIssues.id, issueId), isNull(lotIssues.resolvedAt))).returning();
    if (viewer.staff && !parties.includes(viewer.userId)) await audit(client, viewer.userId, "lot_issue.resolve", "lot_issue", issueId);
    return updated;
  });
}
