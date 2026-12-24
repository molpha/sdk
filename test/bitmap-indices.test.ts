import { describe, expect, it } from "vitest";
import { bitmapToIndices } from "../src/core/selection.js";
import { bitmapToIndices as fromAccounts } from "../src/solana/accounts.js";

describe("bitmapToIndices", () => {
  it("reads set bits from a full 8-byte big-endian word", () => {
    expect(bitmapToIndices("00".repeat(7) + "07")).toEqual([0, 1, 2]);
  });

  it("left-pads short hex", () => {
    expect(bitmapToIndices("4")).toEqual([2]);
    expect(bitmapToIndices("0x4")).toEqual([2]);
    expect(bitmapToIndices("0Xe")).toEqual([1, 2, 3]);
    expect(bitmapToIndices("")).toEqual([]);
  });

  it("scans all 64 node slots", () => {
    expect(bitmapToIndices("80" + "00".repeat(7))).toEqual([63]);
    expect(bitmapToIndices("ff".repeat(8))).toHaveLength(64);
    expect(bitmapToIndices("0x" + "00".repeat(7) + "ff")).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  it("throws on hex longer than 8 bytes instead of reading its first 8", () => {
    expect(() => bitmapToIndices("00".repeat(8) + "1")).toThrow(RangeError);
    expect(() => bitmapToIndices("00".repeat(32))).toThrow(RangeError);
  });

  it("is still exported from the solana accounts module", () => {
    expect(fromAccounts).toBe(bitmapToIndices);
  });
});
