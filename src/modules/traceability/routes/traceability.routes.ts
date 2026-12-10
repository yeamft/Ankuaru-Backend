import { Router } from "express";
import type { Database } from "../../../infrastructure/database/db.js";
import type { Guards } from "../../auth/index.js";
import { createTraceabilityController } from "../controllers/traceability.controller.js";

/** Mounted at /api. The provenance page (/trace/:code) is public; the rest needs a session. */
export function createTraceabilityRoutes(database: Database, guards: Guards, publicAppUrl: string): Router {
  const router = Router();
  const lots = createTraceabilityController(database, guards, publicAppUrl);

  // Ledger commands. Each accepts client_event_id (offline resend), occurred_at, location and geohash.
  router.post("/lots", lots.originate);
  router.post("/lots/combine", lots.combine);
  router.post("/lots/:lotId/process", lots.process);
  router.post("/lots/:lotId/split", lots.split);
  router.post("/lots/:lotId/dispatch", lots.dispatch);
  router.post("/lots/:lotId/transfer-ownership", lots.transferOwnership);
  router.post("/lots/:lotId/close", lots.close);
  router.post("/lots/:lotId/recall", lots.recall);
  router.post("/movements/:movementId/receive", lots.receive);

  router.get("/lots", lots.list);
  router.get("/lots/:lotId", lots.detail);
  router.get("/lots/:lotId/qr", lots.qrCode);
  router.get("/movements", lots.movements);

  router.get("/lot-issues", lots.issues);
  router.post("/lots/:lotId/issues", lots.raiseIssue);
  router.post("/lot-issues/:issueId/resolve", lots.resolveIssue);

  // Batches: processing runs and export shipments. Pass batch_id to process,
  // split, combine (processing runs) or close with fob_export (shipments).
  router.post("/batches", lots.createBatch);
  router.get("/batches", lots.listBatches);
  router.get("/batches/:batchId", lots.batchDetail);
  router.patch("/batches/:batchId", lots.updateBatch);
  router.post("/batches/:batchId/close", lots.closeBatch);
  router.post("/batches/:batchId/recall", lots.recallBatch);

  router.get("/trace/:traceCode", lots.trace);
  return router;
}
