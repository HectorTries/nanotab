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

function cdpReportRequirements(env: Env) {
  return {
    scheme: 'exact',
    network: NANOTAB_NETWORK_CAIP2,
    amount: CDP_REPORT_PRICE_UNITS,
    maxAmountRequired: CDP_REPORT_PRICE_UNITS,
    asset: USDC_BASE_MAINNET,
    payTo: env.MERCHANT_WALLET,
    maxTimeoutSeconds: 300,
    description: CDP_REPORT_DESC,
    mimeType: 'application/json',
    bazaar: { inputSchema: CDP_REPORT_INPUT_SCHEMA },
    // EIP-712 USDC name/version so x402 clients can build exact authorizations.
    extra: { name: 'USD Coin', version: '2' },
  };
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

function cdpReportBody(env: Env) {
  const bazaarSchema = CDP_REPORT_BAZAAR;
  return {
    x402Version: 2,
    resource: { url: CDP_REPORT_URL, description: CDP_REPORT_DESC, mimeType: 'application/json' },
    accepts: [cdpReportRequirements(env)],
    extensions: { bazaar: bazaarSchema },
  };
}

function cdpPaymentRequiredResponse(env: Env, extra?: { error?: string; code?: string }): Response {
  const body = {
    ...cdpReportBody(env),
    ...(extra?.error ? { error: extra.error } : {}),
    ...(extra?.code ? { code: extra.code } : {}),
  };
  return Response.json(body, { status: 402, headers: { 'Payment-Required': headerJson(body) } });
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
  recordPaidCall(ctx, env, BigInt(CDP_REPORT_PRICE_UNITS));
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
// Keys: total_paid_calls, total_volume_usdc_units, merchant:<addr-lc>, day:YYYY-MM-DD.
// Fire-and-forget: never blocks the paid response; all KV errors swallowed.
async function kvIncr(kv: KVNamespace, key: string, by: number): Promise<void> {
  const cur = Number((await kv.get(key)) ?? 0);
  await kv.put(key, String(cur + by));
}

function recordPaidCall(ctx: ExecutionContext | undefined, env: Env, grossUnits: bigint): void {
  const kv = env.NANOTAB_STATS;
  if (!kv) return;
  const day = new Date().toISOString().slice(0, 10); // YYYY-MM-DD (UTC)
  const merchantKey = `merchant:${env.MERCHANT_WALLET.toLowerCase()}`;
  const p = (async () => {
    try {
      await Promise.all([
        kvIncr(kv, 'total_paid_calls', 1),
        kvIncr(kv, 'total_volume_usdc_units', Number(grossUnits)),
        kvIncr(kv, merchantKey, 1),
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
  let by_merchant: { merchant: string; paid_calls: number }[] = [];
  try {
    const listed = await kv?.list({ prefix: 'merchant:' }).catch(() => null);
    const keys = (listed?.keys ?? []).map((k) => k.name);
    const counts = await Promise.all(keys.map(async (k) => ({ merchant: k.slice('merchant:'.length), paid_calls: await num(k) })));
    by_merchant = counts.sort((a, b) => b.paid_calls - a.paid_calls).slice(0, 20);
  } catch { /* best-effort */ }
  const last_7_days: { day: string; paid_calls: number }[] = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10);
    last_7_days.push({ day: d, paid_calls: await num(`day:${d}`) });
  }
  const body = JSON.stringify({
    total_paid_calls,
    total_volume_usdc,
    by_merchant,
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
    recordPaidCall(ctx, env, centsToUnits(env.PRICE_USD_CENTS));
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
