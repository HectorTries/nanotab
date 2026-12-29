# NanoTab — mainnet (Base, USDC)

Agent-side wallet + merchant middleware + Cloudflare gateway for x402-style HTTP 402 payments in **real USDC on Base mainnet**. Our fee: **0.1% self-host** (10 bps, merchant middleware) · **2% managed gateway** (200 bps).

- Chain: Base mainnet (chain id 8453)
- Asset: USDC `0x833589fCD6eDb6E08f4C7c32D4F71B54bda02913`
- Signing: viem EIP-191 (`nanotab-x402|network=base|to=…|amountCents=…|asset=…`), verifiable for EOAs and (via EIP-1271) Coinbase Smart Wallet owner keys
- Verify: gateway checks amount ≥ price, `to` == `MERCHANT_WALLET`, USDC-on-Base asset, and recovers the signature to `from`; underpays/wrong-asset/bad-sig → 402

## Packages

- `packages/agent-sdk` — `nanotabFetch(url)`: handles 402 → policy check → on-chain USDC payment (paymaster UserOp or wallet transfers) → retry with `X-Payment` carrying `txHash`. Spend logging to `nanotab-spend.log`.
- `packages/merchant` — `nanotabCharge({ price, wallet })` Express middleware: 402 with x402 spec (network `base`, USDC mainnet contract), structural verify + on-chain receipt verification (fail closed), in-process replay guard.
- `packages/x402-verify` — **internal/private** shared verification helpers (`private: true`, not published to npm; workers import by relative path).
- `workers/gateway` — Cloudflare worker: 402 challenge + full verify (structural + EIP-191 recovery) + on-chain receipt verification, proxies to `ORIGIN_URL`.
- `demo/` — `keyword-api.js` ($0.02/call SEO API) + `agent-buys.js`.

## Quickstart

```bash
npm install
npm run build

# terminal 1 — paid API on :4021
node demo/keyword-api.js

# terminal 2 — agent buys 3 keywords on a $1 budget (needs NANOTAB_WALLET_KEY)
NANOTAB_WALLET_KEY=0x… node demo/agent-buys.js
cat nanotab-spend.log
```

Agent SDK CLI:

```bash
NANOTAB_WALLET_KEY=0x… npx nanotab init --budget '$1.00' --per-call '$0.10'
# uses the key's address, writes nanotab.config.json (network: base)
```

Merchant CLI — paywall an existing Express server in one command:

```bash
npx nanotab protect --price 0.02 --wallet 0xMERCHANT [--route "/keyword/*"] [--yes] ./server.js
```

- `--route "<glob>"` limits wrapping to matching routes (`*` wildcard; Express
  `:params` count as wildcards). Without it, all `app.get` routes are wrapped.
- `/health`, `/healthz`, `/readyz`, `/livez` are **skipped by default** so load
  balancers and uptime probes stay free — pass an explicit `--route` matching
  them to paywall them anyway.
- `--yes` (also `-y`, `--yes=true`) applies the change to the file in place.
  Without it, the CLI prints a diff and asks `[Y/n]`.

## Site deploy (nanotab.dev)

Static landing (`demo/landing.html`) is served from `/srv/nanotab` on the
Hetzner box behind Caddy:

```bash
scp demo/landing.html root@178.104.35.162:/srv/nanotab/index.html
```

Redirects live in `/etc/caddy/Caddyfile` (back up before editing,
`caddy fmt --overwrite` + `caddy reload` after). Current: `/generate.html`
→ `/#generate` (301) — the generator lives in the landing-page anchor, not a
separate page.

## Gateway deploy

```bash
cd workers/gateway
npm run deploy   # or: npx wrangler deploy
```

Required config (`wrangler.toml` `[vars]` or secrets):

| Var | How | Notes |
|---|---|---|
| `ORIGIN_URL` | vars | e.g. `https://origin.nanotab.dev` |
| `PRICE_USD_CENTS` | vars | `"2"` = $0.02/call |
| `MERCHANT_WALLET` | **secret** | `wrangler secret put MERCHANT_WALLET` — Hector must set the real merchant address; placeholder in repo is NOT a real address |
| `NANOTAB_FEE_BPS` | vars | `200` = 2% (managed gateway default; self-host middleware uses `10` = 0.1%) |
| `FEE_WALLET` | secret (see below) | NanoTab fee recipient. **When set, EVERY X-Payment must carry the fee-split legs or the gateway returns 402.** Unset = legacy single-transfer mode, fee logged to fee-ledger |

**`FEE_WALLET` setup (atomic fee split):**

1. `wrangler secret put FEE_WALLET` in `workers/gateway` (mainnet fee recipient).
2. SDK side: pass `feeWallet` to `buildPaymasterUserOp()` or set `NANOTAB_FEE_WALLET` / `FEE_WALLET` env — `resolveFeeWallet()` picks explicit arg > `NANOTAB_FEE_WALLET` > `FEE_WALLET`.
3. The buyer UserOp then batches `[transfer(merchant, net), transfer(FEE_WALLET, fee)]` atomically — fee = 200 bps (2%) managed default, override via `feeBps` / `NANOTAB_FEE_BPS` (self-host: `10` = 0.1%).
4. The payer also signs the split legs (`…|feeTo=…|fee=…|net=…` appended to the canonical message); the gateway re-checks recipient + exact amounts and rejects (402) if the fee leg is missing, mis-addressed, or short.
| `BASE_RPC_URL` | vars (optional) | defaults to `https://mainnet.base.org` |

**Settlement is fail closed (since 2026-12-29):** the buyer pays on-chain
first and retries with `txHash`; the gateway/publish workers and the merchant
middleware verify the on-chain receipt before serving anything. Signed-only
proofs (signature but no `txHash`) get `402 settlement_required` — the old
`SETTLER_KEY` settler and `authorized-logged` serving modes are removed.
One payment = one call: a settled `txHash` replays as `402 already_settled`.
Fees: **2% hosted gateway** / **0.1% self-host merchant middleware**, taken
atomically in the buyer's transfer batch.

## Settlement model: paymaster-sponsored by default

Nobody touches ETH — not the agent, not the merchant. Gas is paid from the
user's USDC via the **Circle TokenPaymaster** (permissionless ERC-4337
paymaster, live on Base mainnet; +10% gas surcharge in USDC).

```
agent signs UserOp ──▶ Circle paymaster takes ETH-gas equivalent from user's USDC
        │
        ▼
USDC transfer executes on Base ──▶ merchant gets USDC minus the NanoTab fee (2% managed gateway, 0.1% self-host)
```

1. **Default (paymaster path):** `buildPaymasterUserOp()` in
   `packages/agent-sdk/src/wallet.ts` routes the USDC transfer through
   Circle's EntryPoint-v0.8 TokenPaymaster
   (`0x0578cFB241215b77442a541325d6A4E6dFE700Ec` on Base). The agent needs
   only USDC — zero ETH. Requires a 4337 smart account + bundler at submit time.
2. **Fail-closed verification:** the EIP-191 intent signature (`signPayment`)
   is verified by the gateway, and the gateway additionally verifies the
   buyer's on-chain receipt (exact split legs from the payer) before
   proxying. Signed-only proofs get `402 settlement_required`; the settled
   tx hash is burned after successful delivery (`x-nanotab-settle` header),
   so one payment unlocks exactly one call.
3. **Fee handling (ATOMIC):** `buildPaymasterUserOp()` now emits
   `executeBatch` calldata with both legs —
   `[transfer(merchant, net), transfer(FEE_WALLET, fee)]` — submitted as
   one UserOp (`calls` array also exposed for the viem-7702
   `sendUserOperation({ calls })` pattern in `/tmp/sa/7702.mjs`). The
   gateway enforces both legs (recipient + exact bps math) and signs
   the split into the payer message, so the fee cannot be stripped
   without invalidating the signature. Rejects with 402 if the fee leg
   is missing/wrong. Fee < 1 base unit reverts at build time (dust guard).

Footnote: no settler key exists anymore — the buyer always pays on-chain
themselves (paymaster UserOp or wallet transfers), and merchants never need
ETH.

## Settlement model (fail closed)

1. **Authorization (always on):** payer signs the canonical message; gateway recovers signer via EIP-191 and enforces amount/asset/merchant. Tampered sigs, underpays, wrong asset/network → 402.
2. **Buyer pays on-chain first:** the payer submits the USDC transfer(s) (net → merchant, fee → fee wallet; 2% hosted / 0.1% self-host) and retries with `txHash` in the proof. The gateway verifies the receipt's exact split legs from the payer before proxying.
3. **Fee handling:** the fee is taken atomically in the buyer's batch (`fee → FEE_WALLET`); no dust transfers per call, no settler.
4. **Signed-only proofs never unlock content:** no `txHash` → `402 settlement_required`. After successful delivery the tx hash is burned (`x-nanotab: settled-onchain`); a replay gets `402 already_settled`. Origin errors (status ≥ 400 or fetch failure) return the error/502 without burning or counting, so the same tx stays retryable.

## Test with real money (small amounts)

1. Fund a throwaway wallet with ~$0.10 USDC on Base — that's it, no ETH needed (gas comes from USDC via the paymaster).
2. `MERCHANT_WALLET` = an address you control; `PRICE_USD_CENTS=2` ($0.02).
3. `NANOTAB_WALLET_KEY=<throwaway key> node demo/agent-buys.js` → each call moves real $0.02 USDC.
4. Confirm on Basescan: merchant address receives 19900 units/call ($0.0199), fee ledger accrues 100 units/call.
5. Local smoke (no funds needed): run origin + `wrangler dev`, then `NANOTAB_TEST_KEY=<throwaway, unfunded> npm test` in `workers/gateway` — exercises 402, underpay, wrong-asset, bad-sig, and valid-sig→200 paths with real cryptography.

## What still needs Hector

- **Real `MERCHANT_WALLET`** via `wrangler secret put MERCHANT_WALLET` (repo placeholder is not a real address).
- **Funded wallets:** payer USDC on Base only (gas comes from USDC via the paymaster; no settler float).
- **`FEE_WALLET`** address for fee collection (else batch-swept from ledger).
- First real-money E2E on mainnet (staged: Sepolia key-gen flow works; mainnet transfer tested with unfunded throwaway sigs only — no funds moved yet).
