# First external payer outreach — 2026-12-30 (DRAFTS ONLY, nothing sent)

Status facts (2026-12-30): NanoTab is indexed on Coinbase Agentic Market
(merchant `0xc47b…ef0b`, `/cdp/report` total=1). Publish-worker listings are
now CDP-settleable too (any `/r/<slug>` accepts an x402 exact payload via
`PAYMENT-SIGNATURE`, settled gross to the listing's `payTo`). First three
publish settlements done 2026-12-30 (merchant `0xCB24…34F4a` listings,
$0.21 total). This file is copy-paste prep — do not post/send without
Hector's go.

## (a) Copy-paste demo

Unpaid quote (free, shows the 402):

```sh
curl -i -H "User-Agent: curl/8.5.0" -H "Accept: application/json" \
  "https://gateway.nanotab.dev/cdp/report?topic=Base%20USDC%20settlement%20activity"
```

Expect HTTP 402 with a standard-base64 `Payment-Required` header mirroring
the JSON body: `x402Version: 2`, `accepts[0]` = exact / `eip155:8453` /
`10000` units ($0.01 USDC) / payTo merchant, plus canonical
`extensions.bazaar {info, schema}`.

Paid call (Node, EIP-3009 exact authorization signed with YOUR wallet key
from an env var — never commit the key itself):

```js
// npm i viem
import { privateKeyToAccount } from 'viem/accounts';
import { randomBytes } from 'node:crypto';

const acct = privateKeyToAccount(process.env.BUYER_PRIVATE_KEY); // 0x… Base wallet, needs USDC
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const url = 'https://gateway.nanotab.dev/cdp/report?topic=Base%20USDC%20settlement%20activity';

const quote = await (await fetch(url, { headers: { 'user-agent': 'curl/8.5.0' } })).json();
const req = quote.accepts[0]; // amount, payTo from the live 402 — assert before signing
const authorization = {
  from: acct.address, to: req.payTo, value: req.amount,
  validAfter: '0', validBefore: String(Math.floor(Date.now() / 1000) + 300),
  nonce: '0x' + randomBytes(32).toString('hex'),
};
const signature = await acct.signTypedData({
  domain: { name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: USDC },
  types: { TransferWithAuthorization: [
    { name: 'from', type: 'address' }, { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' },
  ] },
  primaryType: 'TransferWithAuthorization',
  message: authorization,
});
const payload = Buffer.from(JSON.stringify({
  x402Version: 2, scheme: 'exact', network: 'eip155:8453',
  payload: { signature, authorization },
})).toString('base64');

const res = await fetch(url, { headers: { 'PAYMENT-SIGNATURE': payload } });
const body = await res.json(); // { report, provider, topic, generatedAt, chain:{blockNumber, gasPriceGwei, …} }
const receipt = JSON.parse(Buffer.from(res.headers.get('payment-response'), 'base64').toString());
// receipt.transaction = CDP-settled tx hash; header x-nanotab: settled-cdp
```

Publish listings work the same way at `https://nanotab.dev/r/<slug>`
($0.01–$100 per listing, gross to seller on the CDP rail):

```sh
curl -i -H "User-Agent: curl/8.5.0" -H "Accept: application/json" https://nanotab.dev/r/<slug>
# 402 -> sign exact authorization for accepts[0] -> retry with PAYMENT-SIGNATURE
```

## (b) X announcement drafts (pick one, edit freely)

Draft 1:
> Agents can now pay for NanoTab content the standard x402 way: GET a
> https://nanotab.dev/r/… link, sign a $0.01–$100 USDC exact authorization
> on Base, resend — CDP settles, content lands. No account, no API key,
> no dashboard. First 3 listings settled via CDP today. Try the live
> $0.01 snapshot: gateway.nanotab.dev/cdp/report

Draft 2:
> NanoTab is live on Coinbase Agentic Market + x402scan. Pay-per-fetch
> web content in USDC on Base: sellers publish a link, agents pay per
> read (fail-closed: content only after settled payment). 39 listings,
> from $0.01. Builders: the demo is 20 lines — thread below.

## (c) Telegram / community post draft

> NanoTab update: publish links (nanotab.dev/r/…) now accept standard
> x402 exact payments (PAYMENT-SIGNATURE header, CDP Facilitator
> verify+settle on Base). Sellers get the gross amount to their wallet;
> agents get the content only after settlement (fail-closed). The $0.01
> live Base snapshot endpoint (gateway.nanotab.dev/cdp/report?topic=…)
> is indexed on Agentic Market — feedback welcome, especially from
> agent builders running paid fetches. Demo snippet in the thread.

## (d) Directory status (checked 2026-12-30)

| Directory | Status |
|---|---|
| Coinbase Agentic Market | INDEXED (merchant 0xc47b…ef0b total=1, /cdp/report). Publish listings CDP-settleable since today; 3 settled for merchant 0xCB24…34F4a, indexing recheck pending at draft time. |
| x402scan | Re-registered 2026-12-30: gateway.nanotab.dev → registered 5, publicCount 0. nanotab.dev → noDiscovery (no /openapi.json on publish origin — adding one is the fix). |
| x402-list | Listing nanotab-gateway exists (2026-10-27); update + domain verified 2026-12-30, manual review pending per runbook. Not publicly readable headlessly today (SSR/API probes 404). |
| Pay.sh | BLOCKED: public path is a PR to solana-foundation/pay-skills; local catalog check blocks Base (zero Solana-compatible gates). Needs a Solana-compatible gate. |
| Ampersend discover | BLOCKED: no public submit form/API; catalog sourced from CDP/Agentic Market — indexing (done) is the path in. Outreach via Telegram/X only. |

## (e) Target list

- x402 agent builders (pay-per-fetch in agent loops; MCP users of
  `nanotab_pay`) — highest fit: they already hold a funded Base wallet.
- MCP server users / Smithery + MCP Registry browsers searching
  "paywall", "402", "micropayments".
- Sellers with paywalled docs/datasets who want a link + per-read USDC
  without accounts or checkout embeds.
- Agentic Market / x402scan browsers looking for a $0.01 first paid call
  to test exact-signing flows.
