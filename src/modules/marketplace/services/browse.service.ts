import { and, asc, count, desc, eq, gt, inArray, isNotNull, lte, ne, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { z } from "zod";
import type { Database } from "../../../infrastructure/database/db.js";
import { listings, traders } from "../../../infrastructure/database/schema.js";
import { ApiError } from "../../../shared/errors.js";
import { listingSelection, publicListing, searchCondition } from "./listings.service.js";

/**
 * The marketplace browse page, filtered, sorted and paged in the database, so
 * the page loads one screen of listings however large the market grows.
 */

export const BROWSE_MAX_PAGE_SIZE = 48;

const SORTS = ["newest", "oldest", "closing", "price-asc", "price-desc", "quantity", "featured"] as const;
const STATUSES = ["Active", "Closing Soon", "Expired", "Closed"] as const;

/** One value, or several spellings of it (`?region=a&region=b` or `?region=a,b`). */
const spellings = z
  .union([z.string(), z.array(z.string())])
  .transform((value) =>
    (Array.isArray(value) ? value : value.split(","))
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean)
      .slice(0, 8),
  )
  .refine((values) => values.every((item) => item.length <= 80))
  .optional();

/** Listing ids, as stored (not lower-cased): `?ids=a,b`. */
const idList = z
  .string()
  .transform((value) => value.split(",").map((item) => item.trim()).filter(Boolean))
  .refine((ids) => ids.length <= BROWSE_MAX_PAGE_SIZE && ids.every((id) => id.length <= 80), {
    message: `at most ${BROWSE_MAX_PAGE_SIZE} ids`,
  })
  .optional();

const bound = z
  .string()
  .trim()
  .regex(/^\d{1,12}(\.\d{1,4})?$/)
  .transform(Number)
  .optional();

const browseQuerySchema = z.object({
  intent: z.enum(["buy", "sell"]).optional(),
  /** Only these listings (a trader's saved ones). */
  ids: idList,
  /** Leave this listing out (the one being viewed, for "similar listings"). */
  exclude: z.string().trim().max(80).optional(),
  category: z.string().trim().max(60).optional(),
  /** The categories the marketplace can show; listings in any other are left out. */
  categories: spellings,
  product: spellings,
  region: spellings,
  grade: z.string().trim().max(10).optional(),
  process: spellings,
  transaction: spellings,
  status: z.enum(["all", "active-only", ...STATUSES]).default("active-only"),
  q: z.string().trim().max(100).optional(),
  quantity: z.string().trim().max(40).optional(),
  qty_min: bound,
  qty_max: bound,
  price_max: bound,
  verified: z.literal("yes").optional(),
  ready: z.literal("yes").optional(),
  created_after: z.string().datetime({ offset: true }).optional(),
  sort: z.enum(SORTS).default("newest"),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  page_size: z.coerce.number().int().min(1).max(BROWSE_MAX_PAGE_SIZE).default(12),
  /** "0" skips the counts, for a quick "how many new listings" check. */
  facets: z.enum(["0", "1"]).default("1"),
});

export type BrowseQuery = z.infer<typeof browseQuerySchema>;
type FilterKey = "intent" | "category" | "region";

export function parseBrowseQuery(query: Record<string, unknown>): BrowseQuery {
  const result = browseQuerySchema.safeParse(query);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new ApiError(400, "invalid_query", `${issue?.path.join(".") || "query"}: ${issue?.message ?? "invalid"}`);
  }
  return result.data;
}

/* A quantity is stored as text, e.g. "1,500 Quintal": read its number and unit. */
const QTY_NUMBER = "^\\s*([0-9][0-9,]*(?:\\.[0-9]+)?)\\s*[A-Za-z]";
const QTY_UNIT = "^\\s*[0-9][0-9,]*(?:\\.[0-9]+)?\\s*([A-Za-z]+)";
/** The quantity in kilograms (kg as is, quintals × 100, anything else as tonnes), or null. */
const quantityKg = sql<number | null>`(
  nullif(replace(substring(${listings.quantity} from ${QTY_NUMBER}), ',', ''), '')::numeric
  * case lower(substring(${listings.quantity} from ${QTY_UNIT}))
      when 'kg' then 1 when 'quintal' then 100 when 'qt' then 100 else 1000 end
)`;

const lowered = (column: SQL | AnyPgColumn) => sql`lower(trim(${column}))`;
/** Telegram imports write grades as "G1"; the web form writes "1". */
const normalizedGrade = sql`upper(regexp_replace(trim(${listings.grade}), '^G(RADE)?\\s*-?\\s*', '', 'i'))`;

/** The WHERE conditions for `query`, leaving out the filters in `omit` (for counts). */
function conditions(query: BrowseQuery, omit: ReadonlySet<FilterKey> = new Set()): SQL | undefined {
  const parts: (SQL | undefined)[] = [publicListing()];
  if (query.categories?.length) parts.push(inArray(listings.category, query.categories));
  if (query.ids) parts.push(query.ids.length ? inArray(listings.id, query.ids) : sql`false`);
  if (query.exclude) parts.push(ne(listings.id, query.exclude));
  if (query.intent && !omit.has("intent")) parts.push(eq(listings.intent, query.intent));
  if (query.category && query.category !== "all" && !omit.has("category")) {
    parts.push(eq(listings.category, query.category));
  }
  if (query.product?.length) parts.push(inArray(lowered(listings.product), query.product));
  if (query.region?.length && !omit.has("region")) {
    parts.push(inArray(lowered(listings.region), query.region));
  }
  if (query.grade) parts.push(sql`${normalizedGrade} = ${query.grade.toUpperCase()}`);
  if (query.process?.length) parts.push(inArray(lowered(listings.process), query.process));
  if (query.transaction?.length) {
    parts.push(inArray(lowered(listings.transactionType), query.transaction));
  }
  if (query.status === "active-only") {
    parts.push(inArray(listings.status, ["Active", "Closing Soon"]));
  } else if (query.status !== "all") {
    parts.push(eq(listings.status, query.status));
  }
  if (query.q) parts.push(searchCondition(query.q));
  if (query.quantity) {
    parts.push(sql`${listings.quantity} ilike ${`%${query.quantity.replace(/[\\%_]/g, "\\$&")}%`}`);
  }
  if (query.qty_min !== undefined) parts.push(sql`${quantityKg} >= ${query.qty_min}`);
  if (query.qty_max !== undefined) parts.push(sql`${quantityKg} <= ${query.qty_max}`);
  if (query.price_max !== undefined) {
    parts.push(isNotNull(listings.priceAmount), lte(listings.priceAmount, String(query.price_max)));
  }
  if (query.verified === "yes") parts.push(eq(traders.verified, true));
  if (query.ready === "yes") parts.push(sql`${listings.availableFrom} <= current_date`);
  if (query.created_after) parts.push(gt(listings.createdAt, new Date(query.created_after)));
  return and(...parts);
}

function ordering(sort: BrowseQuery["sort"]): SQL[] {
  const newest = [desc(listings.createdAt), desc(listings.id)];
  switch (sort) {
    case "oldest":
      return [asc(listings.createdAt), asc(listings.id)];
    case "closing":
      return [sql`(${listings.status} = 'Closing Soon') desc`, ...newest];
    case "price-asc":
      return [sql`${listings.priceAmount} asc nulls last`, ...newest];
    case "price-desc":
      return [sql`${listings.priceAmount} desc nulls last`, ...newest];
    case "quantity":
      return [sql`${quantityKg} desc nulls last`, ...newest];
    case "featured":
      // Listings with their own photo first, then verified traders, then the newest.
      return [
        sql`(${listings.imageUrl} is not null) desc`,
        sql`coalesce(${traders.verified}, false) desc`,
        ...newest,
      ];
    default:
      return newest;
  }
}

async function countWhere(database: Database, where: SQL | undefined) {
  const [row] = await database
    .select({ total: count() })
    .from(listings)
    .innerJoin(traders, eq(traders.id, listings.ownerId))
    .where(where);
  return row?.total ?? 0;
}

async function countBy(
  database: Database,
  column: SQL,
  where: SQL | undefined,
): Promise<Record<string, number>> {
  const rows = await database
    .select({ key: sql<string | null>`${column}`, total: count() })
    .from(listings)
    .innerJoin(traders, eq(traders.id, listings.ownerId))
    .where(where)
    .groupBy(column);
  return Object.fromEntries(
    rows.filter((row) => row.key !== null && row.key !== "").map((row) => [row.key, row.total]),
  );
}

export type BrowseResult = {
  items: Record<string, unknown>[];
  total: number;
  page: number;
  page_size: number;
  facets?: {
    /** Per side, with every other filter applied. */
    intent: { buy: number; sell: number };
    /** Per category on the chosen side, ignoring the other filters (the commodity pills). */
    category: Record<string, number>;
    /** Per region (lower-case, as stored), with every other filter applied. */
    region: Record<string, number>;
    /** Every public listing, to tell "no listings yet" from "nothing matches". */
    market_total: number;
  };
};

/**
 * The commodity pills and the market total ignore most filters, so many browse
 * requests share them: they are kept for a short while instead of recounted on
 * every filter change. A new listing shows in them within FACET_CACHE_MS.
 */
const FACET_CACHE_MS = 30_000;
const FACET_CACHE_MAX = 200;
const facetCache = new Map<string, { expires: number; value: Promise<unknown> }>();

function cachedFacet<T>(key: string, load: () => Promise<T>): Promise<T> {
  const now = Date.now();
  const hit = facetCache.get(key);
  if (hit && hit.expires > now) return hit.value as Promise<T>;
  if (facetCache.size >= FACET_CACHE_MAX) {
    for (const [cachedKey, entry] of facetCache) if (entry.expires <= now) facetCache.delete(cachedKey);
    if (facetCache.size >= FACET_CACHE_MAX) facetCache.clear();
  }
  // The promise is cached, so requests arriving together share one query.
  const value = load();
  facetCache.set(key, { expires: now + FACET_CACHE_MS, value });
  // A failed count is not kept.
  value.catch(() => facetCache.delete(key));
  return value;
}

export async function browseListings(database: Database, query: BrowseQuery): Promise<BrowseResult> {
  const where = conditions(query);
  const offset = (query.page - 1) * query.page_size;
  const items = database
    .select(listingSelection)
    .from(listings)
    .innerJoin(traders, eq(traders.id, listings.ownerId))
    .where(where)
    .orderBy(...ordering(query.sort))
    .limit(query.page_size)
    .offset(offset);

  if (query.facets === "0") {
    const [rows, total] = await Promise.all([items, countWhere(database, where)]);
    return { items: rows, total, page: query.page, page_size: query.page_size };
  }

  const sideOnly: BrowseQuery = {
    status: query.status,
    sort: query.sort,
    page: 1,
    page_size: query.page_size,
    facets: "0",
    ...(query.intent ? { intent: query.intent } : {}),
    ...(query.categories ? { categories: query.categories } : {}),
  };
  const categories = query.categories?.join(",") ?? "";
  const [rows, intent, category, region, marketTotal] = await Promise.all([
    items,
    countBy(database, sql`${listings.intent}`, conditions(query, new Set(["intent"]))),
    cachedFacet(`category|${query.status}|${query.intent ?? ""}|${categories}`, () =>
      countBy(database, sql`${listings.category}`, conditions(sideOnly)),
    ),
    countBy(database, lowered(listings.region), conditions(query, new Set(["region"]))),
    cachedFacet(`market|${categories}`, () =>
      countWhere(
        database,
        and(
          publicListing(),
          query.categories?.length ? inArray(listings.category, query.categories) : undefined,
        ),
      ),
    ),
  ]);
  const buy = intent.buy ?? 0;
  const sell = intent.sell ?? 0;
  return {
    items: rows,
    // The per-side counts already apply every other filter (a listing is a buy or a sell),
    // so the total needs no query of its own.
    total: query.intent === "buy" ? buy : query.intent === "sell" ? sell : buy + sell,
    page: query.page,
    page_size: query.page_size,
    facets: { intent: { buy, sell }, category, region, market_total: marketTotal },
  };
}
