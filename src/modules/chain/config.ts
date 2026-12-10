import { z } from "zod";

export const CONTRACT_NAMES = [
  "access",
  "registry",
  "attestation",
  "recalls",
  "custody",
  "escrow",
  "disputes",
] as const;
export type ContractName = (typeof CONTRACT_NAMES)[number];

export type ChainConfig = {
  rpcUrl: string;
  chainId: number;
  /** Blocks to wait after a transaction is mined before its record counts as anchored. */
  confirmations: number;
  /**
   * The platform signer (OPERATOR, REGISTRAR, RECALLER roles). A raw key is for
   * local and testnet use; in production plug a KMS-backed viem account into
   * createChainRuntime instead. Without one the API verifies but never sends.
   */
  signerPrivateKey?: `0x${string}`;
  contracts: Record<ContractName, `0x${string}`>;
};

const ENV_KEYS: Record<ContractName, string> = {
  access: "CHAIN_ACCESS_ADDRESS",
  registry: "CHAIN_REGISTRY_ADDRESS",
  attestation: "CHAIN_ATTESTATION_ADDRESS",
  recalls: "CHAIN_RECALLS_ADDRESS",
  custody: "CHAIN_CUSTODY_ADDRESS",
  escrow: "CHAIN_ESCROW_ADDRESS",
  disputes: "CHAIN_DISPUTES_ADDRESS",
};

const address = z.string().trim().regex(/^0x[0-9a-fA-F]{40}$/).transform((value) => value as `0x${string}`);

/** Chain settings from the environment, or null when CHAIN_RPC_URL is not set (blockchain off). */
export function loadChainConfig(environment: NodeJS.ProcessEnv): ChainConfig | null {
  const rpcUrl = environment.CHAIN_RPC_URL?.trim();
  if (!rpcUrl) return null;
  if (!z.string().url().safeParse(rpcUrl).success) throw new Error("CHAIN_RPC_URL must be a URL");

  const chainId = Number(environment.CHAIN_ID);
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new Error("CHAIN_ID must be a positive integer (e.g. 80002 for Polygon Amoy)");

  const confirmations = Number(environment.CHAIN_CONFIRMATIONS ?? 2);
  if (!Number.isInteger(confirmations) || confirmations < 1 || confirmations > 64) {
    throw new Error("CHAIN_CONFIRMATIONS must be an integer from 1 to 64");
  }

  const contracts = {} as Record<ContractName, `0x${string}`>;
  for (const name of CONTRACT_NAMES) {
    const parsed = address.safeParse(environment[ENV_KEYS[name]]);
    if (!parsed.success) throw new Error(`${ENV_KEYS[name]} must be the deployed contract address when CHAIN_RPC_URL is set`);
    contracts[name] = parsed.data;
  }

  const key = environment.CHAIN_SIGNER_PRIVATE_KEY?.trim();
  if (key && !/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error("CHAIN_SIGNER_PRIVATE_KEY must be a 0x-prefixed 32-byte hex key");

  return { rpcUrl, chainId, confirmations, contracts, ...(key ? { signerPrivateKey: key as `0x${string}` } : {}) };
}
