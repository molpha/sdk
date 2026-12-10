---
"@molpha/sdk": minor
---

`@molpha/sdk/data`: `MolphaDataClient` now talks to the gateway's `/v1/data` instead of `https://data.molpha.io`, which was never deployed (every call failed with a network error).

- The default base URL is this SDK build's gateway (`MOLPHA_DATA_URL`), and `chains`, `catalog`, `template` and `derive` use `/v1/data/chains`, `/v1/data/catalog`, `/v1/data/catalog/{id}` and `/v1/data/derive`.
- New `dryRun(request)`: the source run once on a node, unsigned. It reports status only, never the value.
- `readSigned(request, auth, { signatures })` takes a template and runs its signed value route (`GET /v1/data/<id>`). It pays with a session (`{ bearer }`) or x402 (`{ payment }`, or `{ x402: true }` for the 402 quote), and returns `{ derived, attestation, paymentReceipt? }`. The attestation is held to the derived source and the quorum, and its value is rendered from the signed bytes. RequestAuth is not accepted on this route: send the derived source with `MolphaSDK.requestSignedData` for that, or for a raw source.
- Removed because the gateway serves no equivalent (Molpha Data is signed-only): `read`, `batch`, `snapshot`, `verify`, `checkEnvelope`, `toAttestation`, the `Envelope`, `BatchResult`, `SnapshotRead` and `VerifyResult` types, and the `apiKey` option.
- New `templateValuePath(template)`, and `DerivedSource.layout` for `decodePayload` of a snapshot's preimage.
