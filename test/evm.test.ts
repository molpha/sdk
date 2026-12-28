import { keccak_256 } from "@noble/hashes/sha3.js";
import { decodeFunctionResult, encodeFunctionData, toFunctionSelector } from "viem";
import { describe, expect, it } from "vitest";
import { bytesToHex, utf8 } from "../src/core/encoding.js";
import { attestationMessageHashFromAttestation } from "../src/core/message.js";
import type { Attestation } from "../src/core/types.js";
import { VERIFY_CODES } from "../src/core/verifyCodes.js";
import { MOLPHA_VERIFIER_ABI } from "../src/evm/abi.js";
import { MOLPHA_VERIFIER_ADDRESS } from "../src/evm/constants.js";
import {
  buildEvmVerifierArgs,
  encodeEvmVerifyCalldata,
  parseEvmVerifyResult,
  nodeBitmapToDecimal,
  nodeBitmapToUint64,
  toFixedHex,
} from "../src/evm/helpers.js";

const SAMPLE_RESULT: Attestation = {
  payload: {
    sourceId: "aa".repeat(32),
    value: "bb".repeat(32),
    timestamp: 1_700_000_000_000,
    registryVersion: 2,
    signaturesRequired: 3,
  },
  signature: {
    nodeBitmap: "00".repeat(7) + "01",
    providerKeyId: 0,
    s: "cc".repeat(32),
    commitmentAddr: "dd".repeat(20),
  },
  value: "100",
  fresh: true,
};

/**
 * The inputs of `molpha-core-contracts/test/fixtures/attestation.json`, case `kindA-int256`, with a
 * provider key named. The contract does not take this struct yet, so the signature is not one it has
 * verified: the fixture pins the encoding only.
 */
const EVM_FIXTURE_RESULT: Attestation = {
  payload: {
    sourceId: "a6729f7c91f13795a38aa67f4bc816fae5bef9ffbeb4319c69a9242f2e68cdbc",
    value: "fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffb2e",
    timestamp: 1_700_000_000_000,
    registryVersion: 12,
    signaturesRequired: 5,
  },
  signature: {
    /** 339 — node slots 0, 1, 4, 6, 8. */
    nodeBitmap: "00".repeat(6) + "0153",
    providerKeyId: 3,
    s: "8d0597c6d418a8c6397ad832cda1ed2d1d55e2777943bb5ca83160ba9118a4fd",
    commitmentAddr: "2D91b53b7DAE92B3731d690efc315f2695Bb0975",
  },
  value: "-1234",
  fresh: true,
};
const EVM_FIXTURE_MESSAGE_HASH = "9b07ceca6c3ef678813581805e74dbbc444e6e62b67d26f87c33a76fc55c99e1";

/**
 * `EVM_FIXTURE_RESULT` with `maxAge: 300`, from Foundry independently of this SDK:
 * `cast calldata "verify(((bytes32,bytes32,uint32,uint8,uint64),(bytes32,address,uint64,uint32)),uint64)" ...`.
 * If this ever needs to change, the verifier interface changed — re-derive it from the
 * contract rather than updating the literal. The digest above is `cast keccak` over the packed message.
 */
const EVM_FIXTURE_CALLDATA =
  "0x4b0c99d6" +
  "fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffb2e" + // value
  "a6729f7c91f13795a38aa67f4bc816fae5bef9ffbeb4319c69a9242f2e68cdbc" + // sourceId
  "000000000000000000000000000000000000000000000000000000000000000c" + // registryVersion
  "0000000000000000000000000000000000000000000000000000000000000005" + // signaturesRequired
  "0000000000000000000000000000000000000000000000000000018bcfe56800" + // timestamp (ms)
  "8d0597c6d418a8c6397ad832cda1ed2d1d55e2777943bb5ca83160ba9118a4fd" + // signature
  "0000000000000000000000002d91b53b7dae92b3731d690efc315f2695bb0975" + // commitment
  "0000000000000000000000000000000000000000000000000000000000000153" + // nodeBitmap
  "0000000000000000000000000000000000000000000000000000000000000003" + // providerKeyId
  "000000000000000000000000000000000000000000000000000000000000012c"; // maxAge

const VERIFY_SIGNATURE =
  "verify(((bytes32,bytes32,uint32,uint8,uint64),(bytes32,address,uint64,uint32)),uint64)";

describe("MOLPHA verifier address", () => {
  it("exports a 0x-prefixed 20-byte address from the active deployment profile", () => {
    expect(MOLPHA_VERIFIER_ADDRESS).toMatch(/^0x[0-9a-fA-F]{40}$/);
  });
});

describe("MOLPHA_VERIFIER_ABI", () => {
  it("declares verify(Attestation, uint64) -> (bool, uint8)", () => {
    const verify = MOLPHA_VERIFIER_ABI.find((e) => e.type === "function" && e.name === "verify");
    expect(verify).toBeDefined();
    expect(toFunctionSelector(verify!)).toBe("0x4b0c99d6");
    expect(`0x${bytesToHex(keccak_256(utf8(VERIFY_SIGNATURE)).subarray(0, 4))}`).toBe(
      "0x4b0c99d6",
    );
  });

  it("carries no state-changing functions", () => {
    for (const entry of MOLPHA_VERIFIER_ABI) {
      if (entry.type === "function") expect(entry.stateMutability).toBe("view");
    }
  });
});

describe("toFixedHex", () => {
  it("normalizes hex with optional 0x prefix and quotes", () => {
    expect(toFixedHex("aa".repeat(20), 20, "commitment")).toBe(`0x${"aa".repeat(20)}`);
    expect(toFixedHex(`0x${"bb".repeat(32)}`, 32, "sourceId")).toBe(`0x${"bb".repeat(32)}`);
    expect(toFixedHex(`"${"cc".repeat(32)}"`, 32, "signature")).toBe(`0x${"cc".repeat(32)}`);
  });

  it("throws on wrong byte length", () => {
    expect(() => toFixedHex("abcd", 32, "sourceId")).toThrow(/expected 32 bytes/);
  });
});

describe("nodeBitmap conversion", () => {
  it("converts an 8-byte bitmap to uint64", () => {
    expect(nodeBitmapToUint64("00".repeat(7) + "01")).toBe(1n);
    expect(nodeBitmapToDecimal("80" + "00".repeat(7))).toBe("9223372036854775808");
    expect(() => nodeBitmapToUint64("00".repeat(31) + "01")).toThrow(/nodeBitmap/);
  });
});

describe("buildEvmVerifierArgs", () => {
  it("builds the nested Attestation from an SDK Attestation, in Solidity member order", () => {
    const { attestation, maxAge } = buildEvmVerifierArgs(SAMPLE_RESULT, { maxAge: 300 });

    expect(attestation).toEqual({
      payload: {
        value: `0x${"bb".repeat(32)}`,
        sourceId: `0x${"aa".repeat(32)}`,
        registryVersion: 2,
        signaturesRequired: 3,
        timestamp: 1_700_000_000_000n,
      },
      signature: {
        signature: `0x${"cc".repeat(32)}`,
        commitment: `0x${"dd".repeat(20)}`,
        nodeBitmap: 1n,
        providerKeyId: 0,
      },
    });
    expect(Object.keys(attestation.payload)).toEqual([
      "value",
      "sourceId",
      "registryVersion",
      "signaturesRequired",
      "timestamp",
    ]);
    expect(maxAge).toBe(300n);
  });

  it("accepts maxAge as number or bigint, including 0", () => {
    expect(buildEvmVerifierArgs(SAMPLE_RESULT, { maxAge: 0 }).maxAge).toBe(0n);
    expect(buildEvmVerifierArgs(SAMPLE_RESULT, { maxAge: 60n }).maxAge).toBe(60n);
  });

  it("range-checks every integer against its Solidity type", () => {
    const build = (
      payloadPatch: Partial<Attestation["payload"]> = {},
      signaturePatch: Partial<Attestation["signature"]> = {},
      maxAge: number | bigint = 0,
    ) =>
      buildEvmVerifierArgs(
        {
          ...SAMPLE_RESULT,
          payload: { ...SAMPLE_RESULT.payload, ...payloadPatch },
          signature: { ...SAMPLE_RESULT.signature, ...signaturePatch },
        },
        { maxAge },
      );

    expect(() => build({ signaturesRequired: 256 })).toThrow(/signaturesRequired/);
    expect(() => build({ signaturesRequired: -1 })).toThrow(/signaturesRequired/);
    expect(() => build({ registryVersion: 2 ** 32 })).toThrow(/registryVersion/);
    expect(() => build({ timestamp: 1.5 })).toThrow(/timestamp/);
    expect(() => build({}, {}, -1)).toThrow(/maxAge/);
    expect(() => build({}, {}, 1n << 64n)).toThrow(/maxAge/);
    expect(() => build({}, { commitmentAddr: "dd".repeat(21) })).toThrow(/commitment/);
    expect(() => build({}, { nodeBitmap: "00".repeat(32) })).toThrow(/nodeBitmap/);
    expect(() => build({}, { providerKeyId: 2 ** 32 })).toThrow(/providerKeyId/);
  });
});

describe("encodeEvmVerifyCalldata", () => {
  const args = buildEvmVerifierArgs(EVM_FIXTURE_RESULT, { maxAge: 300 });

  it("matches calldata computed independently by Foundry", () => {
    expect(encodeEvmVerifyCalldata(args)).toBe(EVM_FIXTURE_CALLDATA);
  });

  it("matches viem's ABI encoder over MOLPHA_VERIFIER_ABI", () => {
    const viaViem = encodeFunctionData({
      abi: MOLPHA_VERIFIER_ABI,
      functionName: "verify",
      args: [args.attestation, args.maxAge],
    });
    expect(encodeEvmVerifyCalldata(args)).toBe(viaViem);
  });

  it("signs the message the verifier reconstructs from the same result", () => {
    expect(bytesToHex(attestationMessageHashFromAttestation(EVM_FIXTURE_RESULT))).toBe(
      EVM_FIXTURE_MESSAGE_HASH,
    );
  });

  it("puts maxAge in the final word", () => {
    const zero = encodeEvmVerifyCalldata({ ...args, maxAge: 0n });
    expect(zero.slice(0, -64)).toBe(EVM_FIXTURE_CALLDATA.slice(0, -64));
    expect(zero.slice(-64)).toBe("00".repeat(32));
  });

  it("rejects values that would not ABI-decode", () => {
    const { payload, signature } = args.attestation;
    expect(() =>
      encodeEvmVerifyCalldata({
        ...args,
        attestation: { payload: { ...payload, signaturesRequired: 256 }, signature },
      }),
    ).toThrow(/signaturesRequired/);
    expect(() =>
      encodeEvmVerifyCalldata({
        ...args,
        attestation: { payload: { ...payload, timestamp: 1n << 64n }, signature },
      }),
    ).toThrow(/timestamp/);
    expect(() =>
      encodeEvmVerifyCalldata({
        ...args,
        attestation: { payload, signature: { ...signature, nodeBitmap: 1n << 64n } },
      }),
    ).toThrow(/nodeBitmap/);
    expect(() =>
      encodeEvmVerifyCalldata({
        ...args,
        attestation: { payload, signature: { ...signature, providerKeyId: 2 ** 32 } },
      }),
    ).toThrow(/providerKeyId/);
    expect(() =>
      encodeEvmVerifyCalldata({
        ...args,
        attestation: { payload, signature: { ...signature, commitment: `0x${"aa".repeat(32)}` } },
      }),
    ).toThrow(/commitment/);
  });
});

describe("parseEvmVerifyResult", () => {
  const encoded = (success: boolean, code: number) =>
    `0x${(success ? 1 : 0).toString(16).padStart(64, "0")}${code.toString(16).padStart(64, "0")}`;

  it("decodes raw eth_call return data", () => {
    expect(parseEvmVerifyResult(encoded(true, 0))).toEqual({ success: true, code: 0, reason: "OK" });
    expect(parseEvmVerifyResult(encoded(false, 9))).toEqual({
      success: false,
      code: VERIFY_CODES.BAD_SIGNATURE,
      reason: "BAD_SIGNATURE",
    });
  });

  it("agrees with viem's decoder on the same bytes", () => {
    const decoded = decodeFunctionResult({
      abi: MOLPHA_VERIFIER_ABI,
      functionName: "verify",
      data: encoded(false, 10) as `0x${string}`,
    });
    expect(parseEvmVerifyResult(decoded)).toEqual(parseEvmVerifyResult(encoded(false, 10)));
    expect(parseEvmVerifyResult(decoded).reason).toBe("STALE");
  });

  it("accepts decoded tuples with number or bigint codes", () => {
    expect(parseEvmVerifyResult([true, 0])).toEqual({ success: true, code: 0, reason: "OK" });
    expect(parseEvmVerifyResult([false, 7n])).toEqual({
      success: false,
      code: 7,
      reason: "BAD_QUORUM",
    });
  });

  it("reports a code newer than this SDK as UNKNOWN", () => {
    expect(parseEvmVerifyResult(encoded(false, 42))).toEqual({
      success: false,
      code: 42,
      reason: "UNKNOWN",
    });
  });

  it("throws on data that did not come from this verifier interface", () => {
    expect(() => parseEvmVerifyResult(encoded(true, 9))).toThrow(/inconsistent/);
    expect(() => parseEvmVerifyResult(encoded(false, 0))).toThrow(/inconsistent/);
    expect(() => parseEvmVerifyResult("0x01")).toThrow(/64 bytes/);
    expect(() => parseEvmVerifyResult(`0x${"00".repeat(31)}02${"00".repeat(32)}`)).toThrow(
      /success/,
    );
    expect(() => parseEvmVerifyResult(`0x${"00".repeat(32)}${"00".repeat(30)}0100`)).toThrow(
      /uint8/,
    );
  });
});
