// Gateway settlement fail-closed integration test (2026-12-29 fix).
//
// FAIL-CLOSED REGRESSION COVERAGE: signed-only X-Payment (no txHash) must
// get 402 settlement_required with NO proxy to origin and NO stats increment
// (the old authorized-logged / SETTLER_KEY paths served anyway). A fabricated
// settled tx (LOCAL fake RPC stub — no real funds) proxies exactly once;
// replay 402s. Also proves NANOTAB_STATS KV persistence via /stats.
//
// Run:
//   1. cd workers/gateway
//      printf 'ORIGIN_URL=http://127.0.0.1:19546\nBASE_RPC_URL=http://127.0.0.1:19545\n' > .dev.vars
//      npx wrangler dev --port 8787        (leave running; delete .dev.vars after)
//   2. npm run test:settlement
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import {
  ERC20_TRANSFER_TOPIC,
  USDC_BASE_MAINNET,
  splitPaymentMessage,
} from '../../../packages/x402-verify/src/pure.ts';

const GW = process.env.GW_URL || 'http://localhost:8787';
const RPC_PORT = 19545;
const ORIGIN_PORT = 19546;
// wrangler.toml vars: PRICE_USD_CENTS=5, MERCHANT_WALLET=protocol, feeTo=protocol (same address)
const MERCHANT = '0xc47b6d6a4137373ab169aeeedb95971d4939ef0b';
const FEE_TO = MERCHANT;
const PRICE_CENTS = '5';
const GROSS = 50000n, FEE = 1000n, NET = 49000n; // $0.05 @ 200bps

let fail = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? 'PASS' : 'FAIL'} ${name} ${extra}`); if (!cond) fail++; };

const padTopic = (a) => '0x' + a.toLowerCase().replace(/^0x/, '').padStart(64, '0');
const hex32 = () => '0x' + randomBytes(32).toString('hex');
const transferLog = (txHash, from, to, amount) => ({
  address: USDC_BASE_MAINNET,
  topics: [ERC20_TRANSFER_TOPIC, padTopic(from), padTopic(to)],
  data: '0x' + BigInt(amount).toString(16).padStart(64, '0'),
  blockHash: '0x' + 'ab'.repeat(32), blockNumber: '0x10',
  transactionHash: txHash, transactionIndex: '0x0', logIndex: '0x0', removed: false,
});
const makeReceipt = (txHash, from, logs) => ({
  transactionHash: txHash, transactionIndex: '0x0',
  blockHash: '0x' + 'ab'.repeat(32), blockNumber: '0x10',
  from, to: USDC_BASE_MAINNET,
  cumulativeGasUsed: '0x5208', gasUsed: '0x5208', gasPrice: '0x3b9aca00',
  contractAddress: null, logs, logsBloom: '0x' + '00'.repeat(256),
  status: '0x1', effectiveGasPrice: '0x3b9aca00', type: '0x2',
});

const receipts = new Map();
const rpcStub = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let out = { jsonrpc: '2.0', id: 1, result: null };
    try {
      const j = JSON.parse(body || '{}');
      if (j.method === 'eth_getTransactionReceipt') out.result = receipts.get(String(j.params?.[0] ?? '').toLowerCase()) ?? null;
      out.id = j.id ?? 1;
    } catch { /* keep null */ }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(out));
  });
});
let originHits = 0;
const origin = createServer((req, res) => {
  originHits++;
  if (req.url.includes('missing')) {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found', path: req.url }));
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ok: true, path: req.url }));
});
await new Promise((r) => rpcStub.listen(RPC_PORT, '127.0.0.1', r));
await new Promise((r) => origin.listen(ORIGIN_PORT, '127.0.0.1', r));

const buyer = privateKeyToAccount(generatePrivateKey());
const split = { feeTo: FEE_TO, feeAmount: FEE.toString(), merchantAmount: NET.toString() };
const signature = await buyer.signMessage({
  message: splitPaymentMessage({ to: MERCHANT, amount: PRICE_CENTS, asset: USDC_BASE_MAINNET, feeTo: FEE_TO, feeAmount: split.feeAmount, merchantAmount: split.merchantAmount }),
});
const baseProof = { amount: PRICE_CENTS, to: MERCHANT, asset: USDC_BASE_MAINNET, network: 'base', signature, from: buyer.address, split };
const pay = (proof, path = '/hello') => fetch(`${GW}${path}`, {
  headers: { 'X-Payment': Buffer.from(JSON.stringify(proof)).toString('base64') },
});
// Cache-bust /stats (gateway caches /stats responses for 60s by URL).
const stats = async () => (await (await fetch(`${GW}/stats?t=${Date.now()}-${Math.random()}`)).json()).total_paid_calls;
const expectStats = async (want, label) => {
  for (let i = 0; i < 12; i++) {
    if ((await stats()) === want) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  check(`stats ${label} (want ${want})`, false, `got ${await stats()}`);
  return false;
};

let r, body, s0;
try {
  s0 = await stats();
  check('stats readable (KV bound)', typeof s0 === 'number', `total_paid_calls=${s0}`);

  // 1. No header → 402 challenge + Payment-Required mirror + EIP-712 extra; origin untouched.
  r = await fetch(`${GW}/hello`);
  body = await r.text();
  let parsed = {};
  // Payment-Required is base64-encoded JSON (x402 v2): decode before asserting.
  try { parsed = JSON.parse(Buffer.from(r.headers.get('Payment-Required') || '', 'base64').toString('utf8')); } catch {}
  check('no header → 402 + Payment-Required header w/ USDC name/version',
    r.status === 402 && parsed.accepts?.[0]?.extra?.name === 'USD Coin' && parsed.accepts[0].extra.version === '2',
    `status=${r.status}`);
  check('no header → origin not hit', originHits === 0);

  // 2. Signed-only → 402 settlement_required, NO proxy, NO stats.
  r = await pay({ ...baseProof });
  body = await r.text();
  check('signed-only → 402 settlement_required', r.status === 402 && body.includes('settlement_required'), `status=${r.status}`);
  check('signed-only → origin not hit', originHits === 0);
  check('signed-only → stats unchanged', await expectStats(s0, 'after signed-only'));

  // 3. Missing from → 402 missing payer, origin untouched.
  r = await pay({ ...baseProof, from: undefined });
  body = await r.text();
  check('missing-from → 402 missing payer', r.status === 402 && body.includes('missing payer'), `status=${r.status}`);
  check('missing-from → origin not hit', originHits === 0);

  // 4. Settled txHash (fabricated receipt, both legs) → proxied 200, stats +1.
  const h = hex32();
  receipts.set(h, makeReceipt(h, buyer.address, [
    transferLog(h, buyer.address, MERCHANT, NET),
    transferLog(h, buyer.address, FEE_TO, FEE),
  ]));
  const settled = { ...baseProof, txHash: h };
  // 4a. Settled proof to origin 404 → 404 proxied, stats unchanged, tx NOT burned (retryable).
  r = await pay(settled, '/missing');
  body = await r.text();
  check('settled→404 origin → 404 proxied, delivered=false', r.status === 404 && r.headers.get('x-nanotab') === 'delivered=false', `status=${r.status} body=${body.slice(0, 120)}`);
  check('settled→404 → origin hit once', originHits === 1);
  check('settled→404 → stats unchanged (not counted)', await expectStats(s0, 'after settled→404'));
  // 4b. Same tx to 200 path → 200, stats+1 (proves tx was not burned on 404).
  r = await pay(settled);
  body = await r.text();
  check('settled retry→200 proxied origin body', r.status === 200 && body.includes('"ok":true'), `status=${r.status} body=${body.slice(0, 120)}`);
  check('settled → x-nanotab settled-onchain', r.headers.get('x-nanotab') === 'settled-onchain');
  check('settled → origin hit twice (404+200)', originHits === 2);
  check('settled → stats +1 (KV persists)', await expectStats(s0 + 1, 'after settled'));

  // 5. Replay → 402 already_settled, no second proxy, no double count.
  r = await pay(settled);
  body = await r.text();
  check('replay → 402 already_settled', r.status === 402 && body.includes('already_settled'), `status=${r.status} body=${body.slice(0, 140)}`);
  check('replay → origin still hit twice', originHits === 2);
  check('replay → stats unchanged', await expectStats(s0 + 1, 'after replay'));
} catch (e) {
  check('integration run completed', false, e.message);
} finally {
  rpcStub.close();
  origin.close();
}

console.log(`\n${fail ? 'FAILURES' : 'ALL PASS'} (${fail} failures)`);
process.exit(fail ? 1 : 0);
