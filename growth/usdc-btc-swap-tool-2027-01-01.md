# NanoTab USDC ↔ BTC swap quote tool (v1) — operator + agent doc

Date: 2027-01-01. Gateway routes:

- `POST https://gateway.nanotab.dev/tools/usdc-to-btc/quote` — direction `usdc-btc`
- `POST https://gateway.nanotab.dev/tools/btc-to-usdc/quote` — direction `btc-usdc`
- `GET https://gateway.nanotab.dev/tools/swap/status/{shift_id}` — free status read

Price: flat **$0.01 USDC per quote call** (`10000` units, 6 decimals), CDP-facilitated x402, payTo = gateway `MERCHANT_WALLET`. SideShift (`sideshift.ai`) is the settlement counterparty; NanoTab proxies quote + fixed-shift creation with its integrator Ed25519 key (signed server-side; buyer payment headers are never forwarded upstream).

## Zero-custody model

NanoTab never holds the swap principal. Only the $0.01 NanoTab fee moves through NanoTab (via CDP). The swap funds move wallet → SideShift → destination directly.

```
Agent wallet ── exact depositAmount ──▶ SideShift depositAddress
Agent wallet ── $0.01 USDC fee (CDP) ─▶ NanoTab MERCHANT_WALLET
SideShift ───── settleAmount ─────────▶ agent destination address (btc_address / settle_address)
```

Flow per paid quote call (mirrors the Companies House/provider routes): validate body → fail-closed config gates → 402 challenge → CDP verify with server-built requirements → SideShift quote + fixed shift built **before** settle → CDP settle → serve. If SideShift errors, the call returns the error and **no CDP settlement is taken**.

## Directions

### USDC → BTC (`usdc-btc`)

Deposit USDC on Base, settle on-chain BTC (`bitcoin` network).

| Request field | Type | Rules |
|---|---|---|
| `amount_usdc` | string or number | 5–100 inclusive (USD) |
| `btc_address` | string | bc1q segwit v0 (42 chars), bc1p taproot (62 chars), or legacy 1.../3... Base58 (26-35 chars) |
| `refund_address` | string, optional | EVM `0x` + 40 hex (USDC-on-Base refund destination) |

### BTC → USDC (`btc-usdc`)

Deposit on-chain BTC (`bitcoin`), settle USDC on Base.

| Request field | Type | Rules |
|---|---|---|
| `amount_btc` | string or number | 0.00008–0.002 inclusive |
| `settle_address` | string | EVM `0x` + 40 hex (USDC-on-Base destination) |
| `refund_btc_address` | string, optional | bc1q/bc1p or legacy 1.../3... (BTC refund destination) |

Limits rationale (SideShift live probe, 2027-01-01): USDC/base → BTC/bitcoin quotes from ~7.08 USDC; BTC/bitcoin → USDC/base from 0.00006102 BTC. The v1 tool limits ($5–100 / 0.00008–0.002 BTC) sit inside those ranges; out-of-range upstream quotes return `400 amount_out_of_range` with `depositRangeMin`/`depositRangeMax` when SideShift provides them.

**Lightning is NOT supported in v1.** SideShift BTC networks are `bitcoin` (on-chain) and `liquid`; the `lightning` network returns "Rate unavailable". Only on-chain `bitcoin` is used here.

Validation errors (all before any payment challenge): `400 invalid_json` (bad JSON or body > 8 KB), `invalid_amount`, `invalid_btc_address`, `invalid_settle_address`, `invalid_refund_address`, `missing_user_ip` (no `cf-connecting-ip` / `x-forwarded-for` — SideShift requires the real end-user IP on proxied calls).

## curl examples

Unpaid probe (returns the 402 challenge: amount `10000`, payTo, bazaar):

```bash
curl -i -X POST https://gateway.nanotab.dev/tools/usdc-to-btc/quote \
  -H 'content-type: application/json' \
  -d '{"amount_usdc":"20","btc_address":"bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4"}'
```

Paid retry: same request plus the x402 payment header built from the 402 terms (`PAYMENT-SIGNATURE`, base64 JSON payload — see the other NanoTab CDP routes for the shape):

```bash
curl -X POST https://gateway.nanotab.dev/tools/usdc-to-btc/quote \
  -H 'content-type: application/json' \
  -H 'PAYMENT-SIGNATURE: <base64 x402 payment payload for $0.01 to the 402 payTo>' \
  -d '{"amount_usdc":"20","btc_address":"bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4","refund_address":"0x1111111111111111111111111111111111111111"}'
```

Reverse direction:

```bash
curl -X POST https://gateway.nanotab.dev/tools/btc-to-usdc/quote \
  -H 'content-type: application/json' \
  -H 'PAYMENT-SIGNATURE: <base64 x402 payment payload>' \
  -d '{"amount_btc":"0.0004","settle_address":"0x1111111111111111111111111111111111111111"}'
```

## Paid response fields

```json
{
  "direction": "usdc-btc",
  "type": "fixed",
  "shift_id": "…",
  "status": "waiting",
  "deposit": { "coin": "USDC", "network": "base", "amount": "20", "address": "bc1q… (SideShift deposit)" },
  "settle": { "coin": "BTC", "network": "bitcoin", "amount": "0.00039865", "address": "bc1q… (yours)", "estimated_sats": 39865 },
  "rate": "…",
  "expires_at": "…",
  "quote_expires_at": "…",
  "average_shift_seconds": 540,
  "status_url": "https://gateway.nanotab.dev/tools/swap/status/…",
  "nanotab_fee_usdc": 0.01,
  "custody": "zero — send the exact deposit amount from your own wallet direct to deposit.address; NanoTab never holds the swap principal",
  "retrieved_at": "…",
  "source": "SideShift via NanoTab"
}
```

| Field | Meaning |
|---|---|
| `direction` | `usdc-btc` or `btc-usdc` |
| `type` | always `fixed` in v1 (exact-amount shift) |
| `shift_id` | SideShift shift id — **sensitive**, treat like a password (see below) |
| `status` | shift status at creation (`waiting` initially) |
| `deposit.coin/network/amount/address` | what to send, and where (SideShift-generated address) |
| `settle.coin/network/amount/address` | what arrives, and where (your destination) |
| `settle.estimated_sats` | USDC→BTC only: settle amount converted exactly to satoshis |
| `rate` | SideShift fixed rate for this shift |
| `expires_at` | deposit deadline for the fixed shift (~15 min from creation) |
| `quote_expires_at` | underlying quote expiry |
| `average_shift_seconds` | SideShift's typical completion time, when provided |
| `status_url` | free polling URL for this shift |
| `nanotab_fee_usdc` | `0.01` — the NanoTab quote fee (on top of the swap amount, paid via CDP) |

Response headers on success: `x-nanotab: settled-cdp`, `x-nanotab-swap: <direction>`, `Payment-Response` (CDP settlement receipt), `cache-control: no-store`.

## Warnings agents must surface to users

- **Exact amount only.** A fixed shift settles only if the deposit equals `deposit.amount` exactly, sent before `expires_at` (~15 minutes). Wrong amount or late deposit → the deposit is not applied to the shift and goes to the refund flow.
- **Refunds go to your refund address.** Pass `refund_address` (USDC→BTC) or `refund_btc_address` (BTC→USDC) to control where a missed/wrong deposit is refunded; if omitted, SideShift's default handling for the shift applies (the shift can stall at `refund` status). Refund network fees are deducted by SideShift.
- **`shift_id` is sensitive.** Anyone holding it can view the order/status page (`GET /tools/swap/status/{shift_id}` is public and free). Don't publish it.
- **On-chain BTC only.** No Lightning in v1; BTC deposits/settles take on-chain confirmation time (see `average_shift_seconds`).

## Status polling

`GET /tools/swap/status/{shift_id}` (free, no payment) returns a subset of SideShift shift fields when present: `id, status, depositCoin, depositNetwork, settleCoin, settleNetwork, depositAmount, settleAmount, depositAddress, settleAddress, depositHash, settleHash, expiresAt, averageShiftSeconds, rate, issue, createdAt, updatedAt`, plus a `note` warning that the id is sensitive. Statuses include `waiting, pending, processing, review, settling, settled, refund, refunded, expired`. Unknown id → `404 shift_not_found`.

## Fees (read this before quoting users a rate)

Four separate costs; NanoTab receives #3 (via SideShift, later) and #4 (immediately, via CDP):

1. **SideShift spread** — built into the quoted `rate`/`settleAmount`.
2. **Network fees** (e.g. the BTC sending fee) — also built into the amounts/rate per SideShift docs; the settle amount you see is what SideShift sends.
3. **SideShift affiliate commission** — **1%** (`commissionRate: '0.01'` sent on every quote; Hector decision 2027-01-01. SideShift is deprecating the per-request parameter in favour of an account-page setting — move to account level when available), included in the rate, paid by SideShift to the integrator (NanoTab) later in USDT (≈$0.20 on a $20 swap). Payouts: commissions sit in the SideShift account balance and can be withdrawn manually (docs FAQ: no minimum / no network commissions); *automatic* payouts/auto-conversion trigger at dashboard-configured thresholds (docs examples: $5,000 / $20,000 — examples, not a hard minimum).
4. **NanoTab fee** — flat **$0.01 per quote call**, paid via CDP when you call the quote endpoint (separate from the swap principal).

Worked example (probe rates, 2027-01-01, live rates vary): $20 USDC ≈ 0.00039865 BTC (39,865 sats) at the quoted rate. The $0.01 NanoTab fee is paid in addition, in USDC on Base, via the x402 payment — it never comes out of the deposit amount.

## Errors

| Status | `error` | Meaning |
|---|---|---|
| 400 | `invalid_json` / `invalid_amount` / `invalid_btc_address` / `invalid_settle_address` / `invalid_refund_address` / `missing_user_ip` | Client validation failed (before payment) |
| 400 | `amount_out_of_range` | SideShift rejected the amount (`QUOTE_UNAVAILABLE`/`METHOD_NOT_FOUND`/`BAD_USER_INPUT`); response may carry `depositRangeMin`/`depositRangeMax` + truncated `message`. No settlement taken. |
| 402 | — | Payment required (x402 challenge), or `payment_invalid` for a malformed/rejected payment |
| 404 | `shift_not_found` | Status endpoint only: bad or unknown shift id |
| 502 | `swap_upstream_error` | SideShift non-2xx/exception/timeout (`upstream_status` when known). No settlement taken. |
| 502 | `cdp_verify_failed` / `cdp_settlement_failed` | CDP facilitator failure; content never served on settle failure |
| 503 | `swap_not_configured` | SideShift secrets unset/blank/malformed (fail closed, before any 402) |
| 503 | `cdp_not_configured` | CDP keys unset |

## Configuration (operator)

Wrangler secrets on the gateway worker (never commit values):

- `SIDESHIFT_SECRET_KEY` — integrator Ed25519 seed, 64 hex
- `SIDESHIFT_PUB_KEY` — integrator Ed25519 public key, 64 hex
- `SIDESHIFT_AFFILIATE_ID` — SideShift affiliate/integrator id

Any missing/blank/malformed → `503 swap_not_configured` before any payment challenge. The 402 fee (`$0.01`) goes to the existing `MERCHANT_WALLET` via CDP (no payTo override). Integrator account creation (`POST /v2/create-account` with the public key) is an operator step, done outside this tool.

## Guarantees

NanoTab makes **no accuracy or settlement guarantee** for swaps. Rates, amounts, and shift execution are SideShift's; SideShift is the settlement counterparty for the principal. NanoTab's only obligation is the $0.01-fee quote/shift-creation call itself (and even there, upstream failure returns an error with no settlement taken, rather than a fabricated quote).
