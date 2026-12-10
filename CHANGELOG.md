# @molpha/sdk

## 0.4.0

### Minor Changes

- 6a0b1b7: `@molpha/sdk/data`: `MolphaDataClient` now talks to the gateway's `/v1/data` instead of `https://data.molpha.io`, which was never deployed (every call failed with a network error).

  - The default base URL is this SDK build's gateway (`MOLPHA_DATA_URL`), and `chains`, `catalog`, `template` and `derive` use `/v1/data/chains`, `/v1/data/catalog`, `/v1/data/catalog/{id}` and `/v1/data/derive`.
  - New `dryRun(request)`: the source run once on a node, unsigned. It reports status only, never the value.
  - `readSigned(request, auth, { signatures })` takes a template and runs its signed value route (`GET /v1/data/<id>`). It pays with a session (`{ bearer }`) or x402 (`{ payment }`, or `{ x402: true }` for the 402 quote), and returns `{ derived, attestation, paymentReceipt? }`. The attestation is held to the derived source and the quorum, and its value is rendered from the signed bytes. RequestAuth is not accepted on this route: send the derived source with `MolphaSDK.requestSignedData` for that, or for a raw source.
  - Removed because the gateway serves no equivalent (Molpha Data is signed-only): `read`, `batch`, `snapshot`, `verify`, `checkEnvelope`, `toAttestation`, the `Envelope`, `BatchResult`, `SnapshotRead` and `VerifyResult` types, and the `apiKey` option.
  - New `templateValuePath(template)`, and `DerivedSource.layout` for `decodePayload` of a snapshot's preimage.

## 0.3.0

### Minor Changes

- 3b58ce8: Browser entry points and the round ID.

  - New subpath exports `@molpha/sdk/core`, `@molpha/sdk/evm` and `@molpha/sdk/starknet`. They depend only on
    `@noble/*`, so a browser app can use the attestation message hash, the verify calldata encoders and result
    parsers, and the reason codes without installing `@anchor-lang/core` or `bn.js`. The root entry is unchanged.
  - `deriveRoundId` and `deriveRoundIdHex` (`core`): `keccak256(keccak256("MOLPHA_PULL_ROUND_V1") || sourceId ||
u32be(signaturesRequired) || u32be(registryVersion) || u64be(timestamp ms))`, locked to the gateway's golden vector.
  - `bitmapToIndices` moves from `solana/accounts` to `core/selection` (still exported from both), left-pads short hex
    such as the `"4"` the gateway sends, and throws on hex longer than 32 bytes instead of reading its first 32.

- 55beb9d: Molpha Data client: `@molpha/sdk/data`.

  - `MolphaDataClient` for the Molpha Data API (`https://data.molpha.io`): the template catalog, `derive` (template and
    parameters to a canonical source), unsigned `read`, `readSigned` paid with the caller's own session, RequestAuth or
    x402 payment, `batch`, `snapshot` and `verify`.
  - Every source the service returns is parsed and re-hashed with this SDK's source code and refused when it does not
    hash to its `sourceId`; a signed envelope's attestation must name that source and value, and its EVM and Starknet
    calldata must equal what this SDK builds (`checkEnvelope`, `DataIntegrityError`).
  - `decodePayload` decodes a snapshot's payload with its published layout; `toAttestation` turns a signed envelope into
    the SDK's `Attestation`; `requestAuthDigest` is the RequestAuth hash with base58 addresses.
  - Browser-safe: `@noble/hashes` only.

- 6da7383: `simulateSource()` (and `MolphaGateway.simulateSource()`): evaluate a source over inputs you supply on a
  gateway's `POST /v1/source/simulate`, with the nodes' own evaluator. Each input is an http `body`, decoded
  `fields` (a chain input with its `block`), or an `error`; nothing is fetched, signed or charged, so a
  policy's outcome and fallback can be checked against any data. Results of `requestSignedData` carry
  `roundId`, derived from the signed payload: the key of the round's archive page and, for a policy source,
  each node's receipt of it.
- 65c69c3: Provider signers, and `submit_attestation` without signer accounts (program `dev`, `333b5c9`).

  **Breaking**

  - `submit_attestation` takes no signer accounts: the program reads each signer's key from the
    registry snapshot's record for its bit and refuses remaining accounts
    (`UnexpectedSignerAccounts`). `MolphaSolanaClient.submitAttestation` / `submitAttestations` pass
    none and sum the coalition key from the snapshot's record keys, so they read no `Node` account.
    After a key rotation the record key is the one the version names, which can differ from the
    `Node` account's current key.
  - `resolveRemainingAccounts` is replaced by `resolveSignerKeys(signersBitmap, registry)`, which
    returns the signers' record keys in bit order. `RegistryView` gains `nodeKeys` and
    `providerKeys` (`null` for a hole), and `registrySignerKey` reads one.
  - A `Registry` snapshot is a header (`node_count` and `provider_count`, a byte each) and two record
    tables: the node slots, then the provider slots (provider slot `p` signs at bit `64 + p`; slot 0
    is reserved). `RegistryView` has `providerCount` and `providers`, and `registrySigner(registry,
bit)` resolves either table. The registry read checks the account's owner and discriminator.
  - Committee selection draws over node slots only: provider records are never drawn, and a live-slot
    list naming a slot at or above 64 is refused. This changes the draw for a registry whose
    `node_count` reached past 64 in the previous single-table layout (`selection_holes.vectors`
    follows the verifier's).
  - `estimateSubmitTransactionSize` / `maxAttestationsPerTransaction` no longer count signer
    accounts: three attestations fit in a transaction whatever the signer count. `distinctSigners` is
    accepted and ignored.
  - `RegistryInfo` (the gateway's `GET /v1/nodes` registry) matches the gateway: `nodeCount` is the
    number of live nodes and the new `slotCount` the slot count, holes included. `liveCount` is gone.
    `eligibleSetSize` reads `nodeCount` as the live count.
  - The `dev` profile targets program `dzemhcTeUnUEhDcyUssWP8GfcMCYwKezVg4U1hvdEJe` (what
    `https://dev-gateway.molpha.io/` runs against) with its IDL: provider instructions and accounts,
    `rotate_node_key`, `extend_registry`, `RegistryState.next_provider_id`.

  **Added**

  - `requireProvider` on `requestSignedData` asks for a round the source's provider signer also
    signs. The source must name the provider in its `provenance` block. The provider counts toward
    `signaturesRequired`, so the round is `signaturesRequired - 1` nodes plus the provider: selection,
    the paid-source authorizations and the gateway quote use that node quorum. While the signer is
    down, or when it refuses the round, the gateway answers 503 and there is no committee-only
    fallback.
  - `nodeQuorum(signaturesRequired, provider)`, `hasProviderBit`, `providerBitCount`, and a
    `requireProvider` argument on `deriveSelectionBitmap` and `eligibleSetSize`.
  - `assertSignerCount` mirrors the program: at most one provider bit, at least `signaturesRequired`
    signers counting it, and at most `nodeQuorum + redundancyBuffer` node bits.
  - Source `provenance: { provider }` block (validated, part of the canonical source).

- 65c69c3: Fixed 100 ms round tick.

  **Breaking**

  - The gateway stamps each round with its millisecond clock floored to a fixed 100 ms tick
    (`floor(nowMs / 100) * 100`). The tick is a protocol constant, the same on every gateway and
    node: it is not configurable and `GET /v1/info` does not report it. Nodes reject a round whose
    timestamp is off the grid.
  - One feed (a source, a quorum and a registry version) runs at most 10 rounds per second. Requests
    for the same feed inside one tick share one round: the nodes run it once and every caller gets
    the result.
  - One consumer gets one round per tick per feed. A second request by the same consumer for the same
    source and quorum inside the tick is HTTP 409.
  - The `tickMs` option of `requestSignedData` and the `msUntilNextTick` export are removed, and
    `GatewayInfo` has no `tickMs`. `requestSignedData` makes no `/v1/info` call to plan a retry.
  - `retryDelayMs(cause, failures, random?)` takes no clock and no tick. A 409 is retried after one
    full tick (`ROUND_TICK_MS`) plus up to 20 ms of jitter; a full tick puts the retry in a later tick
    whatever the offset between the client's clock and the gateway's, so no boundary is computed from
    the local clock. A 503 or 429 waits the later of the gateway's `Retry-After` and the backoff step
    (250 ms doubling to 5 s), plus up to one more step. Other transient failures wait the backoff
    step, half of it randomized. `maxRetries` bounds all of them.
  - A retried request is a new round: it spends another unit of round quota or needs another payment,
    and with a paywalled source another set of payment authorizations. Nothing ties a retry to the
    attempt before it.
  - The gateway limits the total load: at capacity it answers HTTP 503 with a `Retry-After`, a
    consumer over its request rate gets HTTP 429, and a round too few nodes accepted is a 503 too.
    `requestSignedData` retries them with backoff and throws a `GatewayError` carrying the status
    when the attempts run out.

  **Added**

  - `ROUND_TICK_MS` (100): the round tick in milliseconds.
  - `MolphaGatewayOptions.sleep`: the wait between attempts, injectable for tests (as `random` is).

- 17a1a08: Source format: accept the svm `accountInfo` read (fields `lamports`, `owner`, `executable`, `space`) and the `pow` operator, matching the node. New builders `svmAccountInfo` and `pow`.
- ec4a8b7: Source format: a JSON filter term's key may name a nested value, up to 4 names joined by `.` (`[?(@.position.coin=='BTC')]`), matching the node.
- 77f3439: Source format: accept JSON filters with 2 to 4 terms joined by `&&` (`[?(@.LineNumber=='2' && @.TimePeriod=='2026Q2')]`) and layout ring fields (`ring: {index, back, len, stride}`, one slot of a ring buffer such as a Raydium CLMM or Meteora DLMM observation array), matching the node. `layoutDecode` takes an optional `ring` per field.
- 7f32669: Sources replace API configs.

  **Breaking**

  - `apiConfig` is gone. A request carries a `source`: one JSON document with up to four typed inputs
    (`http`, `evm`, `starknet`, `svm`), decoders, a transform over exact decimals, assertions and a
    declared output (`int256`, `uint256`, `bool`, `bytes32`, `string32`, `keccak256`). `sourceId` is the
    keccak256 of its canonical bytes: UTF-8, sorted keys, no whitespace, every number a string.
  - Removed: `APIConfig`, `AggregationConfig`, `canonicalizeAPIConfig`, `deriveSourceIdString`,
    `canonicalizeAggregation`, `assertAggregationQuorum`, `AggregationConfigError`, and the `multiply:`
    value transform. Tolerance mode is `source.aggregation` over an `int256` output; there is no
    `numeric` block.
  - A value is no longer hashed implicitly when it is longer than 32 bytes. Use a `keccak256` output:
    the response carries the preimage as `valuePreimage` (at most 1024 bytes), and `submitAttestation`
    passes it as `rawValue` when it is at most 256 bytes.
  - `Attestation.value` is the signed word rendered by the source's output type, and the gateway no
    longer returns `configHash` or `aggregation`.
  - A `{{secret.NAME}}` placeholder is accepted only in an `http` input's URL (after the scheme, host
    and port), a header value or a request body text.

  **Added**

  - `defineSource`, `jsonPriceSource`, the `sx.*` builders, `parseSource`, `deriveSourceId`,
    `deriveSourceIdHex`, `canonicalize`, `checkChains` and `CHAIN_LIST`, `lintSource`, `formatValue`,
    `verifyPreimage`, `SourceError`.
  - Chain inputs: an EVM or Starknet call, storage slot or balance read at a block pinned from the
    round time, and a Solana account or token supply read with a fixed-layout decoder.

- 5193f9c: Source format: accept the `interp` operator (piecewise-linear interpolation over 2 to 16 points), matching the node. New builder `interp(x, points, { scale, round })`.
- 35da301: Stable profile (`latest`) targets the main-release deployment.

  **Breaking**

  - The `stable` profile's Solana program is `MoLFzbM2hpKDGRmsbvB4vLdrNLHyZU8TkXQ1izbbtmB` (devnet),
    replacing `MoLF3pgVA9MENSuEujxNNSMaTo71aLyewaH5nrWfUZs`. `idl/profiles/stable/molpha.json` is
    the IDL stored on-chain for it: the same program build as the `dev` profile (provider signers,
    stable registry slots, signing keys held in the registry records) at a different address.
  - `MOLPHA_VERIFIER_ADDRESS` in the `stable` profile is `0xae75409cb23EB85023d23A7AE37B322e53B9d485`
    (stable registry slots, millisecond timestamps), the same address on Sepolia, Arbitrum Sepolia,
    Base Sepolia, Avalanche Fuji and BNB Smart Chain testnet. `0xA6e49A3A1caf3E110cC04765B934C8FF118C2568`
    is deprecated.
  - `MOLPHA_VERIFIER_STARKNET_SEPOLIA` in the `stable` profile is
    `0x0134f5bf69aac953b62b3589f87f771c723f310c3c367af7cf1c86b048b764b4`.
  - `MolphaEvmNetwork` adds `base-sepolia`.
  - The `dev` profile keeps its program and leaves its verifiers unset, so a `dev` build falls back
    to the new stable verifier addresses (`MOLPHA_DEV_VERIFIERS_PROVISIONAL` stays `true`).

  The default gateway is unchanged (`https://gateway.molpha.io/`).

- 65c69c3: Stable registry slots; committee selection is not part of verification.

  **Breaking**

  - A removed node leaves a hole in the registry snapshot instead of the last node taking its place:
    every other node keeps the signer bit it signs with, and a new registration takes the lowest
    hole. `RegistryView.nodes` is `Array<Address | null>` (`null` is a hole) and `nodeCount` is the
    slot count, holes included. `resolveSignerKeys` and `verifyNodeKeysForPrivateApi` refuse a bit
    that names a hole.
  - The committee is drawn over the live members: `deriveSelectionBitmap(..., liveSlots?)` draws
    `min(signaturesRequired + redundancyBuffer, live members)` ranks and maps rank `r` to slot
    `liveSlots[r]`. Without holes the result is unchanged. `RegistrySelectionConfig.liveSlots` and
    `MolphaSolanaClient.getRegistrySelectionConfig()` carry the live slots; a private-API round
    encrypts for the live slots, not `0..nodeCount`.
  - Verifiers no longer require `signers ⊆ selection`; any quorum of live nodes verifies. The
    `BAD_QUORUM` code now means a set signer bit names no live node (past the last slot or on a hole).
  - The EVM verifier ABI drops `redundancyBuffer()`; the contract has no redundancy buffer.
  - `MolphaSolanaClient` reads a registry snapshot in the current layout (header plus one record per
    slot) directly; the snapshot in the previous fixed layout (a 256-entry address array) is no
    longer read.

  **Added**

  - `mapRanksToSlots`, `decodeRegistryAccount`, `liveSlots`.

- 57259d3: Source format: accept the optional absolute tolerance band `aggregation.maxDeviationAbs` (an unsigned integer string from 1 to 2^255 - 1 in raw output units), matching the node. A value is in band when the relative test holds or it is within `maxDeviationAbs` of the median. The key is omitted when unused, so existing sources keep their IDs. `defineSource`'s `aggregation` and `jsonPriceSource`'s `tolerance` take `maxDeviationAbs`.

### Patch Changes

- e383bc7: `@molpha/sdk/utils` loads with `@anchor-lang/core` 1.2.2.

  Anchor 1.2.2 exports `Wallet` through a getter that Node's ESM loader does not see as a named
  export of the CommonJS package, so `import { Wallet } from "@anchor-lang/core"` in
  `dist/utils.js` failed with `SyntaxError: ... does not provide an export named 'Wallet'`. The
  SDK no longer imports Anchor's `Wallet` at runtime:

  - `KeypairWallet` (new, exported from `@molpha/sdk` and `@molpha/sdk/utils`): an Anchor `Wallet`
    backed by a keypair that signs legacy and versioned transactions, with the same behaviour as Anchor's
    Node `Wallet`.
  - `walletFromKeypairFile` returns a `KeypairWallet`.
  - `Wallet` from `@molpha/sdk/utils` is now the SDK's subclass of `KeypairWallet`, with
    `new Wallet(keypair)` and `Wallet.local()` as before. It is no longer Anchor's class, so
    `instanceof` checks against Anchor's `Wallet` no longer match.

  The peer range stays `^1.2.1`. A test loads the built `index` and `utils` entry points in a
  plain Node process against the locked Anchor version, now 1.2.2.

- 6e2b0f9: Source policies (node-client docs/policy.md).

  - `parseSource` accepts the optional `policy` block: candidates with per-input rules, a combinator (`single`,
    `median`, `weightedMedian`, `allEqual`, `majority`, `fallback`, `primaryPlusOne`), independence,
    `inconclusiveIf` and `inconclusive: { fallback }`; the references `$tsMs`, `$value`, `$agg`, `$n` and, in a
    fallback, `$reason`; the operators `and`, `or`, `not` and `in`; a 128-node budget with a policy. Held to the
    node client's `policy-vectors.json` and `analyze-vectors.json`.
  - A policy's fallback is the value its nodes sign, under the source's own ID, when the policy concludes
    INCONCLUSIVE; without one they refuse. `fallbackWords(src)` lists the words it can sign, and
    `readOutcome(payload, src)` reads a verified attestation as the source's result or its fallback.
  - `analyzeSource` returns the same static analysis as the node and gateway (inputs, hosts, chains, candidates,
    the fallback's values and whether a result can equal it, expression counts, capabilities, warnings).
  - Builders: `sx.and`, `sx.or`, `sx.not`, `sx.inList`, and `SourceInput.policy` with every default written out
    (`policyDocFor`).
  - `MolphaGateway.requestSignedData` adds `outcome` (`conclusive` or `fallback`) and `reason` for a source with
    a policy. The outcome is read from the signed value as `readOutcome` reads it, never from the gateway's
    unsigned label; the label only supplies the reason, when it agrees.
  - A fallback is type-checked (`if` conditions and `and`/`or`/`not` arguments are tests, comparisons are of one
    kind). The analysis rounds a literal transform result to the output's decimals, as nodes encode it, and
    compares encoded words in assertions (`bytes32`/`string32` padding, `keccak256` of a string and its bytes).

- b3789b9: Policy engine fixes from the 2026-11-24 validation:

  - `readOutcome` returns `null` for a value that is not one 32-byte word.
  - `simulateSource` checks that the gateway's answer is about the source that was sent (its `sourceId`), and returns the `timestampMs` it evaluated at.
  - `distinctHosts` treats a host with a trailing dot as the same host (`api.example.com.` is `api.example.com`), as nodes do.

## 0.2.0

### Minor Changes

- 72ecf35: Bake distinct deployment defaults per npm channel at build time.

  **Added**

  - `config/deployments.json` and `idl/profiles/{stable,dev}/` — selected by `MOLPHA_SDK_PROFILE` via `scripts/select-profile.ts` before build/test.
  - `MOLPHA_SDK_PROFILE` and `MOLPHA_DEV_VERIFIERS_PROVISIONAL` exports so consumers can see which defaults were baked in.

  **Fixed**

  - `@molpha/sdk@latest` (`stable`) now defaults to `https://gateway.molpha.io/` and the Brebeneskul program `MoLFGDp…` instead of the shared dev-gateway URL.
  - `@molpha/sdk@dev` defaults to `https://dev-gateway.molpha.io/` and program `chivcFQ…`. EVM/Starknet addresses stay provisional (stable fallback) until the Attestation-interface redeploy fills the manifest.

- 766681b: Match the epoch-settlement Solana program (`molpha-solana-program` `3d01170`) and add median tolerance mode.

  **Breaking**

  - The vendored IDL (`MOLPHA_IDL`) is regenerated for `3d01170`. Round-settlement, bond and punish instructions are gone; epoch / ticket instructions are added; `Subscription` and `Delegate` lose their usage fields; `Node.owner` is `Node.authority`; `Registry` gains `active_from`; `add_plan` / `update_plan` take `config: PlanConfig`.
  - `SubscriptionInfo.usedRounds`, `prepaidUsdc` and `price` are removed. The program no longer stores them: round quota is counted by the gateway's off-chain outbox, so there is no on-chain "rounds used" figure to read or poll. `SubscriptionInfo` is now `{ owner, planType, validUntil, maxRounds, delegateCount, maxDelegates, maxSigners }`.
  - `submit_attestation` arguments changed to `{ attestation: { payload, signature }, rawValue, coalitionKey }`. `buildSubmitAttestationArgs(result, coalitionKey, rawValue?)` now requires the coalition key. `MolphaSolanaClient.submitAttestation` computes it by fetching the signer `Node` accounts (one batched read); pass `{ coalitionKey }` to skip that fetch, or `{ rawValue }` for values longer than 32 bytes. It also rejects signer counts outside `[signaturesRequired, signaturesRequired + redundancyBuffer]` before sending.
  - `FeedAccount` gains `submitter` and its `value` is always 32 bytes; `RegistryView` gains `activeFrom`; `nodePda(owner)` is `nodePda(authority)` (same seeds).
  - `attestationMessageHash` follows the cross-VM encoding: `value || sourceId || u32be(registryVersion) || u8(signaturesRequired) || u64be(timestamp) || signersBitmap` (141 bytes), pinned against the Rust and Go golden vector.
  - `canonicalizeAPIConfig` / `deriveSourceId` throw `AggregationConfigError` for an invalid `aggregation` (including `mode: "exact"`). A gateway response whose `configHash` differs from the derived `sourceId` is rejected, as is one whose echoed `aggregation` differs from the request (or appears on an exact request).

  **Added**

  - Median tolerance mode: optional `APIConfig.aggregation` (`{ mode: "tolerance", rule: "median", maxDeviationBps, maxAgeMs, numeric: { type: "int256", decimals } }`). It is part of the `sourceId` and omitted for exact mode, so existing configs keep their ids. Only `median` / `int256` are supported, `signaturesRequired >= 3` is enforced client-side, and the nested object is rebuilt in canonical key order. Flows through the gateway request body, private-API encryption and `MolphaSDK.requestAndSubmit`. Known-answer `sourceId` pinned against the node's `TestAggregationSourceIdentity`.
  - For tolerance results `DataUpdateResult.value` is rendered from the signed `valuePacked` at the source's `decimals`, and the signed response fields (`valuePacked`, `signersBitmap`, `s`, `commitmentAddr`) are required.
  - Signed-`int256` helpers mirroring the node's `new/tolerance`: `encodeInt256Decimal`, `encodeInt256`, `decodeInt256`, `formatInt256Decimal`, `INT256_MIN`, `INT256_MAX`.
  - `computeCoalitionKey(keys)` — the affine secp256k1 sum of the signers' public keys, pinned against the Rust verifier (`molpha_verifier::coalition_key`) on the 12-node fixture.
  - Exports `AggregationConfig`, `NumericConfig`, `AggregationConfigError`, `canonicalizeAggregation`, `assertAggregationQuorum`, `MIN_TOLERANCE_SIGNATURES`, `CoalitionKey`, `Secp256k1KeyInput`, `SubmitAttestationArgs` (and its payload / signature parts).

  Not covered: epoch settlement itself (`submit_ticket`, sweeps), which the gateway and the program CLI drive, and an end-to-end run against a live validator, gateway and nodes. Tolerance requests need a gateway and nodes that forward and honour `aggregation`; this was checked against the sources in the workspace, not a running deployment.

- e642657: EVM helpers target the current Molpha EVM verifier (`molpha-core-contracts` #23 and the selection
  patch), `verify(Attestation attestation, uint64 maxAge) returns (bool success, uint8 code)`.
  `MOLPHA_VERIFIER_ADDRESS` is unchanged and will be updated with the redeploy.

  **Breaking**

  - `MOLPHA_VERIFIER_ABI` describes `verify(Attestation, uint64) -> (bool, uint8)` in place of
    `verify(DataUpdate, SchnorrSignature) -> bool`.
  - `buildEvmVerifierArgs(result, { maxAge })` now returns `{ attestation, maxAge }`, where
    `attestation` is the nested `{ payload, signature }` object with Solidity member names and viem
    primitive types, ready for `readContract` or an ethers `Contract`. `maxAge` is required: `0`
    disables the verifier's freshness check, which a stateless verifier should not do silently.
  - `EvmDataUpdateTuple` / `EvmSchnorrSignatureTuple` are replaced by `EvmAttestationPayload` /
    `EvmSchnorrSignature` / `EvmAttestation`. Payload members follow ABI order (`value`, `sourceId`,
    `registryVersion`, `signaturesRequired`, `timestamp`), `signaturesRequired` is `uint8`
    and `timestamp` is a `bigint`.
  - The builder range-checks every integer against its Solidity type and throws `RangeError`
    instead of producing calldata the ABI decoder would revert on.

  **Added**

  - `encodeEvmVerifyCalldata(args)` — calldata for a raw `eth_call`, pinned against Foundry's
    encoding of the contract's own attestation fixture.
  - `parseEvmVerifyResult(returned)` — decodes `(bool, uint8)` from raw return data or a decoded
    viem/ethers tuple into `{ success, code, reason }`.
  - `MOLPHA_VERIFIER_ABI` now includes every read-only registry view (`getTotalNodes`,
    `redundancyBuffer`, `getRegistryRoot`, `getRegistryPointer`, `activatesAt`, `retiredAt`,
    `isLatestVersion`, `nodeStatus`, `isNode`) and the `InvalidRegistryVersion` error.
  - `u8` encoding helper.

  **Fixed**

  - `attestationMessageHash` / `attestationMessageHashFromResult` now hash
    `value ‖ sourceId ‖ u32 registryVersion ‖ u8 signaturesRequired ‖ u64 timestamp ‖ signersBitmap`,
    the preimage the node signer produces and the EVM, Solana and Starknet verifiers check. The
    previous layout matched no current verifier. `signaturesRequired` outside `0..255` now throws
    instead of wrapping.

- c981c69: Support API sources that are themselves x402-paywalled, matching the gateway's paid-source release.

  **New**

  - `requestSignedData({ sourcePayment: { signer } })` pays a paywalled source directly from the caller's own wallet. The SDK reads the source's own 402, signs one EIP-3009 transfer authorization per node in the round's eligible set (`min(signaturesRequired + redundancyBuffer, nodeCount)`), and sends them as `sourcePayments`. Payment goes to the source, never to Molpha, and the round still costs exactly one round of subscription quota.
  - `UpstreamPaymentRequiredError` — thrown, with the gateway's `quote`, when a source is paywalled and no `sourcePayment` was supplied. Terminal: such a round is never retried blindly.
  - `probeSource`, `signSourcePayments`, `eligibleSetSize`, `parseUpstreamQuote` for x402-native agents driving `/v1/x402/execute` with their own client.
  - `createEvmSignerFromPrivateKey`, `evmAddressFromPrivateKey`, and EIP-712/EIP-3009 primitives (`transferWithAuthorizationDigest`, `domainSeparator`, `toChecksumAddress`). Isomorphic — no `Buffer`, so browser bundles are unaffected.
  - `gateway.getNodesInfo()` returns the peer set plus the gateway's advisory `registry` policy (`version`, `nodeCount`, `redundancyBuffer`) now reported by `GET /v1/nodes`. The on-chain read stays authoritative for `requestSignedData`.
  - `bytesToBase64` / `base64ToBytes` encoding helpers.

  Beta signs `exact` payments in USDC on Base and Base Sepolia only; any other network or asset is rejected before anything is signed.

- 766681b: Remove compatibility aliases: `deriveApiConfigHash`, `submitDataUpdate`, `nodeWalletFromFile`, `keypairFileSigner`, `DataUpdateResult`, and `attestationMessageHashFromResult`. Use `deriveSourceId`, `submitAttestation`, `walletFromKeypairFile`, `Attestation` / `AttestationPayload`, and `attestationMessageHashFromAttestation` instead.

  `Attestation` nests signed fields under `payload` and `signature` (replacing flat `valuePacked`, `timestamp`, and top-level signature fields). Gateway `value` remains the human-readable decode.

- e642657: Align the Solana client and vendored IDL with the latest Molpha program.

  **Breaking**

  - `SubscriptionInfo` no longer exposes the removed on-chain `prepaidUsdc` and `price` fields.
  - `SubmitAttestationArgs` now matches the program's nested `{ attestation, rawValue }` layout.

  **Added**

  - `submitAttestation` accepts an optional `rawValue` preimage, validate its
    size and keccak digest client-side, and submit it using the program's hashed-value flow.
  - `FeedAccount.submitter` reflects the submitter now stored in the on-chain feed account.

- 81c88bd: Protocol release: `sourceId` replaces `feedId`, request auth binds the gateway, new Solana program (`submit_attestation`).

  **Breaking**

  - `feedId` is gone. A round is identified by `sourceId = deriveSourceId(apiConfig)` — `deriveFeedId` / `deriveFeedIdString` are removed. `DataUpdateResult.feedId`, `NodeKeyVerifierArgs.feedId`, the EVM tuple label and the Starknet `feed_id` field are renamed to `sourceId` / `source_id`; the EVM ABI component `jobId` is now `sourceId` (encoding unchanged).
  - `MolphaGateway.requestSignedData` no longer takes `feedId` (it derives `sourceId` from `apiConfig`) and `prepareContext()` takes no argument. `MolphaSDK.requestAndSubmit(opts)` drops the positional feed id.
  - Gateway request auth is now `keccak256("MOLPHA_REQAUTH_V1" || programId || gatewayPda || sourceId || u8(signaturesRequired) || u64le(timestamp))` (`hashRequestAuth`); `authMessage` is removed. Because the hash binds each gateway's on-chain account, endpoints accept `{ url, gatewayAuthority }`; when the authority is omitted the SDK fetches it from `GET /v1/info`. The auth signature is computed per endpoint tried.
  - Solana client targets program `MoLFnEbuMS5gWnXNfUMLAYSqRM3eQZKWRzjeMQfqbT3`: `submitAttestation` (returns the feed PDA), `readFeed(sourceId, signaturesRequired, submitter?)` (feeds are keyed per submitter), registry reads use the version-addressed zero-copy `Registry` (`getRegistrySelectionConfig` now returns `nodeCount`), signer accounts resolve from `registry.nodes[bit]` (`VIRTUAL_INDEX` and previous-version remapping removed), `nodePda(owner)`, `subscribe`/`extendSubscription` use the ATA treasury, `PlanInfo.maxRounds` added.

  **Added**

  - `attestationMessageHash` / `attestationMessageHashFromResult` (`MESSAGE_PREFIX = keccak256("MOLPHA_MESSAGE_V1")`), `MOLPHA_PROGRAM_ID`, `registryPda`, `gatewayPda`, `deriveGatewayPda`, `MolphaGateway.fetchGatewayInfo`, `MolphaSolanaClient.readRegistry`.
  - Selection size follows the on-chain `nodeCount`; the node list is only fetched when a round needs it.

- 06fea9e: Starknet helpers target the cross-VM parity release of the Molpha Starknet verifier,
  `verify(attestation: Attestation, max_age: u64) -> (bool, u8)`.

  **Breaking**

  - `buildStarknetVerifierArgs(result, { maxAge })` now returns `{ attestation, maxAge }`, where
    `attestation` is the nested Cairo `Attestation { payload, signature }`. `maxAge` is required:
    `0` disables the verifier's freshness check, which a stateless verifier should not do silently.
  - `StarknetDataUpdate` is replaced by `StarknetAttestationPayload`, with members in Cairo `Serde`
    order (`value`, `source_id`, `registry_version`, `signatures_required`, `timestamp`)
    and `signatures_required` narrowed to `u8`. `StarknetVerifierArgs` changes shape accordingly.
  - The builder now range-checks every integer against its Cairo type and throws `RangeError`
    instead of producing calldata that would revert during deserialization.

  **Added**

  - `encodeStarknetVerifyCalldata(args)` — the 13-felt calldata for a raw `starknet_call`, pinned
    against the Cairo verifier using the EVM golden vector.
  - `parseStarknetVerifyResult(response)` — decodes `(bool, u8)` from a raw call or an ABI-aware
    client into `{ success, code, reason }`.
  - `VERIFY_CODES`, `VerifyCode`, `VerifyCodeName`, `verifyCodeName` — the verifier result codes
    shared across the EVM and Starknet verifier contracts.

- 1aa926e: Gateway-assigned millisecond timestamp.

  **Breaking**

  - `timestamp` is unix **milliseconds** and is the gateway's clock, floored to the 100 ms round tick,
    at the moment it stamps the round; the caller never chooses it. The request body carries no round
    timestamp. `requestSignedData` takes `timestamp`, the signers' bitmap and the rest of the signed
    fields from the response and refuses a response that lacks any of them. The response is the gateway's nested
    `{ status, data: { attestation: { payload, signature }, value, fresh } }` shape only.
  - `deriveSelectionSeed` hashes the one-second window index, `timestamp / 1000`
    (`SELECTION_WINDOW_MS`), under `MOLPHA_SELECTION_V1`; committees follow the timestamp's second.
    `deriveSelectionBitmap`'s `ts` is in milliseconds.
  - A retry is a new round: the gateway stamps it anew.
  - Private API secrets are encrypted for every registry node (the committee is unknown until the
    gateway has stamped the round); the gateway forwards only the selected nodes' envelopes.
    `NodeKeyVerifierArgs` is `{ sourceId, registryVersion, nodeIndexes, nodes }` and covers all of them.
  - EVM/Starknet helpers pass `timestamp` through in milliseconds; `maxAge` stays in seconds.
  - `GET /v1/nodes` and `GET /v1/info` payloads must be in the gateway's `{ status, data }` envelope.

  **RequestAuth**

  - Gateway requests are authorized by `RequestAuth`: the subscription owner or a delegate signs
    `keccak256("MOLPHA_REQAUTH_V1" || programId || gatewayPda || sourceId || u8(signaturesRequired) || u64le(authTimestamp))`
    and the body carries `authSig` and `authTimestamp`. `authTimestamp` is unix **seconds** from the
    SDK clock, read fresh for every attempt and endpoint; it is a freshness stamp for the
    authorization only and is not part of the round. `hashRequestAuth` takes `authTimestamp`.
  - The `signer` / `defaultSigner` options, `MolphaWallet.signAuthMessage`, `gatewaySignerFromWallet`
    and `signerFromKeypair` sign it.

  **Added**

  - `timestampSeconds` and `timestampAgeSeconds` for comparing the timestamp with
    chain clocks (Solana `Clock`, EVM `block.timestamp`, epochs, `maxAge`), which are in seconds.

### Patch Changes

- 9bcac99: Submit several attestations of one feed in one transaction.

  **Added**

  - `MolphaSolanaClient.submitAttestations(attestations, opts?)`: one transaction with a
    `submit_attestation` instruction per attestation, in timestamp order. Instructions run in the order
    they are listed, so all of them apply, oldest first, however other transactions are ordered on the
    way to the leader. Transactions sent milliseconds apart for one feed are overtaken by a newer one
    often enough to matter (about a third at 250 ms spacing in a devnet run), and the older one fails
    with `FeedNotNewer`. A batch spaces the transactions several times further apart and spends one
    fee for all of them. The transaction is atomic: if it fails, none of its attestations applies.
  - `BatchTooLargeError` (a `RangeError`): thrown, with nothing sent, when the attestations do not fit
    in a 1232 byte transaction. `fits` says how many do, oldest first.
  - `estimateSubmitBatchComputeUnits`, `estimateSubmitTransactionSize`, `maxAttestationsPerTransaction`
    and `SUBMIT_INSTRUCTION_DATA_BYTES`, to plan a batch. With three signers three attestations fit; with
    four or five only two; a priority-fee instruction can cost one when the signer sets differ.

  `submitAttestation` is unchanged; it now shares its preparation with the batch path.

## 0.1.0

### Minor Changes

- cd8ad49: Rename package to `@molpha/sdk`.
