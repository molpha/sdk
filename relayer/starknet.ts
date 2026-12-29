/** A mirror on Starknet. */
import type { Attestation } from "../src/core/types.js";
import { bytesToHex } from "../src/core/encoding.js";
import {
  buildStarknetVerifierArgs,
  encodeStarknetVerifyCalldata,
} from "../src/starknet/helpers.js";
import type { Mirror } from "./sync.js";
import { whenDue } from "./wait.js";

const felt = (value: number | bigint) => `0x${BigInt(value).toString(16)}`;

/** `Array<ByteArray>` in Cairo's `Serde` form: per item its whole 31-byte words, the rest and its length. */
function byteArrays(items: readonly Uint8Array[]): string[] {
  const word = (bytes: Uint8Array) => `0x${bytesToHex(bytes) || "0"}`;
  return [
    felt(items.length),
    ...items.flatMap((bytes) => {
      const full = Math.floor(bytes.length / 31);
      return [
        felt(full),
        ...Array.from({ length: full }, (_, i) =>
          word(bytes.subarray(i * 31, (i + 1) * 31)),
        ),
        word(bytes.subarray(full * 31)),
        felt(bytes.length % 31),
      ];
    }),
  ];
}

/** Calldata of `sync_nodes` and `sync_providers`: the attestation, then the preimages or entries. */
export function syncCalldata(
  attestation: Attestation,
  items: readonly Uint8Array[],
): string[] {
  const verify = encodeStarknetVerifyCalldata(
    buildStarknetVerifierArgs(attestation, { maxAge: 0 }),
  );
  return [...verify.slice(0, -1), ...byteArrays(items)];
}

const shortString = (hex: string) =>
  Buffer.from(hex.replace(/^0x/, ""), "hex").toString("latin1");

/** Two felts, the low half first, as 32 bytes of hex. */
function u256([low, high]: string[]): string {
  const value = (BigInt(high!) << 128n) | BigInt(low!);
  return `0x${value.toString(16).padStart(64, "0")}`;
}

/**
 * The contract's own reason in a Starknet error, which carries it as felts of ASCII among a trace,
 * else the start of the message.
 */
export function panicReason(message: string): string {
  const names = [...message.matchAll(/0x([0-9a-f]{16,62})\b/gi)]
    .map(([, hex]) => shortString(hex!))
    .filter((text) => /^[A-Z][A-Za-z]+$/.test(text));
  return names[0] ?? message.slice(0, 300);
}

export function starknetMirror(options: {
  name: string;
  /** Such as `SN_SEPOLIA`. */
  chainId: string;
  address: string;
  rpcUrl: string;
  /** Pays for the transactions. Needed only to sync. */
  account?: string;
  privateKey?: string;
}): Mirror {
  const { name, chainId, address, rpcUrl } = options;

  // Loaded on use: it is large, and a relayer without a Starknet mirror does not need it.
  const connect = async () => {
    const starknet = await import("starknet");
    return { starknet, rpc: new starknet.RpcProvider({ nodeUrl: rpcUrl }) };
  };
  const reading = async <T>(read: () => Promise<T>): Promise<T> => {
    try {
      return await read();
    } catch (error) {
      throw new Error(
        panicReason(error instanceof Error ? error.message : String(error)),
        { cause: error },
      );
    }
  };

  const send = async (
    entrypoint: "sync_nodes" | "sync_providers",
    attestation: Attestation,
    items: Uint8Array[],
  ): Promise<string> => {
    const { account: payer, privateKey } = options;
    if (!payer || !privateKey) {
      throw new Error("no Starknet account and private key are set");
    }
    const { starknet, rpc } = await connect();
    const account = new starknet.Account({
      provider: rpc,
      address: payer,
      signer: privateKey,
    });
    const call = {
      contractAddress: address,
      entrypoint,
      calldata: syncCalldata(attestation, items),
    };
    // The fee estimate runs the call, so a sync the contract refuses costs nothing.
    const { resourceBounds } = await whenDue(() =>
      reading(() => account.estimateInvokeFee(call)),
    );
    return reading(async () => {
      const { transaction_hash } = await account.execute(call, {
        resourceBounds,
      });
      const receipt = await rpc.waitForTransaction(transaction_hash);
      if (!receipt.isSuccess()) {
        throw new Error(`${transaction_hash} reverted`);
      }
      return transaction_hash;
    });
  };

  return {
    name,
    read: () =>
      reading(async () => {
        const { rpc } = await connect();
        const actual = shortString(await rpc.getChainId());
        if (actual !== chainId) {
          throw new Error(`the RPC serves chain ${actual}, not ${chainId}`);
        }
        const view = (entrypoint: string, calldata: string[] = []) =>
          rpc.callContract({ contractAddress: address, entrypoint, calldata });
        const [version] = await view("get_registry_version");
        const [root, config, log] = await Promise.all([
          view("get_registry_root", [version!]),
          view("get_mirror_config"),
          view("get_provider_log"),
        ]);
        return {
          programId: u256(config.slice(0, 2)),
          registrySourceId: u256(config.slice(2, 4)),
          providerLogSourceId: u256(config.slice(4, 6)),
          registryVersion: Number(version),
          registryRoot: u256(root),
          logEntries: Number(log[0]),
          logRoot: u256(log.slice(1)),
        };
      }),
    syncNodes: (attestation, preimages) =>
      send("sync_nodes", attestation, preimages),
    syncProviders: (attestation, entries) =>
      send("sync_providers", attestation, entries),
  };
}
