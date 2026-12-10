import type { DatabaseTransaction } from "../../infrastructure/database/transaction.js";
import { chainJobs } from "../../infrastructure/database/schema.js";

export type ChainJobKind =
  | "originate"
  | "process"
  | "split"
  | "combine"
  | "dispatch"
  | "receive"
  | "transfer_ownership"
  | "close"
  | "recall";

/**
 * Queues an operation's on-chain transaction in the operation's own database
 * transaction, so they commit together. Jobs queue even while the chain is off;
 * the worker sends them, in order per lot, once it runs.
 */
export async function enqueueChainJob(
  client: DatabaseTransaction,
  kind: ChainJobKind,
  operationId: string,
  lotIds: string[],
) {
  await client.insert(chainJobs).values({ kind, operationId, lotIds });
}
