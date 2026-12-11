import { Router, type Request, type Response } from "express";
import type { Database } from "../../../infrastructure/database/db.js";
import type { Guards } from "../../auth/index.js";
import * as announcements from "../services/announcements.service.js";

/** Staff post announcements to traders; traders read the ones they received. */
export function createAnnouncementRoutes(database: Database, guards: Guards): Router {
  const router = Router();

  router.get("/announcements", async (request: Request, response: Response) => {
    const { userId } = await guards.requireSession(request, response);
    response.set("Cache-Control", "private, no-store");
    response.json(await announcements.myAnnouncements(database, userId));
  });

  router.get("/admin/announcements", async (request: Request, response: Response) => {
    await guards.requirePermission(request, response, "content.manage");
    response.json(await announcements.listAnnouncements(database, request.query));
  });

  router.post("/admin/announcements", async (request: Request, response: Response) => {
    const { adminId } = await guards.requirePermission(request, response, "content.manage");
    response.status(201).json(await announcements.publishAnnouncement(database, adminId, request.body ?? {}));
  });

  router.delete("/admin/announcements/:id", async (request: Request<{ id: string }>, response: Response) => {
    const { adminId } = await guards.requirePermission(request, response, "content.manage");
    response.json(await announcements.withdrawAnnouncement(database, adminId, request.params.id));
  });

  return router;
}
