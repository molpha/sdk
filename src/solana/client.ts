/**
 * `MolphaSolanaClient` — consumer on-chain surface only (subscribe, extend,
 * submitAttestation, readFeed/readPlan/readSubscription/readRegistry,
 * getRegistrySelectionConfig, verifyAttestation/verifyProvenance, verifyNodeKeysForPrivateApi).
 * Built from an Anchor `Program` over the vendored IDL.
 */
import {
  AnchorProvider,
  Program,
  type Idl,
  type Wallet,
  web3,
} from "@anchor-lang/core";
import { keccak_256 } from "@noble/hashes/sha3.js";
import BN from "bn.js";
import type { Address } from "@solana/kit";
import { type CoalitionKey, computeCoalitionKey } from "../core/coalition.js";
import { bytesToHex, hexToBytes, toFixedBytes } from "../core/encoding.js";
import {
  normalizeSecp256k1PublicKeyHex,
  secp256k1PublicKeyFromCoordinates,
} from "../core/nodeKeys.js";
import type {
  Attestation,
  Node,
  NodeKeyVerifierArgs,
  RegistrySelectionConfig,
  SchnorrSignature,
} from "../core/types.js";
import { nodeQuorum } from "../core/selection.js";
import {
  type ProviderKeyView,
  type RegistryStateView,
  type RegistryView,
  type SignerKey,
  AttestationError,
  assertProviderKeyActive,
  bitmapToIndices,
  decodeProviderKeyAccount,
  decodeRegistryAccount,
  liveSlots,
  namedProviderKey,
  registrySigner,
  resolveSignerKeys,
} from "./accounts.js";
import { verifyAttestation, verifyProvenance } from "./verify.js";
import {
  getAssociatedTokenAddressSync,
  setComputeUnitLimit,
  setComputeUnitPrice,
  SYSTEM_PROGRAM_ADDRESS,
  TOKEN_PROGRAM_ADDRESS,
  toPublicKey,
  toSolanaAddress,
  type SolanaAddress,
  type SolanaConnection,
} from "./kit.js";
import {
  feedPda,
  memberPda,
  planPda,
  protocolConfigPda,
  providerKeyPda,
  registryPda,
  registryStatePda,
  subscriptionPda,
} from "./pdas.js";
import { MOLPHA_IDL, MOLPHA_PROGRAM_ADDRESS } from "../../idl/index.js";
import {
  PlanType,
  planIdFromVariant,
  planVariant,
  type PlanId,
} from "./plans.js";

export { PlanType, type PlanId } from "./plans.js";

/** The most a transaction may request; the fallback when the signer count is unknown. */
const MAX_COMPUTE_UNIT_LIMIT = 1_400_000;

/**
 * Compute units to request for a `submit_attestation` carrying `signerCount` signatures.
 *
 * The program's LiteSVM benchmark measures about `46k + 8.6k` units per signer (115k at 8 signers,
 * 150k at 12, 201k at 18), 7-10 times less than the 1.4M maximum. That matters once a priority fee is attached, because it is
 * priced per requested unit, and for how the scheduler packs blocks. The estimate adds 15% and a
 * fixed 10k: the program's selection check costs a little more on some registries than the
 * benchmark's, and a limit that is hit fails the transaction for good.
 */
export function estimateSubmitComputeUnits(signerCount: number): number {
  if (!Number.isInteger(signerCount) || signerCount < 1)
    return MAX_COMPUTE_UNIT_LIMIT;
  const measured = 43_000 + 9_200 * signerCount;
  return Math.min(Math.round(measured * 1.15) + 10_000, MAX_COMPUTE_UNIT_LIMIT);
}

/**
 * Compute-unit limit for one transaction that carries a `submit_attestation` per entry of
 * `signerCounts`: the same margin as {@link estimateSubmitComputeUnits} on the sum, with the fixed
 * 10k once for the transaction.
 */
export function estimateSubmitBatchComputeUnits(
  signerCounts: number[],
): number {
  if (
    signerCounts.length === 0 ||
    signerCounts.some((n) => !Number.isInteger(n) || n < 1)
  ) {
    return MAX_COMPUTE_UNIT_LIMIT;
  }
  const measured = signerCounts.reduce((sum, n) => sum + 43_000 + 9_200 * n, 0);
  return Math.min(Math.round(measured * 1.15) + 10_000, MAX_COMPUTE_UNIT_LIMIT);
}

/**
 * Bytes of `submit_attestation` instruction data with no raw value: the 8 byte discriminator, the
 * payload (32 + 32 + 4 + 1 + 8), the signature (32 + 20 + 8 + 4), the empty `Option` and the
 * coalition key (32 + 32).
 */
export const SUBMIT_INSTRUCTION_DATA_BYTES = 214;

const PLACEHOLDER_BLOCKHASH = "11111111111111111111111111111111";

/** Bytes of a compact-u16 length prefix. */
const shortVecBytes = (n: number): number =>
  n < 0x80 ? 1 : n < 0x4000 ? 2 : 3;

/**
 * Serialized size of a legacy transaction with one signature (the fee payer's). It is computed from
 * the compiled message, not by serializing it: web3.js serializes into a fixed 1232 byte buffer and
 * throws for exactly the transactions this has to measure.
 */
function transactionSize(
  payer: web3.PublicKey,
  instructions: web3.TransactionInstruction[],
): number {
  const tx = new web3.Transaction();
  tx.feePayer = payer;
  tx.recentBlockhash = PLACEHOLDER_BLOCKHASH;
  tx.add(...instructions);
  const message = tx.compileMessage();
  const keys = message.accountKeys.length;
  // signatures (count + one), header, account keys, recent blockhash, instruction count
  let size =
    1 +
    64 +
    3 +
    shortVecBytes(keys) +
    32 * keys +
    32 +
    shortVecBytes(message.instructions.length);
  message.instructions.forEach((compiled, i) => {
    const dataBytes = instructions[i]!.data.length;
    size +=
      1 +
      shortVecBytes(compiled.accounts.length) +
      compiled.accounts.length +
      shortVecBytes(dataBytes) +
      dataBytes;
  });
  return size;
}

/** What changes the size of a submit transaction; see {@link estimateSubmitTransactionSize}. */
export interface SubmitSizeOptions {
  distinctSigners?: number;
  priorityFee?: boolean;
  /** The attestations are signed by a provider, all with the same key. */
  providerRound?: boolean;
}

/**
 * Serialized size of a transaction with `count` attestations of `signerCount` signers each, to plan
 * a batch before there is one. `submit_attestation` takes no node accounts (the program reads the
 * nodes' keys from the registry snapshot), so the size does not depend on `signerCount` or
 * `opts.distinctSigners`; both are kept so existing callers still compile. A provider round names one
 * more account, the provider's key: set `opts.providerRound` when the batch is signed by a provider.
 */
export function estimateSubmitTransactionSize(
  count: number,
  signerCount: number,
  opts: SubmitSizeOptions = {},
): number {
  const key = () => web3.Keypair.generate().publicKey;
  const [payer, registry, feed, protocolConfig, program] = [
    key(),
    key(),
    key(),
    key(),
    key(),
  ];
  // Anchor's placeholder for an optional account that is not passed is the program id.
  const providerKey = opts.providerRound ? key() : program;
  void signerCount;
  const instructions: web3.TransactionInstruction[] = [setComputeUnitLimit(1)];
  if (opts.priorityFee) instructions.push(setComputeUnitPrice(1));
  for (let i = 0; i < count; i++) {
    instructions.push(
      new web3.TransactionInstruction({
        programId: program,
        keys: [
          { pubkey: payer, isSigner: true, isWritable: true },
          { pubkey: registry, isSigner: false, isWritable: false },
          { pubkey: providerKey, isSigner: false, isWritable: false },
          { pubkey: feed, isSigner: false, isWritable: true },
          { pubkey: protocolConfig, isSigner: false, isWritable: false },
          {
            pubkey: new web3.PublicKey(SYSTEM_PROGRAM_ADDRESS),
            isSigner: false,
            isWritable: false,
          },
        ],
        data: Buffer.alloc(SUBMIT_INSTRUCTION_DATA_BYTES),
      }),
    );
  }
  return transactionSize(payer, instructions);
}

/** The most attestations of `signerCount` signers that fit in one transaction; see {@link estimateSubmitTransactionSize}. */
export function maxAttestationsPerTransaction(
  signerCount: number,
  opts: SubmitSizeOptions = {},
): number {
  let count = 0;
  while (
    estimateSubmitTransactionSize(count + 1, signerCount, opts) <=
    web3.PACKET_DATA_SIZE
  )
    count++;
  return count;
}

/**
 * How long a registry or provider key read is reused. A registry version's node list and a provider
 * key never change; a version's grace period and a key's revocation are written later.
 */
const ACCOUNT_CACHE_MS = 30_000;
/** Cap on remembered coalition keys, so a long-lived client stays bounded. */
const KEY_CACHE_LIMIT = 8_192;
/** How long a recent-prioritization-fee read is reused. */
const PRIORITY_FEE_CACHE_MS = 5_000;
/** Percentile of recent fees for `priorityFeeMicroLamports: "auto"`, and the most it will pay. */
const AUTO_FEE_PERCENTILE = 0.75;
const AUTO_FEE_CAP_MICRO_LAMPORTS = 1_000_000;
type Commitment = NonNullable<
  ConstructorParameters<typeof AnchorProvider>[2]
>["commitment"];

export interface SubscribeResult {
  signature: string;
  /** USDC base units actually debited from the owner for this subscription. */
  pricePaid: bigint;
}

export interface PlanInfo {
  planType: PlanType;
  /** Subscription price in USDC base units (raw u64, e.g. 1_000_000 = 1 USDC at 6 decimals). */
  subscriptionPrice: bigint;
  maxSigners: number;
  maxDelegates: number;
  /** Rounds a subscription on this plan may settle per period. */
  maxRounds: bigint;
  privateApiEnabled: boolean;
  isActive: boolean;
}

/**
 * On-chain `Subscription`. The program does not track usage (round quota is counted by the
 * gateway's off-chain outbox), so there is no on-chain "rounds used" figure to read.
 */
export interface SubscriptionInfo {
  owner: Address;
  planType: PlanType;
  /** Unix timestamp (seconds) until which the subscription is valid. */
  validUntil: bigint;
  /** Round quota per plan snapshot — enforced by the gateway at admission, not on chain. */
  maxRounds: bigint;
  delegateCount: number;
  maxDelegates: number;
  maxSigners: number;
}

export interface SubmitResult {
  signature: string;
  /** Feed PDA written by this submit (`["molpha_feed", sourceId, [signaturesRequired], submitter]`). */
  feed: Address;
}

/** What {@link MolphaSolanaClient.submitAttestations} returns. */
export interface SubmitAttestationsResult extends SubmitResult {
  /** Attestations in the transaction. They were applied in timestamp order. */
  count: number;
}

/**
 * Thrown by {@link MolphaSolanaClient.submitAttestations} when the attestations do not fit in one
 * transaction. Nothing was sent: submit the first `fits` of them (oldest first) and the rest apart.
 */
export class BatchTooLargeError extends RangeError {
  constructor(
    /** How many of the attestations, oldest first, do fit. */
    readonly fits: number,
    /** The serialized size of the whole batch, in bytes. */
    readonly size: number,
    /** The largest transaction the network accepts, in bytes. */
    readonly limit: number,
    readonly count: number,
  ) {
    super(
      `${count} attestations need a ${size} byte transaction, over the ${limit} byte limit; ${fits} fit`,
    );
    this.name = "BatchTooLargeError";
  }
}

/**
 * On-chain `Feed` (Anchor-decoded). `value` is always the signed
 * `AttestationPayload.value` (32 bytes): the oracle value itself when `valueKind` is
 * `value`, or `keccak256(rawValue)` when it is `hash` (the preimage travelled in the
 * submitting instruction). For a tolerance-mode source it is a two's-complement `int256`
 * (see `decodeInt256` / `formatInt256Decimal`).
 */
export interface FeedAccount {
  sourceId: number[];
  value: Uint8Array | number[];
  valueKind: { value: Record<string, never> } | { hash: Record<string, never> };
  submitter: Address;
  /** u64 unix MILLISECONDS (the round's gateway-assigned timestamp). */
  timestamp: BN;
  signaturesRequired: number;
  /** u64: bit `i` is node slot `i` of the registry version. */
  nodeBitmap: BN;
  /** Number of the provider key that signed, 0 when no provider did. */
  providerKeyId: number;
  registryVersion: number;
  bump: number;
}

/** Anchor-encoded `SubmitAttestationArgs` (camelCase field names). */
export interface SubmitAttestationArgs {
  attestation: {
    payload: {
      value: number[];
      sourceId: number[];
      registryVersion: number;
      signaturesRequired: number;
      timestamp: BN;
    };
    signature: {
      aggSigS: number[];
      commitment: number[];
      nodeBitmap: BN;
      providerKeyId: number;
    };
  };
  /** Optional preimage when `payload.value` is `keccak256(rawValue)`. */
  rawValue: Uint8Array | null;
  coalitionKey: { x: number[]; y: number[] };
}

export interface SubmitAttestationOptions {
  /**
   * Compute-unit limit. Defaults to {@link estimateSubmitComputeUnits} for the aggregate's signer
   * count, not the 1.4M maximum.
   */
  computeUnitLimit?: number;
  /**
   * Priority fee in micro-lamports per compute unit. A number is used as given; `"auto"` takes the
   * 75th percentile of the fees recently paid by transactions that wrote the feed, capped at 1
   * lamport per unit. Omitted: no priority fee, which is right on a quiet cluster. Raise it (or
   * use `"auto"`) when submits are dropped under load.
   */
  priorityFeeMicroLamports?: number | "auto";
  /**
   * Precomputed signer coalition key. When omitted, the client sums the signers' secp256k1 keys:
   * the nodes' from the round's registry snapshot and the provider's from its `ProviderKey` account
   * ({@link computeCoalitionKey}).
   */
  coalitionKey?: CoalitionKey;
  /**
   * Optional value preimage (maximum 256 bytes). Its keccak256 digest must equal
   * `attestation.payload.value`; the program stores that digest with `valueKind.hash`.
   */
  rawValue?: Uint8Array;
}

/** Options for {@link MolphaSolanaClient.submitAttestations}. */
export type SubmitAttestationsOptions = Pick<
  SubmitAttestationOptions,
  "computeUnitLimit" | "priorityFeeMicroLamports"
>;

/** The `Member` fields read here: a node's current secp256k1 key. */
interface MemberAccount {
  x: number[];
  y: number[];
}

type AccountCache<T> = Map<number, { at: number; value: Promise<T> }>;

/** The entry for `id`, read again after {@link ACCOUNT_CACHE_MS}. A failed read is not kept. */
function cached<T>(
  cache: AccountCache<T>,
  id: number,
  read: () => Promise<T>,
): Promise<T> {
  const now = Date.now();
  const hit = cache.get(id);
  if (hit && now - hit.at < ACCOUNT_CACHE_MS) return hit.value;
  const value = read();
  cache.set(id, { at: now, value });
  value.catch(() => {
    if (cache.get(id)?.value === value) cache.delete(id);
  });
  return value;
}

interface CreateClientOpts {
  connection: SolanaConnection;
  wallet: Wallet;
  programId?: SolanaAddress;
  idl?: Idl;
  commitment?: Commitment;
}

export class MolphaSolanaClient {
  // Registry and provider key reads are shared by every submit that names the same registry version
  // or key, so a fleet of feeds reads them once. Promises are cached, so concurrent submits
  // coalesce; a failed read is dropped and retried by the next call.
  private readonly registryCache: AccountCache<RegistryView> = new Map();
  private readonly providerKeyCache: AccountCache<ProviderKeyView> = new Map();
  private readonly coalitionCache = new Map<string, CoalitionKey>();
  private priorityFeeCache?: { at: number; value: Promise<number> };

  private constructor(
    private readonly program: Program,
    private readonly provider: AnchorProvider,
    readonly programId: Address,
  ) {}

  static create(opts: CreateClientOpts): MolphaSolanaClient {
    const programId = toSolanaAddress(opts.programId ?? MOLPHA_PROGRAM_ADDRESS);
    const provider = new AnchorProvider(opts.connection, opts.wallet, {
      commitment: opts.commitment ?? "confirmed",
    });
    // Anchor reads the program id from `idl.address`; override it so the
    // caller-supplied programId always wins without mutating the vendored copy.
    const idl: Idl = { ...(opts.idl ?? MOLPHA_IDL), address: programId };
    const program = new Program(idl, provider);
    return new MolphaSolanaClient(program, provider, programId);
  }

  private get wallet(): Address {
    return toSolanaAddress(this.provider.wallet.publicKey);
  }

  /** Anchor's method/account namespaces are untyped without an IDL type param. */
  private get methods(): any {
    return this.program.methods;
  }
  private get accounts(): any {
    return this.program.account;
  }

  /**
   * Current registry version plus the selection inputs of that snapshot
   * (`redundancy_buffer`, `node_count` = slots with holes, and the live slots the committee is
   * drawn over). Two account reads: `RegistryState`, then the
   * version-addressed `Registry`. Prefer this over {@link getRegistryVersion} when
   * deriving gateway selection bitmaps.
   */
  async getRegistrySelectionConfig(): Promise<
    Required<RegistrySelectionConfig>
  > {
    const state = await this.fetchRegistryState();
    const registry = await this.fetchRegistry(state.currentVersion);
    return {
      registryVersion: state.currentVersion,
      redundancyBuffer: registry.redundancyBuffer,
      nodeCount: registry.nodeCount,
      liveSlots: liveSlots(registry),
    };
  }

  async getRegistryVersion(): Promise<number> {
    return (await this.fetchRegistryState()).currentVersion;
  }

  /** Read an immutable registry snapshot; defaults to the current version. */
  async readRegistry(version?: number): Promise<RegistryView> {
    const target = version ?? (await this.fetchRegistryState()).currentVersion;
    return this.fetchRegistry(target);
  }

  /** Read a provider key by its number (an attestation's `providerKeyId`), or `null` if there is none. */
  async readProviderKey(keyId: number): Promise<ProviderKeyView | null> {
    const address = providerKeyPda(keyId, this.programId);
    const data = await this.fetchAccountData(
      address,
      "ProviderKey",
      `Provider key ${keyId}`,
    );
    return data && decodeProviderKeyAccount(data);
  }

  /**
   * Verify an attestation off chain, without sending anything: reads the registry version and the
   * provider key it names and runs the program's checks ({@link verifyAttestation}). Throws
   * {@link AttestationError} for the rule that refused it. Freshness, source, quorum and replay policy
   * stay with the caller.
   */
  async verifyAttestation(attestation: Attestation): Promise<void> {
    const { registry, providerKey } = await this.readSigners(attestation);
    verifyAttestation(attestation, registry, providerKey);
  }

  /**
   * {@link MolphaSolanaClient.verifyAttestation}, then require that the provider with member id
   * `providerId` (the number `source.provenance.provider` names) signed.
   */
  async verifyProvenance(
    attestation: Attestation,
    providerId: number,
  ): Promise<void> {
    const { registry, providerKey } = await this.readSigners(attestation);
    verifyProvenance(attestation, registry, providerKey, providerId);
  }

  /** The accounts an attestation's signers are resolved from, read fresh. */
  private async readSigners(attestation: Attestation) {
    const { providerKeyId } = attestation.signature;
    const [registry, providerKey] = await Promise.all([
      this.fetchRegistry(attestation.payload.registryVersion),
      providerKeyId === 0 ? null : this.readProviderKey(providerKeyId),
    ]);
    return { registry, providerKey };
  }

  /** Fetch a plan's on-chain terms, including the USDC `subscriptionPrice` charged on `subscribe`. */
  async getPlan(plan: PlanType): Promise<PlanInfo> {
    const info = await this.readPlan(plan);
    if (!info) {
      throw new Error(`plan account not found for ${PlanType[plan] ?? plan}`);
    }
    return info;
  }

  /** Read a plan account, or `null` if it has not been initialized. */
  async readPlan(plan: PlanType): Promise<PlanInfo | null> {
    const account = await this.accounts.plan.fetchNullable(
      planPda(plan as PlanId, this.programId),
    );
    return account ? this.decodePlan(account) : null;
  }

  /** Read an owner's subscription, or `null` if they have not subscribed. */
  async readSubscription(
    owner: SolanaAddress = this.wallet,
  ): Promise<SubscriptionInfo | null> {
    const account = await this.accounts.subscription.fetchNullable(
      subscriptionPda(owner, this.programId),
    );
    if (!account) return null;
    return {
      owner: toSolanaAddress(account.owner),
      planType: planIdFromVariant(account.planType) as unknown as PlanType,
      validUntil: BigInt(account.validUntil.toString()),
      maxRounds: BigInt(account.maxRounds.toString()),
      delegateCount: account.delegateCount,
      maxDelegates: account.maxDelegates,
      maxSigners: account.maxSigners,
    };
  }

  /**
   * Subscribe to a plan. This **debits USDC** from the owner: the plan's
   * `subscriptionPrice` is transferred to the protocol treasury on-chain.
   *
   * Payment is explicit and must be confirmed: pass `maxPriceUsdc` (USDC base
   * units) as the most you agree to pay. The SDK reads the live on-chain price
   * and aborts before sending the transaction if it exceeds that amount, so a
   * price change between display and confirmation can never silently overcharge.
   * The amount actually paid is returned as `pricePaid`.
   *
   * Use {@link getPlan} to display the current price to the user beforehand.
   */
  async subscribe(
    plan: PlanType,
    opts: { maxPriceUsdc: bigint | number | BN; ownerUsdc?: SolanaAddress },
  ): Promise<SubscribeResult> {
    const planId = plan as PlanId;
    const owner = this.wallet;
    const { usdcMint, treasury } = await this.fetchProtocolTokens();
    const price = await this.confirmPlanPrice(
      planId,
      opts.maxPriceUsdc,
      "subscribe",
    );
    const ownerUsdc =
      opts.ownerUsdc ?? getAssociatedTokenAddressSync(usdcMint, owner);

    const signature = await this.methods
      .subscribe(planVariant(planId))
      .accountsPartial({
        owner,
        protocolConfig: protocolConfigPda(this.programId),
        plan: planPda(planId, this.programId),
        subscription: subscriptionPda(owner, this.programId),
        ownerUsdc,
        treasury,
        systemProgram: SYSTEM_PROGRAM_ADDRESS,
        tokenProgram: TOKEN_PROGRAM_ADDRESS,
      })
      .rpc();
    return { signature, pricePaid: price };
  }

  /**
   * Extend the current subscription for another period. Like {@link subscribe}
   * this **debits USDC** (the plan's `subscriptionPrice`) and requires explicit
   * payment confirmation via `maxPriceUsdc`.
   */
  async extendSubscription(opts: {
    maxPriceUsdc: bigint | number | BN;
    ownerUsdc?: SolanaAddress;
  }): Promise<SubscribeResult> {
    const owner = this.wallet;
    const subscription = subscriptionPda(owner, this.programId);
    const sub = await this.accounts.subscription.fetch(subscription);
    const planId = planIdFromVariant(sub.planType);
    const { usdcMint, treasury } = await this.fetchProtocolTokens();
    const price = await this.confirmPlanPrice(
      planId,
      opts.maxPriceUsdc,
      "extendSubscription",
    );
    const ownerUsdc =
      opts.ownerUsdc ?? getAssociatedTokenAddressSync(usdcMint, owner);

    const signature = await this.methods
      .extendSubscription()
      .accountsPartial({
        owner,
        protocolConfig: protocolConfigPda(this.programId),
        subscription,
        plan: planPda(planId, this.programId),
        ownerUsdc,
        treasury,
        tokenProgram: TOKEN_PROGRAM_ADDRESS,
      })
      .rpc();
    return { signature, pricePaid: price };
  }

  /**
   * Read the live on-chain plan price and verify it does not exceed the amount
   * the caller agreed to pay. Returns the price (USDC base units) on success.
   */
  private async confirmPlanPrice(
    planId: PlanId,
    maxPriceUsdc: bigint | number | BN,
    method: string,
  ): Promise<bigint> {
    const max = toUsdcBaseUnits(maxPriceUsdc, "maxPriceUsdc");
    const plan = await this.accounts.plan.fetch(
      planPda(planId, this.programId),
    );
    const price = BigInt(plan.subscriptionPrice.toString());
    if (price > max) {
      throw new Error(
        `${method}: plan price ${price} USDC base units exceeds the confirmed maximum ${max}. ` +
          "The on-chain price may have changed — re-confirm the current price before paying.",
      );
    }
    return price;
  }

  /**
   * Submit a gateway attestation via `submit_attestation`. The feed account for
   * `(sourceId, signaturesRequired, submitter)` is created on first use.
   *
   * The instruction takes the round's `Registry` snapshot, the `ProviderKey` account when the
   * attestation names one, and a {@link CoalitionKey} argument. There are no node accounts: the
   * program reads each node's key from the snapshot's record for its bit. Unless `opts.coalitionKey`
   * is given the SDK sums the same keys client-side from the same accounts (`computeCoalitionKey`);
   * the program only checks the key, so a wrong one fails the transaction and nothing else.
   *
   * `opts.rawValue` is for values longer than 32 bytes: the signed `payload.value` must be
   * `keccak256(rawValue)`; {@link buildSubmitAttestationArgs} validates that before send.
   */
  async submitAttestation(
    attestation: Attestation,
    opts?: SubmitAttestationOptions,
  ): Promise<SubmitResult> {
    const { args, accounts, signerCount, feed } = await this.prepareSubmit(
      attestation,
      opts,
    );
    const preInstructions = [
      setComputeUnitLimit(
        opts?.computeUnitLimit ?? estimateSubmitComputeUnits(signerCount),
      ),
    ];
    const price = await this.resolvePriorityFee(
      opts?.priorityFeeMicroLamports,
      feed,
    );
    if (price > 0) preInstructions.push(setComputeUnitPrice(price));

    const signature = await this.methods
      .submitAttestation(args)
      .accountsPartial(accounts)
      .preInstructions(preInstructions)
      .rpc();
    return { signature, feed };
  }

  /**
   * Submit several attestations of one feed in one transaction.
   *
   * Each becomes its own `submit_attestation` instruction, in timestamp order, and instructions run
   * in the order they are listed: all of them are applied, oldest first, whatever order other
   * transactions reach the leader in. That is what separate submits cannot promise. Transactions sent
   * milliseconds apart for one feed are overtaken by a newer one often enough (about a third at 250 ms
   * spacing in a devnet run) that the older one fails with `FeedNotNewer`; a batch makes the spacing
   * between transactions several times longer and spends one fee and one signature for them all.
   *
   * The transaction is atomic: if one instruction fails (typically because a newer attestation
   * of the feed landed first, so every instruction is stale) none of them applies. Batch only what
   * is due together, and keep batches of one feed in the order they were made.
   *
   * All attestations must be for one feed (the same `sourceId` and `signaturesRequired`) with
   * distinct timestamps. They need not share a registry version or a signer set. Values longer than
   * 32 bytes (`rawValue`) are not supported here: submit those with {@link submitAttestation}.
   *
   * @throws {BatchTooLargeError} when they do not fit in one transaction (four do without a
   *   priority fee, three with one or with a provider key; see {@link maxAttestationsPerTransaction}). Nothing is sent.
   */
  async submitAttestations(
    attestations: Attestation[],
    opts?: SubmitAttestationsOptions,
  ): Promise<SubmitAttestationsResult> {
    if (attestations.length === 0) {
      throw new RangeError("submitAttestations needs at least one attestation");
    }
    const sorted = [...attestations].sort(
      (a, b) => a.payload.timestamp - b.payload.timestamp,
    );
    const feedKey = (a: Attestation) =>
      `${bytesToHex(toFixedBytes(a.payload.sourceId, 32, "sourceId"))}:${a.payload.signaturesRequired}`;
    const first = feedKey(sorted[0]!);
    sorted.forEach((a, i) => {
      if (feedKey(a) !== first) {
        throw new RangeError(
          "submitAttestations: every attestation must be for the same feed (sourceId and signaturesRequired)",
        );
      }
      if (i > 0 && a.payload.timestamp === sorted[i - 1]!.payload.timestamp) {
        throw new RangeError(
          `submitAttestations: two attestations have timestamp ${a.payload.timestamp}; the second would be refused as not newer`,
        );
      }
    });
    if (sorted.length === 1)
      return { ...(await this.submitAttestation(sorted[0]!, opts)), count: 1 };

    const prepared = await Promise.all(
      sorted.map((a) => this.prepareSubmit(a)),
    );
    const instructions: web3.TransactionInstruction[] = await Promise.all(
      prepared.map((p) =>
        this.methods
          .submitAttestation(p.args)
          .accountsPartial(p.accounts)
          .instruction(),
      ),
    );
    const feed = prepared[0]!.feed;
    const budget = [
      setComputeUnitLimit(
        opts?.computeUnitLimit ??
          estimateSubmitBatchComputeUnits(
            prepared.map((p) => p.signerCount),
          ),
      ),
    ];
    const price = await this.resolvePriorityFee(
      opts?.priorityFeeMicroLamports,
      feed,
    );
    if (price > 0) budget.push(setComputeUnitPrice(price));

    const payer = this.provider.wallet.publicKey;
    const size = transactionSize(payer, [...budget, ...instructions]);
    if (size > web3.PACKET_DATA_SIZE) {
      let fits = 0;
      while (
        fits < instructions.length &&
        transactionSize(payer, [
          ...budget,
          ...instructions.slice(0, fits + 1),
        ]) <= web3.PACKET_DATA_SIZE
      ) {
        fits++;
      }
      throw new BatchTooLargeError(
        fits,
        size,
        web3.PACKET_DATA_SIZE,
        instructions.length,
      );
    }
    const signature = await this.provider.sendAndConfirm(
      new web3.Transaction().add(...budget, ...instructions),
    );
    return { signature, feed, count: instructions.length };
  }

  /**
   * Everything one `submit_attestation` instruction needs: the arguments, the named accounts, the
   * number of signers (for the compute budget) and the feed address.
   */
  private async prepareSubmit(
    attestation: Attestation,
    opts?: { coalitionKey?: CoalitionKey; rawValue?: Uint8Array },
  ) {
    const { payload, signature: schnorr } = attestation;
    const sourceId = toFixedBytes(payload.sourceId, 32, "sourceId");
    const submitter = this.wallet;
    const { providerKeyId } = schnorr;
    const [registry, providerKey] = await Promise.all([
      this.fetchRegistryCached(payload.registryVersion),
      providerKeyId === 0 ? null : this.fetchProviderKeyCached(providerKeyId),
    ]);
    assertSignerCount(schnorr, payload.signaturesRequired, registry);
    if (providerKey) assertProviderKeyActive(providerKey, payload.timestamp);
    const signerKeys = resolveSignerKeys(schnorr, registry, providerKey);
    const coalitionKey =
      opts?.coalitionKey ??
      this.computeSignerCoalitionKey(signerKeys, registry, schnorr);
    const feed = feedPda(
      sourceId,
      payload.signaturesRequired,
      submitter,
      this.programId,
    );
    return {
      args: buildSubmitAttestationArgs(
        attestation,
        coalitionKey,
        opts?.rawValue,
      ),
      accounts: {
        submitter,
        registry: registryPda(payload.registryVersion, this.programId),
        // `null` is Anchor's "not passed": it fills the slot with the program id.
        providerKey:
          providerKeyId === 0
            ? null
            : providerKeyPda(providerKeyId, this.programId),
        feed,
        protocolConfig: protocolConfigPda(this.programId),
        systemProgram: SYSTEM_PROGRAM_ADDRESS,
      },
      signerCount: signerKeys.length,
      feed,
    };
  }

  /** The registry for `version`, reused for {@link ACCOUNT_CACHE_MS}. */
  private fetchRegistryCached(version: number): Promise<RegistryView> {
    return cached(this.registryCache, version, () =>
      this.fetchRegistry(version),
    );
  }

  /** The provider key numbered `keyId`, reused for {@link ACCOUNT_CACHE_MS}. Throws when there is none. */
  private fetchProviderKeyCached(keyId: number): Promise<ProviderKeyView> {
    return cached(this.providerKeyCache, keyId, async () => {
      const key = await this.readProviderKey(keyId);
      return namedProviderKey(keyId, key)!;
    });
  }

  private async resolvePriorityFee(
    option: number | "auto" | undefined,
    feed: SolanaAddress,
  ): Promise<number> {
    if (option === undefined) return 0;
    if (option !== "auto") {
      if (!Number.isFinite(option) || option < 0) {
        throw new Error(
          'priorityFeeMicroLamports must be a non-negative number or "auto"',
        );
      }
      return Math.floor(option);
    }
    const now = Date.now();
    if (
      !this.priorityFeeCache ||
      now - this.priorityFeeCache.at >= PRIORITY_FEE_CACHE_MS
    ) {
      const value = (async () => {
        try {
          const recent =
            await this.provider.connection.getRecentPrioritizationFees({
              lockedWritableAccounts: [new web3.PublicKey(feed)],
            });
          const fees = recent
            .map((r) => r.prioritizationFee)
            .sort((a, b) => a - b);
          if (fees.length === 0) return 0;
          const fee =
            fees[
              Math.min(
                fees.length - 1,
                Math.floor(fees.length * AUTO_FEE_PERCENTILE),
              )
            ]!;
          return Math.min(fee, AUTO_FEE_CAP_MICRO_LAMPORTS);
        } catch {
          return 0; // an unreadable fee market must not stop a submit
        }
      })();
      this.priorityFeeCache = { at: now, value };
    }
    return this.priorityFeeCache.value;
  }

  /**
   * Sum of the signers' keys. A version's records and a provider key never change, so the sum for one
   * (registry version, nodes, provider key) is reused.
   */
  private computeSignerCoalitionKey(
    signerKeys: SignerKey[],
    registry: RegistryView,
    signature: SchnorrSignature,
  ): CoalitionKey {
    const setKey = `${registry.version}:${signature.nodeBitmap}:${signature.providerKeyId}`;
    const known = this.coalitionCache.get(setKey);
    if (known) return known;
    if (this.coalitionCache.size >= KEY_CACHE_LIMIT)
      this.coalitionCache.clear();
    const key = computeCoalitionKey(signerKeys);
    this.coalitionCache.set(setKey, key);
    return key;
  }

  /**
   * Read the feed written by `submitter` (default: this wallet) for
   * `(sourceId, signaturesRequired)`, or `null` before its first submit.
   */
  async readFeed(
    sourceId: string,
    signaturesRequired: number,
    submitter: SolanaAddress = this.wallet,
  ): Promise<FeedAccount | null> {
    const feed = feedPda(
      toFixedBytes(sourceId, 32, "sourceId"),
      signaturesRequired,
      submitter,
      this.programId,
    );
    return (await this.accounts.feed.fetchNullable(feed)) as FeedAccount | null;
  }

  /**
   * Authenticate gateway-provided private API encryption keys against the
   * on-chain `Member` accounts of the nodes in the round's registry snapshot.
   */
  async verifyNodeKeysForPrivateApi(args: NodeKeyVerifierArgs): Promise<void> {
    const registry = await this.fetchRegistry(args.registryVersion);
    const selectedNodes = selectedNodesForVerifier(args);

    await Promise.all(
      selectedNodes.map(async (node) => {
        const record = registrySigner(registry, node.index);
        if (!record) {
          throw new Error(
            `Gateway selected node ${node.index} is not a live node of registry ${registry.version} (node_count ${registry.nodeCount}, holes included)`,
          );
        }
        const member = await this.fetchMember(record.memberId, node.index);
        const onChainKey = secp256k1PublicKeyFromCoordinates(
          Uint8Array.from(member.x),
          Uint8Array.from(member.y),
          `Member ${record.memberId} secp256k1 public key`,
        );
        const gatewayKey = normalizeSecp256k1PublicKeyHex(
          node.signingKey,
          `Gateway selected node ${node.index} signingKey`,
        );
        if (gatewayKey !== onChainKey) {
          throw new Error(
            `Gateway selected node ${node.index} signingKey does not match on-chain member ${record.memberId}`,
          );
        }
      }),
    );
  }

  private decodePlan(account: {
    planType: Record<string, unknown>;
    subscriptionPrice: { toString(): string };
    maxSigners: number;
    maxDelegates: number;
    maxRounds: { toString(): string };
    privateApiEnabled: boolean;
    isActive: boolean;
  }): PlanInfo {
    return {
      planType: planIdFromVariant(account.planType) as unknown as PlanType,
      subscriptionPrice: BigInt(account.subscriptionPrice.toString()),
      maxSigners: account.maxSigners,
      maxDelegates: account.maxDelegates,
      maxRounds: BigInt(account.maxRounds.toString()),
      privateApiEnabled: account.privateApiEnabled,
      isActive: account.isActive,
    };
  }

  private async fetchRegistryState(): Promise<RegistryStateView> {
    const state = await this.accounts.registryState.fetch(
      registryStatePda(this.programId),
    );
    return { currentVersion: state.currentVersion };
  }

  private async fetchRegistry(version: number): Promise<RegistryView> {
    const address = registryPda(version, this.programId);
    const data = await this.fetchAccountData(
      address,
      "Registry",
      `Registry version ${version}`,
    );
    if (!data) {
      throw new Error(`Registry version ${version} (${address}) does not exist`);
    }
    return decodeRegistryAccount(data);
  }

  /**
   * Raw data of one of the program's accounts, or `null` when it does not exist: the owner and the
   * discriminator of the IDL account `name` are checked, the layout is the caller's to decode.
   */
  private async fetchAccountData(
    address: Address,
    name: string,
    label: string,
  ): Promise<Uint8Array | null> {
    const info = await this.program.provider.connection.getAccountInfo(
      toPublicKey(address),
    );
    if (!info) return null;
    if (!info.owner.equals(toPublicKey(this.programId))) {
      throw new Error(
        `${label} (${address}) is owned by ${info.owner.toBase58()}, not the program ${this.programId}`,
      );
    }
    // Anchor's `Program` camel-cases IDL names, so match either spelling.
    const discriminator = this.program.idl.accounts?.find(
      (account) => account.name.toLowerCase() === name.toLowerCase(),
    )?.discriminator;
    if (
      discriminator !== undefined &&
      !discriminator.every((byte, i) => info.data[i] === byte)
    ) {
      throw new Error(`${label} (${address}) is not a ${name} account`);
    }
    return Uint8Array.from(info.data);
  }

  private async fetchMember(
    memberId: number,
    selectedNodeIndex: number,
  ): Promise<MemberAccount> {
    const address = memberPda(memberId, this.programId);
    try {
      return await this.accounts.member.fetch(address);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Failed to fetch on-chain member ${memberId} (${address}) for selected node ${selectedNodeIndex}: ${detail}`,
        { cause: err },
      );
    }
  }

  /** `usdc_mint` from `ProtocolConfig`; the treasury is its ATA owned by the config PDA. */
  private async fetchProtocolTokens(): Promise<{
    usdcMint: Address;
    treasury: Address;
  }> {
    const protocolConfig = protocolConfigPda(this.programId);
    const config = await this.accounts.protocolConfig.fetch(protocolConfig);
    const usdcMint = toSolanaAddress(config.usdcMint);
    return {
      usdcMint,
      treasury: getAssociatedTokenAddressSync(usdcMint, protocolConfig),
    };
  }
}

/**
 * Build the Anchor `SubmitAttestationArgs` for a gateway result: `{ attestation: { payload,
 * signature }, rawValue, coalitionKey }`. `coalitionKey` is the affine sum of the signers'
 * keys, the provider's included (see `computeCoalitionKey`).
 */
export function buildSubmitAttestationArgs(
  attestation: Attestation,
  coalitionKey: CoalitionKey,
  rawValue?: Uint8Array | null,
): SubmitAttestationArgs {
  const { payload, signature } = attestation;
  const value = toFixedBytes(payload.value, 32, "payload.value");
  // A keccak256 output's preimage rides along with the attestation; the program stores it as the raw
  // value when it fits (at most 256 bytes), and the feed then records that its value is a hash.
  rawValue ??= attestationPreimage(attestation);
  if (rawValue != null && rawValue.length > 256) {
    throw new RangeError(
      `rawValue must be at most 256 bytes, got ${rawValue.length}`,
    );
  }
  if (
    rawValue != null &&
    bytesToHex(keccak_256(rawValue)) !== bytesToHex(value)
  ) {
    throw new Error(
      "rawValue keccak256 digest does not match attestation.payload.value",
    );
  }
  return {
    attestation: {
      payload: {
        value: Array.from(toFixedBytes(payload.value, 32, "payload.value")),
        sourceId: Array.from(toFixedBytes(payload.sourceId, 32, "sourceId")),
        registryVersion: payload.registryVersion,
        signaturesRequired: payload.signaturesRequired,
        timestamp: new BN(payload.timestamp),
      },
      signature: {
        aggSigS: Array.from(toFixedBytes(signature.s, 32, "signature.s")),
        commitment: Array.from(
          toFixedBytes(
            signature.commitmentAddr,
            20,
            "signature.commitmentAddr",
          ),
        ),
        nodeBitmap: new BN(
          toFixedBytes(signature.nodeBitmap, 8, "signature.nodeBitmap"),
        ),
        providerKeyId: signature.providerKeyId,
      },
    },
    rawValue: rawValue != null ? toAnchorBytes(rawValue) : null,
    coalitionKey: {
      x: Array.from(toFixedBytes(coalitionKey.x, 32, "coalitionKey.x")),
      y: Array.from(toFixedBytes(coalitionKey.y, 32, "coalitionKey.y")),
    },
  };
}

/** The attestation's keccak256 preimage if it has one the program can take (at most 256 bytes). */
function attestationPreimage(attestation: Attestation): Uint8Array | undefined {
  const preimage = attestation.valuePreimage;
  if (preimage === undefined) return undefined;
  const hex = preimage.replace(/^0x/, "");
  if (hex.length > 512) return undefined;
  return hexToBytes(hex);
}

/**
 * Mirror the bounds the program puts on an attestation's signers before it verifies the signature
 * (`verify_attestation_core`): `signaturesRequired` is at least the registry version's
 * `minSignatures`, and the nodes number from the round's node quorum (one less than
 * `signaturesRequired` when a provider signed) up to that plus the redundancy buffer. The checks run
 * in the program's order, so the first error is the one the chain would return.
 */
export function assertSignerCount(
  signature: Pick<SchnorrSignature, "nodeBitmap" | "providerKeyId">,
  signaturesRequired: number,
  registry: Pick<
    RegistryView,
    "minSignatures" | "redundancyBuffer" | "version"
  >,
): void {
  if (signaturesRequired < registry.minSignatures) {
    throw new AttestationError(
      "SignaturesBelowMinSigners",
      `signaturesRequired ${signaturesRequired} is below the ${registry.minSignatures} registry ${registry.version} asks for`,
    );
  }
  const nodes = bitmapToIndices(signature.nodeBitmap).length;
  const quorum = nodeQuorum(signaturesRequired, signature.providerKeyId);
  const quorumLabel = `node quorum ${quorum} (signaturesRequired ${signaturesRequired}${signature.providerKeyId !== 0 ? ", less one for the provider" : ""})`;
  if (nodes < quorum) {
    throw new Error(
      `QuorumBelowThreshold: ${nodes} node signers < ${quorumLabel}`,
    );
  }
  if (nodes > quorum + registry.redundancyBuffer) {
    throw new Error(
      `CreditedExceedsSelection: ${nodes} node signers > ${quorumLabel} + redundancy buffer ${registry.redundancyBuffer} of registry ${registry.version}`,
    );
  }
}

/** Browser-safe byte array accepted by Anchor's Buffer-oriented `bytes` Borsh layout. */
function toAnchorBytes(bytes: Uint8Array): Uint8Array {
  const out = Uint8Array.from(bytes) as Uint8Array & {
    copy(target: Uint8Array, targetStart?: number): number;
  };
  out.copy = (target, targetStart = 0) => {
    target.set(out, targetStart);
    return out.length;
  };
  return out;
}

/** Normalize a confirmed USDC amount (base units) to `bigint`, rejecting non-integers. */
function toUsdcBaseUnits(amount: bigint | number | BN, label: string): bigint {
  if (typeof amount === "bigint") {
    if (amount < 0n)
      throw new Error(`${label} must be non-negative, got ${amount}`);
    return amount;
  }
  if (typeof amount === "number") {
    if (!Number.isInteger(amount) || amount < 0) {
      throw new Error(
        `${label} must be a non-negative integer of USDC base units, got ${amount}`,
      );
    }
    return BigInt(amount);
  }
  return BigInt(amount.toString());
}

function selectedNodesForVerifier(args: NodeKeyVerifierArgs): Node[] {
  if (args.nodeIndexes.length === 0) {
    throw new Error(
      "Private API node-key verification requires at least one selected index",
    );
  }
  if (args.nodes.length !== args.nodeIndexes.length) {
    throw new Error(
      `Private API node-key verification expected ${args.nodeIndexes.length} selected nodes, got ${args.nodes.length}`,
    );
  }

  const expected = new Set<number>();
  for (const index of args.nodeIndexes) {
    if (!Number.isInteger(index) || index < 0) {
      throw new Error(
        `Private API selected index must be a non-negative integer: ${index}`,
      );
    }
    if (expected.has(index)) {
      throw new Error(`Private API selected index is duplicated: ${index}`);
    }
    expected.add(index);
  }

  const byIndex = new Map<number, Node>();
  for (const node of args.nodes) {
    if (!Number.isInteger(node.index) || node.index < 0) {
      throw new Error(
        `Private API selected node index must be a non-negative integer: ${node.index}`,
      );
    }
    if (!expected.has(node.index)) {
      throw new Error(
        `Private API selected node ${node.index} was not requested`,
      );
    }
    if (byIndex.has(node.index)) {
      throw new Error(
        `Private API selected node index is duplicated: ${node.index}`,
      );
    }
    byIndex.set(node.index, node);
  }

  return args.nodeIndexes.map((index) => {
    const node = byIndex.get(index);
    if (!node) {
      throw new Error(
        `Private API selected node is missing for index: ${index}`,
      );
    }
    return node;
  });
}
