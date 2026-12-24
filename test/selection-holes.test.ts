import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { bytesToHex, hexToBytes } from "../src/core/encoding.js";
import {
  bitmapBitSet,
  deriveSelectionBitmap,
  mapRanksToSlots,
  NODE_SLOTS,
} from "../src/core/selection.js";
import {
  decodeRegistryAccount,
  liveSlots,
  resolveSignerKeys,
  type RegistryView,
} from "../src/solana/accounts.js";
import { nodeBitmap, registryAccountBytes } from "./fixtures/registry-bytes.js";

/** The vectors the verifier crate pins: `molpha-verifier/tests/fixtures/selection_holes.vectors`. */
const vectors = readFileSync(
  new URL("./fixtures/selection_holes.vectors", import.meta.url),
  "utf8",
)
  .trim()
  .split("\n")
  .map((line) => {
    const [live, source, version, timestamp, required, buffer, expected] =
      line.split(" ") as [string, string, string, string, string, string, string];
    return { live, source, version, timestamp, required, buffer, expected };
  });

/**
 * The live node slots of a case's live bitmap. The file writes bitmaps as 32-byte words, and some set
 * bits from 64 up: no node has such a slot, so readers ignore them.
 */
function liveSlotsOfBitmap(liveHex: string): number[] {
  const live = hexToBytes(liveHex).subarray(24);
  const slots: number[] = [];
  for (let slot = 0; slot < NODE_SLOTS; slot++) if (bitmapBitSet(live, slot)) slots.push(slot);
  return slots;
}

describe("selection over a registry with holes", () => {
  it("matches the shared verifier vectors", () => {
    expect(vectors).toHaveLength(48);
    for (const v of vectors) {
      const live = liveSlotsOfBitmap(v.live);
      const got = deriveSelectionBitmap(
        hexToBytes(v.source),
        Number(v.version),
        live[live.length - 1]! + 1,
        Number(v.required),
        Number(v.buffer),
        BigInt(v.timestamp),
        live,
      );
      expect("00".repeat(24) + bytesToHex(got)).toBe(v.expected);
    }
  });

  it("is the plain draw when no slot is a hole", () => {
    const source = new Uint8Array(32).fill(7);
    const ts = 1_705_257_421_000n;
    const dense = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
    expect(deriveSelectionBitmap(source, 3, 12, 5, 2, ts, dense)).toEqual(
      deriveSelectionBitmap(source, 3, 12, 5, 2, ts),
    );
  });

  it("never selects a hole and keeps the committee size", () => {
    const live = [1, 2, 5, 6, 9, 10, 11, 14];
    for (let w = 0; w < 32; w++) {
      const bitmap = deriveSelectionBitmap(
        new Uint8Array(32).fill(w),
        1,
        15,
        3,
        2,
        BigInt(1_700_000_000 + w) * 1000n,
        live,
      );
      const picked = [...Array(15).keys()].filter((i) => bitmapBitSet(bitmap, i));
      expect(picked).toHaveLength(5);
      for (const slot of picked) expect(live).toContain(slot);
    }
  });

  it("maps ranks to slots", () => {
    const ranks = new Uint8Array(8);
    ranks[7] = 0b101; // ranks 0 and 2
    const mapped = mapRanksToSlots(ranks, [3, 7, 9]);
    expect([3, 7, 9].map((slot) => bitmapBitSet(mapped, slot))).toEqual([true, false, true]);
  });
});

describe("registry snapshots with holes", () => {
  /** A registry account: each slot the member id of its node, or a hole. */
  const registryOf = (slots: Array<number | null>): RegistryView =>
    decodeRegistryAccount(
      registryAccountBytes({
        version: 5,
        redundancyBuffer: 2,
        activeFrom: 100n,
        nodes: slots.map((memberId) =>
          memberId === null ? null : { memberId, x: "11".repeat(32), y: "22".repeat(32) },
        ),
      }),
    );
  const keysOf = (registry: RegistryView, ...slots: number[]) =>
    resolveSignerKeys({ nodeBitmap: nodeBitmap(...slots), providerKeyId: 0 }, registry);

  it("decodes holes as null and keeps the other slots in place", () => {
    const registry = registryOf([1, null, 3, 4]);
    expect(registry).toMatchObject({ version: 5, nodeCount: 4, redundancyBuffer: 2, activeFrom: 100n });
    expect(registry.nodes[1]).toBeNull();
    expect(registry.nodes[2]?.memberId).toBe(3);
    expect(liveSlots(registry)).toEqual([0, 2, 3]);
  });

  it("tells a hole by its empty key, not by member id 0", () => {
    const registry = registryOf([0, null, 7]);
    expect(registry.nodes[0]).toMatchObject({ memberId: 0 });
    expect(liveSlots(registry)).toEqual([0, 2]);
    expect(keysOf(registry, 0, 2)).toHaveLength(2);
  });

  it("refuses a node bit on a hole or past the last slot", () => {
    const registry = registryOf([1, null, 3]);
    expect(keysOf(registry, 0, 2)).toHaveLength(2);
    expect(() => keysOf(registry, 0, 1)).toThrow(/names no live node/);
    expect(() => keysOf(registry, 3)).toThrow(/names no live node/);
  });

  it("reads the last of the 64 slots", () => {
    const registry = registryOf(Array.from({ length: 64 }, (_, slot) => (slot % 9 === 4 ? null : slot + 1)));
    const slots = liveSlots(registry);
    expect(slots).not.toContain(4);
    expect(slots.at(-1)).toBe(63);
    expect(keysOf(registry, 0, 63)).toHaveLength(2);
  });

  it("refuses a live slot past the table instead of skipping it", () => {
    const source = new Uint8Array(32).fill(9);
    const live = [0, 1, 3, 4, 7, 8, 9, 12, 20, 33, 40, 63];
    expect(() => mapRanksToSlots(new Uint8Array(8).fill(0xff), [0, 1, 64])).toThrow(/64 node slots/);
    expect(() =>
      deriveSelectionBitmap(source, 4, 64, 3, 2, 1_705_257_421_000n, [...live, 65]),
    ).toThrow(/64 node slots/);
    expect(NODE_SLOTS).toBe(64);
  });
});
