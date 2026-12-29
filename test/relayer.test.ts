import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  bytesToHex,
  bytesToHex0x,
  concatBytes,
  hexToBytes,
  u64be,
} from "../src/core/encoding.js";
import type { Attestation } from "../src/core/types.js";
import type { ProviderKeyView, RegistryView } from "../src/solana/accounts.js";
import { registryStatePda } from "../src/solana/pdas.js";
import { parseConfig } from "../relayer/config.js";
import {
  providerLogEntries,
  providerLogRoots,
  registryPreimage,
  registryRoot,
  syncFloor,
  syncSources,
} from "../relayer/registry.js";
import {
  bestMoment,
  expectedSigners,
  judgeRound,
  molphaKeysHeld,
  nodeRound,
  providerRound,
  StuckError,
  type RoundSpec,
} from "../relayer/round.js";
import type { SolanaState } from "../relayer/solana.js";
import { panicReason, syncCalldata } from "../relayer/starknet.js";
import {
  syncMirrors,
  type Mirror,
  type MirrorState,
  type Relayer,
} from "../relayer/sync.js";
import { whenDue } from "../relayer/wait.js";

/** The vectors that the Rust reference and both verifiers run. */
const lines = readFileSync(
  new URL("./fixtures/registry_sync.vectors", import.meta.url),
  "utf8",
)
  .split("\n")
  .filter((line) => line !== "" && !line.startsWith("#"))
  .map((line) => line.split(" "));
const rows = (kind: string) =>
  lines.filter(([first]) => first === kind).map((row) => row.slice(1));

const number = (bytes: Uint8Array) => BigInt(bytesToHex0x(bytes));

/** Every version of the vectors, as the accounts on Solana would hold it. */
const versions = new Map<number, RegistryView>();
const [anchor] = rows("anchor");
const programId = hexToBytes(anchor![3]!);
{
  const nodes: RegistryView["nodes"] = Array(64).fill(null);
  const put = (slot: number, key: Uint8Array) => {
    nodes[slot] = key.every((byte) => byte === 0)
      ? null
      : { memberId: slot + 1, x: key.slice(0, 32), y: key.slice(32) };
  };
  const add = (
    version: number,
    activeFrom: bigint,
    minSignatures: number,
    root: string,
  ) =>
    versions.set(version, {
      version,
      nodeCount: Math.max(...nodes.map((node, slot) => (node ? slot + 1 : 0))),
      redundancyBuffer: 2,
      minSignatures,
      root: hexToBytes(root),
      nodes: [...nodes],
      graceActiveUntil: 0n,
      activeFrom,
    });
  for (const [slot, key] of rows("anchorkey")) {
    put(Number(slot), hexToBytes(key!));
  }
  add(Number(anchor![0]), BigInt(anchor![1]!), Number(anchor![2]), anchor![6]!);
  for (const [version, preimage, , root] of rows("version")) {
    const bytes = hexToBytes(preimage!);
    for (let at = 14; at < bytes.length; at += 65) {
      put(bytes[at]!, bytes.slice(at + 1, at + 65));
    }
    add(Number(version), number(bytes.slice(4, 12)), bytes[12]!, root!);
  }
}
const registry = (version: number) => versions.get(version)!;

/** The provider keys that the log of the vectors describes. */
const logRows = rows("log");
const keys: ProviderKeyView[] = [];
for (const [sequence, entry] of logRows.slice(1)) {
  const bytes = hexToBytes(entry!);
  const keyId = Number(number(bytes.slice(1, 5)));
  const time = number(bytes.slice(5, 13));
  if (bytes[0] === 1) {
    keys.push({
      keyId,
      memberId: Number(number(bytes.slice(13, 17))),
      x: bytes.slice(17, 49),
      y: bytes.slice(49, 81),
      activeFrom: time,
      revokedAt: 0n,
      addedSeq: Number(sequence),
      revokedSeq: 0,
    });
  } else {
    Object.assign(keys[keyId - 1]!, {
      revokedAt: time,
      revokedSeq: Number(sequence),
    });
  }
}
const entries = providerLogEntries(keys);
const logRoots = providerLogRoots(programId, entries);

const DEV_PROGRAM = "dzemhcTeUnUEhDcyUssWP8GfcMCYwKezVg4U1hvdEJe";
const sources = syncSources(
  "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
  registryStatePda(DEV_PROGRAM),
);

/** What a round for `spec` returns, signed by `slots` and the Molpha signer's key `providerKeyId`. */
function attestation(
  spec: RoundSpec,
  timestamp: number,
  slots: number[],
  providerKeyId: number,
): Attestation {
  const bitmap = slots.reduce((bits, slot) => bits | (1n << BigInt(slot)), 0n);
  return {
    payload: {
      value: bytesToHex0x(spec.value),
      sourceId: spec.source.idHex,
      registryVersion: spec.registry.version,
      signaturesRequired: spec.signaturesRequired,
      timestamp,
    },
    signature: {
      s: `0x${"11".repeat(32)}`,
      commitmentAddr: `0x${"22".repeat(20)}`,
      nodeBitmap: bytesToHex0x(u64be(bitmap)),
      providerKeyId,
    },
  } as Attestation;
}

describe("registry encoding", () => {
  it("builds every preimage and root of the shared vectors", () => {
    const versionRows = rows("version");
    expect(versionRows.length).toBeGreaterThan(0);
    for (const [version, preimage, , root] of versionRows) {
      const next = registry(Number(version));
      const previous = registry(Number(version) - 1);
      expect(bytesToHex(registryPreimage(previous, next))).toBe(preimage);
      expect(bytesToHex(registryRoot(previous.root, next))).toBe(root);
    }
    expect(bytesToHex(registryRoot(hexToBytes(anchor![4]!), registry(7)))).toBe(
      anchor![6],
    );
  });

  it("refuses to skip a version", () => {
    expect(() => registryPreimage(registry(7), registry(9))).toThrow(
      "does not follow",
    );
  });

  it("rebuilds the provider log from the key accounts", () => {
    expect(entries.map(bytesToHex)).toEqual(logRows.slice(1).map((r) => r[1]));
    expect(logRoots.map(bytesToHex)).toEqual(logRows.map((r) => r[2]));
  });

  it("refuses a log with a gap or a repeated entry", () => {
    expect(() => providerLogEntries(keys.slice(1))).toThrow("gap");
    expect(() => providerLogEntries([...keys, keys[0]!])).toThrow("not unique");
  });

  it("needs as many nodes as the verifiers do", () => {
    for (const [live, floor] of rows("floor")) {
      expect(syncFloor(Number(live))).toBe(
        floor === "-" ? undefined : Number(floor),
      );
    }
  });

  it("pins the sources that the node client's vectors name", () => {
    const vectors = readFileSync(
      new URL("./source-vectors.json", import.meta.url),
      "utf8",
    );
    expect(vectors).toContain(bytesToHex(sources.registry.id));
    expect(sources.providerLog.idHex).not.toBe(sources.registry.idHex);
  });
});

describe("choosing a round", () => {
  const spec = nodeRound(sources.registry, registry(7), registry(8));

  it("needs one signature more than the mirror's floor", () => {
    expect(spec.signaturesRequired).toBe(4);
    expect(spec.value).toBe(registry(8).root);
  });

  it("refuses when too few nodes kept their key", () => {
    const head = registry(8);
    const other = { ...head, nodes: [...head.nodes] };
    for (const slot of [0, 1, 2]) {
      other.nodes[slot] = {
        memberId: 90 + slot,
        x: new Uint8Array(32).fill(slot + 1),
        y: new Uint8Array(32).fill(9),
      };
    }
    expect(() => nodeRound(sources.registry, registry(7), other)).toThrow(
      StuckError,
    );
  });

  it("refuses a registry too small to sign", () => {
    const held = { ...registry(7), nodes: registry(7).nodes.slice(0, 2) };
    expect(() => nodeRound(sources.registry, held, registry(8))).toThrow(
      StuckError,
    );
    expect(() => providerRound(sources.registry, held, spec.value)).toThrow(
      StuckError,
    );
  });

  it("waits for a run of ticks in which no changed node signs", () => {
    expect([...spec.avoid].length).toBeGreaterThan(0);
    for (let i = 0; i < 20; i++) {
      const now = 1_766_001_000_250 + i * 7_000;
      const at = bestMoment(spec, now);
      expect(at % 100).toBe(0);
      expect(at).toBeGreaterThan(now);
      expect(at).toBeLessThanOrEqual(now + 30_000);
      // The gateway stamps a round some time after the request leaves.
      for (const delay of [0, 100, 200]) {
        const signers = expectedSigners(spec, at + delay);
        expect(signers).toHaveLength(3);
        expect(signers.some((slot) => spec.avoid.has(slot))).toBe(false);
      }
    }
  });

  it("puts the next node in the place of one that does not answer", () => {
    const at = 1_766_001_000_300;
    const [first, second, third] = expectedSigners(spec, at);
    const without = expectedSigners(spec, at, new Set([first!]));
    expect(without.slice(0, 2)).toEqual([second, third]);
    expect(without).toHaveLength(3);
    expect(without).not.toContain(first);
  });

  it("does not wait when every node may sign", () => {
    const free = providerRound(sources.providerLog, registry(8), spec.value);
    expect(bestMoment(free, 1_766_001_000_250)).toBe(1_766_001_000_250);
  });

  it("judges what came back", () => {
    const good = attestation(spec, 1_766_001_000_000, [0, 2, 3], 1);
    const changed = [...spec.avoid][0]!;
    expect(judgeRound(spec, good)).toBe("ok");
    expect(
      judgeRound(
        spec,
        attestation(spec, 1_766_001_000_000, [0, 2, changed], 1),
      ),
    ).toBe("retry");
    expect(judgeRound({ ...spec, value: registry(9).root }, good)).toBe(
      "moved",
    );
    expect(judgeRound({ ...spec, registry: registry(9) }, good)).toBe("moved");
  });

  it("knows which Molpha keys a mirror accepts", () => {
    // Key 1 is Molpha's from entry 1 until entry 6 revokes it, key 4 from entry 5.
    const late = 1_770_000_000n;
    expect(molphaKeysHeld(keys, 0, late)).toEqual([]);
    expect(molphaKeysHeld(keys, 4, late)).toEqual([1]);
    expect(molphaKeysHeld(keys, 5, late)).toEqual([1, 4]);
    expect(molphaKeysHeld(keys, 6, late)).toEqual([4]);
    expect(molphaKeysHeld(keys, 6, keys[0]!.revokedAt - 1n)).toEqual([1, 4]);
    expect(molphaKeysHeld(keys, 5, keys[3]!.activeFrom - 1n)).toEqual([1]);
  });
});

describe("syncMirrors", () => {
  const NOW = 1_766_001_010_000;

  function setup(
    mirrors: Record<string, Partial<MirrorState>>,
    options: {
      head?: number;
      entries?: number;
      now?: number;
      round?: (spec: RoundSpec, count: number) => Attestation;
      submit?: (name: string) => void;
    } = {},
  ) {
    let now = options.now ?? NOW;
    const logged: string[] = [];
    const rounds: RoundSpec[] = [];
    const calls: string[] = [];
    const held = options.entries ?? 5;
    const solana = {
      state: {
        head: registry(options.head ?? 8),
        keys: keys
          .filter((key) => key.addedSeq <= held)
          .map((key) =>
            key.revokedSeq > held
              ? { ...key, revokedSeq: 0, revokedAt: 0n }
              : key,
          ),
        entries: entries.slice(0, held),
        logRoots: logRoots.slice(0, held + 1),
      } as SolanaState,
    };
    const states = new Map<string, MirrorState>();
    const targets = Object.entries(mirrors).map(([name, change]): Mirror => {
      const version = change.registryVersion ?? 8;
      const log = change.logEntries ?? held;
      states.set(name, {
        programId: bytesToHex0x(programId),
        registrySourceId: sources.registry.idHex,
        providerLogSourceId: sources.providerLog.idHex,
        registryVersion: version,
        registryRoot: bytesToHex0x(registry(version).root),
        logEntries: log,
        logRoot: bytesToHex0x(logRoots[log]!),
        ...change,
      });
      const apply = (what: string, change: Partial<MirrorState>) => {
        options.submit?.(name);
        calls.push(`${name} ${what}`);
        Object.assign(states.get(name)!, change);
        return Promise.resolve("0xabc");
      };
      return {
        name,
        read: () => Promise.resolve({ ...states.get(name)! }),
        syncNodes: (_, preimages) =>
          apply(`nodes ${preimages.length}`, {
            registryVersion:
              states.get(name)!.registryVersion + preimages.length,
          }),
        syncProviders: (_, items) =>
          apply(`providers ${items.length}`, {
            logEntries: states.get(name)!.logEntries + items.length,
          }),
      };
    });
    const relayer: Relayer = {
      programId,
      sources,
      solana: {
        read: () => Promise.resolve(solana.state),
        registry: (version) => Promise.resolve(registry(version)),
      },
      requestRound: (spec) => {
        rounds.push(spec);
        const make =
          options.round ??
          ((s: RoundSpec) => attestation(s, now, expectedSigners(s, now), 1));
        return Promise.resolve(make(spec, rounds.length));
      },
      maxRounds: 3,
      now: () => now,
      sleep: (ms) => {
        now += ms;
        return Promise.resolve();
      },
      log: (message) => logged.push(message),
      describe: (error) => (error as Error).message,
    };
    return { relayer, targets, rounds, calls, logged, states, solana };
  }

  it("asks for nothing when every mirror is in sync", async () => {
    const { relayer, targets, rounds, calls } = setup({ a: {}, b: {} });
    expect(await syncMirrors(relayer, targets)).toEqual(new Map());
    expect(rounds).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("syncs nodes before providers and shares rounds between mirrors", async () => {
    const { relayer, targets, rounds, calls } = setup(
      {
        a: { registryVersion: 7, logEntries: 3 },
        b: { registryVersion: 7, logEntries: 4 },
        c: { logEntries: 4 },
      },
      { head: 8, entries: 5 },
    );
    expect(await syncMirrors(relayer, targets)).toEqual(new Map());
    expect(rounds.map((spec) => spec.source)).toEqual([
      sources.registry,
      sources.providerLog,
    ]);
    expect(calls).toEqual([
      "a nodes 1",
      "b nodes 1",
      "a providers 2",
      "b providers 1",
      "c providers 1",
    ]);
  });

  it("only reports with --check", async () => {
    const { relayer, targets, rounds } = setup({
      a: { registryVersion: 7 },
      b: {},
    });
    const problems = await syncMirrors(relayer, targets, true);
    expect([...problems.keys()]).toEqual(["a"]);
    expect(rounds).toEqual([]);
  });

  it("leaves out mirrors of another registry", async () => {
    const { relayer, targets, rounds } = setup({
      program: { programId: `0x${"00".repeat(32)}`, registryVersion: 7 },
      source: { registrySourceId: `0x${"00".repeat(32)}`, registryVersion: 7 },
      root: { registryVersion: 7, registryRoot: `0x${"00".repeat(32)}` },
      log: { logEntries: 3, logRoot: `0x${"00".repeat(32)}` },
      ahead: { registryVersion: 9 },
    });
    const problems = await syncMirrors(relayer, targets);
    expect(problems.get("program")).toContain("follows program");
    expect(problems.get("source")).toContain("other sources");
    expect(problems.get("root")).toContain("deploy it again");
    expect(problems.get("log")).toContain("deploy it again");
    expect(problems.get("ahead")).toContain("ahead");
    expect(rounds).toEqual([]);
  });

  it("asks again when a changed node signed, and gives up in the end", async () => {
    const bad = (spec: RoundSpec) =>
      attestation(spec, NOW, [0, 2, [...spec.avoid][0]!], 1);
    const once = setup(
      { a: { registryVersion: 7 } },
      {
        round: (spec, count) =>
          count === 1 ? bad(spec) : attestation(spec, NOW, [0, 2, 3], 1),
      },
    );
    expect(await syncMirrors(once.relayer, once.targets)).toEqual(new Map());
    expect(once.rounds).toHaveLength(2);

    const never = setup({ a: { registryVersion: 7 } }, { round: bad });
    const problems = await syncMirrors(never.relayer, never.targets);
    expect(problems.get("a")).toContain("in 3 attempts");
    expect(never.rounds).toHaveLength(3);
    expect(never.calls).toEqual([]);
  });

  it("starts again when Solana moved on", async () => {
    const test = setup(
      { a: { registryVersion: 7 } },
      {
        round: (spec, count) => {
          if (count === 1) {
            test.solana.state = { ...test.solana.state, head: registry(9) };
            return attestation({ ...spec, registry: registry(9) }, NOW, [0], 1);
          }
          const signers = [0, 1, 2, 3, 4, 5].filter(
            (slot) => registry(9).nodes[slot] && !spec.avoid.has(slot),
          );
          return attestation(spec, NOW, signers, 1);
        },
      },
    );
    expect(await syncMirrors(test.relayer, test.targets)).toEqual(new Map());
    expect(test.calls).toEqual(["a nodes 2"]);
  });

  it("does not submit a signature with a key the mirror does not have", async () => {
    const test = setup(
      { a: { logEntries: 4 }, b: { logEntries: 3 } },
      { entries: 5, round: (spec) => attestation(spec, NOW, [0, 2, 3], 4) },
    );
    const problems = await syncMirrors(test.relayer, test.targets);
    expect([...problems.keys()].sort()).toEqual(["a", "b"]);
    expect(problems.get("a")).toContain("provider key 4");
    expect(test.calls).toEqual([]);
  });

  it("spends no round on a mirror that knows only a revoked Molpha key", async () => {
    const test = setup(
      { a: { logEntries: 4 } },
      { entries: 6, now: Number(keys[0]!.revokedAt) * 1000 + 5_000 },
    );
    const problems = await syncMirrors(test.relayer, test.targets);
    expect(problems.get("a")).toContain("no active key of the Molpha signer");
    expect(test.rounds).toEqual([]);
  });

  it("keeps going when one mirror fails, without its later batch", async () => {
    const test = setup(
      {
        a: { registryVersion: 7, logEntries: 4 },
        b: { registryVersion: 7, logEntries: 4 },
      },
      {
        submit: (name) => {
          if (name === "a") throw new Error("out of gas");
        },
      },
    );
    const problems = await syncMirrors(test.relayer, test.targets);
    expect([...problems.keys()]).toEqual(["a"]);
    expect(problems.get("a")).toContain("out of gas");
    expect(test.calls).toEqual(["b nodes 1", "b providers 1"]);
  });

  it("accepts that another relayer was first", async () => {
    const test = setup(
      { a: { registryVersion: 7 } },
      {
        submit: (name) => {
          test.states.get(name)!.registryVersion = 8;
          throw new Error("VersionNotNext");
        },
      },
    );
    expect(await syncMirrors(test.relayer, test.targets)).toEqual(new Map());
    expect(test.logged.at(-1)).toContain("by someone else");
  });
});

describe("submitting", () => {
  it("encodes Starknet calldata as Cairo's Serde does", () => {
    const spec = nodeRound(sources.registry, registry(7), registry(8));
    const signed = attestation(spec, 1_766_001_000_000, [0, 2, 3], 1);
    for (const length of [1, 13, 31, 62, 79, 81]) {
      const item = Uint8Array.from({ length }, (_, i) => (i * 7) % 256);
      const felts = syncCalldata(signed, [item, item]).map(BigInt);
      expect(felts[12]).toBe(2n);
      // One ByteArray, read back the way Cairo does.
      const read = (at: number): [Uint8Array, number] => {
        const full = Number(felts[at]);
        const word = (index: number, size: number) =>
          hexToBytes(felts[index]!.toString(16).padStart(size * 2, "0"));
        const rest = Number(felts[at + full + 2]);
        return [
          concatBytes(
            ...Array.from({ length: full }, (_, i) => word(at + 1 + i, 31)),
            rest === 0 ? new Uint8Array() : word(at + full + 1, rest),
          ),
          at + full + 3,
        ];
      };
      const [first, next] = read(13);
      const [second, end] = read(next);
      expect(first).toEqual(item);
      expect(second).toEqual(item);
      expect(end).toBe(felts.length);
    }
    expect(syncCalldata(signed, [])).toHaveLength(13);
  });

  it("finds the contract's reason in a Starknet error", () => {
    const felt = Buffer.from("AttestationFromFuture").toString("hex");
    expect(
      panicReason(`execution failed {"error":"0x${felt} ('...')"} at 0x049d36`),
    ).toBe("AttestationFromFuture");
    expect(panicReason("connection refused")).toBe("connection refused");
  });

  it("waits for the target chain's clock, and only for that", async () => {
    let calls = 0;
    const pause = () => Promise.resolve();
    const early = () => {
      calls++;
      if (calls < 4) throw new Error("AttestationFromFuture");
      return Promise.resolve("done");
    };
    expect(await whenDue(early, pause)).toBe("done");
    expect(calls).toBe(4);
    await expect(
      whenDue(() => Promise.reject(new Error("RootMismatch")), pause),
    ).rejects.toThrow("RootMismatch");
    await expect(
      whenDue(() => Promise.reject(new Error("AttestationFromFuture")), pause),
    ).rejects.toThrow("AttestationFromFuture");
  });
});

describe("configuration", () => {
  const valid = {
    programId: DEV_PROGRAM,
    chain: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
    gateway: "https://gateway.example",
    mirrors: [
      { chainId: 84532, address: `0x${"ab".repeat(20)}` },
      { chainId: "SN_SEPOLIA", address: `0x${"ab".repeat(31)}` },
    ],
  };
  it("takes EVM and Starknet mirrors", () => {
    expect(parseConfig(JSON.stringify(valid))).toEqual(valid);
  });
  it("names what is wrong", () => {
    const bad = (change: object) => () =>
      parseConfig(JSON.stringify({ ...valid, ...change }));
    expect(bad({ gateway: "" })).toThrow("no gateway");
    expect(bad({ mirrors: [] })).toThrow("no mirrors");
    expect(bad({ mirrors: [{ chainId: "base", address: "0x1" }] })).toThrow(
      "chainId",
    );
    expect(
      bad({ mirrors: [valid.mirrors[0], { ...valid.mirrors[0]! }] }),
    ).toThrow("two mirrors on one chain");
    expect(bad({ mirrors: [{ chainId: 1, address: "0x1" }] })).toThrow(
      "address",
    );
  });
});
