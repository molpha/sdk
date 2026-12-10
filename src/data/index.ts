/**
 * `data` — a browser-safe client for Molpha Data on the gateway (`/v1/data`): the template catalog,
 * the chains templates read, source derivation, a status-only dry-run, and a template's signed value.
 * `@noble` only: no Anchor, bn.js, `@solana/kit` or Node built-ins.
 *
 * The gateway expands templates; this client never does. It re-hashes every source the gateway
 * returns and refuses one whose canonical bytes do not hash to the `sourceId` it was given. A signed
 * value is checked to be for that source and the quorum asked for, and rendered from the signed bytes
 * by the source's own output, never taken from the response's text.
 *
 * Molpha Data serves signed values only: there is no unsigned read. A raw source (not a template) is
 * signed by `MolphaSDK.requestSignedData`, which takes `derive()`'s `parsed` source like any other.
 */
import { parseSource, type ParsedSource } from "../core/source.js";
import { bytesToHex } from "../core/encoding.js";
import type { Attestation } from "../core/types.js";
import { DEFAULT_GATEWAY_ENDPOINT } from "../deployment.generated.js";
import { hashRequestAuth } from "../gateway/auth.js";
import { toResult, type GatewaySignedDataResponse } from "../gateway/result.js";

/** The gateway this SDK build points at; the data routes are under its `/v1/data`. */
export const MOLPHA_DATA_URL = DEFAULT_GATEWAY_ENDPOINT.replace(/\/+$/, "");

/** The quorum a template's signed value asks for when none is given: the gateway's default. */
export const DEFAULT_DATA_SIGNATURES = 3;

// ---------------------------------------------------------------------------------------------
// Wire types (the gateway's GET /v1/data/openapi.json)
// ---------------------------------------------------------------------------------------------

export interface TemplateParam {
  name: string;
  /** chain, finality, address, uint, enum, addressList, bytes32, text, date */
  type: string;
  required?: boolean;
  default?: string;
  enum?: string[];
  doc: string;
}

export interface Template {
  id: string;
  version: number;
  /** "id@version" */
  ref: string;
  class: string;
  title: string;
  summary: string;
  kinds: string[];
  /** This gateway's chains (CAIP-2) the template can read. */
  chains: string[];
  params: TemplateParam[];
  returns: string;
  caveats?: string[];
  /** Attribution the data's publisher asks for. */
  notices?: string[];
  example: Record<string, string>;
}

export interface Finality {
  mode?: string;
  lagMs?: number;
  n?: number;
  commitment?: string;
  maxAgeMs?: number;
}

export interface DataChain {
  id: string;
  alias?: string;
  kind: string;
  name: string;
  blockTimeMs?: number;
  maxLagMs?: number;
  served: boolean;
  profiles: Record<string, Finality>;
}

/** A template with parameters, or a raw source document. */
export type DataRequest =
  | { template: string; params?: Record<string, string>; source?: never }
  | { source: object; template?: never; params?: never };

/** A template with parameters: what has a signed value route. */
export type TemplateRequest = {
  template: string;
  params?: Record<string, string>;
};

export interface PayloadField {
  name: string;
  offset: number;
  length: number;
  type: string;
  decimals?: number;
}

export interface DerivedSource {
  sourceId: string;
  /** The canonical source document. */
  source: object;
  canonical: string;
  mode: "exact" | "tolerance";
  /** "id@version", for a template. */
  template?: string;
  params?: Record<string, string>;
  chain?: string;
  facts?: Record<string, string>;
  /** How a keccak256 output's preimage (`Attestation.valuePreimage`) splits into fields: `decodePayload`. */
  layout?: PayloadField[];
  /** The document parsed and re-hashed by this SDK; pass it to `MolphaSDK.requestSignedData`. */
  parsed: ParsedSource;
}

export interface DryRunInput {
  name: string;
  kind: string;
  ok: boolean;
  /** The block a chain input was pinned to. */
  block?: number;
  /** The upstream's HTTP status, when it refused. */
  httpStatus?: number;
  observedAtMs?: number;
  durationMs: number;
  /** The decoded fields' names and types, never their values. */
  fields?: Record<string, string>[];
  error?: string;
}

export interface DryRun extends DerivedSource {
  /** Whether the source runs on a node now, and where it stops: never the value. */
  dryRun: {
    status: "ok" | "failed" | string;
    inputs: DryRunInput[];
    error?: { stage?: string; input?: string };
  };
}

export interface SignedRead {
  /** The template's source, derived and re-hashed by this SDK. */
  derived: DerivedSource;
  /** The signed value, for `submitAttestation` on Solana or the EVM and Starknet argument builders. */
  attestation: Attestation;
  /** x402: the gateway's `PAYMENT-RESPONSE` settlement receipt (base64), when the read was paid. */
  paymentReceipt?: string;
}

export interface DataErrorBody {
  code: string;
  message: string;
  stage?: string;
  input?: string;
}

// ---------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------

/** A refusal by the gateway (for 402, its x402 quote). */
export class MolphaDataError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly detail: {
      stage?: string;
      input?: string;
      /** Seconds, from Retry-After. */
      retryAfter?: number;
      /** x402: the gateway's PAYMENT-REQUIRED header (base64), to pay and resend. */
      paymentRequired?: string;
      /** x402: the gateway's 402 body. */
      body?: unknown;
    } = {},
  ) {
    super(message);
    this.name = "MolphaDataError";
  }
}

/** The gateway returned something that does not check out: never use the value. */
export class DataIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DataIntegrityError";
  }
}

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

const hex = (b: Uint8Array): string =>
  "0x" + Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

function bytesOf(h: string): Uint8Array {
  const s = h.startsWith("0x") || h.startsWith("0X") ? h.slice(2) : h;
  if (s.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(s))
    throw new DataIntegrityError(`not hex: ${h.slice(0, 20)}`);
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++)
    out[i] = parseInt(s.slice(2 * i, 2 * i + 2), 16);
  return out;
}

const same = (a: string, b: string): boolean =>
  a.replace(/^0x/i, "").toLowerCase() === b.replace(/^0x/i, "").toLowerCase();

/** A template's signed value route: `/v1/data/` and its id with dots as slashes, no version. */
export function templateValuePath(template: string): string {
  const id = template.split("@")[0]!;
  if (!/^[a-z0-9]+(\.[A-Za-z0-9]+)+$/.test(id))
    throw new TypeError(`not a template id: ${template}`);
  return `/v1/data/${id.split(".").join("/")}`;
}

// ---------------------------------------------------------------------------------------------
// Payload fields (decision D6)
// ---------------------------------------------------------------------------------------------

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function base58(b: Uint8Array): string {
  let n = 0n;
  for (const x of b) n = (n << 8n) | BigInt(x);
  let out = "";
  while (n > 0n) {
    out = BASE58[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const x of b) {
    if (x !== 0) break;
    out = "1" + out;
  }
  return out;
}

function unbase58(s: string): Uint8Array {
  let n = 0n;
  for (const c of s) {
    const i = BASE58.indexOf(c);
    if (i < 0) throw new RangeError(`not base58: ${s}`);
    n = n * 58n + BigInt(i);
  }
  const bytes: number[] = [];
  while (n > 0n) {
    bytes.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  for (const c of s) {
    if (c !== "1") break;
    bytes.unshift(0);
  }
  return Uint8Array.from(bytes);
}

function bigBE(b: Uint8Array): bigint {
  let n = 0n;
  for (const x of b) n = (n << 8n) | BigInt(x);
  return n;
}

function decimal(n: bigint, decimals = 0): string {
  const neg = n < 0n;
  let s = (neg ? -n : n).toString();
  if (decimals > 0) {
    s = s.padStart(decimals + 1, "0");
    s = `${s.slice(0, -decimals)}.${s.slice(-decimals)}`.replace(/\.?0+$/, "");
  }
  return (neg ? "-" : "") + s;
}

/**
 * Decode a payload with its layout, by the layout `derive()` returns: the fields of a snapshot, recomputed from
 * the signed preimage (`Attestation.valuePreimage`, which the SDK has checked to hash to the signed value).
 */
export function decodePayload(
  layout: PayloadField[],
  payload: string | Uint8Array,
): Record<string, string> {
  const p = typeof payload === "string" ? bytesOf(payload) : payload;
  const out: Record<string, string> = {};
  for (const f of layout) {
    if (f.offset < 0 || f.length <= 0 || f.offset + f.length > p.length) {
      throw new RangeError(
        `field ${f.name} (${f.offset}+${f.length}) is outside the ${p.length}-byte payload`,
      );
    }
    const b = p.subarray(f.offset, f.offset + f.length);
    const le = () => bigBE(Uint8Array.from(b).reverse());
    switch (f.type) {
      case "uint":
        out[f.name] = decimal(bigBE(b), f.decimals);
        break;
      case "int": {
        let n = bigBE(b);
        if (b[0]! & 0x80) n -= 1n << BigInt(8 * b.length);
        out[f.name] = decimal(n, f.decimals);
        break;
      }
      case "u256felts":
        out[f.name] = decimal(
          (bigBE(b.subarray(32)) << 128n) + bigBE(b.subarray(0, 32)),
          f.decimals,
        );
        break;
      case "u8":
      case "u16le":
      case "u32le":
      case "u64le":
      case "u128le":
        out[f.name] = decimal(le(), f.decimals);
        break;
      case "i32le": {
        const n = Number(le());
        out[f.name] = String(n | 0);
        break;
      }
      case "address":
        out[f.name] = hex(b.subarray(b.length - 20));
        break;
      case "pubkey":
        out[f.name] = base58(b);
        break;
      case "optionPubkey":
        out[f.name] =
          b[0] === 0 && b[1] === 0 && b[2] === 0 && b[3] === 0
            ? ""
            : base58(b.subarray(4, 36));
        break;
      case "bool":
        out[f.name] = String(b[b.length - 1] !== 0);
        break;
      case "bytes":
        out[f.name] = hex(b);
        break;
      default:
        throw new RangeError(`field ${f.name}: unknown type ${f.type}`);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// RequestAuth
// ---------------------------------------------------------------------------------------------

/**
 * The digest a consumer signs (Ed25519) for a RequestAuth signed read: keccak256("MOLPHA_REQAUTH_V1" ||
 * programId || gatewayPda || sourceId || u8 signatures || u64le authTimestamp). Read `programId` and
 * `gatewayPda` from the gateway's `GET /v1/info`, and the sourceId from `derive()`.
 */
export function requestAuthDigest(fields: {
  programId: string;
  gatewayPda: string;
  sourceId: string;
  signatures: number;
  /** Unix seconds at signing. */
  authTimestamp: number | bigint;
}): Uint8Array {
  return hashRequestAuth({
    programId: unbase58(fields.programId),
    gateway: unbase58(fields.gatewayPda),
    sourceId: fields.sourceId,
    signaturesRequired: fields.signatures,
    authTimestamp: fields.authTimestamp,
  });
}

// ---------------------------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------------------------

/**
 * How a template's signed value is paid: a session token (`Authorization: Bearer`, the session's
 * subscription), an x402 payment (`PAYMENT-SIGNATURE`), or `{ x402: true }` to ask for the quote,
 * which comes back as a `MolphaDataError` with status 402 and `detail.paymentRequired`.
 */
export type SignedReadAuth =
  { bearer: string } | { payment: string } | { x402: true };

export interface SignedReadOptions {
  /** The quorum; default {@link DEFAULT_DATA_SIGNATURES}. */
  signatures?: number;
  signal?: AbortSignal;
}

export interface MolphaDataClientOptions {
  /** The gateway; default {@link MOLPHA_DATA_URL}, this SDK build's gateway. */
  baseUrl?: string;
  fetch?: typeof fetch;
}

export class MolphaDataClient {
  private readonly base: string;
  private readonly fetchFn: typeof fetch;

  constructor(opts: MolphaDataClientOptions = {}) {
    this.base = (opts.baseUrl ?? MOLPHA_DATA_URL).replace(/\/+$/, "");
    this.fetchFn = opts.fetch ?? globalThis.fetch.bind(globalThis);
  }

  /** The chains templates may read on this gateway, with what each finality profile resolves to. */
  async chains(
    signal?: AbortSignal,
  ): Promise<{ chains: DataChain[]; defaultProfile: string }> {
    return (await this.call("/v1/data/chains", { method: "GET", signal }))
      .body as {
      chains: DataChain[];
      defaultProfile: string;
    };
  }

  async catalog(
    filter: { chain?: string; class?: string } = {},
    signal?: AbortSignal,
  ): Promise<Template[]> {
    const q = new URLSearchParams();
    if (filter.chain) q.set("chain", filter.chain);
    if (filter.class) q.set("class", filter.class);
    const r = await this.call(`/v1/data/catalog${q.size ? `?${q}` : ""}`, {
      method: "GET",
      signal,
    });
    return (r.body as { templates: Template[] }).templates;
  }

  /** One template, by id with or without its version. */
  async template(id: string, signal?: AbortSignal): Promise<Template> {
    return (
      await this.call(`/v1/data/catalog/${encodeURIComponent(id)}`, {
        method: "GET",
        signal,
      })
    ).body as Template;
  }

  /** A template's source and its `sourceId` (or a raw source checked), re-hashed here. Nothing is signed. */
  async derive(req: DataRequest, signal?: AbortSignal): Promise<DerivedSource> {
    return checkDerived(
      (await this.post("/v1/data/derive", req, signal)) as Omit<
        DerivedSource,
        "parsed"
      >,
    );
  }

  /** The source derived, then run once on a node, unsigned: whether it runs and where it stops, never the value. */
  async dryRun(req: DataRequest, signal?: AbortSignal): Promise<DryRun> {
    const d = (await this.post("/v1/data/dry-run", req, signal)) as Omit<
      DryRun,
      "parsed"
    >;
    return { ...checkDerived(d), dryRun: d.dryRun };
  }

  /**
   * A template's signed value: the template's own route (`GET /v1/data/<id>`), a round on the
   * gateway's subscription or x402 path by `auth`. The source is derived first and the round's
   * attestation is held to it: same `sourceId`, the quorum asked for, the value rendered from the
   * signed bytes by the source's output. The aggregate signature is not checked here: an on-chain
   * verifier is the authority (`@molpha/sdk/evm`, `@molpha/sdk/starknet`, or `submitAttestation`).
   */
  async readSigned(
    req: TemplateRequest,
    auth: SignedReadAuth,
    opts: SignedReadOptions = {},
  ): Promise<SignedRead> {
    if (!req || typeof (req as { template?: unknown }).template !== "string") {
      throw new TypeError(
        "readSigned takes a template; sign a raw source with MolphaSDK.requestSignedData(derived.parsed)",
      );
    }
    const signatures = opts.signatures ?? DEFAULT_DATA_SIGNATURES;
    const derived = await this.derive(
      { template: req.template, params: req.params ?? {} },
      opts.signal,
    );
    const q = new URLSearchParams(req.params ?? {});
    q.set("signaturesRequired", String(signatures));
    const res = await this.call(
      `${templateValuePath(derived.template ?? req.template)}?${q}`,
      {
        method: "GET",
        headers: authHeaders(auth),
        signal: opts.signal,
      },
    );
    const named = res.headers.get("molpha-source-id");
    if (named && !same(named, derived.sourceId)) {
      throw new DataIntegrityError(
        `the gateway ran source ${named}, not the derived ${derived.sourceId}`,
      );
    }
    const json = res.body as GatewaySignedDataResponse;
    if (json?.status !== "completed" || !json.data) {
      throw new DataIntegrityError(
        `the gateway answered without a completed round (status ${String(json?.status)})`,
      );
    }
    let attestation: Attestation;
    try {
      attestation = toResult(json.data, {
        sourceId: bytesToHex(derived.parsed.id),
        signaturesRequired: signatures,
        source: derived.parsed,
      });
    } catch (err) {
      throw new DataIntegrityError(
        err instanceof Error ? err.message : String(err),
      );
    }
    const receipt = res.headers.get("payment-response");
    return {
      derived,
      attestation,
      ...(receipt ? { paymentReceipt: receipt } : {}),
    };
  }

  private async post(
    path: string,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const r = await this.call(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
    return r.body;
  }

  private async call(
    path: string,
    init: RequestInit,
  ): Promise<{ body: unknown; headers: Headers }> {
    // Never send cookies: the gateway authenticates with headers only.
    const res = await this.fetchFn(`${this.base}${path}`, {
      ...init,
      credentials: "omit",
    });
    const text = await res.text();
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      throw new MolphaDataError(
        res.status,
        "BAD_RESPONSE",
        `the gateway answered HTTP ${res.status} with a body that is not JSON`,
      );
    }
    if (res.ok) return { body, headers: res.headers };
    const retry = Number(res.headers.get("retry-after"));
    const retryAfter = Number.isFinite(retry) && retry > 0 ? retry : undefined;
    if (res.status === 402) {
      throw new MolphaDataError(
        402,
        "PAYMENT_REQUIRED",
        "the gateway asks for an x402 payment",
        {
          paymentRequired: res.headers.get("payment-required") ?? undefined,
          body,
        },
      );
    }
    // The data routes answer {error: {code, message, …}}; a round (the execute routes behind a
    // template's value) answers {status: "error", error: "<message>"}.
    const e = (body as { error?: DataErrorBody | string } | undefined)?.error;
    if (typeof e === "string") {
      throw new MolphaDataError(res.status, "ROUND_FAILED", e, { retryAfter });
    }
    throw new MolphaDataError(
      res.status,
      e?.code ?? "HTTP_ERROR",
      e?.message ?? `HTTP ${res.status}`,
      {
        stage: e?.stage,
        input: e?.input,
        retryAfter,
      },
    );
  }
}

/** Re-hash a derived source: its canonical bytes must parse and hash to the `sourceId` it came with. */
function checkDerived<T extends Omit<DerivedSource, "parsed">>(
  d: T,
): T & { parsed: ParsedSource } {
  let parsed: ParsedSource;
  try {
    parsed = parseSource(d.source);
  } catch (err) {
    throw new DataIntegrityError(
      `the derived source is not a valid source: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!same(parsed.idHex, d.sourceId)) {
    throw new DataIntegrityError(
      `the derived source hashes to ${parsed.idHex}, not to the sourceId ${d.sourceId}`,
    );
  }
  return { ...d, parsed };
}

function authHeaders(auth: SignedReadAuth): Record<string, string> {
  if ("bearer" in auth) return { authorization: `Bearer ${auth.bearer}` };
  if ("payment" in auth) return { "payment-signature": auth.payment };
  return {};
}
