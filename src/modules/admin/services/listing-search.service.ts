import { and, asc, count, desc, eq, ilike, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "../../../infrastructure/database/db.js";
import { listings, traders } from "../../../infrastructure/database/schema.js";
import { parse } from "../../../shared/validation.js";
import { LISTING_STATUSES } from "../../marketplace/index.js";
import { listingProjection } from "./admin.service.js";

/**
 * Staff listing tables, searched, filtered, sorted and paged in the database, so a
 * table loads one page however many listings there are.
 */

export const ADMIN_TABLE_MAX_PAGE_SIZE = 100;

const ownerName = sql<string | null>`coalesce(${traders.businessName}, ${traders.displayName})`;
const productName = sql<string>`coalesce(${listingProjection.product_name}, ${listings.product})`;

/** The columns a table may sort by, by the id the tables give them. */
const SORT_COLUMNS = {
  created: listings.createdAt,
  product: productName,
  commodity: listings.category,
  intent: listings.intent,
  trader: ownerName,
  price: listings.priceAmount,
  status: listings.status,
  views: listings.views,
} as const;

const searchSchema = z.object({
  intent: z.enum(["buy", "sell"]).optional(),
  status: z.enum(LISTING_STATUSES).optional(),
  category: z.string().trim().min(1).max(60).optional(),
  q: z.string().trim().max(100).optional(),
  sort: z.enum(Object.keys(SORT_COLUMNS) as [keyof typeof SORT_COLUMNS]).default("created"),
  dir: z.enum(["asc", "desc"]).default("desc"),
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  page_size: z.coerce.number().int().min(1).max(ADMIN_TABLE_MAX_PAGE_SIZE).default(20),
});

export type ListingSearch = z.infer<typeof searchSchema>;

export function parseListingSearch(query: Record<string, unknown>): ListingSearch {
  return parse(searchSchema, query, "invalid_query");
}

/** Every word must appear in the reference, product, trader or region. */
function searchCondition(q: string): SQL | undefined {
  const words = q.split(/\s+/).filter(Boolean).slice(0, 6);
  return and(
    ...words.map((word) => {
      const pattern = `%${word.replace(/[\\%_]/g, (match) => `\\${match}`)}%`;
      return or(
        ilike(listings.reference, pattern),
        ilike(listings.product, pattern),
        ilike(listings.region, pattern),
        sql`${productName} ilike ${pattern}`,
        sql`${ownerName} ilike ${pattern}`,
      );
    }),
  );
}

export async function searchListings(database: Database, search: ListingSearch) {
  const where = and(
    search.intent ? eq(listings.intent, search.intent) : undefined,
    search.status ? eq(listings.status, search.status) : undefined,
    search.category ? eq(listings.category, search.category) : undefined,
    search.q ? searchCondition(search.q) : undefined,
  );
  const direction = search.dir === "asc" ? asc : desc;
  const sortColumn = SORT_COLUMNS[search.sort];
  const [items, [totals]] = await Promise.all([
    database
      .select({
        ...listingProjection,
        owner_name: ownerName,
        owner_verified: sql<boolean>`coalesce(${traders.verified} and ${traders.phoneVerified}, false)`,
        owner_status: traders.status,
      })
      .from(listings)
      .leftJoin(traders, eq(traders.id, listings.ownerId))
      .where(where)
      // Unpriced listings go last either way; ties keep the newest first, then by id.
      .orderBy(
        search.sort === "price" ? sql`${sortColumn} ${sql.raw(search.dir)} nulls last` : direction(sortColumn),
        desc(listings.createdAt),
        desc(listings.id),
      )
      .limit(search.page_size)
      .offset((search.page - 1) * search.page_size),
    database
      .select({ total: count() })
      .from(listings)
      .leftJoin(traders, eq(traders.id, listings.ownerId))
      .where(where),
  ]);
  return { items, total: totals?.total ?? 0, page: search.page, page_size: search.page_size };
}
