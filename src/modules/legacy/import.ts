import { createHash } from "node:crypto";
import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import type { Database } from "../../infrastructure/database/db.js";
import { legacyListingImports, legacyNewsImports, legacyUsers, listings, newsPosts, traders } from "../../infrastructure/database/schema.js";
import { transaction, type DatabaseTransaction } from "../../infrastructure/database/transaction.js";
import type { LegacyData, LegacyNewsData, LegacyNewsItem, LegacyOffer, LegacyUser } from "./source.js";

export const NEWS_IMPORTER_ID = "legacy-news";

type OwnerMap = Map<string, LegacyUser | null>;
const INSERT_BATCH_SIZE = 250;

function batches<T>(items: T[], size = INSERT_BATCH_SIZE) {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    result.push(items.slice(index, index + size));
  }
  return result;
}

function sourceKey(offer: LegacyOffer) {
  return `${offer.route}:${offer.id}`;
}

function localListingId(key: string) {
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 32);
  return `legacy_${hash}`;
}

function ownerMap(users: LegacyUser[]): OwnerMap {
  const owners = new Map<string, LegacyUser>();
  const ambiguous = new Set<string>();
  const duplicateChats = new Set<string>();
  for (const user of users) {
    if (!user.chat_id) continue;
    if (owners.has(user.chat_id)) duplicateChats.add(user.chat_id);
    else owners.set(user.chat_id, user);
  }
  for (const chatId of duplicateChats) ambiguous.add(chatId);
  const result: OwnerMap = new Map(owners);
  for (const chatId of ambiguous) result.set(chatId, null);
  return result;
}

function resolveOwner(offer: LegacyOffer, users: LegacyUser[], byChat: OwnerMap) {
  if (!offer.chat_id) throw new Error(`${offer.route}/${offer.id}: offer has no owner reference`);
  const owner = byChat.has(offer.chat_id)
    ? byChat.get(offer.chat_id)
    : users.find((user) => user.id === offer.chat_id);
  if (!owner) {
    throw new Error(`${offer.route}/${offer.id}: owner reference is missing or ambiguous`);
  }
  return owner;
}

function numericValue(value: number | string | null | undefined, field: string, key: string) {
  if (value == null || (typeof value === "string" && value.trim() === "")) return null;
  const parsed = typeof value === "number" ? value : Number(value.trim());
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`${key}: ${field} is not a non-negative number`);
  }
  return String(parsed);
}

function listingValues(offer: LegacyOffer, owner: LegacyUser) {
  const key = sourceKey(offer);
  const id = localListingId(key);
  const quantity = offer.quantity == null || String(offer.quantity).trim() === ""
    ? null
    : `${String(offer.quantity).trim()}${offer.measurement ? ` ${offer.measurement}` : ""}`;
  const price = numericValue(offer.price, "price", key);
  const isLiveAtSource = offer.status && !offer.hidden_by_admin;
  return {
    id,
    ownerId: owner.id,
    reference: `LEG-${id.slice(-12).toUpperCase()}`,
    intent: offer.offer_type,
    category: offer.categoryId,
    // The old site names products "Export Coffee / ኤክስፖርት ቡና"; keep the English
    // name, which the catalog (and so each reader's language) matches.
    product: offer.product_name.split(" / ")[0]!.trim() || offer.product_name,
    status: isLiveAtSource ? "Active" : "Closed",
    createdAt: new Date(offer.createdAt),
    quantity,
    priceAmount: price,
    priceCurrency: offer.price_currency ?? "USD",
    description: offer.description,
    imageUrl: offer.image_filelink,
    region: offer.region,
    grade: offer.grade,
    process: offer.process,
    transactionType: offer.transaction,
    source: "legacy-ankuaru",
    sourceReference: key,
  };
}

/**
 * Imports source records once. Reruns only add previously unseen users and offers.
 * An offer that cannot be attributed or read (say, two legacy users share its
 * Telegram chat) is skipped and reported instead of blocking every other offer;
 * it is retried on each run until the source is fixed.
 */
export async function importLegacyData(database: Database, data: LegacyData) {
  if (!Number.isFinite(Date.parse(data.since))) throw new Error("Invalid migration cutoff");
  const byChat = ownerMap(data.users);
  const skipped: string[] = [];
  const resolvedOffers = data.offers.flatMap((offer) => {
    try {
      const owner = resolveOwner(offer, data.users, byChat);
      return [{ offer, owner, values: listingValues(offer, owner) }];
    } catch (error) {
      skipped.push(error instanceof Error ? error.message : String(error));
      return [];
    }
  });
  const phoneCounts = new Map<string, number>();
  for (const user of data.users) {
    if (user.phone) phoneCounts.set(user.phone, (phoneCounts.get(user.phone) ?? 0) + 1);
  }
  const candidatePhones = [...phoneCounts.keys()];

  return transaction(database, async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('legacy-ankuaru-import'))`);
    const alreadyUsedPhones = candidatePhones.length
      ? new Set((await tx.select({ phone: traders.phone }).from(traders)
        .where(inArray(traders.phone, candidatePhones))).map(({ phone }) => phone))
      : new Set<string | null>();
    const existingUsers = await tx.select({
      sourceId: legacyUsers.sourceId,
      traderId: legacyUsers.traderId,
    }).from(legacyUsers);
    const legacyUserIds = new Map(existingUsers.map(({ sourceId, traderId }) => [sourceId, traderId]));

    const newUsers: LegacyUser[] = [];
    for (const user of data.users) {
      const currentTraderId = legacyUserIds.get(user.id);
      // An admin may have linked the profile to an existing account (trader ID differs).
      if (!currentTraderId) newUsers.push(user);
    }

    const traderRows = newUsers.map((user) => ({
      id: user.id,
      displayName: user.name ?? user.business_name ?? `Legacy trader ${user.id}`,
      businessName: user.business_name,
      city: user.city,
      createdAt: new Date(user.createdAt),
      phoneVerified: false,
      verificationTier: "registered" as const,
      verified: false,
      status: user.is_active ? "Active" as const : "Suspended" as const,
    }));
    const legacyUserRows = newUsers.map((user) => {
      const phoneIsUnique = user.phone !== null && phoneCounts.get(user.phone) === 1;
      const claimPhone = user.is_active && phoneIsUnique && !alreadyUsedPhones.has(user.phone)
        ? user.phone
        : null;
      return {
        sourceId: user.id,
        traderId: user.id,
        chatId: user.chat_id,
        claimPhone,
        claimBlocked: claimPhone === null,
        cutoverAt: new Date(data.since),
      };
    });
    for (const rows of batches(traderRows)) {
      await tx.insert(traders).values(rows);
    }
    for (const rows of batches(legacyUserRows)) {
      await tx.insert(legacyUsers).values(rows);
    }

    const offerKeys = resolvedOffers.map(({ offer }) => sourceKey(offer));
    const importedRows = offerKeys.length
      ? await tx.select({
          sourceKey: legacyListingImports.sourceKey,
          listingId: legacyListingImports.listingId,
          sourceUserId: legacyListingImports.sourceUserId,
          snapshot: legacyListingImports.snapshot,
        }).from(legacyListingImports).where(inArray(legacyListingImports.sourceKey, offerKeys))
      : [];
    const importedByKey = new Map(importedRows.map((row) => [row.sourceKey, row]));
    const importedKeys = new Set(importedByKey.keys());
    const listingsUpdated = await syncImportedListingStatus(tx, resolvedOffers, importedByKey);
    const newOffers = resolvedOffers.filter(({ offer }) => !importedKeys.has(sourceKey(offer)));
    // New offers from a profile linked to an existing account belong to that account.
    for (const { owner, values } of newOffers) values.ownerId = legacyUserIds.get(owner.id) ?? owner.id;
    const listingsInserted = newOffers.length;

    for (const rows of batches(newOffers.map(({ values }) => values))) {
      await tx.insert(listings).values(rows).onConflictDoNothing();
    }

    const newOfferKeys = newOffers.map(({ offer }) => sourceKey(offer));
    const listingRows = newOfferKeys.length
      ? await tx.select({
          id: listings.id,
          sourceReference: listings.sourceReference,
        }).from(listings)
          .where(and(
            eq(listings.source, "legacy-ankuaru"),
            inArray(listings.sourceReference, newOfferKeys),
          ))
      : [];
    const listingsByKey = new Map(
      listingRows.map(({ id, sourceReference }) => [sourceReference!, id]),
    );
    const importRows = newOffers.map(({ offer, owner, values }) => {
      const key = sourceKey(offer);
      const listingId = listingsByKey.get(key);
      if (!listingId || listingId !== values.id) {
        throw new Error(`${key}: could not establish the imported listing record`);
      }
      return {
        sourceKey: key,
        listingId,
        sourceUserId: owner.id,
        snapshot: offer,
      };
    });
    for (const rows of batches(importRows)) {
      await tx.insert(legacyListingImports).values(rows);
    }
    const repostsClosed = await closeReposts(tx, newOffers.map(({ values }) => values.id));

    return {
      usersInserted: newUsers.length,
      listingsInserted,
      listingsUpdated,
      repostsClosed,
      usersSeen: data.users.length,
      offersSeen: data.offers.length,
      skipped,
    };
  });
}

/** How far back a newer post from the same seller replaces an older one. */
const REPOST_WINDOW = "30 days";
const REPOST_NOTE = "Replaced by a newer post of the same lot from this seller.";

/**
 * Sellers often repost the same lot in the Telegram channels. When a new import
 * repeats an older active listing from the same seller (same side, product,
 * quantity and grade, and the same region when both name one) posted within
 * REPOST_WINDOW, the older one is closed so the marketplace shows the lot once.
 * Migration 039 applied the same rule to listings imported before this existed.
 */
async function closeReposts(tx: DatabaseTransaction, newIds: string[]) {
  if (!newIds.length) return 0;
  const result = await tx.execute(sql`
    update listings as old
    set status = 'Closed', review_note = ${REPOST_NOTE}
    from listings as new
    where new.id in (${sql.join(newIds.map((id) => sql`${id}`), sql`, `)})
      and new.status = 'Active'
      and old.id <> new.id
      and old.source = 'legacy-ankuaru'
      and old.status = 'Active'
      and old.owner_id = new.owner_id
      and old.intent = new.intent
      and lower(trim(old.product)) = lower(trim(new.product))
      and lower(trim(coalesce(old.quantity, ''))) = lower(trim(coalesce(new.quantity, '')))
      and lower(trim(coalesce(old.grade, ''))) = lower(trim(coalesce(new.grade, '')))
      and (old.region is null or new.region is null
        or lower(trim(old.region)) = lower(trim(new.region)))
      and old.created_at < new.created_at
      and old.created_at >= new.created_at - ${REPOST_WINDOW}::interval
    returning old.id
  `);
  return result.rowCount ?? 0;
}

const liveAtSource = (offer: Pick<LegacyOffer, "status" | "hidden_by_admin">) =>
  Boolean(offer.status) && !offer.hidden_by_admin;

/**
 * Carries source open/closed changes over to already-imported listings. A listing
 * changes only while its owner has not claimed the profile and its status here
 * still matches what the source said last time, so local edits are never overridden.
 */
async function syncImportedListingStatus(
  tx: DatabaseTransaction,
  offers: { offer: LegacyOffer }[],
  imported: Map<string, {
    sourceKey: string;
    listingId: string | null;
    sourceUserId: string;
    snapshot: unknown;
  }>,
) {
  const changed = offers.flatMap(({ offer }) => {
    const row = imported.get(sourceKey(offer));
    if (!row) return [];
    const previous = row.snapshot as Partial<LegacyOffer> | null;
    if (!previous || typeof previous.status !== "boolean") return [];
    const wasLive = liveAtSource({ status: previous.status, hidden_by_admin: previous.hidden_by_admin ?? false });
    const isLive = liveAtSource(offer);
    return wasLive === isLive ? [] : [{ offer, row, wasLive, isLive }];
  });
  if (!changed.length) return 0;

  const unclaimed = new Set((await tx.select({ sourceId: legacyUsers.sourceId }).from(legacyUsers)
    .where(and(
      inArray(legacyUsers.sourceId, [...new Set(changed.map(({ row }) => row.sourceUserId))]),
      isNull(legacyUsers.claimedAt),
    ))).map(({ sourceId }) => sourceId));

  let updated = 0;
  for (const { offer, row, wasLive, isLive } of changed) {
    // Record the new source state either way so the change is applied at most once.
    await tx.update(legacyListingImports).set({ snapshot: offer })
      .where(eq(legacyListingImports.sourceKey, row.sourceKey));
    if (!row.listingId || !unclaimed.has(row.sourceUserId)) continue;
    const [listing] = await tx.update(listings)
      .set({ status: isLive ? "Active" : "Closed" })
      .where(and(eq(listings.id, row.listingId), eq(listings.status, wasLive ? "Active" : "Closed")))
      .returning({ id: listings.id });
    if (listing) updated++;
  }
  return updated;
}

function newsValues(item: LegacyNewsItem) {
  const publishedAt = new Date(item.createdAt);
  return {
    title: item.title,
    titleAm: item.titleAm,
    summary: item.summary,
    body: item.body,
    category: item.category,
    kind: item.kind,
    source: item.source ?? "ANKUARU",
    linkUrl: item.linkUrl ?? null,
    imageUrl: item.imageUrl,
    featured: false,
    status: "Published" as const,
    createdBy: NEWS_IMPORTER_ID,
    publishedAt,
    createdAt: publishedAt,
    updatedAt: item.updatedAt ? new Date(item.updatedAt) : publishedAt,
  };
}

/** Adds unseen posts and refreshes source images without replacing local edits. */
export async function importLegacyNews(database: Database, data: LegacyNewsData) {
  if (!Number.isFinite(Date.parse(data.since))) throw new Error("Invalid migration cutoff");
  return transaction(database, async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('legacy-ankuaru-news-import'))`);
    await tx.insert(traders).values({
      id: NEWS_IMPORTER_ID,
      displayName: "Ankuaru News",
      status: "Active",
      verificationTier: "registered",
      verified: false,
      phoneVerified: false,
      role: "both",
    }).onConflictDoNothing();

    const sourceIds = data.news.map((item) => item.id);
    const imported = sourceIds.length
      ? await tx.select({
          sourceId: legacyNewsImports.sourceId,
          newsPostId: legacyNewsImports.newsPostId,
          snapshot: legacyNewsImports.snapshot,
        }).from(legacyNewsImports).where(inArray(legacyNewsImports.sourceId, sourceIds))
      : [];
    const importedIds = new Map(imported.map((row) => [row.sourceId, row.newsPostId]));
    const newItems = data.news.filter((item) => !importedIds.has(item.id));
    // The same story can arrive from both legacy feeds (they overlap in May 2025).
    // A story already on the site is recorded without a post, so it is not added twice.
    const titleKey = (item: { kind: string; title: string }) => `${item.kind}\n${item.title.trim()}`;
    const existingTitles = newItems.length
      ? new Set((await tx.select({ kind: newsPosts.kind, title: newsPosts.title }).from(newsPosts)
        .where(inArray(newsPosts.title, [...new Set(newItems.map((item) => item.title))])))
        .map(titleKey))
      : new Set<string>();
    const inserted: { item: LegacyNewsItem; id: string | null }[] = [];
    let duplicates = 0;
    for (const item of newItems) {
      if (existingTitles.has(titleKey(item))) {
        inserted.push({ item, id: null });
        duplicates++;
        continue;
      }
      existingTitles.add(titleKey(item));
      const [row] = await tx.insert(newsPosts).values(newsValues(item)).returning({ id: newsPosts.id });
      inserted.push({ item, id: row.id });
    }
    if (inserted.length) {
      await tx.insert(legacyNewsImports).values(inserted.map(({ item, id }) => ({
        sourceId: item.id,
        newsPostId: id,
        snapshot: item,
      })));
    }

    let newsUpdated = 0;
    const bySource = new Map(data.news.map((item) => [item.id, item]));
    for (const row of imported) {
      if (!row.newsPostId) continue;
      const item = bySource.get(row.sourceId);
      if (!item) continue;
      const [updated] = await tx.update(newsPosts).set({ kind: item.kind, updatedAt: new Date() })
        .where(and(eq(newsPosts.id, row.newsPostId), ne(newsPosts.kind, item.kind)))
        .returning({ id: newsPosts.id });
      const previous = row.snapshot as LegacyNewsItem;
      let imageUpdated = false;
      if (item.imageUrl !== previous.imageUrl) {
        // Only replace the image if it still matches the last imported value.
        // This also preserves deliberate local removals and leaves other content alone.
        const [image] = await tx.update(newsPosts)
          .set({ imageUrl: item.imageUrl, updatedAt: new Date() })
          .where(and(
            eq(newsPosts.id, row.newsPostId),
            sql`${newsPosts.imageUrl} is not distinct from ${previous.imageUrl ?? null}`,
          ))
          .returning({ id: newsPosts.id });
        imageUpdated = Boolean(image);
        await tx.update(legacyNewsImports)
          .set({ snapshot: { ...previous, imageUrl: item.imageUrl } })
          .where(eq(legacyNewsImports.sourceId, row.sourceId));
      }
      if (updated || imageUpdated) newsUpdated++;
    }
    return {
      newsInserted: inserted.length - duplicates,
      newsDuplicates: duplicates,
      newsUpdated,
      newsSeen: data.news.length,
    };
  });
}
