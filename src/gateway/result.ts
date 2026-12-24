/**
 * The gateway's answer to an execute round (POST /v1/round/execute, /v1/x402/execute, and the data
 * template routes that run one), shaped into an {@link Attestation}. `@noble` only, through core: the
 * browser-safe data entry point uses it too.
 */
import { formatValue, verifyPreimage } from "../core/sourcebuild.js";
import type { ParsedSource } from "../core/source.js";
import { fallbackWords } from "../core/source.js";
import { deriveRoundIdHex } from "../core/round.js";
import type { Attestation } from "../core/types.js";

/** Thrown for terminal gateway errors (400/401) — never retried. */
export class GatewayError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "GatewayError";
  }
}

export interface GatewaySignedDataResponse {
  status: "completed" | "pending" | string;
  data?: GatewaySignedData;
}

/**
 * The gateway's `attestation` object (`AttestationData.attestation`): the signed struct as the
 * on-chain `Attestation`, with `payload.value` the packed 32-byte value.
 */
export interface GatewayAttestation {
  payload?: {
    value?: string;
    sourceId?: string;
    registryVersion?: number;
    signaturesRequired?: number;
    /** Legacy wire name on some gateways; newer responses use `timestamp`. */
    canonicalTimestamp?: number;
    /** Gateway-assigned round time, unix milliseconds. */
    timestamp?: number;
  };
  signature?: {
    signature?: string;
    commitment?: string;
    /** 8-byte big-endian bitmap of the nodes that signed. */
    signersBitmap?: string;
    /** Number of the provider key that signed, 0 when none did. */
    providerKeyId?: number;
  };
}

export interface GatewaySignedData {
  /** Current gateways nest the signed struct here; the flat fields below are the older shape. */
  attestation?: GatewayAttestation;
  sourceId?: string;
  /** The bytes a keccak256 output hashed to the signed value (0x-prefixed hex). */
  valuePreimage?: string;
  value?: string;
  valuePacked?: string;
  timestamp?: number;
  registryVersion?: number;
  signaturesRequired?: number;
  signersBitmap?: string;
  providerKeyId?: number;
  s?: string;
  commitmentAddr?: string;
  fresh?: boolean;
  /** A policy source's outcome (conclusive or fallback) and, for a fallback, its INCONCLUSIVE reason (0x01). */
  outcome?: string;
  reason?: string;
}

export function normalizeHex(value: string): string {
  return (
    value.startsWith("0x") || value.startsWith("0X") ? value.slice(2) : value
  ).toLowerCase();
}

/**
 * Lift a nested `attestation` (current gateways) into the flat field names the rest of this
 * module reads, leaving the older flat body untouched. Top-level `value`, `fresh` and
 * `valuePreimage` are the same in both shapes.
 */
export function flattenGatewayData(data: GatewaySignedData): GatewaySignedData {
  const nested = data.attestation;
  if (!nested) return data;
  const { attestation: _nested, ...rest } = data;
  const { payload, signature } = nested;
  const timestamp = payload?.timestamp ?? payload?.canonicalTimestamp;
  return {
    ...rest,
    ...(payload?.sourceId !== undefined ? { sourceId: payload.sourceId } : {}),
    ...(payload?.value !== undefined ? { valuePacked: payload.value } : {}),
    ...(timestamp !== undefined ? { timestamp } : {}),
    ...(payload?.registryVersion !== undefined
      ? { registryVersion: payload.registryVersion }
      : {}),
    ...(payload?.signaturesRequired !== undefined
      ? { signaturesRequired: payload.signaturesRequired }
      : {}),
    ...(signature?.signersBitmap !== undefined
      ? { signersBitmap: signature.signersBitmap }
      : {}),
    ...(signature?.providerKeyId !== undefined
      ? { providerKeyId: signature.providerKeyId }
      : {}),
    ...(signature?.signature !== undefined ? { s: signature.signature } : {}),
    ...(signature?.commitment !== undefined
      ? { commitmentAddr: signature.commitment }
      : {}),
  };
}

/**
 * Shape the gateway payload into an {@link Attestation}. `sourceId` and
 * `signaturesRequired` must echo the request (they key the feed and the signed message).
 * Everything else the verifiers recompute comes from the response and is refused when absent
 * rather than filled in locally: the gateway assigns `timestamp` (unix milliseconds), so
 * the caller cannot know it, and the signing set is whoever the nodes signed with.
 *
 * `value` is rendered from the signed `payload.value` by the source's own output (a scaled integer, a
 * bool, a string32's text or hex), not trusted as sent. A keccak256 output's preimage is checked to
 * hash to the signed value before it is passed on.
 */
export function toResult(
  raw: GatewaySignedData,
  ctx: {
    sourceId: string;
    signaturesRequired: number;
    source: ParsedSource;
  },
): Attestation {
  if (raw.attestation) {
    const { payload, signature } = raw.attestation;
    if (!payload || !signature) {
      throw new GatewayError("Gateway response is missing the attestation");
    }
  }
  const data = flattenGatewayData(raw);
  if (
    data.sourceId !== undefined &&
    normalizeHex(data.sourceId) !== ctx.sourceId
  ) {
    throw new GatewayError(
      `Gateway response sourceId ${data.sourceId} does not match the requested ${ctx.sourceId}`,
    );
  }
  if (
    data.signaturesRequired !== undefined &&
    data.signaturesRequired !== ctx.signaturesRequired
  ) {
    throw new GatewayError(
      `Gateway response signaturesRequired ${data.signaturesRequired} does not match the requested ${ctx.signaturesRequired}`,
    );
  }
  const fields = {
    timestamp: data.timestamp,
    registryVersion: data.registryVersion,
    value: data.valuePacked,
    signersBitmap: data.signersBitmap,
    providerKeyId: data.providerKeyId,
    s: data.s,
    commitmentAddr: data.commitmentAddr,
  };
  for (const [name, field] of Object.entries(fields)) {
    if (field === undefined || field === "") {
      throw new GatewayError(`Gateway response is missing ${name}`);
    }
  }
  const nodeBitmap = normalizeHex(fields.signersBitmap!);
  if (!/^[0-9a-f]{16}$/.test(nodeBitmap)) {
    throw new GatewayError(
      `Gateway response signersBitmap is not an 8-byte hex string: ${fields.signersBitmap}`,
    );
  }
  const providerKeyId = fields.providerKeyId!;
  if (
    !Number.isInteger(providerKeyId) ||
    providerKeyId < 0 ||
    providerKeyId > 0xffff_ffff
  ) {
    throw new GatewayError(
      `Gateway response providerKeyId is not a u32: ${String(providerKeyId)}`,
    );
  }
  // A policy's fallback is an ordinary value under S (node-client docs/policy.md). The outcome is read from
  // the signed value, as readOutcome reads it, never from the gateway's label, which is not signed: a value
  // among the source's fallback words is its fallback, anything else is the result. The label only
  // supplies the reason, and only when it agrees.
  const fallback = fallbackWords(ctx.source).includes(
    "0x" + normalizeHex(fields.value!),
  );
  let value: string;
  try {
    value = formatValue(fields.value!, ctx.source.output);
  } catch (err) {
    throw new GatewayError(
      `Gateway response value is not a 32-byte word: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  let valuePreimage: string | undefined;
  if (data.valuePreimage !== undefined && data.valuePreimage !== "") {
    if (ctx.source.output.type !== "keccak256") {
      throw new GatewayError(
        "Gateway response carries a value preimage, but the source's output is not keccak256",
      );
    }
    if (!verifyPreimage(fields.value!, data.valuePreimage)) {
      throw new GatewayError(
        "Gateway response value preimage does not hash to the signed value",
      );
    }
    valuePreimage = "0x" + data.valuePreimage.replace(/^0x/, "");
  }
  return {
    // Derived from the signed fields, not taken from the gateway: the key of the round's archive page.
    roundId: deriveRoundIdHex({
      sourceId: ctx.sourceId,
      signaturesRequired: ctx.signaturesRequired,
      registryVersion: fields.registryVersion!,
      timestamp: fields.timestamp!,
    }),
    payload: {
      sourceId: ctx.sourceId,
      value: fields.value!,
      timestamp: fields.timestamp!,
      registryVersion: fields.registryVersion!,
      signaturesRequired: ctx.signaturesRequired,
    },
    signature: {
      nodeBitmap,
      providerKeyId,
      s: fields.s!,
      commitmentAddr: fields.commitmentAddr!,
    },
    value,
    fresh: data.fresh ?? true,
    ...(valuePreimage ? { valuePreimage } : {}),
    ...(ctx.source.policy
      ? {
          outcome: fallback ? ("fallback" as const) : ("conclusive" as const),
          ...(fallback && data.outcome === "fallback" && data.reason
            ? { reason: data.reason }
            : {}),
        }
      : {}),
  };
}
