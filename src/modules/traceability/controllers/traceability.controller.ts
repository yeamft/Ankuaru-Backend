import type { Request, Response } from "express";
import type { Database } from "../../../infrastructure/database/db.js";
import { ApiError } from "../../../shared/errors.js";
import { pageRequest, sendPage } from "../../../shared/pagination.js";
import type { Guards } from "../../auth/index.js";
import {
  closeLot,
  combineLots,
  dispatchLot,
  originateLot,
  processLot,
  raiseIssue,
  recallLot,
  receiveMovement,
  resolveIssue,
  splitLot,
  transferOwnership,
  type Viewer,
} from "../services/commands.service.js";
import type { OperationResult } from "../services/ledger.js";
import { batchDetail, closeBatch, createBatch, listBatches, recallBatch, updateBatch } from "../services/batches.service.js";
import {
  canViewLot,
  listIssues,
  listLots,
  listMovements,
  lotDetail,
  lotQrCode,
  lotSummaries,
  publicProvenance,
} from "../services/queries.service.js";

type LotRequest = Request<{ lotId: string }>;
type BatchRequest = Request<{ batchId: string }>;

export function createTraceabilityController(database: Database, guards: Guards, publicAppUrl: string) {
  /** The signed-in caller, flagged as staff when they hold traceability.manage. */
  async function viewer(request: Request, response: Response): Promise<Viewer> {
    const { userId } = await guards.requireSession(request, response);
    const staff = await guards.requirePermission(request, response, "traceability.manage")
      .then(() => true, (error: unknown) => {
        if (error instanceof ApiError && error.status === 403) return false;
        throw error;
      });
    return { userId, staff };
  }

  /** Command responses: the operation and the current state of every lot it touched (inputs first). */
  async function sendOperation(response: Response, result: OperationResult) {
    response.status(result.replayed ? 200 : 201).json({
      operation_id: result.operation_id,
      replayed: result.replayed,
      lots: await lotSummaries(database, result.lot_ids),
    });
  }

  const command = (run: (userId: string, request: LotRequest) => Promise<OperationResult>) =>
    async (request: LotRequest, response: Response) => {
      const { userId } = await guards.requireSession(request, response);
      await sendOperation(response, await run(userId, request));
    };

  return {
    originate: command((userId, request) => originateLot(database, userId, request.body ?? {})),
    process: command((userId, request) => processLot(database, userId, request.params.lotId, request.body ?? {})),
    split: command((userId, request) => splitLot(database, userId, request.params.lotId, request.body ?? {})),
    combine: command((userId, request) => combineLots(database, userId, request.body ?? {})),
    dispatch: command((userId, request) => dispatchLot(database, userId, request.params.lotId, request.body ?? {})),
    transferOwnership: command((userId, request) => transferOwnership(database, userId, request.params.lotId, request.body ?? {})),
    close: command((userId, request) => closeLot(database, userId, request.params.lotId, request.body ?? {})),

    async receive(request: Request<{ movementId: string }>, response: Response) {
      const { userId } = await guards.requireSession(request, response);
      await sendOperation(response, await receiveMovement(database, userId, request.params.movementId, request.body ?? {}));
    },

    async recall(request: LotRequest, response: Response) {
      const caller = await viewer(request, response);
      await sendOperation(response, await recallLot(database, caller, request.params.lotId, request.body ?? {}));
    },

    async list(request: Request, response: Response) {
      const { userId } = await guards.requireSession(request, response);
      const page = pageRequest(request, 2);
      sendPage(response, await listLots(database, userId, request.query.scope, page), page);
    },

    async detail(request: LotRequest, response: Response) {
      response.json(await lotDetail(database, await viewer(request, response), request.params.lotId));
    },

    async qrCode(request: LotRequest, response: Response) {
      response.json(await lotQrCode(database, await viewer(request, response), request.params.lotId, publicAppUrl));
    },

    async movements(request: Request, response: Response) {
      const { userId } = await guards.requireSession(request, response);
      response.json(await listMovements(database, userId, request.query.direction, request.query.status));
    },

    async issues(request: Request, response: Response) {
      response.json(await listIssues(database, await viewer(request, response), request.query.status));
    },

    async raiseIssue(request: LotRequest, response: Response) {
      const caller = await viewer(request, response);
      const issue = await raiseIssue(database, caller, request.params.lotId, request.body ?? {},
        (lotId) => canViewLot(database, caller, lotId));
      response.status(201).json(issue);
    },

    async resolveIssue(request: Request<{ issueId: string }>, response: Response) {
      response.json(await resolveIssue(database, await viewer(request, response), request.params.issueId, request.body ?? {}));
    },

    async createBatch(request: Request, response: Response) {
      const { userId } = await guards.requireSession(request, response);
      response.status(201).json(await createBatch(database, userId, request.body ?? {}));
    },

    async listBatches(request: Request, response: Response) {
      const { userId } = await guards.requireSession(request, response);
      response.json(await listBatches(database, userId, request.query.status));
    },

    async batchDetail(request: BatchRequest, response: Response) {
      response.json(await batchDetail(database, await viewer(request, response), request.params.batchId));
    },

    async updateBatch(request: BatchRequest, response: Response) {
      const { userId } = await guards.requireSession(request, response);
      response.json(await updateBatch(database, userId, request.params.batchId, request.body ?? {}));
    },

    async closeBatch(request: BatchRequest, response: Response) {
      const { userId } = await guards.requireSession(request, response);
      response.json(await closeBatch(database, userId, request.params.batchId, request.body ?? {}));
    },

    async recallBatch(request: BatchRequest, response: Response) {
      const caller = await viewer(request, response);
      await sendOperation(response, await recallBatch(database, caller, request.params.batchId, request.body ?? {}));
    },

    async trace(request: Request<{ traceCode: string }>, response: Response) {
      // Public and unchanging between events; a short cache spares repeated scans.
      response.set("Cache-Control", "public, max-age=60");
      response.json(await publicProvenance(database, request.params.traceCode));
    },
  };
}
