import { describe, expect, it } from "vitest";
import type { Attestation } from "../src/core/types.js";
import { VERIFY_CODES, verifyCodeName } from "../src/core/verifyCodes.js";
import {
  MOLPHA_VERIFIER_STARKNET_ADDRESSES,
  MOLPHA_VERIFIER_STARKNET_SEPOLIA,
  getMolphaStarknetVerifierAddress,
} from "../src/starknet/constants.js";
import {
  buildStarknetVerifierArgs,
  commitmentAddressToStarknetFelt,
  encodeStarknetVerifyCalldata,
  parseStarknetVerifyResult,
  nodeBitmapToStarknetUint64,
} from "../src/starknet/helpers.js";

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
 * The inputs of the EVM golden vector (`molpha-core-contracts/test/fixtures/fixture.json`), with a
 * provider key named. The Cairo contract does not take this struct yet, so the signature is not one it
 * has verified: the fixture pins the encoding only.
 */
const EVM_FIXTURE_RESULT: Attestation = {
  payload: {
    sourceId: "93893838ba3cf2a46fc061b4c3acfba3435fa61b0c29017fe78280146255b604",
    value: "c6d8f1c0fdb8997313cbc4bc43b46af78589ba4bb9036707097db8b33879d6c6",
    timestamp: 1_700_034_927_000,
    registryVersion: 12,
    signaturesRequired: 5,
  },
  signature: {
    nodeBitmap: "00".repeat(6) + "07f0",
    providerKeyId: 3,
    s: "956e684ea6710c54bb7d5b0b3256e1c2d1e77cc84607ad575b5f95fdd210aac6",
    commitmentAddr: "ec61e25b5a06f0a3f9048356b23e98cf775974b9",
  },
  value: "",
  fresh: true,
};

/**
 * Flat calldata for `EVM_FIXTURE_RESULT` with `maxAge: 0`, written out from the struct in Cairo
 * `Serde` order (u256 as two felts, low limb first; u64 and u32 as one). A non-zero final felt is read as `max_age`. If this expectation
 * ever needs to change, the Starknet interface changed: re-prove it against the contract
 * (`molpha-starknet`) rather than updating the literal.
 */
const EVM_FIXTURE_CALLDATA = [
  "0x8589ba4bb9036707097db8b33879d6c6", // value.low
  "0xc6d8f1c0fdb8997313cbc4bc43b46af7", // value.high
  "0x435fa61b0c29017fe78280146255b604", // source_id.low
  "0x93893838ba3cf2a46fc061b4c3acfba3", // source_id.high
  "0xc", // registry_version
  "0x5", // signatures_required
  "0x18bd1fa5998", // timestamp (ms)
  "0xd1e77cc84607ad575b5f95fdd210aac6", // signature.low
  "0x956e684ea6710c54bb7d5b0b3256e1c2", // signature.high
  "0xec61e25b5a06f0a3f9048356b23e98cf775974b9", // commitment
  "0x7f0", // node_bitmap
  "0x3", // provider_key_id
  "0x0", // max_age
];

describe("Molpha Starknet verifier addresses", () => {
  it("exports the expected deployed addresses", () => {
    expect(MOLPHA_VERIFIER_STARKNET_SEPOLIA).toBe(
      "0x0134f5bf69aac953b62b3589f87f771c723f310c3c367af7cf1c86b048b764b4",
    );
  });

  it("maps network ids to addresses", () => {
    expect(MOLPHA_VERIFIER_STARKNET_ADDRESSES["starknet-sepolia"]).toBe(
      MOLPHA_VERIFIER_STARKNET_SEPOLIA,
    );
    expect(getMolphaStarknetVerifierAddress("starknet-sepolia")).toBe(
      MOLPHA_VERIFIER_STARKNET_SEPOLIA,
    );
  });
});

describe("Starknet verifier argument helpers", () => {
  it("converts commitment and node bitmap to bigint", () => {
    expect(commitmentAddressToStarknetFelt("00".repeat(19) + "01")).toBe(1n);
    expect(nodeBitmapToStarknetUint64("00".repeat(7) + "01")).toBe(1n);
    expect(() => nodeBitmapToStarknetUint64("00".repeat(31) + "01")).toThrow(/nodeBitmap/);
  });

  it("builds the nested Attestation from an SDK Attestation, in Cairo member order", () => {
    const { attestation, maxAge } = buildStarknetVerifierArgs(SAMPLE_RESULT, { maxAge: 300 });

    expect(attestation).toEqual({
      payload: {
        value: BigInt(`0x${"bb".repeat(32)}`),
        source_id: BigInt(`0x${"aa".repeat(32)}`),
        registry_version: 2,
        signatures_required: 3,
        timestamp: 1_700_000_000_000,
      },
      signature: {
        signature: BigInt(`0x${"cc".repeat(32)}`),
        commitment: BigInt(`0x${"dd".repeat(20)}`),
        node_bitmap: 1n,
        provider_key_id: 0,
      },
    });
    // Key order is the Cairo `Serde` order; an ABI-aware client may rely on it.
    expect(Object.keys(attestation.payload)).toEqual([
      "value",
      "source_id",
      "registry_version",
      "signatures_required",
      "timestamp",
    ]);
    expect(maxAge).toBe(300);
  });

  it("passes maxAge 0 through rather than substituting a default", () => {
    expect(buildStarknetVerifierArgs(SAMPLE_RESULT, { maxAge: 0 }).maxAge).toBe(0);
  });

  it("rejects integers that would fail Cairo Serde and revert before verify runs", () => {
    const build = (
      payloadPatch: Partial<Attestation["payload"]> = {},
      signaturePatch: Partial<Attestation["signature"]> = {},
      maxAge = 0,
    ) =>
      buildStarknetVerifierArgs(
        {
          ...SAMPLE_RESULT,
          payload: { ...SAMPLE_RESULT.payload, ...payloadPatch },
          signature: { ...SAMPLE_RESULT.signature, ...signaturePatch },
        },
        { maxAge },
      );

    expect(() => build({ signaturesRequired: 256 })).toThrow(/signaturesRequired/);
    expect(() => build({ registryVersion: 2 ** 32 })).toThrow(/registryVersion/);
    expect(() => build({ registryVersion: -1 })).toThrow(/registryVersion/);
    expect(() => build({ timestamp: 1.5 })).toThrow(/timestamp/);
    expect(() => build({}, {}, -1)).toThrow(/maxAge/);
    expect(() => build({}, {}, Number.NaN)).toThrow(/maxAge/);
    expect(() => build({}, { commitmentAddr: "dd".repeat(21) })).toThrow(/commitment/);
  });
});

describe("encodeStarknetVerifyCalldata", () => {
  it("flattens the struct in Cairo Serde order", () => {
    const args = buildStarknetVerifierArgs(EVM_FIXTURE_RESULT, { maxAge: 0 });
    expect(encodeStarknetVerifyCalldata(args)).toEqual(EVM_FIXTURE_CALLDATA);
  });

  it("takes one felt each for the node bitmap and the provider key, and places max_age last", () => {
    const calldata = encodeStarknetVerifyCalldata(
      buildStarknetVerifierArgs(
        {
          ...SAMPLE_RESULT,
          signature: {
            ...SAMPLE_RESULT.signature,
            nodeBitmap: "8000000000000001",
            providerKeyId: 4_294_967_295,
          },
        },
        { maxAge: 3600 },
      ),
    );
    expect(calldata).toHaveLength(13);
    expect(calldata[10]).toBe("0x8000000000000001"); // node_bitmap
    expect(calldata[11]).toBe("0xffffffff"); // provider_key_id
    expect(calldata[12]).toBe("0xe10"); // max_age = 3600
  });

  it("rejects hand-built args that the contract could not deserialize", () => {
    const args = buildStarknetVerifierArgs(SAMPLE_RESULT, { maxAge: 0 });
    const withPayload = (patch: object) => ({
      ...args,
      attestation: { ...args.attestation, payload: { ...args.attestation.payload, ...patch } },
    });
    const withSignature = (patch: object) => ({
      ...args,
      attestation: {
        ...args.attestation,
        signature: { ...args.attestation.signature, ...patch },
      },
    });

    expect(() => encodeStarknetVerifyCalldata(withPayload({ value: 1n << 256n }))).toThrow(/value/);
    expect(() => encodeStarknetVerifyCalldata(withPayload({ source_id: -1n }))).toThrow(
      /source_id/,
    );
    expect(() => encodeStarknetVerifyCalldata(withPayload({ signatures_required: 300 }))).toThrow(
      /signatures_required/,
    );
    expect(() => encodeStarknetVerifyCalldata(withSignature({ commitment: 1n << 160n }))).toThrow(
      /commitment/,
    );
    expect(() => encodeStarknetVerifyCalldata(withSignature({ node_bitmap: 1n << 64n }))).toThrow(
      /node_bitmap/,
    );
    expect(() => encodeStarknetVerifyCalldata(withSignature({ provider_key_id: 2 ** 32 }))).toThrow(
      /provider_key_id/,
    );
  });
});

describe("parseStarknetVerifyResult", () => {
  it("decodes the raw two-felt starknet_call response", () => {
    expect(parseStarknetVerifyResult(["0x1", "0x0"])).toEqual({
      success: true,
      code: VERIFY_CODES.OK,
      reason: "OK",
    });
    expect(parseStarknetVerifyResult(["0x0", "0x9"])).toEqual({
      success: false,
      code: VERIFY_CODES.BAD_SIGNATURE,
      reason: "BAD_SIGNATURE",
    });
    expect(parseStarknetVerifyResult(["0", "10"]).reason).toBe("STALE");
  });

  it("decodes an ABI-client tuple", () => {
    expect(parseStarknetVerifyResult({ 0: false, 1: 7n })).toEqual({
      success: false,
      code: VERIFY_CODES.BAD_QUORUM,
      reason: "BAD_QUORUM",
    });
    expect(parseStarknetVerifyResult([true, 0])).toMatchObject({ success: true, reason: "OK" });
  });

  it("reports codes newer than this SDK as UNKNOWN instead of failing", () => {
    expect(parseStarknetVerifyResult(["0x0", "0x2a"])).toEqual({
      success: false,
      code: 42,
      reason: "UNKNOWN",
    });
  });

  it("throws on responses that cannot come from a Molpha verifier", () => {
    expect(() => parseStarknetVerifyResult(["0x1", "0x9"])).toThrow(/inconsistent/);
    expect(() => parseStarknetVerifyResult(["0x0", "0x0"])).toThrow(/inconsistent/);
    expect(() => parseStarknetVerifyResult(["0x2", "0x0"])).toThrow(/0 or 1/);
    expect(() => parseStarknetVerifyResult(["0x0", "0x100"])).toThrow(/u8/);
    expect(() => parseStarknetVerifyResult(["0x1"])).toThrow(/2 felts/);
    expect(() => parseStarknetVerifyResult(["0x1", "nope"])).toThrow(/not a felt/);
  });
});

describe("VERIFY_CODES", () => {
  it("pins the cross-VM numbering (VerifyCodes.sol / verify_codes.cairo)", () => {
    expect(VERIFY_CODES).toEqual({
      OK: 0,
      FEED_WITNESS: 1,
      BAD_REGISTRY_VERSION: 2,
      MALFORMED: 3,
      NOT_YET_ACTIVE: 4,
      VERSION_EXPIRED: 5,
      COMPROMISED_QUORUM: 6,
      BAD_QUORUM: 7,
      BAD_AGGREGATE: 8,
      BAD_SIGNATURE: 9,
      STALE: 10,
    });
  });

  it("names known codes and leaves unknown ones undefined", () => {
    expect(verifyCodeName(8)).toBe("BAD_AGGREGATE");
    expect(verifyCodeName(11)).toBeUndefined();
  });
});
