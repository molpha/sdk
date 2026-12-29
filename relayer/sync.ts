/**
 * One pass over all mirrors: compare each with Solana, get the rounds they need and submit them.
 * Everything that touches a network is passed in.
 */
import { bytesToHex0x } from "../src/core/encoding.js";
import type { Attestation } from "../src/core/types.js";
import type { ParsedSource } from "../src/core/source.js";
import type { RegistryView } from "../src/solana/accounts.js";
import { registryPreimage, registryRoot, sameBytes } from "./registry.js";
import { bitmapToIndices } from "../src/core/selection.js";
import {
  bestMoment,
  expectedSigners,
  judgeRound,
  molphaKeysHeld,
  nodeRound,
  providerRound,
  StuckError,
  type RoundSpec,
} from "./round.js";
import type { SolanaState } from "./solana.js";

/** What a mirror pins and holds. Hashes and ids are `0x`-prefixed lowercase hex. */
export interface MirrorState {
  programId: string;
  registrySourceId: string;
  providerLogSourceId: string;
  registryVersion: number;
  registryRoot: string;
  logEntries: number;
  logRoot: string;
}

/** One verifier on another chain. A sync returns its transaction once that succeeded. */
export interface Mirror {
  name: string;
  read(): Promise<MirrorState>;
  syncNodes(attestation: Attestation, preimages: Uint8Array[]): Promise<string>;
  syncProviders(
    attestation: Attestation,
    entries: Uint8Array[],
  ): Promise<string>;
}

export interface Relayer {
  /** The program's address, 32 bytes. */
  programId: Uint8Array;
  sources: { registry: ParsedSource; providerLog: ParsedSource };
  solana: {
    read(): Promise<SolanaState>;
    registry(version: number): Promise<RegistryView>;
  };
  requestRound(spec: RoundSpec): Promise<Attestation>;
  /** Rounds to ask for, at most, per batch. Each one the gateway runs costs quota. */
  maxRounds: number;
  now(): number;
  sleep(ms: number): Promise<void>;
  log(message: string): void;
  /** A message without URLs and keys. */
  describe(error: unknown): string;
}

/** Solana changed while the relayer worked: start the pass again. */
class MovedError extends Error {}

interface Followed {
  mirror: Mirror;
  state: MirrorState;
}

/** Why a mirror's state is not a copy of an earlier state of this registry. */
async function mismatch(
  relayer: Relayer,
  solana: SolanaState,
  state: MirrorState,
): Promise<string | undefined> {
  const { sources, programId } = relayer;
  if (state.programId !== bytesToHex0x(programId)) {
    return `it follows program ${state.programId}`;
  }
  if (
    state.registrySourceId !== sources.registry.idHex ||
    state.providerLogSourceId !== sources.providerLog.idHex
  ) {
    return "it pins other sources than this relayer's";
  }
  if (
    state.registryVersion > solana.head.version ||
    state.logEntries >= solana.logRoots.length
  ) {
    return "it is ahead of what the Solana RPC shows";
  }
  const held = await relayer.solana.registry(state.registryVersion);
  if (
    state.registryRoot !== bytesToHex0x(held.root) ||
    state.logRoot !== bytesToHex0x(solana.logRoots[state.logEntries]!)
  ) {
    return "its roots are not in this registry's history: deploy it again";
  }
  return undefined;
}

/** The preimages from `held` to `head`, checked to lead to the head's root. */
async function preimagesTo(
  relayer: Relayer,
  held: RegistryView,
  head: RegistryView,
): Promise<Uint8Array[]> {
  const preimages: Uint8Array[] = [];
  let previous = held;
  for (let version = held.version + 1; version <= head.version; version++) {
    const next = await relayer.solana.registry(version);
    if (!sameBytes(registryRoot(previous.root, next), next.root)) {
      throw new Error(`registry ${version} does not hash to its root`);
    }
    preimages.push(registryPreimage(previous, next));
    previous = next;
  }
  return preimages;
}

/** A round as `spec` wants it. */
async function attest(relayer: Relayer, spec: RoundSpec): Promise<Attestation> {
  // Nodes that did not answer an earlier round: the next ones in line sign in their place.
  const silent = new Set<number>();
  for (let round = 1; round <= relayer.maxRounds; round++) {
    const wait = bestMoment(spec, relayer.now(), silent) - relayer.now();
    if (wait > 0) await relayer.sleep(wait);
    const attestation = await relayer.requestRound(spec);
    const verdict = judgeRound(spec, attestation);
    if (verdict === "ok") return attestation;
    if (verdict === "moved") throw new MovedError();
    const signed = bitmapToIndices(attestation.signature.nodeBitmap);
    expectedSigners(spec, attestation.payload.timestamp)
      .filter((slot) => !signed.includes(slot))
      .forEach((slot) => silent.add(slot));
    relayer.log(
      `round ${round} was signed by a node whose key changed; asking again`,
    );
  }
  throw new Error(
    `no round without a changed node in ${relayer.maxRounds} attempts`,
  );
}

/**
 * Brings every mirror to Solana's state and returns what is wrong with those it could not, by name.
 * With `check`, only compares.
 */
export async function syncMirrors(
  relayer: Relayer,
  mirrors: readonly Mirror[],
  check = false,
): Promise<Map<string, string>> {
  for (let pass = 1; ; pass++) {
    try {
      return await syncPass(relayer, mirrors, check);
    } catch (error) {
      if (!(error instanceof MovedError)) throw error;
      if (pass === 3)
        throw new Error("the registry kept changing", { cause: error });
      relayer.log("the registry on Solana changed; starting again");
      // The gateway may already run on a version that is not finalized yet.
      await relayer.sleep(15_000);
    }
  }
}

async function syncPass(
  relayer: Relayer,
  mirrors: readonly Mirror[],
  check: boolean,
): Promise<Map<string, string>> {
  const { log, describe, sources } = relayer;
  const problems = new Map<string, string>();
  const solana = await relayer.solana.read();
  const { head, keys, entries, logRoots } = solana;
  log(
    `Solana: registry ${head.version}, ${entries.length} provider log entries`,
  );

  const fail = (mirror: Mirror, reason: string) => {
    problems.set(mirror.name, reason);
    log(`${mirror.name}: ${reason}`);
  };

  const followed: Followed[] = [];
  await Promise.all(
    mirrors.map(async (mirror) => {
      try {
        const state = await mirror.read();
        const reason = await mismatch(relayer, solana, state);
        if (reason) fail(mirror, reason);
        else followed.push({ mirror, state });
      } catch (error) {
        fail(mirror, `cannot be read: ${describe(error)}`);
      }
    }),
  );
  const isBehind = ({ state }: Followed) =>
    state.registryVersion < head.version || state.logEntries < entries.length;
  for (const { mirror, state } of followed) {
    const at = `registry ${state.registryVersion}, ${state.logEntries} provider log entries`;
    if (!isBehind({ mirror, state })) log(`${mirror.name}: in sync at ${at}`);
    else if (check) fail(mirror, `behind at ${at}`);
    else log(`${mirror.name}: behind at ${at}`);
  }
  if (check) return problems;

  /** Gets one round for `group` and submits it to each. Mirrors that fail are left out of the rest. */
  const syncGroup = async (
    group: Followed[],
    what: string,
    spec: () => RoundSpec,
    submit: (followed: Followed, attestation: Attestation) => Promise<string>,
    done: (state: MirrorState) => boolean,
  ) => {
    // A mirror whose Molpha keys are all gone cannot take a sync, so it is not worth a round.
    const seconds = () => BigInt(Math.floor(relayer.now() / 1000));
    const able = group.filter(({ mirror, state }) => {
      const usable = molphaKeysHeld(keys, state.logEntries, seconds()).some(
        (id) => {
          const key = keys[id - 1]!;
          return key.revokedAt === 0n || seconds() < key.revokedAt;
        },
      );
      if (!usable) {
        fail(
          mirror,
          "it knows no active key of the Molpha signer: deploy it again",
        );
      }
      return usable;
    });
    if (able.length === 0) return;
    let attestation: Attestation;
    try {
      attestation = await attest(relayer, spec());
    } catch (error) {
      if (error instanceof MovedError) throw error;
      const stuck = error instanceof StuckError ? ": deploy it again" : "";
      for (const { mirror } of able) {
        fail(mirror, `no ${what}: ${describe(error)}${stuck}`);
      }
      return;
    }
    const { providerKeyId } = attestation.signature;
    const signedAt = BigInt(attestation.payload.timestamp) / 1000n;
    await Promise.all(
      able.map(async (item) => {
        const { mirror, state } = item;
        if (
          !molphaKeysHeld(keys, state.logEntries, signedAt).includes(
            providerKeyId,
          )
        ) {
          fail(
            mirror,
            `the round is signed with provider key ${providerKeyId}, which it does not accept: the Molpha signer must sign with a key every mirror has`,
          );
          return;
        }
        try {
          log(`${mirror.name}: ${what} in ${await submit(item, attestation)}`);
        } catch (error) {
          // Anyone may sync, so another relayer can be first.
          const now = await mirror.read().catch(() => undefined);
          if (now && done(now)) log(`${mirror.name}: ${what} by someone else`);
          else fail(mirror, `${what} failed: ${describe(error)}`);
        }
      }),
    );
  };

  const behind = followed.filter(
    ({ state }) => state.registryVersion < head.version,
  );
  for (const version of new Set(behind.map((f) => f.state.registryVersion))) {
    const held = await relayer.solana.registry(version);
    const preimages = await preimagesTo(relayer, held, head);
    await syncGroup(
      behind.filter(({ state }) => state.registryVersion === version),
      `registry ${version} -> ${head.version}`,
      () => nodeRound(sources.registry, held, head),
      ({ mirror }, attestation) => mirror.syncNodes(attestation, preimages),
      (state) => state.registryVersion >= head.version,
    );
  }

  // The round for the log runs on Solana's newest version, so a mirror needs that one first.
  await syncGroup(
    followed.filter(
      ({ mirror, state }) =>
        !problems.has(mirror.name) && state.logEntries < entries.length,
    ),
    `provider log -> ${entries.length}`,
    () => providerRound(sources.providerLog, head, logRoots.at(-1)!),
    ({ mirror, state }, attestation) =>
      mirror.syncProviders(attestation, entries.slice(state.logEntries)),
    (state) => state.logEntries >= entries.length,
  );
  return problems;
}
