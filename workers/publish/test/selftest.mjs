// Self-test: `node test/selftest.mjs` (npm test). Fully offline —
// drives the publish worker's handlers with mocked KV/R2 env bindings.
import worker from '../src/index.ts';
import { splitPaymentMessage } from '../../../packages/x402-verify/src/index.ts';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const USDC = '0x833589fCD6eDb6E08f4C7c32D4F71B54bda02913';
const WALLET = '0xb157000000000000000000000000000000000001';
const ADMIN = 'test-admin-123';

const mkKV = () => {
  const store = new Map();
  return {
    store,
    get: async (k, type) => {
    if (!store.has(k)) return null;
    const v = store.get(k);
    return type === 'json' ? JSON.parse(v) : v;
  },
    put: async (k, v) => { store.set(k, v); },
    delete: async (k) => { store.delete(k); },
    list: async ({ prefix = '' } = {}) => ({ keys: [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })) }),
  };
};
const mkR2 = () => {
  const store = new Map();
  return {
    store,
    put: async (k, v) => { store.set(k, v); },
    get: async (k) => (store.has(k) ? { body: store.get(k), size: store.get(k).length } : null),
  };
};
const kv = mkKV();
const r2 = mkR2();
const AGENT_SECRET = 'agent-secret-456';
const env = { ADMIN_KEY: ADMIN, AGENT_KEY: AGENT_SECRET, NANOTAB_FEE_BPS: '200', NANOTAB_LISTINGS: kv, NANOTAB_CONTENT: r2 };

let fail = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? 'PASS' : 'FAIL'} ${name} ${extra}`); if (!cond) fail++; };
const req = (path, init = {}) => new Request(`https://nanotab.dev${path}`, init); // canonical host (pay.nanotab.dev 301s page GETs here)
const post = (body, headers = {}) => req('/v1/publish', {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...headers },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});
const good = () => ({
  title: 'Q3 keyword pack', mime: 'text/markdown', price_cents: 10, // $0.10 floor for new listings (1¢ min-fee era)
  merchant_wallet: WALLET, body_b64: Buffer.from('# hello\npaid content').toString('base64'),
  rights_confirmed: true, // required by parsePublishBody (uploader warranty)
});

// --- POST /v1/publish: accountless (no login gate) ---
{
  const cleanup = (slug) => {
    try { kv.store.delete(`r:${slug}`); } catch {}
    try { r2.store.delete(`r/${slug}`); } catch {}
    try { kv.store.delete(`rb:${slug}`); } catch {}
  };
  let r = await worker.fetch(post(good()), env, {});
  let j = await r.json().catch(() => ({}));
  check('publish: no credentials → 201 (no accounts)', r.status === 201 && /^[A-Za-z0-9]{10}$/.test(j.slug || '') && j.url === `https://nanotab.dev/r/${j.slug}`, `status=${r.status}`);
  check('publish: no Set-Cookie issued', !r.headers.get('set-cookie'));
  let rec = j.slug ? JSON.parse(await kv.get(`r:${j.slug}`)) : null;
  check('publish: record live, no owner field', !!rec && rec.owner === undefined && rec.status === 'live' && rec.source === 'paste');
  if (j.slug) {
    const g = await worker.fetch(req(`/r/${j.slug}`), env, {});
    check('publish: anonymous link live instantly → 402 (not 401/403)', g.status === 402);
    cleanup(j.slug);
  }
  // Stray credentials/cookies are ignored: publishing needs zero cookies.
  r = await worker.fetch(post(good(), { 'X-Admin-Key': 'wrong', cookie: 'nt_sess=' + 'a'.repeat(64) }), env, {});
  j = await r.json().catch(() => ({}));
  check('publish: stray cookie/key ignored → 201', r.status === 201 && /^[A-Za-z0-9]{10}$/.test(j.slug || ''), `status=${r.status}`);
  rec = j.slug ? JSON.parse(await kv.get(`r:${j.slug}`)) : null;
  check('publish: stray-credential record has no owner', !!rec && rec.owner === undefined);
  if (j.slug) cleanup(j.slug);
  r = await worker.fetch(post(good()), { ...env, ADMIN_KEY: undefined }, {});
  j = await r.json().catch(() => ({}));
  check('publish: no admin key configured → still 201', r.status === 201 && /^[A-Za-z0-9]{10}$/.test(j.slug || ''), `status=${r.status}`);
  if (j.slug) cleanup(j.slug);
}

// --- POST /v1/publish: validation → 400 ---
{
  const cases = [
    ['bad mime', { ...good(), mime: 'video/mp4' }],
    ['bad wallet', { ...good(), merchant_wallet: '0xZZZ' }],
    ['price 0', { ...good(), price_cents: 0 }],
    ['price 9 (below $0.10 new-listing floor)', { ...good(), price_cents: 9 }],
    ['price 10001', { ...good(), price_cents: 10001 }],
    ['price non-int', { ...good(), price_cents: 1.5 }],
    ['missing title', { ...good(), title: '' }],
    ['bad base64', { ...good(), body_b64: '!!!' }],
    ['oversize', { ...good(), body_b64: Buffer.alloc(1024 * 1024 + 1).toString('base64') }],
  ];
  for (const [name, body] of cases) {
    const r = await worker.fetch(post(body), env, {});
    const j = await r.json().catch(() => ({}));
    check(`publish: ${name} → 400 JSON`, r.status === 400 && typeof j.error === 'string', `status=${r.status}`);
  }
  const r = await worker.fetch(post('not-json{'), env, {});
  check('publish: invalid JSON → 400', r.status === 400);
}

// --- POST /v1/publish: success ---
let slug, url;
{
  const r = await worker.fetch(post(good()), env, {});
  const j = await r.json();
  check('publish: valid → 201', r.status === 201, JSON.stringify(j).slice(0, 120));
  slug = j.slug;
  url = j.url;
  check('publish: slug 10x[alnum]', typeof slug === 'string' && /^[A-Za-z0-9]{10}$/.test(slug));
  check('publish: url = origin/r/slug', url === `https://nanotab.dev/r/${slug}`);
  check('publish: 201 carries page_url + live status',
    j.page_url === `https://nanotab.dev/p/${slug}` && j.status === 'live' && typeof j.abstract === 'string');
  const rec = JSON.parse(await kv.get(`r:${slug}`));
  check('publish: KV record schema (paste, price, wallet, r2_key, 1c min-fee stamp)',
    rec.slug === slug && rec.source === 'paste' && rec.price_cents === '10' && rec.min_fee_units === '10000' &&
    rec.merchant_wallet === WALLET && rec.r2_key === `r/${slug}` &&
    rec.title === 'Q3 keyword pack' && rec.mime === 'text/markdown' &&
    rec.paid_calls === 0 && typeof rec.created_at === 'string');
  const obj = r2.store.get(`r/${slug}`);
  check('publish: R2 bytes stored', obj && Buffer.from(obj).toString() === '# hello\npaid content');
  const mkt = await (await worker.fetch(req('/v1/marketplace.json'), env, {})).json();
  check('publish: marketplace lists slug', Array.isArray(mkt) && mkt.some((e) => e.url === url));
}

// --- GET /r/:slug ---
{
  let r = await worker.fetch(req(`/r/${slug}`), env, {});
  check('get: no X-Payment → 402', r.status === 402);
  const ch = await r.json();
  check('get: 402 shape (v2, eip155:8453, per-listing payTo/amount, canonical url)',
    ch.x402Version === 2 && ch.resource?.url === url &&
    ch.accepts?.[0]?.network === 'eip155:8453' && ch.accepts[0].asset === USDC &&
    ch.accepts[0].payTo === WALLET && ch.accepts[0].amount === '100000' &&
    typeof ch.accepts[0].feeTo === 'string');
  check('get: 402 stamped listing advertises 1c min (feeMin + extra.feeMinUnits)',
    ch.accepts?.[0]?.feeMin === '$0.01' && ch.accepts?.[0]?.extra?.feeMinUnits === '10000');
  check('get: 402 nosniff + sandbox',
    r.headers.get('x-content-type-options') === 'nosniff' &&
    (r.headers.get('content-security-policy') || '').includes('sandbox'));

  r = await worker.fetch(req('/r/doesnotexist'), env, {});
  check('get: unknown slug → 404 JSON', r.status === 404 && typeof (await r.json()).error === 'string');

  // Underpay proof → 402 error.
  const bad = Buffer.from(JSON.stringify({
    amount: '1', to: WALLET, asset: USDC, network: 'base', signature: '0xBAD',
    split: { feeTo: '0xc47b6d6a4137373ab169aeeedb95971d4939ef0b', feeAmount: '200', merchantAmount: '9800' },
  })).toString('base64');
  r = await worker.fetch(req(`/r/${slug}`, { headers: { 'X-Payment': bad } }), env, {});
  check('get: underpay proof → 402', r.status === 402);

  // Valid SIGNED-ONLY proof (no txHash) → FAIL CLOSED: 402 settlement_required,
  // no content, no counter. (Regression: this used to serve 200 authorized-logged.)
  // Settled-path coverage lives in test/settlement-failclosed.mjs (wrangler dev + fake RPC).
  const acct = privateKeyToAccount(generatePrivateKey());
  // Stamped $0.10 listing: fee = max(2% = 2000, 1¢ = 10000) → 10000 / 90000.
  const split = { feeTo: '0xc47b6d6a4137373ab169aeeedb95971d4939ef0b', feeAmount: '10000', merchantAmount: '90000' };
  const proof = {
    amount: '10', to: WALLET, asset: USDC, network: 'base', from: acct.address, split,
    signature: await acct.signMessage({
      message: splitPaymentMessage({ to: WALLET, amount: '10', asset: USDC, feeTo: split.feeTo, feeAmount: split.feeAmount, merchantAmount: split.merchantAmount }),
    }),
  };
  // Pure-2% legs on the stamped listing must REJECT (fee amount wrong, need 10000).
  const pureSplit = { feeTo: split.feeTo, feeAmount: '2000', merchantAmount: '98000' };
  const pureProof = {
    ...proof, split: pureSplit,
    signature: await acct.signMessage({
      message: splitPaymentMessage({ to: WALLET, amount: '10', asset: USDC, feeTo: pureSplit.feeTo, feeAmount: pureSplit.feeAmount, merchantAmount: pureSplit.merchantAmount }),
    }),
  };
  r = await worker.fetch(req(`/r/${slug}`, { headers: { 'X-Payment': Buffer.from(JSON.stringify(pureProof)).toString('base64') } }), env, {});
  const pureBody = await r.text();
  check('get: stamped $0.10 pure-2% proof → 402 fee amount wrong (need 10000)',
    r.status === 402 && pureBody.includes('fee amount wrong (need 10000'), `status=${r.status} body=${pureBody.slice(0, 140)}`);
  const goodPay = Buffer.from(JSON.stringify(proof)).toString('base64');
  r = await worker.fetch(req(`/r/${slug}`, { headers: { 'X-Payment': goodPay } }), env, {});
  const body = await r.text();
  check('get: signed-only proof → 402 settlement_required (no content)',
    r.status === 402 && body.includes('settlement_required') && !body.includes('# hello\npaid content'),
    `status=${r.status} body=${body.slice(0, 120)}`);
  // Payment-Required is standard base64-encoded JSON (x402 v2): decode
  // before asserting header contents (raw-JSON assertions broke when the
  // header moved to base64, matching the gateway fixed pattern).
  let hdrDecoded = '';
  try { hdrDecoded = Buffer.from(r.headers.get('Payment-Required') || '', 'base64').toString('utf8'); } catch { hdrDecoded = ''; }
  check('get: settlement 402 carries base64 Payment-Required header mirroring body',
    hdrDecoded.includes('settlement_required'),
    `hdr[:80]=${hdrDecoded.slice(0, 80)}`);
  {
    const rec0 = JSON.parse(await kv.get(`r:${slug}`));
    check('get: signed-only proof does NOT increment paid_calls', rec0.paid_calls === 0);
  }
}

// --- GET /v1/marketplace.json ---
{
  const r = await worker.fetch(req('/v1/marketplace.json'), env, {});
  const j = await r.json();
  check('marketplace: 200 array with entry',
    r.status === 200 && Array.isArray(j) && j.length === 1 &&
    j[0].url === url && j[0].title === 'Q3 keyword pack' &&
    j[0].price_usd === '0.10' && j[0].mime === 'text/markdown' && j[0].merchant === WALLET,
    JSON.stringify(j).slice(0, 160));
}

// --- Content negotiation: browsers get HTML, agents get JSON ---
{
  const htmlRes = await worker.fetch(req(`/r/${slug}`, { headers: { accept: 'text/html,application/xhtml+xml' } }), env, {});
  const htmlBody = await htmlRes.text();
  check('get: browser Accept → 200 teaser (Free preview + JSON-LD paywall markup)',
    htmlRes.status === 200 && (htmlRes.headers.get('content-type') || '').includes('text/html') &&
    htmlBody.includes('Free preview') && htmlBody.includes('isAccessibleForFree') &&
    htmlBody.includes(`href="https://nanotab.dev/p/${slug}"`) && htmlBody.includes('USDC')); 
  const jsonRes = await worker.fetch(req(`/r/${slug}`, { headers: { accept: 'application/json' } }), env, {});
  check('get: JSON Accept → 402 JSON', jsonRes.status === 402 && (jsonRes.headers.get('content-type') || '').includes('json'));
  const starRes = await worker.fetch(req(`/r/${slug}`), env, {});
  check('get: no Accept → 402 JSON (agent default)', starRes.status === 402);
  const mktPage = await worker.fetch(req('/marketplace'), env, {});
  const mktHtml = await mktPage.text();
  check('page: /marketplace → 200 HTML', mktPage.status === 200 && mktHtml.includes('Marketplace') && mktHtml.includes(slug));
  const home = await worker.fetch(req('/'), env, {});
  const homeHtml = await home.text();
  check('page: / → 200 landing with paywall headline', home.status === 200 && homeHtml.includes('Create a paywall link for agents'));
  check('page: / step-flow (link → content/upload → price → wallet → Publish, no accounts)',
    homeHtml.includes('id="p-link"') && homeHtml.includes('id="p-body"') && homeHtml.includes('id="p-file"') &&
    homeHtml.includes('id="p-price"') && homeHtml.includes('id="p-payto"') && homeHtml.includes('Publish link') &&
    !homeHtml.includes('/login') && !homeHtml.includes('Sign in') && homeHtml.includes('Keep your link'));
  check('page: / instant wallet (generate button, one-time key panel, honest copy)',
    homeHtml.includes('Generate instant wallet') && homeHtml.includes('id="btn-generate-wallet"') &&
    homeHtml.includes('id="wallet-panel"') && homeHtml.includes('This key controls your payouts') &&
    homeHtml.includes('Anyone who has it can take the money') && homeHtml.includes('Store it in a password manager') &&
    homeHtml.includes('We cannot recover it') && homeHtml.includes('Save on this device') &&
    homeHtml.includes("Don't save on this device") && homeHtml.includes('No account needed') &&
    homeHtml.includes('USDC on the Base network') && homeHtml.includes('funds at that address are lost'));
  check('page: / private-key guards (masked field, no autocomplete, publish JS never sends the key)',
    homeHtml.includes('id="p-pk" type="password"') && homeHtml.includes('autocomplete="off"') &&
    homeHtml.includes('togglePkVisibility') && homeHtml.includes('saveWalletOnDevice') &&
    !homeHtml.includes('/v1/me') && !homeHtml.includes('/v1/listings'));
  check('page: / publish success surfaces 402 agent link + copyable curl',
    homeHtml.includes('Agent paywall link (HTTP 402)') && homeHtml.includes('Copy paywall link') &&
    homeHtml.includes('curl -i'));
  check('page: / demotes developers to labelled secondary path',
    homeHtml.includes('For developers') && homeHtml.includes('href="/developers"'));
  const gone = await worker.fetch(req('/login'), env, {});
  check('page: /login removed → 404', gone.status === 404);
  for (const path of ['/v1/auth/request', '/v1/me', '/v1/listings']) {
    const g = await worker.fetch(req(path), env, {});
    check(`removed route ${path} → 404`, g.status === 404);
  }
  const gv = await worker.fetch(req('/v1/auth/verify?token=' + 'a'.repeat(64)), env, {});
  check('removed route /v1/auth/verify → 404 (no cookie set)', gv.status === 404 && !gv.headers.get('set-cookie'));
  const devs = await worker.fetch(req('/developers'), env, {});
  const devsHtml = await devs.text();
  check('page: /developers → 200 developer path',
    devs.status === 200 && devsHtml.includes('For developers') && devsHtml.includes('nanotab protect') &&
    devsHtml.includes('/v1/agent/submit') && devsHtml.includes('/agent-auth'));
  const locked = await worker.fetch(req('/agent-auth'), env, {});
  const lockedHtml = await locked.text();
  check('page: /agent-auth manual review removed → 410 (every listing auto-reviewed)',
    locked.status === 410 && lockedHtml.includes('manual review removed'));
  const queue = await worker.fetch(req(`/agent-auth?key=${ADMIN}`), env, {});
  check('page: /agent-auth with key → still 410 (no manual queue, no cookie)',
    queue.status === 410 && !queue.headers.get('set-cookie'));
}

// --- SEO + AI discovery: free abstract, /p/ page, intent routing ---
{
  const PAID_MARKER = 'PAIDBODYMARKER7f3a';
  const seoBody = [
    'NanoTab Pay lets writers charge per read without accounts or subscriptions. A seller pastes the words once, sets a price in cents, and shares a single link anywhere. Readers discover the post through its free abstract before deciding to pay.',
    'The preview shows only the opening sentences so search engines can quote it. Everything after that opening stays locked until an agent pays in USDC on Base.',
    `${PAID_MARKER} The detailed checklist begins with verifying the payout wallet on Base. After that, confirm the fee split and the per-listing price before signing anything.`,
    'A final paid paragraph covers refunds, receipts, and how to republish an updated edition without breaking the original link.',
  ].join('\n\n');
  const r = await worker.fetch(post({
    title: 'SEO sample: charge per read', mime: 'text/plain', price_cents: 25,
    merchant_wallet: WALLET, body_b64: Buffer.from(seoBody).toString('base64'),
    rights_confirmed: true,
  }), env, {});
  const j = await r.json();
  const seoSlug = j.slug;
  check('seo: publish → 201 with abstract + page_url',
    r.status === 201 && j.page_url === `https://nanotab.dev/p/${seoSlug}` &&
    typeof j.abstract === 'string', JSON.stringify(j).slice(0, 160));
  const abs = j.abstract || '';
  check('seo: abstract is 2-4 sentences, ~200-400 chars',
    abs.length >= 150 && abs.length <= 403 && (abs.match(/[.!?]/g) || []).length >= 2 &&
    (abs.match(/[.!?]/g) || []).length <= 4, `len=${abs.length} abs=${abs.slice(0, 90)}`);
  check('seo: abstract has opening sentences, never the paid body',
    abs.includes('NanoTab Pay lets writers charge per read') && !abs.includes(PAID_MARKER) &&
    !abs.includes('verifying the payout wallet'));
  const rec = JSON.parse(await kv.get(`r:${seoSlug}`));
  check('seo: abstract stored on the KV listing', rec.abstract === abs);

  const GBOT = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
  let res = await worker.fetch(req(`/p/${seoSlug}`, { headers: { 'user-agent': GBOT, accept: 'text/html' } }), env, {});
  let html = await res.text();
  check('seo: Googlebot /p/ → 200 + abstract + JSON-LD isAccessibleForFree:false + .paywall',
    res.status === 200 && html.includes('Free preview') && html.includes(abs.slice(0, 60)) &&
    html.includes('"isAccessibleForFree":false') && html.includes('"cssSelector":".paywall"') &&
    html.includes(`<link rel="canonical" href="https://nanotab.dev/p/${seoSlug}">`));
  check('seo: crawler page has NO paid body (no cloaking leak)',
    !html.includes(PAID_MARKER) && !html.includes('verifying the payout wallet') &&
    !html.includes('final paid paragraph'));
  for (const ua of ['OAI-SearchBot/1.0', 'PerplexityBot', 'ClaudeBot', 'Mozilla/5.0 (compatible; bingbot/2.0)']) {
    res = await worker.fetch(req(`/p/${seoSlug}`, { headers: { 'user-agent': ua } }), env, {});
    html = await res.text();
    check(`seo: ${ua.split('/')[0]} /p/ → 200 + abstract`, res.status === 200 && html.includes('Free preview') && !html.includes(PAID_MARKER));
  }
  res = await worker.fetch(req(`/p/${seoSlug}`, { headers: { 'user-agent': 'GPTBot/1.2', accept: 'application/json' } }), env, {});
  check('seo: GPTBot + JSON Accept → still 200 teaser (never 402 a discovery crawler)', res.status === 200);

  res = await worker.fetch(req(`/r/${seoSlug}`, { headers: { accept: 'application/json' } }), env, {});
  const quote = await res.json().catch(() => ({}));
  check('seo: /r/ JSON Accept unpaid → 402 with price', res.status === 402 && quote.accepts?.[0]?.payTo === WALLET && quote.accepts?.[0]?.amount === '250000');
  res = await worker.fetch(req(`/r/${seoSlug}`, { headers: { 'user-agent': 'curl/8.5.0' } }), env, {});
  check('seo: /r/ curl UA unpaid → 402', res.status === 402 && (res.headers.get('content-type') || '').includes('json'));
  res = await worker.fetch(req(`/r/${seoSlug}`, { headers: { accept: 'text/html' } }), env, {});
  html = await res.text();
  check('seo: /r/ browser Accept → 200 teaser, no paid body', res.status === 200 && html.includes('Free preview') && !html.includes(PAID_MARKER));
  res = await worker.fetch(req(`/p/${seoSlug}`, { headers: { accept: 'application/json' } }), env, {});
  check('seo: /p/ JSON Accept unpaid → 402 (agent intent)', res.status === 402);
  res = await worker.fetch(req(`/p/${seoSlug}`, { headers: { 'X-Payment': 'AAAA' } }), env, {});
  check('seo: /p/ with payment header → payment path (402 on bad proof, not teaser)', res.status === 402 && !(await res.clone().text()).includes('Free preview'));
  res = await worker.fetch(req('/p/doesnotexist'), env, {});
  check('seo: /p/ unknown slug → 404', res.status === 404);

  // Lazy backfill: strip the stored abstract, the next public read re-derives + persists it.
  const legacy = JSON.parse(await kv.get(`r:${seoSlug}`));
  delete legacy.abstract;
  await kv.put(`r:${seoSlug}`, JSON.stringify(legacy));
  res = await worker.fetch(req(`/p/${seoSlug}`, { headers: { accept: 'text/html' } }), env, {});
  html = await res.text();
  const backfilled = JSON.parse(await kv.get(`r:${seoSlug}`));
  check('seo: legacy listing backfills abstract on first public read',
    res.status === 200 && html.includes('Free preview') && typeof backfilled.abstract === 'string' && backfilled.abstract.length >= 150);

  res = await worker.fetch(req('/robots.txt'), env, {});
  const robots = await res.text();
  check('seo: robots.txt allows search + AI crawlers, references sitemap',
    res.status === 200 && ['Googlebot', 'Bingbot', 'OAI-SearchBot', 'GPTBot', 'PerplexityBot', 'ClaudeBot', 'Google-Extended'].every((n) => robots.includes(`User-agent: ${n}`)) &&
    robots.includes('Sitemap: https://nanotab.dev/sitemap.xml')); 
  res = await worker.fetch(req('/sitemap.xml'), env, {});
  const smap = await res.text();
  check('seo: sitemap lists /p/ pages only (no /r/, no /v1/)',
    res.status === 200 && smap.includes(`/p/${seoSlug}`) && smap.includes('/p/DemoSample') &&
    !smap.includes('/r/') && !smap.includes('/v1/'));
  res = await worker.fetch(req('/llms.txt'), env, {});
  const llms = await res.text();
  check('seo: llms.txt maps abstracts + 402 USDC-on-Base payment',
    res.status === 200 && llms.includes('Free preview') && llms.includes('USDC on Base') &&
    llms.includes('402') && llms.includes('/p/<slug>') && llms.includes('/r/<slug>'));
  const mkt = await (await worker.fetch(req('/v1/marketplace.json'), env, {})).json();
  const hit = mkt.find((e) => e.url.endsWith(`/r/${seoSlug}`));
  check('seo: marketplace.json carries page_url + abstract',
    !!hit && hit.page_url === `https://nanotab.dev/p/${seoSlug}` && typeof hit.abstract === 'string' && hit.abstract.length >= 150);
}

// --- GET /publish + 404 ---
{
  const r = await worker.fetch(req('/publish'), env, {});
  const html = await r.text();
  check('page: /publish → 200 HTML form',
    r.status === 200 && (r.headers.get('content-type') || '').includes('text/html') &&
    html.includes('<form') && html.includes('price') && html.includes('wallet') &&
    html.includes('textarea') && html.includes('/v1/publish') &&
    html.includes('curl'));
  const r2not = await worker.fetch(req('/nope'), env, {});
  check('404: unknown route → 404 JSON', r2not.status === 404 && typeof (await r2not.json()).error === 'string');
}

// --- Agentic submissions: single auto-reviewed publish path (manual queue removed) ---
{
  const agentPost = (path, body, key = AGENT_SECRET) => req(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(key !== null ? { 'X-Agent-Key': key } : {}) },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const agentBody = {
    title: 'agent dataset drop', mime: 'text/markdown', price_cents: 25,
    merchant_wallet: WALLET, body_b64: Buffer.from('# agent paid content').toString('base64'),
    agent_name: 'selftest-agent', source_url: 'https://example.com/dataset',
    rights_confirmed: true,
  };
  const cleanupA = (s) => { try { kv.store.delete(`r:${s}`); } catch {} try { r2.store.delete(`r/${s}`); } catch {} try { kv.store.delete(`rb:${s}`); } catch {} };

  // /v1/agent/submit is an alias of the one publish path: accountless, so a
  // missing/wrong agent key just publishes as a plain (paste) listing; a
  // correct key only adds agent identity + badge fields. No manual queue.
  let r = await worker.fetch(agentPost('/v1/agent/submit', agentBody, null), env, {});
  let jn = await r.json().catch(() => ({}));
  check('agent: submit without key → 201 live as paste (key only adds identity)',
    r.status === 201 && jn.status === 'live' && /^[A-Za-z0-9]{10}$/.test(jn.slug || ''), `status=${r.status}`);
  if (jn.slug) { const nrec = JSON.parse(await kv.get(`r:${jn.slug}`)); check('agent: no-key record has no agent badge', nrec.source === 'paste' && nrec.created_by_agent === undefined); cleanupA(jn.slug); }
  r = await worker.fetch(agentPost('/v1/agent/submit', { ...agentBody, merchant_wallet: '0xZZZ' }), env, {});
  check('agent: submit bad wallet → 400', r.status === 400);
  r = await worker.fetch(agentPost('/v1/agent/submit', { ...agentBody, price_cents: 9 }), env, {});
  check('agent: submit price 9 (below $0.10 floor) → 400', r.status === 400);

  r = await worker.fetch(agentPost('/v1/agent/submit', agentBody), env, {});
  const aj = await r.json();
  check('agent: submit with key → 201 live (auto-reviewed, no queue)', r.status === 201 && aj.status === 'live' && /^[A-Za-z0-9]{10}$/.test(aj.slug || ''), JSON.stringify(aj).slice(0, 140));
  const aslug = aj.slug;
  const arec = JSON.parse(await kv.get(`r:${aslug}`));
  check('agent: KV record live + agent badge fields + 1c stamp',
    arec.status === 'live' && arec.source === 'agent' && arec.created_by_agent === true &&
    arec.agent_name === 'selftest-agent' && arec.source_url === 'https://example.com/dataset' && arec.min_fee_units === '10000');

  // Live immediately: normal 402 flow + badge surfaces (no pending state).
  r = await worker.fetch(req(`/r/${aslug}`), env, {});
  check('agent: live fetch → 402 paywall', r.status === 402);
  r = await worker.fetch(req(`/r/${aslug}`, { headers: { accept: 'text/html' } }), env, {});
  check('agent: teaser shows Created by agent badge', r.status === 200 && (await r.text()).includes('Created by agent'));
  let mkt = await (await worker.fetch(req('/v1/marketplace.json'), env, {})).json();
  const hit = mkt.find((e) => e.url.endsWith(`/r/${aslug}`));
  check('agent: marketplace lists live agent link with badge flag', !!hit && hit.created_by_agent === true);

  // Manual review routes are gone (410 for every caller).
  r = await worker.fetch(req('/v1/agent/pending'), env, {});
  check('agent: pending list → 410 manual review removed', r.status === 410);
  r = await worker.fetch(req('/v1/agent/review', {
    method: 'POST', headers: { 'content-type': 'application/json', 'X-Admin-Key': ADMIN },
    body: JSON.stringify({ slug: aslug, action: 'approve' }),
  }), env, {});
  check('agent: review → 410 manual review removed', r.status === 410);

  // Human links still publish instantly alongside the queue.
  const rec = JSON.parse(await kv.get(`r:${slug}`));
  check('human: earlier publish is live instantly', rec.status === 'live' && rec.source === 'paste');
}

// --- Account routes are gone; manual review removed (410) ---
{
  const noAdminEnv = { AGENT_KEY: AGENT_SECRET, NANOTAB_FEE_BPS: '200', NANOTAB_LISTINGS: kv, NANOTAB_CONTENT: r2 };
  const r = await worker.fetch(req('/v1/agent/pending', { headers: { 'X-Admin-Key': ADMIN } }), noAdminEnv, {});
  check('removed: manual review → 410 (no admin queue)', r.status === 410);
}

// --- 1¢ minimum fee: grandfathering, stats, well-known, demo, browser math ---
{
  // Founding listing: KV record WITHOUT the stamp at $0.05 (every pre-change
  // record). Pure 2% forever; 402 omits feeMin fields; pure signed proof
  // passes split verify (→ settlement_required, never fee-wrong).
  const GF = 'LegacyLst1';
  const gfBytes = new TextEncoder().encode('# legacy\nfounding content');
  await kv.put(`r:${GF}`, JSON.stringify({
    slug: GF, title: 'legacy founding listing', mime: 'text/markdown', bytes: gfBytes.length,
    r2_key: `r/${GF}`, price_cents: '5', merchant_wallet: WALLET,
    created_at: '2026-11-01T00:00:00.000Z', paid_calls: 0, source: 'paste', status: 'live',
    abstract: 'Legacy founding listing abstract for the grandfathering check.',
  }));
  await r2.put(`r/${GF}`, gfBytes);
  let r = await worker.fetch(req(`/r/${GF}`), env, {});
  const gf402 = await r.json().catch(() => ({}));
  check('minfee: grandfathered $0.05 → 402 pure (no feeMin fields, gross amount)',
    r.status === 402 && gf402.accepts?.[0]?.feeMin === undefined && gf402.accepts?.[0]?.extra?.feeMinUnits === undefined &&
    gf402.accepts?.[0]?.amount === '50000');
  const gfAcct = privateKeyToAccount(generatePrivateKey());
  const gfSplit = { feeTo: '0xc47b6d6a4137373ab169aeeedb95971d4939ef0b', feeAmount: '1000', merchantAmount: '49000' };
  const gfProof = {
    amount: '5', to: WALLET, asset: USDC, network: 'base', from: gfAcct.address, split: gfSplit,
    signature: await gfAcct.signMessage({
      message: splitPaymentMessage({ to: WALLET, amount: '5', asset: USDC, feeTo: gfSplit.feeTo, feeAmount: gfSplit.feeAmount, merchantAmount: gfSplit.merchantAmount }),
    }),
  };
  r = await worker.fetch(req(`/r/${GF}`, { headers: { 'X-Payment': Buffer.from(JSON.stringify(gfProof)).toString('base64') } }), env, {});
  const gfBody = await r.text();
  check('minfee: grandfathered pure-2% signed proof passes split (settlement_required, not fee-wrong)',
    r.status === 402 && gfBody.includes('settlement_required') && !gfBody.includes('fee amount wrong'),
    `status=${r.status} body=${gfBody.slice(0, 140)}`);
  // Browser checkout math: stamped page injects MINUNITS=10000 + max(); founding injects 0.
  r = await worker.fetch(req(`/p/${slug}`, { headers: { accept: 'text/html' } }), env, {});
  const stampedHtml = await r.text();
  check('minfee: stamped teaser injects MINUNITS=10000 with max() fee math',
    stampedHtml.includes('MINUNITS=10000') && stampedHtml.includes('pureFee>minFee'));
  r = await worker.fetch(req(`/p/${GF}`, { headers: { accept: 'text/html' } }), env, {});
  check('minfee: grandfathered teaser injects MINUNITS=0 (pure bps)',
    r.status === 200 && (await r.text()).includes('MINUNITS=0,'));
  // Demo listing stays unstamped/pure.
  r = await worker.fetch(req('/r/DemoSample'), env, {});
  const demo402 = await r.json().catch(() => ({}));
  check('minfee: demo listing 402 omits feeMin (unstamped, pure)',
    r.status === 402 && demo402.accepts?.[0]?.feeMin === undefined && demo402.accepts?.[0]?.extra?.feeMinUnits === undefined);
  // /stats + /.well-known advertise env-seeded min values.
  r = await worker.fetch(req('/stats'), env, {});
  const stats = await r.json().catch(() => ({}));
  check('minfee: /stats fee_bps=200 fee_min_units=10000 min_price_cents=10',
    stats.fee_bps === 200 && stats.fee_min_units === 10000 && stats.min_price_cents === 10, JSON.stringify(stats).slice(0, 160));
  r = await worker.fetch(req('/.well-known/x402'), env, {});
  const wk = await r.json().catch(() => ({}));
  check('minfee: /.well-known advertises feeMin + extra.feeMinUnits from env',
    wk.accepts?.[0]?.feeMin === '$0.01' && wk.accepts?.[0]?.extra?.feeMinUnits === '10000');
  kv.store.delete(`r:${GF}`); r2.store.delete(`r/${GF}`);
}

process.exit(fail ? 1 : 0);
