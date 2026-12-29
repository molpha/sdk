/** A mirror on an EVM chain. */
import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  createWalletClient,
  defineChain,
  http,
  parseAbi,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { bytesToHex0x } from "../src/core/encoding.js";
import type { Attestation } from "../src/core/types.js";
import { verifyCodeName } from "../src/core/verifyCodes.js";
import { buildEvmVerifierArgs } from "../src/evm/helpers.js";
import type { Mirror } from "./sync.js";
import { whenDue } from "./wait.js";

const ABI = parseAbi([
  "struct AttestationPayload { bytes32 value; bytes32 sourceId; uint32 registryVersion; uint8 signaturesRequired; uint64 timestamp; }",
  "struct SchnorrSignature { bytes32 signature; address commitment; uint64 nodeBitmap; uint32 providerKeyId; }",
  "struct Attestation { AttestationPayload payload; SchnorrSignature signature; }",
  "function syncNodes(Attestation attestation, bytes[] preimages)",
  "function syncProviders(Attestation attestation, bytes[] entries)",
  "function programId() view returns (bytes32)",
  "function registrySourceId() view returns (bytes32)",
  "function providerLogSourceId() view returns (bytes32)",
  "function getRegistryVersion() view returns (uint256)",
  "function getRegistryRoot(uint256 registryVersion) view returns (bytes32)",
  "function getProviderLog() view returns (uint256 entries, bytes32 root)",
  "error EmptyBatch()",
  "error WrongSource()",
  "error AttestationFromFuture()",
  "error AttestationTooOld()",
  "error WrongVersion()",
  "error RootMismatch()",
  "error MolphaSignatureMissing()",
  "error BelowSyncFloor()",
  "error SignerNotShared()",
  "error AttestationRejected(uint8 code)",
  "error MalformedPreimage()",
  "error VersionNotNext()",
  "error PublishedAtDecreased()",
  "error MinSignaturesTooLow()",
  "error SlotOutOfRange()",
  "error WritesNotOrdered()",
  "error WriteWithoutChange()",
  "error EmptyVersion()",
  "error MalformedEntry()",
  "error KeyIdNotNext()",
  "error EmptyProviderKey()",
  "error EntryWithoutTime()",
  "error KeyNotRevocable()",
  "error MolphaSignerMissing()",
]);

/** The contract's own reason, else viem's one-line message without the request, which holds the URL. */
function reason(error: unknown): string {
  if (!(error instanceof BaseError)) return String(error);
  const revert = error.walk((e) => e instanceof ContractFunctionRevertedError);
  if (revert instanceof ContractFunctionRevertedError && revert.data) {
    const { errorName, args } = revert.data;
    return errorName === "AttestationRejected"
      ? `AttestationRejected(${verifyCodeName(Number(args?.[0])) ?? args?.[0]})`
      : errorName;
  }
  return error.shortMessage;
}

export function evmMirror(options: {
  name: string;
  chainId: number;
  address: string;
  rpcUrl: string;
  /** Pays for the transactions. Needed only to sync. */
  privateKey?: string;
}): Mirror {
  const { name, chainId, rpcUrl } = options;
  const contract = { address: options.address as Hex, abi: ABI } as const;
  const chain = defineChain({
    id: chainId,
    name,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  });
  const transport = http(rpcUrl);
  const client = createPublicClient({ chain, transport });

  const reading = async <T>(read: () => Promise<T>): Promise<T> => {
    try {
      return await read();
    } catch (error) {
      throw new Error(reason(error), { cause: error });
    }
  };

  const send = async (
    functionName: "syncNodes" | "syncProviders",
    attestation: Attestation,
    items: Uint8Array[],
  ): Promise<string> => {
    if (!options.privateKey) throw new Error("no EVM private key is set");
    const account = privateKeyToAccount(
      `0x${options.privateKey.replace(/^0x/, "")}`,
    );
    const args = [
      buildEvmVerifierArgs(attestation, { maxAge: 0 }).attestation,
      items.map((item) => bytesToHex0x(item) as Hex),
    ] as const;
    const { request } = await whenDue(async () => {
      try {
        return await client.simulateContract({
          ...contract,
          functionName,
          args,
          account,
        });
      } catch (error) {
        throw new Error(reason(error), { cause: error });
      }
    });
    return reading(async () => {
      const wallet = createWalletClient({ account, chain, transport });
      const hash = await wallet.writeContract(request);
      const receipt = await client.waitForTransactionReceipt({ hash });
      if (receipt.status !== "success") throw new Error(`${hash} reverted`);
      return hash;
    });
  };

  return {
    name,
    read: () =>
      reading(async () => {
        const actual = await client.getChainId();
        if (actual !== chainId) {
          throw new Error(`the RPC serves chain ${actual}, not ${chainId}`);
        }
        const view = <
          F extends
            | "programId"
            | "registrySourceId"
            | "providerLogSourceId"
            | "getRegistryVersion"
            | "getProviderLog",
        >(
          functionName: F,
        ) => client.readContract({ ...contract, functionName });
        const registryVersion = await view("getRegistryVersion");
        const [
          programId,
          registrySourceId,
          providerLogSourceId,
          log,
          registryRoot,
        ] = await Promise.all([
          view("programId"),
          view("registrySourceId"),
          view("providerLogSourceId"),
          view("getProviderLog"),
          client.readContract({
            ...contract,
            functionName: "getRegistryRoot",
            args: [registryVersion as bigint],
          }),
        ]);
        const [entries, logRoot] = log as readonly [bigint, Hex];
        return {
          programId: programId as Hex,
          registrySourceId: registrySourceId as Hex,
          providerLogSourceId: providerLogSourceId as Hex,
          registryVersion: Number(registryVersion),
          registryRoot,
          logEntries: Number(entries),
          logRoot,
        };
      }),
    syncNodes: (attestation, preimages) =>
      send("syncNodes", attestation, preimages),
    syncProviders: (attestation, entries) =>
      send("syncProviders", attestation, entries),
  };
}
