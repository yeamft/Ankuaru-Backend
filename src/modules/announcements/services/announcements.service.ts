import { desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "../../../infrastructure/database/db.js";
import { audit, transaction } from "../../../infrastructure/database/index.js";
import { announcements, notifications } from "../../../infrastructure/database/schema.js";
import { ApiError } from "../../../shared/errors.js";
import { isUuid, parse } from "../../../shared/validation.js";

export const AUDIENCES = ["all", "buyers", "sellers", "verified"] as const;
type Audience = (typeof AUDIENCES)[number];

const LIMIT = 100;

const announcementSchema = z.object({
  title: z.string().trim().min(3, "Write a title (3 characters or more).").max(140),
  body: z.string().trim().min(1, "Write the announcement.").max(2000),
  audience: z.enum(AUDIENCES).default("all"),
  link: z
    .string()
    .trim()
    .max(300)
    .nullish()
    .transform((value) => value || null)
    .refine((value) => !value || /^\/[^/]/.test(value), "Links must be a page on this site, starting with /."),
});

const fields = {
  id: announcements.id,
  title: announcements.title,
  body: announcements.body,
  audience: announcements.audience,
  link: announcements.link,
  recipients: announcements.recipients,
  created_at: announcements.createdAt,
};

/** Which trader accounts an audience covers. Suspended traders hear nothing. */
function audienceFilter(audience: Audience) {
  switch (audience) {
    case "buyers":
      return sql`and t.role in ('buyer', 'both')`;
    case "sellers":
      return sql`and t.role in ('seller', 'both')`;
    case "verified":
      return sql`and t.verified`;
    default:
      return sql``;
  }
}

const pageSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  page_size: z.coerce.number().int().min(5).max(100).default(20),
});

/** One page of announcements, newest first, with who posted each and the total. */
export async function listAnnouncements(database: Database, query: unknown) {
  const { page, page_size } = parse(pageSchema, query, "invalid_page");
  const [{ total }] = await database.select({ total: sql<number>`count(*)::int` }).from(announcements);
  const items = await database
    .select({
      ...fields,
      read_count: sql<number>`(select count(*)::int from notifications n where n.announcement_id = ${announcements.id} and n.read_at is not null)`,
      author: sql<string | null>`(select coalesce(business_name, display_name) from traders where traders.id = ${announcements.createdBy})`,
    })
    .from(announcements)
    .orderBy(desc(announcements.createdAt), desc(announcements.id))
    .limit(page_size)
    .offset((page - 1) * page_size);
  return { items, total, page, page_size };
}

/**
 * Publishes an announcement: copies it into the notifications of every trader in
 * the audience and pushes it to their open streams when the transaction commits.
 */
export async function publishAnnouncement(database: Database, adminId: string, body: unknown) {
  const input = parse(announcementSchema, body, "invalid_announcement");
  return transaction(database, async (tx) => {
    const [row] = await tx
      .insert(announcements)
      .values({ ...input, createdBy: adminId })
      .returning({ id: announcements.id });
    const result = await tx.execute<{ recipients: number }>(sql`
      with delivered as (
        insert into notifications (account_id, kind, title, body, announcement_id)
        select a.id, 'announcement', ${input.title}, ${input.body}, ${row.id}::uuid
        from accounts a
        join traders t on t.id = a.id
        where t.status <> 'Suspended' ${audienceFilter(input.audience)}
        returning id, account_id
      ), pushed as (
        select pg_notify('ankuaru_events', json_build_object(
          'id', 'evt_' || id, 'event_type', 'notification.created',
          'recipient_user_id', account_id, 'notification_id', id, 'occurred_at', now()
        )::text) from delivered
      )
      select (select count(*)::int from pushed) as recipients`);
    const recipients = Number(result.rows[0]?.recipients ?? 0);
    const [saved] = await tx
      .update(announcements)
      .set({ recipients })
      .where(eq(announcements.id, row.id))
      .returning(fields);
    await audit(tx, adminId, "announcement.published", "announcement", row.id);
    return saved;
  });
}

/** Withdraws an announcement: it leaves every trader's notifications too. */
export async function withdrawAnnouncement(database: Database, adminId: string, id: string) {
  if (!isUuid(id)) throw notFound();
  return transaction(database, async (tx) => {
    const [row] = await tx.delete(announcements).where(eq(announcements.id, id)).returning({ id: announcements.id });
    if (!row) throw notFound();
    await audit(tx, adminId, "announcement.withdrawn", "announcement", id);
    return { id };
  });
}

/** The announcements this trader received, newest first, read or not. */
export async function myAnnouncements(database: Database, accountId: string) {
  return database
    .select({ ...fields, notification_id: notifications.id, read_at: notifications.readAt })
    .from(notifications)
    .innerJoin(announcements, eq(announcements.id, notifications.announcementId))
    .where(eq(notifications.accountId, accountId))
    .orderBy(desc(announcements.createdAt))
    .limit(LIMIT);
}

function notFound() {
  return new ApiError(404, "announcement_not_found", "Announcement not found.");
}
