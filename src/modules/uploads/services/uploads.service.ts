import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import type { SpacesConfig } from "../../../config/env.js";
import { ApiError } from "../../../shared/errors.js";

/** The largest photo accepted, after the browser has resized it. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

type ImageType = { contentType: string; extension: string };

/**
 * The image type from the file's first bytes, never from what the client
 * claims: JPEG, PNG or WebP only, so nothing else can be stored as a "photo".
 */
export function sniffImage(bytes: Buffer): ImageType | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { contentType: "image/jpeg", extension: "jpg" };
  }
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { contentType: "image/png", extension: "png" };
  }
  if (bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") {
    return { contentType: "image/webp", extension: "webp" };
  }
  return null;
}

export type ImageStore = {
  /** Stores a listing photo and returns its public URL. */
  saveListingImage(bytes: Buffer, ownerId: string, baseUrl: string): Promise<{ url: string }>;
};

/** Where the local store's files are served, under the API so the web app's /api proxy reaches them. */
export const LOCAL_FILES_PATH = "/uploads/files";

/** A photo's place under listings/<year>/<month>/, with a random name. */
function listingImageKey(extension: string) {
  const now = new Date();
  const month = String(now.getUTCMonth() + 1).padStart(2, "0");
  return `listings/${now.getUTCFullYear()}/${month}/${randomUUID()}.${extension}`;
}

/**
 * Saves photos to a folder on this machine and serves them from the API, for
 * local development without a Space. `baseUrl` is the address the browser
 * reached the API at, e.g. http://localhost:8080/api.
 */
export function createLocalStore(dir: string): ImageStore {
  return {
    async saveListingImage(bytes, _ownerId, baseUrl) {
      const type = sniffImage(bytes);
      if (!type) throw new ApiError(415, "unsupported_image", "Upload a JPEG, PNG or WebP photo.");
      const key = listingImageKey(type.extension);
      try {
        const file = path.join(dir, key);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, bytes);
      } catch {
        throw new ApiError(502, "upload_failed", "The photo could not be saved. Try again in a moment.");
      }
      return { url: `${baseUrl}${LOCAL_FILES_PATH}/${key}` };
    },
  };
}

/** Saves photos to a DigitalOcean Space, publicly readable, under listings/<year>/<month>/. */
export function createSpacesStore(config: SpacesConfig): ImageStore {
  const client = new S3Client({
    endpoint: config.endpoint,
    region: config.region,
    forcePathStyle: false,
    credentials: { accessKeyId: config.accessKey, secretAccessKey: config.secretKey },
  });

  return {
    async saveListingImage(bytes, ownerId) {
      const type = sniffImage(bytes);
      if (!type) throw new ApiError(415, "unsupported_image", "Upload a JPEG, PNG or WebP photo.");
      const key = listingImageKey(type.extension);
      try {
        await client.send(new PutObjectCommand({
          Bucket: config.bucket,
          Key: key,
          Body: bytes,
          ContentType: type.contentType,
          ACL: "public-read",
          // A random name never changes content, so browsers and the CDN may keep it.
          CacheControl: "public, max-age=31536000, immutable",
          Metadata: { owner: ownerId },
        }));
      } catch {
        throw new ApiError(502, "upload_failed", "The photo could not be saved. Try again in a moment.");
      }
      return { url: `${config.publicUrl}/${key}` };
    },
  };
}
