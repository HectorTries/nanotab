# Content pack — 2026-12-29

> **DO NOT POST — drafts for Hector's review only.**
> Nothing in this file has been submitted anywhere. Edit freely; publish deliberately.
> All factual claims are limited to the verified facts supplied for this pack (live npm versions,
> fees, settlement fix, honest traction). If a number here looks new, it isn't — check before posting.

---

## 1. Medium article (draft)

### Our micropayments weren't settling. Here's the bug, the fix, and the first verified transactions.

We built NanoTab to do one small thing: let an API charge a few cents per call, paid in USDC on Base through the HTTP 402 flow, so an AI agent can buy one call without signing up for anything. No account, no API key, no monthly plan — the server quotes a price with a 402, the buyer pays, the content flows.

Then we found out our payments weren't actually settling. This is the story of that bug, the fail-closed rebuild that fixed it on 2026-12-29, and the first verified on-chain transactions that proved the fix — plus what we still haven't proven, which is whether anyone outside our own tests will pay.

#### The bug: signatures that looked like payments

Our original settlement path had a flaw that is easy to describe and embarrassing to admit: it served content on the strength of a signed payment *intent* without verifying that any USDC had actually moved on-chain. The buyer signed a message, we logged the authorization, and the content went out. On our dashboards it looked like paid traffic. On-chain, nothing had necessarily settled at all.

That is the worst kind of bug for a payments product. It doesn't crash. It produces reassuring numbers. The publish counter, for example, showed 12 paid calls — but 10 of those were pre-fix signature-only calls that should never have counted as settled payments. A payments system whose "paid" state means "someone signed something" is not a payments system. It's a receipt printer.

The lesson, written down so we don't repeat it: **authorization is not settlement.** If the product claim is "content only after payment," the server must verify the payment itself — the actual USDC transfer legs, on-chain — before serving anything.

#### The fix: fail-closed, or nothing

The rebuild, live on 2026-12-29, inverts the default. Settlement is now fail-closed:

- Content is served **only after verified on-chain USDC legs** — the exact amounts, to the exact merchant and fee wallets, sent by the payer named in the payment proof, confirmed in a transaction receipt.
- A signed-only proof (no on-chain transaction) gets **402 `settlement_required`**. No content, no counter increment.
- **One transaction unlocks one call.** Settled transaction hashes are burned after use, so replaying a payment proof for a second call returns a 402 instead of a free ride.
- Every 402 quote now carries a **`Payment-Required` header** mirroring the payment terms, and identifies the asset properly as USDC: `name="USD Coin"`, `version="2"`. An external conformance report on 2026-12-24 had flagged exactly these gaps, and they were right.

Fail-closed costs us something real: every edge case that used to "just work" now returns a 402 with a reason. That's the point. A payments gateway that fails open is a free-content gateway with extra steps.

Concretely, verification now reads the transaction receipt and sums the USDC `Transfer` logs from the payer. The merchant leg must total exactly the net amount (gross minus fee) and the fee leg must total exactly the protocol fee to the fee wallet — or, on the single-transaction path, one receipt must contain both exact legs from the same payer. "Approximately paid" fails. "Paid, but to the wrong wallet" fails. "Paid yesterday, replaying today" fails. The checks are dull on purpose: dull is what you want standing between a price quote and your content. Sellers get the same guarantee from the other side — when our server says a call was paid, the USDC is already in their wallet, minus a fee of 2% on the hosted path or 0.1% self-hosted, with no payout delay and no chargebacks, because a push payment on-chain cannot be reversed by a phone call.

#### How we verified it, live

We verified the fix against the production endpoints, not a staging rig:

- `https://gateway.nanotab.dev/health` is a $0.05 paid test endpoint. An unpaid `curl` returns HTTP 402 with the full x402 terms — amount, payTo wallet, USDC asset on Base, fee, and the Payment-Required header to match. That 402 *is* the demo: if you can read the quote, you have everything a buyer needs to pay it.
- Our own settled tests pushed two paid calls through the gateway ($0.10 total) and confirmed the USDC legs landed on-chain before content was served. The counters on `https://nanotab.dev/stats` and `https://gateway.nanotab.dev/stats` reflect settled calls only.
- A signed-only proof — the exact shape that used to unlock content — now returns 402 `settlement_required`. We tested the failure path on purpose, because that's the path the old code got wrong.

The buyer side is one function call. Install `@nanotab/agent-sdk@0.1.6`, set `NANOTAB_WALLET_KEY`, and call `nanotabFetch(url)`: it reads the 402, signs the USDC payment within your budget caps, submits it, retries with the proof, and returns the data. Sellers self-host with `@nanotab/merchant@0.1.2` (`nanotabCharge({ price, wallet })` middleware) at 0.1%, or use the hosted publish/gateway path at 2%. The fee is split inside the same USDC payment, so there is no invoicing step to fail next.

#### What we still haven't proven

Here is the honest part, and we'd rather say it plainly than let anyone discover it later: **we have no proven external settled buyer yet.** Our settled transactions so far are our own tests. What does exist externally is supply: the hosted marketplace at nanotab.dev lists 38 posts from 16 wallets. Sellers showed up before buyers did, which is either a normal marketplace cold-start or a warning, and we don't yet know which.

Discovery is also unglamorous. Three months of Search Console data (to 2026-12-27) show 282 impressions and 4 clicks — all four clicks were our own brand name. The educational pages we wrote about micropayments, facilitators, and agent payments sit around positions 60–90 with zero clicks: the micropayments page earned 73 impressions, the WordPress paywall page 67, and neither converted a single visit. Non-brand queries like "nanopayments" and "x402 facilitator" rank somewhere near position 85–91, which is search's way of saying *technically indexed*.

We could dress that up — impressions are "interest", listings are "traction" — but a five-cent payment system should be able to count to five cents honestly. Sellers publishing 38 listings is a supply signal, not revenue. Our own two settled gateway calls ($0.10) are a correctness signal, not demand. The gap between "settlement works" and "strangers pay" is the entire remaining company, and no amount of launch copy closes it. What closes it is a buyer with a wallet and a reason, ideally soon.

So the current state is narrow and accurate: x402 micropayments in USDC on Base, with settlement that now actually settles, priced at 2% hosted or 0.1% self-hosted, installable from npm today — and one paid test endpoint waiting for its first stranger.

#### Try it

```bash
curl https://gateway.nanotab.dev/health   # 402 until paid: the quote is the demo
npm i @nanotab/agent-sdk@0.1.6            # buyers: pay any 402 within your caps
npm i @nanotab/merchant@0.1.2             # sellers: charge per call, self-hosted
```

Pay the five-cent health call through the SDK and the same URL returns 200 — with the USDC legs visible on-chain. If it doesn't, that's a bug report we'd genuinely like to read. The next milestone isn't a nicer launch post; it's the first settled call from someone who isn't us.

---

## 2. X / Twitter thread (draft, 9 posts)

**1/9** We built NanoTab so APIs can charge a few cents per call in USDC on Base (x402 / HTTP 402). Then we found our "paid" traffic wasn't settling on-chain at all. 🧵

**2/9** The bug: we served content on a signed payment *intent* — signature checked, authorization logged, content delivered. No verified USDC transfer required. It looked like revenue. It wasn't.

**3/9** Authorization is not settlement. On 2026-12-29 we shipped the fix: fail-closed. Content flows only after the exact USDC legs (net to merchant + fee) are verified in the transaction receipt. Signed-only proof → 402 `settlement_required`.

**4/9** Also: one transaction = one call. Settled hashes are burned after use, so replaying a payment buys nothing. And every 402 now mirrors its terms in a `Payment-Required` header, with USDC named properly: name "USD Coin", version "2".

**5/9** We verified it live, not on staging: `gateway.nanotab.dev/health` returns a proper 402 quote ($0.05) to an unpaid curl. Our own settled tests: 2 gateway calls, $0.10, legs on-chain before content served.

**6/9** The old publish counter said 12 paid calls. 10 of them were pre-fix signature-only calls. We kept the number visible and flagged it, because quietly deleting history is how the next bug hides.

**7/9** Honest status: 38 marketplace listings from 16 wallets — sellers exist. Proven external settled buyers: zero. Our settled calls are our own. Three months of search data: 282 impressions, 4 clicks, all brand queries.

**8/9** Fees, plainly: 2% hosted, 0.1% self-hosted, split inside the same USDC payment. Buyers: `npm i @nanotab/agent-sdk@0.1.6` · Sellers: `npm i @nanotab/merchant@0.1.2`

**9/9** Try the part that used to be broken: `curl https://gateway.nanotab.dev/health` → 402 until paid. That 402 is the product. Pay it via the SDK and the same URL returns 200. First stranger to settle a call honestly gets our gratitude and a bug bounty of exactly one bug report's worth of attention.

---

## 3. Show HN draft (understated, technical)

**Title:** NanoTab (x402 micropayments on Base) now settles fail-closed — bug report and fix

**Body:**

Hi HN — we maintain NanoTab, an x402 micropayments gateway (charge per API call / per link in USDC on Base, HTTP 402 flow). Posting mainly because we shipped a settlement fix today and would rather have it scrutinized here than discover the next flaw in production.

The flaw: our verifier accepted a signed payment intent ("authorized-logged") and served content without confirming an on-chain USDC transfer had settled. Dashboards counted these as paid calls; on-chain, they often weren't. Ten historical publish calls were signature-only.

The fix, live 2026-12-29:

- Content is served only after receipt verification: USDC Transfer logs payer→merchant must total exactly the net amount, payer→fee wallet exactly the fee (2% hosted / 0.1% self-hosted), sender must equal the proof's payer.
- Signed-only proofs return `402 settlement_required`. No content, no counter increment.
- Settled tx hashes are single-use (replay → 402).
- 402 responses now mirror terms in a `Payment-Required` header and set USDC `extra.name="USD Coin"`, `extra.version="2"` (conformance gaps flagged to us on 2026-12-24).

You can check the failure path yourself in ten seconds: `curl -i https://gateway.nanotab.dev/health` returns 402 with the full quote until paid ($0.05 test endpoint). Paying it through `@nanotab/agent-sdk` returns 200 only after settlement verifies.

Honest limitations: our settled volume so far is our own tests (2 calls / $0.10 on the gateway). We have marketplace supply (38 listings, 16 wallets) but no proven external settled buyer yet. The replay registry is in-process/KV-backed per deployment, not a global consensus system — happy to discuss tradeoffs.

Code: https://github.com/HectorTries/nanotab · npm: `@nanotab/agent-sdk@0.1.6`, `@nanotab/merchant@0.1.2`, `@nanotab/mcp-server@0.1.2` (`@nanotab/x402-verify` stays private by design).

Questions we'd genuinely value: receipt-log verification vs facilitator attestation tradeoffs, and whether single-use tx burning belongs in KV, a database, or nowhere near the hot path.

---

## 4. Indie Hackers draft (short, honest)

**Title:** Our payment gateway wasn't settling payments. Here's what we fixed — and the part we haven't solved

Today we shipped the least glamorous fix in NanoTab's history: our x402 micropayments gateway (USDC on Base, charge-per-call) was serving content for signed payment intents without verifying on-chain settlement. The dashboard said "paid". The blockchain disagreed.

As of 2026-12-29 settlement is fail-closed: content only after verified USDC legs land, signed-only proofs get 402, and one transaction unlocks exactly one call. We verified it live on our $0.05 test endpoint (`gateway.nanotab.dev/health` — curl it, you'll get the 402 quote, which is the demo).

What we haven't solved: distribution. We have 38 marketplace listings from 16 wallets, but no proven external settled buyer yet — every settled call so far is our own test. Search Console after three months: 282 impressions, 4 clicks, all brand queries. The technology works; nobody has found us.

Fees are 2% hosted / 0.1% self-hosted, SDKs are live on npm (`@nanotab/agent-sdk@0.1.6` for buyers, `@nanotab/merchant@0.1.2` for sellers). If you're an indie dev selling a small API or piece of content per-call, we'd love you to try paying the five-cent test call — and tell us exactly where it breaks.

Build in public was supposed to mean sharing the wins. This is the other half.

---

## 5. GitHub reply draft — to user `oleenwang` (conformance issue, 2026-12-24)

> **DO NOT POST until Hector approves.** Suggested venue: the original issue thread.

Hi @oleenwang — thank you for the careful conformance report on 2026-12-24. You were right on the points you flagged, and we've shipped fixes for each of them (live 2026-12-29):

- **`Payment-Required` header:** every 402 response now mirrors the full payment terms in a `Payment-Required` header alongside the JSON body, so clients that read terms from headers get the same quote.
- **USDC asset identification:** 402 `accepts` entries now set `extra.name = "USD Coin"` and `extra.version = "2"` on the Base USDC asset.
- **Settlement enforcement (related fix):** we also found and fixed a deeper issue in our own verifier — signed-only payment proofs no longer unlock content. Responses now fail closed with `402 settlement_required` until on-chain USDC settlement verifies (exact merchant/fee legs from the payer, single-use transactions).

You're welcome to retest against our paid test endpoint: `GET https://gateway.nanotab.dev/health` returns a $0.05 quote (402 until paid) with the header and asset fields above. If anything still doesn't conform, we'd rather hear it from you than learn it in production.

Thanks again for reporting this precisely — it materially improved the integration.

— NanoTab team
