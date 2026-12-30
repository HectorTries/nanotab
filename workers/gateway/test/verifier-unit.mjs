// Verifier route unit tests — run WITHOUT network or funds:
//   npm run test:verify   (node test/verifier-unit.mjs)
// Imports the gateway worker directly (node type stripping), stubs global
// fetch distinctly: CDP facilitator (api.cdp.coinbase.com) vs target probe
// (any other URL, fixture handler controlled per case). No real paid calls.
import worker from '../src/index.ts';

const MERCHANT = '0xc47b6d6a4137373ab169aeeedb95971d4939ef0b';
const BUYER = '0x492100000000000000000000000000000000bd89';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const TARGET_PAYTO = '0x1111111111111111111111111111111111111111';
// Throwaway Ed25519 seed||pub (64B) so cdpJwt can sign in Node.
const kp = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
const spki = new Uint8Array(await crypto.subtle.exportKey('spki', kp.publicKey));
const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', kp.privateKey));
const cdpSecret = Buffer.from(Buffer.concat([pkcs8.subarray(pkcs8.length - 32), spki.subarray(spki.length - 32)])).toString('base64');

let fail = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? 'PASS' : 'FAIL'} ${name} ${extra}`); if (!cond) fail++; };

const state = {
  probeHandler: () => new Response(JSON.stringify({ error: 'no fixture set' }), { status: 500, headers: { 'content-type': 'application/json' } }),
  probeCalls: [],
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
  state.probeCalls.push({ url: u, method: init.method ?? 'GET', headers: init.headers ?? {}, redirect: init.redirect ?? null });
  return state.probeHandler(u, init);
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
    NANOTAB_STATS: fakeKV(),
    ...over,
  };
}

const PAY_HEADER = JSON.stringify({ payload: { signature: '0x' + '11'.repeat(65), authorization: { from: BUYER } } });
const call = (path, env, ctx = fakeCtx(), paid = false) =>
  worker.fetch(new Request(`https://gateway.nanotab.dev${path}`, paid ? { headers: { 'PAYMENT-SIGNATURE': PAY_HEADER } } : {}), env, ctx);
const verifyCall = (target, env, ctx = fakeCtx(), paid = false) =>
  call(target === null ? '/verify/endpoint' : `/verify/endpoint?url=${encodeURIComponent(target)}`, env, ctx, paid);

const reset = () => {
  state.probeCalls = [];
  state.cdpVerify = 0;
  state.cdpSettle = 0;
  state.cdpBodies = [];
  state.probeHandler = () => new Response(JSON.stringify({ error: 'no fixture set' }), { status: 500 });
};

const TARGET = 'https://example.com/paid-resource';
function fixtureChallenge(over = {}) {
  return {
    x402Version: 2,
    resource: { url: TARGET, description: 'Sample paid resource', mimeType: 'application/json' },
    accepts: [{
      scheme: 'exact', network: 'eip155:8453', amount: '10000', maxAmountRequired: '10000',
      asset: USDC, payTo: TARGET_PAYTO, maxTimeoutSeconds: 300, mimeType: 'application/json',
    }],
    extensions: { bazaar: { info: { input: { type: 'http', method: 'GET', queryParams: {} }, output: { type: 'json', example: { ok: true } } }, schema: { type: 'object' } } },
    ...over,
  };
}

// (a) Invalid inputs -> 400 invalid_url BEFORE any challenge/facilitator/probe.
{
  reset();
  const env = makeEnv();
  const cases = [
    ['missing url', null],
    ['empty url', ''],
    ['http url', 'http://example.com/paid-resource'],
    ['localhost', 'https://localhost/x'],
    ['127/8', 'https://127.0.0.1/x'],
    ['192.168/16', 'https://192.168.1.5/x'],
    ['ipv6 ::1', 'https://[::1]/x'],
    ['.local', 'https://foo.local/x'],
    ['10/8', 'https://10.0.0.9/x'],
    ['over-length', 'https://example.com/' + 'a'.repeat(2100)],
    ['172.16/12', 'https://172.31.0.5/x'],
    ['169.254/16', 'https://169.254.169.254/latest/meta-data'],
    ['0/8', 'https://0.0.0.0/x'],
    ['ipv6 fc00::/7', 'https://[fd12::1]/x'],
    ['ipv6 fe80::/10', 'https://[fe80::1]/x'],
    ['ipv4-mapped loopback', 'https://[::ffff:127.0.0.1]/x'],
    ['credentials', 'https://user:pass@example.com/x'],
  ];
  for (const [label, target] of cases) {
    const r = await verifyCall(target, env);
    const body = await r.json();
    check(`(a) ${label} -> 400 invalid_url`, r.status === 400 && body.error === 'invalid_url', JSON.stringify(body));
    check(`(a) ${label} -> no Payment-Required challenge`, !r.headers.get('Payment-Required'));
  }
  const paidBad = await verifyCall('https://localhost/x', env, fakeCtx(), true);
  check('(a) paid invalid url -> 400 before facilitator', paidBad.status === 400 && (await paidBad.json()).error === 'invalid_url');
  check('(a) facilitator and probe never called for invalid input', state.cdpVerify === 0 && state.cdpSettle === 0 && state.probeCalls.length === 0);
}

// (b) 402 target with base64 Payment-Required header + valid payment -> 200 report.
{
  reset();
  const challenge = fixtureChallenge();
  state.probeHandler = () => new Response(JSON.stringify({ error: 'payment required' }), {
    status: 402,
    headers: { 'payment-required': btoa(JSON.stringify(challenge)), 'content-type': 'application/json' },
  });
  const env = makeEnv();
  const ctx = fakeCtx();
  const r = await verifyCall(TARGET, env, ctx, true);
  const body = await r.json();
  await ctx.flush();
  check('(b) 402 target -> 200 report', r.status === 200 && body.reachable === true && body.isX402 === true && body.httpStatus === 402, JSON.stringify(body).slice(0, 200));
  check('(b) decodedVia header + checks', body.decodedVia === 'header' && body.checks.responds === true && body.checks.returns402 === true && body.checks.paymentRequiredParseable === true && body.checks.hasAccepts === true && body.checks.hasResourceUrl === true && body.checks.hasBazaar === true);
  check('(b) derived priceUsd/payTo/networks', body.priceUsd === 0.01 && body.payTo === TARGET_PAYTO && body.networks.includes('eip155:8453') && body.bazaarPresent === true);
  check('(b) paymentRequired echoed', body.paymentRequired?.accepts?.[0]?.amount === '10000' && body.paymentRequired?.resource?.url === TARGET && body.source === 'NanoTab verifier');
  check('(b) settle called once (verify once)', state.cdpSettle === 1 && state.cdpVerify === 1);
  check('(b) probe was one unpaid GET with verifier UA', state.probeCalls.length === 1 && state.probeCalls[0].url === TARGET && state.probeCalls[0].method === 'GET' && state.probeCalls[0].headers['user-agent'] === 'NanoTabEndpointVerifier/1.0' && state.probeCalls[0].redirect === 'manual');
  check('(b) settled-cdp headers + Payment-Response', r.headers.get('x-nanotab') === 'settled-cdp' && JSON.parse(Buffer.from(r.headers.get('Payment-Response') ?? '', 'base64').toString()).success === true);
  const settleBody = state.cdpBodies.find((b) => b.url.includes('/x402/settle'))?.body;
  check('(b) settle carries server accepted ($0.05) + bazaar', settleBody?.paymentPayload?.accepted?.amount === '50000' && settleBody?.paymentPayload?.extensions?.bazaar?.info?.input?.queryParams?.url === 'https://example.com/paid-resource');
  check('(b) stats recorded $0.05', env.NANOTAB_STATS._m.get('total_paid_calls') === '1' && env.NANOTAB_STATS._m.get('total_volume_usdc_units') === '50000');
  check('(b) latency + retrievedAt present', typeof body.latencyMs === 'number' && body.latencyMs >= 0 && !Number.isNaN(Date.parse(body.retrievedAt)));
}

// (c) 200 non-x402 target -> envelope with nulls, still settles after probe.
{
  reset();
  state.probeHandler = () => Response.json({ hello: 'world' }, { status: 200 });
  const r = await verifyCall(TARGET, makeEnv(), fakeCtx(), true);
  const body = await r.json();
  check('(c) 200 target -> 200 envelope isX402 false', r.status === 200 && body.isX402 === false && body.httpStatus === 200 && body.checks.returns402 === false);
  check('(c) no paymentRequired/decodedVia', body.paymentRequired === null && body.decodedVia === null && body.checks.paymentRequiredParseable === false && body.checks.hasAccepts === false && body.checks.hasBazaar === false);
  check('(c) derived fields null/empty', body.priceUsd === null && body.payTo === null && body.networks.length === 0 && body.bazaarPresent === false);
  check('(c) settled once', state.cdpSettle === 1);
}

// Body-decoded challenge (no header) + valid redirect + sanitization caps.
{
  reset();
  state.probeHandler = () => Response.json(fixtureChallenge(), { status: 402 });
  let r = await verifyCall(TARGET, makeEnv(), fakeCtx(), true);
  let body = await r.json();
  check('(extra) body challenge decodedVia body', r.status === 200 && body.decodedVia === 'body' && body.isX402 === true && body.priceUsd === 0.01);

  reset();
  state.probeHandler = (u) => u.endsWith('/start')
    ? new Response(null, { status: 302, headers: { location: '/final' } })
    : Response.json(fixtureChallenge(), { status: 402 });
  r = await verifyCall('https://example.com/start', makeEnv(), fakeCtx(), true);
  body = await r.json();
  check('(extra) valid relative redirect followed', r.status === 200 && body.isX402 === true && state.probeCalls.length === 2 && state.probeCalls[1].url === 'https://example.com/final');
  check('(extra) redirect case settled once', state.cdpSettle === 1);

  reset();
  const many = fixtureChallenge({
    resource: { url: TARGET, description: 'd'.repeat(300), mimeType: 'application/json' },
    accepts: Array.from({ length: 12 }, (_, i) => ({
      scheme: 'exact', network: `eip155:${8000 + i}`, amount: '10000', asset: USDC, payTo: TARGET_PAYTO, description: 'x'.repeat(300),
    })),
  });
  state.probeHandler = () => new Response(JSON.stringify({ error: 'payment required' }), { status: 402, headers: { 'payment-required': btoa(JSON.stringify(many)) } });
  r = await verifyCall(TARGET, makeEnv(), fakeCtx(), true);
  body = await r.json();
  check('(extra) untrusted strings truncated to 200', body.paymentRequired.resource.description.length <= 200 && body.paymentRequired.accepts[0].description.length <= 200);
  check('(extra) untrusted arrays capped at 10', Array.isArray(body.paymentRequired.accepts) && body.paymentRequired.accepts.length === 10);
}

// (d) Probe errors -> 502 before settle (buyer not charged).
{
  reset();
  state.probeHandler = () => { const e = new Error('The operation was aborted'); e.name = 'AbortError'; throw e; };
  let r = await verifyCall(TARGET, makeEnv(), fakeCtx(), true);
  let body = await r.json();
  check('(d) AbortError -> 502 probe_timeout', r.status === 502 && body.error === 'probe_timeout', JSON.stringify(body));
  check('(d) timeout: settle NOT called', state.cdpSettle === 0 && state.cdpVerify === 1);

  reset();
  state.probeHandler = () => { throw new Error('ECONNREFUSED'); };
  r = await verifyCall(TARGET, makeEnv(), fakeCtx(), true);
  body = await r.json();
  check('(d) generic throw -> 502 probe_unreachable', r.status === 502 && body.error === 'probe_unreachable', JSON.stringify(body));
  check('(d) unreachable: settle NOT called', state.cdpSettle === 0);
}

// (e) Redirect to private/metadata target -> 400, private never fetched, no settle.
{
  reset();
  state.probeHandler = () => new Response(null, { status: 302, headers: { location: 'https://169.254.169.254/latest/meta-data' } });
  const r = await verifyCall('https://example.com/redirector', makeEnv(), fakeCtx(), true);
  const body = await r.json();
  check('(e) blocked redirect -> 400 invalid_url', r.status === 400 && body.error === 'invalid_url', JSON.stringify(body));
  check('(e) private target never fetched', state.probeCalls.length === 1 && state.probeCalls[0].url === 'https://example.com/redirector');
  check('(e) no settle on blocked redirect', state.cdpSettle === 0);
}

// (f) Unpaid valid url -> 402 challenge $0.05 + bazaar; OpenAPI lists the route.
{
  reset();
  const env = makeEnv();
  const r = await verifyCall(TARGET, env);
  const body = await r.json();
  const hdr = JSON.parse(Buffer.from(r.headers.get('Payment-Required') ?? '', 'base64').toString());
  check('(f) unpaid valid -> 402 $0.05 eip155:8453 USDC payTo merchant', r.status === 402 && body.accepts[0].amount === '50000' && body.accepts[0].network === 'eip155:8453' && String(body.accepts[0].asset).toLowerCase() === USDC.toLowerCase() && body.accepts[0].payTo === MERCHANT);
  check('(f) Payment-Required header mirrors body', hdr.accepts?.[0]?.amount === '50000' && hdr.resource?.url === 'https://gateway.nanotab.dev/verify/endpoint');
  check('(f) bazaar present with url input + schema required', !!body.extensions.bazaar && body.extensions.bazaar.info.input.queryParams.url === 'https://example.com/paid-resource' && body.extensions.bazaar.schema.properties.input.properties.queryParams.required.includes('url'));
  check('(f) bazaar sample output shape (fake)', body.extensions.bazaar.info.output.example.isX402 === true && body.extensions.bazaar.info.output.example.httpStatus === 402 && body.extensions.bazaar.info.output.example.decodedVia === 'header' && body.extensions.bazaar.info.output.example.priceUsd === 0.01 && body.extensions.bazaar.info.output.example.payTo === '0x0000000000000000000000000000000000000000');
  check('(f) desc prefixed NanoTab:', body.resource.description.startsWith('NanoTab:'));
  check('(f) unpaid: facilitator and probe untouched', state.cdpVerify === 0 && state.cdpSettle === 0 && state.probeCalls.length === 0);

  const pubIp = await verifyCall('https://8.8.8.8/x', env);
  check('(f) public IP literal allowed -> 402 not 400', pubIp.status === 402);

  const noCdp = await verifyCall(TARGET, makeEnv({ CDP_API_KEY_ID: '', CDP_API_KEY_SECRET: '' }));
  check('(f) CDP not configured -> 503 cdp_not_configured', noCdp.status === 503 && (await noCdp.json()).error === 'cdp_not_configured' && !noCdp.headers.get('Payment-Required'));

  const oa = await call('/openapi.json', env);
  const doc = await oa.json();
  check('(f) openapi has /verify/endpoint', !!doc.paths['/verify/endpoint']);
  check('(f) openapi summary/price/param', doc.paths['/verify/endpoint'].get.summary.includes('CDP-facilitated') && doc.paths['/verify/endpoint'].get.summary.includes('$0.05') && doc.paths['/verify/endpoint'].get['x-payment-info'].price.amount === '0.05' && doc.paths['/verify/endpoint'].get.parameters[0].name === 'url' && doc.paths['/verify/endpoint'].get.parameters[0].required === true);
  check('(f) openapi responses 200/400/402/502', !!doc.paths['/verify/endpoint'].get.responses['200'] && !!doc.paths['/verify/endpoint'].get.responses['400'] && !!doc.paths['/verify/endpoint'].get.responses['402'] && !!doc.paths['/verify/endpoint'].get.responses['502']);
}

process.exit(fail ? 1 : 0);
