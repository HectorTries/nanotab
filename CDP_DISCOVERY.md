# CDP Discovery Runbook — Coinbase Agentic Market indexing

Status (2026-12-30): **CDP keys provided and stored as gateway worker
secrets; CDP-facilitated flagship route added (undeployed).** Indexing is
still pending until the gateway deploys and one real paid call settles via
the CDP Facilitator (see (c)).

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

Worker secrets (never hardcoded, never committed; names only here — never
paste values into this doc or git):

- `CDP_API_KEY_ID` — **provided and stored as a `nanotab-gateway` worker
  secret on 2026-12-30**
- `CDP_API_KEY_SECRET` — **provided and stored as a `nanotab-gateway` worker
  secret on 2026-12-30**

Set via wrangler secret management, e.g. on the gateway worker:

```sh
cd nanotab/workers/gateway
wrangler secret put CDP_API_KEY_ID
wrangler secret put CDP_API_KEY_SECRET
```

## (c) Route, steps done, and remaining

Done (2026-12-30, undeployed):

- Added `GET /cdp/report` on the gateway worker (`workers/gateway/src/index.ts`),
  priced **$0.01 USDC on Base (`eip155:8453`, 10000 units)**, `payTo` =
  `MERCHANT_WALLET`. The existing self-settled proxy flow is untouched;
  this route is additive alongside it.
- Paid calls delegate verify + settle to the CDP Facilitator REST APIs
  (`POST https://api.cdp.coinbase.com/platform/v2/x402/verify` and
  `.../settle`) using per-request JWT auth per `@coinbase/cdp-sdk`
  `generateJwt` (EdDSA for base64 Ed25519 secrets, ES256 for PEM EC
  secrets; WebCrypto only, no new npm deps). Verification is free; the
  first 1,000 onchain facilitator transactions/month are free (then
  $0.001 each).
- Fail-closed: keys unset → `503 {error:"cdp_not_configured"}`; unpaid or
  facilitator-rejected → 402; facilitator/settle failure → 502 with a loud
  log. Content is never served unpaid.

Remaining:

1. Deploy the gateway worker.
2. Validate: https://agentic.market/validate
3. Make **one paid call per flagship listing from a production x402
   client** so the facilitator settles real payments and indexing triggers.
4. Re-check merchant lookup / search for the wallet and "nanotab".

Do not fake indexing or settlement without real CDP-settled payments.

## (d) Bootstrap ranking

- Flagship listings priced **$0.01–$0.05** (low friction for first paid calls).
- Earn **distinct-payer paid calls inside 30 days** (ranking rewards recent,
  diverse payers, not raw volume from one wallet).
- List on third-party directories: **x402scan**, **pay.sh**,
  **app.ampersend.ai/discover**, **x402-list.com**.
