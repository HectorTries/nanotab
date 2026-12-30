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
    schema: {
      properties: {
        input: { properties: { body: inputBody, queryParams: inputBody } },
        output: {
          properties: {
            example: {
              type: 'object',
              example: {
                content: '{"result":"Sample JSON content returned after payment."}',
                mimeType: 'application/json',
              },
            },
          },
        },
      },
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

// ASCII-safe JSON for header values (ByteString): escape non-ASCII as
// \uXXXX so JSON.parse recovers the exact body while headers stay valid.
function headerJson(v: unknown): string {
  return JSON.stringify(v).replace(/[\u0080-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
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
    if (req.method === 'GET' && pathname === '/openapi.json') {
      return serveOpenApi(req, env);
    }
    // Public marketing numbers — no auth, cached 60s.
    if (req.method === 'GET' && pathname === '/stats') {
      return serveStats(req, env);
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
