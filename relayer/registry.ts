/**
 * The bytes a mirror takes, built from Solana's accounts: one preimage per registry version and one
 * entry per provider key change. The format is `docs/registry-sync.md` in molpha-verifier, whose
 * vectors `test/relayer.test.ts` runs.
 */
import { keccak_256 } from "@noble/hashes/sha3.js";
import {
  bytesToHex,
  concatBytes,
  u32be,
  u64be,
  u8,
  utf8,
} from "../src/core/encoding.js";
import { NODE_SLOTS } from "../src/core/selection.js";
import { parseSource, type ParsedSource } from "../src/core/source.js";
import {
  liveSlots,
  type ProviderKeyView,
  type RegistryView,
} from "../src/solana/accounts.js";

const REGISTRY_ROOT_DOMAIN = keccak_256(utf8("MOLPHA_REGISTRY_ROOT_V1"));
const PROVIDER_LOG_DOMAIN = keccak_256(utf8("MOLPHA_PROVIDER_LOG_V1"));
const NO_KEY = new Uint8Array(64);

export const sameBytes = (a: Uint8Array, b: Uint8Array): boolean =>
  bytesToHex(a) === bytesToHex(b);

/** The key in a node slot, 64 bytes, zeros when the slot is empty. */
export function nodeKey(registry: RegistryView, slot: number): Uint8Array {
  const node = registry.nodes[slot];
  return node ? concatBytes(node.x, node.y) : NO_KEY;
}

/** Slots whose key differs between two versions, ascending. */
export function changedSlots(from: RegistryView, to: RegistryView): number[] {
  return Array.from({ length: NODE_SLOTS }, (_, slot) => slot).filter(
    (slot) => !sameBytes(nodeKey(from, slot), nodeKey(to, slot)),
  );
}

/** The preimage of `next`, which must be the version right after `previous`. */
export function registryPreimage(
  previous: RegistryView,
  next: RegistryView,
): Uint8Array {
  if (next.version !== previous.version + 1) {
    throw new Error(
      `registry ${next.version} does not follow ${previous.version}`,
    );
  }
  const slots = changedSlots(previous, next);
  return concatBytes(
    u32be(next.version),
    u64be(next.activeFrom),
    u8(next.minSignatures),
    u8(slots.length),
    ...slots.flatMap((slot) => [u8(slot), nodeKey(next, slot)]),
  );
}

/** The root of `registry`, given the root of the version before it. */
export function registryRoot(
  previousRoot: Uint8Array,
  registry: RegistryView,
): Uint8Array {
  const table = Array.from({ length: NODE_SLOTS }, (_, slot) =>
    nodeKey(registry, slot),
  );
  return keccak_256(
    concatBytes(
      REGISTRY_ROOT_DOMAIN,
      previousRoot,
      u32be(registry.version),
      u64be(registry.activeFrom),
      u8(registry.minSignatures),
      keccak_256(concatBytes(...table)),
    ),
  );
}

/** The provider log, rebuilt from the key accounts: each says which entries added and revoked it. */
export function providerLogEntries(
  keys: readonly ProviderKeyView[],
): Uint8Array[] {
  const entries: Uint8Array[] = [];
  const put = (sequence: number, entry: Uint8Array) => {
    if (sequence === 0 || entries[sequence - 1]) {
      throw new Error(`provider log entry ${sequence} is not unique`);
    }
    entries[sequence - 1] = entry;
  };
  for (const key of keys) {
    put(
      key.addedSeq,
      concatBytes(
        u8(1),
        u32be(key.keyId),
        u64be(key.activeFrom),
        u32be(key.memberId),
        key.x,
        key.y,
      ),
    );
    if (key.revokedSeq !== 0) {
      put(
        key.revokedSeq,
        concatBytes(u8(2), u32be(key.keyId), u64be(key.revokedAt)),
      );
    }
  }
  if (Object.keys(entries).length !== entries.length) {
    throw new Error("the provider log has a gap");
  }
  return entries;
}

/** The provider log root after 0, 1, ... entries. */
export function providerLogRoots(
  programId: Uint8Array,
  entries: readonly Uint8Array[],
): Uint8Array[] {
  const roots = [
    keccak_256(concatBytes(utf8("MOLPHA_PROVIDER_ANCHOR_V1"), programId)),
  ];
  for (const entry of entries) {
    roots.push(
      keccak_256(concatBytes(PROVIDER_LOG_DOMAIN, roots.at(-1)!, entry)),
    );
  }
  return roots;
}

/** Node signatures a sync needs from a registry with `live` nodes; none is enough below 3 nodes. */
export function syncFloor(live: number): number | undefined {
  if (live < 3) return undefined;
  return Math.min(18, Math.max(3, 2 * Math.floor((live - 1) / 3) + 1));
}

/** {@link syncFloor} for the live nodes of a version. */
export const floorOf = (registry: RegistryView): number | undefined =>
  syncFloor(liveSlots(registry).length);

/**
 * The two sources every mirror pins: the registry root and the provider log root, as `RegistryState`
 * holds them. Provider 0 is the Molpha signer, without which no mirror accepts a sync.
 */
export function syncSources(
  chain: string,
  registryState: string,
): { registry: ParsedSource; providerLog: ParsedSource } {
  const rootAt = (offset: string) =>
    parseSource({
      v: "1",
      provenance: { provider: "0" },
      inputs: {
        registry: {
          kind: "svm",
          chain,
          commitment: "finalized",
          maxAgeMs: "60000",
          read: {
            method: "account",
            address: registryState,
            dataSlice: { offset, length: "32" },
          },
          decode: {
            format: "layout",
            discriminator: null,
            fields: { root: { offset, type: "bytes[32]" } },
          },
        },
      },
      transform: { ref: "registry.root" },
      assert: [],
      output: { type: "bytes32", decimals: null },
      aggregation: null,
    });
  return { registry: rootAt("12"), providerLog: rootAt("44") };
}
