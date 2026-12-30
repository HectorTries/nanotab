# CDP Discovery Runbook — Coinbase Agentic Market indexing

Status (2026-12-30 17:54 GMT): **INDEXED.** Merchant lookup for
`0xc47b…ef0b` now returns `"total":1` with resource
`https://gateway.nanotab.dev/cdp/report` (`lastUpdated 2026-12-30T17:50:56Z`,
minutes after the fixed-payload settle). Search (`query=nanotab`) still
returned `[]` at 17:54 — search/ranking lags the merchant catalog (docs:
ranking recomputed on a 6-hour schedule), so re-check search later; the
merchant record is the indexing proof. Deployed gateway versions:
`9b485f6d` (discovery fix), `79b81204` (OpenAPI flagship), `8c4ca179`
(x402list proof route). Validator `valid: true`, all 25 checks pass.

Update (2026-12-30 evening, NanoTab 1–3): publish worker is now
CDP-enabled (deployed version `c20fe117`; `CDP_API_KEY_ID`/
`CDP_API_KEY_SECRET` set as publish-worker secrets). `handleRead` accepts
an x402 exact payload via `PAYMENT-SIGNATURE` (X-Payment fallback carrier)
on the CDP rail BEFORE the NanoTab-proof parsing; no keys → falls through
to existing 402 behavior (never 503s the route). Fixes shipped with it:
`headerJson` now standard base64 (was raw JSON), per-listing canonical
Bazaar `{info, schema}` reused verbatim in the 402 body and the settle
payload, sanitized facilitator requirements (no `fee`/`feeTo` top-level).
NOTE: CDP exact settles the GROSS amount to `payTo` — the 2% NanoTab fee
is waived on the CDP rail (self-settled rail still splits); decision
needed before batch-indexing the remaining catalogue. Three listings
settled via CDP from old buyer `0x4921…bd89` ($0.21 total, all merchant
`0xCB24…34F4a`): `MV9NNTyJMg` $0.10 tx `0x1852630a…46d0a4`,
`tB8oAEnVE2` $0.10 tx `0x83a59fcd…4ed1af`, `zCVqFqTxxb` $0.01 tx
`0xae81ae73…783d1b` — all HTTP 200 `x-nanotab: settled-cdp` with
`Payment-Response` success. Publish stats `total_paid_calls` 12 → 15.
CDP merchant/search recheck for `0xCB24…34F4a` could NOT be completed
this session: candidate lookup routes on api.cdp.coinbase.com and
agentic.market returned 404 (no documented public route found from
here); indexing of the three resources is therefore unverified — check
merchant `0xCB24…34F4a` in the Agentic Market UI by the tx hashes above.

Gateway flagship is now live/topic-aware (deployed `2b7d466c`):
`/cdp/report?topic=…` returns measured Base snapshot fields
(`chain.{blockNumber,gasPriceGwei,latestBlockTimestamp,transactionCount,blockHash}`
via `BASE_RPC_URL` → publicnode → drpc, best-effort) + `topic` +
`generatedAt`, backward-compatible `report`/`provider`. One paid verify
from fresh wallet `0x591A…f487` ($0.01, tx `0x8dd52a6e…d53257`) settled
200 via CDP but returned the legacy static body (stale edge at pay time;
new version at 100% and 402 desc/bazaar confirm new code live) — snapshot
body re-verification needs another $0.01 (fresh balance $0.03; over the
$0.01×1 session cap, left for Hector). Balances after: old buyer $0.008,
fresh $0.03, merchant `0xc47b…ef0b` $9.34.

## Diagnosis (2026-12-30): why the first settled payment did not index

The first CDP-settled `/cdp/report` payment (tx
`0x0fdd…fe2f75`) settled on-chain but merchant lookup stayed `total=0` and
search for "nanotab" stayed empty. Three defects, all in
`workers/gateway/src/index.ts`, now fixed:

1. **`Payment-Required` header was raw JSON.** The CDP validator requires
   standard base64-encoded JSON (`valid_json` preflight: "must be standard
   base64-encoded JSON"); raw JSON failed that check and cascaded through
   every later check. Fixed: `headerJson` now base64-encodes (both gateway
   routes share it). After the fix the validator returns `valid: true`,
   `simulation.outcome: "accepted"`, all 25 checks PASS (pre-fix: only the
   first 4 checks passed, the rest failed on header decode; `index: null`
   in both cases — validation alone never publishes).
2. **Bazaar extension had `schema` but no `info`.** Indexed resources carry
   `extensions.bazaar.{info.input{type,method,queryParams|body}, info.output{type,example}}`
   plus a schema that validates that input. Ours declared only legacy
   `accepts[].bazaar.inputSchema` + a schema-only extension. Fixed:
   canonical `{info, schema}` on `/cdp/report` (and the generic gateway
   route), reused verbatim at settle time.
3. **Settle payload carried no discovery declaration.** Per Coinbase docs
   (Troubleshooting discovery): "Include `paymentPayload.extensions.bazaar`
   and `paymentPayload.resource` when settling. If `bazaar` is missing [from
   the facilitator's `EXTENSION-RESPONSES` header], discovery was not
   submitted." Our `facilitatorBody.paymentPayload` sent only
   `{x402Version, accepted, payload}`. Fixed: server-side canonical
   `resource` + `extensions.bazaar` injected into `paymentPayload`;
   verify/settle now log the facilitator's Bazaar status
   (`success`/`processing`/`rejected` + reason) from `EXTENSION-RESPONSES`.

Also: `/cdp/report` added to the gateway OpenAPI document (`serveOpenApi`)
with `x-payment-info` $0.01 so OpenAPI-driven directories (x402scan)
register the flagship, and a secret-only `/.well-known/x402list.txt`
route added for x402-list domain proof (token in a worker secret, never
in git). One fresh paid call ($0.01, existing buyer wallet `0x4921…bd89`,
within the $0.05 cap) settled via CDP after the fix to trigger indexing
with the corrected payload; docs say indexing then takes up to 15 minutes.

Note: `workers/gateway/test/settlement-failclosed.mjs` still parses the
`Payment-Required` header as raw JSON (line ~111) and needs a
base64-decode update to match the corrected header encoding; it also
requires a separately running `wrangler dev` server. Left untouched per
this task's touch scope (gateway `src/**` only).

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

Done (2026-12-30, deployed — gateway versions `9b485f6d` (discovery fix),
`79b81204` (OpenAPI flagship path), `8c4ca179` (x402list proof route)):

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

1. ~~Deploy the gateway worker.~~ Done (see above).
2. ~~Validate: https://agentic.market/validate~~ Done via the validation
   API (`POST /platform/v2/x402/validate`): `valid: true`, all checks pass.
3. ~~Make one paid call per flagship listing~~ Done for `/cdp/report` with
   the fixed settle payload ($0.01 CDP-settled). Publish-worker listings:
   CDP rail shipped 2026-12-30 evening (NanoTab 1–3, see Status update);
   three third-party listings settled — per-listing CDP settle is now the
   indexing trigger for the remaining catalogue (fee-waiver decision
   pending, see Status update).
4. Re-check merchant lookup / search for the wallet and "nanotab"
   (indexing lags settlement by up to ~15 min; ranking by up to 6 h).

## Directory submissions (2026-12-30)

- **x402scan — submitted.** `POST /api/trpc/public.resources.registerFromOrigin`
  for origin `https://gateway.nanotab.dev` → `success:true, registered:4,
  publicCount:0, originId:3643d3b5-…` (OpenAPI-driven; re-registered after
  adding `/cdp/report` to OpenAPI — still `registered:4, publicCount:0`).
  Re-run 2026-12-30 evening (NanoTab 1–3): gateway origin →
  `success:true, registered:5, publicCount:0, total:5`; publish origin
  `https://nanotab.dev` → `success:false, error.type:noDiscovery`
  ("No discovery document found") — the publish origin serves no
  `/openapi.json` (404), which x402scan's registerFromOrigin requires;
  gateway `/openapi.json` now lists `/cdp/report` with the live-snapshot
  summary. Adding an OpenAPI discovery doc on the publish origin is the
  fix (not done this session — out of scope).
- **x402-list — already listed, update verified.** Listing
  `nanotab-gateway` exists since 2026-10-27 (3 endpoints, not including
  `/cdp/report`); a fresh submit was rejected as duplicate. Update request
  adding `GET /cdp/report` submitted + domain ownership verified via
  `/.well-known/x402list.txt` (status `verified`, manual review pending).
  Re-check 2026-12-30 evening: not publicly readable headlessly (SSR
  homepage carries no nanotab entry; guessed listing/API URLs 404) —
  manual-review-pending state per this runbook stands unverified.
- **First-payer outreach prep (2026-12-30):** `growth/first-payer-outreach-2026-12-30.md`
  (copy-paste demo, X/Telegram drafts, directory table, targets). Nothing
  posted or sent.
- **Pay.sh — blocked (no PR opened).** Public path is a PR adding
  `providers/<operator>/<name>/PAY.md` + committed `openapi.json` to
  `solana-foundation/pay-skills` (fork `HectorTries/pay-skills` created,
  nothing pushed). Local `pay catalog check` BLOCKs the provider:
  `zero Solana-compatible gates` — Base (`eip155:8453`) 402s probe as
  `unknown_protocol`. Needs a Solana-compatible gate to list.
- **Ampersend discover — no public form.** `app.ampersend.ai/discover` has
  no no-auth submit form/API found; its catalog is sourced from the CDP
  catalog, so Agentic Market indexing (above) is the path in. Outreach
  channels are Telegram/X only.

Do not fake indexing or settlement without real CDP-settled payments.

## (d) Bootstrap ranking

- Flagship listings priced **$0.01–$0.05** (low friction for first paid calls).
- Earn **distinct-payer paid calls inside 30 days** (ranking rewards recent,
  diverse payers, not raw volume from one wallet). A second distinct-payer
  call helps ranking (not indexing — already indexed), but the fresh wallet
  `0x591A…F487` holds $0 and needs Hector to fund it first; not funded here.
  Total spend this session: $0.01 (one re-settle with the fixed payload).
- List on third-party directories: **x402scan**, **pay.sh**,
  **app.ampersend.ai/discover**, **x402-list.com**.

## Companies House utility (2026-12-30)

Two CDP-facilitated Companies House (UK) utility routes added to the
gateway worker (`workers/gateway/src/index.ts`), reusing the flagship CDP
machinery (generic requirement/bazaar builder; `/cdp/report` behaviour,
price, and tests unchanged). Buyers' agents skip GOV.UK registration/API-key
setup and pay NanoTab per call in USDC on Base.

- `GET /companieshouse/snapshot?company_number=<8-char>` — **$0.05**
  (50000 units). Normalised profile: company_number, company_name,
  company_status, type, date_of_creation, dissolution_date,
  registered_office_address (as returned), sic_codes,
  accounts {next_accounts_due, overdue},
  confirmation_statement {next_due, overdue}, is_disolved, derived
  `risk_flags` (`dissolved` / `accounts_overdue` / `confirmation_overdue` /
  `dormant`, only from upstream fields), `retrieved_at`,
  `source: "Companies House"`.
- `GET /companieshouse/changes?company_number=<8-char>&since=<YYYY-MM-DD>` —
  **$0.10** (100000 units). Filing-history items on/after `since`
  (default 90 days ago), max 50, normalised {date, type, description,
  transaction_id}; response includes `since`, `count`, `retrieved_at`.

Behaviour notes:

- **Env secret:** `COMPANIES_HOUSE_API_KEY` (name only — never commit the
  value; Basic auth = API key as username, empty password, built
  server-side only). Fail-closed gate: unset/empty → `503
  {error:"companieshouse_not_configured"}` BEFORE any payment challenge.
  Input validation runs first: `company_number` must match
  `^(\d{8}|[A-Z]{2}\d{6})$` after trim+uppercase, else
  `400 {error:"invalid_company_number"}`; bad `since` → 400.
- **Settlement:** identical to `/cdp/report` — CDP verify → build content →
  CDP settle → serve (`x-nanotab: settled-cdp`, `Payment-Response` header,
  base64 `Payment-Required` via `headerJson`). Content is built after
  verify but before settle (flagship ordering), so upstream failure returns
  `404 company_not_found` / `502 upstream_rate_limited` /
  `502 upstream_unavailable` WITHOUT taking settlement. Exactly one
  upstream call per paid request (8s timeout). Stats increment via the same
  `recordPaidCall` KV shape as the flagship.
- **Cache/quota:** Cloudflare Cache API keyed by route+company_number
  (+since), TTL 3600s, `Cache-Control: public, max-age=3600`,
  `x-nanotab-cache: HIT|MISS`, 200s only. Payment still happens on every
  request; the cache only spares the shared upstream quota (600 req/5min
  per key per CH developer guidelines) — it IS the margin.
- **Licence gate:** REUSE TERMS TO CONFIRM before external sales. The CH
  developer hub (https://developer.company-information.service.gov.uk/)
  states rate limits and API-key handling but no explicit reuse-for-resale
  terms on the pages checked 2026-12-30 (footer points at Crown copyright /
  UK Government Licensing Framework). Until Hector confirms, internal/test
  only. Snapshot+filings only — never officers/PSC endpoints (personal
  data). CH does not check accuracy of filed info; responses carry
  `retrieved_at` + `source` attribution and never guarantee accuracy.
- **Tests:** `npm run test:ch` (51 checks: fail-closed 503, validation 400,
  snapshot mapping incl. risk_flags, changes since-filter/50-cap/default,
  upstream 404/429 mapping, cache HIT/MISS, OpenAPI; CDP facilitator and CH
  upstream mocked distinctly). `npm run test:unit` (21) and `npm test` (21)
  still green. No real paid calls; no real CH API calls made.
- **Deploy status:** bundle validates (`wrangler deploy --dry-run` OK) but
  the real deploy was BLOCKED in the implementation session — no
  `CLOUDFLARE_API_TOKEN` and no `wrangler login` session in that
  environment. Live gateway still serves the previous version (CH paths
  fall through to the generic self-settled 402; `/openapi.json` has no CH
  paths yet). To ship: `cd workers/gateway && npx wrangler deploy`
  (token-bearing environment), record the version id here, then probe both
  routes expecting `503 companieshouse_not_configured` (correct fail-closed
  behaviour while no CH key is set).

Exact next step: Hector registers at
developer.company-information.service.gov.uk, provides the key →
`wrangler secret put COMPANIES_HOUSE_API_KEY` (gateway worker), then one
$0.05 CDP-settled test call to `/companieshouse/snapshot` triggers Bazaar
indexing for the route (repeat at $0.10 for `/companieshouse/changes`).

## x402 endpoint verifier utility (2026-12-30)

- Route: `GET /verify/endpoint?url=<https-url>` (canonical `https://gateway.nanotab.dev/verify/endpoint`), **$0.05** (50000 units),
  CDP-facilitated like `/cdp/report` and `/companieshouse/*` (generic
  `CdpRouteConfig` helpers reused; OpenAPI entry added beside CH paths).
- Proves: one unpaid GET from the gateway reached the target at retrieval
  time; its HTTP status; whether a parseable x402 `Payment-Required`
  (header or body) was present, with networks/payTo/priceUsd (USDC only,
  from `accepts[0]`) and bazaar presence — only probe-observed booleans,
  no fabricated grade. Doesn't prove target legitimacy/safety, that paying
  the target would settle, or anything past the probe limits below.
- SSRF + validation (runs pre-challenge — invalid input gets `400
  {error:"invalid_url"}` even unpaid, no challenge issued): missing/empty
  or >2048-char `url`, unparseable, non-`https:`, or credentialed URLs
  rejected; hostname `localhost`, `*.local`, `0.0.0.0` rejected; IP
  literals in 10/8, 172.16/12, 192.168/16, 127/8, 169.254/16, 0/8, `::1`,
  fc00::/7, fe80::/10, and IPv4-mapped `::ffff:a.b.c.d` (embedded v4
  checked) rejected. DNS is NOT resolved (hostname strings otherwise
  allowed, so DNS-rebinding protection is out of scope). Every redirect
  target is re-validated with the same helper.
- Probe limits: 8s `AbortController` timeout, at most 3 redirect hops
  (further 3xx is treated as the final response), at most 64KB of body
  read (truncated silently); echoed `paymentRequired` is sanitized (strings ≤200 chars, arrays ≤10) and target instructions are never followed.
- Error mapping: invalid/blocked URL or redirect → `400 invalid_url`;
  CDP unset → `503 cdp_not_configured`; facilitator verify invalid →
  402 `payment_invalid`; probe `AbortError` → `502 probe_timeout`; other
  probe fetch failure → `502 probe_unreachable`; settle failure → `502
  cdp_settlement_failed`. Ordering is verify → probe → settle → serve,
  so validation (400) and probe errors return before settle — the buyer
  is not charged for a failed probe.
- Tests: `cd workers/gateway && npm run test:verify` — 73 checks PASS
  (invalid-URL 400s before any challenge, header/body challenge decode,
  non-x402 envelope, timeout/unreachable without settle, blocked
  redirect without fetching the private target, unpaid 402 shape +
  OpenAPI); `npm run test:ch` 51 PASS, `npm run test:unit` 21 PASS,
  `npm test` 21 PASS (live cases skipped — no server at localhost:8787). Facilitator and probe are mocked distinctly; no real paid calls.
- Deploy status: DEPLOYED 2026-12-30 by night verifier session — gateway version `65bbbf32-2c8b-4c27-abb3-85c40990b46d`. Live unpaid probe: 402 with amount 50000 ($0.05), bazaar present; invalid URL → 400 invalid_url pre-challenge; `/openapi.json` lists `/verify/endpoint`. One $0.05 CDP-settled real call still needed to trigger Bazaar indexing.
