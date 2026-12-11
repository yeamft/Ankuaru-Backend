import type { Request, Response } from "express";
import type { Database } from "../../../infrastructure/database/db.js";
import { ApiError } from "../../../shared/errors.js";
import { pageRequest, sendPage } from "../../../shared/pagination.js";
import type { Guards } from "../../auth/index.js";
import {
  createListing,
  findLiveListing,
  importTelegramListing,
  listLiveListings,
  listOwnerListings,
  publishOwnerListing,
  recordListingView,
  type ListingFilters,
  closeOwnerListing,
  deleteOwnerListing,
  updateOwnerListing,
} from "../services/listings.service.js";
import { listingFiltersSchema } from "../schemas.js";
import { traderDashboard } from "../services/dashboard.service.js";
import { browseListings, parseBrowseQuery } from "../services/browse.service.js";
import { listingOptions, newListingIds } from "../services/market-summary.service.js";
import { traderActivity } from "../services/trader-activity.service.js";

function listingFilters(request: Request): ListingFilters {
  for (const key of ["intent", "category", "search"] as const) {
    const value = request.query[key];
    if (value !== undefined && typeof value !== "string") {
      throw new ApiError(400, "invalid_query", `${key} must be a single value.`);
    }
  }
  const result = listingFiltersSchema.safeParse({
    intent: request.query.intent ?? null,
    category: request.query.category ?? null,
    search: request.query.search ?? null,
  });
  if (!result.success && request.query.intent !== undefined) {
    throw new ApiError(400, "invalid_intent", "Choose buy or sell.");
  }
  if (!result.success) throw new ApiError(400, "invalid_query", "category and search must be single values; search is at most 100 characters.");
  return result.data;
}

/** Prices are for signed-in traders: visitors get each listing without one. */
function withoutPrice<T extends Record<string, unknown>>(listing: T): T {
  return { ...listing, price_amount: null, price_currency: null, price_hidden: true };
}

export function createListingsController(database: Database, guards: Guards) {
  /**
   * Whether the request comes from a signed-in trader (who may see prices). The
   * answer differs per viewer, so shared caches keep visitors' and traders' copies apart.
   */
  async function seesPrices(
    request: Request,
    response: Response,
    maxAge: string,
    session?: Awaited<ReturnType<typeof guards.getSession>>,
  ) {
    const signedIn = Boolean(session === undefined ? await guards.getSession(request) : session);
    response.vary("Authorization");
    response.set("Cache-Control", `${signedIn ? "private" : "public"}, ${maxAge}`);
    return signedIn;
  }

  return {
    async list(request: Request, response: Response) {
      const filters = listingFilters(request);
      const page = pageRequest(request, 2);
      const prices = await seesPrices(request, response, "max-age=0");
      const rows = await listLiveListings(database, filters, page);
      sendPage(response, prices ? rows : rows.map(withoutPrice), page);
    },

    /** The browse page: filtered, sorted and paged in the database, with counts. */
    async browse(request: Request, response: Response) {
      const query = parseBrowseQuery(request.query as Record<string, unknown>);
      const prices = await seesPrices(request, response, "max-age=15, stale-while-revalidate=60");
      if (!prices) {
        // Filtering or sorting by price would reveal prices to visitors.
        delete query.price_max;
        if (query.sort === "price-asc" || query.sort === "price-desc") query.sort = "newest";
      }
      const result = await browseListings(database, query);
      response.json(prices ? result : { ...result, items: result.items.map(withoutPrice) });
    },

    /** Which listings carry the "New" ribbon. */
    async newIds(_request: Request, response: Response) {
      response.set("Cache-Control", "public, max-age=30, stale-while-revalidate=120");
      response.json({ ids: await newListingIds(database) });
    },

    /** Listing, product and location counts per category, for the alert form. */
    async options(_request: Request, response: Response) {
      response.set("Cache-Control", "public, max-age=60, stale-while-revalidate=300");
      response.json(await listingOptions(database));
    },

    async detail(request: Request<{ listingId: string }>, response: Response) {
      const listing = await findLiveListing(database, request.params.listingId);
      const session = await guards.getSession(request);
      const prices = await seesPrices(request, response, "max-age=0", session);
      // Count the view and tell the owner; a failure must not hide the listing.
      if (listing) {
        await recordListingView(database, listing, session?.userId ?? null).catch(() => undefined);
      }
      response.json(prices || !listing ? listing : withoutPrice(listing));
    },

    async create(request: Request, response: Response) {
      const { userId } = await guards.requireSession(request, response);
      response.status(201).json(await createListing(database, userId, request.body ?? {}));
    },

    async mine(request: Request, response: Response) {
      const { userId } = await guards.requireSession(request, response);
      const page = pageRequest(request, 2);
      sendPage(response, await listOwnerListings(database, userId, page), page);
    },

    /** Interactions around the trader's own listings and conversations. */
    async activity(request: Request, response: Response) {
      const { userId } = await guards.requireSession(request, response);
      response.json(await traderActivity(database, userId));
    },

    async dashboard(request: Request, response: Response) {
      const { userId } = await guards.requireSession(request, response);
      response.json(await traderDashboard(database, userId, request.query.days));
    },

    async publishMine(request: Request<{ listingId: string }>, response: Response) {
      const { userId } = await guards.requireSession(request, response);
      response.json(await publishOwnerListing(database, userId, request.params.listingId));
    },

    async updateMine(request: Request<{ listingId: string }>, response: Response) {
      const { userId } = await guards.requireSession(request, response);
      response.json(
        await updateOwnerListing(database, userId, request.params.listingId, request.body ?? {}),
      );
    },

    async closeMine(request: Request<{ listingId: string }>, response: Response) {
      const { userId } = await guards.requireSession(request, response);
      response.json(await closeOwnerListing(database, userId, request.params.listingId));
    },

    async deleteMine(request: Request<{ listingId: string }>, response: Response) {
      const { userId } = await guards.requireSession(request, response);
      response.json(await deleteOwnerListing(database, userId, request.params.listingId));
    },

    async importTelegram(request: Request, response: Response) {
      const { userId } = await guards.requireSession(request, response);
      const result = await importTelegramListing(database, userId, request.body ?? {});
      response.status(result.duplicate ? 200 : 201).json(result);
    },
  };
}
