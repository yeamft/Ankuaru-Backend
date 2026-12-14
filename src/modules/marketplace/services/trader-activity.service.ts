import { and, countDistinct, desc, eq, max, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Database } from "../../../infrastructure/database/db.js";
import { inquiries, inquiryEvents, listings, listingViews, notifications, traders } from "../../../infrastructure/database/schema.js";
import { listingSelection } from "./listings.service.js";

/**
 * What happened around a trader's own listings and conversations, for their
 * Activity page: inquiry status changes, other traders' alerts their listings
 * matched, and views of their listings. Each list is the newest few, never the whole history.
 */

const LIMIT = 100;

/** Status changes on inquiries the trader sent or received, newest first. */
async function inquiryUpdates(database: Database, accountId: string) {
  const counterpart = alias(traders, "counterpart");
  const counterpartId = sql<string>`case when ${inquiries.buyerId} = ${accountId} then ${inquiries.sellerId} else ${inquiries.buyerId} end`;
  return database
    .select({
      id: inquiryEvents.id,
      inquiry_id: inquiries.id,
      listing_id: inquiries.listingId,
      listing_reference: listings.reference,
      product: sql<string>`coalesce(${listingSelection.product_name}, ${listings.product})`,
      from_status: inquiryEvents.fromStatus,
      to_status: inquiryEvents.toStatus,
      /** Whether the trader made the change. */
      by_me: sql<boolean>`${inquiryEvents.actorId} = ${accountId}`,
      /** Whether the trader is the seller (received the inquiry). */
      incoming: sql<boolean>`${inquiries.sellerId} = ${accountId}`,
      counterpart_name: sql<string | null>`coalesce(${counterpart.businessName}, ${counterpart.displayName})`,
      created_at: inquiryEvents.createdAt,
    })
    .from(inquiryEvents)
    .innerJoin(inquiries, eq(inquiries.id, inquiryEvents.inquiryId))
    .innerJoin(listings, eq(listings.id, inquiries.listingId))
    .leftJoin(counterpart, eq(counterpart.id, counterpartId))
    .where(
      and(
        eq(inquiryEvents.kind, "status_changed"),
        or(eq(inquiries.buyerId, accountId), eq(inquiries.sellerId, accountId)),
      ),
    )
    .orderBy(desc(inquiryEvents.createdAt), desc(inquiryEvents.id))
    .limit(LIMIT);
}

/**
 * The trader's listings that matched other traders' alerts: per listing and the
 * status it entered, how many traders were alerted and when last.
 */
async function alertMatches(database: Database, accountId: string) {
  const at = max(notifications.createdAt);
  return database
    .select({
      listing_id: listings.id,
      listing_reference: listings.reference,
      product: sql<string>`coalesce(${listingSelection.product_name}, ${listings.product})`,
      listing_status: notifications.listingStatus,
      traders: countDistinct(notifications.accountId),
      last_at: at,
    })
    .from(notifications)
    .innerJoin(listings, eq(listings.id, notifications.listingId))
    .where(and(eq(notifications.kind, "listing_alert"), eq(listings.ownerId, accountId)))
    .groupBy(listings.id, listings.reference, listings.product, notifications.listingStatus)
    .orderBy(desc(at))
    .limit(LIMIT);
}

/**
 * Views of the trader's listings, one entry per listing and Addis Ababa day:
 * how many opens, how many of them by signed-in traders, and when last.
 */
async function listingViewLog(database: Database, accountId: string) {
  const day = sql<string>`((${listingViews.createdAt} at time zone 'Africa/Addis_Ababa')::date)::text`;
  const at = max(listingViews.createdAt);
  return database
    .select({
      listing_id: listings.id,
      listing_reference: listings.reference,
      product: sql<string>`coalesce(${listingSelection.product_name}, ${listings.product})`,
      intent: listings.intent,
      day,
      views: sql<number>`count(*)::int`,
      traders: countDistinct(listingViews.viewerId),
      last_at: at,
    })
    .from(listingViews)
    .innerJoin(listings, eq(listings.id, listingViews.listingId))
    .where(eq(listings.ownerId, accountId))
    .groupBy(listings.id, listings.reference, listings.product, listings.intent, day)
    .orderBy(desc(at))
    .limit(LIMIT);
}

export async function traderActivity(database: Database, accountId: string) {
  const [inquiry_updates, alert_matches, listing_views] = await Promise.all([
    inquiryUpdates(database, accountId),
    alertMatches(database, accountId),
    listingViewLog(database, accountId),
  ]);
  return { inquiry_updates, alert_matches, listing_views };
}
