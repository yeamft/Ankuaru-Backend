import { and, asc, count, eq, gte, sql } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "../../../infrastructure/database/db.js";
import { audit, transaction } from "../../../infrastructure/database/index.js";
import { newsPostComments, newsPosts, traders } from "../../../infrastructure/database/schema.js";
import { ApiError } from "../../../shared/errors.js";
import { isUuid, parse } from "../../../shared/validation.js";

/** At most this many comments per account in any ten minutes, to keep threads readable. */
const COMMENTS_PER_WINDOW = 5;
const COMMENT_LIMIT = 200;

const commentInput = z.object({
  body: z.string().trim().min(2, "Write at least a couple of words.").max(2000, "Keep comments under 2,000 characters."),
  anonymous: z.boolean().default(false),
}).strict();

export type PublicComment = {
  id: string;
  body: string;
  /** The author's display name, or "Anonymous". */
  author: string;
  anonymous: boolean;
  /** Whether the caller wrote it (so they can delete it). */
  mine: boolean;
  created_at: string;
};

const notFound = () => new ApiError(404, "content_not_found", "The requested content was not found.");

async function requirePublishedNews(database: Database, postId: string) {
  if (!isUuid(postId)) throw notFound();
  const [post] = await database
    .select({ id: newsPosts.id })
    .from(newsPosts)
    .where(and(eq(newsPosts.id, postId), eq(newsPosts.kind, "News"), eq(newsPosts.status, "Published")));
  if (!post) throw notFound();
}

/**
 * A story's comments, oldest first. An anonymous comment never carries its
 * author's name or id, only whether the caller is the one who wrote it.
 */
export async function listComments(database: Database, postId: string, viewerId: string | null): Promise<PublicComment[]> {
  await requirePublishedNews(database, postId);
  const rows = await database
    .select({
      id: newsPostComments.id,
      body: newsPostComments.body,
      anonymous: newsPostComments.anonymous,
      traderId: newsPostComments.traderId,
      displayName: traders.displayName,
      createdAt: newsPostComments.createdAt,
    })
    .from(newsPostComments)
    .innerJoin(traders, eq(traders.id, newsPostComments.traderId))
    .where(eq(newsPostComments.postId, postId))
    .orderBy(asc(newsPostComments.createdAt))
    .limit(COMMENT_LIMIT);
  return rows.map((row) => ({
    id: row.id,
    body: row.body,
    author: row.anonymous ? "Anonymous" : row.displayName,
    anonymous: row.anonymous,
    mine: viewerId !== null && row.traderId === viewerId,
    created_at: row.createdAt.toISOString(),
  }));
}

export async function createComment(database: Database, postId: string, traderId: string, body: unknown): Promise<PublicComment> {
  await requirePublishedNews(database, postId);
  const input = parse(commentInput, body, "invalid_comment", "Write a comment to post.");
  const [recent] = await database
    .select({ total: count() })
    .from(newsPostComments)
    .where(and(
      eq(newsPostComments.traderId, traderId),
      gte(newsPostComments.createdAt, sql`now() - interval '10 minutes'`),
    ));
  if ((recent?.total ?? 0) >= COMMENTS_PER_WINDOW) {
    throw new ApiError(429, "too_many_comments", "You are commenting very quickly. Try again in a few minutes.");
  }
  const [created] = await database
    .insert(newsPostComments)
    .values({ postId, traderId, body: input.body, anonymous: input.anonymous })
    .returning();
  const [author] = await database
    .select({ displayName: traders.displayName })
    .from(traders)
    .where(eq(traders.id, traderId));
  if (!created) throw new ApiError(500, "comment_failed", "The comment could not be saved.");
  return {
    id: created.id,
    body: created.body,
    author: created.anonymous ? "Anonymous" : (author?.displayName ?? "Member"),
    anonymous: created.anonymous,
    mine: true,
    created_at: created.createdAt.toISOString(),
  };
}

/** The comment's author, or null when there is no such comment. */
export async function commentAuthor(database: Database, commentId: string): Promise<string | null> {
  if (!isUuid(commentId)) return null;
  const [row] = await database
    .select({ traderId: newsPostComments.traderId })
    .from(newsPostComments)
    .where(eq(newsPostComments.id, commentId));
  return row?.traderId ?? null;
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
