# Registry relayer

Solana holds the registry: the nodes and the provider keys. A Molpha verifier on another chain is a mirror
of it. The relayer compares every mirror with Solana and, when one is behind, asks the Molpha gateway for a
round that attests Solana's root and submits it with the data the mirror is missing.

It is not trusted. A mirror accepts an update only with the signatures of its own nodes and of the Molpha
signer, so a wrong or hostile relayer can at most do nothing. Anyone can run one, and several can run at
once. It is not part of the npm package.

```bash
pnpm relay --config relayer.json --check
```

| Option              |                                                              |
| ------------------- | ------------------------------------------------------------ |
| none                | one pass; exit 1 if a mirror could not be brought up to date |
| `--check`           | only compares; needs no keys and spends nothing              |
| `--watch <seconds>` | runs until stopped, with this pause between passes           |
| `--max-rounds <n>`  | rounds to ask for, at most, per update (default 5)           |

`relayer.json` names what to follow. A verifier address changes when it is deployed again.

```json
{
  "programId": "dzemhcTeUnUEhDcyUssWP8GfcMCYwKezVg4U1hvdEJe",
  "chain": "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
  "gateway": "https://dev-gateway.molpha.io",
  "mirrors": [
    { "chainId": 84532, "address": "0x…" },
    { "chainId": "SN_SEPOLIA", "address": "0x…" }
  ]
}
```

Everything secret comes from the environment:

| Variable                                           |                                                                          |
| -------------------------------------------------- | ------------------------------------------------------------------------ |
| `SOLANA_RPC_URL`                                   |                                                                          |
| `RPC_URL_<chainId>`                                | one per mirror, such as `RPC_URL_84532` and `RPC_URL_SN_SEPOLIA`         |
| `RELAYER_KEYPAIR`                                  | Solana key, as a JSON byte array, that asks for rounds on a subscription |
| `RELAYER_SUBSCRIPTION_OWNER`                       | the subscription's owner, if the key is a delegate                       |
| `EVM_PRIVATE_KEY`                                  | pays on EVM chains                                                       |
| `STARKNET_ACCOUNT_ADDRESS`, `STARKNET_PRIVATE_KEY` | pay on Starknet                                                          |

## Run it often

A superseded registry version stops verifying 10 minutes after its successor was published. The gateway uses
the new version at once, so **until a mirror has it, new attestations do not verify there**. Run the relayer
as a service with `--watch 15`; a cron job every few minutes is enough for a test network. Solana's
`finalized` alone takes about 15 seconds.

## How it gets a usable round

- One attestation of the newest root covers every version since the mirror's: the preimages of the versions
  in between hash to it.
- A mirror checks the signatures with the keys it has. A node that was added, removed or rotated since the
  mirror's version must therefore not sign. The gateway stamps a round when the request arrives, and who
  signs follows from the time stamp, so the relayer asks when the right nodes are in line. If another one
  signed after all, it asks again. **Each round costs one unit of the subscription.**
- Mirrors that are at the same version share a round. The provider log comes second, because its round runs
  on the newest registry version.

## When a mirror is stuck

It has to be deployed again when the relayer says so:

- Too few nodes are left that the mirror knows: `2 * floor((n - 1) / 3) + 1` of its `n` nodes, at least 3,
  must still have the same key and slot. Change the nodes in steps and let the mirrors follow in between.
- Every key of the Molpha signer that the mirror knows is revoked. Add the new key first, wait until
  `--check` shows every mirror in sync, switch the signer to it, and only then revoke the old one.
- Solana's registry was set up again, as every dev redeploy does.

"No round": the gateway has no Molpha signer connected, the subscription has no quota left, or too few
nodes answer. The next pass tries again.
