/**
 * Raw `Registry` account bytes in the program's layout, for tests that stub `getAccountInfo`.
 *
 * `Registry` (`programs/molpha/src/state/registry.rs`): the 8-byte Anchor discriminator, then
 * `grace_active_until` i64, `active_from` i64, `version` u32, `node_count` u8, `redundancy_buffer` u8,
 * `bump` u8, `min_signatures` u8, `root` (64 bytes in all), then 64 records of 68 bytes (member id u32,
 * key `x`, key `y`). A hole has an all-zero key. `ProviderKey` is `provider_key.rs` in the same place.
 * `provider_accounts.json` holds real bytes built by the program; this builds arbitrary ones.
 */
import { web3 } from "@anchor-lang/core";
import { MOLPHA_IDL } from "../../idl/index.js";
import { hexToBytes } from "../../src/core/encoding.js";

export interface RegistryRecord {
  memberId: number;
  /** Signing key, 32-byte big-endian hex. */
  x: string;
  y: string;
}

const discriminator = (name: string) =>
  Uint8Array.from(MOLPHA_IDL.accounts!.find((account) => account.name === name)!.discriminator);

/** The 8-byte big-endian node bitmap with `slots` set, as SDK attestations carry it. */
export function nodeBitmap(...slots: number[]): string {
  return slots
    .reduce((bits, slot) => bits | (1n << BigInt(slot)), 0n)
    .toString(16)
    .padStart(16, "0");
}

export function registryAccountBytes(opts: {
  version: number;
  redundancyBuffer: number;
  nodes: Array<RegistryRecord | null>;
  minSignatures?: number;
  activeFrom?: bigint;
  graceActiveUntil?: bigint;
}): Buffer {
  const data = Buffer.alloc(64 + 64 * 68);
  data.set(discriminator("Registry"), 0);
  data.writeBigInt64LE(opts.graceActiveUntil ?? 0n, 8);
  data.writeBigInt64LE(opts.activeFrom ?? 1_700_000_000n, 16);
  data.writeUInt32LE(opts.version, 24);
  data[28] = opts.nodes.length;
  data[29] = opts.redundancyBuffer;
  data[30] = 255;
  data[31] = opts.minSignatures ?? 0;
  opts.nodes.forEach((record, slot) => {
    if (record === null) return;
    const at = 64 + slot * 68;
    data.writeUInt32LE(record.memberId, at);
    data.set(hexToBytes(record.x), at + 4);
    data.set(hexToBytes(record.y), at + 36);
  });
  return data;
}

export function providerKeyAccountBytes(opts: {
  keyId: number;
  memberId: number;
  x: string;
  y: string;
  activeFrom?: bigint;
  revokedAt?: bigint;
}): Buffer {
  const data = Buffer.alloc(105);
  data.set(discriminator("ProviderKey"), 0);
  data.writeUInt32LE(opts.keyId, 8);
  data.writeUInt32LE(opts.memberId, 12);
  data.set(hexToBytes(opts.x), 16);
  data.set(hexToBytes(opts.y), 48);
  data.writeBigInt64LE(opts.activeFrom ?? 1_700_000_000n, 80);
  data.writeBigInt64LE(opts.revokedAt ?? 0n, 88);
  data[104] = 255;
  return data;
}

/** An `AccountInfo` for `data` owned by `owner`, as `Connection.getAccountInfo` returns it. */
export function accountInfo(data: Buffer, owner: string): web3.AccountInfo<Buffer> {
  return {
    data,
    owner: new web3.PublicKey(owner),
    executable: false,
    lamports: 1,
    rentEpoch: 0,
  };
}
