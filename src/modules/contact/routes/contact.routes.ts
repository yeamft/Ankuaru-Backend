import { Router, type Request, type Response } from "express";
import type { Database } from "../../../infrastructure/database/db.js";
import { ApiError } from "../../../shared/errors.js";
import { digestToken, type Authentication, type Guards } from "../../auth/index.js";
import * as contact from "../services/contact.service.js";

/** The public Contact us form, and the staff inbox that reads it. */
export function createContactRoutes(database: Database, guards: Guards, auth: Authentication): Router {
  const router = Router();
  const store = auth.getStore();

  router.post("/contact", async (request: Request, response: Response) => {
    // Shares the auth routes' per-IP budget: 30 per 15 minutes.
    if (!(await store.consumeRateLimit(digestToken(`contact:${request.ip ?? "unknown"}`)))) {
      response.set("Retry-After", "900");
      throw new ApiError(429, "too_many_attempts", "Too many messages. Try again in 15 minutes.");
    }
    const session = await guards.getSession(request);
    response.status(201).json(await contact.sendMessage(database, session?.userId ?? null, request.body ?? {}));
  });

  router.get("/admin/contact-messages", async (request: Request, response: Response) => {
    await guards.requirePermission(request, response, "users.manage");
    response.json(await contact.inbox(database, request.query.status));
  });

  router.get("/admin/contact-messages/count", async (request: Request, response: Response) => {
    await guards.requirePermission(request, response, "users.manage");
    response.json(await contact.newCount(database));
  });

  router.patch("/admin/contact-messages/:id", async (request: Request<{ id: string }>, response: Response) => {
    const { adminId } = await guards.requirePermission(request, response, "users.manage");
    response.json(await contact.setStatus(database, adminId, request.params.id, request.body ?? {}));
  });

  return router;
}
