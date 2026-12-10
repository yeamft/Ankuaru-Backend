import { createHash } from "node:crypto";

/** Coffee from the tree to export. The route is implied by the state. */
export const PROCESSING_STATES = [
  "cherry",
  "wet_parchment",
  "dry_parchment",
  "dried_cherry",
  "green_washed",
  "green_natural",
] as const;
export type ProcessingState = (typeof PROCESSING_STATES)[number];

/** Which state each processing step may produce. Washed: cherry → wet → dry parchment → green. Natural: cherry → dried cherry → green. */
export const TRANSITIONS: Record<ProcessingState, readonly ProcessingState[]> = {
  cherry: ["wet_parchment", "dried_cherry"],
  wet_parchment: ["dry_parchment"],
  dry_parchment: ["green_washed"],
  dried_cherry: ["green_natural"],
  green_washed: [],
  green_natural: [],
};

/** What a farmer can bring to the farm gate. */
export const ORIGIN_STATES: readonly ProcessingState[] = ["cherry", "dried_cherry"];

export const routeOf = (state: string): "washed" | "natural" | null =>
  state === "cherry" ? null : ["wet_parchment", "dry_parchment", "green_washed"].includes(state) ? "washed" : "natural";

export const isGreen = (state: string) => state === "green_washed" || state === "green_natural";

/** Same order as the contracts' EventType enum; the backend sends the index. */
export const EVENT_TYPES = [
  "ORIGINATED",
  "INTAKE",
  "PROCESSED",
  "SPLIT",
  "COMBINED",
  "DISPATCHED",
  "RECEIVED",
  "OWNERSHIP_TRANSFERRED",
  "CLOSED",
  "RECALLED",
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

/**
 * Batches: a processing run at a facility, or an export shipment. A processing
 * batch may process lots only into the states its kind produces; any processing
 * batch may split and combine. Sorting and grading only splits and combines.
 */
export const BATCH_KINDS = ["wet_milling", "drying", "dry_milling", "sorting_grading", "export_shipment"] as const;
export type BatchKind = (typeof BATCH_KINDS)[number];
export const BATCH_OUTPUT_STATES: Record<BatchKind, readonly ProcessingState[]> = {
  wet_milling: ["wet_parchment"],
  drying: ["dry_parchment", "dried_cherry"],
  dry_milling: ["green_washed", "green_natural"],
  sorting_grading: [],
  export_shipment: [],
};

export const LOSS_CATEGORIES = ["processing_loss", "moisture_loss", "handling_loss", "spillage", "theft", "other"] as const;
export const TRANSACTION_CHANNELS = ["primary_transaction_center", "direct_linkage", "ecx"] as const;
export const CLOSURE_REASONS = ["fob_export", "domestic_disposition", "destroyed"] as const;
export const DISPOSITIONS = ["Resolved", "Explained", "Accepted", "Unresolved", "Escalated"] as const;
/** Dispositions that close an issue; Unresolved and Escalated leave it open. */
export const CLOSING_DISPOSITIONS: readonly string[] = ["Resolved", "Explained", "Accepted"];

// ── Mass ──────────────────────────────────────────────────────────────
// All arithmetic is in whole grams, so balances are exact; the database keeps kg with 3 decimals.

export const toGrams = (kg: number | string): number => Math.round(Number(kg) * 1000);
/** The canonical text of a mass: what NUMERIC(14,3)::text returns, and what is hashed. */
export const gramsToKg = (grams: number): string => (grams / 1000).toFixed(3);
export const kgText = (kg: number | string): string => gramsToKg(toGrams(kg));

// ── Hashing ───────────────────────────────────────────────────────────

/** The fields an event hash covers: what happened, to which lot, by whom, the lot's state after it, and its links. */
export type HashedEvent = {
  lot_id: string;
  sequence: number;
  operation_id: string;
  event_type: string;
  actor_id: string;
  owner_id: string;
  custodian_id: string;
  status: string;
  mass_kg: string;
  processing_state: string;
  occurred_at: Date;
  location: string | null;
  geohash: string | null;
  details: Record<string, unknown>;
  input_hashes: string[];
  previous_hash: string | null;
};

/** JSON with object keys sorted at every level, so the same record always hashes the same. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
}

/** SHA-256 (hex) of the event's canonical record: the value anchored on-chain. */
export function hashEvent(event: HashedEvent): string {
  // Exactly these fields: rows passed in carry more (ids, names, chain status).
  const hashed: HashedEvent = {
    lot_id: event.lot_id,
    sequence: event.sequence,
    operation_id: event.operation_id,
    event_type: event.event_type,
    actor_id: event.actor_id,
    owner_id: event.owner_id,
    custodian_id: event.custodian_id,
    status: event.status,
    mass_kg: kgText(event.mass_kg),
    processing_state: event.processing_state,
    occurred_at: event.occurred_at,
    location: event.location,
    geohash: event.geohash,
    details: event.details,
    input_hashes: [...event.input_hashes].sort(),
    previous_hash: event.previous_hash,
  };
  return createHash("sha256").update(canonicalJson(hashed)).digest("hex");
}

/**
 * Whether one lot's stored chain still matches: each hash recomputes from its
 * fields and links to the event before. `knownHashes` are the hashes of every
 * ancestor event; a derived lot's first event must point into them.
 */
export function verifyLotChain(
  events: (HashedEvent & { event_hash: string })[],
  knownHashes: ReadonlySet<string> = new Set(),
) {
  let previous: string | null = null;
  for (const [index, event] of events.entries()) {
    const linked = event.sequence === index + 1 && event.previous_hash === previous;
    const inputsKnown = event.input_hashes.every((hash) => knownHashes.has(hash));
    if (!linked || !inputsKnown || hashEvent(event) !== event.event_hash) {
      return { intact: false, broken_at_sequence: event.sequence };
    }
    previous = event.event_hash;
  }
  return { intact: true, broken_at_sequence: null };
}
