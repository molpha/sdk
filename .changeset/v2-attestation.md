---
"@molpha/sdk": minor
---

V2 attestations and the new Solana account layouts. Breaking: V1 attestations and the earlier program are no longer supported.

- `signature.signersBitmap` is replaced by `nodeBitmap` (the 64 node slots, 8-byte hex) and `providerKeyId` (0 when no provider signed). The signed message is `MOLPHA_MESSAGE_V2`, 121 bytes.
- `submitAttestation` passes the provider key's account for a provider round, and refuses one the key was not valid for. `SubmitSizeOptions` takes `providerRound`.
- New: `verifyAttestation` and `verifyProvenance`, on `MolphaSolanaClient` and as functions over decoded accounts, with `AttestationError.code` naming the failed rule; `readProviderKey`, `decodeProviderKeyAccount`, `providerKeyPda` and `memberPda`.
- `RegistryView.nodes` holds each slot's member id and key, and `null` for a hole. `minSignatures` is per registry version. Removed: `nodePda`, `hasProviderBit`, `providerBitCount`.
- The EVM and Starknet builders and calldata encoders take the V2 struct (`verify` selector `0x4b0c99d6`). `signersBitmapToUint256`, `signersBitmapToDecimal` and `signersBitmapToStarknetUint256` are now `nodeBitmapToUint64`, `nodeBitmapToDecimal` and `nodeBitmapToStarknetUint64`.
