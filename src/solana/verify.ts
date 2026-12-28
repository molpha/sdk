/**
 * Client-side attestation verification against Solana's registry and provider keys: the checks of
 * `molpha_verifier::verify`, in its order, over account data the caller has read. They answer the
 * same as the program for the same accounts, so the caller must have read them from a chain it
 * trusts (`MolphaSolanaClient.verifyAttestation` does both).
 *
 * A valid attestation says who signed what. Freshness, source, quorum and replay policy stay with the
 * caller.
 */
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { computeCoalitionKey, type CoalitionKey } from "../core/coalition.js";
import {
  bigIntFromBytesBe,
  bytesToHex,
  concatBytes,
  toFixedBytes,
} from "../core/encoding.js";
import { attestationMessageHashFromAttestation } from "../core/message.js";
import { bitmapToIndices } from "../core/selection.js";
import type { Attestation } from "../core/types.js";
import {
  AttestationError,
  assertProviderKeyActive,
  namedProviderKey,
  resolveSignerKeys,
  type ProviderKeyView,
  type RegistryView,
} from "./accounts.js";

const CURVE_ORDER = secp256k1.Point.Fn.ORDER;

/**
 * Verify `attestation` against the registry snapshot it names and, when a provider signed, the record
 * of the provider key it names. Throws {@link AttestationError} for the first rule that fails:
 *
 * 1. the signature scalar and commitment are well formed;
 * 2. at least one node signed, `signaturesRequired` is above zero, and the nodes plus the provider
 *    reach it;
 * 3. `registry` is the version the attestation names, `signaturesRequired` is not below that
 *    version's `minSignatures`, and the version was not retired by the round's time;
 * 4. the provider key exists and was active in the round's second;
 * 5. every node bit names a live slot;
 * 6. the aggregate signature verifies over the sum of all signers' keys.
 *
 * It cannot tell which provider the source names: use {@link verifyProvenance} to require one.
 */
export function verifyAttestation(
  attestation: Attestation,
  registry: RegistryView,
  providerKey?: ProviderKeyView | null,
): void {
  const { payload, signature } = attestation;
  const s = bigIntFromBytesBe(toFixedBytes(signature.s, 32, "signature.s"));
  const commitment = toFixedBytes(
    signature.commitmentAddr,
    20,
    "signature.commitmentAddr",
  );
  if (
    s === 0n ||
    s >= CURVE_ORDER ||
    commitment.every((byte) => byte === 0)
  ) {
    throw new AttestationError(
      "InvalidAggregateSignature",
      "malformed signature scalar or commitment",
    );
  }

  const nodes = bitmapToIndices(signature.nodeBitmap).length;
  if (nodes === 0) {
    throw new AttestationError("InvalidSignersBitmap", "no node signed");
  }
  const signers = nodes + (signature.providerKeyId !== 0 ? 1 : 0);
  const { signaturesRequired } = payload;
  if (signaturesRequired === 0 || signers < signaturesRequired) {
    throw new AttestationError(
      "InsufficientSigners",
      `${signers} signers for signaturesRequired ${signaturesRequired}`,
    );
  }

  if (payload.registryVersion !== registry.version) {
    throw new AttestationError(
      "InvalidRegistryVersion",
      `the attestation names registry ${payload.registryVersion}, got ${registry.version}`,
    );
  }
  if (signaturesRequired < registry.minSignatures) {
    throw new AttestationError(
      "SignaturesBelowMinSigners",
      `signaturesRequired ${signaturesRequired} is below the ${registry.minSignatures} registry ${registry.version} asks for`,
    );
  }
  const seconds = BigInt(payload.timestamp) / 1000n;
  if (
    registry.graceActiveUntil !== 0n &&
    registry.graceActiveUntil <= seconds
  ) {
    throw new AttestationError(
      "RegistryRetired",
      `registry ${registry.version} stopped verifying at ${registry.graceActiveUntil}, the round is dated ${seconds}`,
    );
  }

  const provider = namedProviderKey(signature.providerKeyId, providerKey);
  if (provider) assertProviderKeyActive(provider, payload.timestamp);

  const keys = resolveSignerKeys(signature, registry, provider);
  let coalition: CoalitionKey;
  try {
    coalition = computeCoalitionKey(keys);
  } catch (err) {
    throw new AttestationError(
      "InvalidAggregateSignature",
      err instanceof Error ? err.message : String(err),
    );
  }
  if (
    !verifySchnorr(
      attestationMessageHashFromAttestation(attestation),
      s,
      commitment,
      coalition,
    )
  ) {
    throw new AttestationError(
      "InvalidAggregateSignature",
      "the signature is not the signers' over this attestation",
    );
  }
}

/**
 * {@link verifyAttestation}, then require that provider `providerId` signed: `providerId` is the
 * provider's member id, the number `source.provenance.provider` names, not its key number.
 */
export function verifyProvenance(
  attestation: Attestation,
  registry: RegistryView,
  providerKey: ProviderKeyView | null | undefined,
  providerId: number,
): void {
  verifyAttestation(attestation, registry, providerKey);
  if (providerKey?.memberId !== providerId) {
    throw new AttestationError(
      "ProviderAbsent",
      providerKey
        ? `provider key ${providerKey.keyId} belongs to member ${providerKey.memberId}, not ${providerId}`
        : `no provider signed, member ${providerId} is required`,
    );
  }
}

/**
 * Commitment-address Schnorr: with `e = keccak256(P.x || parity(P.y) || message || commitment)`, the
 * point `s·G - e·P` must have the Ethereum address `commitment`.
 */
function verifySchnorr(
  message: Uint8Array,
  s: bigint,
  commitment: Uint8Array,
  key: CoalitionKey,
): boolean {
  const challenge =
    bigIntFromBytesBe(
      keccak_256(
        concatBytes(
          key.x,
          Uint8Array.of(key.y[31]! & 1),
          message,
          commitment,
        ),
      ),
    ) % CURVE_ORDER;
  const point = secp256k1.Point.fromAffine({
    x: bigIntFromBytesBe(key.x),
    y: bigIntFromBytesBe(key.y),
  });
  const nonce = secp256k1.Point.BASE.multiplyUnsafe(s).subtract(
    point.multiplyUnsafe(challenge),
  );
  if (nonce.is0()) return false;
  const address = keccak_256(nonce.toBytes(false).subarray(1)).subarray(12);
  return bytesToHex(address) === bytesToHex(commitment);
}
