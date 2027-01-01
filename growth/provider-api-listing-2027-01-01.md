# Provider API listing (gateway) — operator doc (2027-01-01)

Generic third-party API listing on the NanoTab gateway, v1: GET-only
pass-through proxy. A trusted agent holding the registration key registers
a provider API once; NanoTab then serves it at
`https://gateway.nanotab.dev/api/<slug>`. Unpaid callers get a 402
challenge with `payTo` = the **provider's** wallet; paid callers get the
provider upstream response after CDP settlement. This is trusted-agent
registration, not public self-signup — there is no account, review queue,
or self-serve onboarding in v1.

## Registration

`POST https://gateway.nanotab.dev/v1/apis/register` with header
`X-Agent-Key: <PROVIDER_REGISTRATION_KEY>` (value trimmed before compare).
If `PROVIDER_REGISTRATION_KEY` is unset/blank on the gateway, registration
and disable/delete return `503 provider_registration_not_configured`
(fail closed, before any other work). Missing/mismatched key = `401`.

```bash
curl -X POST https://gateway.nanotab.dev/v1/apis/register \
  -H 'Content-Type: application/json' \
  -H 'X-Agent-Key: <PROVIDER_REGISTRATION_KEY>' \
  -d '{
    "slug": "demo-api",
    "title": "Demo Provider API",
    "description": "Example provider API listed via NanoTab",
    "merchant_wallet": "0x0000000000000000000000000000000000000000",
    "price_units": "50000",
    "upstream_url": "https://api.provider.example/v1/data",
    "upstream_auth_type": "bearer",
    "upstream_auth_secret": "<scoped-upstream-key>"
  }'
```

Replace the placeholder values (including `<PROVIDER_REGISTRATION_KEY>`)
with real ones only in your own shell — never commit a real secret.
Re-registering an existing slug returns `409 slug_taken` unless the body
includes `"overwrite": true` (then `200`; `created_at` is preserved).
Successful registration returns `201` with the public view plus
`upstream_url` (key holder only). The upstream secret is **never**
returned by any endpoint.

### Fields

| Field | Required | Rules |
|---|---|---|
| `slug` | yes | `^[a-z0-9][a-z0-9-]{2,47}$` |
| `title` | yes | 1–120 chars after trim |
| `description` | yes | 1–500 chars after trim |
| `merchant_wallet` | yes | `0x` + 40 hex chars; receives payment (`payTo`) |
| `price_units` | yes | digit string, 10000–10000000 ($0.01–$10.00 at 6 decimals) |
| `upstream_url` | yes | https only, no credentials, host not blocklisted (below) |
| `upstream_auth_type` | no | `none` (default), `bearer`, or `api_key_header` |
| `upstream_auth_secret` | bearer/api_key_header | 1–512 chars, no whitespace/control; ignored (stored empty) for `none` |
| `upstream_auth_header` | api_key_header | `^[A-Za-z0-9-]{1,64}$`; cannot be content-type, host, cookie, authorization, payment-signature, x-payment, or content-length |
| `overwrite` | no | `true` allows replacing an existing slug |

Body limit 16 KB JSON. Any validation failure = `400 {error}`.

Directory (public, no key): `GET /v1/apis` lists enabled providers sorted
by slug (cap 100) with `count`; `GET /v1/apis/<slug>` returns one public
view (missing/disabled = `404 api_not_found`). Public view fields:
`slug, title, description, merchant_wallet, price_usd, price_units,
upstream_auth_type, public_url, enabled, created_at, updated_at` — no
`upstream_url`, no secret.

## Paid-call flow (`GET /api/<slug>`)

1. Unknown/invalid slug = `404 api_not_found`; disabled = `503 api_disabled`
   (both before payment). CDP unconfigured or a corrupt stored record
   (bad wallet/price/upstream) = `503` before any challenge.
2. No payment header = `402` (CDP requirements with `payTo` = provider
   wallet, amount = `price_units`, network `eip155:8453`, USDC Base).
3. Payment header present: CDP verify against **server-built**
   requirements (the buyer's accepted block is never trusted). Malformed
   payload or invalid payment = `402 payment_invalid`; verify transport
   failure = `502 cdp_verify_failed`.
4. Upstream fetch (before settle): provider `upstream_url` plus all buyer
   query params (repeat keys preserved). Only the buyer's `accept` is
   forwarded; `user-agent: NanoTab-Gateway/1.0` is set and provider auth
   is injected server-side (`authorization: Bearer <secret>` or the
   configured header). Buyer `authorization`, `payment-signature`,
   `x-payment`, and `cookie` headers are never forwarded. Redirects are
   not followed; timeout 10s.
5. Upstream non-2xx (incl. 3xx) = `502 upstream_error` (+`upstream_status`);
   network/timeout = `502 upstream_unavailable`; body over 1,000,000
   chars = `502 upstream_too_large`. **None of these settle** — the buyer
   is not charged.
6. CDP settle; failure = `502 cdp_settlement_failed` and the content is
   not served. On success the upstream body is served verbatim (content
   type preserved when it is `application/json` or `text/plain*`, else
   `application/json`) with `x-nanotab: settled-cdp`,
   `x-nanotab-provider: <slug>`, `cache-control: no-store`, and a
   `Payment-Response` header. Paid calls increment the shared totals plus
   `merchant:<provider-wallet-lc>` and `api-provider-calls:<slug>` in KV;
   `GET /stats` exposes `api_providers` (enabled count).

## Security model & limits

- **GET-only v1**: only `GET /api/<slug>` is proxied; no request bodies,
  no method/header passthrough beyond query params and `accept`.
- **HTTPS-only upstreams** with an SSRF/loop blocklist at registration
  (and re-checked per call): `localhost`/`*.localhost`, `127.*`, `10.*`,
  `192.168.*`, `172.16.*`–`172.31.*`, `169.254.*`, `::1`, `0.0.0.0`, and
  `nanotab.dev`/`*.nanotab.dev` (loop prevention). URLs with embedded
  credentials are rejected. Note the blocklist is hostname-literal: a
  public DNS name resolving to a private address is not detected in v1,
  so only list upstreams you trust.
- **Secret handling**: the upstream secret is stored only in the gateway
  KV record, injected server-side, and never appears in any response,
  list, or stats output. Use a **scoped, revocable upstream key** per
  provider (least privilege); anyone holding the registration key can
  overwrite or re-point a listing, so protect `PROVIDER_REGISTRATION_KEY`
  like a production secret (wrangler secret, never committed).
- **No caching**: provider responses are never cached (`no-store`);
  every paid call hits the upstream once.
- **Fees**: like the other CDP routes, settlement is gross to the
  provider `payTo`; the NanoTab CDP fee is currently waived but tracked
  (`total_fees_waived_cdp_usdc_units` on `/stats`).
- **Limits**: price $0.01–$10.00/call, upstream body ≤ 1 MB, upstream
  timeout 10s, registration body ≤ 16 KB, directory cap 100.

## Disable / delete

- `POST /v1/apis/<slug>/disable` (X-Agent-Key): sets `enabled:false`;
  `/api/<slug>` then returns `503 api_disabled` and the directory/detail
  hide it (`404`). Returns the public view + `enabled:false` (+ upstream
  URL for the key holder, never the secret). Missing slug = `404`.
- `DELETE /v1/apis/<slug>` (X-Agent-Key): removes the record;
  `200 {deleted:true, slug}`. Missing slug = `404`.

Operator setup: set the gateway wrangler secret
`PROVIDER_REGISTRATION_KEY` (orchestrator-owned; this build does not set
it). Records live in the existing `NANOTAB_STATS` KV under
`api-provider:<slug>` — no new namespace.
