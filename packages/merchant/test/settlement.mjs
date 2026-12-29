// Fail-closed settlement test for nanotabCharge — run: npm test
// (node >= 22.18 type-stripping imports ../src/index.ts directly; the only
// express import there is `import type`, erased at runtime).
// A LOCAL fake JSON-RPC stub returns fabricated receipts (no real funds).
import { createServer } from 'node:http';
import { nanotabCharge, NANOTAB_PROTOCOL_WALLET, USDC_BASE } from '../src/index.ts';

const MERCHANT = '0x2222222222222222222222222222222222222222';
const BUYER = '0x3333333333333333333333333333333333333333';
const OTHER = '0x4444444444444444444444444444444444444444';
const TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
// price $0.05 → gross 50000 units; 10bps fee = 50; net = 49950
const pad = (a) => '0x' + a.toLowerCase().replace(/^0x/, '').padStart(64, '0');
const log = (from, to, amt) => ({
  address: USDC_BASE, topics: [TOPIC, pad(from), pad(to)],
  data: '0x' + BigInt(amt).toString(16).padStart(64, '0'),
});
const receipts = new Map();
const H1 = '0x' + '11'.repeat(32), H2 = '0x' + '22'.repeat(32), H3 = '0x' + '33'.repeat(32), H4 = '0x' + '44'.repeat(32);
receipts.set(H1, { status: '0x1', logs: [log(BUYER, MERCHANT, 49950)] });
receipts.set(H2, { status: '0x1', logs: [log(BUYER, NANOTAB_PROTOCOL_WALLET, 50)] });
receipts.set(H3, { status: '0x1', logs: [log(OTHER, MERCHANT, 49950)] });
receipts.set(H4, { status: '0x1', logs: [log(OTHER, NANOTAB_PROTOCOL_WALLET, 50)] });

const stub = createServer((req, res) => {
  let b = '';
  req.on('data', (c) => (b += c));
  req.on('end', () => {
    let result = null;
    try { const j = JSON.parse(b); result = receipts.get(String(j.params?.[0] ?? '').toLowerCase()) ?? null; } catch {}
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result }));
  });
});
await new Promise((r) => stub.listen(0, '127.0.0.1', r));
const rpcUrl = `http://127.0.0.1:${stub.address().port}`;

let fail = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? 'PASS' : 'FAIL'} ${name} ${extra}`); if (!cond) fail++; };

function mockReqRes(header) {
  const req = {
    header: (n) => (n.toLowerCase() === 'x-payment' ? header : undefined),
    get: () => '',
    protocol: 'http', originalUrl: '/paid',
  };
  const res = {
    code: null, body: null, headers: {},
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    status(c) { this.code = c; return this; },
    json(b) { this.body = b; return this; },
  };
  return { req, res };
}
const invoke = async (mw, header) => {
  const { req, res } = mockReqRes(header);
  let nextCalled = false;
  await mw(req, res, () => { nextCalled = true; });
  return { res, nextCalled };
};
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const mw = nanotabCharge({ price: 0.05, wallet: MERCHANT, rpcUrl });
const split = { feeTo: NANOTAB_PROTOCOL_WALLET, feeAmount: '50', merchantAmount: '49950' };
const proof = (over) => b64({ amount: '5', to: MERCHANT, asset: USDC_BASE, network: 'base', signature: '0xsig', from: BUYER, split, ...over });

try {
  // No header → 402 + Payment-Required mirror + USDC EIP-712 extra.
  let { res, nextCalled } = await invoke(mw, undefined);
  check('no header → 402, no next', res.code === 402 && !nextCalled);
  check('no header → Payment-Required header + extra name/version',
    (res.headers['payment-required'] || '').includes('USD Coin') && res.body.accepts[0].extra.version === '2');

  // Signed-only (structural pass, no txHash) → FAIL CLOSED 402 settlement_required.
  ({ res, nextCalled } = await invoke(mw, proof({})));
  check('signed-only → 402 settlement_required, no next',
    res.code === 402 && res.body.code === 'settlement_required' && !nextCalled, JSON.stringify(res.body).slice(0, 120));

  // Missing from → 402.
  ({ res, nextCalled } = await invoke(mw, proof({ from: undefined })));
  check('missing-from → 402, no next', res.code === 402 && !nextCalled);

  // Settled two-tx (exact legs from buyer) → next().
  ({ res, nextCalled } = await invoke(mw, proof({ txHash: H1, feeTxHash: H2 })));
  check('settled two-tx → next()', nextCalled && res.code === null, JSON.stringify(res.body)?.slice(0, 120));

  // Replay same settled proof → 402 already_settled, no next (in-process burn).
  ({ res, nextCalled } = await invoke(mw, proof({ txHash: H1, feeTxHash: H2 })));
  check('replay settled → 402 already_settled, no next',
    res.code === 402 && res.body.code === 'already_settled' && !nextCalled, JSON.stringify(res.body)?.slice(0, 140));

  // Legs from a different sender than proof.from → 402, no next.
  ({ res, nextCalled } = await invoke(mw, proof({ txHash: H3, feeTxHash: H4 })));
  check('wrong-sender legs → 402, no next', res.code === 402 && !nextCalled, JSON.stringify(res.body).slice(0, 140));
} finally {
  stub.close();
}

console.log(`\n${fail ? 'FAILURES' : 'ALL PASS'} (${fail} failures)`);
process.exit(fail ? 1 : 0);
