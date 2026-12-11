import { desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "../../../infrastructure/database/db.js";
import { audit, transaction } from "../../../infrastructure/database/index.js";
import { contactMessages, traders } from "../../../infrastructure/database/schema.js";
import { ApiError } from "../../../shared/errors.js";
import { isUuid, parse } from "../../../shared/validation.js";

export const CONTACT_TOPICS = ["general", "support", "verification", "partnership", "advertising", "feedback"] as const;
export const CONTACT_STATUSES = ["New", "Handled"] as const;
/** The most messages the admin inbox returns at once. */
const INBOX_LIMIT = 200;

const optional = (max: number) =>
  z.string().trim().max(max).nullish().transform((value) => value || null);

const messageSchema = z
  .object({
    topic: z.enum(CONTACT_TOPICS).default("general"),
    name: z.string().trim().min(2, "Enter your name.").max(120),
    email: optional(200).refine((value) => !value || z.string().email().safeParse(value).success, "Enter a valid email address."),
    phone: optional(40).refine((value) => !value || /^[+\d][\d\s()-]{5,}$/.test(value), "Enter a valid phone number."),
    organisation: optional(160),
    message: z.string().trim().min(10, "Write a little more (10 characters or more).").max(4000),
    /** Honeypot: people never see this field, so anything in it is a bot. */
    website: z.string().optional(),
  })
  .refine((value) => value.email || value.phone, { message: "Give an email or a phone number so we can reply.", path: ["email"] });

const statusSchema = z.object({ status: z.enum(CONTACT_STATUSES) });

const fields = {
  id: contactMessages.id,
  topic: contactMessages.topic,
  name: contactMessages.name,
  email: contactMessages.email,
  phone: contactMessages.phone,
  organisation: contactMessages.organisation,
  message: contactMessages.message,
  status: contactMessages.status,
  handled_at: contactMessages.handledAt,
  created_at: contactMessages.createdAt,
};

/** Saves a message from the Contact us page; `accountId` when the sender was signed in. */
export async function sendMessage(database: Database, accountId: string | null, body: unknown) {
  const { website, ...input } = parse(messageSchema, body, "invalid_contact_message");
  // Pretend success to bots so they do not retry.
  if (website) return { id: null };
  const [row] = await database
    .insert(contactMessages)
    .values({
      ...input,
      // Demo sessions name accounts that do not exist: keep the link only to a real one.
      accountId: accountId ? sql`(select id from accounts where id = ${accountId})` : null,
    })
    .returning({ id: contactMessages.id });
  return { id: row.id };
}

/** The staff inbox: new messages oldest first would bury today's, so newest first. */
export async function inbox(database: Database, statusParam: unknown) {
  const status = parse(z.enum(CONTACT_STATUSES).default("New"), statusParam || undefined, "invalid_status");
  return database
    .select({
      ...fields,
      account_id: contactMessages.accountId,
      account_name: sql<string | null>`coalesce(${traders.businessName}, ${traders.displayName})`,
    })
    .from(contactMessages)
    .leftJoin(traders, eq(traders.id, contactMessages.accountId))
    .where(eq(contactMessages.status, status))
    .orderBy(desc(contactMessages.createdAt))
    .limit(INBOX_LIMIT);
}

export async function newCount(database: Database) {
  const [row] = await database
    .select({ count: sql<number>`count(*)::int` })
    .from(contactMessages)
    .where(eq(contactMessages.status, "New"));
  return { count: row?.count ?? 0 };
}

/** Marks a message handled, or back to new. */
export async function setStatus(database: Database, adminId: string, id: string, body: unknown) {
  const notFound = () => new ApiError(404, "contact_message_not_found", "Message not found.");
  if (!isUuid(id)) throw notFound();
  const { status } = parse(statusSchema, body, "invalid_status");
  return transaction(database, async (tx) => {
    const handled = status === "Handled";
    const [row] = await tx
      .update(contactMessages)
      .set({ status, handledBy: handled ? adminId : null, handledAt: handled ? new Date() : null, updatedAt: new Date() })
      .where(eq(contactMessages.id, id))
      .returning(fields);
    if (!row) throw notFound();
    await audit(tx, adminId, handled ? "contact_message.handled" : "contact_message.reopened", "contact_message", id);
    return row;
  });
}
