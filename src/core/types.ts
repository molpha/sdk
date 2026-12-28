/**
 * Public protocol types (spec §8). Kept dependency-free so they can be imported
 * from any entry point.
 *
 * Hex convention: every `*Id`, bitmap, scalar and address field typed `string` is plain
 * lowercase hex without a `0x` prefix unless documented otherwise.
 */

/** A registered oracle node as returned by the gateway. */
export interface Node {
  /** Position in the registry snapshot; bit `index` of a round's node bitmap. */
  index: number;
  peerId: string;
  address: string;
  /** Node secp256k1 public key (hex). Used for ECDH config encryption. */
  signingKey: string;
}

/**
 * Node-key material that must be authenticated before private API encryption. Secrets are
 * encrypted for every node of the registry, because the committee is not known until the
 * gateway has assigned the round's timestamp.
 */
export interface NodeKeyVerifierArgs {
  /** 32-byte source id, hex. */
  sourceId: string;
  /** On-chain registry version the gateway round is bound to. */
  registryVersion: number;
  /** Every node index of that registry version, ascending. */
  nodeIndexes: readonly number[];
  /** Gateway-provided nodes, one per index, whose keys must be authenticated. */
  nodes: readonly Node[];
}

/**
 * Authenticates gateway-provided node encryption keys. Throwing fails the
 * private API request before secrets are encrypted or posted.
 */
export type NodeKeyVerifier = (
  args: NodeKeyVerifierArgs,
) => void | Promise<void>;

/** ECDH-wrapped private source sent to selected nodes. */
export interface EncKeyBundle {
  ephemeralPub: string;
  nonceSym: string;
  ciphertext: string;
  /** nodeIndex -> hex(nonceEnv || wrappedSymKey) */
  envelopes: Record<string, string>;
}

/** Signs a 32-byte message and returns a 64-byte ed25519 signature. */
export type Signer = (message: Uint8Array) => Promise<Uint8Array>;

/**
 * On-chain registry fields a gateway selection round is bound to. `registryVersion`
 * comes from `RegistryState.current_version`; `redundancyBuffer` and `nodeCount` from
 * the version-addressed `Registry` snapshot.
 */
export interface RegistrySelectionConfig {
  registryVersion: number;
  /**
   * Selection padding: `min(nodeQuorum + redundancyBuffer, live members)`, where the node quorum is
   * `signaturesRequired`, less one for a provider round (`requireProvider`).
   */
  redundancyBuffer: number;
  /**
   * `Registry.node_count` of the snapshot: its node slot count, holes included (a removed node
   * leaves a hole and every other node keeps its slot). Optional for standalone callers; when absent
   * the gateway node-list length is used.
   */
  nodeCount?: number;
  /**
   * Slots of the snapshot that hold a live node, ascending. The committee is drawn over these
   * and `min(nodeQuorum + redundancyBuffer, liveSlots.length)` is its size. Absent means
   * no holes are known: every slot below `nodeCount` is live.
   */
  liveSlots?: number[];
}

/**
 * Aggregate Schnorr signature in the commitment-address form the program verifies over
 * the attestation message (see `attestationMessageHash`).
 */
export interface SchnorrSignature {
  /** 32-byte scalar, hex. */
  s: string;
  /** 20-byte commitment address, hex. */
  commitmentAddr: string;
  /** 8-byte big-endian bitmap of the nodes that signed, hex: bit `i` is node slot `i` of the registry version. */
  nodeBitmap: string;
  /**
   * Number of the provider key that also signed, 0 when no provider did. It names a `ProviderKey`
   * account, not the provider: a provider can hold two keys, and its member id is on the account.
   */
  providerKeyId: number;
}

/** Signed oracle attestation payload (cross-VM `AttestationPayload`). */
export interface AttestationPayload {
  /** 32-byte packed value, hex — the bytes covered by the signature. */
  value: string;
  /** 32-byte source id, hex (`deriveSourceId(source)`): the keccak256 of the source's canonical bytes. */
  sourceId: string;
  registryVersion: number;
  signaturesRequired: number;
  /** Gateway-assigned round time in unix MILLISECONDS (u64). Divide by 1000 for seconds. */
  timestamp: number;
}

/**
 * Threshold-signed oracle attestation from a completed gateway round, ready to submit on-chain.
 * Matches the cross-VM `Attestation` (`payload` + `signature`). `value` and `fresh` are gateway
 * metadata and are not part of the signed struct.
 */
export interface Attestation {
  /**
   * The round's ID (`0x` hex), derived from the signed payload: requests for one feed in one 100 ms tick
   * share it. The round archive serves the round, and for a source with a policy each node's receipt of
   * it, under this ID (read service `GET /v1/rounds/{roundId}`). Set on results of the gateway client.
   */
  roundId?: string;
  payload: AttestationPayload;
  signature: SchnorrSignature;
  /** Human-readable value, rendered from the signed value by the source's output (not signed). */
  value: string;
  /** Whether the value was freshly fetched this round. */
  fresh: boolean;
  /**
   * For a source with a `keccak256` output: the bytes that were hashed to `payload.value`, hex. The
   * gateway does not store it, so this is its only copy; submitting the attestation to Solana passes
   * it as the raw value (at most 256 bytes) so the feed stores the preimage's hash with its kind.
   */
  valuePreimage?: string;
  /**
   * For a source with a policy (node-client docs/policy.md): `conclusive`, the value is the source's
   * result; or `fallback`, the policy concluded INCONCLUSIVE and the value is its declared fallback.
   * Both are signed under the source's ID. Read from the signed value, as `readOutcome` reads it: a
   * value among the source's `fallbackWords` is `fallback`, whatever the gateway's (unsigned) label says.
   * With a reachable fallback (see the analysis) a result can equal the fallback and reads as one.
   */
  outcome?: "conclusive" | "fallback";
  /** The INCONCLUSIVE reason code of a fallback, `0x01`, when the gateway's label agrees with the value. Not signed. */
  reason?: string;
}

/**
 * Registry selection policy as advertised by the gateway's `GET /v1/nodes`.
 *
 * Advisory only — the authoritative values come from the on-chain registry read
 * ({@link RegistrySelectionConfig}). Useful to gateway-only callers with no Solana
 * connection, who otherwise cannot size a paid source's eligible set.
 */
export interface RegistryInfo {
  /** `RegistryState.current_version`. */
  version: number;
  /**
   * Live nodes: what the committee is drawn over. Each node's `index` is its registry slot, and
   * removed nodes leave holes, so indexes can reach past this count (see `slotCount`).
   */
  nodeCount: number;
  /** Node slots of the snapshot, holes included: every node index is below it. */
  slotCount?: number;
  redundancyBuffer: number;
}

/** `GET /v1/nodes` payload: the peer set plus the advisory registry policy. */
export interface NodesInfo {
  nodes: Node[];
  /** Absent when the gateway could not read the chain. */
  registry?: RegistryInfo;
}

/** EIP-712 domain fields of the token contract that settles a source payment. */
export interface AssetDomain {
  name: string;
  version: string;
}

/**
 * Signs a 32-byte EIP-712 digest, returning a 65-byte `r || s || v` signature.
 * Private keys never leave the caller's process.
 */
export interface EvmSigner {
  /** 0x-prefixed 20-byte address that funds the authorizations. */
  address: string;
  signDigest(digest: Uint8Array): Promise<Uint8Array>;
}

/** A paywalled API source's own payment terms, read from its HTTP 402. */
export interface UpstreamTerms {
  x402Version: 1 | 2;
  /** The source's `accepts` entry, echoed verbatim in the signed payload. */
  requirements: Record<string, unknown>;
  /** The source's network id, as it wrote it (CAIP-2 or an x402 v1 name). */
  network: string;
  chainId: number;
  /** Token contract, 0x-prefixed — the EIP-712 verifying contract. */
  asset: string;
  payTo: string;
  /** Price per source call, in token base units. */
  amount: string;
  maxTimeoutSeconds: number;
  domain: AssetDomain;
  /** The source URL these terms were read from. */
  resource: string;
  /**
   * The source's `payment-identifier` extension (x402 idempotency), when it declares one. A source that
   * requires it rejects a payment without an identifier, so each authorization echoes the declaration
   * with its own `info.id`.
   */
  paymentIdentifier?: { info: Record<string, unknown>; schema?: unknown };
}

/**
 * The gateway's relayed quote for a paywalled source, from `extensions.upstream`
 * of a 402 response. It carries no payment terms of its own: the price, recipient
 * and network come from the source's own 402, which the caller reads directly.
 */
export interface UpstreamQuote {
  /** The integrated provider whose paid host this is, when it is one. */
  provider?: string;
  resource: string;
  signaturesRequired: number;
  redundancyBuffer: number;
  nodeCount: number;
  /**
   * Source fetches this round may perform, and so authorizations to sign:
   * `min(nodeQuorum + redundancyBuffer, live members)`, with one node less in a provider round.
   */
  eligibleSetSize: number;
  supportedX402Versions: number[];
  /** The source's own rejection detail, when a round hit the paywall the hard way. */
  error?: string;
}

/** Pays an API source that is itself x402-paywalled. */
export interface SourcePaymentOptions {
  /** Wallet that funds the source calls (see `createEvmSignerFromPrivateKey`). */
  signer: EvmSigner;
  /** Terms to use instead of probing the source for its 402. */
  terms?: UpstreamTerms;
  /** EIP-712 domain override for sources that omit `extra.name` / `extra.version`. */
  assetDomain?: AssetDomain;
}
