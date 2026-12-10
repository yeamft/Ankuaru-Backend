import { Router } from "express";
import { createChainController, type ChainControllerOptions } from "../controllers/chain.controller.js";

/** Mounted at /api/auth/wallet: link a wallet by signature, or sign in with a linked one. */
export function createWalletRoutes(options: ChainControllerOptions): Router {
  const router = Router();
  const chain = createChainController(options);
  router.get("/", chain.walletStatus);
  router.post("/nonce", chain.walletNonce);
  router.post("/verify", chain.walletVerify);
  router.delete("/", chain.walletUnlink);
  return router;
}

/** Mounted at /api: chain settings, live verification of a trace, escrow state. */
export function createChainRoutes(options: ChainControllerOptions): Router {
  const router = Router();
  const chain = createChainController(options);
  router.get("/chain", chain.info);
  router.get("/trace/:traceCode/verify", chain.verifyTrace);
  router.get("/escrows/:orderRef", chain.escrow);
  return router;
}

/** Mounted at /api/admin/chain; needs chain.manage. */
export function createChainAdminRoutes(options: ChainControllerOptions): Router {
  const router = Router();
  const chain = createChainController(options);
  router.get("/status", chain.adminStatus);
  router.get("/jobs", chain.adminJobs);
  router.post("/jobs/:jobId/retry", chain.adminRetry);
  return router;
}
