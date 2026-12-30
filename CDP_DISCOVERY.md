# CDP Discovery Runbook — Coinbase Agentic Market indexing

Status (2026-12-30): **keys not yet provided — indexing pending.** Nothing in
this doc is live until CDP keys exist and a CDP-facilitated route ships.

## (a) Why we are unindexed

Coinbase's Agentic Market indexes a seller only after the **CDP Facilitator**
settles a payment for them. NanoTab currently **self-settles on-chain**: the
gateway and publish workers verify buyer transactions / EIP-712 payment proofs
themselves and never call the CDP Facilitator. With no CDP keys, the facilitator
never sees our payments, so nothing gets indexed.

Verified live 2026-12-30: merchant lookup for wallet
`0xc47b6d6a4137373ab169aeeedb95971d4939ef0b` returns `total=0`, and search for
"nanotab" is empty. This is expected behaviour, not a bug in our 402s.

What we *did* fix in prep (2026-12-30, undeployed): stable owned domains in
`resource.url` (`https://nanotab.dev/r/<slug>` publish,
`https://gateway.nanotab.dev<path>` gateway) and populated Bazaar discovery
metadata — Coinbase scores metadata completeness, and docs require a stable
domain the seller controls.

## (b) Env vars needed

Worker secrets (never hardcoded, never committed):

- `CDP_API_KEY_ID`
- `CDP_API_KEY_SECRET`

Add via wrangler secret management, e.g. on the gateway worker:

```sh
cd nanotab/workers/gateway
wrangler secret put CDP_API_KEY_ID
wrangler secret put CDP_API_KEY_SECRET
```

## (c) Steps once keys exist

1. Add a CDP-facilitated route on the gateway (settle via the CDP Facilitator
   instead of / in addition to self-settlement) using the secrets above.
2. Put the secrets in place with `wrangler secret put` (see (b)).
3. Run validation: https://agentic.market/validate
4. Make **one paid call per flagship listing from a production client** so the
   facilitator settles real payments and indexing triggers.
5. Re-check merchant lookup / search for the wallet and "nanotab".

CDP integration is doc-only prep in the current task — no settlement code for
it exists yet. Do not fake indexing or settlement without keys.

## (d) Bootstrap ranking

- Flagship listings priced **$0.01–$0.05** (low friction for first paid calls).
- Earn **distinct-payer paid calls inside 30 days** (ranking rewards recent,
  diverse payers, not raw volume from one wallet).
- List on third-party directories: **x402scan**, **pay.sh**,
  **app.ampersend.ai/discover**, **x402-list.com**.
