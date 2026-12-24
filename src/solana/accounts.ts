/**
 * Registry snapshot and provider key views, and signer-key resolution.
 *
 * A snapshot is a table of node slots. A node keeps its slot (the bit it signs with) for as long as
 * it is in the snapshot: removing a node leaves a hole (an all-zero record) instead of moving the
 * last node into it, and a later registration takes the lowest hole. Each record carries the
 * secp256k1 key its node signs with under this version. A provider signs with a key that has its
 * own `ProviderKey` account, named by number in the attestation. Those two are what
 * `submit_attestation` verifies against: the program takes no signer accounts.
 */
import { NODE_SLOTS, bitmapToIndices } from "../core/selection.js";
import type { SchnorrSignature } from "../core/types.js";

/** A signer's secp256k1 key as the program stores it: affine, 32-byte big-endian. */
export interface SignerKey {
  x: Uint8Array;
  y: Uint8Array;
}

/** One live record of a registry snapshot: the node's member id and its signing key. */
export interface RegistryNode extends SignerKey {
  /** The node's permanent member id; its `Member` account is `memberPda(memberId)`. */
  memberId: number;
}

/** On-chain `RegistryState` (Anchor camelCase): pointer to the current immutable snapshot. */
export interface RegistryStateView {
  currentVersion: number;
}

/** Immutable, version-addressed `Registry` snapshot. */
export interface RegistryView {
  version: number;
  /** Node slots in use, holes included; every live node's slot is below it. */
  nodeCount: number;
  /** Selection padding: `min(nodeQuorum + redundancyBuffer, live nodes)`. */
  redundancyBuffer: number;
  /** The lowest `signaturesRequired` an attestation under this version may carry. */
  minSignatures: number;
  /** 32-byte registry root of this version, the value mirrors on other chains check. */
  root: Uint8Array;
  /**
   * Entry `i` is the node that signs with bit `i`, `null` for a hole. A key rotation publishes a new
   * version, so a record's key can differ from the `Member` account's current key.
   */
  nodes: Array<RegistryNode | null>;
  /** Unix seconds until which this superseded snapshot still verifies; `0n` while current. */
  graceActiveUntil: bigint;
  /** Unix seconds at which this version was created. */
  activeFrom: bigint;
}

/**
 * On-chain `ProviderKey`: one key of one provider, under a number that is never reused. The key signs
 * for rounds dated in `[activeFrom, revokedAt)`, in unix seconds.
 */
export interface ProviderKeyView extends SignerKey {
  keyId: number;
  /** The provider's member id, which `source.provenance.provider` names. 0 is the Molpha signer. */
  memberId: number;
  activeFrom: bigint;
  /** `0n` while the key is not revoked. */
  revokedAt: bigint;
  /** Provider log sequence numbers of the entries that added and (0 if none) revoked the key. */
  addedSeq: number;
  revokedSeq: number;
}

/** Bytes before the node table: the Anchor discriminator and the header. */
export const REGISTRY_HEADER_LEN = 64;
/** One node record: member id (u32), then the signing key's `x` and `y`. */
export const REGISTRY_NODE_LEN = 68;
/** A `Registry` account always holds the full table; `node_count` says how many slots are in use. */
export const REGISTRY_ACCOUNT_LEN =
  REGISTRY_HEADER_LEN + NODE_SLOTS * REGISTRY_NODE_LEN;
/** Size of a `ProviderKey` account. */
export const PROVIDER_KEY_ACCOUNT_LEN = 105;

/** Slots that hold a live node, ascending: what a committee is drawn over. */
export function liveSlots(registry: Pick<RegistryView, "nodes">): number[] {
  const slots: number[] = [];
  registry.nodes.forEach((node, slot) => {
    if (node !== null) slots.push(slot);
  });
  return slots;
}

function accountView(data: Uint8Array, len: number, name: string): DataView {
  if (data.length !== len) {
    throw new Error(`${name} account is ${data.length} bytes, expected ${len}`);
  }
  return new DataView(data.buffer, data.byteOffset, data.byteLength);
}

/**
 * Decode a `Registry` account from its raw data. A record is a hole when its key is all zero, not when
 * its member id is 0.
 */
export function decodeRegistryAccount(data: Uint8Array): RegistryView {
  const view = accountView(data, REGISTRY_ACCOUNT_LEN, "registry");
  const nodeCount = data[28]!;
  if (nodeCount > NODE_SLOTS) {
    throw new Error(
      `registry claims ${nodeCount} node slots, more than ${NODE_SLOTS}`,
    );
  }
  const nodes = Array.from({ length: nodeCount }, (_, slot) => {
    const at = REGISTRY_HEADER_LEN + slot * REGISTRY_NODE_LEN;
    const x = data.slice(at + 4, at + 36);
    if (x.every((byte) => byte === 0)) return null;
    return {
      memberId: view.getUint32(at, true),
      x,
      y: data.slice(at + 36, at + 68),
    };
  });
  return {
    version: view.getUint32(24, true),
    nodeCount,
    redundancyBuffer: data[29]!,
    minSignatures: data[31]!,
    root: data.slice(32, 64),
    nodes,
    graceActiveUntil: view.getBigInt64(8, true),
    activeFrom: view.getBigInt64(16, true),
  };
}

/** Decode a `ProviderKey` account from its raw data. */
export function decodeProviderKeyAccount(data: Uint8Array): ProviderKeyView {
  const view = accountView(data, PROVIDER_KEY_ACCOUNT_LEN, "provider key");
  return {
    keyId: view.getUint32(8, true),
    memberId: view.getUint32(12, true),
    x: data.slice(16, 48),
    y: data.slice(48, 80),
    activeFrom: view.getBigInt64(80, true),
    revokedAt: view.getBigInt64(88, true),
    addedSeq: view.getUint32(96, true),
    revokedSeq: view.getUint32(100, true),
  };
}

// `bitmapToIndices` lives in `core` so browsers can import it without the Solana surface.
export { bitmapToIndices };

/** The node that signs with bit `slot` of `registry`; `undefined` for a hole or a slot past the table. */
export function registrySigner(
  registry: Pick<RegistryView, "nodeCount" | "nodes">,
  slot: number,
): RegistryNode | undefined {
  return slot < registry.nodeCount
    ? (registry.nodes[slot] ?? undefined)
    : undefined;
}

/**
 * Keys of an attestation's signers: the nodes' in ascending slot order, from the snapshot the round
 * was signed against, then the provider's. Their sum is the coalition key `submit_attestation`
 * checks. `providerKey` is the record of key `signature.providerKeyId`, and is left out when that is
 * 0. A bit on a hole or past the table names nobody and can never verify, so it is refused here.
 */
export function resolveSignerKeys(
  signature: Pick<SchnorrSignature, "nodeBitmap" | "providerKeyId">,
  registry: RegistryView,
  providerKey?: ProviderKeyView | null,
): SignerKey[] {
  const provider = namedProviderKey(signature.providerKeyId, providerKey);
  const keys: SignerKey[] = bitmapToIndices(signature.nodeBitmap).map((slot) => {
    const node = registrySigner(registry, slot);
    if (node === undefined) {
      throw new AttestationError(
        "InvalidSignersBitmap",
        `node bit ${slot} names no live node of registry ${registry.version} (node_count ${registry.nodeCount}, holes included)`,
      );
    }
    return node;
  });
  if (provider) keys.push(provider);
  return keys;
}

/** Why an attestation does not verify: the program's and the verifier crate's error names. */
export type AttestationErrorCode =
  | "InvalidAggregateSignature"
  | "InvalidSignersBitmap"
  | "InsufficientSigners"
  | "InvalidRegistryVersion"
  | "SignaturesBelowMinSigners"
  | "RegistryRetired"
  | "UnknownProviderKey"
  | "UnexpectedProviderKey"
  | "ProviderKeyNotActive"
  | "ProviderKeyRevoked"
  | "ProviderAbsent";

/** Thrown when an attestation does not verify; `code` says which rule refused it. */
export class AttestationError extends Error {
  constructor(
    readonly code: AttestationErrorCode,
    detail: string,
  ) {
    super(`${code}: ${detail}`);
    this.name = "AttestationError";
  }
}

/**
 * The provider key an attestation names, checked against the record passed for it: `undefined` when
 * the attestation names none.
 */
export function namedProviderKey(
  providerKeyId: number,
  providerKey: ProviderKeyView | null | undefined,
): ProviderKeyView | undefined {
  if (providerKeyId === 0) {
    if (providerKey) {
      throw new AttestationError(
        "UnexpectedProviderKey",
        `provider key ${providerKey.keyId} was passed, but the attestation names none`,
      );
    }
    return undefined;
  }
  if (!providerKey || providerKey.keyId !== providerKeyId) {
    throw new AttestationError(
      "UnknownProviderKey",
      providerKey
        ? `the attestation names provider key ${providerKeyId}, got the record of key ${providerKey.keyId}`
        : `no record of provider key ${providerKeyId}`,
    );
  }
  return providerKey;
}

/**
 * Refuse a provider key for a round stamped `timestamp` (unix MILLISECONDS) outside the key's life:
 * it signs from the second `activeFrom` up to, and not in, the second `revokedAt`.
 */
export function assertProviderKeyActive(
  key: Pick<ProviderKeyView, "keyId" | "activeFrom" | "revokedAt">,
  timestamp: number | bigint,
): void {
  const seconds = BigInt(timestamp) / 1000n;
  if (seconds < key.activeFrom) {
    throw new AttestationError(
      "ProviderKeyNotActive",
      `provider key ${key.keyId} is active from ${key.activeFrom}, the round is dated ${seconds}`,
    );
  }
  if (key.revokedAt !== 0n && seconds >= key.revokedAt) {
    throw new AttestationError(
      "ProviderKeyRevoked",
      `provider key ${key.keyId} was revoked at ${key.revokedAt}, the round is dated ${seconds}`,
    );
  }
}
