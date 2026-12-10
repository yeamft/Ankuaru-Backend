import { z } from "zod";
import {
  BATCH_KINDS,
  CLOSURE_REASONS,
  DISPOSITIONS,
  LOSS_CATEGORIES,
  ORIGIN_STATES,
  PROCESSING_STATES,
  TRANSACTION_CHANNELS,
} from "./records.js";

const optionalText = (max: number) =>
  z.string().trim().max(max, `Must be at most ${max} characters.`).transform((value) => value || null)
    .nullish().transform((value) => value ?? null);

const geohash = z.string().trim().toLowerCase()
  .regex(/^[0-9b-hjkmnp-z]{1,12}$/, "geohash must be a valid geohash of up to 12 characters.")
  .nullish().transform((value) => value ?? null);

/** kg with at most 3 decimals (grams). */
const massKg = (field: string) => z.coerce.number({ invalid_type_error: `${field} must be a number.` })
  .positive(`${field} must be greater than zero.`).max(1e9, `${field} is too large.`)
  .refine((value) => Math.abs(value * 1000 - Math.round(value * 1000)) < 1e-6, `${field} can have at most 3 decimals (grams).`);

const nonNegativeKg = (field: string) => z.coerce.number({ invalid_type_error: `${field} must be a number.` })
  .min(0, `${field} cannot be negative.`).max(1e9)
  .refine((value) => Math.abs(value * 1000 - Math.round(value * 1000)) < 1e-6, `${field} can have at most 3 decimals (grams).`)
  .default(0);

const percent = (field: string) => z.coerce.number().min(0, `${field} must be 0–100.`).max(100, `${field} must be 0–100.`);

const traderId = (field: string) => z.string({ required_error: `${field} is required.` }).trim().min(1, `${field} is required.`).max(100);

/** Up to a day ahead allows for clock drift on capture devices; never further. */
const occurredAt = z.string().datetime({ offset: true, message: "occurred_at must be an ISO 8601 date-time." })
  .transform((value) => new Date(value))
  .refine((value) => value.getTime() <= Date.now() + 86_400_000, "occurred_at cannot be in the future.")
  .optional();

/** Every command takes these: when it happened (offline capture), where, and an idempotency key. */
const common = {
  occurred_at: occurredAt,
  location: optionalText(200),
  geohash,
  client_event_id: z.string().trim().min(1).max(100).nullish().transform((value) => value ?? null),
};

/** The open batch (processing run or shipment) an operation is recorded in. */
const batchId = z.string().uuid("batch_id must be a batch ID.").nullish().transform((value) => value ?? null);

const choice = <T extends readonly [string, ...string[]]>(values: T, field: string) =>
  z.enum(values, { errorMap: () => ({ message: `${field} must be one of ${values.join(", ")}.` }) });

export const originateSchema = z.object({
  ...common,
  mass_kg: massKg("mass_kg"),
  processing_state: choice(ORIGIN_STATES as unknown as [string, ...string[]], "processing_state").default("cherry"),
  crop_year: z.coerce.number().int().min(2000).max(2100).nullish().transform((value) => value ?? null),
  product_id: z.string().trim().min(1).nullish().transform((value) => value ?? null),
  listing_id: z.string().trim().min(1).nullish().transform((value) => value ?? null),
  region: optionalText(100),
  zone: optionalText(100),
  woreda: optionalText(100),
  kebele: optionalText(100),
});

export const processSchema = z.object({
  ...common,
  batch_id: batchId,
  output_state: choice(PROCESSING_STATES, "output_state"),
  reject_kg: nonNegativeKg("reject_kg"),
  loss_kg: nonNegativeKg("loss_kg"),
  loss_category: choice(LOSS_CATEGORIES, "loss_category").nullish().transform((value) => value ?? null),
  moisture_pct: percent("moisture_pct").nullish().transform((value) => value ?? null),
  by_products: z.array(z.object({
    kind: z.string().trim().min(1).max(60),
    mass_kg: massKg("by-product mass_kg"),
  })).max(10).default([]),
  grade: optionalText(60),
}).refine((input) => input.loss_kg === 0 || input.loss_category, "loss_category is required when loss_kg is above zero.");

export const splitSchema = z.object({
  ...common,
  batch_id: batchId,
  child_masses_kg: z.array(massKg("Each child mass")).min(2, "Split into at least 2 lots.").max(50, "Split into at most 50 lots."),
});

export const combineSchema = z.object({
  ...common,
  batch_id: batchId,
  lot_ids: z.array(z.string().uuid("lot_ids must be lot IDs.")).min(2, "Combine at least 2 lots.").max(50)
    .refine((ids) => new Set(ids).size === ids.length, "lot_ids must not repeat."),
});

export const dispatchSchema = z.object({
  ...common,
  receiver_id: traderId("receiver_id"),
  transporter_id: z.string().trim().min(1).max(100).nullish().transform((value) => value ?? null),
  transport_pass: z.object({
    volume_bags: z.coerce.number().int().positive("volume_bags must be a positive whole number.").max(100_000),
    grade: optionalText(60),
    seal_status: choice(["sealed", "unsealed"] as const, "seal_status"),
  }).nullish().transform((value) => value ?? null),
  /** The owner sells the lot to the receiver; ownership moves when the receipt is confirmed. */
  sale: z.object({
    channel: choice(TRANSACTION_CHANNELS, "channel").nullish().transform((value) => value ?? null),
    contract_id: optionalText(100),
  }).nullish().transform((value) => value ?? null),
}).refine((input) => input.sale?.channel !== "direct_linkage" || input.sale.contract_id,
  "A direct-linkage sale needs its registered contract_id.");

export const receiveSchema = z.object({
  ...common,
  receiver_declared_kg: massKg("receiver_declared_kg"),
  seal_intact: z.boolean().nullish().transform((value) => value ?? null),
});

export const transferOwnershipSchema = z.object({
  ...common,
  new_owner_id: traderId("new_owner_id"),
  channel: choice(TRANSACTION_CHANNELS, "channel").nullish().transform((value) => value ?? null),
  contract_id: optionalText(100),
}).refine((input) => input.channel !== "direct_linkage" || input.contract_id,
  "A direct-linkage transfer needs its registered contract_id.");

export const closeSchema = z.object({
  ...common,
  /** An export shipment batch; its buyer is used when buyer_id is not given. */
  batch_id: batchId,
  reason: choice(CLOSURE_REASONS, "reason"),
  buyer_id: z.string().trim().min(1).max(100).nullish().transform((value) => value ?? null),
  impurity_pct: percent("impurity_pct").nullish().transform((value) => value ?? null),
}).refine((input) => input.reason !== "domestic_disposition" || input.impurity_pct !== null,
  "A domestic disposition needs the measured impurity_pct.")
  .refine((input) => input.reason === "fob_export" || !input.buyer_id, "buyer_id is only for an FOB export.")
  .refine((input) => input.reason === "fob_export" || !input.batch_id, "Only an FOB export is recorded in a shipment batch.");

export const recallSchema = z.object({
  ...common,
  reason: z.string().trim().min(3, "Give a recall reason.").max(1000),
});

export const raiseIssueSchema = z.object({
  summary: z.string().trim().min(3, "Say what is wrong.").max(1000),
});

export const resolveIssueSchema = z.object({
  disposition: choice(DISPOSITIONS, "disposition"),
  note: optionalText(1000),
}).refine((input) => input.disposition !== "Explained" || input.note, "A note is required for Explained.");

// ── Batches ───────────────────────────────────────────────────────────

const parameters = z.record(
  z.string().trim().min(1).max(60).regex(/^[a-z][a-z0-9_]*$/, "Parameter names are lower_snake_case."),
  z.union([z.string().trim().max(200), z.number().finite(), z.boolean()]),
).refine((value) => Object.keys(value).length <= 30, "At most 30 parameters.");

const batchTime = (field: string) => z.string().datetime({ offset: true, message: `${field} must be an ISO 8601 date-time.` })
  .transform((value) => new Date(value))
  .refine((value) => value.getTime() <= Date.now() + 86_400_000, `${field} cannot be in the future.`)
  .optional();

export const createBatchSchema = z.object({
  kind: choice(BATCH_KINDS, "kind"),
  facility: optionalText(200),
  geohash,
  parameters: parameters.default({}),
  started_at: batchTime("started_at"),
  shipment: z.object({
    buyer_id: traderId("shipment.buyer_id"),
    container_no: optionalText(30),
    ico_mark: optionalText(30),
    destination: optionalText(120),
    vessel: optionalText(120),
  }).nullish().transform((value) => value ?? null),
}).refine((input) => (input.kind === "export_shipment") === (input.shipment !== null),
  "An export shipment needs its shipment details (buyer_id at least); other batches take none.");

export const updateBatchSchema = z.object({
  facility: optionalText(200).optional(),
  /** Merged into the batch's parameters; a null value removes one. */
  parameters: z.record(z.string(), z.union([z.string().trim().max(200), z.number().finite(), z.boolean(), z.null()])).optional(),
});

export const closeBatchSchema = z.object({
  ended_at: batchTime("ended_at"),
  quality: z.object({
    cup_score: z.coerce.number().min(0).max(100).nullish().transform((value) => value ?? null),
    defects_per_300g: z.coerce.number().int().min(0).max(10_000).nullish().transform((value) => value ?? null),
    screen_size: optionalText(20),
    moisture_pct: percent("moisture_pct").nullish().transform((value) => value ?? null),
    notes: optionalText(1000),
  }).nullish().transform((value) => value ?? null),
});

export type CommonInput = { occurred_at?: Date; location: string | null; geohash: string | null; client_event_id: string | null };
