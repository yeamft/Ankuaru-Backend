import type { Request, Response } from "express";
import type { Database } from "../../../infrastructure/database/db.js";
import { ApiError } from "../../../shared/errors.js";
import { pageRequest, sendPage } from "../../../shared/pagination.js";
import { digestToken, type Authentication, type Guards } from "../../auth/index.js";
import type { ChainRuntime } from "../runtime.js";
import { chainStatus, listChainJobs, retryChainJob } from "../services/jobs.service.js";
import { chainInfo, escrowStatus, verifyTrace } from "../services/verify.service.js";
import { createWalletNonce, unlinkWallet, verifyWallet, walletStatus } from "../services/wallet.service.js";

export type ChainControllerOptions = {
  database: Database;
  guards: Guards;
  auth: Authentication;
  runtime: ChainRuntime | null;
  publicAppUrl: string;
};

export function createChainController({ database, guards, auth, runtime, publicAppUrl }: ChainControllerOptions) {
  const store = auth.getStore();
  const walletOptions = { publicAppUrl, runtime };
  const sessions = { store, ttlSeconds: auth.getTraderSessionTtlSeconds() };

  /** Shares the auth routes' per-IP budget scheme: 30 attempts per 15 minutes. */
  async function rateLimit(request: Request, response: Response) {
    if (!(await store.consumeRateLimit(digestToken(`wallet:${request.ip ?? "unknown"}`)))) {
      response.set("Retry-After", "900");
      throw new ApiError(429, "too_many_attempts", "Too many wallet attempts. Try again in 15 minutes.");
    }
  }

  return {
    async walletStatus(request: Request, response: Response) {
      const { userId } = await guards.requireSession(request, response);
      response.json(await walletStatus(database, userId));
    },

    async walletNonce(request: Request, response: Response) {
      response.set("Cache-Control", "no-store");
      await rateLimit(request, response);
      const session = await guards.getSession(request);
      response.status(201).json(await createWalletNonce(database, walletOptions, session?.userId ?? null, request.body ?? {}));
    },

    async walletVerify(request: Request, response: Response) {
      response.set("Cache-Control", "no-store");
      await rateLimit(request, response);
      const session = await guards.getSession(request);
      const result = await verifyWallet(database, walletOptions, sessions, session?.userId ?? null, request.body ?? {});
      response.json(result.kind === "linked" ? result.wallet : result.session);
    },

    async walletUnlink(request: Request, response: Response) {
      const { userId } = await guards.requireSession(request, response);
      response.json(await unlinkWallet(database, userId));
    },

    info(_request: Request, response: Response) {
      response.set("Cache-Control", "public, max-age=300");
      response.json(chainInfo(runtime));
    },

    async verifyTrace(request: Request<{ traceCode: string }>, response: Response) {
      response.set("Cache-Control", "public, max-age=30");
      response.json(await verifyTrace(database, runtime, request.params.traceCode));
    },

    async escrow(request: Request<{ orderRef: string }>, response: Response) {
      await guards.requireSession(request, response);
      response.json(await escrowStatus(runtime, request.params.orderRef));
    },

    async adminStatus(request: Request, response: Response) {
      await guards.requirePermission(request, response, "chain.manage");
      response.json(await chainStatus(database, runtime));
    },

    async adminJobs(request: Request, response: Response) {
      await guards.requirePermission(request, response, "chain.manage");
      const page = pageRequest(request, 1);
      sendPage(response, await listChainJobs(database, request.query.status, page), page);
    },

    async adminRetry(request: Request<{ jobId: string }>, response: Response) {
      const { adminId } = await guards.requirePermission(request, response, "chain.manage");
      response.json(await retryChainJob(database, adminId, request.params.jobId));
    },
  };
}
