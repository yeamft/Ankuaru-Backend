import { asc, eq, inArray, sql } from "drizzle-orm";
import { erc20Abi, formatUnits } from "viem";
import type { Database } from "../../../infrastructure/database/db.js";
import { lotEvents, lotLineage, lots } from "../../../infrastructure/database/schema.js";
import { ApiError } from "../../../shared/errors.js";
import { attestationAbi, custodyAbi, disputesAbi, escrowAbi, recallsAbi, registryAbi } from "../abi.js";
import { digestToBytes32, eventTypeIndex, lotChainId, managedAddressOf, orderChainId } from "../identifiers.js";
import type { ChainRuntime } from "../runtime.js";

/** Live chain reads are per lot and per event; a very long lineage is checked up to this many lots. */
const MAX_VERIFIED_LOTS = 100;
const ESCROW_STATUSES = ["None", "Funded", "Shipped", "Delivered", "Disputed", "Released", "Refunded", "Resolved"] as const;
const DISPUTE_STATUSES = ["None", "Open", "Resolved"] as const;

export function requireChain(runtime: ChainRuntime | null): ChainRuntime {
  if (!runtime) throw new ApiError(503, "chain_unavailable", "Blockchain verification is not configured.");
  return runtime;
}

/** Public chain settings, so wallets can call the contracts (e.g. fund an escrow) directly. */
export function chainInfo(runtime: ChainRuntime | null) {
  if (!runtime) return { enabled: false };
  return {
    enabled: true,
    chain_id: runtime.config.chainId,
    contracts: runtime.config.contracts,
    operator_address: runtime.wallet?.account.address ?? null,
  };
}

const ON_CHAIN_STATUS = ["none", "active", "in_transit", "consumed", "closed"] as const;

/**
 * Checks a lot, and every lot it was made from, against the chain, live: each
 * lot is registered with the same parents, its owner, custodian and status
 * match, its recall status matches, and every event hash is attested for that
 * lot with the same type. Anyone can run it from the QR code.
 */
export async function verifyTrace(database: Database, chain: ChainRuntime | null, traceCode: string) {
  const runtime = requireChain(chain);
  if (!/^[A-Za-z0-9_-]{10,32}$/.test(traceCode)) throw new ApiError(404, "lot_not_found", "Lot not found.");
  const [root] = await database.select({ id: lots.id }).from(lots).where(eq(lots.traceCode, traceCode));
  if (!root) throw new ApiError(404, "lot_not_found", "Lot not found.");
  const upstream = await database.execute<{ id: string }>(sql`
    with recursive upstream(id) as (
      select ${root.id}::uuid
      union
      select l.parent_lot_id from lot_lineage l join upstream u on l.child_lot_id = u.id
    )
    select id::text from upstream limit ${MAX_VERIFIED_LOTS}`);
  const lotIds = upstream.rows.map((row) => row.id);

  const [lotRows, edges, events] = await Promise.all([
    database.select({
      id: lots.id, code: lots.code, owner: lots.ownerId, custodian: lots.custodianId,
      status: lots.status, recalled: sql<boolean>`${lots.recalledAt} is not null`,
    }).from(lots).where(inArray(lots.id, lotIds)),
    database.select({ parent: lotLineage.parentLotId, child: lotLineage.childLotId })
      .from(lotLineage).where(inArray(lotLineage.childLotId, lotIds)),
    database.select({
      lotId: lotEvents.lotId, sequence: lotEvents.sequence, eventType: lotEvents.eventType,
      eventHash: lotEvents.eventHash, txHash: lotEvents.chainTxHash,
    }).from(lotEvents).where(inArray(lotEvents.lotId, lotIds)).orderBy(asc(lotEvents.lotId), asc(lotEvents.sequence)),
  ]);

  const { publicClient: read, config } = runtime;
  const results = await Promise.all(lotRows.map(async (lot) => {
    const chainId = lotChainId(lot.id);
    const [registered, recalled, state] = await Promise.all([
      read.readContract({ address: config.contracts.registry, abi: registryAbi, functionName: "isRegistered", args: [chainId] }),
      read.readContract({ address: config.contracts.recalls, abi: recallsAbi, functionName: "isRecalled", args: [chainId] }),
      read.readContract({ address: config.contracts.custody, abi: custodyAbi, functionName: "lotState", args: [chainId] }),
    ]);
    const parents = registered
      ? await read.readContract({ address: config.contracts.registry, abi: registryAbi, functionName: "parentsOf", args: [chainId] })
      : [];
    const expectedParents = edges.filter((edge) => edge.child === lot.id).map((edge) => lotChainId(edge.parent)).sort();
    const lotEventsChecked = await Promise.all(events.filter((event) => event.lotId === lot.id).map(async (event) => {
      const hash = digestToBytes32(event.eventHash);
      const attested = await read.readContract({
        address: config.contracts.attestation, abi: attestationAbi, functionName: "isAttested", args: [hash],
      });
      if (!attested) return { sequence: event.sequence, event_type: event.eventType, event_hash: event.eventHash, attested: false, matches: false, attested_at: null, tx_hash: event.txHash };
      const record = await read.readContract({
        address: config.contracts.attestation, abi: attestationAbi, functionName: "getAttestation", args: [hash],
      });
      return {
        sequence: event.sequence,
        event_type: event.eventType,
        event_hash: event.eventHash,
        attested: true,
        // Same lot and type as the platform says; a mismatch means the record was swapped.
        matches: record.subjectId === chainId && record.eventType === eventTypeIndex(event.eventType),
        attested_at: new Date(Number(record.attestedAt) * 1000),
        tx_hash: event.txHash,
      };
    }));
    // On-chain state lags while the lot's latest operations are still being anchored.
    const stateMatches = registered
      && state.owner === managedAddressOf(lot.owner)
      && state.custodian === managedAddressOf(lot.custodian)
      && ON_CHAIN_STATUS[state.status] === lot.status;
    return {
      lot_id: lot.id,
      code: lot.code,
      registered,
      lineage_matches: registered && [...parents].sort().join() === expectedParents.join(),
      state_matches: stateMatches,
      on_chain_status: ON_CHAIN_STATUS[state.status] ?? "unknown",
      recall_matches: recalled === lot.recalled,
      events: lotEventsChecked,
      fully_verified: registered && stateMatches && recalled === lot.recalled
        && [...parents].sort().join() === expectedParents.join()
        && lotEventsChecked.length > 0 && lotEventsChecked.every((event) => event.attested && event.matches),
    };
  }));

  const rootResult = results.find((result) => result.lot_id === root.id)!;
  return {
    chain_id: config.chainId,
    lot_chain_id: lotChainId(root.id),
    lot: rootResult,
    lineage: results.filter((result) => result.lot_id !== root.id),
    lots_checked: results.length,
    attested_events: results.reduce((sum, result) => sum + result.events.filter((event) => event.attested).length, 0),
    total_events: events.length,
    // Every lot back to the farm gate checks out; pending anchoring makes this false until it lands.
    fully_verified: results.every((result) => result.fully_verified),
    truncated: lotIds.length >= MAX_VERIFIED_LOTS,
  };
}

/** An order's escrow and dispute, read from the chain. */
export async function escrowStatus(chain: ChainRuntime | null, orderRef: string) {
  const runtime = requireChain(chain);
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(orderRef)) throw new ApiError(400, "invalid_order", "Order reference is not valid.");
  const { publicClient: read, config } = runtime;
  const orderId = orderChainId(orderRef);
  const escrow = await read.readContract({ address: config.contracts.escrow, abi: escrowAbi, functionName: "getEscrow", args: [orderId] });
  if (escrow.status === 0) throw new ApiError(404, "escrow_not_found", "No escrow is funded for this order.");
  const [dispute, decimals, disputeWindow] = await Promise.all([
    read.readContract({ address: config.contracts.disputes, abi: disputesAbi, functionName: "getDispute", args: [orderId] }),
    read.readContract({ address: escrow.token, abi: erc20Abi, functionName: "decimals" }).catch(() => 18),
    read.readContract({ address: config.contracts.escrow, abi: escrowAbi, functionName: "disputeWindow" }),
  ]);
  const deliveredAt = escrow.deliveredAt ? new Date(Number(escrow.deliveredAt) * 1000) : null;
  return {
    order_chain_id: orderId,
    status: ESCROW_STATUSES[escrow.status] ?? "Unknown",
    buyer: escrow.buyer,
    seller: escrow.seller,
    token: escrow.token,
    amount: formatUnits(escrow.amount, Number(decimals)),
    amount_raw: escrow.amount.toString(),
    fee_bps: escrow.feeBps,
    ship_by: new Date(Number(escrow.shipBy) * 1000),
    delivered_at: deliveredAt,
    releasable_at: deliveredAt ? new Date(deliveredAt.getTime() + Number(disputeWindow) * 1000) : null,
    dispute: dispute.status === 0 ? null : {
      status: DISPUTE_STATUSES[dispute.status] ?? "Unknown",
      opened_by: dispute.openedBy,
      opened_at: new Date(Number(dispute.openedAt) * 1000),
      buyer_bps: dispute.status === 2 ? dispute.buyerBps : null,
      decision_hash: dispute.status === 2 ? dispute.decisionHash : null,
    },
  };
}
