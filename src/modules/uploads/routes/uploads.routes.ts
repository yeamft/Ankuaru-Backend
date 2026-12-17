import express, { Router, type Request, type Response } from "express";
import { ApiError } from "../../../shared/errors.js";
import { digestToken, type Authentication, type Guards } from "../../auth/index.js";
import { LOCAL_FILES_PATH, MAX_IMAGE_BYTES, type ImageStore } from "../services/uploads.service.js";

/**
 * Photo uploads for listings. The browser sends the (already resized) image as
 * the raw request body; the API checks it is a real image and stores it.
 */
export function createUploadsRoutes(
  guards: Guards,
  auth: Authentication,
  store: ImageStore | null,
  /** The local store's folder, served read-only; null when photos go to Spaces or uploads are off. */
  localDir: string | null = null,
): Router {
  const router = Router();
  const limits = auth.getStore();

  if (localDir) {
    // Random file names never change content, so browsers may keep them.
    router.use(LOCAL_FILES_PATH, express.static(localDir, { immutable: true, maxAge: "365d", index: false, dotfiles: "deny" }));
  }

  router.post(
    "/uploads/listing-image",
    express.raw({ type: ["image/jpeg", "image/png", "image/webp"], limit: MAX_IMAGE_BYTES }),
    async (request: Request, response: Response) => {
      response.set("Cache-Control", "no-store");
      const { userId } = await guards.requireSession(request, response);
      if (!store) throw new ApiError(503, "uploads_unavailable", "Photo uploads are not available right now. Paste an image link instead.");
      // Shares the auth routes' budget scheme: 30 per 15 minutes, per account.
      if (!(await limits.consumeRateLimit(digestToken(`upload:${userId}`)))) {
        response.set("Retry-After", "900");
        throw new ApiError(429, "too_many_uploads", "Too many uploads. Try again in 15 minutes.");
      }
      if (!Buffer.isBuffer(request.body) || request.body.length === 0) {
        throw new ApiError(415, "unsupported_image", "Upload a JPEG, PNG or WebP photo.");
      }
      // The address the browser reached the API at (through the web app's proxy in development).
      const baseUrl = `${request.protocol}://${request.get("host")}${request.baseUrl}`;
      response.status(201).json(await store.saveListingImage(request.body, userId, baseUrl));
    },
  );

  return router;
}
