/**
 * The account decoders and `resolveSignerKeys` against real account bytes built by the program's own
 * LiteSVM harness (`molpha-solana-program/molpha-tests/tests/provider_account_fixture.rs`, copied
 * verbatim to `fixtures/provider_accounts.json`; the node client and the gateway test their decoders
 * against the same file).
 *
 * The scenario: three nodes, of which the second leaves; the Molpha signer with key 1; provider A
 * holding two keys, B deactivated, and C rotated from key 4 to key 6.
 */
import { AnchorProvider, Program, Wallet, web3 } from "@anchor-lang/core";
import { describe, expect, it } from "vitest";
import { MOLPHA_IDL } from "../idl/index.js";
import { computeCoalitionKey } from "../src/core/coalition.js";
import { bytesToHex, hexToBytes } from "../src/core/encoding.js";
import {
  decodeProviderKeyAccount,
  decodeRegistryAccount,
  liveSlots,
  registrySigner,
  resolveSignerKeys,
} from "../src/solana/accounts.js";
import {
  memberPda,
  providerKeyPda,
  registryPda,
  registryStatePda,
} from "../src/solana/pdas.js";
import FIXTURE from "./fixtures/provider_accounts.json" with { type: "json" };
import { nodeBitmap, providerKeyAccountBytes, registryAccountBytes } from "./fixtures/registry-bytes.js";

const [full, left] = FIXTURE.registries.map((r) => decodeRegistryAccount(hexToBytes(r.data)));
const providerKey = (keyId: number) =>
  decodeProviderKeyAccount(hexToBytes(FIXTURE.provider_keys.find((k) => k.key_id === keyId)!.data));

const coder = new Program(
  MOLPHA_IDL,
  new AnchorProvider(
    new web3.Connection("http://127.0.0.1:8899"),
    new Wallet(web3.Keypair.generate()),
    {},
  ),
).coder.accounts;

describe("accounts the program built", () => {
  it("live at the SDK's PDAs", () => {
    const program = FIXTURE.program_id;
    for (const r of FIXTURE.registries) expect(registryPda(r.version, program)).toBe(r.address);
    for (const k of FIXTURE.provider_keys) expect(providerKeyPda(k.key_id, program)).toBe(k.address);
    for (const m of [...FIXTURE.nodes, ...FIXTURE.providers]) {
      expect(memberPda(m.id, program)).toBe(m.address);
    }
    expect(registryStatePda(program)).toBe(FIXTURE.registry_state.address);
  });

  it("decodes a registry: header, member ids, and the keys the nodes sign with", () => {
    FIXTURE.registries.forEach((fixture, i) => {
      const registry = [full!, left!][i]!;
      expect(registry.version).toBe(fixture.version);
      expect(bytesToHex(registry.root)).toBe(fixture.root);
      expect(registry.nodeCount).toBe(3);
    });
    for (const node of FIXTURE.nodes) {
      const record = full!.nodes[node.index]!;
      expect(record.memberId).toBe(node.id);
      expect(bytesToHex(record.x)).toBe(node.x);
      expect(bytesToHex(record.y)).toBe(node.y);
    }
    expect(liveSlots(full!)).toEqual([0, 1, 2]);
  });

  it("reads the slot of the node that left as a hole, and dates the version it left", () => {
    expect(left!.nodes[1]).toBeNull();
    expect(registrySigner(left!, 1)).toBeUndefined();
    expect(liveSlots(left!)).toEqual([0, 2]);
    expect(left!.nodes[2]).toEqual(full!.nodes[2]);
    // The superseded version ends one grace period after its successor starts; the current one is open.
    expect(full!.graceActiveUntil).toBeGreaterThan(left!.activeFrom);
    expect(left!.graceActiveUntil).toBe(0n);
  });

  it("agrees with Anchor's decoder over the program's IDL", () => {
    for (const { data } of FIXTURE.registries) {
      const ours = decodeRegistryAccount(hexToBytes(data));
      const anchor = coder.decode("registry", Buffer.from(data, "hex"));
      expect(ours).toMatchObject({
        version: anchor.version,
        nodeCount: anchor.nodeCount,
        redundancyBuffer: anchor.redundancyBuffer,
        minSignatures: anchor.minSignatures,
        activeFrom: BigInt(anchor.activeFrom.toString()),
        graceActiveUntil: BigInt(anchor.graceActiveUntil.toString()),
      });
      expect(ours.minSignatures).toBeGreaterThan(0);
      expect([...ours.root]).toEqual([...anchor.root]);
    }
    for (const { data } of FIXTURE.provider_keys) {
      const ours = decodeProviderKeyAccount(hexToBytes(data));
      const anchor = coder.decode("providerKey", Buffer.from(data, "hex"));
      expect({ ...ours, x: [...ours.x], y: [...ours.y] }).toEqual({
        keyId: anchor.keyId,
        memberId: anchor.memberId,
        x: [...anchor.x],
        y: [...anchor.y],
        activeFrom: BigInt(anchor.activeFrom.toString()),
        revokedAt: BigInt(anchor.revokedAt.toString()),
        addedSeq: anchor.addedSeq,
        revokedSeq: anchor.revokedSeq,
      });
    }
  });

  it("decodes every provider key as the program wrote it", () => {
    for (const k of FIXTURE.provider_keys) {
      const key = providerKey(k.key_id);
      expect({ ...key, x: bytesToHex(key.x), y: bytesToHex(key.y) }).toEqual({
        keyId: k.key_id,
        memberId: k.member_id,
        x: k.x,
        y: k.y,
        activeFrom: BigInt(k.active_from),
        revokedAt: BigInt(k.revoked_at),
        addedSeq: k.added_seq,
        revokedSeq: k.revoked_seq,
      });
    }
  });

  it("sums a provider round's coalition key from the node records and the provider key", () => {
    const [node0, , node2] = FIXTURE.nodes;
    const signature = { nodeBitmap: nodeBitmap(0, 2), providerKeyId: 5 };
    const key5 = FIXTURE.provider_keys.find((k) => k.key_id === 5)!;
    expect(computeCoalitionKey(resolveSignerKeys(signature, left!, providerKey(5)))).toEqual(
      computeCoalitionKey([node0!, node2!, key5].map(({ x, y }) => ({ x, y }))),
    );
    expect(resolveSignerKeys({ ...signature, providerKeyId: 0 }, left!)).toHaveLength(2);
  });

  it("refuses a key record that is not the one the signature names", () => {
    const signature = { nodeBitmap: nodeBitmap(0, 2), providerKeyId: 5 };
    expect(() => resolveSignerKeys(signature, left!)).toThrow(/UnknownProviderKey/);
    expect(() => resolveSignerKeys(signature, left!, providerKey(2))).toThrow(/UnknownProviderKey/);
    expect(() =>
      resolveSignerKeys({ ...signature, providerKeyId: 0 }, left!, providerKey(5)),
    ).toThrow(/UnexpectedProviderKey/);
  });
});

describe("account shapes the decoders refuse", () => {
  it("a registry or provider key of another length", () => {
    const registry = hexToBytes(FIXTURE.registries[0]!.data);
    expect(registry).toHaveLength(4416);
    expect(() => decodeRegistryAccount(registry.subarray(0, 4415))).toThrow(/expected 4416/);
    expect(() => decodeRegistryAccount(new Uint8Array(4417))).toThrow(/expected 4416/);
    const key = hexToBytes(FIXTURE.provider_keys[0]!.data);
    expect(key).toHaveLength(105);
    expect(() => decodeProviderKeyAccount(key.subarray(0, 104))).toThrow(/expected 105/);
  });

  it("a slot count past the table", () => {
    const data = Uint8Array.from(hexToBytes(FIXTURE.registries[0]!.data));
    data[28] = 65;
    expect(() => decodeRegistryAccount(data)).toThrow(/65 node slots/);
  });

  it("reads through a view into a larger buffer", () => {
    const bytes = hexToBytes(FIXTURE.registries[0]!.data);
    const padded = new Uint8Array(bytes.length + 7);
    padded.set(bytes, 7);
    expect(decodeRegistryAccount(padded.subarray(7))).toEqual(full);
  });
});

describe("the test builders", () => {
  it("lay bytes out as the program does", () => {
    const fixture = hexToBytes(FIXTURE.registries[1]!.data);
    const built = registryAccountBytes({
      version: left!.version,
      redundancyBuffer: left!.redundancyBuffer,
      minSignatures: left!.minSignatures,
      activeFrom: left!.activeFrom,
      graceActiveUntil: left!.graceActiveUntil,
      nodes: left!.nodes.map(
        (n) => n && { memberId: n.memberId, x: bytesToHex(n.x), y: bytesToHex(n.y) },
      ),
    });
    // The builder does not compute the bump or the root.
    built[30] = fixture[30]!;
    built.set(fixture.subarray(32, 64), 32);
    expect(bytesToHex(built)).toBe(bytesToHex(fixture));

    const key = FIXTURE.provider_keys[0]!;
    const { keyId, memberId, activeFrom, revokedAt } = providerKey(key.key_id);
    const keyBytes = providerKeyAccountBytes({ keyId, memberId, x: key.x, y: key.y, activeFrom, revokedAt });
    keyBytes.writeUInt32LE(key.added_seq, 96);
    keyBytes[104] = hexToBytes(key.data)[104]!;
    expect(bytesToHex(keyBytes)).toBe(key.data);
  });
});
