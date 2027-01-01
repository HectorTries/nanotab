<!--
Medium draft — paste body below into Medium editor. Do not paste this comment block.

Title options:
1. I Gave AI Agents a Companies House API They Can Pay For — No GOV.UK Key Needed
2. Companies House API for AI Agents: $0.05 per Check, Paid in USDC
3. Your Agent Hit the Companies House API-Key Wall. Here's the x402 Fix

Suggested tags (max 5): Artificial Intelligence, AI Agents, Companies House, Cryptocurrency Payments, API

Target keywords: Companies House API, AI agent, agentic payments, x402, micropayments, USDC on Base, company verification, filing history, due diligence, KYB, no API key, pay per call
-->

# I Gave AI Agents a Companies House API They Can Pay For — No GOV.UK Key Needed

Every AI agent that does business checks eventually hits the same wall. It needs to verify a UK company — is this supplier real, is this client still active, did they file their accounts? — and the obvious source is the Companies House API. Then reality arrives: register a GOV.UK developer account, create an API key, store the secret safely, wire it into your agent, and keep it there forever. For a human team doing this daily, that is fine. For an autonomous agent that needs one company check right now, at 5 cents of value, it is absurd.

I built the bypass. NanoTab now serves two paid Companies House endpoints that any AI agent can call with no Companies House API key at all, paying per call in USDC on Base via the x402 protocol. No registration. No subscription. No account. Your agent pays $0.05 or $0.02, gets normalised JSON, and moves on. This post explains what shipped, how the payment works, and — because I would rather be trusted than impressive — exactly what this is not.

## What shipped

There are two endpoints, both live on the NanoTab gateway.

**Company snapshot — $0.05 per call:**
[`GET https://gateway.nanotab.dev/companieshouse/snapshot?company_number=00006400`](https://gateway.nanotab.dev/companieshouse/snapshot?company_number=00006400)

**Filing history (changes) — $0.02 per call:**
[`GET https://gateway.nanotab.dev/companieshouse/changes?company_number=00006400&since=2026-01-01`](https://gateway.nanotab.dev/companieshouse/changes?company_number=00006400&since=2026-01-01)

A company number is 8 characters: eight digits, or two letters followed by six digits. The snapshot returns one normalised record per company — name, status, company type, incorporation date, dissolution date, registered office address, SIC codes, accounts due date and overdue flag, confirmation statement due date and overdue flag, an `is_disolved` boolean, and a `risk_flags` array drawn from dissolved, accounts overdue, confirmation overdue, and dormant. The changes endpoint — NanoTab's zero-setup UK company filing-change feed for agents — returns filing history on or after your `since` date (90 days ago by default, up to 50 items), each item carrying its date, type, description, and transaction ID, plus a `has_more` flag that is true when the upstream page was full (50 items) or a known total remains beyond the raw page fetched, and false when a short page returned everything on/after `since`.

Pricing is flat per check: $0.02 for every changes check, including empty-delta checks that return no new filings — you pay for the check, not only for hits. At that rate, monitoring 10 companies once a day costs about $6/month (10 × $0.02 × 30 days).

Try either URL with curl and you will not get data. You will get HTTP 402 with a machine-readable quote: the price, the asset (USDC on Base, `eip155:8453`), and the wallet to pay. That 402 is not an error. That 402 is the checkout.

```bash
curl -i "https://gateway.nanotab.dev/companieshouse/snapshot?company_number=00006400"
# → HTTP 402 Payment Required ($0.05 USDC on Base, x402) until paid
```

## What a paid response looks like

Once paid, a snapshot looks like this (sample data, real shape):

```json
{
  "company_number": "00006400",
  "company_name": "Acme Widgets Limited (sample)",
  "company_status": "active",
  "type": "ltd",
  "date_of_creation": "2019-04-02",
  "dissolution_date": null,
  "registered_office_address": { "address_line_1": "1 High Street", "locality": "London", "postal_code": "SW1A 1AA", "country": "United Kingdom" },
  "sic_codes": ["46900"],
  "accounts": { "next_accounts_due": "2027-01-31", "overdue": false },
  "confirmation_statement": { "next_due": "2027-04-16", "overdue": false },
  "is_disolved": false,
  "risk_flags": [],
  "retrieved_at": "2027-01-01T12:00:00Z",
  "source": "Companies House"
}
```

Note the `risk_flags` array. That is the whole point of normalisation: your agent does not need to interpret GOV.UK's raw fields, chase due-date semantics, or join two calls to spot a dissolved company with overdue accounts. The flags are computed, boring, and exactly what a due diligence workflow wants. Responses are cached for an hour upstream, though payment is still per request — every call is one micropayment, cached or not.

And one hard boundary: these endpoints return snapshot and filings only. Never officers. Never PSCs. Never personal data. If your workflow needs people, look elsewhere proudly.

## Who this is for

**Agents doing supplier and client due diligence.** Before a first payment or contract, a buying agent spends five cents to confirm the counterparty exists, is active, and is not silently rotting. That is company verification as a subroutine, not a project.

**KYB pre-checks.** Fintech onboarding flows burn money on full verification. A $0.05 snapshot — status, incorporation date, SIC codes, registered office, filing health — is a sane first screen before escalating to costlier checks. It will not replace proper KYB. It will stop you paying proper-KYB prices for dissolved shells.

**Filing monitoring.** Point the changes endpoint at a watchlist, move `since` forward each run, and alert when accounts land — or conspicuously do not.

**Bookkeepers and their agents.** Month-end supplier-file clean-ups ("still trading? did it file?") become a scripted sweep instead of fifty browser tabs.

## How agentic payment works here

x402 is beautifully simple. The agent requests the URL. The gateway replies 402 with terms. The agent signs a USDC payment on Base and retries. The gateway verifies settlement and returns 200 with the data. Fail closed: no verified payment, no content — a signed-only promise earns you another 402, not the goods.

With NanoTab's buyer SDK, an agent's code is three lines:

```bash
npm i @nanotab/agent-sdk
```

```js
import { nanotabFetch } from '@nanotab/agent-sdk';
const snapshot = await nanotabFetch(
  'https://gateway.nanotab.dev/companieshouse/snapshot?company_number=00006400',
  { policy: { totalBudget: 1.00, maxPerCall: 0.10 } }
);
```

`nanotabFetch` handles the 402-to-pay-to-retry loop automatically, and the policy object caps what the agent may spend in total and per call. That budget guardrail matters: an autonomous agent with a wallet and no spending limit is a horror story waiting for a postmortem. Micropayments only work when the payer can bound them.

## The honest caveats

I will not bury these, because burying them would make the rest of this post a lie by omission.

**Companies House data is free and public.** Anyone can read the register on GOV.UK. NanoTab is not selling exclusivity or secret data. I am selling convenience: normalised, flag-computed JSON, no-key access for agents, and per-call payment with zero onboarding. If you already hold a Companies House API key and enjoy calling GOV.UK directly, you are already served, and this product is not for you.

**Licence terms for resale are still being confirmed.** Until that confirmation lands, treat these endpoints as internal and test use. Please do not build a public resale product on the responses yet. I would rather say that plainly now than apologise later.

**There is no accuracy guarantee.** Companies House does not verify the accuracy of filed information; companies self-report. Every response carries `retrieved_at` so freshness is explicit, but treat results as due-diligence and KYB pre-check signals, not proof of anything.

**There are no proven external buyers yet.** This launched on 2027-01-01. I am not going to invent customers, revenue, or testimonials for you. The gateway's public stats page shows real activity as it happens, including a separate counter tracking fees waived on the CDP settlement rail (`total_fees_waived_cdp_usdc`) — and I will not claim per-call revenue from traffic that has not happened. CDP discovery indexing is likewise pending the first settled calls; the plumbing is live, the track record is not. Judge this by whether it works, not by numbers I fabricated.

## Try it

Unpaid curl shows the 402 quote for both endpoints. Full documentation, sample responses, pricing, and caveats live at [nanotab.dev/companies-house-api.html](https://nanotab.dev/companies-house-api.html). Machine-readable terms are in the [OpenAPI spec](https://gateway.nanotab.dev/openapi.json), and live gateway numbers — no selective cropping — are at [gateway.nanotab.dev/stats](https://gateway.nanotab.dev/stats).

If you are building agents that buy data, diligence counterparties, or pay per API call, go and kick the tyres. Five cents is a cheap experiment. And if your agent actually settles one of these calls, you will be its proof — not my marketing — that agentic micropayments work.
