import type { Request, Response } from "express";
import type { Database } from "../../../infrastructure/database/db.js";
import { ApiError } from "../../../shared/errors.js";
import { pageRequest, sendPage } from "../../../shared/pagination.js";
import type { Guards } from "../../auth/index.js";
import * as content from "../services/content.service.js";
import type { PostKind } from "../schemas.js";
import * as insights from "../services/insights.service.js";
import * as access from "../services/resource-access.service.js";
import * as comments from "../services/comments.service.js";

type IdParam = Request<{ id: string }>;

export function createContentController(database: Database, guards: Guards) {
  /**
   * A full story, tender or event. News stories are open to everyone; full
   * tenders and events are for signed-in accounts only (their lists stay public).
   */
  const publicPost = (kind: PostKind) => async (request: IdParam, response: Response) => {
    if (kind === "News") {
      response.set("Cache-Control", "public, max-age=60, stale-while-revalidate=300");
    } else {
      // Sets Cache-Control: no-store, so shared caches never hand it to signed-out visitors.
      await guards.requireSession(request, response);
    }
    const item = await content.findPublishedPost(database, kind, request.params.id);
    if (!item) throw new ApiError(404, "content_not_found", "The requested content was not found.");
    response.json(item);
  };

  return {
    async mySubmissions(request: Request, response: Response) {
      const { userId } = await guards.requireSession(request, response);
      response.json(await content.listMySubmissions(database, userId));
    },

    async submitContent(request: Request, response: Response) {
      const { userId } = await guards.requireSession(request, response);
      response.status(201).json(await content.submitContent(database, userId, request.body ?? {}));
    },

    async publicNews(request: Request, response: Response) {
      response.set("Cache-Control", "public, max-age=60, stale-while-revalidate=300");
      const page = pageRequest(request, 3);
      sendPage(response, await content.listPublishedNews(database, "News", page), page);
    },

    async publicTenders(request: Request, response: Response) {
      response.set("Cache-Control", "public, max-age=60, stale-while-revalidate=300");
      const page = pageRequest(request, 3);
      sendPage(response, await content.listPublishedNews(database, "Tender", page), page);
    },

    async publicEvents(request: Request, response: Response) {
      response.set("Cache-Control", "public, max-age=60, stale-while-revalidate=300");
      const page = pageRequest(request, 3);
      sendPage(response, await content.listPublishedNews(database, "Event", page), page);
    },

    publicNewsItem: publicPost("News"),
    publicTenderItem: publicPost("Tender"),
    publicEventItem: publicPost("Event"),

    async posts(request: Request, response: Response) {
      await guards.requirePermission(request, response, "content.manage");
      response.json(await content.listPosts(database, request.query.kind));
    },

    async createPost(request: Request, response: Response) {
      const { adminId } = await guards.requirePermission(request, response, "content.manage");
      response.status(201).json(await content.createPost(database, adminId, request.body ?? {}));
    },

    async updatePost(request: Request<{ id: string }>, response: Response) {
      const { adminId } = await guards.requirePermission(request, response, "content.manage");
      response.json(await content.updatePost(database, adminId, request.params.id, request.body ?? {}));
    },

    async updatePostStatus(request: Request<{ id: string }>, response: Response) {
      const { adminId } = await guards.requirePermission(request, response, "content.manage");
      response.json(
        await content.updatePostStatus(database, adminId, request.params.id, request.body ?? {}),
      );
    },

    async deletePost(request: Request<{ id: string }>, response: Response) {
      const { adminId } = await guards.requirePermission(request, response, "content.manage");
      response.json(await content.deletePost(database, adminId, request.params.id));
    },

    async exchangeRates(request: Request, response: Response) {
      await guards.requirePermission(request, response, "content.manage");
      response.json(await content.listExchangeRates(database));
    },

    async createExchangeRate(request: Request, response: Response) {
      const { adminId } = await guards.requirePermission(request, response, "content.manage");
      response.status(201).json(
        await content.createExchangeRate(database, adminId, request.body ?? {}),
      );
    },

    async newsEvent(request: Request<{ id: string }>, response: Response) {
      response.status(202).json(await insights.recordNewsEvent(database, request.params.id, request.body ?? {}));
    },

    async newsComments(request: Request<{ id: string }>, response: Response) {
      // Each reader sees which comments are theirs, so the list is never shared-cached.
      response.set("Cache-Control", "no-store");
      const session = await guards.getSession(request);
      response.json(await comments.listComments(database, request.params.id, session?.userId ?? null));
    },

    async createNewsComment(request: Request<{ id: string }>, response: Response) {
      const { userId } = await guards.requireSession(request, response);
      response.status(201).json(await comments.createComment(database, request.params.id, userId, request.body ?? {}));
    },

    /** Authors remove their own comments; staff with content.manage remove any. */
    async deleteNewsComment(request: Request<{ id: string }>, response: Response) {
      const { userId } = await guards.requireSession(request, response);
      const author = await comments.commentAuthor(database, request.params.id);
      if (author === null) throw new ApiError(404, "comment_not_found", "The comment was not found.");
      if (author === userId) {
        response.json(await comments.deleteComment(database, request.params.id));
        return;
      }
      const { adminId } = await guards.requirePermission(request, response, "content.manage");
      response.json(await comments.deleteComment(database, request.params.id, adminId));
    },

    /** Published resources; restricted ones open only for the signed-in trader's approved requests. */
    async publicResources(request: Request, response: Response) {
      const session = await guards.getSession(request);
      // What a signed-in trader sees depends on their requests, so it is never shared.
      response.set(
        "Cache-Control",
        session ? "private, no-store" : "public, max-age=60, stale-while-revalidate=300",
      );
      response.json(await access.resourcesFor(database, session?.userId ?? null));
    },

    async requestResourceAccess(request: Request<{ id: string }>, response: Response) {
      const { userId } = await guards.requireSession(request, response);
      response.status(201).json(await access.requestAccess(database, userId, request.params.id, request.body ?? {}));
    },

    async myResourceRequests(request: Request, response: Response) {
      const { userId } = await guards.requireSession(request, response);
      response.json(await access.myAccessRequests(database, userId));
    },

    async resourceRequests(request: Request, response: Response) {
      await guards.requirePermission(request, response, "content.manage");
      response.json(await access.accessRequestQueue(database, request.query.status));
    },

    async decideResourceRequest(request: Request<{ id: string }>, response: Response) {
      const { adminId } = await guards.requirePermission(request, response, "content.manage");
      response.json(await access.decideAccessRequest(database, adminId, request.params.id, request.body ?? {}));
    },

    async newsStatistics(request: Request, response: Response) {
      await guards.requirePermission(request, response, "content.manage");
      response.json(await insights.newsStatistics(database, request.query as Record<string, unknown>));
    },

    async resources(request: Request, response: Response) {
      await guards.requirePermission(request, response, "content.manage");
      response.json(await insights.listResources(database, { staff: true }));
    },

    async createResource(request: Request, response: Response) {
      const { adminId } = await guards.requirePermission(request, response, "content.manage");
      response.status(201).json(await insights.createResource(database, adminId, request.body ?? {}));
    },

    async updateResource(request: Request<{ id: string }>, response: Response) {
      const { adminId } = await guards.requirePermission(request, response, "content.manage");
      response.json(await insights.updateResource(database, adminId, request.params.id, request.body ?? {}));
    },

    async deleteResource(request: Request<{ id: string }>, response: Response) {
      const { adminId } = await guards.requirePermission(request, response, "content.manage");
      response.json(await insights.deleteResource(database, adminId, request.params.id));
    },
  };
}
