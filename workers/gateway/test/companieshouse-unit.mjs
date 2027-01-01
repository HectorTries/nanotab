// Companies House route unit tests — run WITHOUT network or funds:
//   npm run test:ch   (node test/companieshouse-unit.mjs)
// Imports the gateway worker directly (node type stripping), stubs global
// fetch distinctly: CDP facilitator (api.cdp.coinbase.com) vs Companies
// House upstream (api.company-information.service.gov.uk). No real paid
// calls, no real CH API key (fake test key only).
import worker from '../src/index.ts';

const MERCHANT = '0xc47b6d6a4137373ab169aeeedb95971d4939ef0b';
const BUYER = '0x492100000000000000000000000000000000bd89';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const CH_KEY = 'test-ch-key-do-not-use';
// Throwaway Ed25519 seed||pub (64B) so cdpJwt can sign in Node.
const kp = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
const spki = new Uint8Array(await crypto.subtle.exportKey('spki', kp.publicKey));
const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', kp.privateKey));
const cdpSecret = Buffer.from(Buffer.concat([pkcs8.subarray(pkcs8.length - 32), spki.subarray(spki.length - 32)])).toString('base64');

let fail = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? 'PASS' : 'FAIL'} ${name} ${extra}`); if (!cond) fail++; };

const state = {
  chHandler: () => ({ status: 500, json: { error: 'no fixture set' } }),
  chCalls: [],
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
  if (u.includes('api.company-information.service.gov.uk')) {
    state.chCalls.push({ url: u, auth: init.headers?.authorization ?? init.headers?.Authorization ?? null });
    const r = state.chHandler(u);
    return Response.json(r.json ?? {}, { status: r.status });
  }
  // Base RPC candidates for /cdp/report: fail every call (best-effort null).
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

function fakeCacheAPI() {
  const m = new Map();
  return {
    _m: m,
    async match(req) {
      const hit = m.get(req.url);
      if (!hit) return null;
      return new Response(hit.body, { headers: hit.headers });
    },
    async put(req, res) {
      const body = await res.text();
      const headers = {};
      res.headers.forEach((v, k) => { headers[k] = v; });
      m.set(req.url, { body, headers });
    },
  };
}

function makeEnv(over = {}) {
  return {
    ORIGIN_URL: 'https://origin.nanotab.dev',
    PRICE_USD_CENTS: '5',
    MERCHANT_WALLET: MERCHANT,
    CDP_API_KEY_ID: 'test-cdp-key-id',
    CDP_API_KEY_SECRET: cdpSecret,
    COMPANIES_HOUSE_API_KEY: CH_KEY,
    NANOTAB_STATS: fakeKV(),
    ...over,
  };
}

const PAY_HEADER = JSON.stringify({ payload: { signature: '0x' + '11'.repeat(65), authorization: { from: BUYER } } });
const call = (path, env, ctx = fakeCtx(), paid = false) =>
  worker.fetch(new Request(`https://gateway.nanotab.dev${path}`, paid ? { headers: { 'PAYMENT-SIGNATURE': PAY_HEADER } } : {}), env, ctx);

const reset = () => { state.chCalls = []; state.cdpVerify = 0; state.cdpSettle = 0; state.cdpBodies = []; state.chHandler = () => ({ status: 500, json: {} }); };

const SNAPSHOT_FIXTURE = {
  company_number: '00000001',
  company_name: 'SAMPLE LIMITED',
  company_status: 'active',
  company_status_detail: 'active',
  type: 'ltd',
  date_of_creation: '2000-01-01',
  dissolution_date: null,
  registered_office_address: { address_line_1: '1 Sample Street', locality: 'London', postal_code: 'SW1A 1AA', country: 'United Kingdom' },
  sic_codes: ['68100'],
  accounts: { next_accounts_due: '2026-06-01', overdue: true },
  confirmation_statement: { next_due: '2027-01-15', overdue: false },
};

// (a) Missing CH key -> 503 companieshouse_not_configured, NO challenge.
{
  reset();
  const env = makeEnv({ COMPANIES_HOUSE_API_KEY: '' });
  let r = await call('/companieshouse/snapshot?company_number=00000001', env);
  let body = await r.json();
  check('(a) missing CH key -> 503', r.status === 503 && body.error === 'companieshouse_not_configured', JSON.stringify(body));
  check('(a) no payment challenge served', !r.headers.get('Payment-Required') && !body.accepts);
  r = await call('/companieshouse/changes?company_number=00000001&since=2026-01-01', env, fakeCtx(), true);
  body = await r.json();
  check('(a) changes missing key (paid probe) -> 503, facilitator untouched', r.status === 503 && body.error === 'companieshouse_not_configured' && state.cdpVerify === 0 && state.cdpSettle === 0);
  check('(a) upstream untouched', state.chCalls.length === 0);
  const env2 = makeEnv({ COMPANIES_HOUSE_API_KEY: undefined });
  r = await call('/companieshouse/snapshot?company_number=00000001', env2);
  check('(a) unset CH key -> 503', r.status === 503);
}

// (b) Invalid input -> 400, filtered before any payment/upstream work.
{
  reset();
  const env = makeEnv();
  for (const bad of ['', '123', 'ABCDEFGH', 'SC12345', '123456789', '0000 001']) {
    const r = await call(`/companieshouse/snapshot?company_number=${encodeURIComponent(bad)}`, env);
    const body = await r.json();
    check(`(b) invalid company_number ${JSON.stringify(bad)} -> 400`, r.status === 400 && body.error === 'invalid_company_number');
  }
  let r = await call('/companieshouse/snapshot', env);
  check('(b) missing company_number -> 400', r.status === 400 && (await r.json()).error === 'invalid_company_number');
  r = await call('/companieshouse/changes?company_number=00000001&since=not-a-date', env);
  check('(b) invalid since format -> 400', r.status === 400 && (await r.json()).error === 'invalid_since');
  r = await call('/companieshouse/changes?company_number=00000001&since=2026-02-30', env);
  check('(b) impossible since date -> 400', r.status === 400 && (await r.json()).error === 'invalid_since');
  check('(b) nothing charged/fetched for invalid input', state.cdpVerify === 0 && state.chCalls.length === 0);
}

// Unpaid probes: 402 shape, base64 Payment-Required, bazaar metadata.
{
  reset();
  const env = makeEnv();
  let r = await call('/companieshouse/snapshot?company_number=00000001', env);
  let body = await r.json();
  const hdr = JSON.parse(Buffer.from(r.headers.get('Payment-Required') ?? '', 'base64').toString());
  check('probe snapshot -> 402 $0.05 eip155:8453 USDC payTo', r.status === 402 && body.accepts[0].amount === '50000' && body.accepts[0].network === 'eip155:8453' && String(body.accepts[0].asset).toLowerCase() === USDC.toLowerCase() && body.accepts[0].payTo === MERCHANT);
  check('probe Payment-Required header mirrors body (base64)', hdr.accepts?.[0]?.amount === '50000' && hdr.resource?.url === 'https://gateway.nanotab.dev/companieshouse/snapshot');
  check('probe snapshot bazaar info+schema', body.extensions.bazaar.info.seller === 'NanoTab' && body.extensions.bazaar.info.input.queryParams.companyNumber === '00000001' && body.extensions.bazaar.info.output.example.company_name === 'SAMPLE LIMITED' && body.extensions.bazaar.schema.properties.input.properties.queryParams.required.includes('companyNumber'));
  check('probe desc prefixed NanoTab:', body.resource.description.startsWith('NanoTab:'));
  r = await call('/companieshouse/changes?company_number=ab123456&since=2026-01-01', env);
  body = await r.json();
  check('probe changes -> 402 $0.02', r.status === 402 && body.accepts[0].amount === '20000' && body.resource.url === 'https://gateway.nanotab.dev/companieshouse/changes');
  check('probe changes bazaar sample output', body.extensions.bazaar.info.output.example.items[0].transaction_id === 'MzAwMDAwMDAwMWE');
  r = await call('/cdp/report', env);
  body = await r.json();
  check('flagship /cdp/report probe intact after refactor', r.status === 402 && body.accepts[0].amount === '10000' && body.resource.url === 'https://gateway.nanotab.dev/cdp/report');
}

// (c) Valid snapshot: normalised shape incl. risk_flags for overdue accounts.
{
  reset();
  state.chHandler = (u) => u.endsWith('/company/00000001') ? { status: 200, json: SNAPSHOT_FIXTURE } : { status: 404, json: {} };
  const env = makeEnv();
  const ctx = fakeCtx();
  const r = await call('/companieshouse/snapshot?company_number=00000001', env, ctx, true);
  const body = await r.json();
  await ctx.flush();
  check('(c) snapshot paid -> 200 normalised', r.status === 200 && body.company_number === '00000001' && body.company_name === 'SAMPLE LIMITED' && body.company_status === 'active' && body.type === 'ltd', JSON.stringify(body).slice(0, 160));
  check('(c) snapshot nested fields', body.date_of_creation === '2000-01-01' && body.sic_codes[0] === '68100' && body.accounts.next_accounts_due === '2026-06-01' && body.accounts.overdue === true && body.confirmation_statement.next_due === '2027-01-15' && body.confirmation_statement.overdue === false && body.registered_office_address.locality === 'London');
  check('(c) risk_flags includes accounts_overdue only', body.risk_flags.includes('accounts_overdue') && !body.risk_flags.includes('dissolved') && !body.risk_flags.includes('confirmation_overdue'));
  check('(c) is_disolved false + attribution', body.is_disolved === false && body.source === 'Companies House' && !Number.isNaN(Date.parse(body.retrieved_at)));
  check('(c) settled-cdp headers + cache MISS + cache-control', r.headers.get('x-nanotab') === 'settled-cdp' && r.headers.get('x-nanotab-cache') === 'MISS' && r.headers.get('cache-control') === 'public, max-age=3600');
  const pr = JSON.parse(Buffer.from(r.headers.get('Payment-Response') ?? '', 'base64').toString());
  check('(c) Payment-Response success', pr.success === true && pr.transaction === '0x' + 'ab'.repeat(32));
  check('(c) exactly one upstream call, Basic auth server-side', state.chCalls.length === 1 && state.chCalls[0].auth === `Basic ${btoa(`${CH_KEY}:`)}`);
  const settleBody = state.cdpBodies.find((b) => b.url.includes('/x402/settle'))?.body;
  check('(c) settle carries server accepted ($0.05) + bazaar', settleBody?.paymentPayload?.accepted?.amount === '50000' && settleBody?.paymentPayload?.extensions?.bazaar?.info?.seller === 'NanoTab');
  check('(c) stats mirror flagship shape', env.NANOTAB_STATS._m.get('total_paid_calls') === '1' && env.NANOTAB_STATS._m.get('total_volume_usdc_units') === '50000');
  check('(c) key never echoed in response', !JSON.stringify(body).includes(CH_KEY));

  // Dissolved + dormant + confirmation-overdue derivations.
  state.chHandler = () => ({ status: 200, json: { ...SNAPSHOT_FIXTURE, company_number: '00000002', dissolution_date: '2025-03-01', company_status: 'dissolved', accounts: { overdue: false }, confirmation_statement: { overdue: true }, company_status_detail: 'dissolved' } });
  let r2 = await call('/companieshouse/snapshot?company_number=00000002', makeEnv(), fakeCtx(), true);
  let b2 = await r2.json();
  check('(c) dissolved company flags', b2.is_disolved === true && b2.risk_flags.includes('dissolved') && b2.risk_flags.includes('confirmation_overdue') && !b2.risk_flags.includes('accounts_overdue'));
  state.chHandler = () => ({ status: 200, json: { ...SNAPSHOT_FIXTURE, company_number: '00000003', company_status_detail: 'dormant', accounts: { overdue: false } } });
  r2 = await call('/companieshouse/snapshot?company_number=00000003', makeEnv(), fakeCtx(), true);
  b2 = await r2.json();
  check('(c) dormant flag from status_detail', b2.risk_flags.includes('dormant') && b2.is_disolved === false);
}

// (d) Changes: since filter + 50 cap + default since (90 days).
{
  reset();
  const items = [
    { date: '2025-12-31', type: 'AA', description: 'old accounts', transaction_id: 'OLD1' },
    { date: '2026-01-01', type: 'AA', description: 'on-since accounts', transaction_id: 'ON1' },
    { date: '2026-06-15', type: 'CS01', description: 'confirmation statement', transaction_id: 'NEW1' },
  ];
  state.chHandler = () => ({ status: 200, json: { items, items_per_page: 50, start_index: 0, total_results: 3 } });
  let r = await call('/companieshouse/changes?company_number=00000001&since=2026-01-01', makeEnv(), fakeCtx(), true);
  let body = await r.json();
  check('(d) changes filters on/after since', r.status === 200 && body.since === '2026-01-01' && body.count === 2 && body.items[0].transaction_id === 'ON1' && body.items[1].transaction_id === 'NEW1', JSON.stringify(body).slice(0, 200));
  check('(d) has_more false on short page (total_results == raw items, despite since filter)', body.has_more === false, `has_more=${body.has_more}`);
  check('(d) changes normalised fields + attribution', body.items[0].date === '2026-01-01' && body.items[0].type === 'AA' && body.items[0].description === 'on-since accounts' && body.source === 'Companies House' && !Number.isNaN(Date.parse(body.retrieved_at)));
  check('(d) one upstream call with items_per_page=50', state.chCalls.length === 1 && state.chCalls[0].url.includes('items_per_page=50') && state.chCalls[0].url.includes('start_index=0'));

  const many = Array.from({ length: 60 }, (_, i) => ({ date: '2026-06-01', type: 'AA', description: `filing ${i}`, transaction_id: `T${i}` }));
  state.chHandler = () => ({ status: 200, json: { items: many } });
  r = await call('/companieshouse/changes?company_number=00000001&since=2026-01-01', makeEnv(), fakeCtx(), true);
  body = await r.json();
  check('(d) changes caps at 50 items', body.count === 50 && body.items.length === 50 && body.items[49].transaction_id === 'T49');
  check('(d) has_more true on full page (>=50 raw items)', body.has_more === true, `has_more=${body.has_more}`);

  // Known total beyond the raw page fetched => has_more true even on a short page.
  state.chHandler = () => ({ status: 200, json: { items: [{ date: '2026-06-15', type: 'CS01', description: 'confirmation statement', transaction_id: 'NEW1' }], total_results: 99 } });
  r = await call('/companieshouse/changes?company_number=00000001&since=2026-01-01', makeEnv(), fakeCtx(), true);
  body = await r.json();
  check('(d) has_more true when total_results exceeds raw items fetched', body.has_more === true && body.count === 1, `has_more=${body.has_more}`);

  const today = new Date().toISOString().slice(0, 10);
  const dflt = new Date(Date.now() - 90 * 86_400_000).toISOString().slice(0, 10);
  state.chHandler = () => ({ status: 200, json: { items: [{ date: today, type: 'AA', description: 'recent', transaction_id: 'R1' }, { date: '2020-01-01', type: 'AA', description: 'ancient', transaction_id: 'A1' }] } });
  r = await call('/companieshouse/changes?company_number=00000001', makeEnv(), fakeCtx(), true);
  body = await r.json();
  check('(d) absent since defaults to 90 days ago', body.since === dflt && body.count === 1 && body.items[0].transaction_id === 'R1', `since=${body.since} want=${dflt}`);
}

// (e) Upstream 404 -> 404 company_not_found (no settlement taken).
// (f) Upstream 429 -> 502 upstream_rate_limited (no settlement taken).
{
  reset();
  state.chHandler = () => ({ status: 404, json: { error: 'Company not found' } });
  let r = await call('/companieshouse/snapshot?company_number=99999999', makeEnv(), fakeCtx(), true);
  let body = await r.json();
  check('(e) upstream 404 -> 404 company_not_found', r.status === 404 && body.error === 'company_not_found', JSON.stringify(body));
  check('(e) no settlement charged on not-found', state.cdpSettle === 0 && state.cdpVerify === 1);
  r = await call('/companieshouse/changes?company_number=99999999&since=2026-01-01', makeEnv(), fakeCtx(), true);
  body = await r.json();
  check('(e) changes upstream 404 -> 404 company_not_found', r.status === 404 && body.error === 'company_not_found' && state.cdpSettle === 0);

  reset();
  state.chHandler = () => ({ status: 429, json: {} });
  r = await call('/companieshouse/snapshot?company_number=00000001', makeEnv(), fakeCtx(), true);
  body = await r.json();
  check('(f) upstream 429 -> 502 upstream_rate_limited', r.status === 502 && body.error === 'upstream_rate_limited', JSON.stringify(body));
  check('(f) no settlement charged on rate limit', state.cdpSettle === 0);
  state.chHandler = () => ({ status: 503, json: {} });
  r = await call('/companieshouse/snapshot?company_number=00000001', makeEnv(), fakeCtx(), true);
  body = await r.json();
  check('(f) other upstream errors -> 502 upstream_unavailable', r.status === 502 && body.error === 'upstream_unavailable' && state.cdpSettle === 0);
}

// Cache: second paid call HITs (payment still taken, upstream spared).
{
  reset();
  globalThis.caches = { default: fakeCacheAPI() };
  state.chHandler = () => ({ status: 200, json: SNAPSHOT_FIXTURE });
  const env = makeEnv();
  const ctx1 = fakeCtx();
  let r = await call('/companieshouse/snapshot?company_number=00000001', env, ctx1, true);
  await r.json();
  await ctx1.flush();
  check('cache first paid call MISS, one upstream fetch', r.headers.get('x-nanotab-cache') === 'MISS' && state.chCalls.length === 1);
  const ctx2 = fakeCtx();
  r = await call('/companieshouse/snapshot?company_number=00000001', env, ctx2, true);
  const body = await r.json();
  check('cache second paid call HIT, still settled', r.status === 200 && r.headers.get('x-nanotab-cache') === 'HIT' && r.headers.get('x-nanotab') === 'settled-cdp' && body.company_name === 'SAMPLE LIMITED');
  check('cache HIT spares upstream quota, payment still taken', state.chCalls.length === 1 && state.cdpSettle === 2);
  r = await call('/companieshouse/snapshot?company_number=00000009', env, fakeCtx(), true);
  check('cache different company -> MISS', r.headers.get('x-nanotab-cache') === 'MISS' && state.chCalls.length === 2);
  globalThis.caches = undefined;
}

// OpenAPI carries both new paths alongside existing ones.
{
  const env = makeEnv();
  const r = await call('/openapi.json', env);
  const doc = await r.json();
  check('openapi has CH paths + intact flagship/stats', !!doc.paths['/companieshouse/snapshot'] && !!doc.paths['/companieshouse/changes'] && !!doc.paths['/cdp/report'] && !!doc.paths['/stats'] && !!doc.paths['/']);
  check('openapi CH prices $0.05/$0.02', doc.paths['/companieshouse/snapshot'].get['x-payment-info'].price.amount === '0.05' && doc.paths['/companieshouse/changes'].get['x-payment-info'].price.amount === '0.02');
}

process.exit(fail ? 1 : 0);
