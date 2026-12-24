/**
 * Attestation message hash — the digest the node coalition Schnorr-signs and every verifier
 * (Solana program, EVM `VerifierLib.constructMessage`, Starknet) recomputes:
 *
 *   message = keccak256(
 *     keccak256("MOLPHA_MESSAGE_V2") || value || sourceId || u32be(registryVersion) ||
 *     u8(signaturesRequired) || u64be(timestamp) || u64be(nodeBitmap) || u32be(providerKeyId)
 *   )
 *
 * `timestamp` is unix MILLISECONDS, assigned by the gateway. The preimage is 121 bytes.
 * Widths follow the Rust, Solidity, Solana, and node encoders.
 */
import { keccak_256 } from "@noble/hashes/sha3.js";
import {
  concatBytes,
  toFixedBytes,
  u8,
  u32be,
  u64be,
  utf8,
} from "./encoding.js";
import type { Attestation } from "./types.js";

/** `keccak256("MOLPHA_MESSAGE_V2")` domain separator. */
export const MESSAGE_PREFIX: Uint8Array = keccak_256(utf8("MOLPHA_MESSAGE_V2"));

export interface AttestationMessageFields {
  /** 32-byte source id (hex or bytes). */
  sourceId: string | Uint8Array;
  registryVersion: number;
  /** Encoded as a single byte (`uint8`); throws `RangeError` outside `0..255`. */
  signaturesRequired: number;
  /** 8-byte big-endian node bitmap (hex or bytes). */
  nodeBitmap: string | Uint8Array;
  /** Number of the provider key that signed (u32), 0 for a round no provider signed. */
  providerKeyId: number;
  /** 32-byte packed value (hex or bytes). */
  value: string | Uint8Array;
  /** Unix milliseconds (u64), assigned by the gateway. */
  timestamp: number | bigint;
}

/** Compute the attestation message hash (32 bytes). */
export function attestationMessageHash(
  fields: AttestationMessageFields,
): Uint8Array {
  if (
    !Number.isInteger(fields.signaturesRequired) ||
    fields.signaturesRequired < 0 ||
    fields.signaturesRequired > 255
  ) {
    throw new RangeError(
      `signaturesRequired out of u8 range: ${fields.signaturesRequired}`,
    );
  }
  return keccak_256(
    concatBytes(
      MESSAGE_PREFIX,
      toFixedBytes(fields.value, 32, "value"),
      toFixedBytes(fields.sourceId, 32, "sourceId"),
      u32be(fields.registryVersion),
      u8(fields.signaturesRequired),
      u64be(fields.timestamp),
      toFixedBytes(fields.nodeBitmap, 8, "nodeBitmap"),
      u32be(fields.providerKeyId),
    ),
  );
}

/** Message hash of a completed gateway attestation (`payload.value` is the signed word). */
export function attestationMessageHashFromAttestation(
  attestation: Attestation,
): Uint8Array {
  const { payload, signature } = attestation;
  return attestationMessageHash({
    sourceId: payload.sourceId,
    registryVersion: payload.registryVersion,
    signaturesRequired: payload.signaturesRequired,
    nodeBitmap: signature.nodeBitmap,
    providerKeyId: signature.providerKeyId,
    value: payload.value,
    timestamp: payload.timestamp,
  });
}
