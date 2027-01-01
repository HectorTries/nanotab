// NanoTab gateway worker — paywalls ANY origin API with x402-style 402s.
// Zero code changes on merchant side: proxy + 402 challenge + REAL verify.
//
// Mainnet flow (Base, USDC 0x833589fCD6eDb6E08f4C7c32D4F71B54bda02913):
//  1. No X-Payment → 402 challenge (network=base, payTo=MERCHANT_WALLET).
//  2. With X-Payment carrying txHash → gateway fetches the tx receipt via a
//     Base public client and verifies it contains EXACTLY the atomic legs
//     [transfer(merchant,net), transfer(FEE_WALLET,fee)] from the USDC
//     contract, with correct amounts for PRICE_USD_CENTS and status=success.
//     Valid → proxy to origin (x-nanotab: settled-onchain). Anything else → 402.
//     This is the buyer-UserOp path: the buyer submits the batched UserOp
//     on-chain FIRST, then calls the gateway with the tx hash.
//  3. FAIL CLOSED on everything else (2026-12-29 fix): X-Payment WITHOUT
//     txHash, a missing/invalid payer (`from`) EIP-191 signature, a tx payer
//     != proof.from, or a replayed txHash → 402 (settlement_required /
//     already_settled), NO proxy, NO stats increment. The old
//     "authorized-logged" path (serve on signature alone) and the
//     SETTLER_KEY path (gateway pays its own funds on the payer's signature,
//     and proxied even when settlement threw) are REMOVED — neither is real
//     settlement. Fee = NANOTAB_FEE_BPS (default 200 = 2% managed gateway;
//     self-host middleware stays 10 = 0.1%).
//
// FEE RECIPIENT: env.FEE_WALLET when set, else NANOTAB_PROTOCOL_WALLET
// (hardcoded protocol fee recipient — every path (buyer-tx verify,
// split verify, settler) resolves via feeRecipient(env); never MERCHANT_WALLET.
//
// PRICE: the gateway is price-agnostic — PRICE_USD_CENTS sets the per-call
// price for whatever origin it fronts. SaveShare ($0.05/call) = deploy this
// gateway with PRICE_USD_CENTS="5" and ORIGIN_URL=<saveshare-api>. No code
// change needed; one gateway instance per price point.

import {
  verifyMessage,
  type Address,
  type Hex,
} from 'viem';
import {
  NANOTAB_NETWORK_CAIP2,
  PROTOCOL_FEE_BPS,
  USDC_BASE_MAINNET,
  centsToUnits,
  feeRecipientFor,
  paymentMessage,
  splitPaymentMessage,
  verifyBuyerTx as verifyBuyerTxShared,
  verifyFeeSplit as verifyFeeSplitShared,
  verifyPayment,
  type PaymentProof,
} from '../../../packages/x402-verify/src/index.ts';

// Minimal ambient Worker-runtime types (avoids @cloudflare/workers-types dep;
// wrangler/workerd provide the real globals at runtime).
declare global {
  interface KVNamespace {
    get(key: string): Promise<string | null>;
    put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>;
    list(opts?: { prefix?: string }): Promise<{ keys: { name: string }[] }>;
    delete(key: string): Promise<void>;
  }
  interface ExecutionContext {
    waitUntil(promise: Promise<unknown>): void;
  }
}
export {};

interface Env {
  ORIGIN_URL: string; // e.g. https://api.theirsite.com (no trailing slash)
  PRICE_USD_CENTS: string; // e.g. "2" = $0.02/call
  MERCHANT_WALLET: string; // 0x… — set via wrangler secret/variable, never hardcoded
  NANOTAB_FEE_BPS?: string; // e.g. "200" = 2% (default 200 managed; self-host middleware uses 10 = 0.1%)
  NETWORK?: string; // must be "base"
  ASSET?: string; // must be USDC mainnet contract
  FEE_WALLET?: string; // NanoTab fee recipient override (optional; defaults to NANOTAB_PROTOCOL_WALLET)
  // SETTLER_KEY REMOVED (2026-12-29): a settler paying its own funds on a
  // payer's off-chain signature is not settlement. A leftover secret with
  // this name on the deployed worker is ignored.
  BASE_RPC_URL?: string; // optional custom Base RPC
  NANOTAB_STATS?: KVNamespace; // paid-call counters (wrangler kv namespace create NANOTAB_STATS)
  NANOTAB_JEV_ENABLED?: string; // "1" = opt-in SafeSpend-lite risk scoring (log-only, never blocks)
  TYPESAFE_API_KEY?: string; // TypeSafe API key (wrangler secret ONLY) — Jev risk gate
  CDP_API_KEY_ID?: string; // CDP Facilitator API key ID (wrangler secret) — GET /cdp/report only
  CDP_API_KEY_SECRET?: string; // CDP Facilitator API key secret (wrangler secret ONLY, never committed)
  X402LIST_TOKEN?: string; // x402-list domain-proof token (wrangler secret ONLY, never committed)
  COMPANIES_HOUSE_API_KEY?: string; // Companies House API key (wrangler secret ONLY) — /companieshouse/* routes; unset = fail closed (503)
  PROVIDER_REGISTRATION_KEY?: string; // trusted-agent registration key (wrangler secret ONLY) — /v1/apis/* writes; unset/blank = fail closed (503)
  SIDESHIFT_SECRET_KEY?: string; // SideShift integrator Ed25519 seed, 64 hex (wrangler secret ONLY) — swap routes; unset/blank = fail closed (503)
  SIDESHIFT_PUB_KEY?: string; // SideShift integrator Ed25519 public key, 64 hex — swap routes; unset = fail closed (503)
  SIDESHIFT_AFFILIATE_ID?: string; // SideShift affiliate/integrator id — swap routes; unset/blank = fail closed (503)
}

// Verify logic (proof checks, fee math, constants) lives in the shared
// @nanotab/x402-verify module, imported above. These thin adapters keep the
// gateway's original Env-based call shapes (no behavior change).
function feeRecipient(env: Env): string {
  return feeRecipientFor(env.FEE_WALLET);
}

function verifyFeeSplit(proof: PaymentProof, amountCents: string, env: Env): { feeUnits: bigint; netUnits: bigint; feeTo: string } {
  return verifyFeeSplitShared(proof, amountCents, Number(env.NANOTAB_FEE_BPS ?? String(PROTOCOL_FEE_BPS)), env.FEE_WALLET);
}

function verifyBuyerTx(env: Env, txHash: string, amountCents: string): Promise<{ payer: string }> {
  return verifyBuyerTxShared({
    rpcUrl: env.BASE_RPC_URL,
    merchantWallet: env.MERCHANT_WALLET,
    feeTo: feeRecipient(env),
    feeBps: Number(env.NANOTAB_FEE_BPS ?? '200'),
    txHash,
    amountCents,
  });
}

function paymentRequiredBody(req: Request, env: Env) {
  const priceUnits = centsToUnits(env.PRICE_USD_CENTS).toString();
  const priceUsd = (Number(env.PRICE_USD_CENTS) / 100).toFixed(2);
  const desc = `NanoTab: gateway API call ($${priceUsd} USDC on Base)`;
  // x402scan/agentcash discovery shape:
  // extensions.bazaar.schema.properties.{input.properties.{body|queryParams}, output.properties.example}
  const inputBody = {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Request path proxied after payment' },
      method: { type: 'string', default: 'GET' },
    },
    required: [],
  };
  const bazaarSchema = {
    info: {
      input: { type: 'http', method: 'GET', queryParams: {} },
      output: {
        type: 'json',
        example: {
          content: '{"result":"Sample JSON content returned after payment."}',
          mimeType: 'application/json',
        },
      },
    },
    schema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        input: {
          type: 'object',
          properties: {
            type: { type: 'string', const: 'http' },
            method: { type: 'string', enum: ['GET'] },
            queryParams: { type: 'object', properties: { path: { type: 'string' }, method: { type: 'string' } } },
          },
          required: ['type', 'method'],
        },
        output: { type: 'object' },
      },
      required: ['input'],
    },
  };
  const bazaar = { inputSchema: inputBody }; // legacy alias (some clients read accepts[].bazaar.inputSchema)
  return {
    x402Version: 2,
    resource: { url: `https://gateway.nanotab.dev${new URL(req.url).pathname}`, description: desc, mimeType: 'application/json' },
    accepts: [
      {
        scheme: 'exact',
        network: NANOTAB_NETWORK_CAIP2,
        amount: priceUnits,
        maxAmountRequired: priceUnits,
        asset: USDC_BASE_MAINNET,
        payTo: env.MERCHANT_WALLET,
        maxTimeoutSeconds: 300,
        description: desc,
        mimeType: 'application/json',
        fee: `${Number(env.NANOTAB_FEE_BPS ?? '200') / 100}%`,
        feeTo: feeRecipient(env),
        bazaar,
        // EIP-712 USDC name/version so x402 clients can build exact-transfer authorizations.
        extra: { fee: `${Number(env.NANOTAB_FEE_BPS ?? '200') / 100}%`, feeTo: feeRecipient(env), name: 'USD Coin', version: '2' },
      },
    ],
    extensions: { bazaar: bazaarSchema },
  };
}

// Payment-Required values are standard base64-encoded JSON (x402 v2): the
// CDP validator/indexer base64-decodes the header, so raw JSON fails its
// valid_json preflight and discovery never sees the body. Escape non-ASCII
// as \uXXXX first so btoa (Latin1-only) stays valid.
function headerJson(v: unknown): string {
  return btoa(JSON.stringify(v).replace(/[\u0080-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
}

// 402 response whose Payment-Required header mirrors the 402 body exactly
// (x402 discoverability: clients that only read headers still get terms).
function paymentRequiredResponse(req: Request, env: Env, extra?: { error?: string; code?: string }): Response {
  const body = {
    ...paymentRequiredBody(req, env),
    ...(extra?.error ? { error: extra.error } : {}),
    ...(extra?.code ? { code: extra.code } : {}),
  };
  return Response.json(body, { status: 402, headers: { 'Payment-Required': headerJson(body) } });
}

function challenge(req: Request, env: Env): Response {
  return paymentRequiredResponse(req, env);
}

// --- CDP-facilitated flagship route: GET /cdp/report ---
// Coinbase Agentic Market indexes a route only after the CDP Facilitator
// settles a payment for it, so this ONE route delegates verify+settle to
// CDP (POST https://api.cdp.coinbase.com/platform/v2/x402/{verify,settle})
// while every other path keeps the self-settled buyer-tx flow, untouched.
// Auth mirrors @coinbase/cdp-sdk generateJwt: per-request JWT, header
// {alg, kid, typ, nonce} (alg EdDSA for base64 Ed25519 secrets — 64 bytes
// seed||public, or a bare 32-byte seed — ES256 for PEM EC secrets), claims
// {sub: kid, iss: 'cdp', uris: ['POST api.cdp.coinbase.com<path>'],
// iat/nbf: now, exp: now+120}, sent as Authorization: Bearer. WebCrypto
// only — no new deps. FAIL CLOSED: missing keys -> 503; facilitator
// verify/settle failure -> 402/502. Content is never served unpaid, and a
// failed settle is never reported as success.
// (First 1000 CDP onchain facilitator tx/month are free.)
const CDP_HOST = 'api.cdp.coinbase.com';
const CDP_VERIFY_PATH = '/platform/v2/x402/verify';
const CDP_SETTLE_PATH = '/platform/v2/x402/settle';
const CDP_REPORT_PATH = '/cdp/report';
const CDP_REPORT_URL = 'https://gateway.nanotab.dev/cdp/report';
const CDP_REPORT_PRICE_UNITS = '10000'; // $0.01 USDC (6 decimals)
const CDP_REPORT_DESC = 'NanoTab: live Base x402 snapshot report (CDP-facilitated)';
const CDP_REPORT_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    topic: { type: 'string', description: 'Report topic (optional query parameter)' },
  },
  required: [] as string[],
};

function b64ToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(clean + '='.repeat((4 - (clean.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function b64urlEncode(data: Uint8Array): string {
  let bin = '';
  for (const b of data) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (const b of bytes) hex += b.toString(16).padStart(2, '0');
  return hex;
}

// Minimal DER helpers to wrap a SEC1 EC private key into PKCS#8 (WebCrypto
// importKey 'pkcs8' rejects raw SEC1; legacy CDP EC secrets are PEM
// -----BEGIN EC PRIVATE KEY-----). PKCS#8: SEQ{ INT 0, algId, OCTET(sec1) }.
function derElement(tag: number, content: Uint8Array): Uint8Array {
  const lenBytes: number[] = [];
  let n = content.length;
  if (n < 128) lenBytes.push(n);
  else {
    const tmp: number[] = [];
    while (n > 0) { tmp.unshift(n & 0xff); n >>= 8; }
    lenBytes.push(0x80 | tmp.length, ...tmp);
  }
  return Uint8Array.from([tag, ...lenBytes, ...content]);
}

function sec1ToPkcs8(sec1: Uint8Array): Uint8Array {
  const algId = derElement(0x30, Uint8Array.from([
    0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, // ecPublicKey (1.2.840.10045.2.1)
    0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, // prime256v1 (1.2.840.10045.3.1.7)
  ]));
  return derElement(0x30, Uint8Array.from([
    0x02, 0x01, 0x00, ...algId, ...derElement(0x04, sec1),
  ]));
}

async function cdpSigningKey(env: Env): Promise<{ key: CryptoKey; alg: 'EdDSA' | 'ES256' }> {
  const secret = (env.CDP_API_KEY_SECRET ?? '').trim();
  if (secret.includes('BEGIN')) { // PEM EC key -> ES256
    const label = /-----BEGIN ([A-Z ]+)-----/.exec(secret)?.[1]?.trim() ?? '';
    const body = secret.split('\n').filter((l) => !l.trim().startsWith('-----')).join('').replace(/\s+/g, '');
    let der = b64ToBytes(body);
    if (label === 'EC PRIVATE KEY') der = sec1ToPkcs8(der); // SEC1 -> PKCS#8
    else if (label !== 'PRIVATE KEY') throw new Error('unsupported CDP_API_KEY_SECRET PEM label');
    const key = await crypto.subtle.importKey('pkcs8', der as BufferSource, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
    return { key, alg: 'ES256' };
  }
  const decoded = b64ToBytes(secret); // base64 Ed25519: 64B seed||pub (SDK) or bare 32B seed
  if (decoded.length !== 64 && decoded.length !== 32) {
    throw new Error('unsupported CDP_API_KEY_SECRET format (need base64 Ed25519 or PEM EC key)');
  }
  // Import via JWK (d=seed, x=public) exactly like the CDP SDK: 'raw'
  // Ed25519 import rejects the 'sign' usage in Node WebCrypto, while JWK
  // import with ['sign'] works in both Node and workerd.
  let pub: Uint8Array;
  if (decoded.length === 64) {
    pub = decoded.subarray(32);
  } else { // bare 32-byte seed: derive the public half via SPKI export
    const rawKey = await crypto.subtle.importKey('raw', decoded as BufferSource, { name: 'Ed25519' }, true, []);
    const spki = new Uint8Array(await crypto.subtle.exportKey('spki', rawKey));
    pub = spki.subarray(spki.length - 32);
  }
  const jwk: JsonWebKey = { kty: 'OKP', crv: 'Ed25519', d: b64urlEncode(decoded.subarray(0, 32)), x: b64urlEncode(pub) };
  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey('jwk', jwk, { name: 'Ed25519' }, false, ['sign']);
  } catch {
    key = await crypto.subtle.importKey('raw', decoded.subarray(0, 32) as BufferSource, { name: 'Ed25519' }, false, ['sign']);
  }
  return { key, alg: 'EdDSA' };
}

async function cdpJwt(env: Env, path: string): Promise<string> {
  const { key, alg } = await cdpSigningKey(env);
  const now = Math.floor(Date.now() / 1000);
  const enc = new TextEncoder();
  const header = { alg, kid: env.CDP_API_KEY_ID, typ: 'JWT', nonce: bytesToHex(crypto.getRandomValues(new Uint8Array(16))) };
  const claims = {
    sub: env.CDP_API_KEY_ID, iss: 'cdp',
    uris: [`POST ${CDP_HOST}${path}`],
    iat: now, nbf: now, exp: now + 120,
  };
  const input = `${b64urlEncode(enc.encode(JSON.stringify(header)))}.${b64urlEncode(enc.encode(JSON.stringify(claims)))}`;
  const sigParams: EcdsaParams | Algorithm = alg === 'ES256' ? { name: 'ECDSA', hash: 'SHA-256' } : { name: 'Ed25519' };
  const sig = new Uint8Array(await crypto.subtle.sign(sigParams, key, enc.encode(input)));
  return `${input}.${b64urlEncode(sig)}`;
}

async function cdpFacilitator(env: Env, path: string, body: unknown): Promise<{ status: number; json: any; extensions?: any }> {
  const token = await cdpJwt(env, path);
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 20000);
  let res: Response;
  try {
    res = await fetch(`https://${CDP_HOST}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
  } finally { clearTimeout(t); }
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  // EXTENSION-RESPONSES (base64 JSON) reports Bazaar discovery outcome per
  // CDP docs (success/processing/rejected + rejectedReason); missing bazaar
  // means discovery was not submitted with the payment.
  let extensions: any = undefined;
  const extHeader = res.headers.get('extension-responses');
  if (extHeader) {
    try { extensions = JSON.parse(new TextDecoder().decode(b64ToBytes(extHeader))); } catch { extensions = undefined; }
  }
  return { status: res.status, json, extensions };
}

function decodeCdpPaymentPayload(header: string): any {
  const trimmed = header.trim();
  if (trimmed.startsWith('{')) return JSON.parse(trimmed);
  return JSON.parse(new TextDecoder().decode(b64ToBytes(trimmed)));
}

// Generic CDP route config: one builder for every CDP-facilitated route
// (flagship /cdp/report + /companieshouse/*). `bazaar` is the canonical
// {info, schema} reused verbatim in the 402 body and the settle payload.
interface CdpRouteConfig {
  url: string;
  amountUnits: string;
  description: string;
  inputSchema: unknown;
  bazaar: unknown;
  payTo?: string; // provider wallet override; unset = env.MERCHANT_WALLET (all existing routes)
}

function cdpRequirements(env: Env, cfg: CdpRouteConfig) {
  return {
    scheme: 'exact',
    network: NANOTAB_NETWORK_CAIP2,
    amount: cfg.amountUnits,
    maxAmountRequired: cfg.amountUnits,
    asset: USDC_BASE_MAINNET,
    payTo: cfg.payTo ?? env.MERCHANT_WALLET,
    maxTimeoutSeconds: 300,
    description: cfg.description,
    mimeType: 'application/json',
    bazaar: { inputSchema: cfg.inputSchema },
    // EIP-712 USDC name/version so x402 clients can build exact authorizations.
    extra: { name: 'USD Coin', version: '2' },
  };
}

function cdpRouteBody(env: Env, cfg: CdpRouteConfig) {
  return {
    x402Version: 2,
    resource: { url: cfg.url, description: cfg.description, mimeType: 'application/json' },
    accepts: [cdpRequirements(env, cfg)],
    extensions: { bazaar: cfg.bazaar },
  };
}

function cdpRoutePaymentRequiredResponse(env: Env, cfg: CdpRouteConfig, extra?: { error?: string; code?: string }): Response {
  const body = {
    ...cdpRouteBody(env, cfg),
    ...(extra?.error ? { error: extra.error } : {}),
    ...(extra?.code ? { code: extra.code } : {}),
  };
  return Response.json(body, { status: 402, headers: { 'Payment-Required': headerJson(body) } });
}

function cdpReportRequirements(env: Env) {
  return cdpRequirements(env, cdpReportConfig());
}

// Canonical Bazaar declaration ({info, schema}): info.input carries a
// concrete example the indexer replays for its 402 probe, and schema must
// validate that input (type/method/queryParams). Reused verbatim in the
// 402 body and in paymentPayload.extensions.bazaar at settle time — CDP
// only indexes discovery metadata that arrives inside the paid request.
const CDP_REPORT_BAZAAR = {
  info: {
    input: { type: 'http', method: 'GET', queryParams: { topic: 'Base mainnet USDC settlement activity' } },
    output: {
      type: 'json',
      example: {
        report: 'Live Base snapshot for topic "Base mainnet USDC settlement activity": block 40200000, gas 0.01 gwei, 42 txs.',
        provider: 'NanoTab',
        topic: 'Base mainnet USDC settlement activity',
        generatedAt: '2026-12-30T00:00:00.000Z',
        chain: {
          network: 'eip155:8453',
          blockNumber: 40200000,
          gasPriceGwei: 0.01,
          latestBlockTimestamp: '2026-12-30T00:00:00Z',
          transactionCount: 42,
          blockHash: '0x' + 'ab'.repeat(32),
        },
      },
    },
  },
  schema: {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    properties: {
      input: {
        type: 'object',
        properties: {
          type: { type: 'string', const: 'http' },
          method: { type: 'string', enum: ['GET'] },
          queryParams: {
            type: 'object',
            properties: {
              topic: { type: 'string', description: 'Report topic (optional query parameter)' },
            },
          },
        },
        required: ['type', 'method'],
      },
      output: {
        type: 'object',
        properties: {
          type: { type: 'string', const: 'json' },
          example: { type: 'object' },
        },
      },
    },
    required: ['input'],
  },
};

function cdpReportConfig(): CdpRouteConfig {
  return {
    url: CDP_REPORT_URL,
    amountUnits: CDP_REPORT_PRICE_UNITS,
    description: CDP_REPORT_DESC,
    inputSchema: CDP_REPORT_INPUT_SCHEMA,
    bazaar: CDP_REPORT_BAZAAR,
  };
}

function cdpReportBody(env: Env) {
  return cdpRouteBody(env, cdpReportConfig());
}

function cdpPaymentRequiredResponse(env: Env, extra?: { error?: string; code?: string }): Response {
  return cdpRoutePaymentRequiredResponse(env, cdpReportConfig(), extra);
}

// Live Base snapshot for /cdp/report: measured chain fields only (block
// number, gas price, latest block timestamp/tx count/hash) — no invented
// research claims. Tries env.BASE_RPC_URL, then public Base RPCs; 8s
// timeout each; best-effort (all fail -> null, content still serves).
interface BaseChainSnapshot {
  network: string;
  blockNumber: number;
  gasPriceGwei: number;
  latestBlockTimestamp: string;
  transactionCount: number;
  blockHash: string;
}

async function baseRpcCall(rpcUrl: string, method: string, params: unknown[]): Promise<any> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: ctrl.signal,
    });
    const j: any = await res.json().catch(() => null);
    if (!j || j.error || j.result === undefined || j.result === null) {
      throw new Error(`rpc ${method} failed on ${rpcUrl}`);
    }
    return j.result;
  } finally { clearTimeout(t); }
}

async function baseChainSnapshot(env: Env): Promise<BaseChainSnapshot | null> {
  const candidates = [...new Set([env.BASE_RPC_URL, 'https://base.publicnode.com', 'https://base.drpc.org'].filter(Boolean) as string[])];
  for (const rpcUrl of candidates) {
    try {
      const [blockNumberHex, gasPriceHex, block] = await Promise.all([
        baseRpcCall(rpcUrl, 'eth_blockNumber', []),
        baseRpcCall(rpcUrl, 'eth_gasPrice', []),
        baseRpcCall(rpcUrl, 'eth_getBlockByNumber', ['latest', false]),
      ]);
      if (!block || typeof block !== 'object') throw new Error(`rpc empty block on ${rpcUrl}`);
      return {
        network: NANOTAB_NETWORK_CAIP2,
        blockNumber: parseInt(String(blockNumberHex), 16),
        gasPriceGwei: Number(BigInt(String(gasPriceHex))) / 1e9,
        latestBlockTimestamp: new Date(parseInt(String(block.timestamp), 16) * 1000).toISOString(),
        transactionCount: Array.isArray(block.transactions) ? block.transactions.length : 0,
        blockHash: String(block.hash ?? ''),
      };
    } catch (e) {
      console.log(`[nanotab-gw][cdp] chain snapshot via ${rpcUrl} failed: ${(e as Error).message} (trying next)`);
    }
  }
  return null;
}

function sanitizeTopic(raw: string | null): string {
  return (raw ?? '').trim().replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 200);
}

async function serveCdpReport(req: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  if (!env.CDP_API_KEY_ID || !env.CDP_API_KEY_SECRET) {
    return Response.json({ error: 'cdp_not_configured' }, { status: 503 });
  }
  if (!env.MERCHANT_WALLET) {
    return Response.json({ error: 'misconfigured: MERCHANT_WALLET not set' }, { status: 500 });
  }
  const header = req.headers.get('PAYMENT-SIGNATURE') ?? req.headers.get('X-Payment');
  if (!header) return cdpPaymentRequiredResponse(env);

  let paymentPayload: any;
  try {
    paymentPayload = decodeCdpPaymentPayload(header);
  } catch {
    return cdpPaymentRequiredResponse(env, { error: 'malformed payment payload', code: 'payment_invalid' });
  }
  // CDP x402 v2 requires paymentPayload.accepted (the PaymentRequirements the
  // buyer accepted); v1-shaped payloads ({scheme,network,payload}) are rejected
  // with invalid_request. Canonicalize server-side: accepted is always this
  // route's own requirements, never client-supplied.
  const cdpRequirements = cdpReportRequirements(env);
  const facilitatorBody = {
    x402Version: 2,
    paymentPayload: {
      x402Version: 2,
      resource: { url: CDP_REPORT_URL, description: CDP_REPORT_DESC, mimeType: 'application/json' },
      accepted: cdpRequirements,
      payload: paymentPayload?.payload,
      // Discovery declaration must ride inside the paid request (CDP docs:
      // "Include paymentPayload.extensions.bazaar and paymentPayload.resource
      // when settling"); without it the facilitator indexes nothing.
      extensions: { bazaar: CDP_REPORT_BAZAAR },
    },
    paymentRequirements: cdpRequirements,
  };

  let verify: { status: number; json: any; extensions?: any };
  try {
    verify = await cdpFacilitator(env, CDP_VERIFY_PATH, facilitatorBody);
  } catch (e) {
    console.log(`[nanotab-gw][cdp] verify request failed for ${CDP_REPORT_PATH}: ${(e as Error).message}`);
    return Response.json({ error: 'cdp_verify_failed' }, { status: 502 });
  }
  if (verify.status < 200 || verify.status >= 300 || !verify.json) {
    console.log(`[nanotab-gw][cdp] verify HTTP ${verify.status} for ${CDP_REPORT_PATH}`);
    return Response.json({ error: 'cdp_verify_failed' }, { status: 502 });
  }
  console.log(`[nanotab-gw][cdp] verify bazaar=${JSON.stringify(verify.extensions?.bazaar ?? null)} for ${CDP_REPORT_PATH}`);
  if (!verify.json.isValid) {
    const reason = verify.json.invalidReason || verify.json.invalidMessage || 'payment_invalid';
    console.log(`[nanotab-gw][cdp] verify rejected ${CDP_REPORT_PATH}: ${reason}`);
    return cdpPaymentRequiredResponse(env, { error: String(reason), code: 'payment_invalid' });
  }

  // Live snapshot built AFTER verify succeeds and BEFORE settle
  // (best-effort): topic is sanitized + echoed; chain=null when every RPC
  // fails, and the report still serves after settle.
  const topic = sanitizeTopic(new URL(req.url).searchParams.get('topic'));
  const chain = await baseChainSnapshot(env);
  const generatedAt = new Date().toISOString();
  const topicLabel = topic || 'Base mainnet';
  const reportText = chain
    ? `Live Base snapshot for topic "${topicLabel}": block ${chain.blockNumber}, gas ${chain.gasPriceGwei} gwei, ${chain.transactionCount} txs in latest block ${chain.blockHash} at ${chain.latestBlockTimestamp}.`
    : `Live Base snapshot for topic "${topicLabel}": chain snapshot unavailable at ${generatedAt} (all RPC endpoints failed); this payload confirms end-to-end CDP-facilitated x402 settlement (verify + settle via the Coinbase CDP Facilitator).`;
  const report = {
    report: reportText,
    provider: 'NanoTab',
    topic,
    generatedAt,
    chain,
  };

  // Settle BEFORE responding: the report bytes are sent only after the
  // facilitator confirms on-chain settlement. A settle failure here is
  // logged loudly and fails closed (402/502) — never fake success.
  let settle: { status: number; json: any; extensions?: any };
  try {
    settle = await cdpFacilitator(env, CDP_SETTLE_PATH, facilitatorBody);
  } catch (e) {
    console.error(`[nanotab-gw][cdp] SETTLEMENT FAILED (verify ok, settle request error) for ${CDP_REPORT_PATH} payer=${verify.json.payer ?? 'unknown'}: ${(e as Error).message} — content NOT served`);
    return Response.json({ error: 'cdp_settlement_failed' }, { status: 502 });
  }
  if (settle.status < 200 || settle.status >= 300 || !settle.json?.success) {
    const reason = settle.json?.errorReason || settle.json?.errorMessage || `http-${settle.status}`;
    console.error(`[nanotab-gw][cdp] SETTLEMENT FAILED (verify ok) for ${CDP_REPORT_PATH} payer=${verify.json.payer ?? 'unknown'} reason=${reason} — content NOT served`);
    return Response.json({ error: 'cdp_settlement_failed' }, { status: 502 });
  }
  const txHash = String(settle.json.transaction ?? settle.json.txHash ?? '');
  console.log(`[nanotab-gw][cdp] settled $0.01 for ${CDP_REPORT_PATH}: tx=${txHash} payer=${settle.json.payer ?? verify.json.payer ?? 'unknown'} bazaar=${JSON.stringify(settle.extensions?.bazaar ?? null)}`);
  recordPaidCall(ctx, env, BigInt(CDP_REPORT_PRICE_UNITS), 0n, waivedFeeForGross(env, BigInt(CDP_REPORT_PRICE_UNITS)));
  const paymentResponse = {
    success: true,
    transaction: txHash,
    network: settle.json.network ?? NANOTAB_NETWORK_CAIP2,
    payer: settle.json.payer ?? verify.json.payer ?? '',
  };
  return Response.json(report, {
    headers: {
      'access-control-allow-origin': '*',
      'Payment-Response': btoa(JSON.stringify(paymentResponse)),
      'x-nanotab': 'settled-cdp',
      'x-nanotab-settle': `cdp facilitator tx=${txHash}`,
    },
  });
}

// --- CDP-facilitated Companies House (UK) utility routes ---
// LICENCE GATE: this build is gated on confirming Companies House reuse
// terms before external sales (developer hub:
// https://developer.company-information.service.gov.uk/ ). Until Hector
// confirms the reuse terms, these routes are internal/test only — with no
// API key set they fail closed (503) and never issue a payment challenge.
// Guardrails: snapshot + filing-history ONLY — never officers/PSC endpoints
// (personal data). CH states it does not check the accuracy of filed
// information; we surface retrieved_at timestamps and never guarantee
// accuracy. Upstream quota is 600 requests / 5 min per key (developer
// guidelines), so responses are cached aggressively (Cache API, 3600s) —
// the cache IS the margin protecting that shared quota.
// Settlement mirrors serveCdpReport exactly: CDP verify -> build content
// (cache or one upstream call) -> CDP settle -> serve. Content is built
// after verify but before settle, so an upstream failure returns its error
// WITHOUT taking settlement; replay protection is the facilitator's
// (verified payloads are single-use), stats mirror the flagship shape.
const CH_API_BASE = 'https://api.company-information.service.gov.uk';
const CH_SNAPSHOT_PATH = '/companieshouse/snapshot';
const CH_CHANGES_PATH = '/companieshouse/changes';
const CH_SNAPSHOT_URL = 'https://gateway.nanotab.dev/companieshouse/snapshot';
const CH_CHANGES_URL = 'https://gateway.nanotab.dev/companieshouse/changes';
const CH_SNAPSHOT_PRICE_UNITS = '50000'; // $0.05 USDC (6 decimals)
const CH_CHANGES_PRICE_UNITS = '20000'; // $0.02 USDC (6 decimals)
const CH_SNAPSHOT_DESC = 'NanoTab: Companies House company profile snapshot (CDP-facilitated)';
const CH_CHANGES_DESC = 'NanoTab: Companies House filing-history changes since a date (CDP-facilitated) — $0.02 flat per check, including empty-delta checks';
const CH_COMPANY_NUMBER_RE = /^(\d{8}|[A-Z]{2}\d{6})$/;
const CH_CACHE_TTL_S = 3600;
const CH_COMPANY_NUMBER_DESC = 'Companies House company number (8 characters: 8 digits, or 2 letters followed by 6 digits)';
const CH_SNAPSHOT_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    companyNumber: { type: 'string', pattern: '^[0-9A-Z]{8}$', description: CH_COMPANY_NUMBER_DESC },
  },
  required: ['companyNumber'],
};
const CH_CHANGES_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    companyNumber: { type: 'string', pattern: '^[0-9A-Z]{8}$', description: CH_COMPANY_NUMBER_DESC },
    since: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'Earliest filing date to include, YYYY-MM-DD (optional; default 90 days ago)' },
  },
  required: ['companyNumber'],
};

const CH_SNAPSHOT_BAZAAR = {
  info: {
    title: 'Companies House company snapshot',
    description: CH_SNAPSHOT_DESC,
    seller: 'NanoTab',
    input: { type: 'http', method: 'GET', queryParams: { companyNumber: '00000001' } },
    output: {
      type: 'json',
      example: {
        company_number: '00000001',
        company_name: 'SAMPLE LIMITED',
        company_status: 'active',
        type: 'ltd',
        date_of_creation: '2000-01-01',
        dissolution_date: null,
        registered_office_address: { address_line_1: '1 Sample Street', locality: 'London', postal_code: 'SW1A 1AA', country: 'United Kingdom' },
        sic_codes: ['68100'],
        accounts: { next_accounts_due: '2027-01-01', overdue: false },
        confirmation_statement: { next_due: '2027-01-15', overdue: false },
        is_disolved: false,
        risk_flags: [],
        retrieved_at: '2026-12-30T00:00:00.000Z',
        source: 'Companies House',
      },
    },
  },
  schema: {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    properties: {
      input: {
        type: 'object',
        properties: {
          type: { type: 'string', const: 'http' },
          method: { type: 'string', enum: ['GET'] },
          queryParams: {
            type: 'object',
            properties: {
              companyNumber: { type: 'string', pattern: '^[0-9A-Z]{8}$', description: CH_COMPANY_NUMBER_DESC },
            },
            required: ['companyNumber'],
          },
        },
        required: ['type', 'method'],
      },
      output: {
        type: 'object',
        properties: {
          type: { type: 'string', const: 'json' },
          example: { type: 'object' },
        },
      },
    },
    required: ['input'],
  },
};

const CH_CHANGES_BAZAAR = {
  info: {
    title: 'Companies House filing-history changes',
    description: CH_CHANGES_DESC,
    seller: 'NanoTab',
    input: { type: 'http', method: 'GET', queryParams: { companyNumber: '00000001', since: '2026-10-01' } },
    output: {
      type: 'json',
      example: {
        company_number: '00000001',
        since: '2026-10-01',
        count: 1,
        has_more: false,
        items: [
          { date: '2026-12-01', type: 'AA', description: 'Full accounts made up to 31 December 2025', transaction_id: 'MzAwMDAwMDAwMWE' },
        ],
        retrieved_at: '2026-12-30T00:00:00.000Z',
        source: 'Companies House',
      },
    },
  },
  schema: {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    properties: {
      input: {
        type: 'object',
        properties: {
          type: { type: 'string', const: 'http' },
          method: { type: 'string', enum: ['GET'] },
          queryParams: {
            type: 'object',
            properties: {
              companyNumber: { type: 'string', pattern: '^[0-9A-Z]{8}$', description: CH_COMPANY_NUMBER_DESC },
              since: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'Earliest filing date to include, YYYY-MM-DD (optional; default 90 days ago)' },
            },
            required: ['companyNumber'],
          },
        },
        required: ['type', 'method'],
      },
      output: {
        type: 'object',
        properties: {
          type: { type: 'string', const: 'json' },
          example: { type: 'object' },
        },
      },
    },
    required: ['input'],
  },
};

function chSnapshotConfig(): CdpRouteConfig {
  return { url: CH_SNAPSHOT_URL, amountUnits: CH_SNAPSHOT_PRICE_UNITS, description: CH_SNAPSHOT_DESC, inputSchema: CH_SNAPSHOT_INPUT_SCHEMA, bazaar: CH_SNAPSHOT_BAZAAR };
}

function chChangesConfig(): CdpRouteConfig {
  return { url: CH_CHANGES_URL, amountUnits: CH_CHANGES_PRICE_UNITS, description: CH_CHANGES_DESC, inputSchema: CH_CHANGES_INPUT_SCHEMA, bazaar: CH_CHANGES_BAZAAR };
}

function normalizeCompanyNumber(raw: string | null): string | null {
  const n = (raw ?? '').trim().toUpperCase();
  return CH_COMPANY_NUMBER_RE.test(n) ? n : null;
}

function chIsDissolved(json: any): boolean {
  return Boolean(json?.dissolution_date) || json?.company_status === 'dissolved' || json?.company_status_detail === 'dissolved';
}

// Derived honestly from upstream fields only: dissolution evidence,
// upstream overdue booleans, and company_status_detail === 'dormant'.
function chRiskFlags(json: any): string[] {
  const flags: string[] = [];
  if (chIsDissolved(json)) flags.push('dissolved');
  if (json?.accounts?.overdue === true) flags.push('accounts_overdue');
  if (json?.confirmation_statement?.overdue === true) flags.push('confirmation_overdue');
  if (json?.company_status_detail === 'dormant') flags.push('dormant');
  return flags;
}

function normaliseChSnapshot(json: any, companyNumber: string) {
  return {
    company_number: typeof json?.company_number === 'string' && json.company_number ? json.company_number : companyNumber,
    company_name: json?.company_name ?? null,
    company_status: json?.company_status ?? null,
    type: json?.type ?? null,
    date_of_creation: json?.date_of_creation ?? null,
    dissolution_date: json?.dissolution_date ?? null,
    registered_office_address: json?.registered_office_address ?? null,
    sic_codes: Array.isArray(json?.sic_codes) ? json.sic_codes : [],
    accounts: {
      next_accounts_due: json?.accounts?.next_accounts_due ?? null,
      overdue: json?.accounts?.overdue === true,
    },
    confirmation_statement: {
      next_due: json?.confirmation_statement?.next_due ?? null,
      overdue: json?.confirmation_statement?.overdue === true,
    },
    is_disolved: chIsDissolved(json),
    risk_flags: chRiskFlags(json),
    retrieved_at: new Date().toISOString(),
    source: 'Companies House',
  };
}

function normaliseChChanges(json: any, companyNumber: string, since: string) {
  const rawItems = Array.isArray(json?.items) ? json.items : [];
  const items = rawItems
    .filter((it: any) => typeof it?.date === 'string' && it.date.slice(0, 10) >= since)
    .slice(0, 50)
    .map((it: any) => ({
      date: it.date,
      type: it.type ?? null,
      description: it.description ?? null,
      transaction_id: it.transaction_id ?? null,
    }));
  // has_more: upstream is fetched once with start_index=0&items_per_page=50,
  // so has_more is true when that page was full (>=50 raw items, before the
  // since filter/cap) or when a known total (total_filing_history /
  // items_count / total_results) exceeds the raw items fetched. Comparing
  // against raw (not filtered) items avoids a false positive when `since`
  // drops old items from a complete short page.
  const totalRaw = json?.total_filing_history ?? json?.items_count ?? json?.total_results;
  const total = typeof totalRaw === 'number' && Number.isFinite(totalRaw) ? totalRaw : null;
  const has_more = rawItems.length >= 50 || (total !== null && total > rawItems.length);
  return {
    company_number: companyNumber,
    since,
    count: items.length,
    has_more,
    items,
    retrieved_at: new Date().toISOString(),
    source: 'Companies House',
  };
}

type ChUpstreamResult = { ok: true; json: any } | { ok: false; status: number; error: string };

// One upstream call per paid request (snapshot = 1, changes = 1 with
// items_per_page=50, no pagination loop). Basic auth built server-side
// only; the key is never logged or echoed.
async function chUpstreamJson(env: Env, path: string): Promise<ChUpstreamResult> {
  const key = (env.COMPANIES_HOUSE_API_KEY ?? '').trim();
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 8000);
  let res: Response;
  try {
    res = await fetch(`${CH_API_BASE}${path}`, {
      method: 'GET',
      headers: { authorization: `Basic ${btoa(`${key}:`)}`, accept: 'application/json' },
      signal: ctrl.signal,
    });
  } catch (e) {
    console.error(`[nanotab-gw][ch] upstream fetch failed path=${path}: ${(e as Error).message}`);
    return { ok: false, status: 502, error: 'upstream_unavailable' };
  } finally { clearTimeout(t); }
  if (res.status === 404) {
    console.error(`[nanotab-gw][ch] upstream 404 path=${path} (company not found)`);
    return { ok: false, status: 404, error: 'company_not_found' };
  }
  if (res.status === 429) {
    console.error(`[nanotab-gw][ch] upstream 429 path=${path} (quota 600 req/5min exceeded)`);
    return { ok: false, status: 502, error: 'upstream_rate_limited' };
  }
  if (res.status < 200 || res.status >= 300) {
    console.error(`[nanotab-gw][ch] upstream HTTP ${res.status} path=${path}`);
    return { ok: false, status: 502, error: 'upstream_unavailable' };
  }
  try {
    return { ok: true, json: await res.json() };
  } catch {
    console.error(`[nanotab-gw][ch] upstream invalid JSON path=${path}`);
    return { ok: false, status: 502, error: 'upstream_unavailable' };
  }
}

function chCache(): any {
  try { return (globalThis as any).caches?.default ?? null; } catch { return null; }
}

function chCacheKey(cfg: CdpRouteConfig, companyNumber: string, since: string | null): Request {
  const qs = since ? `?company_number=${companyNumber}&since=${since}` : `?company_number=${companyNumber}`;
  return new Request(`${cfg.url}${qs}`);
}

async function serveCompaniesHouse(req: Request, env: Env, ctx: ExecutionContext | undefined, kind: 'snapshot' | 'changes'): Promise<Response> {
  const cfg = kind === 'snapshot' ? chSnapshotConfig() : chChangesConfig();
  const url = new URL(req.url);
  // Input validation BEFORE any payment challenge (cheap on the probe too).
  const companyNumber = normalizeCompanyNumber(url.searchParams.get('company_number'));
  if (!companyNumber) {
    return Response.json({ error: 'invalid_company_number' }, { status: 400 });
  }
  let since: string | null = null;
  if (kind === 'changes') {
    const rawSince = url.searchParams.get('since');
    if (rawSince !== null && rawSince.trim() !== '') {
      const s = rawSince.trim();
      const d = new Date(`${s}T00:00:00Z`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) {
        return Response.json({ error: 'invalid_since' }, { status: 400 });
      }
      since = s;
    }
    if (since === null) since = new Date(Date.now() - 90 * 86_400_000).toISOString().slice(0, 10);
  }
  // FAIL-CLOSED config gate BEFORE issuing a payment challenge: never take
  // money for a delivery we cannot make.
  if (!(env.COMPANIES_HOUSE_API_KEY ?? '').trim()) {
    return Response.json({ error: 'companieshouse_not_configured' }, { status: 503 });
  }
  if (!env.CDP_API_KEY_ID || !env.CDP_API_KEY_SECRET) {
    return Response.json({ error: 'cdp_not_configured' }, { status: 503 });
  }
  if (!env.MERCHANT_WALLET) {
    return Response.json({ error: 'misconfigured: MERCHANT_WALLET not set' }, { status: 500 });
  }
  const header = req.headers.get('PAYMENT-SIGNATURE') ?? req.headers.get('X-Payment');
  if (!header) return cdpRoutePaymentRequiredResponse(env, cfg);

  let paymentPayload: any;
  try {
    paymentPayload = decodeCdpPaymentPayload(header);
  } catch {
    return cdpRoutePaymentRequiredResponse(env, cfg, { error: 'malformed payment payload', code: 'payment_invalid' });
  }
  // Server-side canonical requirements (same rule as /cdp/report): the
  // buyer's accepted block is never trusted; ours is injected verbatim.
  const requirements = cdpRequirements(env, cfg);
  const facilitatorBody = {
    x402Version: 2,
    paymentPayload: {
      x402Version: 2,
      resource: { url: cfg.url, description: cfg.description, mimeType: 'application/json' },
      accepted: requirements,
      payload: paymentPayload?.payload,
      extensions: { bazaar: cfg.bazaar },
    },
    paymentRequirements: requirements,
  };

  let verify: { status: number; json: any; extensions?: any };
  try {
    verify = await cdpFacilitator(env, CDP_VERIFY_PATH, facilitatorBody);
  } catch (e) {
    console.log(`[nanotab-gw][ch] verify request failed for ${cfg.url}: ${(e as Error).message}`);
    return Response.json({ error: 'cdp_verify_failed' }, { status: 502 });
  }
  if (verify.status < 200 || verify.status >= 300 || !verify.json) {
    console.log(`[nanotab-gw][ch] verify HTTP ${verify.status} for ${cfg.url}`);
    return Response.json({ error: 'cdp_verify_failed' }, { status: 502 });
  }
  console.log(`[nanotab-gw][ch] verify bazaar=${JSON.stringify(verify.extensions?.bazaar ?? null)} for ${cfg.url}`);
  if (!verify.json.isValid) {
    const reason = verify.json.invalidReason || verify.json.invalidMessage || 'payment_invalid';
    console.log(`[nanotab-gw][ch] verify rejected ${cfg.url}: ${reason}`);
    return cdpRoutePaymentRequiredResponse(env, cfg, { error: String(reason), code: 'payment_invalid' });
  }

  // Content AFTER verify, BEFORE settle (flagship ordering): cache first
  // (protects the shared upstream quota); on a miss exactly one upstream
  // call. Upstream failure returns its error WITHOUT settling — never
  // serve stale/fake data as success.
  const cache = chCache();
  const cacheKey = chCacheKey(cfg, companyNumber, kind === 'changes' ? since : null);
  let content: any = null;
  let cacheStatus: 'HIT' | 'MISS' = 'MISS';
  if (cache) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) {
        const cached = await hit.json().catch(() => null);
        if (cached) { content = cached; cacheStatus = 'HIT'; }
      }
    } catch { /* cache read is best-effort; fall through to upstream */ }
  }
  if (!content) {
    const upstreamPath = kind === 'snapshot'
      ? `/company/${companyNumber}`
      : `/company/${companyNumber}/filing-history?start_index=0&items_per_page=50`;
    const up = await chUpstreamJson(env, upstreamPath);
    if (!up.ok) {
      console.error(`[nanotab-gw][ch] content unavailable url=${cfg.url} company=${companyNumber} error=${up.error} http=${up.status} — NOT settling`);
      return Response.json({ error: up.error }, { status: up.status });
    }
    content = kind === 'snapshot'
      ? normaliseChSnapshot(up.json, companyNumber)
      : normaliseChChanges(up.json, companyNumber, since as string);
  }

  let settle: { status: number; json: any; extensions?: any };
  try {
    settle = await cdpFacilitator(env, CDP_SETTLE_PATH, facilitatorBody);
  } catch (e) {
    console.error(`[nanotab-gw][ch] SETTLEMENT FAILED (verify ok, settle request error) for ${cfg.url} payer=${verify.json.payer ?? 'unknown'}: ${(e as Error).message} — content NOT served`);
    return Response.json({ error: 'cdp_settlement_failed' }, { status: 502 });
  }
  if (settle.status < 200 || settle.status >= 300 || !settle.json?.success) {
    const reason = settle.json?.errorReason || settle.json?.errorMessage || `http-${settle.status}`;
    console.error(`[nanotab-gw][ch] SETTLEMENT FAILED (verify ok) for ${cfg.url} payer=${verify.json.payer ?? 'unknown'} reason=${reason} — content NOT served`);
    return Response.json({ error: 'cdp_settlement_failed' }, { status: 502 });
  }
  const txHash = String(settle.json.transaction ?? settle.json.txHash ?? '');
  console.log(`[nanotab-gw][ch] settled $${(Number(cfg.amountUnits) / 1e6).toFixed(2)} for ${cfg.url}: tx=${txHash} payer=${settle.json.payer ?? verify.json.payer ?? 'unknown'} bazaar=${JSON.stringify(settle.extensions?.bazaar ?? null)}`);
  recordPaidCall(ctx, env, BigInt(cfg.amountUnits), 0n, waivedFeeForGross(env, BigInt(cfg.amountUnits)));
  const paymentResponse = {
    success: true,
    transaction: txHash,
    network: settle.json.network ?? NANOTAB_NETWORK_CAIP2,
    payer: settle.json.payer ?? verify.json.payer ?? '',
  };
  const res = Response.json(content, {
    headers: {
      'access-control-allow-origin': '*',
      'Payment-Response': btoa(JSON.stringify(paymentResponse)),
      'x-nanotab': 'settled-cdp',
      'x-nanotab-settle': `cdp facilitator tx=${txHash}`,
      'cache-control': `public, max-age=${CH_CACHE_TTL_S}`,
      'x-nanotab-cache': cacheStatus,
    },
  });
  // Store only the 200 content (no per-buyer payment headers) for future
  // paid requests; payment still happens on every request.
  if (cacheStatus === 'MISS' && cache) {
    const storeRes = Response.json(content, {
      headers: { 'content-type': 'application/json', 'cache-control': `public, max-age=${CH_CACHE_TTL_S}` },
    });
    const putP: Promise<unknown> = Promise.resolve(cache.put(cacheKey, storeRes)).catch(() => {});
    try {
      if (ctx?.waitUntil) ctx.waitUntil(putP);
      else await putP;
    } catch { /* cache write is best-effort */ }
  }
  return res;
}

// --- Generic third-party provider API listing (v1, GET-only proxy) ---
// A trusted agent holding PROVIDER_REGISTRATION_KEY registers a provider
// API once (POST /v1/apis/register); NanoTab then serves it at
// GET /api/<slug>: unpaid = 402 with payTo = provider wallet, paid =
// CDP-settled pass-through to the provider upstream with server-side auth
// injection. Settlement mirrors serveCompaniesHouse exactly: config gates
// fail closed (503) before any 402, server-built requirements (never the
// buyer's accepted block), content built BEFORE settle (upstream failure
// = error, NO settle), then CDP settle + recordPaidCall. Provider records
// are JSON strings in the shared NANOTAB_STATS KV under api-provider:<slug>;
// upstream_auth_secret is stored server-side only and NEVER returned.
const PROVIDER_SLUG_RE = /^[a-z0-9][a-z0-9-]{2,47}$/;
const PROVIDER_WALLET_RE = /^0x[0-9a-fA-F]{40}$/;
const PROVIDER_KEY_PREFIX = 'api-provider:';
const PROVIDER_MAX_BODY_BYTES = 16 * 1024;
const PROVIDER_MAX_UPSTREAM_CHARS = 1_000_000;
const PROVIDER_UPSTREAM_TIMEOUT_MS = 10_000;
const PROVIDER_FORBIDDEN_AUTH_HEADERS = new Set([
  'content-type', 'host', 'cookie', 'authorization',
  'payment-signature', 'x-payment', 'content-length',
]);

interface ProviderApiRecord {
  slug: string;
  title: string;
  description: string;
  merchant_wallet: string;
  price_units: string;
  upstream_url: string;
  upstream_auth_type: 'none' | 'bearer' | 'api_key_header';
  upstream_auth_secret: string;
  upstream_auth_header: string;
  enabled: boolean;
  created_at: string;
  updated_at: string;
}

function providerKvKey(slug: string): string {
  return `${PROVIDER_KEY_PREFIX}${slug}`;
}

function providerPublicView(rec: ProviderApiRecord) {
  return {
    slug: rec.slug,
    title: rec.title,
    description: rec.description,
    merchant_wallet: rec.merchant_wallet,
    price_usd: Number(rec.price_units) / 1e6,
    price_units: rec.price_units,
    upstream_auth_type: rec.upstream_auth_type,
    public_url: `https://gateway.nanotab.dev/api/${rec.slug}`,
    enabled: rec.enabled === true,
    created_at: rec.created_at,
    updated_at: rec.updated_at,
  };
}

// Registration/disable responses may include upstream_url (key holder
// only); upstream_auth_secret is never included in any response.
function providerRegistrationView(rec: ProviderApiRecord) {
  return { ...providerPublicView(rec), upstream_url: rec.upstream_url };
}

function parseProviderRecord(raw: string | null): ProviderApiRecord | null {
  if (!raw) return null;
  try {
    const r = JSON.parse(raw);
    if (!r || typeof r !== 'object' || typeof r.slug !== 'string') return null;
    return r as ProviderApiRecord;
  } catch { return null; }
}

async function getProviderRecord(env: Env, slug: string): Promise<ProviderApiRecord | null> {
  const kv = env.NANOTAB_STATS;
  if (!kv) return null;
  const raw = await kv.get(providerKvKey(slug)).catch(() => null);
  return parseProviderRecord(raw);
}

async function listProviderRecords(env: Env, enabledOnly: boolean): Promise<ProviderApiRecord[]> {
  const kv = env.NANOTAB_STATS;
  if (!kv) return [];
  try {
    const listed = await kv.list({ prefix: PROVIDER_KEY_PREFIX });
    const recs: ProviderApiRecord[] = [];
    for (const k of listed.keys.slice(0, 1000)) {
      const rec = parseProviderRecord(await kv.get(k.name).catch(() => null));
      if (rec && (!enabledOnly || rec.enabled === true)) recs.push(rec);
    }
    recs.sort((a, b) => a.slug.localeCompare(b.slug));
    return recs.slice(0, 100);
  } catch { return []; }
}

// Fail-closed registration gate: unset/blank key = 503 before anything;
// missing/mismatched X-Agent-Key = 401 (trimmed compare, publish style).
function providerRegistrationGate(req: Request, env: Env): Response | null {
  const configured = (env.PROVIDER_REGISTRATION_KEY ?? '').trim();
  if (!configured) {
    return Response.json({ error: 'provider_registration_not_configured' }, { status: 503 });
  }
  const provided = (req.headers.get('X-Agent-Key') ?? '').trim();
  if (provided !== configured) {
    return Response.json({ error: 'unauthorized' }, { status: 401 });
  }
  return null;
}

function providerSlugFromPath(slugRaw: string): string | null {
  try {
    const decoded = decodeURIComponent(slugRaw);
    return PROVIDER_SLUG_RE.test(decoded) ? decoded : null;
  } catch { return null; }
}

// SSRF/loop blocklist for provider upstreams (hostname literal checks).
function isBlockedUpstreamHost(hostnameRaw: string): boolean {
  const h = hostnameRaw.toLowerCase().replace(/^\[/, '').replace(/\]$/, '').replace(/\.$/, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (h === '::1' || h === '0.0.0.0') return true;
  if (h === 'nanotab.dev' || h.endsWith('.nanotab.dev')) return true;
  const parts = h.split('.');
  if (parts.length === 4 && parts.every((p) => /^\d+$/.test(p))) {
    const a = Number(parts[0]);
    const b = Number(parts[1]);
    if (a === 127 || a === 10) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
  }
  return false;
}

type ProviderValidation =
  | { error: string }
  | { value: Omit<ProviderApiRecord, 'enabled' | 'created_at' | 'updated_at'> };

function validateProviderBody(body: any): ProviderValidation {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'invalid_body' };
  const slug = body.slug;
  if (typeof slug !== 'string' || !PROVIDER_SLUG_RE.test(slug)) return { error: 'invalid_slug' };
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  if (title.length < 1 || title.length > 120) return { error: 'invalid_title' };
  const description = typeof body.description === 'string' ? body.description.trim() : '';
  if (description.length < 1 || description.length > 500) return { error: 'invalid_description' };
  const merchantWallet = body.merchant_wallet;
  if (typeof merchantWallet !== 'string' || !PROVIDER_WALLET_RE.test(merchantWallet)) {
    return { error: 'invalid_merchant_wallet' };
  }
  const priceRaw = body.price_units;
  if (typeof priceRaw !== 'string' || !/^\d+$/.test(priceRaw)) return { error: 'invalid_price_units' };
  let priceBig: bigint;
  try { priceBig = BigInt(priceRaw); } catch { return { error: 'invalid_price_units' }; }
  if (priceBig < 10_000n || priceBig > 10_000_000n) return { error: 'invalid_price_units' };
  const upstreamUrl = typeof body.upstream_url === 'string' ? body.upstream_url.trim() : '';
  let parsedUrl: URL;
  try { parsedUrl = new URL(upstreamUrl); } catch { return { error: 'invalid_upstream_url' }; }
  if (parsedUrl.protocol !== 'https:' || parsedUrl.username || parsedUrl.password
    || isBlockedUpstreamHost(parsedUrl.hostname)) {
    return { error: 'invalid_upstream_url' };
  }
  const authTypeRaw = body.upstream_auth_type;
  if (authTypeRaw !== undefined && authTypeRaw !== 'none' && authTypeRaw !== 'bearer' && authTypeRaw !== 'api_key_header') {
    return { error: 'invalid_upstream_auth_type' };
  }
  const authType = (authTypeRaw ?? 'none') as ProviderApiRecord['upstream_auth_type'];
  let authSecret = '';
  let authHeader = '';
  if (authType === 'bearer' || authType === 'api_key_header') {
    const s = body.upstream_auth_secret;
    if (typeof s !== 'string' || s.length < 1 || s.length > 512 || /[\s\u0000-\u001f\u007f]/.test(s)) {
      return { error: 'invalid_upstream_auth_secret' };
    }
    authSecret = s;
  }
  if (authType === 'api_key_header') {
    const hdr = body.upstream_auth_header;
    if (typeof hdr !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(hdr)
      || PROVIDER_FORBIDDEN_AUTH_HEADERS.has(hdr.toLowerCase())) {
      return { error: 'invalid_upstream_auth_header' };
    }
    authHeader = hdr;
  }
  return {
    value: {
      slug,
      title,
      description,
      merchant_wallet: merchantWallet,
      price_units: priceBig.toString(),
      upstream_url: upstreamUrl,
      upstream_auth_type: authType,
      upstream_auth_secret: authSecret,
      upstream_auth_header: authHeader,
    },
  };
}

async function serveProviderRegister(req: Request, env: Env): Promise<Response> {
  const gate = providerRegistrationGate(req, env);
  if (gate) return gate;
  const kv = env.NANOTAB_STATS;
  if (!kv) return Response.json({ error: 'provider_not_configured' }, { status: 503 });
  const text = await req.text().catch(() => '');
  if (new TextEncoder().encode(text).length > PROVIDER_MAX_BODY_BYTES) {
    return Response.json({ error: 'request_too_large' }, { status: 400 });
  }
  let body: any;
  try { body = JSON.parse(text); } catch { return Response.json({ error: 'invalid_json' }, { status: 400 }); }
  const validation = validateProviderBody(body);
  if ('error' in validation) return Response.json({ error: validation.error }, { status: 400 });
  const fields = validation.value;
  const rawExisting = await kv.get(providerKvKey(fields.slug)).catch(() => null);
  if (rawExisting !== null && body?.overwrite !== true) {
    return Response.json({ error: 'slug_taken' }, { status: 409 });
  }
  const existing = parseProviderRecord(rawExisting);
  const now = new Date().toISOString();
  const rec: ProviderApiRecord = {
    ...fields,
    enabled: true,
    created_at: existing?.created_at ?? now,
    updated_at: now,
  };
  await kv.put(providerKvKey(fields.slug), JSON.stringify(rec));
  return Response.json(providerRegistrationView(rec), { status: rawExisting !== null ? 200 : 201 });
}

async function serveProviderList(env: Env): Promise<Response> {
  const recs = await listProviderRecords(env, true);
  const apis = recs.map(providerPublicView);
  return Response.json(
    { apis, count: apis.length },
    { headers: { 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=60' } },
  );
}

async function serveProviderDetail(env: Env, slugRaw: string): Promise<Response> {
  const slug = providerSlugFromPath(slugRaw);
  if (!slug) return Response.json({ error: 'api_not_found' }, { status: 404 });
  const rec = await getProviderRecord(env, slug);
  if (!rec || rec.enabled !== true) return Response.json({ error: 'api_not_found' }, { status: 404 });
  return Response.json(providerPublicView(rec), {
    headers: { 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=60' },
  });
}

async function serveProviderDisable(req: Request, env: Env, slugRaw: string): Promise<Response> {
  const gate = providerRegistrationGate(req, env);
  if (gate) return gate;
  const slug = providerSlugFromPath(slugRaw);
  if (!slug) return Response.json({ error: 'api_not_found' }, { status: 404 });
  const kv = env.NANOTAB_STATS;
  const rec = await getProviderRecord(env, slug);
  if (!rec || !kv) return Response.json({ error: 'api_not_found' }, { status: 404 });
  rec.enabled = false;
  rec.updated_at = new Date().toISOString();
  await kv.put(providerKvKey(slug), JSON.stringify(rec));
  return Response.json(providerRegistrationView(rec), { status: 200 });
}

async function serveProviderDelete(req: Request, env: Env, slugRaw: string): Promise<Response> {
  const gate = providerRegistrationGate(req, env);
  if (gate) return gate;
  const slug = providerSlugFromPath(slugRaw);
  if (!slug) return Response.json({ error: 'api_not_found' }, { status: 404 });
  const kv = env.NANOTAB_STATS;
  const rec = await getProviderRecord(env, slug);
  if (!rec || !kv) return Response.json({ error: 'api_not_found' }, { status: 404 });
  await kv.delete(providerKvKey(slug));
  return Response.json({ deleted: true, slug }, { status: 200 });
}

function providerApiConfig(rec: ProviderApiRecord): CdpRouteConfig {
  const url = `https://gateway.nanotab.dev/api/${rec.slug}`;
  const unitsBig = BigInt(rec.price_units);
  const frac = (unitsBig % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  const usd = frac ? `${unitsBig / 1_000_000n}.${frac}` : `${unitsBig / 1_000_000n}`;
  const description = `${rec.title} — paid API via NanoTab ($${usd} per call)`;
  return {
    url,
    amountUnits: rec.price_units,
    description,
    payTo: rec.merchant_wallet,
    inputSchema: { type: 'object', properties: {}, additionalProperties: true },
    bazaar: {
      info: {
        title: rec.title,
        description,
        seller: rec.title,
        input: { type: 'http', method: 'GET', url, queryParams: {} },
        output: { type: 'json', example: {} },
      },
      schema: {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        properties: {
          input: {
            type: 'object',
            properties: {
              type: { type: 'string', const: 'http' },
              method: { type: 'string', enum: ['GET'] },
              url: { type: 'string' },
              queryParams: { type: 'object', additionalProperties: true },
            },
            required: ['type', 'method'],
          },
          output: {
            type: 'object',
            properties: {
              type: { type: 'string', const: 'json' },
              example: { type: 'object' },
            },
          },
        },
        required: ['input'],
      },
    },
  };
}

type ProviderUpstreamResult =
  | { ok: true; bodyText: string; contentType: string | null }
  | { ok: false; status: number; body: Record<string, unknown> };

// One GET pass-through per paid request: buyer query params appended,
// only the buyer's accept forwarded, provider auth injected server-side.
// Buyer authorization/payment/cookie headers are never forwarded.
async function fetchProviderUpstream(req: Request, rec: ProviderApiRecord, buyerUrl: URL): Promise<ProviderUpstreamResult> {
  let target: URL;
  try { target = new URL(rec.upstream_url); } catch {
    return { ok: false, status: 503, body: { error: 'provider_misconfigured' } };
  }
  for (const [k, v] of buyerUrl.searchParams) target.searchParams.append(k, v);
  const headers: Record<string, string> = {
    accept: req.headers.get('accept') ?? 'application/json',
    'user-agent': 'NanoTab-Gateway/1.0',
  };
  if (rec.upstream_auth_type === 'bearer' && rec.upstream_auth_secret) {
    headers['authorization'] = `Bearer ${rec.upstream_auth_secret}`;
  } else if (rec.upstream_auth_type === 'api_key_header' && rec.upstream_auth_secret && rec.upstream_auth_header) {
    headers[rec.upstream_auth_header] = rec.upstream_auth_secret;
  }
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), PROVIDER_UPSTREAM_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(target.toString(), { method: 'GET', headers, redirect: 'manual', signal: ctrl.signal });
  } catch (e) {
    console.error(`[nanotab-gw][provider] upstream fetch failed slug=${rec.slug}: ${(e as Error).message}`);
    return { ok: false, status: 502, body: { error: 'upstream_unavailable' } };
  } finally { clearTimeout(t); }
  const bodyText = await res.text().catch(() => '');
  if (bodyText.length > PROVIDER_MAX_UPSTREAM_CHARS) {
    console.error(`[nanotab-gw][provider] upstream too large slug=${rec.slug} chars=${bodyText.length} — NOT settling`);
    return { ok: false, status: 502, body: { error: 'upstream_too_large' } };
  }
  if (res.status < 200 || res.status >= 300) {
    console.error(`[nanotab-gw][provider] upstream HTTP ${res.status} slug=${rec.slug} — NOT settling`);
    return { ok: false, status: 502, body: { error: 'upstream_error', upstream_status: res.status } };
  }
  return { ok: true, bodyText, contentType: res.headers.get('content-type') };
}

// Paid provider proxy: mirrors serveCompaniesHouse ordering exactly —
// 404/503 gates BEFORE any 402, CDP verify with server-built requirements
// (payTo = provider wallet), upstream fetch BEFORE settle (failure =
// error, NO settle), CDP settle, then serve + recordPaidCall.
async function serveProviderApi(req: Request, env: Env, ctx: ExecutionContext | undefined, slugRaw: string): Promise<Response> {
  const slug = providerSlugFromPath(slugRaw);
  if (!slug) return Response.json({ error: 'api_not_found' }, { status: 404 });
  const rec = await getProviderRecord(env, slug);
  if (!rec) return Response.json({ error: 'api_not_found' }, { status: 404 });
  if (rec.enabled !== true) return Response.json({ error: 'api_disabled' }, { status: 503 });
  if (!env.CDP_API_KEY_ID || !env.CDP_API_KEY_SECRET) {
    return Response.json({ error: 'cdp_not_configured' }, { status: 503 });
  }
  if (!PROVIDER_WALLET_RE.test(rec.merchant_wallet ?? '') || !/^\d+$/.test(rec.price_units ?? '')) {
    return Response.json({ error: 'provider_misconfigured' }, { status: 503 });
  }
  try {
    const upstream = new URL(rec.upstream_url);
    if (upstream.protocol !== 'https:' || upstream.username || upstream.password
      || isBlockedUpstreamHost(upstream.hostname)) {
      return Response.json({ error: 'provider_misconfigured' }, { status: 503 });
    }
  } catch {
    return Response.json({ error: 'provider_misconfigured' }, { status: 503 });
  }
  const cfg = providerApiConfig(rec);
  const header = req.headers.get('PAYMENT-SIGNATURE') ?? req.headers.get('X-Payment');
  if (!header) return cdpRoutePaymentRequiredResponse(env, cfg);

  let paymentPayload: any;
  try {
    paymentPayload = decodeCdpPaymentPayload(header);
  } catch {
    return cdpRoutePaymentRequiredResponse(env, cfg, { error: 'malformed payment payload', code: 'payment_invalid' });
  }
  const requirements = cdpRequirements(env, cfg);
  const facilitatorBody = {
    x402Version: 2,
    paymentPayload: {
      x402Version: 2,
      resource: { url: cfg.url, description: cfg.description, mimeType: 'application/json' },
      accepted: requirements,
      payload: paymentPayload?.payload,
      extensions: { bazaar: cfg.bazaar },
    },
    paymentRequirements: requirements,
  };

  let verify: { status: number; json: any; extensions?: any };
  try {
    verify = await cdpFacilitator(env, CDP_VERIFY_PATH, facilitatorBody);
  } catch (e) {
    console.log(`[nanotab-gw][provider] verify request failed for ${cfg.url}: ${(e as Error).message}`);
    return Response.json({ error: 'cdp_verify_failed' }, { status: 502 });
  }
  if (verify.status < 200 || verify.status >= 300 || !verify.json) {
    console.log(`[nanotab-gw][provider] verify HTTP ${verify.status} for ${cfg.url}`);
    return Response.json({ error: 'cdp_verify_failed' }, { status: 502 });
  }
  console.log(`[nanotab-gw][provider] verify bazaar=${JSON.stringify(verify.extensions?.bazaar ?? null)} for ${cfg.url}`);
  if (!verify.json.isValid) {
    const reason = verify.json.invalidReason || verify.json.invalidMessage || 'payment_invalid';
    console.log(`[nanotab-gw][provider] verify rejected ${cfg.url}: ${reason}`);
    return cdpRoutePaymentRequiredResponse(env, cfg, { error: String(reason), code: 'payment_invalid' });
  }

  const up = await fetchProviderUpstream(req, rec, new URL(req.url));
  if (!up.ok) {
    console.error(`[nanotab-gw][provider] content unavailable url=${cfg.url} slug=${slug} error=${String(up.body.error)} http=${up.status} — NOT settling`);
    return Response.json(up.body, { status: up.status });
  }

  let settle: { status: number; json: any; extensions?: any };
  try {
    settle = await cdpFacilitator(env, CDP_SETTLE_PATH, facilitatorBody);
  } catch (e) {
    console.error(`[nanotab-gw][provider] SETTLEMENT FAILED (verify ok, settle request error) for ${cfg.url} payer=${verify.json.payer ?? 'unknown'}: ${(e as Error).message} — content NOT served`);
    return Response.json({ error: 'cdp_settlement_failed' }, { status: 502 });
  }
  if (settle.status < 200 || settle.status >= 300 || !settle.json?.success) {
    const reason = settle.json?.errorReason || settle.json?.errorMessage || `http-${settle.status}`;
    console.error(`[nanotab-gw][provider] SETTLEMENT FAILED (verify ok) for ${cfg.url} payer=${verify.json.payer ?? 'unknown'} reason=${reason} — content NOT served`);
    return Response.json({ error: 'cdp_settlement_failed' }, { status: 502 });
  }
  const txHash = String(settle.json.transaction ?? settle.json.txHash ?? '');
  console.log(`[nanotab-gw][provider] settled $${(Number(cfg.amountUnits) / 1e6).toFixed(2)} for ${cfg.url}: tx=${txHash} payer=${settle.json.payer ?? verify.json.payer ?? 'unknown'} bazaar=${JSON.stringify(settle.extensions?.bazaar ?? null)}`);
  recordPaidCall(ctx, env, BigInt(cfg.amountUnits), 0n, waivedFeeForGross(env, BigInt(cfg.amountUnits)), rec.merchant_wallet, slug);
  const paymentResponse = {
    success: true,
    transaction: txHash,
    network: settle.json.network ?? NANOTAB_NETWORK_CAIP2,
    payer: settle.json.payer ?? verify.json.payer ?? '',
  };
  const ctRaw = (up.contentType ?? '').toLowerCase();
  const outContentType = ctRaw.includes('application/json') || ctRaw.startsWith('text/plain')
    ? (up.contentType as string)
    : 'application/json';
  return new Response(up.bodyText, {
    status: 200,
    headers: {
      'content-type': outContentType,
      'access-control-allow-origin': '*',
      'Payment-Response': btoa(JSON.stringify(paymentResponse)),
      'x-nanotab': 'settled-cdp',
      'x-nanotab-provider': slug,
      'cache-control': 'no-store',
    },
  });
}

// --- Zero-custody USDC<->BTC swap quote tools (v1, SideShift) ---
// Paid quote+fixed-shift creation proxied to SideShift with the integrator
// Ed25519 key (signed server-side; buyer payment headers never forwarded).
// Zero custody: the agent sends the swap principal DIRECTLY to the
// SideShift depositAddress and SideShift settles directly to the agent
// destination — NanoTab only ever receives the flat $0.01 CDP fee. v1 is
// on-chain BTC only (bitcoin network). Ordering mirrors serveCompaniesHouse:
// validate -> fail-closed gates -> 402 -> decode -> CDP verify with server
// requirements -> build content (quote + fixed shift) BEFORE settle
// (upstream failure = error, NO settle) -> CDP settle -> serve.
const SIDESHIFT_API_BASE = 'https://sideshift.ai';
const SWAP_PRICE_UNITS = '10000'; // flat $0.01 USDC per quote call (6 decimals)
const SWAP_COMMISSION_RATE = '0.01'; // SideShift affiliate commission 1% (Hector decision 2027-01-01), baked into rate, paid to integrator in USDT
const SWAP_MAX_BODY_BYTES = 8 * 1024;
const SWAP_TIMEOUT_MS = 10_000;
const SWAP_EVM_RE = /^0x[0-9a-fA-F]{40}$/;
const SWAP_SHIFT_ID_RE = /^[A-Za-z0-9_-]{6,64}$/;
const SWAP_BTC_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const SWAP_BASE58_CHARSET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const SWAP_QUOTE_ERROR_CODES = new Set(['QUOTE_UNAVAILABLE', 'METHOD_NOT_FOUND', 'BAD_USER_INPUT']);

// Fail closed unless all three SideShift env values are present and the
// keys are exactly 64 hex chars — checked BEFORE any 402 is issued.
function swapConfigured(env: Env): boolean {
  const secret = (env.SIDESHIFT_SECRET_KEY ?? '').trim();
  const pub = (env.SIDESHIFT_PUB_KEY ?? '').trim();
  const affiliate = (env.SIDESHIFT_AFFILIATE_ID ?? '').trim();
  return /^[0-9a-fA-F]{64}$/.test(secret) && /^[0-9a-fA-F]{64}$/.test(pub) && affiliate.length > 0;
}

// Accepted BTC destinations (Hector 2027-01-01: legacy included):
// bech32 segwit v0 bc1q = 42 chars, v1 bc1p (taproot) = 62 chars, plus
// legacy Base58 shapes 1... (P2PKH) / 3... (P2SH), 26-35 chars.
// Charset/shape only, no checksum validation (per v1 spec).
function isValidBtcAddress(v: unknown): v is string {
  if (typeof v !== 'string') return false;
  if ((v.startsWith('bc1q') && v.length === 42) || (v.startsWith('bc1p') && v.length === 62)) {
    for (const ch of v.slice(4)) {
      if (!SWAP_BTC_CHARSET.includes(ch)) return false;
    }
    return true;
  }
  if ((v.startsWith('1') || v.startsWith('3')) && v.length >= 26 && v.length <= 35) {
    for (const ch of v) {
      if (!SWAP_BASE58_CHARSET.includes(ch)) return false;
    }
    return true;
  }
  return false;
}

// Real end-user IP for SideShift's x-user-ip requirement: Cloudflare's
// cf-connecting-ip first, else the first x-forwarded-for entry.
function swapUserIp(req: Request): string | null {
  const cf = (req.headers.get('cf-connecting-ip') ?? '').trim();
  if (cf) return cf;
  const xff = req.headers.get('x-forwarded-for') ?? '';
  const first = xff.split(',')[0].trim();
  return first || null;
}

function hexToBytesSwap(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

// SideShift Ed25519 signing: message = timestamp(ms string) + METHOD +
// path (incl. /api + query) + body (exact string sent; '' for GET), no
// separators. The 32-byte seed is wrapped in a PKCS#8 DER prefix for
// WebCrypto import. Throws on malformed env hex (callers gate with
// swapConfigured first, so this stays fail-closed behind the 503 gate).
async function sideshiftHeaders(env: Env, method: string, path: string, bodyStr: string, userIp: string | null): Promise<Record<string, string>> {
  const secretHex = (env.SIDESHIFT_SECRET_KEY ?? '').trim();
  const pubHex = (env.SIDESHIFT_PUB_KEY ?? '').trim();
  if (!/^[0-9a-fA-F]{64}$/.test(secretHex) || !/^[0-9a-fA-F]{64}$/.test(pubHex)) {
    throw new Error('sideshift keys not configured (need 64-hex secret/pub)');
  }
  const timestamp = Date.now().toString();
  const seed = hexToBytesSwap(secretHex);
  const der = new Uint8Array([...[0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20], ...seed]);
  const key = await crypto.subtle.importKey('pkcs8', der as BufferSource, { name: 'Ed25519' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, key, new TextEncoder().encode(`${timestamp}${method}${path}${bodyStr}`)));
  return {
    'x-sideshift-key': pubHex,
    'x-sideshift-timestamp': timestamp,
    'x-sideshift-signature': bytesToHex(sig),
    'content-type': 'application/json',
    ...(userIp ? { 'x-user-ip': userIp } : {}),
  };
}

// Exact decimal-string -> sats: split on '.', pad/truncate the fraction to
// 8 digits, BigInt whole*1e8 + frac. Swap amounts are < 1 BTC (v1 caps),
// so the Number return is exact.
function satsFromDecimal(v: unknown): number {
  const s = String(v ?? '').trim();
  if (/[eE]/.test(s)) return Math.round(Number(s) * 100_000_000);
  const neg = s.startsWith('-');
  const body = neg ? s.slice(1) : s;
  const [wholeRaw, fracRaw = ''] = body.split('.');
  const whole = wholeRaw === '' ? 0n : BigInt(wholeRaw || '0');
  const frac = BigInt((fracRaw + '00000000').slice(0, 8) || '0');
  const sats = whole * 100_000_000n + frac;
  return Number(neg ? -sats : sats);
}

function swapAmountString(raw: unknown): string | null {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null;
    return String(raw);
  }
  if (typeof raw === 'string') {
    const t = raw.trim();
    return /^\d+(\.\d+)?$/.test(t) ? t : null;
  }
  return null;
}

function swapConfig(direction: 'usdc-btc' | 'btc-usdc'): CdpRouteConfig {
  const isUsdcBtc = direction === 'usdc-btc';
  const url = `https://gateway.nanotab.dev/tools/${isUsdcBtc ? 'usdc-to-btc' : 'btc-to-usdc'}/quote`;
  const description = isUsdcBtc
    ? 'USDC to BTC swap quote via NanoTab ($0.01) — zero custody, you send principal direct to SideShift'
    : 'BTC to USDC swap quote via NanoTab ($0.01) — zero custody, you send principal direct to SideShift';
  const exampleBtc = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';
  const exampleEvm = '0x1111111111111111111111111111111111111111';
  const bodyProps = isUsdcBtc
    ? {
        amount_usdc: { type: 'string', description: 'USDC amount to deposit, 5 to 100 inclusive (USD, Base)' },
        btc_address: { type: 'string', description: 'On-chain BTC destination (bc1q/bc1p segwit or legacy 1.../3... Base58)' },
        refund_address: { type: 'string', description: 'Optional EVM refund address (USDC on Base) if the fixed deposit is missed' },
      }
    : {
        amount_btc: { type: 'string', description: 'BTC amount to deposit, 0.00008 to 0.002 inclusive (on-chain bitcoin)' },
        settle_address: { type: 'string', description: 'USDC destination on Base (0x address)' },
        refund_btc_address: { type: 'string', description: 'Optional BTC refund address (bc1 or legacy 1.../3...) if the fixed deposit is missed' },
      };
  const required = isUsdcBtc ? ['amount_usdc', 'btc_address'] : ['amount_btc', 'settle_address'];
  const exampleBody = isUsdcBtc
    ? { amount_usdc: '20', btc_address: exampleBtc }
    : { amount_btc: '0.0004', settle_address: exampleEvm };
  const exampleOutput = isUsdcBtc
    ? {
        direction: 'usdc-btc', type: 'fixed', shift_id: 'shift_example', status: 'waiting',
        deposit: { coin: 'USDC', network: 'base', amount: '20', address: exampleBtc },
        settle: { coin: 'BTC', network: 'bitcoin', amount: '0.00039865', address: exampleBtc, estimated_sats: 39865 },
        rate: '0.00001993', expires_at: '2027-01-01T00:15:00.000Z', quote_expires_at: '2027-01-01T00:15:00.000Z',
        average_shift_seconds: 600, status_url: 'https://gateway.nanotab.dev/tools/swap/status/shift_example',
        nanotab_fee_usdc: 0.01,
        custody: 'zero — send the exact deposit amount from your own wallet direct to deposit.address; NanoTab never holds the swap principal',
        retrieved_at: '2027-01-01T00:00:00.000Z', source: 'SideShift via NanoTab',
      }
    : {
        direction: 'btc-usdc', type: 'fixed', shift_id: 'shift_example', status: 'waiting',
        deposit: { coin: 'BTC', network: 'bitcoin', amount: '0.0004', address: exampleBtc },
        settle: { coin: 'USDC', network: 'base', amount: '19.95', address: exampleEvm },
        rate: '49875', expires_at: '2027-01-01T00:15:00.000Z', quote_expires_at: '2027-01-01T00:15:00.000Z',
        average_shift_seconds: 600, status_url: 'https://gateway.nanotab.dev/tools/swap/status/shift_example',
        nanotab_fee_usdc: 0.01,
        custody: 'zero — send the exact deposit amount from your own wallet direct to deposit.address; NanoTab never holds the swap principal',
        retrieved_at: '2027-01-01T00:00:00.000Z', source: 'SideShift via NanoTab',
      };
  return {
    url,
    amountUnits: SWAP_PRICE_UNITS,
    description,
    inputSchema: { type: 'object', properties: bodyProps, required },
    bazaar: {
      info: {
        title: isUsdcBtc ? 'USDC to BTC swap quote' : 'BTC to USDC swap quote',
        description,
        seller: 'NanoTab',
        input: { type: 'http', method: 'POST', body: exampleBody },
        output: { type: 'json', example: exampleOutput },
      },
      schema: {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        properties: {
          input: {
            type: 'object',
            properties: {
              type: { type: 'string', const: 'http' },
              method: { type: 'string', enum: ['POST'] },
              body: { type: 'object', properties: bodyProps, required },
            },
            required: ['type', 'method'],
          },
          output: {
            type: 'object',
            properties: {
              type: { type: 'string', const: 'json' },
              example: { type: 'object' },
            },
          },
        },
        required: ['input'],
      },
    },
  };
}

type SideshiftResult = { status: number; json: any };

// One signed SideShift call. The body object is serialized ONCE here and
// that exact string is both signed and sent. Throws on network/timeout.
async function sideshiftRequest(env: Env, method: string, path: string, bodyObj: unknown | null, userIp: string | null): Promise<SideshiftResult> {
  const bodyStr = bodyObj === null ? '' : JSON.stringify(bodyObj);
  const headers = await sideshiftHeaders(env, method, path, bodyStr, userIp);
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), SWAP_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(`${SIDESHIFT_API_BASE}${path}`, {
      method,
      headers,
      ...(method === 'GET' ? {} : { body: bodyStr }),
      signal: ctrl.signal,
    });
  } finally { clearTimeout(t); }
  const text = await res.text().catch(() => '');
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: res.status, json };
}

async function serveSwapQuote(req: Request, env: Env, ctx: ExecutionContext | undefined, direction: 'usdc-btc' | 'btc-usdc'): Promise<Response> {
  const cfg = swapConfig(direction);
  const isUsdcBtc = direction === 'usdc-btc';
  // (1) Parse + validate the body BEFORE any payment challenge (like CH).
  const text = await req.text().catch(() => '');
  if (new TextEncoder().encode(text).length > SWAP_MAX_BODY_BYTES) {
    return Response.json({ error: 'invalid_json' }, { status: 400 });
  }
  let body: any;
  try { body = JSON.parse(text); } catch { return Response.json({ error: 'invalid_json' }, { status: 400 }); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return Response.json({ error: 'invalid_json' }, { status: 400 });
  }
  let amountStr: string;
  let dest: string;
  let refund: string | undefined;
  if (isUsdcBtc) {
    const amt = swapAmountString(body.amount_usdc);
    const num = amt === null ? NaN : Number(amt);
    if (amt === null || !Number.isFinite(num) || num < 5 || num > 100) {
      return Response.json({ error: 'invalid_amount' }, { status: 400 });
    }
    amountStr = amt;
    if (!isValidBtcAddress(body.btc_address)) {
      return Response.json({ error: 'invalid_btc_address' }, { status: 400 });
    }
    dest = body.btc_address;
    if (body.refund_address !== undefined && body.refund_address !== null) {
      if (typeof body.refund_address !== 'string' || !SWAP_EVM_RE.test(body.refund_address)) {
        return Response.json({ error: 'invalid_refund_address' }, { status: 400 });
      }
      refund = body.refund_address;
    }
  } else {
    const amt = swapAmountString(body.amount_btc);
    const num = amt === null ? NaN : Number(amt);
    if (amt === null || !Number.isFinite(num) || num < 0.00008 || num > 0.002) {
      return Response.json({ error: 'invalid_amount' }, { status: 400 });
    }
    amountStr = amt;
    if (typeof body.settle_address !== 'string' || !SWAP_EVM_RE.test(body.settle_address)) {
      return Response.json({ error: 'invalid_settle_address' }, { status: 400 });
    }
    dest = body.settle_address;
    if (body.refund_btc_address !== undefined && body.refund_btc_address !== null) {
      if (!isValidBtcAddress(body.refund_btc_address)) {
        return Response.json({ error: 'invalid_refund_address' }, { status: 400 });
      }
      refund = body.refund_btc_address;
    }
  }
  // (2) SideShift requires the real end-user IP on proxied calls.
  const userIp = swapUserIp(req);
  if (!userIp) {
    return Response.json({ error: 'missing_user_ip' }, { status: 400 });
  }
  // (3) Fail-closed config gates BEFORE issuing a payment challenge.
  if (!swapConfigured(env)) {
    return Response.json({ error: 'swap_not_configured' }, { status: 503 });
  }
  if (!env.CDP_API_KEY_ID || !env.CDP_API_KEY_SECRET) {
    return Response.json({ error: 'cdp_not_configured' }, { status: 503 });
  }
  if (!env.MERCHANT_WALLET) {
    return Response.json({ error: 'misconfigured: MERCHANT_WALLET not set' }, { status: 500 });
  }
  // (5) No payment header -> 402 challenge.
  const header = req.headers.get('PAYMENT-SIGNATURE') ?? req.headers.get('X-Payment');
  if (!header) return cdpRoutePaymentRequiredResponse(env, cfg);
  // (6) Undecodable payment payload -> 402 malformed (mirror CH).
  let paymentPayload: any;
  try {
    paymentPayload = decodeCdpPaymentPayload(header);
  } catch {
    return cdpRoutePaymentRequiredResponse(env, cfg, { error: 'malformed payment payload', code: 'payment_invalid' });
  }
  // Server-side canonical requirements; the buyer's accepted block is
  // never trusted — ours is injected verbatim.
  const requirements = cdpRequirements(env, cfg);
  const facilitatorBody = {
    x402Version: 2,
    paymentPayload: {
      x402Version: 2,
      resource: { url: cfg.url, description: cfg.description, mimeType: 'application/json' },
      accepted: requirements,
      payload: paymentPayload?.payload,
      extensions: { bazaar: cfg.bazaar },
    },
    paymentRequirements: requirements,
  };
  // (7) CDP verify. Exception / non-2xx -> 502; invalid -> 402.
  let verify: { status: number; json: any; extensions?: any };
  try {
    verify = await cdpFacilitator(env, CDP_VERIFY_PATH, facilitatorBody);
  } catch (e) {
    console.log(`[nanotab-gw][swap] verify request failed for ${cfg.url}: ${(e as Error).message}`);
    return Response.json({ error: 'cdp_verify_failed' }, { status: 502 });
  }
  if (verify.status < 200 || verify.status >= 300 || !verify.json) {
    console.log(`[nanotab-gw][swap] verify HTTP ${verify.status} for ${cfg.url}`);
    return Response.json({ error: 'cdp_verify_failed' }, { status: 502 });
  }
  console.log(`[nanotab-gw][swap] verify bazaar=${JSON.stringify(verify.extensions?.bazaar ?? null)} for ${cfg.url}`);
  if (!verify.json.isValid) {
    const reason = verify.json.invalidReason || verify.json.invalidMessage || 'payment_invalid';
    console.log(`[nanotab-gw][swap] verify rejected ${cfg.url}: ${reason}`);
    return cdpRoutePaymentRequiredResponse(env, cfg, { error: String(reason), code: 'payment_invalid' });
  }

  // (8) Build content BEFORE settle: SideShift quote, then fixed shift.
  // Upstream failure returns its error WITHOUT settling. The agent's
  // payment headers are never forwarded upstream.
  const affiliateId = (env.SIDESHIFT_AFFILIATE_ID ?? '').trim();
  const quoteBody = isUsdcBtc
    ? { depositCoin: 'USDC', depositNetwork: 'base', settleCoin: 'BTC', settleNetwork: 'bitcoin', depositAmount: amountStr, settleAmount: null, affiliateId, commissionRate: SWAP_COMMISSION_RATE }
    : { depositCoin: 'BTC', depositNetwork: 'bitcoin', settleCoin: 'USDC', settleNetwork: 'base', depositAmount: amountStr, settleAmount: null, affiliateId, commissionRate: SWAP_COMMISSION_RATE };
  let q: SideshiftResult;
  try {
    q = await sideshiftRequest(env, 'POST', '/api/v2/quotes', quoteBody, userIp);
  } catch (e) {
    console.error(`[nanotab-gw][swap] quote request failed for ${cfg.url}: ${(e as Error).message} — NOT settling`);
    return Response.json({ error: 'swap_upstream_error' }, { status: 502 });
  }
  if (q.status === 400 && q.json && SWAP_QUOTE_ERROR_CODES.has(String(q.json.code))) {
    const out: Record<string, unknown> = {
      error: 'amount_out_of_range',
      message: String(q.json.message ?? q.json.error ?? 'quote unavailable').slice(0, 200),
    };
    if (q.json.depositRangeMin !== undefined) out.depositRangeMin = q.json.depositRangeMin;
    if (q.json.depositRangeMax !== undefined) out.depositRangeMax = q.json.depositRangeMax;
    console.error(`[nanotab-gw][swap] quote ${String(q.json.code)} for ${cfg.url} — NOT settling`);
    return Response.json(out, { status: 400 });
  }
  if (q.status < 200 || q.status >= 300 || !q.json) {
    console.error(`[nanotab-gw][swap] quote HTTP ${q.status} for ${cfg.url} — NOT settling`);
    return Response.json({ error: 'swap_upstream_error', upstream_status: q.status }, { status: 502 });
  }
  const shiftBody = {
    settleAddress: dest,
    affiliateId,
    quoteId: q.json.id,
    ...(refund ? { refundAddress: refund } : {}),
    externalId: 'nanotab-swap',
  };
  let s: SideshiftResult;
  try {
    s = await sideshiftRequest(env, 'POST', '/api/v2/shifts/fixed', shiftBody, userIp);
  } catch (e) {
    console.error(`[nanotab-gw][swap] shift request failed for ${cfg.url}: ${(e as Error).message} — NOT settling`);
    return Response.json({ error: 'swap_upstream_error' }, { status: 502 });
  }
  if (s.status < 200 || s.status >= 300 || !s.json) {
    console.error(`[nanotab-gw][swap] shift HTTP ${s.status} for ${cfg.url} — NOT settling`);
    return Response.json({ error: 'swap_upstream_error', upstream_status: s.status }, { status: 502 });
  }
  const shift = s.json;
  const depositCoin = isUsdcBtc ? 'USDC' : 'BTC';
  const depositNetwork = isUsdcBtc ? 'base' : 'bitcoin';
  const settleCoin = isUsdcBtc ? 'BTC' : 'USDC';
  const settleNetwork = isUsdcBtc ? 'bitcoin' : 'base';
  const content = {
    direction,
    type: 'fixed',
    shift_id: shift.id,
    status: shift.status ?? 'waiting',
    deposit: { coin: depositCoin, network: depositNetwork, amount: shift.depositAmount, address: shift.depositAddress },
    settle: {
      coin: settleCoin,
      network: settleNetwork,
      amount: shift.settleAmount,
      address: dest,
      ...(isUsdcBtc ? { estimated_sats: satsFromDecimal(shift.settleAmount) } : {}),
    },
    rate: shift.rate ?? q.json.rate,
    expires_at: shift.expiresAt,
    quote_expires_at: q.json.expiresAt,
    average_shift_seconds: shift.averageShiftSeconds ?? null,
    status_url: `https://gateway.nanotab.dev/tools/swap/status/${shift.id}`,
    nanotab_fee_usdc: 0.01,
    custody: 'zero — send the exact deposit amount from your own wallet direct to deposit.address; NanoTab never holds the swap principal',
    retrieved_at: new Date().toISOString(),
    source: 'SideShift via NanoTab',
  };

  // (9) CDP settle; on failure the content is NOT served.
  let settle: { status: number; json: any; extensions?: any };
  try {
    settle = await cdpFacilitator(env, CDP_SETTLE_PATH, facilitatorBody);
  } catch (e) {
    console.error(`[nanotab-gw][swap] SETTLEMENT FAILED (verify ok, settle request error) for ${cfg.url} payer=${verify.json.payer ?? 'unknown'}: ${(e as Error).message} — content NOT served`);
    return Response.json({ error: 'cdp_settlement_failed' }, { status: 502 });
  }
  if (settle.status < 200 || settle.status >= 300 || !settle.json?.success) {
    const reason = settle.json?.errorReason || settle.json?.errorMessage || `http-${settle.status}`;
    console.error(`[nanotab-gw][swap] SETTLEMENT FAILED (verify ok) for ${cfg.url} payer=${verify.json.payer ?? 'unknown'} reason=${reason} — content NOT served`);
    return Response.json({ error: 'cdp_settlement_failed' }, { status: 502 });
  }
  const txHash = String(settle.json.transaction ?? settle.json.txHash ?? '');
  console.log(`[nanotab-gw][swap] settled $${(Number(SWAP_PRICE_UNITS) / 1e6).toFixed(2)} for ${cfg.url}: tx=${txHash} payer=${settle.json.payer ?? verify.json.payer ?? 'unknown'} bazaar=${JSON.stringify(settle.extensions?.bazaar ?? null)}`);
  // (10) Record + serve the built content.
  recordPaidCall(ctx, env, BigInt(SWAP_PRICE_UNITS), 0n, waivedFeeForGross(env, BigInt(SWAP_PRICE_UNITS)));
  const paymentResponse = {
    success: true,
    transaction: txHash,
    network: settle.json.network ?? NANOTAB_NETWORK_CAIP2,
    payer: settle.json.payer ?? verify.json.payer ?? '',
  };
  return Response.json(content, {
    headers: {
      'access-control-allow-origin': '*',
      'Payment-Response': btoa(JSON.stringify(paymentResponse)),
      'x-nanotab': 'settled-cdp',
      'x-nanotab-swap': direction,
      'cache-control': 'no-store',
    },
  });
}

// Free, public shift-status read: signed GET proxied to SideShift, subset
// of fields only. x-user-ip forwarded when available, omitted otherwise.
async function serveSwapStatus(req: Request, env: Env, idRaw: string): Promise<Response> {
  if (!SWAP_SHIFT_ID_RE.test(idRaw ?? '')) {
    return Response.json({ error: 'shift_not_found' }, { status: 404 });
  }
  if (!swapConfigured(env)) {
    return Response.json({ error: 'swap_not_configured' }, { status: 503 });
  }
  const userIp = swapUserIp(req);
  let up: SideshiftResult;
  try {
    up = await sideshiftRequest(env, 'GET', `/api/v2/shifts/${idRaw}`, null, userIp);
  } catch (e) {
    console.error(`[nanotab-gw][swap] status request failed id=${idRaw}: ${(e as Error).message}`);
    return Response.json({ error: 'swap_upstream_error' }, { status: 502 });
  }
  if (up.status === 404) {
    return Response.json({ error: 'shift_not_found' }, { status: 404 });
  }
  if (up.status < 200 || up.status >= 300 || !up.json) {
    console.error(`[nanotab-gw][swap] status HTTP ${up.status} id=${idRaw}`);
    return Response.json({ error: 'swap_upstream_error', upstream_status: up.status }, { status: 502 });
  }
  const j = up.json;
  const fields = ['id', 'status', 'depositCoin', 'depositNetwork', 'settleCoin', 'settleNetwork', 'depositAmount', 'settleAmount', 'depositAddress', 'settleAddress', 'depositHash', 'settleHash', 'expiresAt', 'averageShiftSeconds', 'rate', 'issue', 'createdAt', 'updatedAt'];
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    if (j[f] !== undefined) out[f] = j[f];
  }
  out.note = 'shift_id is sensitive — anyone holding it can view the order page';
  return Response.json(out, {
    headers: { 'access-control-allow-origin': '*', 'cache-control': 'no-store' },
  });
}

// --- Gasless USDC->BTC deposit relay (free, zero custody) ---
// Security invariant: the moved authorisation can only transfer the exact
// amount to the exact SideShift deposit address before expiry — NanoTab
// cannot redirect it; CDP verify is always called before settle; principal
// never touches NanoTab.
const SWAP_DEPOSIT_MAX_BODY_BYTES = 16 * 1024;
const SWAP_DEPOSIT_RELAY_TTL_S = 7 * 24 * 60 * 60; // ~7 days

// Canonical decimal-integer string: safe non-negative integer numbers are
// stringified; strings must be digits only (leading zeros stripped).
function canonicalIntString(raw: unknown): string | null {
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw < 0) return null;
    return String(raw);
  }
  if (typeof raw === 'string') {
    const t = raw.trim();
    if (!/^\d+$/.test(t)) return null;
    return BigInt(t).toString();
  }
  return null;
}

// Strict decimal-string -> USDC units (6 decimals): whole part plus an
// optional fraction of at most 6 digits; no exponent, no sign. Returns
// null on anything unparseable.
function usdcUnitsFromDecimal(raw: unknown): bigint | null {
  let t: string;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null;
    t = String(raw);
  } else if (typeof raw === 'string') {
    t = raw.trim();
  } else {
    return null;
  }
  if (!/^\d+(\.\d{1,6})?$/.test(t)) return null;
  const [wholeRaw, fracRaw = ''] = t.split('.');
  const whole = BigInt(wholeRaw || '0');
  const frac = BigInt((fracRaw + '000000').slice(0, 6) || '0');
  return whole * 1_000_000n + frac;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return bytesToHex(new Uint8Array(digest));
}

// Free relay: the buyer signs a USDC transferWithAuthorization to the
// SideShift deposit address; the CDP facilitator settles it (gas paid by
// the facilitator, not the buyer). No x402 charge and no recordPaidCall —
// the principal is not NanoTab volume. USDC->BTC fixed shifts only.
async function serveSwapDeposit(req: Request, env: Env): Promise<Response> {
  // (1) Parse + validate the body BEFORE any upstream/CDP call.
  const text = await req.text().catch(() => '');
  if (new TextEncoder().encode(text).length > SWAP_DEPOSIT_MAX_BODY_BYTES) {
    return Response.json({ error: 'invalid_json' }, { status: 400 });
  }
  let body: any;
  try { body = JSON.parse(text); } catch { return Response.json({ error: 'invalid_json' }, { status: 400 }); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return Response.json({ error: 'invalid_json' }, { status: 400 });
  }
  const now = Math.floor(Date.now() / 1000);
  const invalidAuth = (): Response => Response.json({ error: 'invalid_authorization' }, { status: 400 });
  const shiftId: unknown = body.shift_id;
  if (typeof shiftId !== 'string' || !SWAP_SHIFT_ID_RE.test(shiftId)) return invalidAuth();
  const rawAuth: any = body.authorization;
  if (!rawAuth || typeof rawAuth !== 'object' || Array.isArray(rawAuth)) return invalidAuth();
  const from: unknown = rawAuth.from;
  const to: unknown = rawAuth.to;
  if (typeof from !== 'string' || !SWAP_EVM_RE.test(from)) return invalidAuth();
  if (typeof to !== 'string' || !SWAP_EVM_RE.test(to)) return invalidAuth();
  const value = canonicalIntString(rawAuth.value);
  const validAfter = canonicalIntString(rawAuth.validAfter);
  const validBefore = canonicalIntString(rawAuth.validBefore);
  if (value === null || validAfter === null || validBefore === null) return invalidAuth();
  const valueBig = BigInt(value);
  if (valueBig <= 0n) return invalidAuth();
  const validAfterBig = BigInt(validAfter);
  const validBeforeBig = BigInt(validBefore);
  const nowBig = BigInt(now);
  if (validAfterBig > nowBig || validBeforeBig <= nowBig || validBeforeBig - nowBig > 900n) return invalidAuth();
  const nonce: unknown = rawAuth.nonce;
  if (typeof nonce !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(nonce)) return invalidAuth();
  const signature: unknown = body.signature;
  if (typeof signature !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(signature)) return invalidAuth();
  const authorization = { from, to, value, validAfter, validBefore, nonce };
  // (2) Fail-closed config gates BEFORE any upstream/CDP call.
  if (!swapConfigured(env)) {
    return Response.json({ error: 'swap_not_configured' }, { status: 503 });
  }
  if (!env.CDP_API_KEY_ID || !env.CDP_API_KEY_SECRET) {
    return Response.json({ error: 'cdp_not_configured' }, { status: 503 });
  }
  const kv = env.NANOTAB_STATS;
  if (!kv) {
    return Response.json({ error: 'swap_relay_not_configured' }, { status: 503 });
  }
  // (3) SideShift requires the real end-user IP on proxied calls.
  const userIp = swapUserIp(req);
  if (!userIp) {
    return Response.json({ error: 'missing_user_ip' }, { status: 400 });
  }
  // (4) Fetch the shift (signed). No CDP call on any upstream failure.
  let up: SideshiftResult;
  try {
    up = await sideshiftRequest(env, 'GET', `/api/v2/shifts/${shiftId}`, null, userIp);
  } catch (e) {
    console.error(`[nanotab-gw][swap-deposit] shift fetch failed id=${shiftId}: ${(e as Error).message} — NOT calling CDP`);
    return Response.json({ error: 'swap_upstream_error' }, { status: 502 });
  }
  if (up.status === 404) {
    return Response.json({ error: 'shift_not_found' }, { status: 404 });
  }
  if (up.status < 200 || up.status >= 300 || !up.json) {
    console.error(`[nanotab-gw][swap-deposit] shift HTTP ${up.status} id=${shiftId} — NOT calling CDP`);
    return Response.json({ error: 'swap_upstream_error', upstream_status: up.status }, { status: 502 });
  }
  const shift = up.json;
  // (5) Shift checks, all before CDP.
  if (shift.depositCoin !== 'USDC' || shift.depositNetwork !== 'base' || shift.settleCoin !== 'BTC' || shift.settleNetwork !== 'bitcoin') {
    return Response.json({ error: 'unsupported_shift' }, { status: 400 });
  }
  if (shift.status !== 'waiting') {
    return Response.json({ error: 'shift_not_waiting' }, { status: 409 });
  }
  const expiresAtMs = Date.parse(String(shift.expiresAt ?? ''));
  if (Number.isNaN(expiresAtMs)) {
    return Response.json({ error: 'invalid_shift' }, { status: 502 });
  }
  const expiresAtSec = Math.floor(expiresAtMs / 1000);
  if (expiresAtSec <= now) {
    return Response.json({ error: 'shift_expired' }, { status: 409 });
  }
  if (validBeforeBig > BigInt(expiresAtSec)) return invalidAuth();
  const expectedUnits = usdcUnitsFromDecimal(shift.depositAmount);
  if (expectedUnits === null) {
    return Response.json({ error: 'invalid_shift' }, { status: 502 });
  }
  if (to.toLowerCase() !== String(shift.depositAddress ?? '').toLowerCase() || valueBig !== expectedUnits) {
    return Response.json({ error: 'authorization_mismatch' }, { status: 400 });
  }
  // (6) Anti-replay BEFORE CDP verify. Residual KV race is acceptable: the
  // USDC nonce makes a second on-chain transfer impossible and CDP verify
  // is the second line of defence.
  const canonical = JSON.stringify({ shift_id: shiftId, authorization, signature });
  const hash = await sha256Hex(canonical);
  const hashKey = `swap-deposit:${hash}`;
  const shiftKey = `swap-deposit-shift:${shiftId}`;
  let existingHash: string | null;
  let existingShift: string | null;
  try {
    [existingHash, existingShift] = await Promise.all([kv.get(hashKey), kv.get(shiftKey)]);
  } catch (e) {
    console.error(`[nanotab-gw][swap-deposit] relay KV read failed id=${shiftId}: ${(e as Error).message} — failing closed`);
    return Response.json({ error: 'swap_relay_not_configured' }, { status: 503 });
  }
  if (existingHash || existingShift) {
    return Response.json({ error: 'deposit_already_relayed' }, { status: 409 });
  }
  // (7) Facilitator body exactly like the proven live flow (no bazaar).
  const requirements = {
    scheme: 'exact',
    network: 'eip155:8453',
    amount: value,
    maxAmountRequired: value,
    asset: USDC_BASE_MAINNET,
    payTo: String(shift.depositAddress),
    maxTimeoutSeconds: Number(validBeforeBig - nowBig),
    description: 'USDC deposit to SideShift fixed shift via NanoTab relay',
    mimeType: 'application/json',
    extra: { name: 'USD Coin', version: '2' },
  };
  const facilitatorBody = {
    x402Version: 2,
    paymentPayload: {
      x402Version: 2,
      resource: { url: 'https://gateway.nanotab.dev/tools/swap/deposit', description: 'USDC deposit to SideShift fixed shift via NanoTab relay', mimeType: 'application/json' },
      accepted: requirements,
      payload: { signature, authorization },
    },
    paymentRequirements: requirements,
  };
  // (8) CDP verify. No settle attempt on verify failure.
  let verify: { status: number; json: any; extensions?: any };
  try {
    verify = await cdpFacilitator(env, CDP_VERIFY_PATH, facilitatorBody);
  } catch (e) {
    console.log(`[nanotab-gw][swap-deposit] verify request failed id=${shiftId}: ${(e as Error).message}`);
    return Response.json({ error: 'cdp_verify_failed' }, { status: 502 });
  }
  if (verify.status < 200 || verify.status >= 300 || !verify.json) {
    console.log(`[nanotab-gw][swap-deposit] verify HTTP ${verify.status} id=${shiftId}`);
    return Response.json({ error: 'cdp_verify_failed' }, { status: 502 });
  }
  if (!verify.json.isValid) {
    const reason = String(verify.json.invalidReason || verify.json.invalidMessage || 'payment_invalid').slice(0, 200);
    console.log(`[nanotab-gw][swap-deposit] verify rejected id=${shiftId}: ${reason}`);
    return Response.json({ error: 'invalid_authorization', reason }, { status: 400 });
  }
  // (9) CDP settle. Do NOT mark relay KV on failure (retry must remain possible).
  let settle: { status: number; json: any; extensions?: any };
  try {
    settle = await cdpFacilitator(env, CDP_SETTLE_PATH, facilitatorBody);
  } catch (e) {
    console.error(`[nanotab-gw][swap-deposit] SETTLEMENT FAILED (verify ok, settle request error) id=${shiftId}: ${(e as Error).message}`);
    return Response.json({ error: 'cdp_settlement_failed' }, { status: 502 });
  }
  if (settle.status < 200 || settle.status >= 300 || settle.json?.success !== true) {
    const reason = String(settle.json?.errorReason || settle.json?.errorMessage || `http-${settle.status}`).slice(0, 200);
    console.error(`[nanotab-gw][swap-deposit] SETTLEMENT FAILED (verify ok) id=${shiftId} reason=${reason}`);
    return Response.json({ error: 'cdp_settlement_failed', reason }, { status: 502 });
  }
  const txHash = String(settle.json.transaction ?? settle.json.txHash ?? '');
  const payer = String(settle.json.payer ?? verify.json.payer ?? from);
  const network = String(settle.json.network ?? NANOTAB_NETWORK_CAIP2);
  // (10) Mark relay keys, then report the submitted deposit.
  const kvValue = JSON.stringify({ tx: txHash, payer, shift_id: shiftId, ts: new Date().toISOString() });
  try {
    await Promise.all([
      kv.put(hashKey, kvValue, { expirationTtl: SWAP_DEPOSIT_RELAY_TTL_S }),
      kv.put(shiftKey, kvValue, { expirationTtl: SWAP_DEPOSIT_RELAY_TTL_S }),
    ]);
  } catch (e) {
    console.error(`[nanotab-gw][swap-deposit] relay KV write failed after settle id=${shiftId} tx=${txHash}: ${(e as Error).message}`);
  }
  console.log(`[nanotab-gw][swap-deposit] settled deposit id=${shiftId}: tx=${txHash} payer=${payer}`);
  return Response.json({
    shift_id: shiftId,
    status: 'deposit_submitted',
    transaction: txHash,
    payer,
    network,
    deposit_address: String(shift.depositAddress),
    amount_usdc: shift.depositAmount,
    custody: 'zero — signed authorisation sent funds directly from buyer to SideShift; NanoTab never held the principal',
  }, {
    headers: {
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
      'x-nanotab-swap': 'usdc-btc-deposit',
    },
  });
}

// --- CDP-facilitated x402 endpoint verifier utility ---
// GET /verify/endpoint?url=<https-url> — $0.05 CDP-facilitated. The URL is
// validated (SSRF guard) BEFORE any payment challenge; after CDP verify a
// single unpaid GET probes the target (never pay/settle the target), and
// only a completed probe settles our own payment. Probe errors and blocked
// redirects return before settle, so the buyer is not charged for them.
const VERIFY_PATH = '/verify/endpoint';
const VERIFY_URL = 'https://gateway.nanotab.dev/verify/endpoint';
const VERIFY_PRICE_UNITS = '50000'; // $0.05 USDC (6 decimals)
const VERIFY_DESC = 'NanoTab: x402 endpoint verification report for a supplied https URL';
const VERIFY_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    url: { type: 'string', description: 'https URL of the x402 endpoint to probe (required query parameter)' },
  },
  required: ['url'],
};
const VERIFY_BAZAAR = {
  info: {
    input: { type: 'http', method: 'GET', queryParams: { url: 'https://example.com/paid-resource' } },
    output: {
      type: 'json',
      example: {
        url: 'https://example.com/paid-resource',
        reachable: true,
        httpStatus: 402,
        isX402: true,
        checks: { responds: true, returns402: true, paymentRequiredParseable: true, hasAccepts: true, hasResourceUrl: true, hasBazaar: true },
        paymentRequired: {
          x402Version: 2,
          resource: { url: 'https://example.com/paid-resource', description: 'Sample x402 challenge from example.com (fake data)', mimeType: 'application/json' },
          accepts: [{ scheme: 'exact', network: 'eip155:8453', amount: '10000', maxAmountRequired: '10000', asset: USDC_BASE_MAINNET, payTo: '0x0000000000000000000000000000000000000000', maxTimeoutSeconds: 300, mimeType: 'application/json' }],
          extensions: { bazaar: { info: { input: { type: 'http', method: 'GET', queryParams: { example: 'sample' } }, output: { type: 'json', example: { result: 'sample' } } }, schema: { type: 'object' } } },
        },
        decodedVia: 'header',
        networks: ['eip155:8453'],
        priceUsd: 0.01,
        payTo: '0x0000000000000000000000000000000000000000',
        bazaarPresent: true,
        latencyMs: 123,
        retrievedAt: '2026-12-30T00:00:00.000Z',
        source: 'NanoTab verifier',
      },
    },
  },
  schema: {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    properties: {
      input: {
        type: 'object',
        properties: {
          type: { type: 'string', const: 'http' },
          method: { type: 'string', enum: ['GET'] },
          queryParams: {
            type: 'object',
            properties: {
              url: { type: 'string', description: 'https URL of the x402 endpoint to probe' },
            },
            required: ['url'],
          },
        },
        required: ['type', 'method'],
      },
      output: {
        type: 'object',
        properties: {
          type: { type: 'string', const: 'json' },
          example: { type: 'object' },
        },
      },
    },
    required: ['input'],
  },
};

function verifierConfig(): CdpRouteConfig {
  return { url: VERIFY_URL, amountUnits: VERIFY_PRICE_UNITS, description: VERIFY_DESC, inputSchema: VERIFY_INPUT_SCHEMA, bazaar: VERIFY_BAZAAR };
}

function isPrivateIPv4Octets(octets: number[]): boolean {
  const a = octets[0];
  const b = octets[1];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  return false;
}

function parseIPv4Host(host: string): number[] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    nums.push(n);
  }
  return nums;
}

function expandIPv6Host(host: string): number[] | null {
  let h = host.trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  if (h.includes('.')) {
    const lastColon = h.lastIndexOf(':');
    if (lastColon < 0) return null;
    const v4 = parseIPv4Host(h.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    h = `${h.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = h.split('::');
  if (halves.length > 2) return null;
  const parsePart = (s: string): number[] | null => {
    if (s === '') return [];
    const out: number[] = [];
    for (const piece of s.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(piece)) return null;
      out.push(parseInt(piece, 16));
    }
    return out;
  };
  const left = parsePart(halves[0]);
  if (left === null) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const right = parsePart(halves[1]);
  if (right === null) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...Array(missing).fill(0), ...right];
}

function isBlockedIPHost(bareHost: string): boolean {
  const v4 = parseIPv4Host(bareHost);
  if (v4) return isPrivateIPv4Octets(v4);
  if (!bareHost.includes(':')) return false;
  const g = expandIPv6Host(bareHost);
  if (!g) return true; // fail closed on an unparseable IP literal
  if (g.every((v, i) => (i === 7 ? v === 1 : v === 0))) return true; // ::1
  if (g.every((v) => v === 0)) return true; // :: (0/8 analogue)
  if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if (g.slice(0, 5).every((v) => v === 0) && (g[5] === 0xffff || g[5] === 0)) {
    const embedded = [(g[6] >> 8) & 0xff, g[6] & 0xff, (g[7] >> 8) & 0xff, g[7] & 0xff];
    if (isPrivateIPv4Octets(embedded)) return true; // ::ffff:a.b.c.d / ::a.b.c.d
  }
  return false;
}

function validateTargetUrl(raw: string): URL | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) return null;
  if (raw.trim() === '') return null;
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== 'https:') return null;
  if (u.username || u.password) return null;
  const host = u.hostname.toLowerCase();
  if (!host) return null;
  const bareHost = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (bareHost === 'localhost' || bareHost.endsWith('.local') || bareHost === '0.0.0.0') return null;
  if (isBlockedIPHost(bareHost)) return null;
  return u;
}

function sanitizeUntrusted(value: unknown): unknown {
  if (typeof value === 'string') return value.slice(0, 200);
  if (Array.isArray(value)) return value.slice(0, 10).map((v) => sanitizeUntrusted(v));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k.slice(0, 200)] = sanitizeUntrusted(v);
    }
    return out;
  }
  return value;
}

type VerifyProbeResult = { ok: true; content: any } | { ok: false; status: number; error: string };

async function readBodyCapped(res: Response): Promise<string> {
  const CAP = 64 * 1024;
  const body: any = (res as any).body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        if (total >= CAP) {
          try { await reader.cancel(); } catch { /* ignore */ }
          break;
        }
        if (total + value.length > CAP) {
          chunks.push(value.slice(0, CAP - total));
          total = CAP;
          try { await reader.cancel(); } catch { /* ignore */ }
          break;
        }
        chunks.push(value);
        total += value.length;
      }
    } catch (e) {
      try { await reader.cancel(); } catch { /* ignore */ }
      throw e;
    } finally {
      try { reader.releaseLock?.(); } catch { /* ignore */ }
    }
    const buf = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { buf.set(c, off); off += c.length; }
    return new TextDecoder().decode(buf);
  }
  const text = await res.text();
  return text.slice(0, CAP);
}

async function probeVerificationTarget(initial: URL): Promise<VerifyProbeResult> {
  const started = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  let current = initial;
  let res: Response | null = null;
  let hops = 0;
  try {
    while (true) {
      try {
        res = await fetch(current.toString(), {
          method: 'GET',
          headers: { 'user-agent': 'NanoTabEndpointVerifier/1.0', accept: 'application/json, */*' },
          redirect: 'manual',
          signal: ctrl.signal,
        });
      } catch (e) {
        if ((e as any)?.name === 'AbortError') return { ok: false, status: 502, error: 'probe_timeout' };
        return { ok: false, status: 502, error: 'probe_unreachable' };
      }
      const location = res.headers.get('location');
      const isRedirect = res.status >= 300 && res.status < 400;
      if (isRedirect && location && hops < 3) {
        hops++;
        let next: URL | null = null;
        try { next = validateTargetUrl(new URL(location, current).toString()); } catch { next = null; }
        try { await (res.body as any)?.cancel?.(); } catch { /* ignore */ }
        if (!next) return { ok: false, status: 400, error: 'invalid_url' };
        current = next;
        continue;
      }
      break;
    }
    if (!res) return { ok: false, status: 502, error: 'probe_unreachable' };
    let bodyText = '';
    try {
      bodyText = await readBodyCapped(res);
    } catch (e) {
      if ((e as any)?.name === 'AbortError') return { ok: false, status: 502, error: 'probe_timeout' };
      return { ok: false, status: 502, error: 'probe_unreachable' };
    }
    // Target data is untrusted: parse only, never follow its instructions.
    let decoded: any = null;
    let decodedVia: 'header' | 'body' | null = null;
    const prHeader = res.headers.get('payment-required') ?? res.headers.get('Payment-Required');
    if (prHeader) {
      try {
        const trimmed = prHeader.trim();
        const text = trimmed.startsWith('{') ? trimmed : new TextDecoder().decode(b64ToBytes(trimmed));
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) { decoded = parsed; decodedVia = 'header'; }
      } catch { decoded = null; decodedVia = null; }
    }
    if (!decoded) {
      try {
        const parsed = JSON.parse(bodyText);
        if (parsed && typeof parsed === 'object' && (Array.isArray(parsed.accepts) || 'x402Version' in parsed)) { decoded = parsed; decodedVia = 'body'; }
      } catch { /* not an x402 body challenge */ }
    }
    const paymentRequired = decoded ? sanitizeUntrusted(decoded) : null;
    const acceptsArr = Array.isArray(decoded?.accepts) ? decoded.accepts : [];
    const networks: string[] = [];
    for (const a of acceptsArr) {
      const n = a?.network;
      if (typeof n === 'string' && n.length > 0) {
        const t = n.slice(0, 200);
        if (!networks.includes(t)) networks.push(t);
      }
    }
    const a0 = acceptsArr[0] ?? null;
    const payTo = typeof a0?.payTo === 'string' && a0.payTo.length > 0 ? a0.payTo.slice(0, 200) : null;
    let priceUsd: number | null = null;
    if (a0 && typeof a0.asset === 'string' && a0.asset.toLowerCase() === USDC_BASE_MAINNET.toLowerCase()) {
      const rawAmt = a0.amount ?? a0.maxAmountRequired;
      if (rawAmt !== undefined && rawAmt !== null && String(rawAmt).trim() !== '') {
        try { priceUsd = Number(BigInt(String(rawAmt).trim())) / 1e6; } catch { priceUsd = null; }
      }
    }
    const hasBazaar = Boolean(decoded?.extensions?.bazaar || a0?.bazaar);
    const httpStatus = res.status;
    const content = {
      url: initial.toString(),
      reachable: true,
      httpStatus,
      isX402: httpStatus === 402,
      checks: {
        responds: true,
        returns402: httpStatus === 402,
        paymentRequiredParseable: decoded !== null,
        hasAccepts: Array.isArray(decoded?.accepts) && decoded.accepts.length > 0,
        hasResourceUrl: typeof decoded?.resource?.url === 'string' && decoded.resource.url.length > 0,
        hasBazaar,
      },
      paymentRequired,
      decodedVia,
      networks,
      priceUsd,
      payTo,
      bazaarPresent: hasBazaar,
      latencyMs: Date.now() - started,
      retrievedAt: new Date().toISOString(),
      source: 'NanoTab verifier',
    };
    return { ok: true, content };
  } finally {
    clearTimeout(timer);
  }
}

async function serveVerifier(req: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const cfg = verifierConfig();
  const rawUrl = new URL(req.url).searchParams.get('url');
  const targetUrl = rawUrl ? validateTargetUrl(rawUrl) : null;
  if (!targetUrl) {
    return Response.json({ error: 'invalid_url' }, { status: 400 });
  }
  if (!env.CDP_API_KEY_ID || !env.CDP_API_KEY_SECRET) {
    return Response.json({ error: 'cdp_not_configured' }, { status: 503 });
  }
  if (!env.MERCHANT_WALLET) {
    return Response.json({ error: 'misconfigured: MERCHANT_WALLET not set' }, { status: 500 });
  }
  const header = req.headers.get('PAYMENT-SIGNATURE') ?? req.headers.get('X-Payment');
  if (!header) return cdpRoutePaymentRequiredResponse(env, cfg);
  let paymentPayload: any;
  try {
    paymentPayload = decodeCdpPaymentPayload(header);
  } catch {
    return cdpRoutePaymentRequiredResponse(env, cfg, { error: 'malformed payment payload', code: 'payment_invalid' });
  }
  const requirements = cdpRequirements(env, cfg);
  const facilitatorBody = {
    x402Version: 2,
    paymentPayload: {
      x402Version: 2,
      resource: { url: cfg.url, description: cfg.description, mimeType: 'application/json' },
      accepted: requirements,
      payload: paymentPayload?.payload,
      extensions: { bazaar: cfg.bazaar },
    },
    paymentRequirements: requirements,
  };
  let verify: { status: number; json: any; extensions?: any };
  try {
    verify = await cdpFacilitator(env, CDP_VERIFY_PATH, facilitatorBody);
  } catch (e) {
    console.log(`[nanotab-gw][verify] verify request failed for ${cfg.url}: ${(e as Error).message}`);
    return Response.json({ error: 'cdp_verify_failed' }, { status: 502 });
  }
  if (verify.status < 200 || verify.status >= 300 || !verify.json) {
    console.log(`[nanotab-gw][verify] verify HTTP ${verify.status} for ${cfg.url}`);
    return Response.json({ error: 'cdp_verify_failed' }, { status: 502 });
  }
  console.log(`[nanotab-gw][verify] verify bazaar=${JSON.stringify(verify.extensions?.bazaar ?? null)} for ${cfg.url}`);
  if (!verify.json.isValid) {
    const reason = verify.json.invalidReason || verify.json.invalidMessage || 'payment_invalid';
    console.log(`[nanotab-gw][verify] verify rejected ${cfg.url}: ${reason}`);
    return cdpRoutePaymentRequiredResponse(env, cfg, { error: String(reason), code: 'payment_invalid' });
  }
  // Probe AFTER verify, BEFORE settle: probe failure (timeout/unreachable/
  // blocked redirect) returns without taking settlement.
  const probe = await probeVerificationTarget(targetUrl);
  if (!probe.ok) {
    console.error(`[nanotab-gw][verify] probe failed url=${cfg.url} target=${targetUrl.toString()} error=${probe.error} http=${probe.status} — NOT settling`);
    return Response.json({ error: probe.error }, { status: probe.status });
  }
  let settle: { status: number; json: any; extensions?: any };
  try {
    settle = await cdpFacilitator(env, CDP_SETTLE_PATH, facilitatorBody);
  } catch (e) {
    console.error(`[nanotab-gw][verify] SETTLEMENT FAILED (verify ok, settle request error) for ${cfg.url} payer=${verify.json.payer ?? 'unknown'}: ${(e as Error).message} — content NOT served`);
    return Response.json({ error: 'cdp_settlement_failed' }, { status: 502 });
  }
  if (settle.status < 200 || settle.status >= 300 || !settle.json?.success) {
    const reason = settle.json?.errorReason || settle.json?.errorMessage || `http-${settle.status}`;
    console.error(`[nanotab-gw][verify] SETTLEMENT FAILED (verify ok) for ${cfg.url} payer=${verify.json.payer ?? 'unknown'} reason=${reason} — content NOT served`);
    return Response.json({ error: 'cdp_settlement_failed' }, { status: 502 });
  }
  const txHash = String(settle.json.transaction ?? settle.json.txHash ?? '');
  console.log(`[nanotab-gw][verify] settled $${(Number(cfg.amountUnits) / 1e6).toFixed(2)} for ${cfg.url}: tx=${txHash} payer=${settle.json.payer ?? verify.json.payer ?? 'unknown'} bazaar=${JSON.stringify(settle.extensions?.bazaar ?? null)}`);
  recordPaidCall(ctx, env, BigInt(cfg.amountUnits), 0n, waivedFeeForGross(env, BigInt(cfg.amountUnits)));
  const paymentResponse = {
    success: true,
    transaction: txHash,
    network: settle.json.network ?? NANOTAB_NETWORK_CAIP2,
    payer: settle.json.payer ?? verify.json.payer ?? '',
  };
  return Response.json(probe.content, {
    headers: {
      'access-control-allow-origin': '*',
      'Payment-Response': btoa(JSON.stringify(paymentResponse)),
      'x-nanotab': 'settled-cdp',
      'x-nanotab-settle': `cdp facilitator tx=${txHash}`,
    },
  });
}

// --- Tx replay registry (KV NANOTAB_STATS, key `tx:<hash-lc>`) ---
// One on-chain payment unlocks exactly one proxied call. Checked before
// serving, written only after verifyBuyerTx succeeds. ~90d TTL. When the
// KV binding is absent the registry is skipped (stats no-op the same way).
const TX_REPLAY_TTL_S = 7776000;

async function txAlreadySettled(env: Env, txHash: string): Promise<boolean> {
  const kv = env.NANOTAB_STATS;
  if (!kv) return false;
  try {
    return !!(await kv.get(`tx:${txHash.toLowerCase()}`));
  } catch {
    return false;
  }
}

async function markTxSettled(env: Env, txHash: string, payer: string): Promise<void> {
  const kv = env.NANOTAB_STATS;
  if (!kv) return;
  await kv.put(
    `tx:${txHash.toLowerCase()}`,
    JSON.stringify({ payer, merchant: env.MERCHANT_WALLET, ts: new Date().toISOString() }),
    { expirationTtl: TX_REPLAY_TTL_S },
  );
}

function serveWellKnown(req: Request, env: Env): Response {
  return Response.json(
    paymentRequiredBody(req, env),
    { headers: { 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=300' } }
  );
}

function serveOpenApi(req: Request, env: Env): Response {
  const origin = new URL(req.url).origin;
  return Response.json(
    {
      openapi: '3.0.0',
      info: { title: 'NanoTab Gateway', version: '0.1.0' },
      servers: [{ url: origin }],
      paths: {
        '/': {
          get: {
            summary: 'Proxied origin API (x402 paid)',
            parameters: [
              { name: 'path', in: 'query', required: false, schema: { type: 'string' } },
              { name: 'method', in: 'query', required: false, schema: { type: 'string', default: 'GET' } },
            ],
            requestBody: {
              required: false,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      path: { type: 'string' },
                      method: { type: 'string', default: 'GET' },
                    },
                  },
                },
              },
            },
            'x-payment-info': {
              price: { mode: 'fixed', currency: 'USD', amount: (Number(env.PRICE_USD_CENTS) / 100).toFixed(2) },
              protocols: [{ x402: {} }],
            },
            responses: {
              '200': { description: 'Proxied origin response' },
              '402': { description: 'Payment Required' },
            },
          },
        },
        '/cdp/report': {
          get: {
            summary: 'Live Base x402 snapshot report (CDP-facilitated, $0.01)',
            parameters: [
              { name: 'topic', in: 'query', required: false, schema: { type: 'string' } },
            ],
            'x-payment-info': {
              price: { mode: 'fixed', currency: 'USD', amount: '0.01' },
              protocols: [{ x402: {} }],
            },
            responses: {
              '200': { description: 'Live Base snapshot JSON' },
              '402': { description: 'Payment Required' },
            },
          },
        },
        '/companieshouse/snapshot': {
          get: {
            summary: 'Companies House company profile snapshot (CDP-facilitated, $0.05)',
            parameters: [
              { name: 'company_number', in: 'query', required: true, schema: { type: 'string', pattern: '^(\\d{8}|[A-Z]{2}\\d{6})$' } },
            ],
            'x-payment-info': {
              price: { mode: 'fixed', currency: 'USD', amount: '0.05' },
              protocols: [{ x402: {} }],
            },
            responses: {
              '200': { description: 'Normalised company profile JSON' },
              '400': { description: 'Invalid company_number' },
              '402': { description: 'Payment Required' },
              '404': { description: 'Company not found' },
              '502': { description: 'Upstream unavailable' },
              '503': { description: 'Companies House not configured' },
            },
          },
        },
        '/companieshouse/changes': {
          get: {
            summary: 'Companies House filing-history changes since a date (CDP-facilitated, $0.02 flat per check including empty-delta checks)',
            parameters: [
              { name: 'company_number', in: 'query', required: true, schema: { type: 'string', pattern: '^(\\d{8}|[A-Z]{2}\\d{6})$' } },
              { name: 'since', in: 'query', required: false, schema: { type: 'string', format: 'date', pattern: '^\\d{4}-\\d{2}-\\d{2}$' } },
            ],
            'x-payment-info': {
              price: { mode: 'fixed', currency: 'USD', amount: '0.02' },
              protocols: [{ x402: {} }],
            },
            responses: {
              '200': { description: 'Normalised filing-history items JSON' },
              '400': { description: 'Invalid company_number or since' },
              '402': { description: 'Payment Required' },
              '404': { description: 'Company not found' },
              '502': { description: 'Upstream unavailable' },
              '503': { description: 'Companies House not configured' },
            },
          },
        },
        '/verify/endpoint': {
          get: {
            summary: 'x402 endpoint verification report for a supplied https URL (CDP-facilitated, $0.05)',
            parameters: [
              { name: 'url', in: 'query', required: true, schema: { type: 'string' } },
            ],
            'x-payment-info': {
              price: { mode: 'fixed', currency: 'USD', amount: '0.05' },
              protocols: [{ x402: {} }],
            },
            responses: {
              '200': { description: 'Verification report JSON' },
              '400': { description: 'Invalid url' },
              '402': { description: 'Payment Required' },
              '502': { description: 'Probe failed (timeout or unreachable) or settlement failed' },
            },
          },
        },
        '/api/{slug}': {
          get: {
            summary: 'Third-party provider API via NanoTab (CDP-facilitated, paid per call)',
            description: 'GET-only pass-through proxy to a registered provider upstream. Unpaid returns 402 with payTo set to the provider merchant wallet (not the gateway merchant wallet); price is the provider price_units for this slug. CDP-settled before the upstream body is served.',
            parameters: [
              { name: 'slug', in: 'path', required: true, schema: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{2,47}$' } },
            ],
            responses: {
              '200': { description: 'Provider upstream response body (settled)' },
              '402': { description: 'Payment Required (payTo = provider wallet)' },
              '404': { description: 'API not found' },
              '502': { description: 'Upstream error or CDP settlement failed (not settled on upstream error)' },
              '503': { description: 'API disabled or CDP not configured' },
            },
          },
        },
        '/v1/apis': {
          get: {
            summary: 'List enabled provider APIs (free)',
            responses: { '200': { description: 'Provider API directory JSON (public views, count)' } },
          },
        },
        '/v1/apis/register': {
          post: {
            summary: 'Register a provider API (trusted agent, X-Agent-Key required)',
            description: 'Requires header X-Agent-Key equal to the configured provider registration key; returns 503 when registration is not configured. Never returns the upstream auth secret.',
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      slug: { type: 'string' },
                      title: { type: 'string' },
                      description: { type: 'string' },
                      merchant_wallet: { type: 'string' },
                      price_units: { type: 'string' },
                      upstream_url: { type: 'string' },
                      upstream_auth_type: { type: 'string', enum: ['none', 'bearer', 'api_key_header'] },
                      upstream_auth_secret: { type: 'string' },
                      upstream_auth_header: { type: 'string' },
                      overwrite: { type: 'boolean' },
                    },
                  },
                },
              },
            },
            responses: {
              '201': { description: 'Provider API registered' },
              '200': { description: 'Provider API overwritten' },
              '400': { description: 'Invalid registration body' },
              '401': { description: 'Missing or invalid X-Agent-Key' },
              '409': { description: 'Slug already registered (overwrite not set)' },
              '503': { description: 'Provider registration not configured' },
            },
          },
        },
        '/tools/usdc-to-btc/quote': {
          post: {
            summary: 'USDC (Base) to BTC (on-chain) fixed swap quote + shift (CDP-facilitated, $0.01, zero custody)',
            description: 'Creates a SideShift quote and fixed shift. The caller sends the exact deposit amount (amount_usdc) directly to deposit.address from their own wallet; NanoTab never holds the swap principal — it only receives the flat $0.01 CDP fee. On-chain BTC only (bitcoin network); Lightning is not supported in v1.',
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      amount_usdc: { type: 'string', description: 'USDC amount, 5 to 100 inclusive' },
                      btc_address: { type: 'string', description: 'On-chain BTC destination (bc1q/bc1p segwit or legacy 1.../3... Base58)' },
                      refund_address: { type: 'string', description: 'Optional EVM refund address (USDC on Base)' },
                    },
                    required: ['amount_usdc', 'btc_address'],
                  },
                },
              },
            },
            'x-payment-info': {
              price: { mode: 'fixed', currency: 'USD', amount: '0.01' },
              protocols: [{ x402: {} }],
            },
            responses: {
              '200': { description: 'Fixed shift JSON (deposit address/amount, settle amount, expiry ~15 min, status_url)' },
              '400': { description: 'Invalid body/amount/address, or amount_out_of_range from SideShift' },
              '402': { description: 'Payment Required' },
              '502': { description: 'SideShift upstream error or CDP settlement failed (not settled on upstream error)' },
              '503': { description: 'Swap tool not configured (SideShift or CDP keys missing)' },
            },
          },
        },
        '/tools/btc-to-usdc/quote': {
          post: {
            summary: 'BTC (on-chain) to USDC (Base) fixed swap quote + shift (CDP-facilitated, $0.01, zero custody)',
            description: 'Creates a SideShift quote and fixed shift. The caller sends the exact deposit amount (amount_btc) directly to deposit.address from their own wallet; NanoTab never holds the swap principal — it only receives the flat $0.01 CDP fee. On-chain BTC only (bitcoin network); Lightning is not supported in v1.',
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      amount_btc: { type: 'string', description: 'BTC amount, 0.00008 to 0.002 inclusive' },
                      settle_address: { type: 'string', description: 'USDC destination on Base (0x address)' },
                      refund_btc_address: { type: 'string', description: 'Optional BTC refund address (bc1 or legacy 1.../3...)' },
                    },
                    required: ['amount_btc', 'settle_address'],
                  },
                },
              },
            },
            'x-payment-info': {
              price: { mode: 'fixed', currency: 'USD', amount: '0.01' },
              protocols: [{ x402: {} }],
            },
            responses: {
              '200': { description: 'Fixed shift JSON (deposit address/amount, settle amount, expiry ~15 min, status_url)' },
              '400': { description: 'Invalid body/amount/address, or amount_out_of_range from SideShift' },
              '402': { description: 'Payment Required' },
              '502': { description: 'SideShift upstream error or CDP settlement failed (not settled on upstream error)' },
              '503': { description: 'Swap tool not configured (SideShift or CDP keys missing)' },
            },
          },
        },
        '/tools/swap/deposit': {
          post: {
            summary: 'Relay a signed USDC deposit authorisation to a SideShift fixed shift (free, gasless for buyer)',
            description: 'Free relay for USDC (Base) to BTC fixed shifts only. The caller signs a USDC transferWithAuthorization (EIP-712 domain USD Coin v2 on Base, chain 8453) to the SideShift deposit address for the exact shift amount; NanoTab forwards it to the CDP facilitator, which submits the transaction gaslessly for the buyer. The authorisation can only transfer the exact amount to the exact deposit address before expiry.',
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      shift_id: { type: 'string', pattern: '^[A-Za-z0-9_-]{6,64}$', description: 'SideShift fixed shift id (USDC/base deposit, BTC/bitcoin settle, status waiting)' },
                      authorization: {
                        type: 'object',
                        description: 'Signed USDC transferWithAuthorization fields (EIP-712 domain USD Coin v2, Base)',
                        properties: {
                          from: { type: 'string', description: 'Buyer EVM address (0x + 40 hex)' },
                          to: { type: 'string', description: 'SideShift deposit address (0x + 40 hex; must equal the shift depositAddress)' },
                          value: { type: 'string', description: 'Exact USDC amount in base units (decimal integer string; must equal the shift depositAmount in units)' },
                          validAfter: { type: 'string', description: 'Authorisation valid-from, integer epoch seconds (decimal string or safe integer), must be <= now' },
                          validBefore: { type: 'string', description: 'Authorisation valid-until, integer epoch seconds (decimal string or safe integer), must be > now, within 900s, and <= shift expiresAt' },
                          nonce: { type: 'string', description: 'Authorisation nonce (0x + 64 hex)' },
                        },
                        required: ['from', 'to', 'value', 'validAfter', 'validBefore', 'nonce'],
                      },
                      signature: { type: 'string', description: 'EIP-712 signature over the authorisation (0x + 130 hex, 65 bytes)' },
                    },
                    required: ['shift_id', 'authorization', 'signature'],
                  },
                },
              },
            },
            responses: {
              '200': { description: 'Deposit submitted via CDP facilitator (status deposit_submitted, transaction hash, payer, deposit_address, amount_usdc)' },
              '400': { description: 'Invalid authorisation/shape, authorization_mismatch, unsupported_shift, missing_user_ip, or CDP verify rejected the authorisation' },
              '404': { description: 'Shift not found' },
              '409': { description: 'Shift not waiting, shift expired, or deposit already relayed (anti-replay)' },
              '502': { description: 'SideShift upstream error, invalid shift data, CDP verify failed, or CDP settlement failed (no relay mark written on settlement failure)' },
              '503': { description: 'Swap tool not configured (SideShift keys, CDP keys, or relay KV missing)' },
            },
          },
        },
        '/tools/swap/status/{id}': {
          get: {
            summary: 'SideShift shift status (free, public)',
            description: 'Returns a subset of the SideShift shift fields. The shift_id is sensitive — anyone holding it can view the order page.',
            parameters: [
              { name: 'id', in: 'path', required: true, schema: { type: 'string', pattern: '^[A-Za-z0-9_-]{6,64}$' } },
            ],
            responses: {
              '200': { description: 'Shift status subset JSON' },
              '404': { description: 'Shift not found' },
              '502': { description: 'SideShift upstream error' },
              '503': { description: 'Swap tool not configured (SideShift keys missing)' },
            },
          },
        },
        '/stats': {
          get: {
            summary: 'Paid-call stats (free)',
            responses: { '200': { description: 'Stats JSON' } },
          },
        },
        '/openapi.json': {
          get: {
            summary: 'Discovery document (free)',
            responses: { '200': { description: 'OpenAPI JSON' } },
          },
        },
        '/.well-known/x402': {
          get: {
            summary: 'Payment spec (free)',
            responses: { '200': { description: 'x402 payment spec' } },
          },
        },
      },
      components: {},
    },
    { headers: { 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=300' } }
  );
}

// verifyPayment / assetOk: imported from @nanotab/x402-verify
// (verifyFeeSplit via the thin adapter above).
/** Recover signer of the EIP-191 authorization; must equal `from` when provided. */
async function verifySignature(proof: PaymentProof): Promise<Address> {
  const recovered = await verifyMessage({
    address: (proof.from ?? '0x0000000000000000000000000000000000000000') as Address,
    message: paymentMessage({ to: proof.to, amount: proof.amount, asset: proof.asset }),
    signature: proof.signature as Hex,
  });
  void recovered;
  // verifyMessage returns bool for (address,message,sig); true = `from` signed it.
  return proof.from as Address;
}

// centsToUnits / verifyBuyerTx / ERC20_TRANSFER_TOPIC / topicToAddress:
// imported from @nanotab/x402-verify (see thin adapters above).
// (SETTLER_KEY on-chain settlement REMOVED 2026-12-29 — see header. The
// only settlement path left is the buyer-paid txHash verified above.)

// --- SafeSpend-lite: Jev risk gate (opt-in, log-only, NEVER blocks) ---
// When env.NANOTAB_JEV_ENABLED === "1" and TYPESAFE_API_KEY is set, every
// paid call is scored by Jev BEFORE proxying to the origin:
//   state  = { amount_usdc, merchant, payer, auth_path, time_utc }
//   risk    = Score 1-5 (fraud/abuse degree)
//   anomaly = Noul yes/no (anomalous vs normal micropayment traffic)
// Outcome: allow always; score >= JEV_FLAG_SCORE (2.5) or anomaly >= 0.7
//   → console log + `x-risk-score` / `x-risk-flag` response headers.
// No cold wallet, no vault, no pending queue — scoring + logging only.
const JEV_API_URL = 'https://api.typesafe.ai/v1/systemone';
const JEV_FLAG_SCORE = 2.5;
const JEV_FLAG_ANOMALY = 0.7;

interface JevVerdict { score: number | null; anomaly: number | null; flag: boolean; raw?: string }

async function jevRiskScore(env: Env, opts: {
  amountUsdc: number; merchant: string; payer: string; authPath: string;
}): Promise<JevVerdict> {
  const key = env.TYPESAFE_API_KEY;
  if (!key) return { score: null, anomaly: null, flag: false, raw: 'no-key' };
  const state = {
    amount_usdc: opts.amountUsdc,
    merchant: opts.merchant,
    payer: opts.payer,
    auth_path: opts.authPath, // "buyer-tx" (only path left — see header)
    buyer_history: 'lite-mode: no per-payer history yet (stateless gateway); treat first-seen payers as new',
    time_utc: new Date().toISOString(),
  };
  const body = {
    model: 'jev-latest',
    state,
    questions: {
      risk: {
        type: 'score',
        instructions: 'Rate the payment fraud/abuse risk of this micropayment.',
        criteria: [
          'Routine low-value payment from a normal buyer, no red flags',
          'Minor oddity (new buyer or unusual time) but amount trivial',
          'Notably unusual pattern worth a closer look',
          'Suspicious: likely abuse, testing, or stolen funds',
          'Clearly fraudulent or abusive',
        ],
      },
      anomaly: {
        type: 'noul',
        instructions: 'Is this payment anomalous compared to normal micropayment traffic?',
        criteria: { true: 'Unusual amount, velocity, or pattern', false: 'Normal micropayment' },
      },
    },
  };
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 4000); // never stall a paid call on scoring
    let res: Response;
    try {
      res = await fetch(JEV_API_URL, {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
    } finally { clearTimeout(t); }
    if (!res.ok) return { score: null, anomaly: null, flag: false, raw: `http-${res.status}` };
    const j: any = await res.json();
    const score: number | null = typeof j?.answers?.risk?.score === 'number' ? j.answers.risk.score : null;
    const anomaly: number | null = typeof j?.answers?.anomaly?.noul === 'number' ? j.answers.anomaly.noul : null;
    const flag = (score !== null && score >= JEV_FLAG_SCORE) || (anomaly !== null && anomaly >= JEV_FLAG_ANOMALY);
    return { score, anomaly, flag };
  } catch (e) {
    return { score: null, anomaly: null, flag: false, raw: `error:${(e as Error).message}` };
  }
}

// --- Paid-call stats (KV-backed marketing numbers, public via GET /stats) ---
// Keys: total_paid_calls, total_volume_usdc_units, total_fees_usdc_units,
// total_fees_waived_cdp_usdc_units, merchant:<addr-lc>, day:YYYY-MM-DD.
// total_fees_usdc_units accumulates the feeUnits actually collected on the
// self-settled rail (verifyFeeSplit). CDP-facilitated routes settle gross
// via the facilitator and cannot split a fee leg, so collected fee is 0;
// their hypothetical fee (gross * feeBps) is tracked separately in
// total_fees_waived_cdp_usdc_units and exposed on /stats.
// Fire-and-forget: never blocks the paid response; all KV errors swallowed.
async function kvIncr(kv: KVNamespace, key: string, by: number): Promise<void> {
  const cur = Number((await kv.get(key)) ?? 0);
  await kv.put(key, String(cur + by));
}

// Hypothetical NanoTab fee for a CDP-settled call (waived — tracked, not collected).
function waivedFeeForGross(env: Env, grossUnits: bigint): bigint {
  return (grossUnits * BigInt(Number(env.NANOTAB_FEE_BPS ?? String(PROTOCOL_FEE_BPS)))) / 10_000n;
}

function recordPaidCall(ctx: ExecutionContext | undefined, env: Env, grossUnits: bigint, feeUnits: bigint = 0n, waivedFeeUnits: bigint = 0n, merchantWallet?: string, providerSlug?: string): void {
  const kv = env.NANOTAB_STATS;
  if (!kv) return;
  const day = new Date().toISOString().slice(0, 10); // YYYY-MM-DD (UTC)
  const merchantKey = `merchant:${(merchantWallet ?? env.MERCHANT_WALLET ?? '').toLowerCase()}`;
  const p = (async () => {
    try {
      await Promise.all([
        kvIncr(kv, 'total_paid_calls', 1),
        kvIncr(kv, 'total_volume_usdc_units', Number(grossUnits)),
        ...(feeUnits > 0n ? [kvIncr(kv, 'total_fees_usdc_units', Number(feeUnits))] : []),
        ...(waivedFeeUnits > 0n ? [kvIncr(kv, 'total_fees_waived_cdp_usdc_units', Number(waivedFeeUnits))] : []),
        kvIncr(kv, merchantKey, 1),
        ...(providerSlug ? [kvIncr(kv, `api-provider-calls:${providerSlug}`, 1)] : []),
        kvIncr(kv, `day:${day}`, 1),
      ]);
    } catch (e) {
      console.log(`[nanotab-gw] stats-log failed (non-fatal): ${(e as Error).message}`);
    }
  })();
  try {
    if (ctx?.waitUntil) ctx.waitUntil(p);
    else p.catch(() => {}); // no ctx (e.g. tests) — still don't block
  } catch { /* waitUntil threw: stats are best-effort */ }
}

async function serveStats(req: Request, env: Env): Promise<Response> {
  let cache: any = null;
  try { cache = (globalThis as any).caches?.default ?? null; } catch { cache = null; }
  if (cache) {
    const hit = await cache.match(req).catch(() => null);
    if (hit) return hit;
  }
  const kv = env.NANOTAB_STATS;
  const num = async (k: string) => Number((await kv?.get(k).catch(() => null)) ?? 0);
  const total_paid_calls = await num('total_paid_calls');
  const total_volume_usdc = (await num('total_volume_usdc_units')) / 1e6;
  const total_fees_usdc = (await num('total_fees_usdc_units')) / 1e6;
  const total_fees_waived_cdp_usdc = (await num('total_fees_waived_cdp_usdc_units')) / 1e6;
  let by_merchant: { merchant: string; paid_calls: number }[] = [];
  try {
    const listed = await kv?.list({ prefix: 'merchant:' }).catch(() => null);
    const keys = (listed?.keys ?? []).map((k) => k.name);
    const counts = await Promise.all(keys.map(async (k) => ({ merchant: k.slice('merchant:'.length), paid_calls: await num(k) })));
    by_merchant = counts.sort((a, b) => b.paid_calls - a.paid_calls).slice(0, 20);
  } catch { /* best-effort */ }
  let api_providers = 0;
  try { api_providers = (await listProviderRecords(env, true)).length; } catch { api_providers = 0; }
  const last_7_days: { day: string; paid_calls: number }[] = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10);
    last_7_days.push({ day: d, paid_calls: await num(`day:${d}`) });
  }
  const body = JSON.stringify({
    total_paid_calls,
    total_volume_usdc,
    total_fees_usdc,
    total_fees_waived_cdp_usdc,
    by_merchant,
    api_providers,
    last_7_days,
    fee_wallet: feeRecipient(env),
    fee_bps: Number(env.NANOTAB_FEE_BPS ?? String(PROTOCOL_FEE_BPS)),
  });
  const res = new Response(body, {
    headers: {
      'content-type': 'application/json',
      'access-control-allow-origin': '*',
      'cache-control': 'public, max-age=60',
    },
  });
  if (cache) {
    try { await cache.put(req, res.clone()); } catch { /* non-fatal */ }
  }
  return res;
}

export default {
  async fetch(req: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    // Free discovery routes (before the paywall):
    const pathname = new URL(req.url).pathname;
    if (req.method === 'GET' && pathname === '/.well-known/x402') {
      return serveWellKnown(req, env);
    }
    // x402-list ownership-proof file (token lives only in a worker secret).
    if (req.method === 'GET' && pathname === '/.well-known/x402list.txt') {
      return env.X402LIST_TOKEN
        ? new Response(env.X402LIST_TOKEN + '\n', { headers: { 'content-type': 'text/plain' } })
        : new Response('not configured', { status: 404 });
    }
    if (req.method === 'GET' && pathname === '/openapi.json') {
      return serveOpenApi(req, env);
    }
    // Public marketing numbers — no auth, cached 60s.
    if (req.method === 'GET' && pathname === '/stats') {
      return serveStats(req, env);
    }
    // CDP-facilitated flagship route (additive; self-settled flow below untouched).
    if (req.method === 'GET' && pathname === CDP_REPORT_PATH) {
      return serveCdpReport(req, env, ctx);
    }
    // CDP-facilitated Companies House utility routes (fail closed until
    // COMPANIES_HOUSE_API_KEY is set; licence gate — see CH section above).
    if (req.method === 'GET' && pathname === CH_SNAPSHOT_PATH) {
      return serveCompaniesHouse(req, env, ctx, 'snapshot');
    }
    if (req.method === 'GET' && pathname === CH_CHANGES_PATH) {
      return serveCompaniesHouse(req, env, ctx, 'changes');
    }
    // Zero-custody USDC<->BTC swap quote tools (SideShift-proxied, fail
    // closed until SIDESHIFT_* secrets are set) + free shift-status read.
    if (req.method === 'POST' && pathname === '/tools/usdc-to-btc/quote') {
      return serveSwapQuote(req, env, ctx, 'usdc-btc');
    }
    if (req.method === 'POST' && pathname === '/tools/btc-to-usdc/quote') {
      return serveSwapQuote(req, env, ctx, 'btc-usdc');
    }
    if (req.method === 'POST' && pathname === '/tools/swap/deposit') {
      return serveSwapDeposit(req, env);
    }
    if (req.method === 'GET' && pathname.startsWith('/tools/swap/status/')) {
      return serveSwapStatus(req, env, pathname.slice('/tools/swap/status/'.length));
    }
    if (req.method === 'GET' && pathname === VERIFY_PATH) return serveVerifier(req, env, ctx);
    // Generic provider API listing: registration/directory plus the paid
    // GET proxy at /api/<slug> (all fail closed before any 402).
    if (req.method === 'POST' && pathname === '/v1/apis/register') return serveProviderRegister(req, env);
    if (req.method === 'GET' && pathname === '/v1/apis') return serveProviderList(env);
    const providerDisableMatch = pathname.match(/^\/v1\/apis\/([^/]+)\/disable$/);
    if (req.method === 'POST' && providerDisableMatch) return serveProviderDisable(req, env, providerDisableMatch[1]);
    const providerDetailMatch = pathname.match(/^\/v1\/apis\/([^/]+)$/);
    if (req.method === 'DELETE' && providerDetailMatch) return serveProviderDelete(req, env, providerDetailMatch[1]);
    if (req.method === 'GET' && providerDetailMatch) return serveProviderDetail(env, providerDetailMatch[1]);
    const providerApiMatch = pathname.match(/^\/api\/([^/]+)$/);
    if (req.method === 'GET' && providerApiMatch) return serveProviderApi(req, env, ctx, providerApiMatch[1]);
    if (!env.ORIGIN_URL || !env.PRICE_USD_CENTS || !env.MERCHANT_WALLET) {
      return Response.json(
        { error: 'gateway misconfigured: set ORIGIN_URL, PRICE_USD_CENTS, MERCHANT_WALLET' },
        { status: 500 }
      );
    }
    if (req.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
          'access-control-allow-headers': '*, X-Payment',
        },
      });
    }

    const header = req.headers.get('X-Payment');
    if (!header) return challenge(req, env);

    let proof: PaymentProof;
    let feeUnits = 0n;
    let netUnits = 0n;
    let feeTo = '';
    try {
      proof = verifyPayment(header, env.MERCHANT_WALLET, env.PRICE_USD_CENTS);
      // Atomic split enforcement: fee leg present + exact BEFORE signature.
      ({ feeUnits, netUnits, feeTo } = verifyFeeSplit(proof, env.PRICE_USD_CENTS, env));
      // FAIL CLOSED: payer identity + EIP-191 signature are mandatory.
      // (Previously a missing `from` skipped the signature check entirely.)
      if (!proof.from || !/^0x[0-9a-fA-F]{40}$/.test(proof.from)) {
        throw new Error('payment proof missing payer (from)');
      }
      // Split-committed message (split is mandatory on every paid call).
      const msg = proof.split?.feeTo
        ? splitPaymentMessage({
            to: proof.to, amount: proof.amount, asset: proof.asset,
            feeTo: proof.split.feeTo, feeAmount: proof.split.feeAmount,
            merchantAmount: proof.split.merchantAmount,
          })
        : paymentMessage({ to: proof.to, amount: proof.amount, asset: proof.asset });
      const ok = await verifyMessage({
        address: proof.from as Address,
        message: msg,
        signature: proof.signature as Hex,
      });
      if (!ok) throw new Error('invalid payment signature');
    } catch (e) {
      return paymentRequiredResponse(req, env, { error: (e as Error).message });
    }

    // FAIL CLOSED: proxy ONLY after verified on-chain settlement. A
    // signed-only proof proves intent, not payment — no settler fallback,
    // no authorized-logged serving (both removed 2026-12-29).
    if (!proof.txHash) {
      return paymentRequiredResponse(req, env, {
        error:
          'settlement_required: submit the on-chain USDC payment first, then retry with txHash; ' +
          'signed-only proofs no longer unlock proxied calls',
        code: 'settlement_required',
      });
    }
    if (await txAlreadySettled(env, proof.txHash)) {
      return paymentRequiredResponse(req, env, {
        error: `already_settled: transaction ${proof.txHash} already unlocked a call (one payment = one call)`,
        code: 'already_settled',
      });
    }

    const gross = Number(env.PRICE_USD_CENTS) / 100;
    let settleNote: string;
    try {
      const v = await verifyBuyerTx(env, proof.txHash, env.PRICE_USD_CENTS);
      if (v.payer.toLowerCase() !== (proof.from as string).toLowerCase()) {
        throw new Error('transaction payer does not match proof.from');
      }
      settleNote = `buyer UserOp ${proof.txHash} confirmed on-chain (net ${netUnits} -> ${env.MERCHANT_WALLET}, fee ${feeUnits} -> ${feeTo}, payer ${v.payer})`;
      console.log(`[nanotab-gw] settled $${gross.toFixed(2)}: ${settleNote}`);
    } catch (e) {
      return paymentRequiredResponse(req, env, { error: (e as Error).message });
    }

    // SafeSpend-lite risk gate (opt-in; log-only, NEVER blocks the paid call).
    let riskScoreHeader = 'off';
    let riskFlagHeader = '0';
    if (env.NANOTAB_JEV_ENABLED === '1') {
      const authPath = 'buyer-tx'; // only remaining path: verified on-chain above
      const verdict = await jevRiskScore(env, {
        amountUsdc: Number(env.PRICE_USD_CENTS) / 100,
        merchant: env.MERCHANT_WALLET,
        payer: proof.from ?? 'unknown',
        authPath,
      });
      riskScoreHeader = verdict.score !== null
        ? `${verdict.score.toFixed(2)}/a=${verdict.anomaly !== null ? verdict.anomaly.toFixed(2) : '?'}`
        : (verdict.raw ?? 'unavailable');
      riskFlagHeader = verdict.flag ? '1' : '0';
      console.log(
        `[nanotab-gw][jev] score=${riskScoreHeader} flag=${riskFlagHeader} ` +
        `amount=$${gross.toFixed(2)} payer=${proof.from ?? 'unknown'} path=${authPath}`
      );
    }

    const origin = new URL(req.url);
    const target = new URL(env.ORIGIN_URL + origin.pathname + origin.search);
    const fwd = new Headers(req.headers);
    fwd.delete('X-Payment');
    fwd.set('host', target.host);
    const init: RequestInit & { duplex?: string } =
      req.method === 'GET' || req.method === 'HEAD'
        ? { method: req.method, headers: fwd }
        : { method: req.method, headers: fwd, body: await req.arrayBuffer(), redirect: 'manual' };
    // Fetch origin FIRST: only burn/count after successful delivery (<400),
    // so origin failures leave the tx retryable (delivered=false).
    let proxied: Response;
    try {
      proxied = await fetch(target.toString(), init);
    } catch (e) {
      console.log(`[nanotab-gw] delivered=false origin fetch failed tx=${proof.txHash}: ${(e as Error).message}`);
      return new Response('Bad Gateway: origin fetch failed', { status: 502, headers: { 'x-nanotab': 'delivered=false' } });
    }
    if (proxied.status >= 400) {
      console.log(`[nanotab-gw] delivered=false origin status=${proxied.status} tx=${proof.txHash} (not burned, retryable)`);
      const errHeaders = new Headers(proxied.headers);
      errHeaders.set('x-nanotab', 'delivered=false');
      return new Response(proxied.body, { status: proxied.status, headers: errHeaders });
    }
    try {
      await markTxSettled(env, proof.txHash, proof.from as string);
    } catch (e) {
      console.log(`[nanotab-gw] replay-registry write failed (non-fatal): ${(e as Error).message}`);
    }
    recordPaidCall(ctx, env, centsToUnits(env.PRICE_USD_CENTS), feeUnits);
    const out = new Headers(proxied.headers);
    out.set('access-control-allow-origin', '*');
    out.set('x-nanotab', 'settled-onchain');
    out.set('x-nanotab-settle', settleNote);
    if (env.NANOTAB_JEV_ENABLED === '1') {
      out.set('x-risk-score', riskScoreHeader);
      out.set('x-risk-flag', riskFlagHeader);
    }
    return new Response(proxied.body, { status: proxied.status, headers: out });
  },
};
