import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { Pool } from "pg";
import { BaseError, type Hex } from "viem";
import type { Database } from "../../infrastructure/database/db.js";
import { transaction } from "../../infrastructure/database/transaction.js";
import { chainJobs, lotEvents, lots } from "../../infrastructure/database/schema.js";
import { accessAbi, attestationAbi, custodyAbi, recallsAbi } from "./abi.js";
import {
  accountRef,
  digestToBytes32,
  eventTypeIndex,
  locationRef,
  lotChainId,
  lotMetadataHash,
  managedAddressOf,
  sha256Bytes32,
  unixSeconds,
} from "./identifiers.js";
import type { ChainRuntime } from "./runtime.js";
import { logger } from "../../shared/logger.js";

/** One instance sends at a time, so the signer's nonces never collide. */
const WORKER_LOCK = 0x616e6b75; // "anku"
const MAX_ATTEMPTS = 8;
const BATCH_SIZE = 20;
/** A submitted transaction with no receipt after this long is checked and, if needed, sent again. */
const STALE_SUBMISSION_MS = 10 * 60_000;
const RECEIPT_TIMEOUT_MS = 120_000;

type Job = typeof chainJobs.$inferSelect;
type Wallet = NonNullable<ChainRuntime["wallet"]>;
type Loaded = Awaited<ReturnType<ChainWorker["load"]>>;

const backoffMs = (attempts: number) => Math.min(30_000 * 2 ** attempts, 3_600_000);

function errorMessage(error: unknown): string {
  const message = error instanceof BaseError ? error.shortMessage : error instanceof Error ? error.message : String(error);
  return message.slice(0, 1000);
}

/**
 * Sends queued chain jobs every `intervalMs`. Returns a stop function.
 * Requires a signer; without one, jobs stay queued.
 */
export function startChainWorker(pool: Pool, database: Database, runtime: ChainRuntime, intervalMs = 5_000) {
  if (!runtime.wallet) throw new Error("The chain worker needs a signer (CHAIN_SIGNER_PRIVATE_KEY or a KMS account).");
  const worker = new ChainWorker(database, runtime, runtime.wallet);
  let running = false;
  let stopped = false;

  const tick = async () => {
    if (running || stopped) return;
    running = true;
    const connection = await pool.connect().catch(() => null);
    try {
      if (!connection) return;
      const { rows } = await connection.query<{ locked: boolean }>("select pg_try_advisory_lock($1) as locked", [WORKER_LOCK]);
      if (!rows[0]?.locked) return;
      try {
        await worker.drain(() => stopped);
      } finally {
        await connection.query("select pg_advisory_unlock($1)", [WORKER_LOCK]);
      }
    } catch (error) {
      logger.error("Chain worker tick failed", { error: errorMessage(error) });
    } finally {
      connection?.release();
      running = false;
    }
  };

  const timer = setInterval(() => void tick(), intervalMs);
  timer.unref();
  void tick();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

class ChainWorker {
  constructor(
    private database: Database,
    private runtime: ChainRuntime,
    private wallet: Wallet,
  ) {}

  private get contracts() {
    return this.runtime.config.contracts;
  }

  /** Processes ready jobs until none are left (or `stopped`). */
  async drain(stopped: () => boolean) {
    for (let round = 0; round < 10 && !stopped(); round++) {
      const jobs = await this.readyJobs();
      if (!jobs.length) return;
      for (const job of jobs) {
        if (stopped()) return;
        await this.process(job);
      }
    }
  }

  /** Due jobs with no earlier unconfirmed job touching any of the same lots: each lot's history goes on-chain in order. */
  private async readyJobs(): Promise<Job[]> {
    return this.database.select().from(chainJobs).where(and(
      sql`${chainJobs.status} in ('pending', 'submitted')`,
      sql`${chainJobs.nextAttemptAt} <= now()`,
      sql`not exists (select 1 from chain_jobs earlier where earlier.id < ${chainJobs.id}
            and earlier.status <> 'confirmed' and earlier.lot_ids && ${chainJobs.lotIds})`,
    )).orderBy(chainJobs.id).limit(BATCH_SIZE);
  }

  private async process(job: Job) {
    try {
      if (job.status === "submitted" && job.txHash) {
        const settled = await this.settleSubmitted(job, job.txHash as Hex);
        if (settled) return;
      }
      const context = await this.load(job);
      if (await this.alreadyOnChain(job, context)) {
        await this.confirm(job, null);
        return;
      }
      const hash = await this.send(job, context);
      await this.database.update(chainJobs)
        .set({ status: "submitted", txHash: hash, lastError: null, updatedAt: new Date() })
        .where(eq(chainJobs.id, job.id));
      await this.awaitReceipt(job, hash);
    } catch (error) {
      await this.fail(job, error);
    }
  }

  /** True once a submitted job is confirmed, reset or failed; false to send it again. */
  private async settleSubmitted(job: Job, hash: Hex): Promise<boolean> {
    const receipt = await this.runtime.publicClient.getTransactionReceipt({ hash }).catch(() => null);
    if (receipt) {
      await this.awaitReceipt(job, hash);
      return true;
    }
    if (Date.now() - job.updatedAt.getTime() < STALE_SUBMISSION_MS) {
      // Still in the mempool; look again later.
      await this.database.update(chainJobs)
        .set({ nextAttemptAt: new Date(Date.now() + 30_000) }).where(eq(chainJobs.id, job.id));
      return true;
    }
    // Dropped: send again. alreadyOnChain() stops a duplicate if it did land after all.
    return false;
  }

  private async awaitReceipt(job: Job, hash: Hex) {
    const receipt = await this.runtime.publicClient.waitForTransactionReceipt({
      hash,
      confirmations: this.runtime.config.confirmations,
      timeout: RECEIPT_TIMEOUT_MS,
    }).catch((error: unknown) => {
      // Not mined in time: leave it submitted; the next tick checks again.
      logger.warn("Chain job has no receipt yet", { jobId: job.id, hash, error: errorMessage(error) });
      return null;
    });
    if (!receipt) {
      await this.database.update(chainJobs)
        .set({ nextAttemptAt: new Date(Date.now() + 30_000) }).where(eq(chainJobs.id, job.id));
      return;
    }
    if (receipt.status !== "success") throw new Error(`Transaction ${hash} reverted`);
    await this.confirm(job, hash);
  }

  /** The operation's events (inputs first, as the job lists its lots) and the lots' fixed facts. */
  private async load(job: Job) {
    const events = await this.database.select().from(lotEvents)
      .where(eq(lotEvents.operationId, job.operationId))
      .orderBy(
        sql`array_position(array[${sql.join(job.lotIds.map((id) => sql`${id}`), sql`, `)}]::uuid[], ${lotEvents.lotId})`,
        asc(lotEvents.sequence),
      );
    if (!events.length) throw new Error(`Operation ${job.operationId} has no events`);
    const rows = await this.database.select().from(lots).where(inArray(lots.id, job.lotIds));
    return { events, lots: new Map(rows.map((row) => [row.id, row])) };
  }

  private attested(eventHash: string) {
    return this.runtime.publicClient.readContract({
      address: this.contracts.attestation, abi: attestationAbi, functionName: "isAttested", args: [digestToBytes32(eventHash)],
    });
  }

  /** Idempotency: an operation whose every event is already attested is confirmed without a new transaction. */
  private async alreadyOnChain(_job: Job, { events }: Loaded) {
    for (const event of events) if (!(await this.attested(event.eventHash))) return false;
    return true;
  }

  private metadataHash(lot: typeof lots.$inferSelect) {
    return lotMetadataHash({
      id: lot.id,
      code: lot.code,
      trace_code: lot.traceCode,
      commodity: lot.commodity,
      product_id: lot.productId,
      crop_year: lot.cropYear,
      origin_farmer_id: lot.originFarmerId,
      origin_region: lot.originRegion,
      origin_zone: lot.originZone,
      origin_woreda: lot.originWoreda,
      origin_kebele: lot.originKebele,
      origin_geohash: lot.originGeohash,
      originated_by: lot.originatedBy,
    });
  }

  private async write(address: `0x${string}`, abi: readonly unknown[], functionName: string, args: readonly unknown[]): Promise<Hex> {
    const { request } = await this.runtime.publicClient.simulateContract({
      account: this.wallet.account, address, abi, functionName, args,
    } as Parameters<ChainRuntime["publicClient"]["simulateContract"]>[0]);
    return this.wallet.client.writeContract(request as Parameters<Wallet["client"]["writeContract"]>[0]);
  }

  private async send(job: Job, { events, lots: lotRows }: Loaded): Promise<Hex> {
    const custody = this.contracts.custody;
    const [first] = events;
    const lotId = lotChainId(first.lotId);
    const at = unixSeconds(first.occurredAt);
    const where = locationRef(first.geohash);
    const detail = (key: string) => (first.details as Record<string, unknown>)[key];

    switch (job.kind) {
      case "originate": {
        const lot = lotRows.get(first.lotId)!;
        const originator = await this.ensureManaged(lot.originFarmerId ?? lot.originatedBy);
        await this.ensureRole("MANUFACTURER_ROLE", originator);
        const holder = await this.ensureManaged(first.ownerId);
        return this.write(custody, custodyAbi, "originateLot", [
          lotId, originator, holder, this.metadataHash(lot), eventTypeIndex(first.eventType),
          digestToBytes32(first.eventHash), at, where,
        ]);
      }
      case "process":
      case "split":
      case "combine": {
        const role = (event: (typeof events)[number]) => (event.details as Record<string, unknown>).role;
        const inputs = events.filter((event) => role(event) === "input");
        const outputs = events.filter((event) => role(event) === "output");
        return this.write(custody, custodyAbi, "deriveLots", [{
          eventType: eventTypeIndex(first.eventType),
          parentLotIds: inputs.map((event) => lotChainId(event.lotId)),
          parentEventHashes: inputs.map((event) => digestToBytes32(event.eventHash)),
          childLotIds: outputs.map((event) => lotChainId(event.lotId)),
          childMetadataHashes: outputs.map((event) => this.metadataHash(lotRows.get(event.lotId)!)),
          childEventHashes: outputs.map((event) => digestToBytes32(event.eventHash)),
          occurredAt: at,
          locationRef: where,
        }]);
      }
      case "dispatch": {
        const to = await this.ensureManaged(String(detail("receiver_id")));
        return this.write(custody, custodyAbi, "dispatch", [lotId, to, Boolean(detail("sale")), digestToBytes32(first.eventHash), at, where]);
      }
      case "receive":
        return this.write(custody, custodyAbi, "confirmReceipt", [lotId, digestToBytes32(first.eventHash), at, where]);
      case "transfer_ownership": {
        const newOwner = await this.ensureManaged(first.ownerId);
        return this.write(custody, custodyAbi, "transferOwnership", [lotId, newOwner, digestToBytes32(first.eventHash), at]);
      }
      case "close":
        return this.write(custody, custodyAbi, "close", [lotId, detail("reason") === "destroyed", digestToBytes32(first.eventHash), at]);
      case "recall": {
        // One transaction per recalled lot; ones already attested (a resend after a crash) are skipped.
        let last: Hex | null = null;
        for (const event of events) {
          if (await this.attested(event.eventHash)) continue;
          if (last) await this.mined(last);
          const reason = String((event.details as Record<string, unknown>).reason ?? "");
          last = await this.write(this.contracts.recalls, recallsAbi, "recall", [
            lotChainId(event.lotId), sha256Bytes32(reason), digestToBytes32(event.eventHash), unixSeconds(event.occurredAt),
          ]);
        }
        if (!last) throw new Error("Recall has nothing left to send");
        return last;
      }
      default:
        throw new Error(`Unknown chain job kind ${job.kind}`);
    }
  }

  /** Registers the account's keyless managed address on first use. */
  private async ensureManaged(accountId: string) {
    const address = managedAddressOf(accountId);
    const managed = await this.runtime.publicClient.readContract({
      address: this.contracts.access, abi: accessAbi, functionName: "isManaged", args: [address],
    });
    if (!managed) {
      const { request } = await this.runtime.publicClient.simulateContract({
        account: this.wallet.account, address: this.contracts.access, abi: accessAbi,
        functionName: "registerManagedAccount", args: [accountRef(accountId)],
      });
      await this.mined(await this.wallet.client.writeContract(request));
    }
    return address;
  }

  private async ensureRole(roleName: "MANUFACTURER_ROLE", holder: `0x${string}`) {
    const read = this.runtime.publicClient;
    const role = await read.readContract({ address: this.contracts.access, abi: accessAbi, functionName: roleName });
    const held = await read.readContract({
      address: this.contracts.access, abi: accessAbi, functionName: "hasRole", args: [role, holder],
    });
    if (held) return;
    const { request } = await read.simulateContract({
      account: this.wallet.account, address: this.contracts.access, abi: accessAbi,
      functionName: "grantRole", args: [role, holder],
    });
    await this.mined(await this.wallet.client.writeContract(request));
  }

  /** Waits for a setup transaction; the main one must not be sent before it is in. */
  private async mined(hash: Hex) {
    const receipt = await this.runtime.publicClient.waitForTransactionReceipt({ hash, timeout: RECEIPT_TIMEOUT_MS });
    if (receipt.status !== "success") throw new Error(`Setup transaction ${hash} reverted`);
  }

  private async confirm(job: Job, txHash: Hex | null) {
    await transaction(this.database, async (client) => {
      await client.update(chainJobs).set({
        status: "confirmed", lastError: null, updatedAt: new Date(), ...(txHash ? { txHash } : {}),
      }).where(eq(chainJobs.id, job.id));
      await client.update(lotEvents).set({ chainStatus: "anchored", ...(txHash ? { chainTxHash: txHash } : {}) })
        .where(eq(lotEvents.operationId, job.operationId));
      // Lots this operation created are now registered on-chain.
      const created = await client.select({ lotId: lotEvents.lotId }).from(lotEvents)
        .where(and(eq(lotEvents.operationId, job.operationId), eq(lotEvents.sequence, 1)));
      for (const { lotId } of created) {
        await client.update(lots).set({ chainLotId: lotChainId(lotId), updatedAt: new Date() }).where(eq(lots.id, lotId));
      }
    });
  }

  private async fail(job: Job, error: unknown) {
    const attempts = job.attempts + 1;
    const message = errorMessage(error);
    const failed = attempts >= MAX_ATTEMPTS;
    logger.error("Chain job attempt failed", { jobId: job.id, kind: job.kind, attempts, error: message });
    await transaction(this.database, async (client) => {
      await client.update(chainJobs).set({
        status: failed ? "failed" : "pending",
        attempts,
        lastError: message,
        nextAttemptAt: new Date(Date.now() + backoffMs(attempts)),
        updatedAt: new Date(),
      }).where(eq(chainJobs.id, job.id));
      if (failed) {
        await client.update(lotEvents).set({ chainStatus: "failed" }).where(eq(lotEvents.operationId, job.operationId));
      }
    });
  }
}
