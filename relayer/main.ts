#!/usr/bin/env tsx
/**
 * Keeps the Molpha verifiers on other chains in step with the registry on Solana. See README.md.
 *
 *   pnpm relay --config <json> [--check | --watch <seconds>]
 */
import { parseArgs } from "node:util";
import { MolphaGateway } from "../src/gateway/index.js";
import { liveSlots } from "../src/solana/accounts.js";
import { addressBytes, keypairFromSecretKey } from "../src/solana/kit.js";
import { signerFromKeypair } from "../src/wallet.js";
import { readConfig } from "./config.js";
import { evmMirror } from "./evm.js";
import { syncSources } from "./registry.js";
import { SolanaReader } from "./solana.js";
import { starknetMirror } from "./starknet.js";
import { syncMirrors, type Relayer } from "./sync.js";

const secrets: string[] = [];

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

/** An environment variable that no message may repeat. */
function secret(name: string): string {
  const value = env(name);
  secrets.push(value, value.replace(/^0x/, ""));
  return value;
}

/** One line, without any secret. */
const describe = (error: unknown): string => {
  const text = error instanceof Error ? error.message : String(error);
  return secrets
    .reduce((out, value) => out.replaceAll(value, "<redacted>"), text)
    .replace(/\s+/g, " ");
};

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** What this pass and the one before it had to say: `--watch` does not repeat itself. */
let printing = new Set<string>();
let printed = new Set<string>();

const log = (message: string) => {
  printing.add(message);
  if (!printed.has(message)) {
    console.log(`${new Date().toISOString()} ${message}`);
  }
};

async function main(): Promise<void> {
  const { values: args } = parseArgs({
    options: {
      config: { type: "string" },
      check: { type: "boolean", default: false },
      watch: { type: "string" },
      "max-rounds": { type: "string", default: "5" },
    },
  });
  if (!args.config) throw new Error("--config is required");
  const positive = (name: string, value: string) => {
    if (!/^[1-9][0-9]{0,5}$/.test(value)) {
      throw new Error(`--${name} must be a whole number above 0`);
    }
    return Number(value);
  };
  const watch = args.watch ? positive("watch", args.watch) : undefined;
  const maxRounds = positive("max-rounds", args["max-rounds"]);
  const config = readConfig(args.config);

  const solana = new SolanaReader(secret("SOLANA_RPC_URL"), config.programId);
  const mirrors = config.mirrors.map(({ chainId, address }) => {
    const rpcUrl = secret(`RPC_URL_${chainId}`);
    if (typeof chainId === "number") {
      return evmMirror({
        name: `eip155:${chainId}`,
        chainId,
        address,
        rpcUrl,
        ...(args.check ? {} : { privateKey: secret("EVM_PRIVATE_KEY") }),
      });
    }
    return starknetMirror({
      name: `starknet:${chainId}`,
      chainId,
      address,
      rpcUrl,
      ...(args.check
        ? {}
        : {
            account: env("STARKNET_ACCOUNT_ADDRESS"),
            privateKey: secret("STARKNET_PRIVATE_KEY"),
          }),
    });
  });

  const requestRound = args.check
    ? () => Promise.reject(new Error("--check asks for no round"))
    : gatewayRounds(config.gateway, config.programId, solana);

  const relayer: Relayer = {
    programId: addressBytes(solana.program),
    sources: syncSources(config.chain, solana.registryState),
    solana,
    requestRound,
    maxRounds,
    now: Date.now,
    sleep,
    log,
    describe,
  };

  for (;;) {
    printed = printing;
    printing = new Set();
    let failed = true;
    try {
      failed = (await syncMirrors(relayer, mirrors, args.check)).size > 0;
    } catch (error) {
      log(`error: ${describe(error)}`);
    }
    if (watch === undefined) {
      process.exitCode = failed ? 1 : 0;
      return;
    }
    await sleep(watch * 1000);
  }
}

/** Rounds on the subscription of `RELAYER_KEYPAIR`, or of an owner that made it a delegate. */
function gatewayRounds(
  endpoint: string,
  programId: string,
  solana: SolanaReader,
): Relayer["requestRound"] {
  const bytes = JSON.parse(secret("RELAYER_KEYPAIR")) as number[];
  const keypair = keypairFromSecretKey(Uint8Array.from(bytes));
  const consumer = keypair.publicKey.toBase58();
  const selection = async () => {
    const { head } = await solana.read();
    return {
      registryVersion: head.version,
      redundancyBuffer: head.redundancyBuffer,
      nodeCount: head.nodeCount,
      liveSlots: liveSlots(head),
    };
  };
  const gateway = new MolphaGateway(
    endpoint,
    selection,
    signerFromKeypair(keypair),
    {
      defaultSubscriptionOwner:
        process.env.RELAYER_SUBSCRIPTION_OWNER || consumer,
      defaultConsumerAuthority: consumer,
      programId,
    },
  );
  return ({ source, registry, signaturesRequired }) =>
    gateway.requestSignedData({
      source,
      signaturesRequired,
      requireProvider: true,
      context: {
        registryVersion: registry.version,
        redundancyBuffer: registry.redundancyBuffer,
        nodeCount: registry.nodeCount,
        liveSlots: liveSlots(registry),
      },
    });
}

main().catch((error: unknown) => {
  log(`error: ${describe(error)}`);
  process.exitCode = 1;
});
