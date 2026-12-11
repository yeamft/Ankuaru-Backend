import cors from "cors";
import express, { type RequestHandler } from "express";
import { createApiModules, type ModuleContext } from "./modules/index.js";
import { errorHandler, notFound } from "./shared/http.js";
import { logger } from "./shared/logger.js";

export type AppOptions = ModuleContext & {
  /** Log requests slower than this many ms; 0 turns it off. */
  slowRequestMs?: number;
  /** Trust X-Forwarded-For from this many proxies (e.g. 1 behind nginx). */
  trustProxy?: number;
  /** Websites allowed to call the API from a browser; null or absent accepts any. */
  corsOrigins?: string[] | null;
};

/** Headers every API response carries; it serves JSON only, never pages. */
const securityHeaders: RequestHandler = (_request, response, next) => {
  response.set({
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Resource-Policy": "same-site",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  });
  next();
};

/** Logs requests that take longer than `thresholdMs`, with their status. */
const slowRequestLog =
  (thresholdMs: number): RequestHandler =>
  (request, response, next) => {
    const started = performance.now();
    response.on("finish", () => {
      const ms = Math.round(performance.now() - started);
      // Event streams stay open by design; they are not slow requests.
      if (ms >= thresholdMs && !request.path.startsWith("/api/events"))
        logger.warn("Slow API request", {
          method: request.method,
          path: request.path,
          status: response.statusCode,
          ms,
        });
    });
    next();
  };

/** An allowed origin as a pattern: `*` matches one part of a host name (no dots). */
function originPattern(origin: string) {
  const escaped = origin.toLowerCase().replace(/[.+?^${}()|[\]\\/]/g, "\\$&").replace(/\*/g, "[a-z0-9-]+");
  return new RegExp(`^${escaped}$`);
}

/**
 * Which websites may call the API from a browser. With an allow-list, only
 * those origins get CORS headers, so other sites cannot read API responses.
 * Without one (CORS_ORIGINS unset), any origin is accepted, as before. The API
 * does not use credentialed CORS: signed-in requests carry a bearer token.
 * Native apps send no Origin and are not affected by CORS.
 */
function corsOrigin(allowed: string[] | null | undefined) {
  const patterns = allowed?.map(originPattern) ?? null;
  return (origin: string | undefined, callback: (error: Error | null, allow?: boolean | string) => void) => {
    if (!origin) return callback(null, false);
    if (!patterns) return callback(null, true);
    callback(null, patterns.some((pattern) => pattern.test(origin.toLowerCase())));
  };
}

export function createApp(options: AppOptions) {
  const app = express();

  app.disable("x-powered-by");
  // Behind a proxy, use the client's address (rate limits key on it).
  if (options.trustProxy) app.set("trust proxy", options.trustProxy);
  app.use(securityHeaders);
  if (options.slowRequestMs) app.use(slowRequestLog(options.slowRequestMs));
  app.use(
    cors({
      origin: corsOrigin(options.corsOrigins),
      exposedHeaders: ["X-Next-Cursor", "X-Total-Count", "X-Listings-Count"],
      maxAge: 600,
    }),
  );
  app.use(express.json({ limit: "1mb" }));

  for (const module of createApiModules(options)) app.use(module.path, module.router);

  app.use(notFound);
  app.use(errorHandler);
  return app;
}
