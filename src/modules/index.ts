import type { Router } from "express";
import type { Pool } from "pg";
import { createDatabase } from "../infrastructure/database/index.js";
import { RealtimeHub } from "../infrastructure/realtime/index.js";
import type { Authentication } from "./auth/index.js";
import { createAccessControl, createGuards } from "./auth/index.js";
import { createAdminRoutes } from "./admin/index.js";
import { createAnnouncementRoutes } from "./announcements/index.js";
import { createEventsRoutes } from "./events/index.js";
import { createCatalogRoutes } from "./catalog/index.js";
import { createContactRoutes } from "./contact/index.js";
import { createContentRoutes } from "./content/index.js";
import { createHealthRoutes } from "./health/index.js";
import { createMarketplaceRoutes } from "./marketplace/index.js";
import { createNotificationsRoutes } from "./notifications/index.js";
import { createKycRoutes } from "./kyc/index.js";
import { createTraceabilityRoutes } from "./traceability/index.js";
import { createLocalStore, createSpacesStore, createUploadsRoutes } from "./uploads/index.js";
import type { SpacesConfig } from "../config/env.js";
import {
  createChainAdminRoutes,
  createChainRoutes,
  createWalletRoutes,
  type ChainRuntime,
} from "./chain/index.js";

export type ModuleContext = {
  database: Pool;
  auth: Authentication;
  environment: string;
  allowDemoAuth?: boolean;
  realtime?: RealtimeHub;
  heartbeatMs?: number;
  /** Where the web app is served; lot QR codes link to <publicAppUrl>/trace/<code>. */
  publicAppUrl?: string;
  /** Blockchain clients; null or missing when the chain is not configured. */
  chain?: ChainRuntime | null;
  /** Where uploaded photos are stored; null or missing turns uploads off. */
  spaces?: SpacesConfig | null;
  /** A local folder for photos when Spaces is not set (development only). */
  localUploadsDir?: string | null;
};

export type ApiModule = { path: string; router: Router };

/** Feature modules own their routes, controllers, schemas, and services. */
export function createApiModules(context: ModuleContext): ApiModule[] {
  const database = createDatabase(context.database);
  const realtime = context.realtime ?? new RealtimeHub();
  const access = createAccessControl(database);
  const guards = createGuards({ ...context, access });
  const publicAppUrl = context.publicAppUrl ?? "http://localhost:8080";
  const chain = { database, guards, auth: context.auth, runtime: context.chain ?? null, publicAppUrl };

  return [
    { path: "/api/auth", router: context.auth.router() },
    { path: "/api/auth/wallet", router: createWalletRoutes(chain) },
    { path: "/api/health", router: createHealthRoutes(database, context.database) },
    { path: "/api/events", router: createEventsRoutes(realtime, guards, context) },
    { path: "/api/kyc", router: createKycRoutes(database, guards) },
    { path: "/api/content", router: createContentRoutes(database, guards) },
    { path: "/api", router: createContactRoutes(database, guards, context.auth) },
    { path: "/api", router: createAnnouncementRoutes(database, guards) },
    {
      path: "/api",
      router: createUploadsRoutes(
        guards,
        context.auth,
        context.spaces
          ? createSpacesStore(context.spaces)
          : context.localUploadsDir
            ? createLocalStore(context.localUploadsDir)
            : null,
        context.spaces ? null : (context.localUploadsDir ?? null),
      ),
    },
    { path: "/api/catalog", router: createCatalogRoutes(database, guards) },
    { path: "/api/admin/chain", router: createChainAdminRoutes(chain) },
    { path: "/api/admin", router: createAdminRoutes(database, guards, access) },
    { path: "/api", router: createNotificationsRoutes(database, guards) },
    { path: "/api", router: createMarketplaceRoutes(database, guards) },
    {
      path: "/api",
      router: createTraceabilityRoutes(database, guards, publicAppUrl),
    },
    { path: "/api", router: createChainRoutes(chain) },
  ];
}
