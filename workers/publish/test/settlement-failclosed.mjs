// Settlement fail-closed integration test (2026-12-29 fix).
//
// FAIL-CLOSED REGRESSION COVERAGE: a validly signed X-Payment proof with NO
// txHash must get 402 settlement_required (no content, no counter) — it must
// never again serve content via the old "authorized-logged" path. Settled
// proofs (fabricated receipts from a LOCAL fake RPC stub — no real funds,
// no mainnet RPC) must serve content exactly once; replays must 402.
//
// Run:
//   1. cd workers/publish
//      echo 'BASE_RPC_URL=http://127.0.0.1:19545' > .dev.vars
//      npx wrangler dev --port 8788        (leave running; delete .dev.vars after)
//   2. npm run test:settlement           (this file; PUBLISH_URL env overrides the base URL)
//
// The stub below serves eth_getTransactionReceipt for hashes this process
// registers, with exact USDC Transfer logs payer→merchant/fee. It exists
// ONLY to exercise the worker's verification logic locally.
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import {
  ERC20_TRANSFER_TOPIC,
  USDC_BASE_MAINNET,
  splitPaymentMessage,
} from '../../../packages/x402-verify/src/pure.ts';

const PUB = process.env.PUBLISH_URL || 'http://localhost:8788';
const STUB_PORT = 19545;
const MERCHANT = '0xc47b6d6a4137373ab169aeeedb95971d4939ef0b'; // DemoSample merchant == fee recipient (protocol wallet)
const FEE_TO = MERCHANT;
const PRICE_CENTS = '5';
const GROSS = 50000n, FEE = 1000n, NET = 49000n; // $0.05 @ 200bps
const DEEP_MARKER = 'Season ticket loans'; // deep in DEMO_BODY, never in the free abstract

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

// --- fake JSON-RPC stub (local logic test only; fabricated receipts) ---
const receipts = new Map();
const stub = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let out = { jsonrpc: '2.0', id: 1, result: null };
    try {
      const j = JSON.parse(body || '{}');
      if (j.method === 'eth_getTransactionReceipt') {
        out.result = receipts.get(String(j.params?.[0] ?? '').toLowerCase()) ?? null;
      }
      out.id = j.id ?? 1;
    } catch { /* keep null result */ }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(out));
  });
});
await new Promise((r) => stub.listen(STUB_PORT, '127.0.0.1', r));

const buyer = privateKeyToAccount(generatePrivateKey());
const other = privateKeyToAccount(generatePrivateKey());
const split = { feeTo: FEE_TO, feeAmount: FEE.toString(), merchantAmount: NET.toString() };
const signature = await buyer.signMessage({
  message: splitPaymentMessage({ to: MERCHANT, amount: PRICE_CENTS, asset: USDC_BASE_MAINNET, feeTo: FEE_TO, feeAmount: split.feeAmount, merchantAmount: split.merchantAmount }),
});
const baseProof = { amount: PRICE_CENTS, to: MERCHANT, asset: USDC_BASE_MAINNET, network: 'base', signature, from: buyer.address, split };
const pay = (proof) => fetch(`${PUB}/r/DemoSample`, {
  headers: { 'X-Payment': Buffer.from(JSON.stringify(proof)).toString('base64'), accept: 'application/json' },
});
const stats = async () => (await (await fetch(`${PUB}/stats`)).json()).total_paid_calls;
const expectStats = async (want, label) => {
  for (let i = 0; i < 10; i++) {
    if ((await stats()) === want) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  check(`stats ${label} (want ${want})`, false, `got ${await stats()}`);
  return false;
};

let r, body, s0;
try {
  s0 = await stats();
  check('stats readable', typeof s0 === 'number', `total_paid_calls=${s0}`);

  // 1. Signed-only (valid signature + split, NO txHash) → 402, no content, no counter.
  r = await pay({ ...baseProof });
  body = await r.text();
  check('signed-only → 402 settlement_required', r.status === 402 && body.includes('settlement_required'), `status=${r.status}`);
  check('signed-only → paid body NOT served', !body.includes(DEEP_MARKER));
  // Payment-Required is standard base64-encoded JSON (x402 v2): decode first.
  let settleHdr = '';
  try { settleHdr = Buffer.from(r.headers.get('Payment-Required') || '', 'base64').toString('utf8'); } catch { settleHdr = ''; }
  check('signed-only → base64 Payment-Required header mirrors body', settleHdr.includes('settlement_required'));
  check('signed-only → counter unchanged', await expectStats(s0, 'after signed-only'));

  // 2. Missing `from` → 402 (signature unchecked path is gone).
  r = await pay({ ...baseProof, from: undefined });
  body = await r.text();
  check('missing-from → 402 missing payer', r.status === 402 && body.includes('missing payer'), `status=${r.status} body=${body.slice(0, 100)}`);
  check('missing-from → counter unchanged', await expectStats(s0, 'after missing-from'));

  // 3. Two-tx legs from the WRONG sender → 402, no counter.
  const hWrong1 = hex32(), hWrong2 = hex32();
  receipts.set(hWrong1, makeReceipt(hWrong1, other.address, [transferLog(hWrong1, other.address, MERCHANT, NET)]));
  receipts.set(hWrong2, makeReceipt(hWrong2, other.address, [transferLog(hWrong2, other.address, FEE_TO, FEE)]));
  r = await pay({ ...baseProof, txHash: hWrong1, feeTxHash: hWrong2 });
  body = await r.text();
  check('wrong-sender legs → 402', r.status === 402 && !body.includes(DEEP_MARKER), `status=${r.status} body=${body.slice(0, 140)}`);
  check('wrong-sender → counter unchanged', await expectStats(s0, 'after wrong-sender'));

  // 4. Overpaid merchant leg (exactness) → 402.
  const hOver1 = hex32(), hOver2 = hex32();
  receipts.set(hOver1, makeReceipt(hOver1, buyer.address, [transferLog(hOver1, buyer.address, MERCHANT, NET + 1n)]));
  receipts.set(hOver2, makeReceipt(hOver2, buyer.address, [transferLog(hOver2, buyer.address, FEE_TO, FEE)]));
  r = await pay({ ...baseProof, txHash: hOver1, feeTxHash: hOver2 });
  body = await r.text();
  check('overpay leg (not exact) → 402', r.status === 402 && !body.includes(DEEP_MARKER), `status=${r.status} body=${body.slice(0, 140)}`);
  check('overpay → counter unchanged', await expectStats(s0, 'after overpay'));

  // 5. Settled two-tx path → 200 content, counter +1.
  const h1 = hex32(), h2 = hex32();
  receipts.set(h1, makeReceipt(h1, buyer.address, [transferLog(h1, buyer.address, MERCHANT, NET)]));
  receipts.set(h2, makeReceipt(h2, buyer.address, [transferLog(h2, buyer.address, FEE_TO, FEE)]));
  const settledTwoTx = { ...baseProof, txHash: h1, feeTxHash: h2 };
  r = await pay(settledTwoTx);
  body = await r.text();
  check('settled two-tx → 200 content', r.status === 200 && body.includes(DEEP_MARKER), `status=${r.status}`);
  check('settled two-tx → x-nanotab settled-onchain', r.headers.get('x-nanotab') === 'settled-onchain');
  check('settled two-tx → counter +1', await expectStats(s0 + 1, 'after settled two-tx'));

  // 6. Replay same two-tx proof → 402 already_settled, no double count/content.
  r = await pay(settledTwoTx);
  body = await r.text();
  check('replay two-tx → 402 already_settled', r.status === 402 && body.includes('already_settled') && !body.includes(DEEP_MARKER), `status=${r.status} body=${body.slice(0, 140)}`);
  check('replay two-tx → counter unchanged', await expectStats(s0 + 1, 'after replay'));

  // 7. Settled single-tx path (verifyBuyerTx; both legs in one receipt) → 200, counter +1.
  const h3 = hex32();
  receipts.set(h3, makeReceipt(h3, buyer.address, [
    transferLog(h3, buyer.address, MERCHANT, NET),
    transferLog(h3, buyer.address, FEE_TO, FEE),
  ]));
  const settledOneTx = { ...baseProof, txHash: h3 };
  r = await pay(settledOneTx);
  body = await r.text();
  check('settled single-tx → 200 content', r.status === 200 && body.includes(DEEP_MARKER), `status=${r.status} body=${body.slice(0, 160)}`);
  check('settled single-tx → counter +1', await expectStats(s0 + 2, 'after settled single-tx'));

  // 8. Replay single-tx → 402 already_settled.
  r = await pay(settledOneTx);
  body = await r.text();
  check('replay single-tx → 402 already_settled', r.status === 402 && body.includes('already_settled') && !body.includes(DEEP_MARKER), `status=${r.status}`);
  check('replay single-tx → counter unchanged', await expectStats(s0 + 2, 'after single-tx replay'));
} catch (e) {
  check('integration run completed', false, e.message);
} finally {
  stub.close();
}

console.log(`\n${fail ? 'FAILURES' : 'ALL PASS'} (${fail} failures)`);
process.exit(fail ? 1 : 0);
