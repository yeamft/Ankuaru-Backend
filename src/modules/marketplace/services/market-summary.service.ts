import { and, eq, lte, sql } from "drizzle-orm";
import type { Database } from "../../../infrastructure/database/db.js";
import { listings, traders } from "../../../infrastructure/database/schema.js";
import { listingSelection, publicListing } from "./listings.service.js";

/**
 * Small summaries of the public market, so pages that need one fact about all
 * listings (which are new, which products are listed) do not download them all.
 */

/** How many of each category's newest listings, per side, carry the "New" ribbon. */
export const NEW_PER_CATEGORY = 4;

/** The ids of the listings that carry the "New" ribbon. */
export async function newListingIds(database: Database): Promise<string[]> {
  const ranked = database
    .select({
      id: listings.id,
      rank: sql<number>`row_number() over (
        partition by ${listings.intent}, ${listings.category}
        order by ${listings.createdAt} desc, ${listings.id} desc
      )`.as("rank"),
    })
    .from(listings)
    .innerJoin(traders, eq(traders.id, listings.ownerId))
    .where(publicListing())
    .as("ranked");
  const rows = await database
    .select({ id: ranked.id })
    .from(ranked)
    .where(lte(ranked.rank, NEW_PER_CATEGORY));
  return rows.map((row) => row.id);
}

/** The catalog's name for a listing's product, else the stored value. */
const productName = sql<string>`coalesce(${listingSelection.product_name}, ${listings.product})`;

type Tally = { category: string; name: string; count: number };

async function tally(database: Database, value: typeof productName): Promise<Tally[]> {
  return database
    .select({ category: listings.category, name: value, count: sql<number>`count(*)::int` })
    .from(listings)
    .innerJoin(traders, eq(traders.id, listings.ownerId))
    .where(and(publicListing(), sql`nullif(trim(${value}), '') is not null`))
    .groupBy(listings.category, value);
}

/**
 * What is listed now, per category: listings, products and locations with their
 * counts. Feeds the listing-alert form's suggestions.
 */
export async function listingOptions(database: Database) {
  const [products, regions] = await Promise.all([
    tally(database, productName),
    tally(database, sql<string>`${listings.region}`),
  ]);
  const categories: Record<string, number> = {};
  for (const row of products) categories[row.category] = (categories[row.category] ?? 0) + row.count;
  return { categories, products, regions };
}
