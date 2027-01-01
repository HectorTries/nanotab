// Provider API listing unit tests — run WITHOUT network or funds:
//   npm run test:provider-api   (node test/provider-api-unit.mjs)
// Imports the gateway worker directly (node type stripping), stubs global
// fetch distinctly: CDP facilitator (api.cdp.coinbase.com) vs provider
// upstream (upstream.example.test). Fake KV Map, throwaway Ed25519 CDP
// secret, fake provider/registration keys only — no real secrets.
import worker from '../src/index.ts';

const MERCHANT = '0xc47b6d6a4137373ab169aeeedb95971d4939ef0b';
const PROVIDER_WALLET = '0x' + 'aB'.repeat(20);
const BUYER = '0x492100000000000000000000000000000000bd89';
const REG_KEY = 'test-provider-key';
const UPSTREAM_SECRET = 'test-upstream-secret-do-not-use';
// Throwaway Ed25519 seed||pub (64B) so cdpJwt can sign in Node.
const kp = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
const spki = new Uint8Array(await crypto.subtle.exportKey('spki', kp.publicKey));
const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', kp.privateKey));
const cdpSecret = Buffer.from(Buffer.concat([pkcs8.subarray(pkcs8.length - 32), spki.subarray(spki.length - 32)])).toString('base64');

let fail = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? 'PASS' : 'FAIL'} ${name} ${extra}`); if (!cond) fail++; };

const state = {
  upstreamHandler: () => ({ status: 200, json: { ok: true } }),
  upstreamCalls: [],
  cdpVerify: 0,
  cdpSettle: 0,
  cdpBodies: [],
};

globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (u.includes('api.cdp.coinbase.com')) {
    const body = JSON.parse(init.body ?? '{}');
    state.cdpBodies.push({ url: u, body });
    if (u.includes('/x402/verify')) {
      state.cdpVerify++;
      return Response.json({ isValid: true, payer: BUYER });
    }
    if (u.includes('/x402/settle')) {
      state.cdpSettle++;
      return Response.json({ success: true, transaction: '0x' + 'ab'.repeat(32), payer: BUYER, network: 'eip155:8453' });
    }
    return new Response('unexpected cdp path', { status: 404 });
  }
  if (u.includes('upstream.example.test')) {
    state.upstreamCalls.push({ url: u, headers: init.headers ?? {}, method: init.method ?? 'GET' });
    const r = state.upstreamHandler(u, init);
    if (r.text !== undefined) {
      return new Response(r.text, { status: r.status, headers: { 'content-type': r.contentType ?? 'text/plain' } });
    }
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
    async delete(k) { m.delete(k); },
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
    PROVIDER_REGISTRATION_KEY: REG_KEY,
    CDP_API_KEY_ID: 'test-cdp-key-id',
    CDP_API_KEY_SECRET: cdpSecret,
    NANOTAB_STATS: fakeKV(),
    ...over,
  };
}

const PAY_B64 = Buffer.from(JSON.stringify({
  payload: { signature: '0x' + '11'.repeat(65), authorization: { from: BUYER } },
})).toString('base64');

const call = (path, env, ctx = fakeCtx(), init = {}) =>
  worker.fetch(new Request(`https://gateway.nanotab.dev${path}`, init), env, ctx);

function registerCall(env, bodyObj, key = REG_KEY) {
  const headers = { 'content-type': 'application/json' };
  if (key !== null) headers['X-Agent-Key'] = key;
  return call('/v1/apis/register', env, fakeCtx(), {
    method: 'POST',
    headers,
    body: typeof bodyObj === 'string' ? bodyObj : JSON.stringify(bodyObj),
  });
}

const VALID_BODY = {
  slug: 'demo-api',
  title: 'Demo Provider API',
  description: 'Demo upstream for provider-api tests',
  merchant_wallet: PROVIDER_WALLET,
  price_units: '50000',
  upstream_url: 'https://upstream.example.test/v1/data',
  upstream_auth_type: 'bearer',
  upstream_auth_secret: UPSTREAM_SECRET,
};

const reset = () => {
  state.upstreamCalls = [];
  state.cdpVerify = 0;
  state.cdpSettle = 0;
  state.cdpBodies = [];
  state.upstreamHandler = () => ({ status: 200, json: { ok: true } });
};

const env = makeEnv();

// (9) Registration gate: unset/blank PROVIDER_REGISTRATION_KEY -> 503.
{
  reset();
  let r = await registerCall(makeEnv({ PROVIDER_REGISTRATION_KEY: undefined }), VALID_BODY);
  let body = await r.json();
  check('(9) unset registration key -> 503 provider_registration_not_configured', r.status === 503 && body.error === 'provider_registration_not_configured', JSON.stringify(body));
  r = await registerCall(makeEnv({ PROVIDER_REGISTRATION_KEY: '   ' }), VALID_BODY);
  body = await r.json();
  check('(9) blank registration key -> 503', r.status === 503 && body.error === 'provider_registration_not_configured');
  r = await call('/v1/apis/demo-api/disable', makeEnv({ PROVIDER_REGISTRATION_KEY: undefined }), fakeCtx(), { method: 'POST' });
  check('(9) disable with unconfigured key -> 503', r.status === 503 && (await r.json()).error === 'provider_registration_not_configured');
}

// (1) Missing/wrong X-Agent-Key -> 401.
{
  let r = await registerCall(env, VALID_BODY, null);
  check('(1) register without key -> 401', r.status === 401, `status=${r.status}`);
  r = await registerCall(env, VALID_BODY, 'wrong-key');
  check('(1) register with wrong key -> 401', r.status === 401, `status=${r.status}`);
  check('(1) nothing stored yet', env.NANOTAB_STATS._m.get('api-provider:demo-api') === undefined);
}

// (2) Validation failures -> 400 each.
{
  const bads = [
    ['bad slug', { ...VALID_BODY, slug: 'Bad_Slug' }],
    ['bad wallet', { ...VALID_BODY, merchant_wallet: '0x1234' }],
    ['price below min', { ...VALID_BODY, price_units: '999' }],
    ['http upstream', { ...VALID_BODY, upstream_url: 'http://upstream.example.test/v1/data' }],
    ['localhost upstream', { ...VALID_BODY, upstream_url: 'https://localhost/v1/data' }],
    ['loopback IP upstream', { ...VALID_BODY, upstream_url: 'https://127.0.0.1/v1/data' }],
  ];
  for (const [label, bodyObj] of bads) {
    const r = await registerCall(env, bodyObj);
    const body = await r.json();
    check(`(2) ${label} -> 400`, r.status === 400 && typeof body.error === 'string', `status=${r.status} ${JSON.stringify(body)}`);
  }
  check('(2) nothing stored after validation failures', env.NANOTAB_STATS._m.get('api-provider:demo-api') === undefined);
}

// (3) Valid bearer registration -> 201, no secret echoed; duplicate 409;
// overwrite -> 200 with updated price, created_at preserved.
let createdAt = '';
{
  let r = await registerCall(env, VALID_BODY);
  let text = await r.text();
  let body = JSON.parse(text);
  check('(3) valid registration -> 201', r.status === 201, `status=${r.status} ${text.slice(0, 200)}`);
  check('(3) response contains NO secret', !text.includes(UPSTREAM_SECRET));
  check('(3) response contains NO upstream_auth_secret field', !text.includes('upstream_auth_secret'));
  check('(3) registration response includes upstream_url for key holder', body.upstream_url === VALID_BODY.upstream_url);
  createdAt = body.created_at;
  check('(3) secret stored server-side only', String(env.NANOTAB_STATS._m.get('api-provider:demo-api') ?? '').includes(UPSTREAM_SECRET));

  r = await registerCall(env, VALID_BODY);
  body = await r.json();
  check('(3) duplicate without overwrite -> 409 slug_taken', r.status === 409 && body.error === 'slug_taken', JSON.stringify(body));

  r = await registerCall(env, { ...VALID_BODY, price_units: '75000', overwrite: true });
  body = await r.json();
  check('(3) overwrite -> 200 updated price', (r.status === 200 || r.status === 201) && body.price_units === '75000' && body.price_usd === 0.075, `status=${r.status} ${JSON.stringify(body)}`);
  check('(3) created_at preserved on overwrite', body.created_at === createdAt && createdAt !== '');
}

// (4) Public directory/detail expose no secret or upstream URL.
{
  let r = await call('/v1/apis', env);
  let text = await r.text();
  const list = JSON.parse(text);
  const item = (list.apis ?? []).find((a) => a.slug === 'demo-api');
  check('(4) GET /v1/apis lists provider with count', r.status === 200 && list.count >= 1 && !!item, text.slice(0, 300));
  check('(4) list item has no secret', !text.includes(UPSTREAM_SECRET) && !text.includes('upstream_auth_secret'));
  check('(4) list item has no upstream_url/host', !text.includes('upstream_url') && !text.includes('upstream.example.test'));
  check('(4) list item public fields', item?.merchant_wallet === PROVIDER_WALLET && item?.price_usd === 0.075 && item?.price_units === '75000'
    && item?.public_url === 'https://gateway.nanotab.dev/api/demo-api' && item?.enabled === true);

  r = await call('/v1/apis/demo-api', env);
  const detail = await r.json();
  check('(4) GET detail public view correct', r.status === 200 && detail.slug === 'demo-api' && detail.merchant_wallet === PROVIDER_WALLET
    && detail.price_units === '75000' && detail.price_usd === 0.075 && detail.upstream_auth_type === 'bearer'
    && detail.upstream_url === undefined && detail.upstream_auth_secret === undefined, JSON.stringify(detail));
}

// (5) Unpaid proxy -> 402 with payTo = provider wallet (NOT env merchant).
{
  const r = await call('/api/demo-api?x=1', env);
  const body = await r.json();
  check('(5) unpaid -> 402 amount=price_units payTo=provider', r.status === 402 && body.accepts?.[0]?.amount === '75000'
    && body.accepts?.[0]?.payTo === PROVIDER_WALLET && body.accepts?.[0]?.payTo !== MERCHANT
    && body.accepts?.[0]?.network === 'eip155:8453', JSON.stringify(body).slice(0, 300));
  const hdr = JSON.parse(Buffer.from(r.headers.get('Payment-Required') ?? '', 'base64').toString());
  check('(5) Payment-Required header payTo=provider', hdr.accepts?.[0]?.payTo === PROVIDER_WALLET && hdr.resource?.url === 'https://gateway.nanotab.dev/api/demo-api');
}

// (6) Paid proxy: CDP verify -> upstream (server auth, no buyer payment
// headers forwarded) -> CDP settle -> verbatim body + provider stats.
{
  reset();
  state.upstreamHandler = () => ({ status: 200, json: { hello: 'provider', n: 42 } });
  const ctx = fakeCtx();
  const settleBefore = state.cdpSettle;
  const r = await call('/api/demo-api?foo=bar&foo=baz&x=1', env, ctx, {
    headers: {
      'PAYMENT-SIGNATURE': PAY_B64,
      authorization: 'Bearer buyer-token',
      cookie: 'session=abc',
      accept: 'application/json',
    },
  });
  const text = await r.text();
  await ctx.flush();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* checked below */ }
  check('(6) paid -> 200 upstream body verbatim', r.status === 200 && parsed?.hello === 'provider' && parsed?.n === 42, `status=${r.status} ${text.slice(0, 200)}`);
  check('(6) settled headers incl x-nanotab-provider', r.headers.get('x-nanotab') === 'settled-cdp' && r.headers.get('x-nanotab-provider') === 'demo-api' && r.headers.get('cache-control') === 'no-store');
  const up = state.upstreamCalls[state.upstreamCalls.length - 1] ?? {};
  const upHeadersLower = Object.fromEntries(Object.entries(up.headers ?? {}).map(([k, v]) => [String(k).toLowerCase(), v]));
  check('(6) upstream saw provider Bearer secret', upHeadersLower['authorization'] === `Bearer ${UPSTREAM_SECRET}`, JSON.stringify(upHeadersLower));
  check('(6) upstream did NOT see buyer payment/cookie headers', !('payment-signature' in upHeadersLower) && !('x-payment' in upHeadersLower) && !('cookie' in upHeadersLower));
  check('(6) buyer query params appended (repeat keys kept)', String(up.url).startsWith('https://upstream.example.test/v1/data?') && String(up.url).includes('foo=bar') && String(up.url).includes('foo=baz') && String(up.url).includes('x=1'), String(up.url));
  check('(6) CDP settle called exactly once', state.cdpSettle === settleBefore + 1 && state.cdpVerify === 1, `verify=${state.cdpVerify} settle=${state.cdpSettle}`);
  const settleBody = state.cdpBodies.find((b) => b.url.includes('/x402/settle'))?.body;
  check('(6) settle accepted payTo=provider amount=75000', settleBody?.paymentPayload?.accepted?.payTo === PROVIDER_WALLET && settleBody?.paymentPayload?.accepted?.amount === '75000');
  const providerLc = PROVIDER_WALLET.toLowerCase();
  check('(6) stats merchant:<provider-lc> paid_calls >=1', Number(env.NANOTAB_STATS._m.get(`merchant:${providerLc}`) ?? 0) >= 1, env.NANOTAB_STATS._m.get(`merchant:${providerLc}`));
  check('(6) stats api-provider-calls:<slug> >=1', Number(env.NANOTAB_STATS._m.get('api-provider-calls:demo-api') ?? 0) >= 1);
  check('(6) env merchant counter untouched by provider call', env.NANOTAB_STATS._m.get(`merchant:${MERCHANT.toLowerCase()}`) === undefined);
  const statsRes = await call('/stats', env);
  const stats = await statsRes.json();
  check('(6) /stats api_providers=1, existing fields intact', stats.api_providers === 1 && stats.total_paid_calls >= 1 && Array.isArray(stats.by_merchant), JSON.stringify(stats).slice(0, 300));
}

// (7) Upstream 500 + valid payment -> 502 upstream_error, NO settle.
{
  reset();
  state.upstreamHandler = () => ({ status: 500, text: 'boom', contentType: 'text/plain' });
  const r = await call('/api/demo-api', env, fakeCtx(), { headers: { 'PAYMENT-SIGNATURE': PAY_B64 } });
  const body = await r.json();
  check('(7) upstream 500 -> 502 upstream_error+upstream_status', r.status === 502 && body.error === 'upstream_error' && body.upstream_status === 500, JSON.stringify(body));
  check('(7) settle NOT called on upstream error', state.cdpSettle === 0 && state.cdpVerify === 1);
}

// (8) Unknown slug 404; disable -> 503 + directory exclusion; delete -> 404.
{
  let r = await call('/api/nope', env);
  let body = await r.json();
  check('(8) unknown slug /api/nope -> 404 api_not_found', r.status === 404 && body.error === 'api_not_found', JSON.stringify(body));

  r = await call('/v1/apis/demo-api/disable', env, fakeCtx(), { method: 'POST' });
  check('(8) disable without key -> 401', r.status === 401);

  r = await call('/v1/apis/demo-api/disable', env, fakeCtx(), { method: 'POST', headers: { 'X-Agent-Key': REG_KEY } });
  let text = await r.text();
  body = JSON.parse(text);
  check('(8) disable with key -> 200 enabled:false, no secret', r.status === 200 && body.enabled === false && !text.includes(UPSTREAM_SECRET) && !text.includes('upstream_auth_secret'), `status=${r.status} ${text.slice(0, 200)}`);

  r = await call('/api/demo-api', env);
  body = await r.json();
  check('(8) disabled /api/<slug> -> 503 api_disabled', r.status === 503 && body.error === 'api_disabled', JSON.stringify(body));

  r = await call('/v1/apis', env);
  const list = await r.json();
  check('(8) /v1/apis excludes disabled provider', !(list.apis ?? []).some((a) => a.slug === 'demo-api') && list.count === 0, JSON.stringify(list).slice(0, 200));

  r = await call('/v1/apis/demo-api', env);
  check('(8) disabled detail -> 404', r.status === 404 && (await r.json()).error === 'api_not_found');

  r = await call('/v1/apis/demo-api', env, fakeCtx(), { method: 'DELETE' });
  check('(8) delete without key -> 401', r.status === 401);

  r = await call('/v1/apis/demo-api', env, fakeCtx(), { method: 'DELETE', headers: { 'X-Agent-Key': REG_KEY } });
  body = await r.json();
  check('(8) delete with key -> 200 deleted:true', r.status === 200 && body.deleted === true && body.slug === 'demo-api', JSON.stringify(body));

  r = await call('/v1/apis/demo-api', env);
  check('(8) deleted detail -> 404', r.status === 404 && (await r.json()).error === 'api_not_found');

  r = await call('/v1/apis/demo-api', env, fakeCtx(), { method: 'DELETE', headers: { 'X-Agent-Key': REG_KEY } });
  check('(8) delete missing -> 404', r.status === 404);
}

// OpenAPI carries the new provider paths alongside existing ones.
{
  const r = await call('/openapi.json', env);
  const doc = await r.json();
  check('openapi has provider paths + intact existing paths', !!doc.paths['/api/{slug}'] && !!doc.paths['/v1/apis'] && !!doc.paths['/v1/apis/register']
    && !!doc.paths['/cdp/report'] && !!doc.paths['/companieshouse/snapshot'] && !!doc.paths['/stats']);
  check('openapi /api/{slug} slug path param + 402', doc.paths['/api/{slug}'].get.parameters?.[0]?.in === 'path' && !!doc.paths['/api/{slug}'].get.responses['402'] && !!doc.paths['/api/{slug}'].get.responses['200']);
}

process.exit(fail ? 1 : 0);
