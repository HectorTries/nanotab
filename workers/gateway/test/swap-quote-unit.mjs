// Swap quote route unit tests — run WITHOUT network or funds:
//   npm run test:swap   (node test/swap-quote-unit.mjs)
// Imports the gateway worker directly (node type stripping), stubs global
// fetch: CDP facilitator (api.cdp.coinbase.com) counters vs SideShift
// (sideshift.ai) capture. Fake keys only — no real SideShift/CDP secrets.
import worker from '../src/index.ts';

const MERCHANT = '0xc47b6d6a4137373ab169aeeedb95971d4939ef0b';
const BUYER = '0x492100000000000000000000000000000000bd89';
const BTC_ADDR = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4'; // 42-char bc1q example
const LEGACY_1 = '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa'; // legacy P2PKH example (shape only)
const LEGACY_3 = '3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy'; // legacy P2SH example (shape only)
const DEPOSIT_BTC = 'bc1q' + 'z'.repeat(38);
const SETTLE_EVM = '0x' + '3'.repeat(40);
const AFFILIATE = 'TESTAFF123';

// Throwaway Ed25519 seed||pub (64B) so the CDP facilitator JWT can sign.
const kp = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
const spki = new Uint8Array(await crypto.subtle.exportKey('spki', kp.publicKey));
const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', kp.privateKey));
const cdpSecret = Buffer.from(Buffer.concat([pkcs8.subarray(pkcs8.length - 32), spki.subarray(spki.length - 32)])).toString('base64');

// Throwaway SideShift test keypair: pkcs8 last32 = seed hex, spki last32 = pub hex.
const ssKp = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
const ssSpki = new Uint8Array(await crypto.subtle.exportKey('spki', ssKp.publicKey));
const ssPkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', ssKp.privateKey));
const toHex = (b) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
const SS_SECRET = toHex(ssPkcs8.subarray(ssPkcs8.length - 32));
const SS_PUB = toHex(ssSpki.subarray(ssSpki.length - 32));
const SS_PUB_BYTES = ssSpki.subarray(ssSpki.length - 32);

let fail = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? 'PASS' : 'FAIL'} ${name} ${extra}`); if (!cond) fail++; };

const state = {
  ssHandler: () => ({ status: 500, json: { error: 'no fixture set' } }),
  ssCalls: [],
  cdpVerify: 0,
  cdpSettle: 0,
  cdpBodies: [],
  cdpVerifyResult: null,
  cdpSettleResult: null,
};

globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (u.includes('api.cdp.coinbase.com')) {
    let cdpBody = null;
    try { cdpBody = typeof init.body === 'string' ? JSON.parse(init.body) : null; } catch { cdpBody = null; }
    if (u.includes('/x402/verify')) {
      state.cdpVerify++;
      state.cdpBodies.push({ kind: 'verify', body: cdpBody });
      if (state.cdpVerifyResult === 'throw') throw new Error('mock cdp verify throw');
      if (state.cdpVerifyResult) return Response.json(state.cdpVerifyResult.json ?? {}, { status: state.cdpVerifyResult.status ?? 200 });
      return Response.json({ isValid: true, payer: BUYER });
    }
    if (u.includes('/x402/settle')) {
      state.cdpSettle++;
      state.cdpBodies.push({ kind: 'settle', body: cdpBody });
      if (state.cdpSettleResult === 'throw') throw new Error('mock cdp settle throw');
      if (state.cdpSettleResult) return Response.json(state.cdpSettleResult.json ?? {}, { status: state.cdpSettleResult.status ?? 200 });
      return Response.json({ success: true, transaction: '0x' + 'ab'.repeat(32), payer: BUYER, network: 'eip155:8453' });
    }
    return new Response('unexpected cdp path', { status: 404 });
  }
  if (u.includes('sideshift.ai')) {
    const path = u.slice(u.indexOf('/api/'));
    const bodyStr = typeof init.body === 'string' ? init.body : '';
    let body = null;
    try { body = bodyStr ? JSON.parse(bodyStr) : null; } catch { body = null; }
    const call = { method: init.method ?? 'GET', path, headers: init.headers ?? {}, bodyStr, body };
    state.ssCalls.push(call);
    const r = state.ssHandler(call);
    return Response.json(r.json ?? {}, { status: r.status });
  }
  return Response.json({ jsonrpc: '2.0', id: 1, error: { code: -1, message: 'mock rpc down' } });
};

function fakeKV() {
  const m = new Map();
  return {
    _m: m,
    async get(k) { return m.get(k) ?? null; },
    async put(k, v) { m.set(k, v); },
    async list({ prefix } = {}) { return { keys: [...m.keys()].filter((k) => !prefix || k.startsWith(prefix)).map((name) => ({ name })) }; },
  };
}

function fakeCtx() {
  const promises = [];
  return { promises, waitUntil(p) { promises.push(Promise.resolve(p)); }, async flush() { await Promise.all(promises); } };
}

function makeEnv(over = {}) {
  return {
    ORIGIN_URL: 'https://origin.nanotab.dev',
    PRICE_USD_CENTS: '5',
    MERCHANT_WALLET: MERCHANT,
    CDP_API_KEY_ID: 'test-cdp-key-id',
    CDP_API_KEY_SECRET: cdpSecret,
    SIDESHIFT_SECRET_KEY: SS_SECRET,
    SIDESHIFT_PUB_KEY: SS_PUB,
    SIDESHIFT_AFFILIATE_ID: AFFILIATE,
    NANOTAB_STATS: fakeKV(),
    ...over,
  };
}

const PAY_HEADER = JSON.stringify({ payload: { signature: '0x' + '11'.repeat(65), authorization: { from: BUYER } } });

function postQuote(path, env, bodyObj, { paid = false, ip = '203.0.113.7', ctx = fakeCtx(), raw = null } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (ip) headers['cf-connecting-ip'] = ip;
  if (paid) headers['PAYMENT-SIGNATURE'] = PAY_HEADER;
  const req = new Request(`https://gateway.nanotab.dev${path}`, {
    method: 'POST',
    headers,
    body: raw ?? JSON.stringify(bodyObj),
  });
  return worker.fetch(req, env, ctx);
}

const getPath = (path, env, headers = {}) =>
  worker.fetch(new Request(`https://gateway.nanotab.dev${path}`, { headers }), env, fakeCtx());

const reset = () => {
  state.ssCalls = [];
  state.cdpVerify = 0;
  state.cdpSettle = 0;
  state.cdpBodies = [];
  state.cdpVerifyResult = null;
  state.cdpSettleResult = null;
  state.ssHandler = () => ({ status: 500, json: {} });
};

async function verifySsSignature(call) {
  const sigHex = call.headers['x-sideshift-signature'] ?? '';
  if (!/^[0-9a-f]{128}$/.test(sigHex)) return false;
  const vk = await crypto.subtle.importKey('raw', SS_PUB_BYTES, { name: 'Ed25519' }, false, ['verify']);
  const sig = Uint8Array.from(Buffer.from(sigHex, 'hex'));
  const msg = new TextEncoder().encode(`${call.headers['x-sideshift-timestamp']}${call.method}${call.path}${call.bodyStr}`);
  return crypto.subtle.verify({ name: 'Ed25519' }, vk, sig, msg);
}

const QUOTE_USDC = { id: 'quote_usdc_1', expiresAt: '2027-01-01T00:15:00.000Z', depositAmount: '20', settleAmount: '0.00039865', rate: '0.00001993' };
const SHIFT_USDC = { id: 'shift_usdc_1', depositAddress: DEPOSIT_BTC, depositAmount: '20', settleAmount: '0.00039865', expiresAt: '2027-01-01T00:15:00.000Z', status: 'waiting', averageShiftSeconds: 540, rate: '0.00001993' };
const QUOTE_BTC = { id: 'quote_btc_1', expiresAt: '2027-01-01T00:15:00.000Z', depositAmount: '0.0004', settleAmount: '19.95', rate: '49875' };
const SHIFT_BTC = { id: 'shift_btc_1', depositAddress: DEPOSIT_BTC, depositAmount: '0.0004', settleAmount: '19.95', expiresAt: '2027-01-01T00:15:00.000Z', status: 'waiting', averageShiftSeconds: 540, rate: '49875' };

function happyHandler(call) {
  if (call.path === '/api/v2/quotes' && call.body?.depositCoin === 'USDC') return { status: 201, json: QUOTE_USDC };
  if (call.path === '/api/v2/quotes') return { status: 201, json: QUOTE_BTC };
  if (call.path === '/api/v2/shifts/fixed' && call.body?.quoteId === 'quote_usdc_1') return { status: 201, json: SHIFT_USDC };
  if (call.path === '/api/v2/shifts/fixed') return { status: 201, json: SHIFT_BTC };
  return { status: 404, json: { error: 'not found' } };
}

// 1. Validation BEFORE any payment challenge: bad address / amount range.
{
  reset();
  const env = makeEnv();
  let r = await postQuote('/tools/usdc-to-btc/quote', env, { amount_usdc: '20', btc_address: 'not-an-address' });
  let body = await r.json();
  check('(1) bad btc_address -> 400 invalid_btc_address', r.status === 400 && body.error === 'invalid_btc_address', JSON.stringify(body));
  r = await postQuote('/tools/usdc-to-btc/quote', env, { amount_usdc: '20', btc_address: LEGACY_1 });
  check('(1) legacy 1... btc_address accepted -> 402', r.status === 402);
  r = await postQuote('/tools/usdc-to-btc/quote', env, { amount_usdc: '20', btc_address: LEGACY_3 });
  check('(1) legacy 3... btc_address accepted -> 402', r.status === 402);
  r = await postQuote('/tools/usdc-to-btc/quote', env, { amount_usdc: '20', btc_address: '1not!valid0addressxxxxxxxxxx' });
  body = await r.json();
  check('(1) malformed legacy -> 400 invalid_btc_address', r.status === 400 && body.error === 'invalid_btc_address', JSON.stringify(body));
  r = await postQuote('/tools/usdc-to-btc/quote', env, { amount_usdc: 4, btc_address: BTC_ADDR });
  body = await r.json();
  check('(1) amount 4 -> 400', r.status === 400, JSON.stringify(body));
  r = await postQuote('/tools/usdc-to-btc/quote', env, { amount_usdc: 101, btc_address: BTC_ADDR });
  check('(1) amount 101 -> 400', r.status === 400);
  r = await postQuote('/tools/usdc-to-btc/quote', env, null, { raw: '{not json' });
  body = await r.json();
  check('(1) invalid JSON -> 400 invalid_json', r.status === 400 && body.error === 'invalid_json');
  check('(1) nothing charged/fetched for invalid input', state.cdpVerify === 0 && state.cdpSettle === 0 && state.ssCalls.length === 0);
}

// 2. Valid body unpaid -> 402 $0.01 to MERCHANT with bazaar.
{
  reset();
  const env = makeEnv();
  const r = await postQuote('/tools/usdc-to-btc/quote', env, { amount_usdc: '20', btc_address: BTC_ADDR });
  const body = await r.json();
  check('(2) valid unpaid -> 402 amount 10000 payTo merchant', r.status === 402 && body.accepts?.[0]?.amount === '10000' && body.accepts?.[0]?.payTo === MERCHANT, JSON.stringify(body).slice(0, 200));
  check('(2) bazaar present (POST + example body/output)', body.extensions?.bazaar?.info?.seller === 'NanoTab' && body.extensions?.bazaar?.info?.input?.method === 'POST' && body.extensions?.bazaar?.info?.input?.body?.amount_usdc === '20' && body.extensions?.bazaar?.info?.output?.example?.direction === 'usdc-btc' && body.resource?.url === 'https://gateway.nanotab.dev/tools/usdc-to-btc/quote');
  check('(2) no upstream/CDP calls on unpaid probe', state.ssCalls.length === 0 && state.cdpVerify === 0);
}

// 3. Paid usdc-btc: signed quote + fixed shift built BEFORE settle.
{
  reset();
  state.ssHandler = happyHandler;
  const env = makeEnv();
  const ctx = fakeCtx();
  const r = await postQuote('/tools/usdc-to-btc/quote', env, { amount_usdc: 20, btc_address: BTC_ADDR }, { paid: true, ctx });
  const body = await r.json();
  await ctx.flush();
  check('(3) paid usdc-btc -> 200 fixed shift', r.status === 200 && body.direction === 'usdc-btc' && body.type === 'fixed' && body.shift_id === 'shift_usdc_1' && body.status === 'waiting', JSON.stringify(body).slice(0, 220));
  check('(3) deposit fields from stub shift', body.deposit?.coin === 'USDC' && body.deposit?.network === 'base' && body.deposit?.amount === '20' && body.deposit?.address === DEPOSIT_BTC);
  check('(3) settle fields + estimated_sats 39865', body.settle?.coin === 'BTC' && body.settle?.network === 'bitcoin' && body.settle?.amount === '0.00039865' && body.settle?.address === BTC_ADDR && body.settle?.estimated_sats === 39865);
  check('(3) status_url + fee + custody', body.status_url === 'https://gateway.nanotab.dev/tools/swap/status/shift_usdc_1' && body.nanotab_fee_usdc === 0.01 && String(body.custody).includes('never holds') && body.source === 'SideShift via NanoTab');
  check('(3) settled headers', r.headers.get('x-nanotab') === 'settled-cdp' && r.headers.get('x-nanotab-swap') === 'usdc-btc' && r.headers.get('cache-control') === 'no-store' && !!r.headers.get('Payment-Response'));
  const qCall = state.ssCalls.find((c) => c.path === '/api/v2/quotes');
  check('(3) quote call signed + x-user-ip + body', !!qCall && qCall.method === 'POST' && /^[0-9a-f]{128}$/.test(qCall.headers['x-sideshift-signature'] ?? '') && qCall.headers['x-sideshift-key'] === SS_PUB && qCall.headers['x-user-ip'] === '203.0.113.7' && qCall.body?.depositCoin === 'USDC' && qCall.body?.depositNetwork === 'base' && qCall.body?.settleCoin === 'BTC' && qCall.body?.settleNetwork === 'bitcoin' && qCall.body?.depositAmount === '20' && qCall.body?.settleAmount === null && qCall.body?.affiliateId === AFFILIATE && qCall.body?.commissionRate === '0.01', JSON.stringify(qCall?.body));
  check('(3) quote signature cryptographically valid', !!qCall && (await verifySsSignature(qCall)));
  const sCall = state.ssCalls.find((c) => c.path === '/api/v2/shifts/fixed');
  check('(3) fixed-shift call quoteId/settleAddress/externalId', !!sCall && sCall.body?.quoteId === 'quote_usdc_1' && sCall.body?.settleAddress === BTC_ADDR && sCall.body?.affiliateId === AFFILIATE && sCall.body?.externalId === 'nanotab-swap' && sCall.body?.refundAddress === undefined, JSON.stringify(sCall?.body));
  check('(3) fixed-shift signature valid', !!sCall && (await verifySsSignature(sCall)));
  check('(3) CDP settle exactly once', state.cdpVerify === 1 && state.cdpSettle === 1);
  check('(3) stats incremented for merchant', env.NANOTAB_STATS._m.get('total_paid_calls') === '1' && env.NANOTAB_STATS._m.get('total_volume_usdc_units') === '10000' && env.NANOTAB_STATS._m.get(`merchant:${MERCHANT.toLowerCase()}`) === '1');
  check('(3) no SideShift secret echoed in response', !JSON.stringify(body).includes(SS_SECRET) && !JSON.stringify(body).includes(PAY_HEADER));
}

// 4. Upstream failures: NO settle.
{
  reset();
  state.ssHandler = () => ({ status: 400, json: { code: 'QUOTE_UNAVAILABLE', message: 'Amount out of range for this pair', depositRangeMin: '7.07', depositRangeMax: '29983' } });
  let r = await postQuote('/tools/usdc-to-btc/quote', makeEnv(), { amount_usdc: '20', btc_address: BTC_ADDR }, { paid: true });
  let body = await r.json();
  check('(4) QUOTE_UNAVAILABLE -> 400 amount_out_of_range + range', r.status === 400 && body.error === 'amount_out_of_range' && body.depositRangeMin === '7.07' && body.depositRangeMax === '29983' && String(body.message).length <= 200, JSON.stringify(body));
  check('(4) no settle, no fixed-shift call on quote 400', state.cdpSettle === 0 && !state.ssCalls.some((c) => c.path.includes('/shifts/fixed')));

  reset();
  state.ssHandler = () => ({ status: 500, json: { error: 'boom' } });
  r = await postQuote('/tools/usdc-to-btc/quote', makeEnv(), { amount_usdc: '20', btc_address: BTC_ADDR }, { paid: true });
  body = await r.json();
  check('(4) upstream 500 on quote -> 502 swap_upstream_error', r.status === 502 && body.error === 'swap_upstream_error' && body.upstream_status === 500, JSON.stringify(body));
  check('(4) no settle on upstream 500', state.cdpSettle === 0);
}

// 5. Paid btc-usdc: reverse direction fields.
{
  reset();
  state.ssHandler = happyHandler;
  const env = makeEnv();
  const ctx = fakeCtx();
  const r = await postQuote('/tools/btc-to-usdc/quote', env, { amount_btc: '0.0004', settle_address: SETTLE_EVM }, { paid: true, ctx });
  const body = await r.json();
  await ctx.flush();
  check('(5) paid btc-usdc -> 200', r.status === 200 && body.direction === 'btc-usdc' && body.shift_id === 'shift_btc_1', JSON.stringify(body).slice(0, 220));
  const qCall = state.ssCalls.find((c) => c.path === '/api/v2/quotes');
  check('(5) quote body reversed (BTC/bitcoin -> USDC/base)', qCall?.body?.depositCoin === 'BTC' && qCall?.body?.depositNetwork === 'bitcoin' && qCall?.body?.settleCoin === 'USDC' && qCall?.body?.settleNetwork === 'base' && qCall?.body?.depositAmount === '0.0004' && qCall?.body?.commissionRate === '0.01', JSON.stringify(qCall?.body));
  check('(5) response deposit bc1 stub + settle user 0x, no sats', body.deposit?.coin === 'BTC' && body.deposit?.address === DEPOSIT_BTC && body.settle?.coin === 'USDC' && body.settle?.network === 'base' && body.settle?.address === SETTLE_EVM && body.settle?.estimated_sats === undefined);
  check('(5) header swap direction + settle once', r.headers.get('x-nanotab-swap') === 'btc-usdc' && state.cdpSettle === 1);
}

// 6. Fail closed without SideShift config: 503 before any 402.
{
  reset();
  const env = makeEnv({ SIDESHIFT_SECRET_KEY: '', SIDESHIFT_PUB_KEY: undefined, SIDESHIFT_AFFILIATE_ID: '' });
  const r = await postQuote('/tools/usdc-to-btc/quote', env, { amount_usdc: '20', btc_address: BTC_ADDR });
  const body = await r.json();
  check('(6) unconfigured -> 503 swap_not_configured, no challenge', r.status === 503 && body.error === 'swap_not_configured' && !r.headers.get('Payment-Required') && !body.accepts, JSON.stringify(body));
  check('(6) upstream/CDP untouched', state.ssCalls.length === 0 && state.cdpVerify === 0);
}

// 7. GET status: subset only, bad id, upstream 404.
{
  reset();
  state.ssHandler = (call) => call.path === '/api/v2/shifts/shift_usdc_1'
    ? { status: 200, json: { id: 'shift_usdc_1', status: 'settled', depositCoin: 'USDC', depositNetwork: 'base', settleCoin: 'BTC', settleNetwork: 'bitcoin', depositAmount: '20', settleAmount: '0.00039865', depositAddress: DEPOSIT_BTC, settleAddress: BTC_ADDR, depositHash: 'dep-hash', settleHash: 'set-hash', expiresAt: '2027-01-01T00:15:00.000Z', rate: '0.00001993', shouldNotLeak: 'secret-ish' } }
    : { status: 404, json: { error: 'not found' } };
  let r = await getPath('/tools/swap/status/shift_usdc_1', makeEnv());
  let body = await r.json();
  check('(7) status settled subset incl settleHash + note', r.status === 200 && body.status === 'settled' && body.settleHash === 'set-hash' && body.depositHash === 'dep-hash' && String(body.note).includes('sensitive'), JSON.stringify(body).slice(0, 220));
  check('(7) status excludes non-subset fields', body.shouldNotLeak === undefined);
  const sCall = state.ssCalls.find((c) => c.method === 'GET');
  check('(7) status call signed GET with empty body', !!sCall && sCall.path === '/api/v2/shifts/shift_usdc_1' && sCall.bodyStr === '' && (await verifySsSignature(sCall)));
  r = await getPath('/tools/swap/status/x', makeEnv());
  body = await r.json();
  check('(7) bad id -> 404 shift_not_found', r.status === 404 && body.error === 'shift_not_found');
  r = await getPath('/tools/swap/status/missing1', makeEnv());
  body = await r.json();
  check('(7) upstream 404 -> 404 shift_not_found', r.status === 404 && body.error === 'shift_not_found');
}

// 8. OpenAPI carries both quote paths + status path.
{
  const r = await getPath('/openapi.json', makeEnv());
  const doc = await r.json();
  check('(8) openapi has swap paths', !!doc.paths['/tools/usdc-to-btc/quote']?.post && !!doc.paths['/tools/btc-to-usdc/quote']?.post && !!doc.paths['/tools/swap/status/{id}']?.get && !!doc.paths['/companieshouse/snapshot'] && !!doc.paths['/stats']);
  check('(8) openapi swap price $0.01', doc.paths['/tools/usdc-to-btc/quote'].post['x-payment-info'].price.amount === '0.01' && doc.paths['/tools/btc-to-usdc/quote'].post['x-payment-info'].price.amount === '0.01');
}

// --- Gasless deposit relay (POST /tools/swap/deposit) ---
const DEPOSIT_EVM = '0x' + 'aB'.repeat(20); // SideShift deposit address (mixed case, 40 hex)
const DEPOSIT_SHIFT_ID = 'shift_dep_1';
const DEPOSIT_SIG = '0x' + 'ef'.repeat(65);
const DEPOSIT_NONCE = '0x' + 'cd'.repeat(32);

function depositAuth(over = {}) {
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    from: BUYER,
    to: DEPOSIT_EVM.toLowerCase(),
    value: '8000000', // $8.00 in USDC base units
    validAfter: String(nowSec - 60),
    validBefore: String(nowSec + 600),
    nonce: DEPOSIT_NONCE,
    ...over,
  };
}

function depositShift(over = {}) {
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    id: DEPOSIT_SHIFT_ID,
    depositCoin: 'USDC', depositNetwork: 'base', settleCoin: 'BTC', settleNetwork: 'bitcoin',
    depositAmount: '8', depositAddress: DEPOSIT_EVM, settleAmount: '0.00015118', settleAddress: BTC_ADDR,
    status: 'waiting',
    expiresAt: new Date((nowSec + 900) * 1000).toISOString(),
    ...over,
  };
}

function depositHandler(shiftOver = {}) {
  return (call) => (call.path === `/api/v2/shifts/${DEPOSIT_SHIFT_ID}`
    ? { status: 200, json: depositShift(shiftOver) }
    : { status: 404, json: { error: 'not found' } });
}

function postDeposit(env, bodyObj, { ip = '203.0.113.7' } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (ip) headers['cf-connecting-ip'] = ip;
  return worker.fetch(new Request('https://gateway.nanotab.dev/tools/swap/deposit', { method: 'POST', headers, body: JSON.stringify(bodyObj) }), env, fakeCtx());
}

function depositBody(authOver = {}, sig = DEPOSIT_SIG) {
  return { shift_id: DEPOSIT_SHIFT_ID, authorization: depositAuth(authOver), signature: sig };
}

function relayKvKeys(env) {
  return [...env.NANOTAB_STATS._m.keys()].filter((k) => k.startsWith('swap-deposit'));
}

// (D1) Happy path: valid signed auth for a waiting USDC->BTC shift.
{
  reset();
  state.ssHandler = depositHandler();
  const env = makeEnv();
  const payload = depositBody();
  const r = await postDeposit(env, payload);
  const body = await r.json();
  check('(D1) happy path -> 200 deposit_submitted + tx', r.status === 200 && body.shift_id === DEPOSIT_SHIFT_ID && body.status === 'deposit_submitted' && body.transaction === '0x' + 'ab'.repeat(32) && body.payer === BUYER && body.network === 'eip155:8453', JSON.stringify(body));
  check('(D1) deposit_address/amount/custody echo shift', body.deposit_address === DEPOSIT_EVM && body.amount_usdc === '8' && String(body.custody).includes('NanoTab never held the principal'), JSON.stringify(body));
  check('(D1) headers no-store/cors/swap', r.headers.get('cache-control') === 'no-store' && r.headers.get('access-control-allow-origin') === '*' && r.headers.get('x-nanotab-swap') === 'usdc-btc-deposit');
  check('(D1) exactly one CDP verify + one settle', state.cdpVerify === 1 && state.cdpSettle === 1);
  const verifyBody = state.cdpBodies.find((b) => b.kind === 'verify')?.body;
  const req = verifyBody?.paymentRequirements;
  check('(D1) facilitator requirements amount/payTo/asset', req?.scheme === 'exact' && req?.network === 'eip155:8453' && req?.amount === '8000000' && req?.maxAmountRequired === '8000000' && req?.asset === '0x833589fCD6eDb6E08f4C7c32D4F71B54bda02913' && req?.payTo === DEPOSIT_EVM && req?.extra?.name === 'USD Coin' && req?.extra?.version === '2', JSON.stringify(req));
  check('(D1) facilitator timeout = validBefore-now (<=900)', Number.isInteger(req?.maxTimeoutSeconds) && req.maxTimeoutSeconds > 0 && req.maxTimeoutSeconds <= 600 && Math.abs(req.maxTimeoutSeconds - (Number(payload.authorization.validBefore) - Math.floor(Date.now() / 1000))) <= 5, String(req?.maxTimeoutSeconds));
  check('(D1) facilitator payload carries signature+authorization, no bazaar', verifyBody?.paymentPayload?.payload?.signature === DEPOSIT_SIG && verifyBody?.paymentPayload?.payload?.authorization?.value === '8000000' && verifyBody?.paymentPayload?.accepted?.payTo === DEPOSIT_EVM && verifyBody?.paymentPayload?.extensions === undefined && req?.bazaar === undefined && verifyBody?.x402Version === 2);
  const sCall = state.ssCalls.find((c) => c.path === `/api/v2/shifts/${DEPOSIT_SHIFT_ID}`);
  check('(D1) SideShift GET signed + x-user-ip', state.ssCalls.length === 1 && !!sCall && sCall.method === 'GET' && sCall.headers['x-user-ip'] === '203.0.113.7' && sCall.headers['x-sideshift-key'] === SS_PUB && (await verifySsSignature(sCall)));
  const keys = relayKvKeys(env);
  const hashVal = keys.filter((k) => k.startsWith('swap-deposit:')).map((k) => { try { return JSON.parse(env.NANOTAB_STATS._m.get(k)); } catch { return null; } })[0];
  check('(D1) KV relay keys written (hash + shift)', keys.some((k) => k.startsWith('swap-deposit:')) && keys.includes(`swap-deposit-shift:${DEPOSIT_SHIFT_ID}`) && hashVal?.tx === '0x' + 'ab'.repeat(32) && hashVal?.payer === BUYER && hashVal?.shift_id === DEPOSIT_SHIFT_ID && !!hashVal?.ts, JSON.stringify(keys));
  check('(D1) free relay: no paid-call stats recorded', env.NANOTAB_STATS._m.get('total_paid_calls') === undefined);
}

// (D2) Wrong `to` -> authorization_mismatch, zero CDP calls.
{
  reset();
  state.ssHandler = depositHandler();
  const r = await postDeposit(makeEnv(), depositBody({ to: '0x' + '9'.repeat(40) }));
  const body = await r.json();
  check('(D2) wrong to -> 400 authorization_mismatch', r.status === 400 && body.error === 'authorization_mismatch', JSON.stringify(body));
  check('(D2) zero CDP calls', state.cdpVerify === 0 && state.cdpSettle === 0 && state.cdpBodies.length === 0);
}

// (D3) Wrong `value` -> authorization_mismatch, zero CDP calls.
{
  reset();
  state.ssHandler = depositHandler();
  const r = await postDeposit(makeEnv(), depositBody({ value: '7000000' }));
  const body = await r.json();
  check('(D3) wrong value -> 400 authorization_mismatch', r.status === 400 && body.error === 'authorization_mismatch', JSON.stringify(body));
  check('(D3) zero CDP calls', state.cdpVerify === 0 && state.cdpSettle === 0 && state.cdpBodies.length === 0);
}

// (D4) validBefore after shift expiresAt -> invalid_authorization.
{
  reset();
  const base = Math.floor(Date.now() / 1000);
  state.ssHandler = depositHandler({ expiresAt: new Date((base + 300) * 1000).toISOString() });
  const r = await postDeposit(makeEnv(), depositBody({ validBefore: String(base + 600) }));
  const body = await r.json();
  check('(D4) validBefore > expiresAt -> 400 invalid_authorization', r.status === 400 && body.error === 'invalid_authorization', JSON.stringify(body));
  check('(D4) zero CDP calls', state.cdpVerify === 0 && state.cdpSettle === 0);
}

// (D5) Shift status settling -> shift_not_waiting, zero CDP calls.
{
  reset();
  state.ssHandler = depositHandler({ status: 'settling' });
  const r = await postDeposit(makeEnv(), depositBody());
  const body = await r.json();
  check('(D5) settling -> 409 shift_not_waiting', r.status === 409 && body.error === 'shift_not_waiting', JSON.stringify(body));
  check('(D5) zero CDP calls', state.cdpVerify === 0 && state.cdpSettle === 0);
}

// (D6) BTC-deposit direction shift -> unsupported_shift.
{
  reset();
  state.ssHandler = depositHandler({ depositCoin: 'BTC', depositNetwork: 'bitcoin', settleCoin: 'USDC', settleNetwork: 'base', depositAmount: '0.0004' });
  const r = await postDeposit(makeEnv(), depositBody());
  const body = await r.json();
  check('(D6) BTC-deposit -> 400 unsupported_shift', r.status === 400 && body.error === 'unsupported_shift', JSON.stringify(body));
  check('(D6) zero CDP calls', state.cdpVerify === 0 && state.cdpSettle === 0);
}

// (D7) Duplicate relay after success -> deposit_already_relayed; settle stays 1.
{
  reset();
  state.ssHandler = depositHandler();
  const env = makeEnv();
  const payload = depositBody();
  const r1 = await postDeposit(env, payload);
  check('(D7) first relay -> 200', r1.status === 200, String(r1.status));
  const r2 = await postDeposit(env, payload);
  const body2 = await r2.json();
  check('(D7) duplicate -> 409 deposit_already_relayed', r2.status === 409 && body2.error === 'deposit_already_relayed', JSON.stringify(body2));
  check('(D7) settle/verify counts stay 1', state.cdpSettle === 1 && state.cdpVerify === 1);
}

// (D8) CDP verify invalid -> invalid_authorization; settle 0; no KV mark.
{
  reset();
  state.ssHandler = depositHandler();
  state.cdpVerifyResult = { status: 200, json: { isValid: false, invalidReason: 'signature expired (mock)' } };
  const env = makeEnv();
  const r = await postDeposit(env, depositBody());
  const body = await r.json();
  check('(D8) verify invalid -> 400 invalid_authorization + reason', r.status === 400 && body.error === 'invalid_authorization' && String(body.reason).includes('signature expired'), JSON.stringify(body));
  check('(D8) settle count 0, no KV relay mark', state.cdpVerify === 1 && state.cdpSettle === 0 && relayKvKeys(env).length === 0);
}

// (D9) CDP settle failure -> cdp_settlement_failed; no KV mark (retry possible).
{
  reset();
  state.ssHandler = depositHandler();
  state.cdpSettleResult = { status: 200, json: { success: false, errorReason: 'facilitator gas insufficient (mock)' } };
  const env = makeEnv();
  const r = await postDeposit(env, depositBody());
  const body = await r.json();
  check('(D9) settle failure -> 502 cdp_settlement_failed + reason', r.status === 502 && body.error === 'cdp_settlement_failed' && String(body.reason).includes('gas insufficient'), JSON.stringify(body));
  check('(D9) verify 1 settle 1, no KV relay mark', state.cdpVerify === 1 && state.cdpSettle === 1 && relayKvKeys(env).length === 0);
}

// (D10) Missing CDP config -> cdp_not_configured with zero upstream/CDP calls.
{
  reset();
  state.ssHandler = depositHandler();
  const env = makeEnv({ CDP_API_KEY_ID: undefined, CDP_API_KEY_SECRET: undefined });
  const r = await postDeposit(env, depositBody());
  const body = await r.json();
  check('(D10) missing CDP -> 503 cdp_not_configured', r.status === 503 && body.error === 'cdp_not_configured', JSON.stringify(body));
  check('(D10) zero SideShift/CDP calls (config gate before fetch)', state.ssCalls.length === 0 && state.cdpVerify === 0 && state.cdpSettle === 0 && state.cdpBodies.length === 0);
}

// (D11) Bad signature/nonce shape -> invalid_authorization before any upstream call.
{
  reset();
  state.ssHandler = depositHandler();
  const env = makeEnv();
  let r = await postDeposit(env, depositBody({}, '0x1234'));
  let body = await r.json();
  check('(D11) bad signature shape -> 400 invalid_authorization', r.status === 400 && body.error === 'invalid_authorization', JSON.stringify(body));
  check('(D11) no upstream/CDP call on bad signature', state.ssCalls.length === 0 && state.cdpVerify === 0 && state.cdpSettle === 0);
  r = await postDeposit(env, depositBody({ nonce: '0x1234' }));
  body = await r.json();
  check('(D11) bad nonce shape -> 400 invalid_authorization', r.status === 400 && body.error === 'invalid_authorization', JSON.stringify(body));
  check('(D11) still no upstream/CDP call on bad nonce', state.ssCalls.length === 0 && state.cdpVerify === 0 && state.cdpSettle === 0);
}

// (D12) OpenAPI carries the free deposit POST; no x-payment-info.
{
  const r = await getPath('/openapi.json', makeEnv());
  const doc = await r.json();
  const dep = doc.paths['/tools/swap/deposit']?.post;
  check('(D12) openapi has /tools/swap/deposit POST (free, summary)', !!dep && dep.summary === 'Relay a signed USDC deposit authorisation to a SideShift fixed shift (free, gasless for buyer)' && dep['x-payment-info'] === undefined, JSON.stringify(dep?.summary));
  check('(D12) openapi deposit responses 200/400/404/409/502/503', !!dep?.responses?.['200'] && !!dep?.responses?.['400'] && !!dep?.responses?.['404'] && !!dep?.responses?.['409'] && !!dep?.responses?.['502'] && !!dep?.responses?.['503'], JSON.stringify(Object.keys(dep?.responses ?? {})));
  check('(D12) openapi request schema fields', !!dep?.requestBody?.content?.['application/json']?.schema?.properties?.shift_id && !!dep?.requestBody?.content?.['application/json']?.schema?.properties?.authorization && !!dep?.requestBody?.content?.['application/json']?.schema?.properties?.signature);
}

process.exit(fail ? 1 : 0);
