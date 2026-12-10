import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  DataIntegrityError,
  MOLPHA_DATA_URL,
  MolphaDataClient,
  MolphaDataError,
  decodePayload,
  requestAuthDigest,
  templateValuePath,
  type PayloadField,
} from "../src/data/index.js";
import { DEFAULT_GATEWAY_ENDPOINT } from "../src/deployment.generated.js";
import { hashRequestAuth } from "../src/gateway/auth.js";

// Fixtures: gateway.molpha.io's answers for fx.reference (ECB, USD) on 2026-12-10, a signed value
// included (verified on the EVM testnets and Starknet Sepolia), and older molpha-data shapes that
// the gateway's derive and decoder still share.
const fixture = <T>(name: string): T =>
  JSON.parse(
    readFileSync(new URL(`./fixtures/data/${name}`, import.meta.url), "utf8"),
  ) as T;

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

type Call = { url: string; init: RequestInit };
type Reply = {
  status?: number;
  body: unknown;
  headers?: Record<string, string>;
};

function fakeFetch(respond: (c: Call) => Reply) {
  const calls: Call[] = [];
  const fn = (async (url: string | URL, init: RequestInit = {}) => {
    const c = { url: String(url), init };
    calls.push(c);
    const r = respond(c);
    return new Response(
      typeof r.body === "string" ? r.body : JSON.stringify(r.body),
      {
        status: r.status ?? 200,
        headers: { "content-type": "application/json", ...(r.headers ?? {}) },
      },
    );
  }) as typeof fetch;
  return { fn, calls };
}

const header = (c: Call, name: string) =>
  (c.init.headers as Record<string, string> | undefined)?.[name];

const FX = {
  template: "fx.reference",
  params: { publisher: "ecb", currency: "USD" },
};
const derivedFx = fixture<{ sourceId: string; template: string }>(
  "gateway-derive-fx-reference.json",
);
const valueFx = fixture<Reply & { headers: Record<string, string> }>(
  "gateway-value-fx-reference.json",
);

/** The gateway as far as a template's signed value goes: derive, then the value route. */
function gateway(value: (c: Call) => Reply = () => valueFx) {
  return fakeFetch((c) =>
    c.url.includes("/v1/data/derive") ? { body: derivedFx } : value(c),
  );
}

describe("decodePayload", () => {
  it("decodes a live SPL mint snapshot exactly as the service did", () => {
    // A snapshot's layout, payload and decoded fields as molpha-data returned them (2026-11-11).
    const env = fixture<{
      layout: PayloadField[];
      payload: string;
      fields: Record<string, string>;
    }>("unsigned-token-snapshot-solana.json");
    expect(decodePayload(env.layout, env.payload)).toEqual(env.fields);
  });

  it("matches the service's own decoder test", () => {
    // molpha-data internal/catalog/payload_test.go TestDecodePayload, byte for byte.
    const p = new Uint8Array(148);
    p[30] = 0x42;
    p[31] = 0x0f;
    p.fill(0xff, 32, 64);
    p[63] = 0xfe;
    p.set([0x10, 0x27, 0, 0, 0, 0, 0, 0], 64);
    p.set([0xfe, 0xff, 0xff, 0xff], 72);
    p.set([1, 0, 0, 0], 112);
    p.set(
      Uint8Array.from(
        Buffer.from(
          "c6fa7af3bedbad3a3d65f36aabc97431b1bbe4c2d2f6e0e47ca60203452f5d61",
          "hex",
        ),
      ),
      116,
    );
    const got = decodePayload(
      [
        { name: "u", offset: 0, length: 32, type: "uint", decimals: 3 },
        { name: "i", offset: 32, length: 32, type: "int" },
        { name: "a", offset: 0, length: 32, type: "address" },
        { name: "le", offset: 64, length: 8, type: "u64le", decimals: 4 },
        { name: "tick", offset: 72, length: 4, type: "i32le" },
        { name: "none", offset: 76, length: 36, type: "optionPubkey" },
        { name: "some", offset: 112, length: 36, type: "optionPubkey" },
      ],
      p,
    );
    expect(got).toEqual({
      u: "16.911",
      i: "-2",
      a: "0x000000000000000000000000000000000000420f",
      le: "1",
      tick: "-2",
      none: "",
      some: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    });
    expect(() =>
      decodePayload([{ name: "x", offset: 140, length: 32, type: "uint" }], p),
    ).toThrow(RangeError);
  });
});

describe("requestAuthDigest", () => {
  it("is the gateway's RequestAuth hash, with base58 addresses", () => {
    const fields = {
      programId: "dzemhcTeUnUEhDcyUssWP8GfcMCYwKezVg4U1hvdEJe",
      gatewayPda: "9iepoS911JJYYLuJ6LWemaKsgdz8tGoyLKMCPTaTz6gb",
      sourceId:
        "0x13564c7e2f2ca3619e40120c51e742f88d8bfb2974260cc1a953ee9dc356c094",
      signatures: 3,
      authTimestamp: 1794394621,
    };
    // 32-byte forms of the two addresses (base58-decoded independently with Buffer arithmetic).
    const b58 = (s: string) => {
      const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
      let n = 0n;
      for (const c of s) n = n * 58n + BigInt(A.indexOf(c));
      return Uint8Array.from(
        Buffer.from(n.toString(16).padStart(64, "0"), "hex"),
      );
    };
    const want = hashRequestAuth({
      programId: b58(fields.programId),
      gateway: b58(fields.gatewayPda),
      sourceId: fields.sourceId,
      signaturesRequired: 3,
      authTimestamp: 1794394621,
    });
    expect(requestAuthDigest(fields)).toEqual(want);
  });
});

describe("MolphaDataClient", () => {
  it("defaults to this build's gateway", async () => {
    expect(MOLPHA_DATA_URL).toBe(DEFAULT_GATEWAY_ENDPOINT.replace(/\/+$/, ""));
    const t = fixture<{ id: string }>("gateway-template-fx-reference.json");
    const { fn, calls } = fakeFetch(() => ({ body: { templates: [t] } }));
    const list = await new MolphaDataClient({ fetch: fn }).catalog({
      chain: "solana",
      class: "rates",
    });
    expect(list[0]!.id).toBe("fx.reference");
    expect(calls[0]!.url).toBe(
      `${MOLPHA_DATA_URL}/v1/data/catalog?chain=solana&class=rates`,
    );
    expect(calls[0]!.init.credentials).toBe("omit");
  });

  it("reads chains and one template under /v1/data", async () => {
    const { fn, calls } = fakeFetch((c) =>
      c.url.endsWith("/chains")
        ? { body: { chains: [], defaultProfile: "final" } }
        : { body: fixture("gateway-template-fx-reference.json") },
    );
    const c = new MolphaDataClient({
      baseUrl: "https://gw.example/",
      fetch: fn,
    });
    expect((await c.chains()).defaultProfile).toBe("final");
    expect((await c.template("fx.reference@1")).ref).toBe("fx.reference@1");
    expect(calls.map((x) => x.url)).toEqual([
      "https://gw.example/v1/data/chains",
      "https://gw.example/v1/data/catalog/fx.reference%401",
    ]);
  });

  it("derives, re-hashes and parses the source", async () => {
    for (const derived of [
      derivedFx,
      fixture<{ sourceId: string }>("derive-aave-reserve.json"),
    ]) {
      const { fn, calls } = fakeFetch(() => ({ body: derived }));
      const d = await new MolphaDataClient({
        baseUrl: "https://gw.example",
        fetch: fn,
      }).derive(FX);
      expect(d.parsed.idHex).toBe(derived.sourceId);
      expect(calls[0]!.url).toBe("https://gw.example/v1/data/derive");
      expect(JSON.parse(calls[0]!.init.body as string)).toEqual(FX);
    }
    const bad = { ...derivedFx, sourceId: "0x" + "00".repeat(32) };
    const c2 = new MolphaDataClient({
      fetch: fakeFetch(() => ({ body: bad })).fn,
    });
    await expect(c2.derive(FX)).rejects.toThrow(DataIntegrityError);
  });

  it("dry-runs: the status and the re-hashed source, never a value", async () => {
    const body = fixture<{ dryRun: { status: string } }>(
      "gateway-dry-run-fx-reference.json",
    );
    const { fn, calls } = fakeFetch(() => ({ body }));
    const r = await new MolphaDataClient({ fetch: fn }).dryRun(FX);
    expect(calls[0]!.url).toBe(`${MOLPHA_DATA_URL}/v1/data/dry-run`);
    expect(r.dryRun.status).toBe("ok");
    expect(r.parsed.idHex).toBe(derivedFx.sourceId);
    expect(JSON.stringify(r.dryRun)).not.toContain("1.088");
  });

  it("reads a template's signed value with a session, held to the derived source", async () => {
    const { fn, calls } = gateway();
    const r = await new MolphaDataClient({
      baseUrl: "https://gateway.molpha.io",
      fetch: fn,
    }).readSigned(FX, { bearer: "tok" });
    const url = new URL(calls[1]!.url);
    expect(url.pathname).toBe("/v1/data/fx/reference");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      publisher: "ecb",
      currency: "USD",
      signaturesRequired: "3",
    });
    expect(header(calls[1]!, "authorization")).toBe("Bearer tok");
    expect(calls[1]!.init.credentials).toBe("omit");

    const a = r.attestation;
    expect(r.derived.sourceId).toBe(derivedFx.sourceId);
    expect("0x" + a.payload.sourceId).toBe(derivedFx.sourceId);
    expect(a.payload.signaturesRequired).toBe(3);
    expect(a.payload.timestamp).toBe(1796891379900);
    expect(a.value).toBe("1.088");
    expect(a.roundId).toBe(
      "0xacd9fe8569ff31eb4a29cd4241bf67af49407b1b4ea831d701b3631468e40518",
    );
    expect(r.paymentReceipt).toBeUndefined();
  });

  it("pays with x402, returns the receipt, and surfaces the quote", async () => {
    const paid = gateway(() => ({
      ...valueFx,
      headers: { ...valueFx.headers, "PAYMENT-RESPONSE": "cmVjZWlwdA==" },
    }));
    const r = await new MolphaDataClient({ fetch: paid.fn }).readSigned(
      FX,
      { payment: "cGF5" },
      { signatures: 3 },
    );
    expect(header(paid.calls[1]!, "payment-signature")).toBe("cGF5");
    expect(header(paid.calls[1]!, "authorization")).toBeUndefined();
    expect(r.paymentReceipt).toBe("cmVjZWlwdA==");

    const quote = {
      x402Version: 2,
      accepts: [{ scheme: "exact", amount: "100000" }],
    };
    const q = gateway(() => ({
      status: 402,
      body: quote,
      headers: { "PAYMENT-REQUIRED": "ZW52" },
    }));
    const e = await new MolphaDataClient({ fetch: q.fn })
      .readSigned(FX, { x402: true })
      .catch((x) => x);
    expect(e).toBeInstanceOf(MolphaDataError);
    expect(e).toMatchObject({
      status: 402,
      code: "PAYMENT_REQUIRED",
      detail: { paymentRequired: "ZW52", body: quote },
    });
    expect(q.calls[1]!.init.headers).toEqual({});
  });

  it("refuses a signed value for another source, another quorum, or no round", async () => {
    const client = (reply: Reply) =>
      new MolphaDataClient({ fetch: gateway(() => reply).fn });
    const other = "0x" + "22".repeat(32);
    await expect(
      client({ ...valueFx, headers: { "molpha-source-id": other } }).readSigned(
        FX,
        { bearer: "t" },
      ),
    ).rejects.toThrow(/ran source/);
    const body = clone(valueFx.body) as {
      data: { attestation: { payload: { sourceId: string } } };
    };
    body.data.attestation.payload.sourceId = other.slice(2);
    await expect(
      client({ body }).readSigned(FX, { bearer: "t" }),
    ).rejects.toThrow(DataIntegrityError);
    await expect(
      client(valueFx).readSigned(FX, { bearer: "t" }, { signatures: 4 }),
    ).rejects.toThrow(/signaturesRequired 3/);
    await expect(
      client({ body: { status: "pending" } }).readSigned(FX, { bearer: "t" }),
    ).rejects.toThrow(/without a completed round/);
  });

  it("takes templates only", async () => {
    const c = new MolphaDataClient({ fetch: gateway().fn });
    await expect(
      c.readSigned({ source: {} } as never, { bearer: "t" }),
    ).rejects.toThrow(/requestSignedData/);
  });

  it("passes on both error shapes: the data routes' and a round's", async () => {
    const data = new MolphaDataClient({
      fetch: fakeFetch(() => ({
        status: 422,
        body: {
          error: {
            code: "PARAM_INVALID",
            message: "currency: unknown",
            input: "r",
          },
        },
      })).fn,
    });
    expect(await data.derive(FX).catch((e) => e)).toMatchObject({
      status: 422,
      code: "PARAM_INVALID",
      detail: { input: "r" },
    });

    const round = new MolphaDataClient({
      fetch: gateway(() => ({
        status: 503,
        body: { status: "error", error: "round timeout" },
        headers: { "Retry-After": "2" },
      })).fn,
    });
    expect(
      await round.readSigned(FX, { bearer: "t" }).catch((e) => e),
    ).toMatchObject({
      status: 503,
      code: "ROUND_FAILED",
      message: "round timeout",
      detail: { retryAfter: 2 },
    });
  });
});

describe("templateValuePath", () => {
  it("is the id with dots as slashes, without its version", () => {
    expect(templateValuePath("fx.reference@1")).toBe("/v1/data/fx/reference");
    expect(templateValuePath("lending.aave.reserve")).toBe(
      "/v1/data/lending/aave/reserve",
    );
    expect(templateValuePath("hl.openInterest@1")).toBe(
      "/v1/data/hl/openInterest",
    );
    expect(() => templateValuePath("../v1/round/execute")).toThrow(TypeError);
  });
});
