import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "../../../infrastructure/database/db.js";
import { audit, transaction } from "../../../infrastructure/database/index.js";
import type { DatabaseTransaction } from "../../../infrastructure/database/transaction.js";
import { resourceAccessRequests, resources, traders } from "../../../infrastructure/database/schema.js";
import { ApiError } from "../../../shared/errors.js";
import { isUuid, parse } from "../../../shared/validation.js";
import { listResources, toResource } from "./insights.service.js";

/**
 * Restricted resources: everyone sees the title, provider and summary; the body
 * and link only reach traders whose access request an admin approved.
 */

export const ACCESS_STATUSES = ["Pending", "Approved", "Rejected"] as const;
/** The most requests the admin queue returns at once. */
const QUEUE_LIMIT = 100;

const requestSchema = z.object({
  reason: z.string().trim().min(10, "Tell the admins why you need it (10 characters or more).").max(500),
});
const decisionSchema = z.object({
  decision: z.enum(["approve", "reject"]),
  note: z.string().trim().max(500).nullable().default(null).transform((value) => value || null),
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
  const restricted = list.filter((item) => item.access === "restricted").map((item) => item.id);
  const statuses = new Map<string, AccessStatus>();
  if (accountId && restricted.length) {
    const rows = await database
      .select({ resourceId: resourceAccessRequests.resourceId, status: resourceAccessRequests.status })
      .from(resourceAccessRequests)
      .where(and(eq(resourceAccessRequests.accountId, accountId), inArray(resourceAccessRequests.resourceId, restricted)));
    for (const row of rows) statuses.set(row.resourceId, row.status as AccessStatus);
  }
  return list.map((item): Resource & { access_status: AccessStatus | null; locked: boolean } => {
    const status = statuses.get(item.id) ?? null;
    const locked = item.access === "restricted" && status !== "Approved";
    return { ...item, ...(locked ? { body: "", link: "" } : {}), access_status: status, locked };
  });
}

/**
 * Asks for access to a restricted, published resource. Asking again while a
 * request is pending or approved changes nothing; after a rejection it reopens.
 */
export async function requestAccess(database: Database, accountId: string, resourceId: string, body: unknown) {
  if (!isUuid(resourceId)) throw notFound();
  const { reason } = parse(requestSchema, body, "invalid_access_request");
  const [resource] = await database
    .select({ access: resources.access, status: resources.status })
    .from(resources)
    .where(eq(resources.id, resourceId));
  if (!resource || resource.status !== "Published") throw notFound();
  if (resource.access !== "restricted") {
    throw new ApiError(409, "resource_open", "This resource is open to everyone; no request is needed.");
  }
  const [row] = await database
    .insert(resourceAccessRequests)
    .values({ resourceId, accountId, reason })
    .onConflictDoUpdate({
      target: [resourceAccessRequests.resourceId, resourceAccessRequests.accountId],
      set: { reason, status: "Pending", decisionNote: null, decidedBy: null, decidedAt: null, updatedAt: new Date() },
      setWhere: eq(resourceAccessRequests.status, "Rejected"),
    })
    .returning({ id: resourceAccessRequests.id, status: resourceAccessRequests.status });
  if (row) return row;
  const [existing] = await database
    .select({ id: resourceAccessRequests.id, status: resourceAccessRequests.status })
    .from(resourceAccessRequests)
    .where(and(eq(resourceAccessRequests.resourceId, resourceId), eq(resourceAccessRequests.accountId, accountId)));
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
  created_at: resourceAccessRequests.createdAt,
  updated_at: resourceAccessRequests.updatedAt,
};

/** The account's own requests, latest change first. */
export async function myAccessRequests(database: Database, accountId: string) {
  return database
    .select(requestFields)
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

/** Tells the trader about the decision; delivered to open event streams on commit. */
async function notifyDecision(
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

/** Approves or rejects a pending request, audits it and notifies the trader. */
export async function decideAccessRequest(database: Database, adminId: string, requestId: string, body: unknown) {
  if (!isUuid(requestId)) throw requestNotFound();
  const { decision, note } = parse(decisionSchema, body, "invalid_decision");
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
    if (current.status !== "Pending") {
      throw new ApiError(409, "already_decided", `This request was already ${current.status.toLowerCase()}.`);
    }
    const status = decision === "approve" ? "Approved" : "Rejected";
    const [updated] = await tx
      .update(resourceAccessRequests)
      .set({ status, decisionNote: note, decidedBy: adminId, decidedAt: new Date(), updatedAt: new Date() })
      .where(eq(resourceAccessRequests.id, requestId))
      .returning({ id: resourceAccessRequests.id, status: resourceAccessRequests.status });
    await audit(tx, adminId, `resource_access.${decision === "approve" ? "approved" : "rejected"}`, "resource", current.resourceId);
    await notifyDecision(
      tx,
      current.accountId,
      current.resourceId,
      decision === "approve" ? `Access granted: ${current.title}` : `Access declined: ${current.title}`,
      note,
    );
    return updated!;
  });
}
