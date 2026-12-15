import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "../../../infrastructure/database/db.js";
import { audit, transaction } from "../../../infrastructure/database/index.js";
import type { DatabaseTransaction } from "../../../infrastructure/database/transaction.js";
import { accounts, resourceAccessRequests, resources, traders } from "../../../infrastructure/database/schema.js";
import { appUrl, escapeHtml, sendMail } from "../../../infrastructure/mail/index.js";
import { ApiError } from "../../../shared/errors.js";
import { errorMessage, logger } from "../../../shared/logger.js";
import { isUuid, parse } from "../../../shared/validation.js";
import { listResources, toResource } from "./insights.service.js";

/**
 * No resource can be downloaded without asking: everyone sees the title,
 * provider and summary (and, unless restricted, the description); the file
 * link only reaches traders whose access request an admin approved. A
 * restricted resource also keeps its description back until then.
 *
 * Every request names an email address, the account's own or one the trader
 * gives (phone sign-in accounts have none); once approved, the resource is
 * emailed there. Admins can resend that email or take the access back.
 */

export const ACCESS_STATUSES = ["Pending", "Approved", "Rejected", "Revoked"] as const;
/** The most requests the admin queue returns at once. */
const QUEUE_LIMIT = 100;

const emailSchema = z.string().trim().toLowerCase().email("Enter a valid email address.").max(254);

const requestSchema = z.object({
  reason: z.string().trim().min(10, "Tell the admins why you need it (10 characters or more).").max(500),
  /** Where to send the resource; needed when the account has no email on file. */
  email: z.union([emailSchema, z.literal(""), z.null(), z.undefined()]).transform((value) => value || null),
});
const noteSchema = z.string().trim().max(500).nullable().default(null).transform((value) => value || null);
const decisionSchema = z.object({ decision: z.enum(["approve", "reject"]), note: noteSchema });
const revokeSchema = z.object({ note: noteSchema });
const resendSchema = z.object({
  /** A corrected address; the request's own is used otherwise. */
  email: z.union([emailSchema, z.literal(""), z.null(), z.undefined()]).transform((value) => value || null),
});

const notFound = () => new ApiError(404, "resource_not_found", "Resource not found.");
const requestNotFound = () => new ApiError(404, "access_request_not_found", "Access request not found.");

type Resource = ReturnType<typeof toResource>;
type AccessStatus = (typeof ACCESS_STATUSES)[number];

/**
 * The published resources as `accountId` may see them: a restricted one keeps
 * its body and link hidden unless the account's request was approved, and says
 * where that request stands.
 */
export async function resourcesFor(database: Database, accountId: string | null) {
  const list = await listResources(database);
  const ids = list.map((item) => item.id);
  const statuses = new Map<string, AccessStatus>();
  if (accountId && ids.length) {
    const rows = await database
      .select({ resourceId: resourceAccessRequests.resourceId, status: resourceAccessRequests.status })
      .from(resourceAccessRequests)
      .where(and(eq(resourceAccessRequests.accountId, accountId), inArray(resourceAccessRequests.resourceId, ids)));
    for (const row of rows) statuses.set(row.resourceId, row.status as AccessStatus);
  }
  return list.map((item): Resource & { access_status: AccessStatus | null; locked: boolean } => {
    const status = statuses.get(item.id) ?? null;
    const locked = status !== "Approved";
    const hidden = locked ? { link: "", ...(item.access === "restricted" ? { body: "" } : {}) } : {};
    return { ...item, ...hidden, access_status: status, locked };
  });
}

/** The address resources are emailed to: the one the trader gave last, else the account's. */
async function knownEmail(database: Database | DatabaseTransaction, accountId: string) {
  const [row] = await database
    .select({ contact: traders.contactEmail, account: accounts.email })
    .from(traders)
    .leftJoin(accounts, eq(accounts.id, traders.id))
    .where(eq(traders.id, accountId));
  return row?.contact ?? row?.account ?? null;
}

/** Where the signed-in trader's resources would be emailed, to fill in the request form. */
export async function myResourceEmail(database: Database, accountId: string) {
  return { email: await knownEmail(database, accountId) };
}

/**
 * Asks for access to a published resource. Asking again while a request is
 * pending or approved changes nothing (but a new email address is kept);
 * after a rejection or revocation it reopens. Without an email on file the
 * trader must give one, and it is kept for their next request.
 */
export async function requestAccess(database: Database, accountId: string, resourceId: string, body: unknown) {
  if (!isUuid(resourceId)) throw notFound();
  const { reason, email: given } = parse(requestSchema, body, "invalid_access_request");
  const [resource] = await database
    .select({ status: resources.status })
    .from(resources)
    .where(eq(resources.id, resourceId));
  if (!resource || resource.status !== "Published") throw notFound();
  const email = given ?? (await knownEmail(database, accountId));
  if (!email) {
    throw new ApiError(422, "email_required", "Add the email address the resource should be sent to.");
  }
  if (given) {
    await database.update(traders).set({ contactEmail: given, updatedAt: new Date() }).where(eq(traders.id, accountId));
  }
  const [row] = await database
    .insert(resourceAccessRequests)
    .values({ resourceId, accountId, reason, deliveryEmail: email })
    .onConflictDoUpdate({
      target: [resourceAccessRequests.resourceId, resourceAccessRequests.accountId],
      set: {
        reason,
        deliveryEmail: email,
        status: "Pending",
        decisionNote: null,
        decidedBy: null,
        decidedAt: null,
        emailedAt: null,
        emailError: null,
        updatedAt: new Date(),
      },
      setWhere: inArray(resourceAccessRequests.status, ["Rejected", "Revoked"]),
    })
    .returning({ id: resourceAccessRequests.id, status: resourceAccessRequests.status });
  if (row) return row;
  // Already pending or approved: keep the request, but send to the new address.
  const where = and(eq(resourceAccessRequests.resourceId, resourceId), eq(resourceAccessRequests.accountId, accountId));
  if (given) {
    await database
      .update(resourceAccessRequests)
      .set({ deliveryEmail: given, updatedAt: new Date() })
      .where(and(where, eq(resourceAccessRequests.status, "Pending")));
  }
  const [existing] = await database
    .select({ id: resourceAccessRequests.id, status: resourceAccessRequests.status })
    .from(resourceAccessRequests)
    .where(where);
  return existing!;
}

const requestFields = {
  id: resourceAccessRequests.id,
  resource_id: resourceAccessRequests.resourceId,
  resource_title: resources.title,
  resource_provider: resources.provider,
  reason: resourceAccessRequests.reason,
  status: resourceAccessRequests.status,
  decision_note: resourceAccessRequests.decisionNote,
  decided_at: resourceAccessRequests.decidedAt,
  delivery_email: resourceAccessRequests.deliveryEmail,
  emailed_at: resourceAccessRequests.emailedAt,
  created_at: resourceAccessRequests.createdAt,
  updated_at: resourceAccessRequests.updatedAt,
};

/**
 * The account's own requests, latest change first, for their dashboard. An
 * approved one carries the resource's link; the others keep it back.
 */
export async function myAccessRequests(database: Database, accountId: string) {
  return database
    .select({
      ...requestFields,
      resource_type: resources.type,
      resource_summary: resources.summary,
      resource_link: sql<string>`case when ${resourceAccessRequests.status} = 'Approved' then ${resources.link} else '' end`,
    })
    .from(resourceAccessRequests)
    .innerJoin(resources, eq(resources.id, resourceAccessRequests.resourceId))
    .where(eq(resourceAccessRequests.accountId, accountId))
    .orderBy(desc(resourceAccessRequests.updatedAt))
    .limit(QUEUE_LIMIT);
}

/** Requests for staff: pending ones oldest first (fairest), decided ones newest first. */
export async function accessRequestQueue(database: Database, statusParam: unknown) {
  const status = parse(z.enum(ACCESS_STATUSES).default("Pending"), statusParam || undefined, "invalid_status");
  return database
    .select({
      ...requestFields,
      email_error: resourceAccessRequests.emailError,
      account_id: resourceAccessRequests.accountId,
      requester_name: sql<string | null>`coalesce(${traders.businessName}, ${traders.displayName})`,
      requester_verified: sql<boolean>`coalesce(${traders.verified}, false)`,
    })
    .from(resourceAccessRequests)
    .innerJoin(resources, eq(resources.id, resourceAccessRequests.resourceId))
    .leftJoin(traders, eq(traders.id, resourceAccessRequests.accountId))
    .where(eq(resourceAccessRequests.status, status))
    .orderBy(status === "Pending" ? asc(resourceAccessRequests.createdAt) : desc(resourceAccessRequests.decidedAt))
    .limit(QUEUE_LIMIT);
}

/** Tells the trader about a decision; delivered to open event streams on commit. */
async function notifyTrader(
  client: DatabaseTransaction,
  accountId: string,
  resourceId: string,
  title: string,
  body: string | null,
) {
  await client.execute(sql`
    with inserted as (
      insert into notifications (account_id, kind, title, body, resource_id)
      values (${accountId}, 'resource_access', ${title}, ${body}, ${resourceId}::uuid)
      returning id, account_id
    )
    select pg_notify('ankuaru_events', json_build_object(
      'id', 'evt_' || id, 'event_type', 'notification.created',
      'recipient_user_id', account_id, 'notification_id', id, 'occurred_at', now()
    )::text) from inserted`);
}

/** The approved resource, written as an email. */
function accessEmail(resource: { id: string; title: string; summary: string; link: string; provider: string | null }, note: string | null) {
  const page = `${appUrl()}/resources/${resource.id}`;
  const lines = [
    `Your request for "${resource.title}" was approved.`,
    resource.provider ? `Provided by ${resource.provider}.` : "",
    "",
    resource.summary,
    "",
    resource.link ? `Open or download it: ${resource.link}` : "",
    `View it on Ankuaru: ${page}`,
    note ? `\nNote from the team: ${note}` : "",
  ].filter((line, index, all) => line !== "" || all[index - 1] !== "");
  const link = (href: string, label: string) =>
    `<a href="${escapeHtml(href)}" style="color:#d7371d;font-weight:600">${escapeHtml(label)}</a>`;
  const html = `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#26160e;max-width:560px">
<p>Your request for <strong>${escapeHtml(resource.title)}</strong> was approved.</p>
${resource.provider ? `<p style="color:#6b5a4d">Provided by ${escapeHtml(resource.provider)}</p>` : ""}
<p>${escapeHtml(resource.summary)}</p>
${resource.link ? `<p>${link(resource.link, "Open or download the resource")}</p>` : ""}
<p>${link(page, "View it on Ankuaru")}</p>
${note ? `<p style="border-left:3px solid #d7371d;padding-left:10px">${escapeHtml(note)}</p>` : ""}
</div>`;
  return { subject: `Access granted: ${resource.title}`, text: lines.join("\n"), html };
}

/**
 * Emails an approved request's resource to its delivery address and records
 * the outcome on the request, so admins can see it and resend. Runs after the
 * approval commits: a mail failure never undoes an approval.
 */
async function deliverResource(database: Database, requestId: string, note: string | null) {
  const [row] = await database
    .select({
      email: resourceAccessRequests.deliveryEmail,
      id: resources.id,
      title: resources.title,
      summary: resources.summary,
      link: resources.link,
      provider: resources.provider,
    })
    .from(resourceAccessRequests)
    .innerJoin(resources, eq(resources.id, resourceAccessRequests.resourceId))
    .where(and(eq(resourceAccessRequests.id, requestId), eq(resourceAccessRequests.status, "Approved")));
  if (!row) return { emailed: false, email_error: "The request is not approved." };
  if (!row.email) {
    await database.update(resourceAccessRequests)
      .set({ emailError: "No email address on the request." })
      .where(eq(resourceAccessRequests.id, requestId));
    return { emailed: false, email_error: "No email address on the request." };
  }
  const result = await sendMail({ to: row.email, ...accessEmail(row, note) });
  await database.update(resourceAccessRequests)
    .set(result.sent ? { emailedAt: new Date(), emailError: null } : { emailError: result.error })
    .where(eq(resourceAccessRequests.id, requestId));
  if (!result.sent) logger.warn("Resource access email not sent", { requestId, error: result.error });
  return result.sent ? { emailed: true, email_error: null } : { emailed: false, email_error: result.error };
}

/** Approves or rejects a pending request, audits it, notifies the trader and emails an approved resource. */
export async function decideAccessRequest(database: Database, adminId: string, requestId: string, body: unknown) {
  if (!isUuid(requestId)) throw requestNotFound();
  const { decision, note } = parse(decisionSchema, body, "invalid_decision");
  const updated = await transaction(database, async (tx) => {
    const [current] = await tx
      .select({
        status: resourceAccessRequests.status,
        accountId: resourceAccessRequests.accountId,
        resourceId: resourceAccessRequests.resourceId,
        title: resources.title,
      })
      .from(resourceAccessRequests)
      .innerJoin(resources, eq(resources.id, resourceAccessRequests.resourceId))
      .where(eq(resourceAccessRequests.id, requestId))
      .for("update", { of: resourceAccessRequests });
    if (!current) throw requestNotFound();
    if (current.status !== "Pending") {
      throw new ApiError(409, "already_decided", `This request was already ${current.status.toLowerCase()}.`);
    }
    const status = decision === "approve" ? "Approved" : "Rejected";
    const [row] = await tx
      .update(resourceAccessRequests)
      .set({ status, decisionNote: note, decidedBy: adminId, decidedAt: new Date(), updatedAt: new Date() })
      .where(eq(resourceAccessRequests.id, requestId))
      .returning({ id: resourceAccessRequests.id, status: resourceAccessRequests.status });
    await audit(tx, adminId, `resource_access.${decision === "approve" ? "approved" : "rejected"}`, "resource", current.resourceId);
    await notifyTrader(
      tx,
      current.accountId,
      current.resourceId,
      decision === "approve" ? `Access granted: ${current.title}` : `Access declined: ${current.title}`,
      note,
    );
    return row!;
  });
  if (updated.status !== "Approved") return { ...updated, emailed: false, email_error: null };
  const delivery = await deliverResource(database, requestId, note).catch((error: unknown) => {
    logger.error("Resource access email failed", { requestId, error: errorMessage(error) });
    return { emailed: false, email_error: "Sending failed." };
  });
  return { ...updated, ...delivery };
}

/** Sends an approved request's resource again, optionally to a corrected address. */
export async function resendAccessEmail(database: Database, adminId: string, requestId: string, body: unknown) {
  if (!isUuid(requestId)) throw requestNotFound();
  const { email } = parse(resendSchema, body, "invalid_resend");
  const [current] = await database
    .select({ status: resourceAccessRequests.status, resourceId: resourceAccessRequests.resourceId, note: resourceAccessRequests.decisionNote })
    .from(resourceAccessRequests)
    .where(eq(resourceAccessRequests.id, requestId));
  if (!current) throw requestNotFound();
  if (current.status !== "Approved") {
    throw new ApiError(409, "not_approved", "Only approved requests can be emailed.");
  }
  await transaction(database, async (tx) => {
    if (email) {
      await tx.update(resourceAccessRequests)
        .set({ deliveryEmail: email, updatedAt: new Date() })
        .where(eq(resourceAccessRequests.id, requestId));
    }
    await audit(tx, adminId, "resource_access.emailed", "resource", current.resourceId);
  });
  return { id: requestId, status: current.status, ...(await deliverResource(database, requestId, current.note)) };
}

/** Takes back an approved request: the resource locks again for that trader, who is told. */
export async function revokeAccess(database: Database, adminId: string, requestId: string, body: unknown) {
  if (!isUuid(requestId)) throw requestNotFound();
  const { note } = parse(revokeSchema, body, "invalid_revoke");
  return transaction(database, async (tx) => {
    const [current] = await tx
      .select({
        status: resourceAccessRequests.status,
        accountId: resourceAccessRequests.accountId,
        resourceId: resourceAccessRequests.resourceId,
        title: resources.title,
      })
      .from(resourceAccessRequests)
      .innerJoin(resources, eq(resources.id, resourceAccessRequests.resourceId))
      .where(eq(resourceAccessRequests.id, requestId))
      .for("update", { of: resourceAccessRequests });
    if (!current) throw requestNotFound();
    if (current.status !== "Approved") {
      throw new ApiError(409, "not_approved", "Only approved access can be revoked.");
    }
    const [row] = await tx
      .update(resourceAccessRequests)
      .set({ status: "Revoked", decisionNote: note, decidedBy: adminId, decidedAt: new Date(), updatedAt: new Date() })
      .where(eq(resourceAccessRequests.id, requestId))
      .returning({ id: resourceAccessRequests.id, status: resourceAccessRequests.status });
    await audit(tx, adminId, "resource_access.revoked", "resource", current.resourceId);
    await notifyTrader(tx, current.accountId, current.resourceId, `Access removed: ${current.title}`, note);
    return row!;
  });
}
