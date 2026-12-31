// Smoke test: `node test/smoke.mjs` (npm test).
//
// Two layers:
//  A. OFFLINE unit tests (always run): exercise the shared @nanotab/x402-verify
//     module directly — per-listing price/wallet overrides, fee-split exactness,
//     and negative cases. No server or RPC needed.
//  B. LIVE gateway tests (run only when a gateway answers at GW_URL): the
//     original origin + `wrangler dev --port 8787` integration checks.
//     Skipped gracefully when no server is up.
//
// MAINNET: proofs are real EIP-191 signatures over the canonical payment message.
// Set NANOTAB_TEST_KEY to a throwaway dev key to generate valid sigs locally
// (NEVER a funded mainnet key). Without it, only the 402-reject paths are tested.
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import {
  ERC20_TRANSFER_TOPIC,
  NANOTAB_NETWORK_CAIP2,
  NANOTAB_PROTOCOL_WALLET,
  PROTOCOL_MIN_FEE_UNITS,
  USDC_BASE_MAINNET,
  centsToUnits,
  feeRecipientFor,
  splitFee,
  verifyBuyerTx,
  verifyFeeSplit,
  verifyPayment,
} from '../../../packages/x402-verify/src/index.ts';

const GW = process.env.GW_URL || 'http://localhost:8787';
const WALLET = process.env.MERCHANT_WALLET || '0xMERCHANT00000000000000000000000000000001';
const USDC = '0x833589fCD6eDb6E08f4C7c32D4F71B54bda02913';

const j = async (r) => ({ status: r.status, body: await r.text() });
let fail = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? 'PASS' : 'FAIL'} ${name} ${extra}`); if (!cond) fail++; };

// ================= A. OFFLINE verify-module tests (always run) =================
// Env defaults (gateway-style) vs a per-listing override (publish-style:
// price + wallet come from the KV record, not env).
const ENV_PRICE = '2';
const ENV_WALLET = '0xAAAA0000000000000000000000000000000000AA';
const LISTING_PRICE = '7';
const LISTING_WALLET = '0xb157000000000000000000000000000000000001';
const FEE = process.env.FEE_WALLET || NANOTAB_PROTOCOL_WALLET;
const FEE_BPS = 200;

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const mkProof = (over = {}, splitOver) => ({
  amount: LISTING_PRICE, to: LISTING_WALLET, asset: USDC, network: 'base',
  from: '0xBUYER000000000000000000000000000000000001',
  signature: '0xSIG',
  split: { feeTo: FEE, feeAmount: '1400', merchantAmount: '68600' }, // 7¢ @200bps
  ...over,
  ...(splitOver === null ? {} : splitOver ? { split: { feeTo: FEE, feeAmount: '1400', merchantAmount: '68600', ...splitOver } } : {}),
});
const threw = async (fn, re) => {
  try { await fn(); return false; }
  catch (e) { return re ? re.test(e.message) : true; }
};

// --- A1. Per-listing price/wallet override ---
{
  const header = b64(mkProof());
  let proof;
  try {
    proof = verifyPayment(header, LISTING_WALLET, LISTING_PRICE);
    check('override: listing price+wallet verify ok', proof.to === LISTING_WALLET && proof.amount === LISTING_PRICE);
  } catch (e) { check('override: listing price+wallet verify ok', false, e.message); }
  try {
    const r = verifyFeeSplit(proof, LISTING_PRICE, FEE_BPS, FEE);
    check('override: listing fee-split exact (fee 1400, net 68600)',
      r.feeUnits === 1400n && r.netUnits === 68600n && r.feeTo === FEE);
  } catch (e) { check('override: listing fee-split exact (fee 1400, net 68600)', false, e.message); }
  check('override: env-default wallet rejects listing proof',
    await threw(() => verifyPayment(header, ENV_WALLET, LISTING_PRICE), /wrong merchant/));
  check('override: env-default price rejects listing split',
    await threw(() => verifyFeeSplit(proof, ENV_PRICE, FEE_BPS, FEE), /wrong/));
}

// --- A2. Fee-split exactness ---
{
  check('feemath: centsToUnits(5) = 50000', centsToUnits('5') === 50000n);
  check('feemath: centsToUnits(1) = 10000', centsToUnits('1') === 10000n);
  const s5 = splitFee('5', 200);
  check('feemath: 5c @200bps → fee 1000, net 49000', s5.feeUnits === 1000n && s5.netUnits === 49000n);
  const s1 = splitFee('1', 200);
  check('feemath: 1c @200bps → fee 200, net 9800', s1.feeUnits === 200n && s1.netUnits === 9800n);
  check('feemath: feeRecipient default = protocol wallet', feeRecipientFor() === NANOTAB_PROTOCOL_WALLET);
  check('feemath: feeRecipient honors FEE_WALLET', feeRecipientFor(FEE) === FEE);
  check('consts: USDC + eip155:8453', USDC_BASE_MAINNET === USDC && NANOTAB_NETWORK_CAIP2 === 'eip155:8453');
  // Full split round-trip at env-default price (gateway path shape).
  const p = verifyPayment(b64(mkProof({ amount: ENV_PRICE, to: ENV_WALLET },
    { feeAmount: '400', merchantAmount: '19600' })), ENV_WALLET, ENV_PRICE);
  const r = verifyFeeSplit(p, ENV_PRICE, FEE_BPS, FEE);
  check('feemath: 2c split round-trip (fee 400, net 19600)', r.feeUnits === 400n && r.netUnits === 19600n);
}

// --- A3. Negative cases (wrong amounts rejected) ---
{
  const good = mkProof();
  check('neg: fee off-by-one rejected',
    await threw(() => verifyFeeSplit({ ...good, split: { ...good.split, feeAmount: '1401' } }, LISTING_PRICE, FEE_BPS, FEE), /fee amount wrong/));
  check('neg: net off-by-one rejected',
    await threw(() => verifyFeeSplit({ ...good, split: { ...good.split, merchantAmount: '68601' } }, LISTING_PRICE, FEE_BPS, FEE), /merchant net wrong/));
  check('neg: missing split rejected',
    await threw(() => verifyFeeSplit({ ...good, split: undefined }, LISTING_PRICE, FEE_BPS, FEE), /fee split missing/));
  check('neg: wrong feeTo rejected',
    await threw(() => verifyFeeSplit({ ...good, split: { ...good.split, feeTo: LISTING_WALLET } }, LISTING_PRICE, FEE_BPS, FEE), /wrong wallet/));
  check('neg: underpay rejected',
    await threw(() => verifyPayment(b64(mkProof({ amount: '1' })), LISTING_WALLET, LISTING_PRICE), /too low/));
  check('neg: wrong asset rejected',
    await threw(() => verifyPayment(b64(mkProof({ asset: '0xWRONG' })), LISTING_WALLET, LISTING_PRICE), /unsupported asset/));
  check('neg: wrong network rejected',
    await threw(() => verifyPayment(b64(mkProof({ network: 'ethereum' })), LISTING_WALLET, LISTING_PRICE), /wrong network/));
  check('neg: malformed header rejected',
    await threw(() => verifyPayment('!!!notbase64', LISTING_WALLET, LISTING_PRICE), /malformed/));
  check('neg: buyer-tx bad hash format rejected (no RPC touched)',
    await threw(() => verifyBuyerTx({ merchantWallet: LISTING_WALLET, feeTo: FEE, feeBps: FEE_BPS, txHash: '0x1234', amountCents: LISTING_PRICE }), /invalid txHash/));
}

// --- A4. verifyBuyerTx with 1¢-minimum legs (local fake RPC stub) ---
{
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
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  const rpcUrl = `http://127.0.0.1:${stub.address().port}`;
  try {
    const payer = privateKeyToAccount(generatePrivateKey()).address;
    // $0.10 stamped: min legs net 90000 / fee 10000 accepted with minFeeUnits.
    const hMin = hex32();
    receipts.set(hMin, makeReceipt(hMin, payer, [
      transferLog(hMin, payer, LISTING_WALLET, 90000n),
      transferLog(hMin, payer, FEE, 10000n),
    ]));
    const vMin = await verifyBuyerTx({
      rpcUrl, merchantWallet: LISTING_WALLET, feeTo: FEE, feeBps: 200,
      minFeeUnits: PROTOCOL_MIN_FEE_UNITS, txHash: hMin, amountCents: '10',
    });
    check('minfee-tx: $0.10 min legs accepted', vMin.payer.toLowerCase() === payer.toLowerCase());
    // Pure-2% legs at $0.10 rejected when the minimum applies…
    const hPure = hex32();
    receipts.set(hPure, makeReceipt(hPure, payer, [
      transferLog(hPure, payer, LISTING_WALLET, 98000n),
      transferLog(hPure, payer, FEE, 2000n),
    ]));
    check('minfee-tx: $0.10 pure-2% legs rejected under min',
      await threw(() => verifyBuyerTx({
        rpcUrl, merchantWallet: LISTING_WALLET, feeTo: FEE, feeBps: 200,
        minFeeUnits: PROTOCOL_MIN_FEE_UNITS, txHash: hPure, amountCents: '10',
      }), /fee-split legs not found/));
    // …and the same pure legs accepted with min=0 (founding/gateway shape).
    const vPure = await verifyBuyerTx({
      rpcUrl, merchantWallet: LISTING_WALLET, feeTo: FEE, feeBps: 200,
      txHash: hPure, amountCents: '10',
    });
    check('minfee-tx: $0.10 pure legs accepted with min=0 (default)', vPure.payer.toLowerCase() === payer.toLowerCase());
    // Gateway regression: $0.05 @200bps min=0 → fee 1000 / net 49000.
    const hGw = hex32();
    receipts.set(hGw, makeReceipt(hGw, payer, [
      transferLog(hGw, payer, LISTING_WALLET, 49000n),
      transferLog(hGw, payer, FEE, 1000n),
    ]));
    const vGw = await verifyBuyerTx({
      rpcUrl, merchantWallet: LISTING_WALLET, feeTo: FEE, txHash: hGw, amountCents: '5',
    });
    check('minfee-tx: gateway $0.05 default-min legs accepted', vGw.payer.toLowerCase() === payer.toLowerCase());
  } finally {
    stub.close();
  }
}

// ================= B. LIVE gateway tests (only when GW_URL answers) =================
let live = false;
try {
  await fetch(`${GW}/stats`);
  live = true;
} catch {
  console.log(`SKIP live-gateway cases (no server at ${GW}; start origin + \`wrangler dev --port 8787\`)`);
}

if (live) {
  const devKey = process.env.NANOTAB_TEST_KEY;
  let from = '0xBUYER000000000000000000000000000000000001';
  let signFn = async (_msg) => '0xBAD';
  if (devKey) {
    const acct = privateKeyToAccount(devKey);
    from = acct.address;
    signFn = (msg) => acct.signMessage({ message: msg });
  }
  const msg = (to, amount, asset) => `nanotab-x402|network=base|to=${to}|amountCents=${amount}|asset=${asset}`;
  const pay = async (over = {}) => {
    const p = { amount: '2', to: WALLET, asset: USDC, network: 'base', from, ...over };
    if (!p.signature) p.signature = await signFn(msg(p.to, p.amount, p.asset));
    return Buffer.from(JSON.stringify(p)).toString('base64');
  };

  let r = await fetch(`${GW}/keyword/solar`);
  let t = await j(r);
  check('no-header → 402', r.status === 402, t.body.slice(0, 100));
  try {
    const s = JSON.parse(t.body);
    check('402 schema (v2 + resource, eip155:8453, amount, USDC contract)',
      s.x402Version === 2 && !!s.resource?.url && !!s.resource?.description &&
      s.accepts?.[0]?.scheme === 'exact' &&
      s.accepts[0].network === 'eip155:8453' && s.accepts[0].asset === USDC &&
      typeof s.accepts[0].amount === 'string' &&
      typeof s.accepts[0].maxTimeoutSeconds === 'number');
  } catch { check('402 schema JSON', false); }

  r = await fetch(`${GW}/keyword/solar`, { headers: { 'X-Payment': '!!!notbase64' } });
  check('bad-header → 402', r.status === 402);

  r = await fetch(`${GW}/keyword/solar`, { headers: { 'X-Payment': await pay({ amount: '1' }) } });
  check('underpay → 402', r.status === 402);

  r = await fetch(`${GW}/keyword/solar`, { headers: { 'X-Payment': await pay({ asset: '0xWRONG' }) } });
  check('wrong-asset → 402', r.status === 402);

  if (devKey) {
    r = await fetch(`${GW}/keyword/solar`, { headers: { 'X-Payment': await pay() } });
    t = await j(r);
    check('valid-signed-payment → 200 proxied', r.status === 200, t.body.slice(0, 80));
  } else {
    console.log('SKIP valid-signed-payment (set NANOTAB_TEST_KEY to a throwaway dev key)');
  }

  // --- Atomic fee-split cases (run only when GW has FEE_WALLET set + NANOTAB_TEST_KEY) ---
  if (devKey && process.env.FEE_WALLET) {
    const FEEW = process.env.FEE_WALLET;
    const leg = (to, amount, asset, split) =>
      `nanotab-x402|network=base|to=${to}|amountCents=${amount}|asset=${asset}|feeTo=${split.feeTo}|fee=${split.feeAmount}|net=${split.merchantAmount}`;
    const paySplit = async (split) => {
      const p = { amount: '2', to: WALLET, asset: USDC, network: 'base', from, split };
      p.signature = await signFn(leg(p.to, p.amount, p.asset, split));
      return Buffer.from(JSON.stringify(p)).toString('base64');
    };
    r = await fetch(`${GW}/keyword/solar`, { headers: { 'X-Payment': await paySplit({ feeTo: FEEW, feeAmount: '400', merchantAmount: '19600' }) } });
    check('split-valid → passes verify (non-402)', r.status !== 402, `status=${r.status}`);
    r = await fetch(`${GW}/keyword/solar`, { headers: { 'X-Payment': await pay() } });
    check('split-missing → 402', r.status === 402, (await r.text()).slice(0, 90));
    r = await fetch(`${GW}/keyword/solar`, { headers: { 'X-Payment': await paySplit({ feeTo: FEEW, feeAmount: '50', merchantAmount: '19950' }) } });
    check('split-wrong-fee → 402', r.status === 402, (await r.text()).slice(0, 90));
  } else {
    console.log('SKIP fee-split cases (need NANOTAB_TEST_KEY + FEE_WALLET env)');
  }

  // --- Listing-readiness: free discovery + price ($0.05 = 50000 units) ---
  r = await fetch(`${GW}/.well-known/x402`);
  t = await j(r);
  try {
    const s = JSON.parse(t.body);
    check('well-known → 200 + accepts', r.status === 200 && Array.isArray(s.accepts));
    check('well-known bazaar inputSchema', !!s.accepts?.[0]?.bazaar?.inputSchema);
  } catch { check('well-known JSON', false); }

  r = await fetch(`${GW}/openapi.json`);
  t = await j(r);
  try {
    const s = JSON.parse(t.body);
    check('openapi → 200, 3.0.0, paths / + /stats, components',
      r.status === 200 && s.openapi === '3.0.0' && !!s.paths?.['/'] && !!s.paths?.['/stats'] && !!s.components);
  } catch { check('openapi JSON', false); }

  r = await fetch(`${GW}/stats`);
  check('stats → 200', r.status === 200);
}

process.exit(fail ? 1 : 0);
