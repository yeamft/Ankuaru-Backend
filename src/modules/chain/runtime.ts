import {
  createPublicClient,
  createWalletClient,
  defineChain,
  http,
  type Account,
  type PublicClient,
  type WalletClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { ChainConfig } from "./config.js";

/** RPC clients and deployed addresses; `wallet` is null when the API runs without a signer. */
export type ChainRuntime = {
  config: ChainConfig;
  publicClient: PublicClient;
  wallet: { client: WalletClient; account: Account } | null;
};

/**
 * `signer` overrides CHAIN_SIGNER_PRIVATE_KEY: pass a viem account backed by a
 * KMS or a managed signing service (viem's toAccount) so no key sits in memory.
 */
export function createChainRuntime(config: ChainConfig, signer?: Account): ChainRuntime {
  const chain = defineChain({
    id: config.chainId,
    name: `chain-${config.chainId}`,
    nativeCurrency: { name: "Native", symbol: "NATIVE", decimals: 18 },
    rpcUrls: { default: { http: [config.rpcUrl] } },
  });
  const transport = http(config.rpcUrl, { retryCount: 2, timeout: 20_000 });
  const publicClient = createPublicClient({ chain, transport }) as PublicClient;
  const account = signer ?? (config.signerPrivateKey ? privateKeyToAccount(config.signerPrivateKey) : null);
  return {
    config,
    publicClient,
    wallet: account ? { client: createWalletClient({ account, chain, transport }), account } : null,
  };
}
