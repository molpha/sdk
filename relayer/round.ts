/**
 * Which round a mirror accepts. A mirror checks a sync with the keys it already has, so a node whose
 * key changed since the mirror's version must not be among the signers. The gateway stamps a round
 * when the request arrives, and the committee of a second is known in advance: the relayer waits for
 * one without such a node.
 */
import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex, concatBytes, u32be } from "../src/core/encoding.js";
import { deriveRoundId } from "../src/core/round.js";
import {
  bitmapToIndices,
  deriveSelectionBitmap,
  nodeQuorum,
} from "../src/core/selection.js";
import { ROUND_TICK_MS } from "../src/core/timestamp.js";
import type { ParsedSource } from "../src/core/source.js";
import type { Attestation } from "../src/core/types.js";
import {
  liveSlots,
  type ProviderKeyView,
  type RegistryView,
} from "../src/solana/accounts.js";
import { changedSlots, floorOf } from "./registry.js";

/** Nothing the relayer can do syncs this mirror. */
export class StuckError extends Error {
  override name = "StuckError";
}

export interface RoundSpec {
  source: ParsedSource;
  /** Solana's newest version, which the round runs on. */
  registry: RegistryView;
  signaturesRequired: number;
  /** Node slots that must not sign. */
  avoid: ReadonlySet<number>;
  /** The root the round must report. */
  value: Uint8Array;
}

/** The round that moves a mirror from `held` to `head`. */
export function nodeRound(
  source: ParsedSource,
  held: RegistryView,
  head: RegistryView,
): RoundSpec {
  const floor = floorOf(held);
  if (floor === undefined) {
    throw new StuckError(
      `registry ${held.version} has fewer than 3 nodes, too few to sign a sync`,
    );
  }
  const changed = new Set(changedSlots(held, head));
  const live = liveSlots(head);
  const signaturesRequired = Math.max(head.minSignatures, floor + 1);
  const shared = live.filter((slot) => !changed.has(slot)).length;
  if (shared < nodeQuorum(signaturesRequired, true)) {
    throw new StuckError(
      `only ${shared} nodes kept their key from registry ${held.version} to ${head.version}, a sync needs ${nodeQuorum(signaturesRequired, true)}`,
    );
  }
  return {
    source,
    registry: head,
    signaturesRequired,
    avoid: new Set(live.filter((slot) => changed.has(slot))),
    value: head.root,
  };
}

/** The round that brings a mirror at `head` to the provider log root `value`. */
export function providerRound(
  source: ParsedSource,
  head: RegistryView,
  value: Uint8Array,
): RoundSpec {
  const floor = floorOf(head);
  if (floor === undefined) {
    throw new StuckError(
      `registry ${head.version} has fewer than 3 nodes, too few to sign a sync`,
    );
  }
  return {
    source,
    registry: head,
    signaturesRequired: Math.max(head.minSignatures, floor + 1),
    avoid: new Set(),
    value,
  };
}

/** The node slots that sign the round stamped `timestamp` if the committee answers, except `silent`. */
export function expectedSigners(
  spec: RoundSpec,
  timestamp: number,
  silent: ReadonlySet<number> = new Set(),
): number[] {
  const { source, registry, signaturesRequired } = spec;
  const committee = bitmapToIndices(
    bytesToHex(
      deriveSelectionBitmap(
        source.id,
        registry.version,
        registry.nodeCount,
        signaturesRequired,
        registry.redundancyBuffer,
        timestamp,
        liveSlots(registry),
        true,
      ),
    ),
  );
  const roundId = deriveRoundId({
    sourceId: source.id,
    signaturesRequired,
    registryVersion: registry.version,
    timestamp,
  });
  return committee
    .filter((slot) => !silent.has(slot))
    .map((slot) => ({
      slot,
      rank: bytesToHex(keccak_256(concatBytes(roundId, u32be(slot)))),
    }))
    .sort((a, b) => (a.rank < b.rank ? -1 : 1))
    .slice(0, nodeQuorum(signaturesRequired, true))
    .map(({ slot }) => slot);
}

/** A run of ticks this long is as good as it gets: requests vary less in how long they take. */
const LONG_ENOUGH = 10;

/**
 * When to ask for the round, unix milliseconds: the start of the longest run of ticks in the next
 * `horizon` milliseconds in which no unwanted node is expected to sign. The gateway stamps the round
 * a little after the request leaves, so one good tick is easily missed.
 */
export function bestMoment(
  spec: RoundSpec,
  now: number,
  silent: ReadonlySet<number> = new Set(),
  horizon = 30_000,
): number {
  if (spec.avoid.size === 0) return now;
  const first = (Math.floor(now / ROUND_TICK_MS) + 1) * ROUND_TICK_MS;
  let best = { at: first, ticks: 0 };
  let run = { at: first, ticks: 0 };
  for (let at = first; at < first + horizon; at += ROUND_TICK_MS) {
    const signers = expectedSigners(spec, at, silent);
    if (signers.some((slot) => spec.avoid.has(slot))) {
      run = { at: at + ROUND_TICK_MS, ticks: 0 };
      continue;
    }
    run.ticks++;
    if (run.ticks > best.ticks) best = { ...run };
    if (run.ticks === LONG_ENOUGH) break;
  }
  return best.at;
}

/**
 * Whether an attestation is what `spec` asked for: `moved` when Solana changed in the meantime,
 * `retry` when another round may do better.
 */
export function judgeRound(
  spec: RoundSpec,
  { payload, signature }: Attestation,
): "ok" | "moved" | "retry" {
  const hex = (value: string) => value.replace(/^0x/, "").toLowerCase();
  if (
    payload.registryVersion !== spec.registry.version ||
    hex(payload.value) !== bytesToHex(spec.value)
  ) {
    return "moved";
  }
  const signers = bitmapToIndices(signature.nodeBitmap);
  return signers.some((slot) => spec.avoid.has(slot)) ? "retry" : "ok";
}

/**
 * The Molpha signer's keys that a mirror with the first `entries` log entries accepts at `seconds`.
 */
export function molphaKeysHeld(
  keys: readonly ProviderKeyView[],
  entries: number,
  seconds: bigint,
): number[] {
  return keys
    .filter(
      (key) =>
        key.memberId === 0 &&
        key.addedSeq <= entries &&
        key.activeFrom <= seconds &&
        (key.revokedSeq === 0 ||
          key.revokedSeq > entries ||
          seconds < key.revokedAt),
    )
    .map((key) => key.keyId);
}
