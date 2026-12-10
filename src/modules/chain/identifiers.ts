import { createHash } from "node:crypto";
import { encodePacked, getAddress, keccak256, stringToHex, toBytes, zeroHash, type Hex } from "viem";
import { canonicalJson, EVENT_TYPES } from "../traceability/records.js";

/**
 * How platform records map to on-chain identifiers. These must never change
 * once a contract is in use: they are how existing chain records are found.
 */

/** bytes32 lot id in ProductRegistry and CustodyTracker. */
export const lotChainId = (lotId: string): Hex => keccak256(toBytes(`ankuaru.lot:${lotId}`));

/** bytes32 order id in PaymentEscrow and DisputeResolution. */
export const orderChainId = (orderRef: string): Hex => keccak256(toBytes(`ankuaru.order:${orderRef}`));

/** bytes32 reference to a platform account, as AnkuaruAccess.registerManagedAccount takes it. */
export const accountRef = (accountId: string): Hex => keccak256(toBytes(`ankuaru.account:${accountId}`));

/** The keyless address standing for an account on-chain; same derivation as AnkuaruAccess.managedAddressOf. */
export function managedAddressOf(accountId: string): `0x${string}` {
  const digest = keccak256(encodePacked(["string", "bytes32"], ["ankuaru.managed-account", accountRef(accountId)]));
  return getAddress(`0x${digest.slice(-40)}`);
}

/** A SHA-256 hex digest (as the backend stores them) as bytes32. */
export const digestToBytes32 = (hex: string): Hex => `0x${hex}`;

export const sha256Bytes32 = (text: string): Hex =>
  `0x${createHash("sha256").update(text).digest("hex")}`;

/** A geohash as left-aligned ASCII bytes32; zero when there is none. */
export const locationRef = (geohash: string | null): Hex => (geohash ? stringToHex(geohash, { size: 32 }) : zeroHash);

/** Index of an event type in the contracts' EventType enum. */
export function eventTypeIndex(eventType: string): number {
  const index = (EVENT_TYPES as readonly string[]).indexOf(eventType);
  if (index < 0) throw new Error(`Unknown event type ${eventType}`);
  return index;
}

/** A lot's fixed facts: what never changes once it exists (mass and state change through events). */
export type LotMetadata = {
  id: string;
  code: string;
  trace_code: string;
  commodity: string;
  product_id: string | null;
  crop_year: number | null;
  origin_farmer_id: string | null;
  origin_region: string | null;
  origin_zone: string | null;
  origin_woreda: string | null;
  origin_kebele: string | null;
  origin_geohash: string | null;
  originated_by: string;
};

/** SHA-256 of the lot's canonical fixed facts: the metadata hash ProductRegistry stores. */
export const lotMetadataHash = (lot: LotMetadata): Hex => sha256Bytes32(canonicalJson(lot));

export const unixSeconds = (date: Date): bigint => BigInt(Math.floor(date.getTime() / 1000));
