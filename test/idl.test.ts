/**
 * Offline guard for the vendored IDL: the Anchor client must build `submit_attestation` with the SDK's
 * PDAs and arguments, and decode the program's account layouts. It holds for a profile whose program has
 * the layout this SDK speaks, which is `dev`.
 */
import { AnchorProvider, BN, Program, Wallet, web3 } from "@anchor-lang/core";
import { sha256 } from "@noble/hashes/sha2.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { describe, expect, it } from "vitest";
import { MOLPHA_IDL, MOLPHA_PROGRAM_ADDRESS } from "../idl/index.js";
import { MOLPHA_PROGRAM_ID } from "../src/core/constants.js";
import { bytesToHex, hexToBytes, utf8 } from "../src/core/encoding.js";
import type { Attestation } from "../src/core/types.js";
import { buildSubmitAttestationArgs } from "../src/solana/client.js";
import { SYSTEM_PROGRAM_ADDRESS } from "../src/solana/kit.js";
import { feedPda, protocolConfigPda, providerKeyPda, registryPda } from "../src/solana/pdas.js";
import PROVIDER_ACCOUNTS from "./fixtures/provider_accounts.json" with { type: "json" };

/** Anchor discriminator: first 8 bytes of sha256("<namespace>:<name>"). */
const discriminator = (namespace: "global" | "account", name: string): number[] => [
  ...sha256(utf8(`${namespace}:${name}`)).subarray(0, 8),
];
const SUBMIT_ATTESTATION_DISCRIMINATOR = discriminator("global", "submit_attestation");
const REGISTRY_DISCRIMINATOR = discriminator("account", "Registry");
/** Anchor's "not passed" for an optional account; its types do not admit it. */
const NOT_PASSED = null as unknown as string;
/** The discriminators the verifier crate hard-codes for the accounts it reads. */
const VERIFIER_REGISTRY_DISCRIMINATOR = [47, 174, 110, 246, 184, 182, 252, 218];
const VERIFIER_PROVIDER_KEY_DISCRIMINATOR = [36, 40, 148, 211, 6, 127, 190, 71];

const COALITION_KEY = { x: new Uint8Array(32).fill(0x55), y: new Uint8Array(32).fill(0x66) };

const result: Attestation = {
  payload: {
    sourceId: "11".repeat(32),
    value: "22".repeat(32),
    timestamp: 1_700_000_000,
    registryVersion: 7,
    signaturesRequired: 3,
  },
  signature: {
    nodeBitmap: "8000000000000007",
    providerKeyId: 0,
    s: "33".repeat(32),
    commitmentAddr: "44".repeat(20),
  },
  value: "1",
  fresh: true,
};

function offlineProgram() {
  const provider = new AnchorProvider(
    new web3.Connection("http://127.0.0.1:8899"),
    new Wallet(web3.Keypair.generate()),
    { commitment: "confirmed" },
  );
  return { provider, program: new Program(MOLPHA_IDL, provider) };
}

describe("vendored IDL", () => {
  it("targets the expected program", () => {
    expect(MOLPHA_IDL.address).toBe(MOLPHA_PROGRAM_ID);
    expect(MOLPHA_PROGRAM_ADDRESS).toBe(MOLPHA_PROGRAM_ID);
  });
});

describe("vendored IDL (parity / epoch-settlement)", () => {
  it("is the epoch-settlement program IDL (no round-settlement instructions)", () => {
    const names = MOLPHA_IDL.instructions.map((ix) => ix.name);
    expect(names).toEqual(
      expect.arrayContaining(["submit_attestation", "submit_ticket", "finalize_epoch", "slash_offence"]),
    );
    for (const removed of ["settle_subscription_round", "settle_x402_round", "finalize_round", "validate_round"]) {
      expect(names).not.toContain(removed);
    }
    expect(REGISTRY_DISCRIMINATOR).toEqual(VERIFIER_REGISTRY_DISCRIMINATOR);
    expect(discriminator("account", "ProviderKey")).toEqual(VERIFIER_PROVIDER_KEY_DISCRIMINATOR);
  });

  it("exposes the consumer instructions and accounts", () => {
    const { program } = offlineProgram();
    expect(Object.keys(program.methods)).toEqual(
      expect.arrayContaining(["submitAttestation", "subscribe", "extendSubscription"]),
    );
    expect(Object.keys(program.account)).toEqual(
      expect.arrayContaining([
        "registry",
        "registryState",
        "feed",
        "plan",
        "subscription",
        "protocolConfig",
        "member",
        "providerKey",
      ]),
    );
  });

  it("builds submit_attestation with the SDK PDAs and argument layout", async () => {
    const { program, provider } = offlineProgram();
    const submitter = provider.wallet.publicKey;
    const ix = await program.methods
      .submitAttestation!(buildSubmitAttestationArgs(result, COALITION_KEY))
      .accountsPartial({ submitter, providerKey: NOT_PASSED })
      .instruction();

    expect([...ix.data.subarray(0, 8)]).toEqual(SUBMIT_ATTESTATION_DISCRIMINATOR);
    // Attestation { payload: value 32 + source_id 32 + registry_version 4 + signatures_required 1
    //   + timestamp 8, signature: agg_sig_s 32 + commitment 20 + node_bitmap 8 + provider_key_id 4 },
    // raw_value: Option<bytes> = None (1), coalition_key: x 32 + y 32.
    expect(ix.data.length).toBe(8 + (32 + 32 + 4 + 1 + 8) + (32 + 20 + 8 + 4) + 1 + (32 + 32));

    // Field order inside the payload follows the program struct, not the SDK result.
    const body = ix.data.subarray(8);
    expect([...body.subarray(0, 32)]).toEqual([...hexToBytes(result.payload.value)]);
    expect([...body.subarray(32, 64)]).toEqual([...hexToBytes(result.payload.sourceId)]);
    expect(body.readUInt32LE(64)).toBe(result.payload.registryVersion);
    expect(body[68]).toBe(result.payload.signaturesRequired);
    expect(body.readBigUInt64LE(69)).toBe(BigInt(result.payload.timestamp));
    expect([...body.subarray(77, 109)]).toEqual([...hexToBytes(result.signature.s)]);
    expect([...body.subarray(109, 129)]).toEqual([...hexToBytes(result.signature.commitmentAddr)]);
    // Borsh is little-endian, unlike the signed message.
    expect(body.readBigUInt64LE(129)).toBe(0x8000000000000007n);
    expect(body.readUInt32LE(137)).toBe(0);
    expect(body[141]).toBe(0); // raw_value: None
    expect([...body.subarray(142, 174)]).toEqual([...COALITION_KEY.x]);
    expect([...body.subarray(174, 206)]).toEqual([...COALITION_KEY.y]);

    const programId = MOLPHA_PROGRAM_ADDRESS;
    const expectedKeys = [
      submitter.toBase58(),
      registryPda(result.payload.registryVersion, programId),
      programId, // provider_key: not passed
      feedPda(hexToBytes(result.payload.sourceId), result.payload.signaturesRequired, submitter, programId),
      protocolConfigPda(programId),
      SYSTEM_PROGRAM_ADDRESS,
    ];
    expect(ix.keys.map((k) => k.pubkey.toBase58())).toEqual(expectedKeys);
    expect(ix.keys[0]).toMatchObject({ isSigner: true, isWritable: true });
    expect(ix.keys[1]).toMatchObject({ isSigner: false, isWritable: false });
    expect(ix.keys[2]).toMatchObject({ isSigner: false, isWritable: false });
    expect(ix.keys[3]).toMatchObject({ isSigner: false, isWritable: true });
  });

  it("names the provider key in the argument and passes its account in the IDL's position", async () => {
    const { program, provider } = offlineProgram();
    const keyId = 0x01020304;
    const signed = { ...result, signature: { ...result.signature, providerKeyId: keyId } };
    const providerKey = providerKeyPda(keyId, MOLPHA_PROGRAM_ADDRESS);
    const ix = await program.methods
      .submitAttestation!(buildSubmitAttestationArgs(signed, COALITION_KEY))
      .accountsPartial({ submitter: provider.wallet.publicKey, providerKey })
      .instruction();
    expect(ix.data.subarray(8).readUInt32LE(137)).toBe(keyId);
    expect(ix.keys).toHaveLength(6);
    expect(ix.keys[2]!.pubkey.toBase58()).toBe(providerKey);
    expect(ix.keys[2]).toMatchObject({ isSigner: false, isWritable: false });
  });

  it("encodes raw_value as Some(bytes) for hashed values", async () => {
    const { program, provider } = offlineProgram();
    const rawValue = new Uint8Array(40).fill(0xab);
    const hashedResult = {
      ...result,
      payload: {
        ...result.payload,
        value: Buffer.from(keccak_256(rawValue)).toString("hex"),
      },
    };
    const ix = await program.methods
      .submitAttestation!(buildSubmitAttestationArgs(hashedResult, COALITION_KEY, rawValue))
      .accountsPartial({ submitter: provider.wallet.publicKey, providerKey: NOT_PASSED })
      .instruction();
    const body = ix.data.subarray(8);
    expect(body[141]).toBe(1); // Some
    expect(body.readUInt32LE(142)).toBe(40);
    expect([...body.subarray(146, 186)]).toEqual([...rawValue]);
    expect(ix.data.length).toBe(8 + 141 + 1 + 4 + 40 + 64);
  });

  it("encodes and validates submit_attestation raw_value", async () => {
    const { program, provider } = offlineProgram();
    const rawValue = new TextEncoder().encode("a value longer than the signed word");
    const hashedResult = {
      ...result,
      payload: {
        ...result.payload,
        value: Buffer.from(keccak_256(rawValue)).toString("hex"),
      },
    };
    const args = buildSubmitAttestationArgs(hashedResult, COALITION_KEY, rawValue);
    const ix = await program.methods
      .submitAttestation!(args)
      .accountsPartial({ submitter: provider.wallet.publicKey, providerKey: NOT_PASSED })
      .instruction();

    // Some(raw_value): option tag + u32 vector length + bytes.
    expect(ix.data.length).toBe(8 + 141 + 1 + 4 + rawValue.length + 64);
    expect(() => buildSubmitAttestationArgs(result, COALITION_KEY, rawValue)).toThrow(/digest does not match/);
    expect(() => buildSubmitAttestationArgs(hashedResult, COALITION_KEY, new Uint8Array(257))).toThrow(/256/);
  });

  it("uses an empty keccak256 preimage from valuePreimage 0x", () => {
    const emptyHash = Buffer.from(keccak_256(new Uint8Array(0))).toString("hex");
    const hashedResult: Attestation = {
      ...result,
      payload: { ...result.payload, value: emptyHash },
      valuePreimage: "0x",
    };
    const args = buildSubmitAttestationArgs(hashedResult, COALITION_KEY);
    expect(args.rawValue).not.toBeNull();
    expect(args.rawValue).toHaveLength(0);
    expect(
      bytesToHex(keccak_256(args.rawValue!)),
    ).toBe(bytesToHex(hexToBytes(emptyHash)));

    const { program } = offlineProgram();
    const encoded = program.coder.instruction.encode("submitAttestation", {
      args,
    });
    expect(encoded[8 + 141]).toBe(1); // Option::Some for zero-length raw_value
    expect(encoded.readUInt32LE(8 + 142)).toBe(0);
    expect(encoded.length).toBe(8 + 141 + 1 + 4 + 0 + 64);
  });

  it("decodes a Registry the program built", () => {
    const { program } = offlineProgram();
    // Real bytes: three nodes (`provider_accounts.json`).
    const fixture = PROVIDER_ACCOUNTS.registries[0]!;
    const data = Buffer.from(fixture.data, "hex");
    expect(Array.from(data.subarray(0, 8))).toEqual(REGISTRY_DISCRIMINATOR);
    const registry = program.coder.accounts.decode("registry", data);
    expect(registry.version).toBe(fixture.version);
    expect(registry.nodeCount).toBe(3);
    expect(registry.nodes).toHaveLength(64);
    // Always the full table: 64 bytes of header, 68 per record.
    expect(data.length).toBe(64 + 64 * 68);
  });

  it("decodes RegistryState", () => {
    const { program } = offlineProgram();
    const fixture = PROVIDER_ACCOUNTS.registry_state;
    const state = program.coder.accounts.decode(
      "registryState",
      Buffer.from(fixture.data, "hex"),
    );
    expect(state.currentVersion).toBe(fixture.current_version);
    expect(state.nextMemberId).toBe(fixture.next_member_id);
    expect(state.nextProviderKeyId).toBe(fixture.next_provider_key_id);
    expect(state.providerLogSeq).toBe(fixture.provider_log_seq);
    expect(Buffer.from(state.root).toString("hex")).toBe(fixture.root);
  });

  it("declares submit_attestation with an optional provider key and no node accounts", () => {
    const ix = MOLPHA_IDL.instructions.find((i) => i.name === "submit_attestation")!;
    expect(ix.accounts.map((a) => a.name)).toEqual([
      "submitter",
      "registry",
      "provider_key",
      "feed",
      "protocol_config",
      "system_program",
    ]);
    expect(ix.accounts.filter((a) => "optional" in a && a.optional).map((a) => a.name)).toEqual([
      "provider_key",
    ]);
  });

  it("decodes the Feed layout", () => {
    const { program } = offlineProgram();
    const submitter = web3.Keypair.generate().publicKey;
    const body = Buffer.concat([
      Buffer.alloc(32, 0x11), // source_id
      Buffer.alloc(32, 0x22), // value
      Buffer.from([1]), // value_kind = Hash
      submitter.toBuffer(),
      (() => {
        const b = Buffer.alloc(8);
        b.writeBigUInt64LE(1_700_000_123n);
        return b;
      })(),
      Buffer.from([5]), // signatures_required
      Buffer.from([0x0f, 0, 0, 0, 0, 0, 0, 0x80]), // node_bitmap, u64 LE
      Buffer.from([4, 3, 2, 1]), // provider_key_id, u32 LE
      (() => {
        const b = Buffer.alloc(4);
        b.writeUInt32LE(9);
        return b;
      })(),
      Buffer.from([254]), // bump
    ]);
    const feed = program.coder.accounts.decode(
      "feed",
      Buffer.concat([Buffer.from(discriminator("account", "Feed")), body]),
    );
    expect(Buffer.from(feed.value).toString("hex")).toBe("22".repeat(32));
    expect(feed.valueKind).toEqual({ hash: {} });
    expect((feed.submitter as web3.PublicKey).toBase58()).toBe(submitter.toBase58());
    expect((feed.timestamp as BN).toString()).toBe("1700000123");
    expect(feed.signaturesRequired).toBe(5);
    expect((feed.nodeBitmap as BN).toString(16)).toBe("800000000000000f");
    expect(feed.providerKeyId).toBe(0x01020304);
    expect(feed.registryVersion).toBe(9);
    expect(feed.bump).toBe(254);
  });

  it("has the Subscription / Delegate / ProtocolConfig account shapes", () => {
    const fields = (name: string) =>
      (MOLPHA_IDL.types!.find((t) => t.name === name)!.type as { fields: { name: string }[] }).fields.map(
        (f) => f.name,
      );
    expect(fields("Subscription")).toEqual([
      "owner",
      "plan_type",
      "valid_until",
      "max_rounds",
      "delegate_count",
      "max_delegates",
      "max_signers",
      "bump",
    ]);
    expect(fields("Delegate")).toEqual(["owner", "delegate", "max_data_requests", "bump"]);
    expect(fields("ProtocolConfig")).toEqual(
      expect.arrayContaining(["min_signers", "epoch_len_seconds", "protocol_fee_bps"]),
    );
  });
});
