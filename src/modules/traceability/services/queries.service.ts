import { and, asc, desc, eq, inArray, lt, or, sql } from "drizzle-orm";
import QRCode from "qrcode";
import type { Database } from "../../../infrastructure/database/db.js";
import {
  lotEvents,
  lotIssues,
  lotLineage,
  lotMovements,
  lots,
} from "../../../infrastructure/database/schema.js";
import { ApiError } from "../../../shared/errors.js";
import type { PageRequest } from "../../../shared/pagination.js";
import { isUuid, oneOf } from "../../../shared/validation.js";
import { routeOf, verifyLotChain } from "../records.js";
import type { Viewer } from "./commands.service.js";
import { notFound } from "./ledger.js";
import { publicBatches } from "./batches.service.js";

const batchIdsOf = (events: { details: Record<string, unknown> }[]) =>
  [...new Set(events.map((event) => event.details.batch_id).filter((id): id is string => typeof id === "string"))];

/** At most this many lots are walked upstream for one provenance view. */
const MAX_LINEAGE = 500;

const traderName = (id: unknown) =>
  sql<string | null>`(select coalesce(business_name, display_name) from traders where traders.id = ${id})`;
/** Business names only: an individual's personal name never appears publicly. */
const publicName = (id: unknown) =>
  sql<string | null>`(select business_name from traders where traders.id = ${id})`;

const lotSelection = {
  id: lots.id,
  code: lots.code,
  trace_code: lots.traceCode,
  commodity: lots.commodity,
  product_id: lots.productId,
  processing_state: lots.processingState,
  mass_kg: sql<string>`${lots.massKg}::text`,
  crop_year: lots.cropYear,
  grade: lots.grade,
  origin_farmer_id: lots.originFarmerId,
  origin_region: lots.originRegion,
  origin_zone: lots.originZone,
  origin_woreda: lots.originWoreda,
  origin_kebele: lots.originKebele,
  origin_geohash: lots.originGeohash,
  originated_by: lots.originatedBy,
  owner_id: lots.ownerId,
  owner_name: traderName(lots.ownerId),
  custodian_id: lots.custodianId,
  custodian_name: traderName(lots.custodianId),
  status: lots.status,
  closure_reason: lots.closureReason,
  closed_at: lots.closedAt,
  recalled_at: lots.recalledAt,
  recall_reason: lots.recallReason,
  listing_id: lots.listingId,
  chain_lot_id: lots.chainLotId,
  created_at: lots.createdAt,
};

const hashedSelection = {
  lot_id: lotEvents.lotId,
  sequence: lotEvents.sequence,
  operation_id: lotEvents.operationId,
  event_type: lotEvents.eventType,
  actor_id: lotEvents.actorId,
  owner_id: lotEvents.ownerId,
  custodian_id: lotEvents.custodianId,
  status: lotEvents.status,
  mass_kg: sql<string>`${lotEvents.massKg}::text`,
  processing_state: lotEvents.processingState,
  occurred_at: lotEvents.occurredAt,
  location: lotEvents.location,
  geohash: lotEvents.geohash,
  details: lotEvents.details,
  input_hashes: lotEvents.inputHashes,
  previous_hash: lotEvents.previousHash,
  event_hash: lotEvents.eventHash,
};

const withRoute = <T extends { processing_state: string }>(lot: T) => ({ ...lot, processing_route: routeOf(lot.processing_state) });

/** Owner or custodian at any point, sender, receiver or transporter of a dispatch, or staff. */
export async function canViewLot(database: Database, viewer: Viewer, lotId: string): Promise<boolean> {
  if (!isUuid(lotId)) return false;
  if (viewer.staff) {
    const [row] = await database.select({ id: lots.id }).from(lots).where(eq(lots.id, lotId));
    return Boolean(row);
  }
  const user = viewer.userId;
  const result = await database.execute<{ allowed: boolean }>(sql`
    select exists (
      select 1 from lot_events e where e.lot_id = ${lotId}::uuid
        and (e.actor_id = ${user} or e.owner_id = ${user} or e.custodian_id = ${user})
    ) or exists (
      select 1 from lot_movements m where m.lot_id = ${lotId}::uuid
        and (m.receiver_id = ${user} or m.transporter_id = ${user})
    ) as allowed`);
  return Boolean(result.rows[0]?.allowed);
}

/** `custody`: lots the caller holds (default). `owned`: lots the caller owns, wherever they are. */
export async function listLots(database: Database, userId: string, scope: unknown, page: PageRequest) {
  const which = scope === undefined ? "custody" : oneOf(scope, ["custody", "owned"], "invalid_scope");
  const cursor = page.after;
  const rows = await database.select({
    ...lotSelection,
    _k0: sql<string>`${lots.createdAt}::text`,
    _k1: sql<string>`${lots.id}::text`,
  }).from(lots).where(and(
    which === "custody" ? eq(lots.custodianId, userId) : eq(lots.ownerId, userId),
    inArray(lots.status, ["active", "in_transit"]),
    cursor
      ? or(lt(lots.createdAt, new Date(cursor[0])), and(eq(lots.createdAt, new Date(cursor[0])), lt(lots.id, cursor[1])))
      : undefined,
  )).orderBy(desc(lots.createdAt), desc(lots.id)).limit(page.limit + 1);
  return rows.map(withRoute);
}

export async function lotSummaries(database: Database, lotIds: string[]) {
  if (!lotIds.length) return [];
  const rows = await database.select(lotSelection).from(lots).where(inArray(lots.id, lotIds));
  const byId = new Map(rows.map((row) => [row.id, withRoute(row)]));
  return lotIds.map((id) => byId.get(id)).filter((row) => row !== undefined);
}

/** Every lot `lotId` was made from, itself included, up to MAX_LINEAGE. */
async function upstreamLotIds(database: Database, lotId: string): Promise<string[]> {
  const result = await database.execute<{ id: string }>(sql`
    with recursive upstream(id) as (
      select ${lotId}::uuid
      union
      select l.parent_lot_id from lot_lineage l join upstream u on l.child_lot_id = u.id
    )
    select id::text from upstream limit ${MAX_LINEAGE}`);
  return result.rows.map((row) => row.id);
}

/** Checks the hash chain of every lot in `lotIds` (a lineage), inputs included. */
function verifyLineage<E extends Parameters<typeof verifyLotChain>[0][number]>(events: E[], lotIds: string[]) {
  const known = new Set(events.map((event) => event.event_hash));
  const byLot = new Map<string, E[]>();
  for (const event of events) byLot.set(event.lot_id, [...(byLot.get(event.lot_id) ?? []), event]);
  const lotsChecked = lotIds.map((id) => ({ lot_id: id, ...verifyLotChain(byLot.get(id) ?? [], known) }));
  const broken = lotsChecked.filter((lot) => !lot.intact);
  return { intact: broken.length === 0, broken_lots: broken };
}

/** A lot with its events, lineage, dispatches, issues and an integrity check of its whole upstream chain. */
export async function lotDetail(database: Database, viewer: Viewer, lotId: string) {
  if (!(await canViewLot(database, viewer, lotId))) notFound();
  const [lot] = await database.select(lotSelection).from(lots).where(eq(lots.id, lotId));
  if (!lot) notFound();

  const upstream = await upstreamLotIds(database, lotId);
  const allEvents = await database.select({
    id: lotEvents.id,
    ...hashedSelection,
    actor_name: traderName(lotEvents.actorId),
    recorded_at: lotEvents.recordedAt,
    chain_status: lotEvents.chainStatus,
    chain_tx_hash: lotEvents.chainTxHash,
  }).from(lotEvents).where(inArray(lotEvents.lotId, upstream)).orderBy(asc(lotEvents.lotId), asc(lotEvents.sequence));

  const [parents, children, movements, issues] = await Promise.all([
    database.select({
      lot_id: lotLineage.parentLotId, code: lots.code, processing_state: lots.processingState,
      mass_kg: sql<string>`${lotLineage.massKg}::text`, operation_id: lotLineage.operationId,
    }).from(lotLineage).innerJoin(lots, eq(lots.id, lotLineage.parentLotId)).where(eq(lotLineage.childLotId, lotId)),
    database.select({
      lot_id: lotLineage.childLotId, code: lots.code, processing_state: lots.processingState,
      mass_kg: sql<string>`${lotLineage.massKg}::text`, operation_id: lotLineage.operationId,
    }).from(lotLineage).innerJoin(lots, eq(lots.id, lotLineage.childLotId)).where(eq(lotLineage.parentLotId, lotId)),
    database.select({
      id: lotMovements.id,
      sender_id: lotMovements.senderId, sender_name: traderName(lotMovements.senderId),
      receiver_id: lotMovements.receiverId, receiver_name: traderName(lotMovements.receiverId),
      transporter_id: lotMovements.transporterId, transporter_name: traderName(lotMovements.transporterId),
      sender_declared_kg: sql<string>`${lotMovements.senderDeclaredKg}::text`,
      receiver_declared_kg: sql<string | null>`${lotMovements.receiverDeclaredKg}::text`,
      transport_pass: lotMovements.transportPass, sale: lotMovements.sale,
      seal_intact: lotMovements.sealIntact, status: lotMovements.status,
      dispatched_at: lotMovements.dispatchedAt, received_at: lotMovements.receivedAt,
    }).from(lotMovements).where(eq(lotMovements.lotId, lotId)).orderBy(desc(lotMovements.dispatchedAt)),
    database.select().from(lotIssues).where(eq(lotIssues.lotId, lotId)).orderBy(desc(lotIssues.createdAt)),
  ]);

  const ownEvents = allEvents.filter((event) => event.lot_id === lotId);
  const batches = await publicBatches(database, batchIdsOf(ownEvents));
  return {
    ...withRoute(lot),
    events: ownEvents,
    // The processing runs and shipments this lot went through.
    batches: [...batches.values()],
    parents,
    children,
    movements,
    issues,
    integrity: verifyLineage(allEvents, upstream),
  };
}

/** Dispatches to or from the caller. Incoming in-transit ones are the receipts to confirm. */
export async function listMovements(database: Database, userId: string, direction: unknown, status: unknown) {
  const way = direction === undefined ? "incoming" : oneOf(direction, ["incoming", "outgoing", "carried"], "invalid_direction");
  const state = status === undefined ? "in_transit" : oneOf(status, ["in_transit", "received"], "invalid_status");
  const party = way === "incoming" ? lotMovements.receiverId : way === "outgoing" ? lotMovements.senderId : lotMovements.transporterId;
  return database.select({
    id: lotMovements.id,
    lot_id: lotMovements.lotId,
    lot_code: lots.code,
    processing_state: lots.processingState,
    sender_id: lotMovements.senderId, sender_name: traderName(lotMovements.senderId),
    receiver_id: lotMovements.receiverId, receiver_name: traderName(lotMovements.receiverId),
    transporter_id: lotMovements.transporterId, transporter_name: traderName(lotMovements.transporterId),
    sender_declared_kg: sql<string>`${lotMovements.senderDeclaredKg}::text`,
    receiver_declared_kg: sql<string | null>`${lotMovements.receiverDeclaredKg}::text`,
    transport_pass: lotMovements.transportPass,
    sale: lotMovements.sale,
    // A sealed consignment needs its seal checked on receipt.
    requires_seal_check: sql<boolean>`coalesce(${lotMovements.transportPass}->>'seal_status' = 'sealed', false)`,
    status: lotMovements.status,
    dispatched_at: lotMovements.dispatchedAt,
    received_at: lotMovements.receivedAt,
  }).from(lotMovements).innerJoin(lots, eq(lots.id, lotMovements.lotId))
    .where(and(eq(party, userId), eq(lotMovements.status, state)))
    .orderBy(desc(lotMovements.dispatchedAt)).limit(200);
}

/** Issues the caller raised, or on lots they own or hold, or on dispatches they sent or received. Staff see all. */
export async function listIssues(database: Database, viewer: Viewer, status: unknown) {
  const state = status === undefined ? "open" : oneOf(status, ["open", "resolved"], "invalid_status");
  const user = viewer.userId;
  return database.select({
    id: lotIssues.id,
    kind: lotIssues.kind,
    lot_id: lotIssues.lotId,
    lot_code: lots.code,
    movement_id: lotIssues.movementId,
    raised_by: lotIssues.raisedBy,
    raised_by_name: traderName(lotIssues.raisedBy),
    summary: lotIssues.summary,
    status: lotIssues.status,
    disposition: lotIssues.disposition,
    note: lotIssues.note,
    resolved_at: lotIssues.resolvedAt,
    created_at: lotIssues.createdAt,
  }).from(lotIssues).innerJoin(lots, eq(lots.id, lotIssues.lotId))
    .leftJoin(lotMovements, eq(lotMovements.id, lotIssues.movementId))
    .where(and(
      eq(lotIssues.status, state),
      viewer.staff ? undefined : or(
        eq(lotIssues.raisedBy, user), eq(lots.ownerId, user), eq(lots.custodianId, user),
        eq(lotMovements.senderId, user), eq(lotMovements.receiverId, user),
      ),
    )).orderBy(desc(lotIssues.createdAt)).limit(200);
}

/** QR code (SVG) linking to the lot's public provenance page. */
export async function lotQrCode(database: Database, viewer: Viewer, lotId: string, publicAppUrl: string) {
  if (!(await canViewLot(database, viewer, lotId))) notFound();
  const [lot] = await database.select({ traceCode: lots.traceCode, code: lots.code }).from(lots).where(eq(lots.id, lotId));
  if (!lot) notFound();
  const traceUrl = `${publicAppUrl.replace(/\/+$/, "")}/trace/${lot.traceCode}`;
  const svg = await QRCode.toString(traceUrl, { type: "svg", errorCorrectionLevel: "M", margin: 1 });
  return { code: lot.code, trace_code: lot.traceCode, trace_url: traceUrl, svg };
}

/**
 * What anyone scanning the QR code sees: the lot, every lot it was made from
 * back to the farm gate, each lot's timeline, and whether the whole hash chain
 * is intact. Business names only; no personal data, prices or documents.
 */
export async function publicProvenance(database: Database, traceCode: string) {
  if (!/^[A-Za-z0-9_-]{10,32}$/.test(traceCode)) notFound();
  const [lot] = await database.select({ id: lots.id }).from(lots).where(eq(lots.traceCode, traceCode));
  if (!lot) notFound();
  const upstream = await upstreamLotIds(database, lot.id);

  const [lineageLots, edges, events] = await Promise.all([
    database.select({
      id: lots.id,
      code: lots.code,
      processing_state: lots.processingState,
      mass_kg: sql<string>`${lots.massKg}::text`,
      crop_year: lots.cropYear,
      grade: lots.grade,
      origin_farmer_name: publicName(lots.originFarmerId),
      origin_region: lots.originRegion,
      origin_zone: lots.originZone,
      origin_woreda: lots.originWoreda,
      origin_kebele: lots.originKebele,
      origin_geohash: lots.originGeohash,
      status: lots.status,
      closure_reason: lots.closureReason,
      recalled_at: lots.recalledAt,
      recall_reason: lots.recallReason,
      chain_lot_id: lots.chainLotId,
    }).from(lots).where(inArray(lots.id, upstream)),
    database.select({
      parent_lot_id: lotLineage.parentLotId,
      child_lot_id: lotLineage.childLotId,
      mass_kg: sql<string>`${lotLineage.massKg}::text`,
    }).from(lotLineage).where(inArray(lotLineage.childLotId, upstream)),
    database.select({
      ...hashedSelection,
      actor_name: publicName(lotEvents.actorId),
      actor_city: sql<string | null>`(select city from traders where traders.id = ${lotEvents.actorId})`,
      chain_status: lotEvents.chainStatus,
      chain_tx_hash: lotEvents.chainTxHash,
    }).from(lotEvents).where(inArray(lotEvents.lotId, upstream)).orderBy(asc(lotEvents.occurredAt), asc(lotEvents.sequence)),
  ]);

  const integrity = verifyLineage(events, upstream);
  const batches = await publicBatches(database, batchIdsOf(events));
  const self = lineageLots.find((row) => row.id === lot.id)!;
  return {
    lot: withRoute(self),
    lineage: lineageLots.filter((row) => row.id !== lot.id).map(withRoute),
    edges,
    timeline: events.map((event) => ({
      lot_id: event.lot_id,
      lot_code: lineageLots.find((row) => row.id === event.lot_id)?.code ?? null,
      sequence: event.sequence,
      event_type: event.event_type,
      role: (event.details.role as string | undefined) ?? null,
      occurred_at: event.occurred_at,
      location: event.location,
      processing_state: event.processing_state,
      mass_kg: event.mass_kg,
      actor_name: event.actor_name,
      actor_city: event.actor_city,
      // Public facts of the step; commercial details (prices, contracts, parties) stay private.
      reason: event.event_type === "RECALLED" ? (event.details.reason ?? null) : null,
      loss_kg: event.event_type === "PROCESSED" ? (event.details.loss_kg ?? null) : null,
      // The processing run or shipment: facility, dates, settings and quality results.
      batch: typeof event.details.batch_id === "string" ? (batches.get(event.details.batch_id) ?? null) : null,
      event_hash: event.event_hash,
      chain_status: event.chain_status,
      chain_tx_hash: event.chain_tx_hash,
    })),
    integrity: {
      ...integrity,
      anchored_events: events.filter((event) => event.chain_status === "anchored").length,
      total_events: events.length,
      lots_checked: upstream.length,
      truncated: upstream.length >= MAX_LINEAGE,
    },
  };
}

export function requireMovementId(movementId: string) {
  if (!isUuid(movementId)) throw new ApiError(404, "movement_not_found", "Dispatch not found.");
}
