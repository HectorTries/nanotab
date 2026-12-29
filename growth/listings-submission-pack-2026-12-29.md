# Listings submission pack — 2026-12-29

> **SUBMIT NOTHING — ready-to-paste copy for Hector's review only.**
> URL checks run 2026-12-29 (curl status codes + npm registry API + Coinbase x402 docs).
> Statuses: **READY** = URL verified and copy below is paste-ready · **VERIFY URL FIRST** = target
> exists but the submission path could not be verified headlessly · **ACCOUNT-OR-INTEGRATION NEEDED**
> = listing requires an account, API key, publish flow, or code integration first.
> Nothing here claims NanoTab is listed where it is not.

## Summary

| # | Target | Submission URL | Status |
|---|--------|----------------|--------|
| 1 | npm — `@nanotab/agent-sdk` | https://www.npmjs.com/package/@nanotab/agent-sdk | READY (live) |
| 2 | npm — `@nanotab/merchant` | https://www.npmjs.com/package/@nanotab/merchant | READY (live) |
| 3 | npm — `@nanotab/mcp-server` | https://www.npmjs.com/package/@nanotab/mcp-server | READY (live) |
| 4 | Coinbase Bazaar / CDP facilitator discovery | https://api.cdp.coinbase.com/platform/v2/x402/discovery/resources (verify) | ACCOUNT-OR-INTEGRATION NEEDED |
| 5 | x402scan | https://x402scan.com | READY |
| 6 | agent402.tools | https://agent402.tools | VERIFY URL FIRST |
| 7 | awesome-x402 (GitHub PR) | https://github.com/xpaysh/awesome-x402 | READY |
| 8 | MCP Registry | https://registry.modelcontextprotocol.io | ACCOUNT-OR-INTEGRATION NEEDED |
| 9 | Smithery | https://smithery.ai (publish via CLI; `smithery.yaml` in repo root) | ACCOUNT-OR-INTEGRATION NEEDED |
| 10 | mcp.so | https://mcp.so | VERIFY URL FIRST |
| 11 | Glama MCP directory | https://glama.ai/mcp | VERIFY URL FIRST |
| 12 | AlternativeTo | https://alternativeto.net/ (bot-blocked to curl — check in browser) | VERIFY URL FIRST |
| 13 | SaaSHub | https://www.saashub.com/submit (verified 200; not yet listed) | READY |
| 14 | Product Hunt | https://www.producthunt.com/ (bot-blocked to curl — check in browser) | VERIFY URL FIRST |

Verification notes (2026-12-29): npm package pages return 403 to scripts, but
`registry.npmjs.org/@nanotab%2Fagent-sdk` (and merchant / mcp-server) confirm latest versions
0.1.6 / 0.1.2 / 0.1.2 live. MCP Registry search `?search=nanotab` returned 0 servers.
`https://smithery.ai/server/nanotab` returned 404 (not published). `https://www.saashub.com/nanotab`
returned 404 (not listed). Coinbase Bazaar has **no submit form** per Coinbase's x402 FAQ — routes are
indexed after a payment settles through the CDP Facilitator with valid `extensions.bazaar` metadata.

## Canonical copy (reuse everywhere)

**Name:** NanoTab
**Tagline:** Charge per API call in USDC — x402 micropayments on Base
**Short description:** x402 micropayments for APIs and content: charge per call in USDC on Base (2% hosted, 0.1% self-host). Fail-closed settlement — content only after verified on-chain payment.
**Long description:**
> NanoTab lets sellers charge per API call, per link, or per article in USDC on Base via the HTTP 402 (x402) flow. An unpaid request gets a machine-readable 402 quote (price, seller wallet, USDC asset, mirrored in a `Payment-Required` header); the buyer pays in USDC and retries — AI agents do this automatically with the agent SDK, humans with any Base wallet. Settlement is fail-closed: content is served only after the exact on-chain USDC legs verify, signed-only proofs return 402, and each settled transaction unlocks exactly one call.
>
> Fees: 2% (200 bps) on the hosted publish/gateway path; 0.1% (10 bps) self-hosted with the merchant middleware. Sellers publish paywalled posts on the hosted marketplace (38 listings at time of writing) or protect their own endpoints. Buyers pay with `@nanotab/agent-sdk` (`nanotabFetch`, with per-call/total budget caps) or via `@nanotab/mcp-server` for MCP clients. Minimum price 1¢; live $0.05 test endpoint at gateway.nanotab.dev/health (returns 402 until paid — that is the demo).

**Links:**
- Site / marketplace: https://nanotab.dev
- Live $0.05 test endpoint: https://gateway.nanotab.dev/health
- Stats: https://nanotab.dev/stats · https://gateway.nanotab.dev/stats
- npm (buyers): https://www.npmjs.com/package/@nanotab/agent-sdk — `npm i @nanotab/agent-sdk@0.1.6`
- npm (sellers): https://www.npmjs.com/package/@nanotab/merchant — `npm i @nanotab/merchant@0.1.2`
- npm (MCP): https://www.npmjs.com/package/@nanotab/mcp-server — `npx -y @nanotab/mcp-server`
- Source: https://github.com/HectorTries/nanotab

**Tags:** x402, micropayments, nanopayments, USDC, Base, HTTP 402, AI agent payments, API monetization, paywall, MCP, stablecoin payments

---

## 1–3. npm package pages — READY (already live, no action needed)

Verified live via the npm registry API on 2026-12-29. The copy below is the listing text as published; reuse it for profiles that ask for "npm package" proof.

**`@nanotab/agent-sdk@0.1.6` (buyers / AI agents)**
- Name: `@nanotab/agent-sdk`
- Description: Pay for any API in one call — agent-side x402 micropayments in USDC on Base. `nanotabFetch(url)` handles the 402 quote, signing, and retry, with budget caps and a local spend log.
- Install: `npm i @nanotab/agent-sdk@0.1.6` · Key env: `NANOTAB_WALLET_KEY`

**`@nanotab/merchant@0.1.2` (sellers / APIs)**
- Name: `@nanotab/merchant`
- Description: Charge per API call in USDC (x402). Express middleware `nanotabCharge({ price, wallet })` returns fail-closed 402 quotes and serves content only after verified on-chain settlement. Self-host fee 0.1%.
- Install: `npm i @nanotab/merchant@0.1.2`

**`@nanotab/mcp-server@0.1.2` (MCP clients)**
- Name: `@nanotab/mcp-server`
- Description: MCP server for pay-per-fetch web content via USDC on Base (x402). Tools: `nanotab_price(url)` (quote without paying) and `nanotab_pay(url, maxAmount)` (fetch and pay up to your cap).
- Install: `npx -y @nanotab/mcp-server` with env `NANOTAB_WALLET_KEY`

Note: `@nanotab/x402-verify` is private/internal by design and is intentionally **not** on npm — do not list it anywhere.

## 4. Coinbase Bazaar / CDP facilitator discovery — ACCOUNT-OR-INTEGRATION NEEDED

**Honest status: NanoTab is NOT listed in the Coinbase Bazaar, and there is no form to submit.**
Per Coinbase's x402 FAQ and Bazaar guides (checked 2026-12-29): a route is indexed only after (a) its unpaid 402 carries valid `extensions.bazaar` discovery metadata, and (b) **one real payment settles through the CDP Facilitator**. NanoTab currently settles through its own verifier, so the Bazaar condition is not met. Our gateway's 402 already carries a `bazaar` extension block (observed live on `/health`, 2026-12-29), but that alone does not list anything.

To become listable, in order:
1. Create a Coinbase Developer Platform account and obtain CDP API credentials. *(account needed)*
2. Route at least one paid call for each endpoint to be discovered through the CDP Facilitator, with valid Bazaar metadata on the 402. *(integration needed)*
3. Verify indexing (public, no key): `GET https://api.cdp.coinbase.com/platform/v2/x402/discovery/resources` and grep for `gateway.nanotab.dev`. Allow ~15 minutes after settlement.

**Copy to declare when integrating (resource metadata):**
- Resource URL: `https://gateway.nanotab.dev/health`
- Description: `NanoTab gateway API call ($0.05 USDC on Base)`
- Seller site: `https://nanotab.dev` · Marketplace: `https://nanotab.dev/marketplace`
- Do not claim Bazaar presence, CDP facilitation, or Coinbase endorsement anywhere until step 3 verifies.

## 5. x402scan — READY

- Submission surface: https://x402scan.com (verified HTTP 200, 2026-12-29; use the site's submit/register flow for an endpoint URL — confirm the exact form path in your browser before pasting).
- **Paste — endpoint URL:** `https://gateway.nanotab.dev/health`
- **Paste — name:** NanoTab gateway
- **Paste — description:** $0.05 USDC-per-call test endpoint on Base (x402). Unpaid requests return a 402 quote with Payment-Required header; settlement is fail-closed (content only after verified on-chain USDC). Hosted fee 2%; seller endpoints via nanotab.dev marketplace.
- **Paste — links:** https://nanotab.dev · https://nanotab.dev/marketplace · https://gateway.nanotab.dev/stats

## 6. agent402.tools — VERIFY URL FIRST

- Site verified HTTP 200 (2026-12-29); its public leaderboard previously sourced our seller research. The **submission mechanism could not be verified headlessly** — find the listing/contact path in a browser first.
- **Paste — name:** NanoTab
- **Paste — tagline:** x402 micropayments: charge per API call in USDC on Base (2% hosted, 0.1% self-host)
- **Paste — endpoint:** `https://gateway.nanotab.dev/health` ($0.05/call test endpoint)
- **Paste — links:** https://nanotab.dev · npm: `@nanotab/agent-sdk@0.1.6`, `@nanotab/merchant@0.1.2`

## 7. awesome-x402 (GitHub) — READY

- Submission: fork + PR at https://github.com/xpaysh/awesome-x402 (verified HTTP 200, 2026-12-29). Note: the `x402-foundation/awesome-x402` fork returned 404 in prior research — use the xpaysh repo.
- **Paste — one-line entry (match the list's existing format):**
  `- [NanoTab](https://nanotab.dev) — x402 micropayments in USDC on Base: hosted gateway/marketplace at 2%, self-host merchant middleware at 0.1%, fail-closed on-chain settlement. Agent SDK: @nanotab/agent-sdk; test endpoint: gateway.nanotab.dev/health ($0.05).`
- **PR body (paste):** `Adds NanoTab: x402 charge-per-call infra (hosted gateway + self-host middleware) settling USDC on Base with fail-closed receipt verification. npm: @nanotab/agent-sdk@0.1.6, @nanotab/merchant@0.1.2. Live test endpoint returns 402 until paid: https://gateway.nanotab.dev/health`

## 8. MCP Registry — ACCOUNT-OR-INTEGRATION NEEDED

Registry verified live (https://registry.modelcontextprotocol.io, HTTP 200); search for "nanotab" returned **0 servers** on 2026-12-29 — not yet listed. Publishing requires signing in (GitHub) and submitting a `server.json` for the remote/stdio server; the stdio package is already live on npm. Treat as copy-ready, account-gated.

- **Paste — name:** nanotab
- **Paste — title:** NanoTab — pay-per-fetch web content via USDC (x402)
- **Paste — description:** MCP server that fetches URLs and pays HTTP 402 micropayments in USDC on Base within a caller-set cap. Tools: `nanotab_price` (return the 402 quote without paying) and `nanotab_pay` (fetch and pay up to `maxAmount`). Fail-closed settlement: content only after verified on-chain payment. Fees: 2% hosted gateway, 0.1% self-hosted sellers.
- **Paste — install:** `npx -y @nanotab/mcp-server` (env: `NANOTAB_WALLET_KEY`)
- **Paste — website:** https://nanotab.dev · **Repo:** https://github.com/HectorTries/nanotab
- **Paste — tags:** x402, micropayments, usdc, base, payments, mcp

## 9. Smithery — ACCOUNT-OR-INTEGRATION NEEDED

Not published: `https://smithery.ai/server/nanotab` returned 404 (2026-12-29). Good news: **`smithery.yaml` already exists in the repo root** and runs `npx -y @nanotab/mcp-server` over stdio with a required `walletKey` config mapped to `NANOTAB_WALLET_KEY`. What's missing is only the Smithery account + publish step (CLI publish using that file).

- **Paste — name:** nanotab
- **Paste — short description:** Pay-per-fetch MCP server: fetch any URL, paying x402 micropayments in USDC on Base up to a cap you set (`nanotab_price`, `nanotab_pay`).
- **Paste — long description:** NanoTab's MCP server gives MCP clients a wallet for the paywalled web. `nanotab_price(url)` returns the HTTP 402 quote without paying; `nanotab_pay(url, maxAmount)` fetches the URL and settles the USDC payment on Base (fail-closed: content only after on-chain verification, one transaction per call). Requires a Base wallet key (`NANOTAB_WALLET_KEY` / Smithery `walletKey` config). Fees: 2% via NanoTab's hosted gateway; 0.1% when sellers self-host.
- **Paste — links:** https://nanotab.dev · https://www.npmjs.com/package/@nanotab/mcp-server
- **Paste — tags:** x402, payments, usdc, base, micropayments

## 10. mcp.so — VERIFY URL FIRST

Site verified HTTP 200 (2026-12-29); submission path not verified headlessly — confirm how servers are added in a browser before sending anything.

- **Paste — name:** NanoTab MCP Server (`@nanotab/mcp-server`)
- **Paste — description:** MCP tools `nanotab_price` / `nanotab_pay` for fetching paywalled URLs with x402 USDC micropayments on Base, capped by your `maxAmount`. Install: `npx -y @nanotab/mcp-server`.
- **Paste — links:** https://nanotab.dev · https://gateway.nanotab.dev/health ($0.05 test endpoint)

## 11. Glama MCP directory — VERIFY URL FIRST

Site verified HTTP 200 (2026-12-29); submission path not verified headlessly.

- **Paste — name:** NanoTab
- **Paste — description:** Pay-per-fetch MCP server for x402 micropayments in USDC on Base. Quote first with `nanotab_price`, pay up to your cap with `nanotab_pay`. Fail-closed settlement; 2% hosted / 0.1% self-hosted seller fees. npm: `@nanotab/mcp-server@0.1.2`.
- **Paste — links:** https://nanotab.dev · https://github.com/HectorTries/nanotab

## 12. AlternativeTo — VERIFY URL FIRST

AlternativeTo blocks scripted requests (403 to curl on 2026-12-29), so neither the software page nor the submit flow could be verified headlessly. Check in a browser: submit "NanoTab" (or claim it if a page exists), license/source as applicable to the hosted service + open SDKs.

- **Paste — name:** NanoTab
- **Paste — tagline:** Charge per API call in USDC (x402 micropayments)
- **Paste — description:** NanoTab is x402 payment infrastructure for per-call billing: APIs and content charge a few cents in USDC on Base via HTTP 402, settled fail-closed on-chain (2% hosted, 0.1% self-hosted). AI agents pay automatically with the `@nanotab/agent-sdk`; sellers protect endpoints with `@nanotab/merchant` or publish on the hosted marketplace. Not a general Stripe/card replacement — it serves wallet-native buyers and agent traffic.
- **Paste — links:** https://nanotab.dev · https://gateway.nanotab.dev/health
- **Paste — tags:** micropayments, api-payments, paywall, stablecoin, ai-agents

## 13. SaaSHub — READY

Submit flow verified HTTP 200: https://www.saashub.com/submit · Not yet listed: https://www.saashub.com/nanotab returned 404 (2026-12-29).

- **Paste — name:** NanoTab
- **Paste — tagline:** x402 micropayments — charge per API call in USDC on Base
- **Paste — short description:** Per-call billing for APIs and content in USDC via HTTP 402. Fail-closed settlement, 2% hosted / 0.1% self-hosted, agent SDK + MCP server included.
- **Paste — long description:** Use the canonical long description above, trimmed to SaaSHub's field limit if prompted (keep: x402 flow, fail-closed settlement, 2%/0.1% fees, `$0.05` live test endpoint, npm packages with versions).
- **Paste — links:** https://nanotab.dev · https://nanotab.dev/marketplace · https://gateway.nanotab.dev/health
- **Paste — tags:** micropayments, payments, api, paywall, usdc, ai-agents

## 14. Product Hunt — VERIFY URL FIRST (draft copy only)

Bot-blocked to curl (403, 2026-12-29) and a launch needs a maker account plus timing — treat as draft-only. Do not schedule anything from this pack without Hector's explicit go.

- **Paste — name:** NanoTab
- **Paste — tagline:** Charge per API call in USDC — x402 micropayments on Base
- **Paste — description (first comment draft):** We built NanoTab so an API (or article, or dataset) can charge a few cents per call in USDC on Base via HTTP 402 — no accounts, no subscriptions, agents pay automatically. This week we fixed a real bug: settlement used to accept signed intents without verifying on-chain payment. It's now fail-closed (verified USDC legs or 402, one transaction per call). Try the live $0.05 test endpoint: gateway.nanotab.dev/health returns 402 until paid — that quote is the demo. Honest status: sellers are listing (38 posts), and we're still waiting for our first proven external settled buyer.
- **Paste — links:** https://nanotab.dev · https://www.npmjs.com/package/@nanotab/agent-sdk · https://www.npmjs.com/package/@nanotab/merchant
- **Paste — topics:** Artificial Intelligence, API, Fintech, Web3

---

## Seller-side targets (from leads files — outreach, NOT listings)

These come from `leads-x402-sellers.md` (Oct 2026 on-chain seller research) and
`leads-api-prospects.md` (APIs that should charge per-call). **None of these are submission targets;
nothing has been sent to any of them.** Hector may consider them sequenced outreach:

- **Supply side (marketplace/gateway sellers):** established x402 sellers with real multi-buyer volume
  (e.g. X Pay, AX1 Console, BotPay, Keyring Agent, BlockRun.AI, StableEnrich) as candidates to
  mirror/list — pitch: hosted 2% listing vs their own facilitator ops. Weight multi-buyer sellers over
  single-payer volume (see leads file cautions).
- **Demand-side infrastructure (merchant middleware prospects):** countable-call APIs sold by
  subscription today (weather, SERP, geocoding, FX, OCR, email verification — Tier S/A in
  `leads-api-prospects.md`) as candidates for `@nanotab/merchant` self-host at 0.1%.
- **Discovery partners:** the directories above (§5–7, §10–11) double as where those sellers' buyers
  already look — being listed there is the passive version of the same outreach.

No emails, DMs, or submissions have been made to any lead.
