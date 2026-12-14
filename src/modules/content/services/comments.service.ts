import { createHash } from "node:crypto";
import { and, asc, count, eq, gte, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "../../../infrastructure/database/db.js";
import { audit, transaction } from "../../../infrastructure/database/index.js";
import { newsPostComments, newsPosts, traders } from "../../../infrastructure/database/schema.js";
import { ApiError } from "../../../shared/errors.js";
import { isUuid, parse } from "../../../shared/validation.js";

/** At most this many comments per account in any ten minutes, to keep threads readable. */
const COMMENTS_PER_WINDOW = 5;
/** Guests share a tighter budget per IP address, since they cannot be suspended. */
const GUEST_COMMENTS_PER_WINDOW = 3;
const COMMENT_LIMIT = 200;

const commentInput = z.object({
  body: z.string().trim().min(2, "Write at least a couple of words.").max(2000, "Keep comments under 2,000 characters."),
  anonymous: z.boolean().default(false),
  /** A guest's display name; ignored for signed-in members. */
  name: z.string().trim().max(60, "Keep your name under 60 characters.").optional(),
  /** Honeypot: hidden from people, filled in by bots. */
  website: z.string().optional(),
}).strict();

/**
 * Who is commenting: a signed-in trader, or a guest identified by a random key
 * their browser keeps (sent as X-Comment-Key) and their IP address.
 */
export type Commenter =
  | { kind: "member"; traderId: string }
  | { kind: "guest"; key: string; ip: string };

/** Who is reading, to mark their own comments: a trader id and/or a guest key. */
export type Viewer = { traderId: string | null; guestKey: string | null };

export type PublicComment = {
  id: string;
  body: string;
  /** The author's display name, or "Anonymous". */
  author: string;
  anonymous: boolean;
  /** Whether the author commented without an account. */
  guest: boolean;
  /** Whether the caller wrote it (so they can delete it). */
  mine: boolean;
  created_at: string;
};

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const keyHash = (key: string) => digest(`comment-key:${key}`);
const ipHash = (ip: string) => digest(`comment-ip:${ip}`);

/** A guest comment key: a random id the browser generated, long enough not to be guessed. */
export function guestKey(value: unknown): string | null {
  return typeof value === "string" && /^[A-Za-z0-9-]{32,64}$/.test(value) ? value : null;
}

const notFound = () => new ApiError(404, "content_not_found", "The requested content was not found.");

async function requirePublishedNews(database: Database, postId: string) {
  if (!isUuid(postId)) throw notFound();
  const [post] = await database
    .select({ id: newsPosts.id })
    .from(newsPosts)
    .where(and(eq(newsPosts.id, postId), eq(newsPosts.kind, "News"), eq(newsPosts.status, "Published")));
  if (!post) throw notFound();
}

function authorName(row: { anonymous: boolean; displayName: string | null; guestName: string | null; traderId: string | null }) {
  if (row.anonymous) return "Anonymous";
  if (row.traderId) return row.displayName ?? "Member";
  return row.guestName ?? "Guest";
}

/**
 * A story's comments, oldest first. An anonymous comment never carries its
 * author's name or id, only whether the caller is the one who wrote it.
 */
export async function listComments(database: Database, postId: string, viewer: Viewer): Promise<PublicComment[]> {
  await requirePublishedNews(database, postId);
  const viewerKeyHash = viewer.guestKey ? keyHash(viewer.guestKey) : null;
  const rows = await database
    .select({
      id: newsPostComments.id,
      body: newsPostComments.body,
      anonymous: newsPostComments.anonymous,
      traderId: newsPostComments.traderId,
      guestName: newsPostComments.guestName,
      guestKeyHash: newsPostComments.guestKeyHash,
      displayName: traders.displayName,
      createdAt: newsPostComments.createdAt,
    })
    .from(newsPostComments)
    .leftJoin(traders, eq(traders.id, newsPostComments.traderId))
    .where(eq(newsPostComments.postId, postId))
    .orderBy(asc(newsPostComments.createdAt))
    .limit(COMMENT_LIMIT);
  return rows.map((row) => ({
    id: row.id,
    body: row.body,
    author: authorName(row),
    anonymous: row.anonymous,
    guest: row.traderId === null,
    mine: row.traderId !== null
      ? viewer.traderId !== null && row.traderId === viewer.traderId
      : viewerKeyHash !== null && row.guestKeyHash === viewerKeyHash,
    created_at: row.createdAt.toISOString(),
  }));
}

export async function createComment(database: Database, postId: string, commenter: Commenter, body: unknown): Promise<PublicComment> {
  await requirePublishedNews(database, postId);
  const input = parse(commentInput, body, "invalid_comment", "Write a comment to post.");
  if (input.website) throw new ApiError(400, "invalid_comment", "The comment could not be posted.");

  const guest = commenter.kind === "guest";
  // Visitors who are not signed in may only comment anonymously; a name needs an account.
  if (guest && (!input.anonymous || input.name?.trim())) {
    throw new ApiError(403, "sign_in_to_name", "Sign in to comment under your name, or post anonymously.");
  }

  const recentBy: SQL = guest
    ? eq(newsPostComments.ipHash, ipHash(commenter.ip))
    : eq(newsPostComments.traderId, commenter.traderId);
  const [recent] = await database
    .select({ total: count() })
    .from(newsPostComments)
    .where(and(recentBy, gte(newsPostComments.createdAt, sql`now() - interval '10 minutes'`)));
  if ((recent?.total ?? 0) >= (guest ? GUEST_COMMENTS_PER_WINDOW : COMMENTS_PER_WINDOW)) {
    throw new ApiError(429, "too_many_comments", "You are commenting very quickly. Try again in a few minutes.");
  }

  const [created] = await database
    .insert(newsPostComments)
    .values(guest
      ? {
          postId,
          body: input.body,
          anonymous: true,
          guestName: null,
          guestKeyHash: keyHash(commenter.key),
          ipHash: ipHash(commenter.ip),
        }
      : { postId, traderId: commenter.traderId, body: input.body, anonymous: input.anonymous })
    .returning();
  if (!created) throw new ApiError(500, "comment_failed", "The comment could not be saved.");

  let displayName: string | null = null;
  if (!guest) {
    const [author] = await database
      .select({ displayName: traders.displayName })
      .from(traders)
      .where(eq(traders.id, commenter.traderId));
    displayName = author?.displayName ?? null;
  }
  return {
    id: created.id,
    body: created.body,
    author: authorName({ ...created, displayName }),
    anonymous: created.anonymous,
    guest,
    mine: true,
    created_at: created.createdAt.toISOString(),
  };
}

/** Whether the caller wrote the comment; null when there is no such comment. */
export async function isCommentAuthor(database: Database, commentId: string, viewer: Viewer): Promise<boolean | null> {
  if (!isUuid(commentId)) return null;
  const [row] = await database
    .select({ traderId: newsPostComments.traderId, guestKeyHash: newsPostComments.guestKeyHash })
    .from(newsPostComments)
    .where(eq(newsPostComments.id, commentId));
  if (!row) return null;
  if (row.traderId !== null) return viewer.traderId !== null && row.traderId === viewer.traderId;
  return viewer.guestKey !== null && row.guestKeyHash === keyHash(viewer.guestKey);
}

/** Removes a comment; staff removals are recorded in the audit log. */
export async function deleteComment(database: Database, commentId: string, staffId?: string) {
  await transaction(database, async (client) => {
    const deleted = await client
      .delete(newsPostComments)
      .where(eq(newsPostComments.id, commentId))
      .returning({ id: newsPostComments.id });
    if (deleted.length === 0) throw new ApiError(404, "comment_not_found", "The comment was not found.");
    if (staffId) await audit(client, staffId, "comment.delete", "news_comment", commentId);
  });
  return { deleted: true };
}
