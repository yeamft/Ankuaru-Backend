import { randomBytes } from "node:crypto";
import { and, eq, gt, sql } from "drizzle-orm";
import { getAddress, verifyMessage, type Hex } from "viem";
import { z } from "zod";
import type { Database } from "../../../infrastructure/database/db.js";
import { transaction } from "../../../infrastructure/database/transaction.js";
import { accounts, accountSessions, traders, walletNonces } from "../../../infrastructure/database/schema.js";
import { rootCause } from "../../../shared/db-errors.js";
import { ApiError } from "../../../shared/errors.js";
import { parse } from "../../../shared/validation.js";
import type { AuthStore } from "../../auth/index.js";
import { createSession, publicAccount } from "../../auth/services/auth.service.js";
import { managedAddressOf } from "../identifiers.js";
import type { ChainRuntime } from "../runtime.js";

const NONCE_TTL_MS = 10 * 60_000;

const nonceSchema = z.object({
  address: z.string().trim().regex(/^0x[0-9a-fA-F]{40}$/, "address must be a 0x-prefixed wallet address."),
  purpose: z.enum(["link", "sign_in"], { errorMap: () => ({ message: "purpose must be link or sign_in." }) }),
});

const verifySchema = z.object({
  nonce: z.string().regex(/^[A-Za-z0-9]{16,64}$/, "nonce is not valid."),
  signature: z.string().regex(/^0x[0-9a-fA-F]+$/, "signature must be 0x-prefixed hex.").max(20_000),
});

export type WalletOptions = { publicAppUrl: string; runtime: ChainRuntime | null };

/** An EIP-4361 (Sign-In with Ethereum) message; the server keeps it, so it is never parsed back. */
function siweMessage(options: WalletOptions, address: string, nonce: string, purpose: "link" | "sign_in", expiresAt: Date) {
  const url = new URL(options.publicAppUrl);
  const statement = purpose === "link"
    ? "Link this wallet to your Ankuaru account."
    : "Sign in to Ankuaru with this wallet.";
  return [
    `${url.host} wants you to sign in with your Ethereum account:`,
    getAddress(address),
    "",
    statement,
    "",
    `URI: ${url.origin}`,
    "Version: 1",
    `Chain ID: ${options.runtime?.config.chainId ?? 1}`,
    `Nonce: ${nonce}`,
    `Issued At: ${new Date().toISOString()}`,
    `Expiration Time: ${expiresAt.toISOString()}`,
  ].join("\n");
}

/** A message for `address` to sign. Linking needs the signed-in account; sign-in does not. */
export async function createWalletNonce(database: Database, options: WalletOptions, accountId: string | null, body: unknown) {
  const input = parse(nonceSchema, body, "invalid_wallet_request");
  if (input.purpose === "link" && !accountId) throw new ApiError(401, "unauthorized", "Sign in before linking a wallet.");
  const nonce = randomBytes(16).toString("hex");
  const expiresAt = new Date(Date.now() + NONCE_TTL_MS);
  const message = siweMessage(options, input.address, nonce, input.purpose, expiresAt);
  await database.insert(walletNonces).values({
    nonce,
    purpose: input.purpose,
    address: input.address.toLowerCase(),
    accountId: input.purpose === "link" ? accountId : null,
    message,
    expiresAt,
  });
  return { nonce, message, expires_at: expiresAt };
}

/** Smart-contract wallets (ERC-1271) verify through the RPC when one is configured. */
async function signatureValid(options: WalletOptions, address: string, message: string, signature: string) {
  const args = { address: getAddress(address), message, signature: signature as Hex };
  try {
    return options.runtime
      ? await options.runtime.publicClient.verifyMessage(args)
      : await verifyMessage(args);
  } catch {
    return false;
  }
}

/** Consumes the nonce (once, unexpired) and checks the signature. */
async function consumeNonce(database: Database, options: WalletOptions, body: unknown) {
  const input = parse(verifySchema, body, "invalid_wallet_request");
  const [row] = await database.delete(walletNonces)
    .where(and(eq(walletNonces.nonce, input.nonce), gt(walletNonces.expiresAt, sql`now()`)))
    .returning();
  if (!row || !(await signatureValid(options, row.address, row.message, input.signature))) {
    throw new ApiError(400, "invalid_signature", "The signature is invalid or the message expired. Request a new one.");
  }
  return row;
}

export async function unlinkWallet(database: Database, accountId: string) {
  await database.update(accounts)
    .set({ walletAddress: null, walletLinkedAt: null, updatedAt: new Date() })
    .where(eq(accounts.id, accountId));
  return walletStatus(database, accountId);
}

export type SessionOptions = { store: AuthStore; ttlSeconds: number };

/**
 * Checks a signed nonce. A `link` nonce links the wallet to the signed-in
 * account that requested it; a `sign_in` nonce signs in the account the wallet
 * is already linked to (a wallet alone never creates an account).
 */
export async function verifyWallet(
  database: Database,
  options: WalletOptions,
  sessions: SessionOptions,
  sessionAccountId: string | null,
  body: unknown,
) {
  const row = await consumeNonce(database, options, body);
  if (row.purpose === "link") {
    if (!sessionAccountId || row.accountId !== sessionAccountId) {
      throw new ApiError(400, "invalid_signature", "This message was not issued for your account.");
    }
    try {
      await database.update(accounts)
        .set({ walletAddress: row.address, walletLinkedAt: new Date(), updatedAt: new Date() })
        .where(eq(accounts.id, sessionAccountId));
    } catch (error) {
      if (rootCause(error).code === "23505") {
        throw new ApiError(409, "wallet_in_use", "This wallet is linked to another account.");
      }
      throw error;
    }
    return { kind: "linked" as const, wallet: await walletStatus(database, sessionAccountId) };
  }

  const session = createSession(sessions.ttlSeconds);
  const created = await transaction(database, async (client) => {
    // Lock in the same order as suspension: trader, then account.
    const [account] = await client.select({ id: accounts.id }).from(accounts)
      .innerJoin(traders, eq(traders.id, accounts.id))
      .where(and(eq(accounts.walletAddress, row.address), eq(traders.status, "Active")))
      .for("update", { of: traders });
    if (!account) return false;
    await client.insert(accountSessions)
      .values({ tokenHash: session.tokenHash, accountId: account.id, expiresAt: session.expiresAt });
    return true;
  });
  if (!created) {
    throw new ApiError(404, "wallet_not_linked", "No active account uses this wallet. Sign in another way and link it first.");
  }
  const user = await sessions.store.resolveSession(session.tokenHash);
  if (!user) throw new ApiError(403, "account_unavailable", "This account is not active. Contact support.");
  return {
    kind: "signed_in" as const,
    session: {
      user: publicAccount(user),
      access_token: session.token,
      token_type: "Bearer",
      expires_at: session.expiresAt.toISOString(),
    },
  };
}

/** The linked wallet, and the keyless address that holds the account's batches on-chain. */
export async function walletStatus(database: Database, accountId: string) {
  const [row] = await database.select({ wallet: accounts.walletAddress, linkedAt: accounts.walletLinkedAt })
    .from(accounts).where(eq(accounts.id, accountId));
  return {
    wallet_address: row?.wallet ? getAddress(row.wallet) : null,
    wallet_linked_at: row?.linkedAt ?? null,
    managed_address: managedAddressOf(accountId),
  };
}
