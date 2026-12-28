import { keccak_256 } from "@noble/hashes/sha3.js";
import { describe, expect, it } from "vitest";
import {
  bytesToHex,
  concatBytes,
  hexToBytes,
  u32be,
  u64be,
  utf8,
} from "../src/core/encoding.js";
import {
  MESSAGE_PREFIX,
  attestationMessageHash,
  attestationMessageHashFromAttestation,
} from "../src/core/message.js";
import type { Attestation } from "../src/core/types.js";

/**
 * The golden round of the verifier crate (`molpha-verifier/tests/fixtures/mod.rs`, unix-millisecond
 * timestamp). Its digest comes from `molpha-verifier/scripts/gen_fixture.py`.
 */
const VECTOR = {
  sourceId: "41b87cd1b00231a5caebdfbc3e352d92bb0ec116335cc3544278a4bac95071a7",
  registryVersion: 12,
  signaturesRequired: 5,
  value: "12cd90a4cd4351a26f2bd02583d791ae1b1a3285853a3315e718db8d7b85a62d",
  timestamp: 1_705_257_421_000, // unix milliseconds
  /** 4008 — node slots 3, 5, 7, 8, 9, 10, 11. */
  nodeBitmap: "0000000000000fa8",
  providerKeyId: 0,
};
const EXPECTED = "1913baf4a050d0cfeabccaaef762f61aefb09436dc87d5f42fd136481c6c2cf6";

/**
 * Digests of other inputs, from Foundry independently of this SDK: `cast keccak` over
 * `cast abi-encode --packed "f(bytes32,bytes32,bytes32,uint32,uint8,uint64,uint64,uint32)"`, which gives
 * the golden vector above for its fields. The inputs are those of the EVM verifier's fixtures
 * (`molpha-core-contracts`); no contract has verified these digests.
 */
const PACKED_VECTORS = [
  {
    name: "MessageFormatSpec.t.sol",
    fields: {
      sourceId: "00".repeat(31) + "01",
      registryVersion: 7,
      signaturesRequired: 3,
      value: "00".repeat(28) + "deadbeef",
      timestamp: 1_699_965_440_000,
      nodeBitmap: "0000000000000083",
      providerKeyId: 0,
    },
    expected: "19891363127fa1b0e93099dac9a5a115801d86e16e9464da499d3d39272dfc2a",
  },
  {
    name: "fixtures/fixture.json",
    fields: {
      sourceId: "93893838ba3cf2a46fc061b4c3acfba3435fa61b0c29017fe78280146255b604",
      registryVersion: 12,
      signaturesRequired: 5,
      value: "c6d8f1c0fdb8997313cbc4bc43b46af78589ba4bb9036707097db8b33879d6c6",
      timestamp: 1_700_034_927_000,
      nodeBitmap: "00000000000007f0",
      providerKeyId: 0,
    },
    expected: "0ccba477a7f8fa4b7559f92c8948ad76061813ae55bc42fdfeafdf226e2d4a57",
  },
  {
    name: "fixtures/attestation.json kindB-tuple",
    fields: {
      sourceId: "a6729f7c91f13795a38aa67f4bc816fae5bef9ffbeb4319c69a9242f2e68cdbc",
      registryVersion: 12,
      signaturesRequired: 5,
      value: "47869257dae795e85b30cb6a0ac7f82fe977ec5ced28d96a70f3fe2cb514ff1a",
      timestamp: 1_700_000_000_000,
      nodeBitmap: "0000000000000153",
      providerKeyId: 0,
    },
    expected: "e3df4c770d6a39fa86f13d5d550461390f598e92002c5bb4e341097805f22776",
  },
  {
    name: "the golden vector signed by provider key 7",
    fields: { ...VECTOR, providerKeyId: 7 },
    expected: "a18ab92bb87a9d5dbe9ff637a0fce88c694066c7a9523e84b9ec2837cf118066",
  },
];

describe("MESSAGE_PREFIX", () => {
  it('is keccak256("MOLPHA_MESSAGE_V2")', () => {
    expect(MESSAGE_PREFIX).toEqual(keccak_256(utf8("MOLPHA_MESSAGE_V2")));
    expect(bytesToHex(MESSAGE_PREFIX)).toBe(
      "213152507e897725c92623f6dce814e81ee7cdbd3a460c68d687de9936c3ab19",
    );
  });
});

describe("attestationMessageHash", () => {
  it("matches the verifier crate's golden vector", () => {
    expect(bytesToHex(attestationMessageHash(VECTOR))).toBe(EXPECTED);
  });

  it.each(PACKED_VECTORS)("matches the packed ABI encoding ($name)", ({ fields, expected }) => {
    expect(bytesToHex(attestationMessageHash(fields))).toBe(expected);
  });

  it("encodes the 121-byte preimage in protocol order", () => {
    const preimage = concatBytes(
      MESSAGE_PREFIX,
      hexToBytes(VECTOR.value),
      hexToBytes(VECTOR.sourceId),
      u32be(VECTOR.registryVersion),
      Uint8Array.of(VECTOR.signaturesRequired),
      u64be(VECTOR.timestamp),
      hexToBytes(VECTOR.nodeBitmap),
      u32be(VECTOR.providerKeyId),
    );
    expect(preimage).toHaveLength(121);
    expect(bytesToHex(keccak_256(preimage))).toBe(EXPECTED);
    expect(attestationMessageHash(VECTOR)).toEqual(keccak_256(preimage));
  });

  it("accepts bytes or hex, with or without 0x", () => {
    const asBytes = attestationMessageHash({
      ...VECTOR,
      sourceId: hexToBytes(VECTOR.sourceId),
      value: hexToBytes(VECTOR.value),
      nodeBitmap: hexToBytes(VECTOR.nodeBitmap),
      timestamp: BigInt(VECTOR.timestamp),
    });
    const with0x = attestationMessageHash({
      ...VECTOR,
      sourceId: `0x${VECTOR.sourceId}`,
      value: `0x${VECTOR.value}`,
    });
    expect(bytesToHex(asBytes)).toBe(EXPECTED);
    expect(bytesToHex(with0x)).toBe(EXPECTED);
  });

  it("is sensitive to every field", () => {
    const base = bytesToHex(attestationMessageHash(VECTOR));
    const variants = [
      { ...VECTOR, sourceId: "ff" + VECTOR.sourceId.slice(2) },
      { ...VECTOR, registryVersion: 13 },
      { ...VECTOR, signaturesRequired: 6 },
      { ...VECTOR, nodeBitmap: "0000000000000fa9" },
      { ...VECTOR, providerKeyId: 1 },
      { ...VECTOR, value: "00" + VECTOR.value.slice(2) },
      { ...VECTOR, timestamp: VECTOR.timestamp + 1 },
    ];
    for (const variant of variants) {
      expect(bytesToHex(attestationMessageHash(variant))).not.toBe(base);
    }
  });

  it("rejects wrong-length inputs", () => {
    expect(() => attestationMessageHash({ ...VECTOR, sourceId: "aa".repeat(31) })).toThrow();
    expect(() => attestationMessageHash({ ...VECTOR, value: "aa".repeat(33) })).toThrow();
    expect(() => attestationMessageHash({ ...VECTOR, nodeBitmap: "aa" })).toThrow(/nodeBitmap/);
    expect(() => attestationMessageHash({ ...VECTOR, nodeBitmap: "00".repeat(32) })).toThrow(/nodeBitmap/);
    expect(() => attestationMessageHash({ ...VECTOR, providerKeyId: 2 ** 32 })).toThrow(/u32/);
    expect(() => attestationMessageHash({ ...VECTOR, providerKeyId: -1 })).toThrow(/u32/);
    expect(() => attestationMessageHash({ ...VECTOR, signaturesRequired: 256 })).toThrow();
    expect(() => attestationMessageHash({ ...VECTOR, signaturesRequired: -1 })).toThrow();
    expect(() => attestationMessageHash({ ...VECTOR, signaturesRequired: 1.5 })).toThrow();
  });

  it("rejects a signaturesRequired that does not fit the signed u8", () => {
    // `Uint8Array.of(261)` would silently hash as 5 and collide with the real vector.
    expect(() => attestationMessageHash({ ...VECTOR, signaturesRequired: 261 })).toThrow(/u8/);
    expect(() => attestationMessageHash({ ...VECTOR, signaturesRequired: -1 })).toThrow(/u8/);
  });
});

describe("attestationMessageHashFromAttestation", () => {
  it("hashes the signed fields of a gateway attestation", () => {
    const attestation: Attestation = {
      payload: {
        sourceId: VECTOR.sourceId,
        value: VECTOR.value,
        timestamp: VECTOR.timestamp,
        registryVersion: VECTOR.registryVersion,
        signaturesRequired: VECTOR.signaturesRequired,
      },
      signature: {
        nodeBitmap: VECTOR.nodeBitmap,
        providerKeyId: VECTOR.providerKeyId,
        s: "cc".repeat(32),
        commitmentAddr: "dd".repeat(20),
      },
      value: "1",
      fresh: true,
    };
    expect(bytesToHex(attestationMessageHashFromAttestation(attestation))).toBe(EXPECTED);
  });
});

describe("millisecond timestamp", () => {
  it("the timestamp is signed as milliseconds: the same instant in seconds is a different message", () => {
    expect(bytesToHex(attestationMessageHash({ ...VECTOR, timestamp: VECTOR.timestamp / 1000 }))).not.toBe(EXPECTED);
  });

  it("one millisecond changes the message", () => {
    expect(bytesToHex(attestationMessageHash({ ...VECTOR, timestamp: VECTOR.timestamp + 1 }))).not.toBe(EXPECTED);
  });
});
