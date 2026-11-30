---
"@molpha/sdk": minor
---

Stable profile (`latest`) targets the main-release deployment.

**Breaking**

- The `stable` profile's Solana program is `MoLFzbM2hpKDGRmsbvB4vLdrNLHyZU8TkXQ1izbbtmB` (devnet),
  replacing `MoLF3pgVA9MENSuEujxNNSMaTo71aLyewaH5nrWfUZs`. `idl/profiles/stable/molpha.json` is
  the IDL stored on-chain for it: the same program build as the `dev` profile (provider signers,
  stable registry slots, signing keys held in the registry records) at a different address.
- `MOLPHA_VERIFIER_ADDRESS` in the `stable` profile is `0xae75409cb23EB85023d23A7AE37B322e53B9d485`
  (stable registry slots, millisecond timestamps), the same address on Sepolia, Arbitrum Sepolia,
  Base Sepolia and Avalanche Fuji. `0xA6e49A3A1caf3E110cC04765B934C8FF118C2568` is deprecated.
- `MOLPHA_VERIFIER_STARKNET_SEPOLIA` in the `stable` profile is
  `0x0134f5bf69aac953b62b3589f87f771c723f310c3c367af7cf1c86b048b764b4`.
- `MolphaEvmNetwork` lists the chains where the verifier has nodes registered: `base-sepolia` is
  added and `bsc-testnet` is removed (the verifier is deployed on BNB testnet but has no nodes).
- The `dev` profile keeps its program and leaves its verifiers unset, so a `dev` build falls back
  to the new stable verifier addresses (`MOLPHA_DEV_VERIFIERS_PROVISIONAL` stays `true`).

The default gateway is unchanged (`https://gateway.molpha.io/`).
