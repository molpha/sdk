/**
 * The provider counts toward `signaturesRequired`, so a provider round
 * is `signaturesRequired - 1` nodes plus the provider and its committee is drawn with that node
 * quorum. The client-side mirrors of that rule: `nodeQuorum`, the provider-round draw,
 * `eligibleSetSize`, the Solana signer-count check, and the submit of a provider round.
 */
import { Program, Wallet, web3 } from "@anchor-lang/core";
import { describe, expect, it, vi } from "vitest";
import { bytesToHex } from "../src/core/encoding.js";
import {
  bitmapBitSet,
  deriveSelectionBitmap,
  nodeQuorum,
} from "../src/core/selection.js";
import type { Attestation } from "../src/core/types.js";
import { eligibleSetSize } from "../src/gateway/x402.js";
import { assertSignerCount, MolphaSolanaClient } from "../src/solana/client.js";
import { computeCoalitionKey } from "../src/core/coalition.js";
import { MOLPHA_PROGRAM_ADDRESS } from "../idl/index.js";
import { PUBKEYS } from "./fixtures/registry12.js";
import { providerKeyPda, registryPda } from "../src/solana/pdas.js";
import {
  accountInfo,
  nodeBitmap,
  providerKeyAccountBytes,
  registryAccountBytes,
} from "./fixtures/registry-bytes.js";

const bitsOf = (bitmap: Uint8Array): number[] =>
  Array.from({ length: 64 }, (_, bit) => bit).filter((bit) => bitmapBitSet(bitmap, bit));

describe("nodeQuorum", () => {
  it("is one less when the provider signs, from a flag or from the key number", () => {
    expect(nodeQuorum(5, false)).toBe(5);
    expect(nodeQuorum(5, true)).toBe(4);
    expect(nodeQuorum(5, 0)).toBe(5);
    expect(nodeQuorum(5, 1)).toBe(4);
    expect(nodeQuorum(5, 4_294_967_295)).toBe(4);
    expect(nodeQuorum(0, true)).toBe(0); // never negative
  });
});

describe("the provider-round draw", () => {
  const live12 = Array.from({ length: 12 }, (_, i) => i);
  const ts = 1_705_257_421_000;

  it("is the draw of the node quorum, and the committee draw keeps the wire threshold", () => {
    for (let i = 0; i < 32; i++) {
      const source = new Uint8Array(32).fill(i);
      const provider = deriveSelectionBitmap(source, 3, 12, 5, 2, ts, live12, true);
      expect(bytesToHex(provider)).toBe(
        bytesToHex(deriveSelectionBitmap(source, 3, 12, 4, 2, ts, live12)),
      );
      expect(bitsOf(provider)).toHaveLength(6); // 4 + buffer 2
      expect(bitsOf(deriveSelectionBitmap(source, 3, 12, 5, 2, ts, live12))).toHaveLength(7);
    }
  });

  it("is not contained in the committee draw, so a round is judged by its own", () => {
    // 4 nodes, no buffer: the committee of 3 is the complement of one node, the provider round of
    // 2 is sampled directly, and the two disagree for some windows.
    let disagreed = 0;
    for (let window = 0; window < 256; window++) {
      const source = new Uint8Array(32).fill(3);
      const at = window * 1000;
      const committee = bitsOf(deriveSelectionBitmap(source, 1, 4, 3, 0, at));
      const provider = bitsOf(deriveSelectionBitmap(source, 1, 4, 3, 0, at, undefined, true));
      expect(provider).toHaveLength(2);
      if (provider.some((bit) => !committee.includes(bit))) disagreed++;
    }
    expect(disagreed).toBeGreaterThan(0);
  });
});

describe("eligibleSetSize", () => {
  it("fetches from one node fewer in a provider round", () => {
    const reg = { nodeCount: 12, redundancyBuffer: 2 };
    expect(eligibleSetSize(5, reg)).toBe(7);
    expect(eligibleSetSize(5, reg, true)).toBe(6);
    expect(eligibleSetSize(5, reg, true)).toBe(eligibleSetSize(4, reg));
    // The buffer cannot exceed the live members either way.
    expect(eligibleSetSize(12, reg, true)).toBe(12);
    // `nodeCount` is the gateway's live-node count: five live nodes (six slots, one a hole).
    expect(eligibleSetSize(5, { nodeCount: 5, redundancyBuffer: 2 }, true)).toBe(5);
    expect(eligibleSetSize(4, { nodeCount: 5, redundancyBuffer: 2 })).toBe(5);
  });
});

describe("assertSignerCount", () => {
  const registry = { version: 12, redundancyBuffer: 2, minSignatures: 3 };
  const check = (nodes: number, providerKeyId: number, signaturesRequired: number) => () =>
    assertSignerCount(
      { nodeBitmap: nodeBitmap(...Array.from({ length: nodes }, (_, i) => i)), providerKeyId },
      signaturesRequired,
      registry,
    );

  it("counts the provider toward the threshold", () => {
    expect(check(5, 0, 5)).not.toThrow();
    expect(check(4, 0, 5)).toThrow(/QuorumBelowThreshold/);
    expect(check(4, 3, 5)).not.toThrow();
    expect(check(3, 3, 5)).toThrow(/QuorumBelowThreshold/);
    expect(check(0, 3, 3)).toThrow(/QuorumBelowThreshold/);
  });

  it("bounds the nodes by the node quorum plus the buffer, and the provider rides along", () => {
    // Quorum 5, buffer 2: seven nodes without a provider ...
    expect(check(7, 0, 5)).not.toThrow();
    expect(check(8, 0, 5)).toThrow(/CreditedExceedsSelection/);
    // ... and six nodes with one: (5 - 1) + 2.
    expect(check(6, 3, 5)).not.toThrow();
    expect(check(7, 3, 5)).toThrow(/CreditedExceedsSelection/);
  });

  it("holds the wire threshold, not the node quorum, to the version's min_signatures, first of all", () => {
    expect(check(2, 3, 3)).not.toThrow();
    expect(check(2, 0, 2)).toThrow(/SignaturesBelowMinSigners/);
    expect(check(0, 0, 2)).toThrow(/SignaturesBelowMinSigners/);
  });
});

describe("MolphaSolanaClient.submitAttestation of a provider round", () => {
  const KEY_ID = 3;
  const START = 1_705_257_000n;
  const registryBytes = registryAccountBytes({
    version: 12,
    redundancyBuffer: 2,
    minSignatures: 3,
    nodes: Array.from({ length: 10 }, (_, i) => ({ memberId: i + 1, ...PUBKEYS[i]! })),
  });
  /** Provider 11's key 3, active for 1000 seconds. */
  const key = { keyId: KEY_ID, memberId: 11, ...PUBKEYS[10]!, activeFrom: START, revokedAt: START + 1000n };

  function harness(keyBytes: Buffer | null = providerKeyAccountBytes(key)) {
    const client = MolphaSolanaClient.create({
      connection: new web3.Connection("http://127.0.0.1:8899"),
      wallet: new Wallet(web3.Keypair.generate()),
    });
    const program = (client as unknown as { program: Program }).program as unknown as {
      methods: unknown;
      provider: { connection: { getAccountInfo: unknown } };
    };
    const reads: string[] = [];
    program.provider.connection.getAccountInfo = vi.fn(async (address: web3.PublicKey) => {
      reads.push(address.toBase58());
      const isRegistry = address.toBase58() === registryPda(12, MOLPHA_PROGRAM_ADDRESS);
      const data = isRegistry ? registryBytes : keyBytes;
      return data && accountInfo(data, MOLPHA_PROGRAM_ADDRESS);
    });
    const captured: { args?: any; accounts?: any; remaining?: web3.AccountMeta[] } = {};
    const rpc = vi.fn(async () => "sig");
    program.methods = {
      submitAttestation: (args: unknown) => {
        captured.args = args;
        const builder = {
          accountsPartial: (accounts: unknown) => ((captured.accounts = accounts), builder),
          remainingAccounts: (remaining: web3.AccountMeta[]) => ((captured.remaining = remaining), builder),
          preInstructions: () => builder,
          rpc,
        };
        return builder;
      },
    };
    return { client, captured, rpc, reads };
  }

  const attestation = (
    nodes: number[],
    { providerKeyId = KEY_ID, seconds = START + 421n } = {},
  ): Attestation => ({
    payload: {
      sourceId: "41b87cd1b00231a5caebdfbc3e352d92bb0ec116335cc3544278a4bac95071a7",
      value: "12cd90a4cd4351a26f2bd02583d791ae1b1a3285853a3315e718db8d7b85a62d",
      timestamp: Number(seconds) * 1000,
      registryVersion: 12,
      signaturesRequired: 5,
    },
    signature: {
      nodeBitmap: nodeBitmap(...nodes),
      providerKeyId,
      s: "7fa5af9ccdd0e0a57b3c6741738e212f4bb9b0449b7b5be3e1c0b0875ea718b8",
      commitmentAddr: "5e69c8b56f51dfc5cd98e9f79b4a3c8b6ef02943",
    },
    value: "1",
    fresh: true,
  });

  it("accepts four nodes and the provider for a quorum of five, summing the provider's key", async () => {
    const { client, captured, rpc } = harness();
    await client.submitAttestation(attestation([0, 1, 2, 3]));
    expect(rpc).toHaveBeenCalledOnce();
    expect(captured.remaining).toBeUndefined();
    expect(captured.accounts.providerKey).toBe(providerKeyPda(KEY_ID, MOLPHA_PROGRAM_ADDRESS));
    expect(captured.args.attestation.signature.providerKeyId).toBe(KEY_ID);
    const expected = computeCoalitionKey([0, 1, 2, 3, 10].map((i) => PUBKEYS[i]!));
    expect(Uint8Array.from(captured.args.coalitionKey.x)).toEqual(expected.x);
    expect(Uint8Array.from(captured.args.coalitionKey.y)).toEqual(expected.y);
  });

  it("keeps the coalition keys of the same nodes with and without the provider apart", async () => {
    const { client, captured } = harness();
    await client.submitAttestation(attestation([0, 1, 2, 3, 4]));
    const withProvider = captured.args.coalitionKey;
    await client.submitAttestation(attestation([0, 1, 2, 3, 4], { providerKeyId: 0 }));
    expect(captured.accounts.providerKey).toBeNull();
    expect(captured.args.coalitionKey).not.toEqual(withProvider);
    expect(Uint8Array.from(captured.args.coalitionKey.x)).toEqual(
      computeCoalitionKey([0, 1, 2, 3, 4].map((i) => PUBKEYS[i]!)).x,
    );
  });

  it("reads the provider key once for many submits, and not at all for a committee round", async () => {
    const { client, reads } = harness();
    await client.submitAttestation(attestation([0, 1, 2, 3, 4], { providerKeyId: 0 }));
    expect(reads).toEqual([registryPda(12, MOLPHA_PROGRAM_ADDRESS)]);
    for (let i = 0; i < 3; i++) await client.submitAttestation(attestation([0, 1, 2, 3]));
    expect(reads.slice(1)).toEqual([providerKeyPda(KEY_ID, MOLPHA_PROGRAM_ADDRESS)]);
  });

  it("refuses a round the key could not sign for, and a missing key, before sending", async () => {
    const { client, rpc } = harness();
    const submit = (seconds: bigint) => client.submitAttestation(attestation([0, 1, 2, 3], { seconds }));
    await expect(submit(START - 1n)).rejects.toThrow(/ProviderKeyNotActive/);
    await expect(submit(START + 1000n)).rejects.toThrow(/ProviderKeyRevoked/);
    const absent = harness(null);
    await expect(absent.client.submitAttestation(attestation([0, 1, 2, 3]))).rejects.toThrow(
      /UnknownProviderKey/,
    );
    expect(rpc).not.toHaveBeenCalled();
    expect(absent.rpc).not.toHaveBeenCalled();
    await submit(START);
    await submit(START + 999n);
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it("refuses three nodes and the provider before sending", async () => {
    const { client, rpc } = harness();
    await expect(client.submitAttestation(attestation([0, 1, 2]))).rejects.toThrow(/QuorumBelowThreshold/);
    expect(rpc).not.toHaveBeenCalled();
  });
});
