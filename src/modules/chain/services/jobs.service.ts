import { and, desc, eq, lt, sql } from "drizzle-orm";
import { formatEther } from "viem";
import type { Database } from "../../../infrastructure/database/db.js";
import { audit } from "../../../infrastructure/database/audit.js";
import { transaction } from "../../../infrastructure/database/transaction.js";
import { chainJobs, lotEvents } from "../../../infrastructure/database/schema.js";
import { ApiError } from "../../../shared/errors.js";
import type { PageRequest } from "../../../shared/pagination.js";
import { oneOf } from "../../../shared/validation.js";
import type { ChainRuntime } from "../runtime.js";

const JOB_STATUSES = ["pending", "submitted", "confirmed", "failed"] as const;

/** Signer, balance and queue counts, for the admin console. */
export async function chainStatus(database: Database, runtime: ChainRuntime | null) {
  const counts = await database.select({ status: chainJobs.status, total: sql<number>`count(*)::int` })
    .from(chainJobs).groupBy(chainJobs.status);
  const queue = Object.fromEntries(JOB_STATUSES.map((status) => [status, counts.find((row) => row.status === status)?.total ?? 0]));
  const [oldest] = await database.select({ createdAt: chainJobs.createdAt }).from(chainJobs)
    .where(sql`${chainJobs.status} in ('pending', 'submitted')`).orderBy(chainJobs.id).limit(1);
  if (!runtime) return { enabled: false, queue, oldest_unconfirmed_at: oldest?.createdAt ?? null };

  const signer = runtime.wallet?.account.address ?? null;
  const [blockNumber, balance] = await Promise.all([
    runtime.publicClient.getBlockNumber().catch(() => null),
    signer ? runtime.publicClient.getBalance({ address: signer }).catch(() => null) : null,
  ]);
  return {
    enabled: true,
    chain_id: runtime.config.chainId,
    rpc_reachable: blockNumber !== null,
    block_number: blockNumber?.toString() ?? null,
    signer_address: signer,
    // Gas money for the operator; anchoring stops when it runs out.
    signer_balance: balance === null ? null : formatEther(balance),
    worker_running: Boolean(runtime.wallet),
    contracts: runtime.config.contracts,
    queue,
    oldest_unconfirmed_at: oldest?.createdAt ?? null,
  };
}

export async function listChainJobs(database: Database, status: unknown, page: PageRequest) {
  const filter = status === undefined ? null : oneOf(status, JOB_STATUSES, "invalid_status");
  const cursor = page.after;
  return database.select({
    id: chainJobs.id,
    kind: chainJobs.kind,
    operation_id: chainJobs.operationId,
    lot_ids: chainJobs.lotIds,
    status: chainJobs.status,
    attempts: chainJobs.attempts,
    next_attempt_at: chainJobs.nextAttemptAt,
    tx_hash: chainJobs.txHash,
    last_error: chainJobs.lastError,
    created_at: chainJobs.createdAt,
    updated_at: chainJobs.updatedAt,
    _k0: sql<string>`${chainJobs.id}::text`,
  }).from(chainJobs).where(and(
    filter ? eq(chainJobs.status, filter) : undefined,
    cursor ? lt(chainJobs.id, Number(cursor[0])) : undefined,
  )).orderBy(desc(chainJobs.id)).limit(page.limit + 1);
}

/** Sends a failed job again now; later jobs on the same lots follow once it confirms. */
export async function retryChainJob(database: Database, actorId: string, jobId: string) {
  if (!/^\d{1,18}$/.test(jobId)) throw new ApiError(400, "invalid_job_id", "Job ID is not valid.");
  return transaction(database, async (client) => {
    const [job] = await client.update(chainJobs).set({
      status: "pending", attempts: 0, nextAttemptAt: new Date(), updatedAt: new Date(),
    }).where(and(eq(chainJobs.id, Number(jobId)), eq(chainJobs.status, "failed")))
      .returning({ id: chainJobs.id, operationId: chainJobs.operationId, status: chainJobs.status });
    if (!job) throw new ApiError(404, "job_not_retryable", "No failed job with this ID.");
    await client.update(lotEvents).set({ chainStatus: "pending" }).where(eq(lotEvents.operationId, job.operationId));
    await audit(client, actorId, "chain_job.retry", "chain_job", String(job.id));
    return job;
  });
}
