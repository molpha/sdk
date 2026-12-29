/** What a relayer follows: a JSON file. Keys, accounts and RPC URLs come from the environment. */
import { readFileSync } from "node:fs";

export interface MirrorConfig {
  /** An EVM chain's number, or the Starknet chain's name, such as `SN_SEPOLIA`. */
  chainId: number | string;
  /** The verifier. */
  address: string;
}

export interface RelayerConfig {
  /** The Molpha program on Solana. */
  programId: string;
  /** Solana's CAIP-2 id, which the sync sources name. */
  chain: string;
  /** Base URL of the gateway. */
  gateway: string;
  mirrors: MirrorConfig[];
}

export function parseConfig(text: string): RelayerConfig {
  const config = JSON.parse(text) as Partial<RelayerConfig>;
  for (const name of ["programId", "chain", "gateway"] as const) {
    if (typeof config[name] !== "string" || config[name] === "") {
      throw new Error(`the configuration has no ${name}`);
    }
  }
  if (!Array.isArray(config.mirrors) || config.mirrors.length === 0) {
    throw new Error("the configuration has no mirrors");
  }
  for (const { chainId, address } of config.mirrors) {
    const evm = typeof chainId === "number" && Number.isSafeInteger(chainId);
    if (!evm && !(typeof chainId === "string" && /^SN_/.test(chainId))) {
      throw new Error(
        `mirror chainId ${JSON.stringify(chainId)} is neither a number nor SN_...`,
      );
    }
    if (!(evm ? /^0x[0-9a-f]{40}$/i : /^0x[0-9a-f]{1,64}$/i).test(address)) {
      throw new Error(`mirror ${chainId} has no valid address`);
    }
  }
  const chains = new Set(config.mirrors.map(({ chainId }) => chainId));
  if (chains.size !== config.mirrors.length) {
    // Their transactions would take each other's nonce.
    throw new Error("the configuration has two mirrors on one chain");
  }
  return config as RelayerConfig;
}

export const readConfig = (file: string): RelayerConfig =>
  parseConfig(readFileSync(file, "utf8"));
