import { web3 } from "@anchor-lang/core";
import { address } from "@solana/kit";
import { describe, expect, it } from "vitest";
import { u32le } from "../src/core/encoding.js";
import {
  type RegistryView,
  bitmapToIndices,
  resolveSignerKeys,
} from "../src/solana/accounts.js";
import { MOLPHA_PROGRAM_ADDRESS } from "../idl/index.js";
import {
  feedPda,
  gatewayPda,
  memberPda,
  planPda,
  protocolConfigPda,
  providerKeyPda,
  registryPda,
  registryStatePda,
  subscriptionPda,
} from "../src/solana/pdas.js";

const programId = address(MOLPHA_PROGRAM_ADDRESS);
const OWNER = "9K9FknHzW7j8a88yKTrzxKfDrxnV2QLqSR58ETAVdc8P";

/** Slots 0, 1 and 2 set in the 8-byte big-endian word. */
const BITMAP_012 = "0000000000000007";

const node = (i: number) => ({
  memberId: i + 1,
  x: new Uint8Array(32).fill(0x10 + i),
  y: new Uint8Array(32).fill(0x20 + i),
});

const registry: RegistryView = {
  version: 5,
  nodeCount: 3,
  redundancyBuffer: 2,
  minSignatures: 3,
  root: new Uint8Array(32),
  nodes: [node(0), node(1), node(2)],
  graceActiveUntil: 0n,
  activeFrom: 1_700_000_000n,
};


function pdaWith(seeds: Uint8Array[]): string {
  const [pda] = web3.PublicKey.findProgramAddressSync(
    seeds.map((s) => Buffer.from(s)),
    new web3.PublicKey(MOLPHA_PROGRAM_ADDRESS),
  );
  return pda.toBase58();
}

describe("bitmapToIndices", () => {
  it("reads set bits from an 8-byte big-endian word", () => {
    expect(bitmapToIndices(BITMAP_012)).toEqual([0, 1, 2]);
  });
});

describe("resolveSignerKeys", () => {
  it("maps signer bits to the registry snapshot's record keys, ascending", () => {
    expect(resolveSignerKeys({ nodeBitmap: BITMAP_012, providerKeyId: 0 }, registry)).toEqual([
      node(0),
      node(1),
      node(2),
    ]);
  });

  it("skips unset bits", () => {
    const signature = { nodeBitmap: "0000000000000005", providerKeyId: 0 }; // slots 0 and 2
    expect(resolveSignerKeys(signature, registry)).toEqual([node(0), node(2)]);
  });

  it("rejects a signer bit at or beyond node_count", () => {
    const signature = { nodeBitmap: "000000000000000f", providerKeyId: 0 }; // slots 0..3, but node_count == 3
    expect(() => resolveSignerKeys(signature, registry)).toThrow(/InvalidSignersBitmap.*bit 3/);
  });
});

describe("PDA derivations", () => {
  it("protocolConfig / registryState / registry(version)", () => {
    expect(protocolConfigPda(programId)).toBe(pdaWith([Buffer.from("molpha_config")]));
    expect(registryStatePda(programId)).toBe(pdaWith([Buffer.from("molpha_registry")]));
    expect(registryPda(7, programId)).toBe(
      pdaWith([Buffer.from("molpha_registry"), u32le(7)]),
    );
    expect(registryPda(7, programId)).not.toBe(registryStatePda(programId));
  });

  it("member(id) / providerKey(keyId)", () => {
    expect(memberPda(258, programId)).toBe(pdaWith([Buffer.from("molpha_member"), u32le(258)]));
    expect(providerKeyPda(258, programId)).toBe(
      pdaWith([Buffer.from("molpha_provider_key"), u32le(258)]),
    );
    expect(() => memberPda(-1, programId)).toThrow(/u32/);
    expect(() => providerKeyPda(2 ** 32, programId)).toThrow(/u32/);
  });

  it("gateway(authority) / subscription(owner) / plan(type)", () => {
    const ownerBytes = new web3.PublicKey(OWNER).toBytes();
    expect(gatewayPda(OWNER, programId)).toBe(
      pdaWith([Buffer.from("molpha_gateway"), ownerBytes]),
    );
    expect(subscriptionPda(OWNER, programId)).toBe(
      pdaWith([Buffer.from("molpha_subscription"), ownerBytes]),
    );
    expect(planPda(2, programId)).toBe(pdaWith([Buffer.from("molpha_plan"), Uint8Array.of(2)]));
  });

  it("feed(sourceId, signaturesRequired, submitter)", () => {
    const sourceId = new Uint8Array(32).fill(0x11);
    const submitterBytes = new web3.PublicKey(OWNER).toBytes();
    expect(feedPda(sourceId, 3, OWNER, programId)).toBe(
      pdaWith([Buffer.from("molpha_feed"), sourceId, Uint8Array.of(3), submitterBytes]),
    );
    expect(feedPda(sourceId, 3, OWNER, programId)).not.toBe(feedPda(sourceId, 4, OWNER, programId));
    expect(() => feedPda(new Uint8Array(31), 3, OWNER, programId)).toThrow();
    expect(() => feedPda(sourceId, 256, OWNER, programId)).toThrow(/u8/);
  });
});
