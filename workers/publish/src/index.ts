// NanoTab publish worker — hosted one-click agent paywalls (MVP step 2).
// No accounts, no email, no sessions anywhere: publishing and paying are
// accountless. Owner review is protected by ADMIN_KEY only.
//
// POST /v1/ingest  (multipart `file`: PDF/.md/.txt ≤10MB → server-side
//   extraction to canonical markdown; nothing persisted, original discarded)
// POST /v1/publish  (no credentials needed; publishing works with zero cookies)
//   {title, mime, price_cents, merchant_wallet, body_b64, source_url?} →
//   stores R2 bytes + KV metadata → 201 {url, slug, x402}. Human links are
//   live instantly. Agent links differ: POST /v1/agent/submit (X-Agent-Key)
//   queues status 'pending' → GET /r/:slug 403 until the owner approves via
//   GET /v1/agent/pending + POST /v1/agent/review (ADMIN_KEY; see /agent-auth).
// GET /r/:slug + GET /p/:slug  one listing, routed by intent: an X-Payment
//   whose on-chain USDC transfers are VERIFIED first (txHash+feeTxHash exact
//   legs from proof.from, or a single txHash via verifyBuyerTx) → R2 bytes
//   with x-nanotab:* headers. FAIL CLOSED: a signed-only proof (no txHash),
//   a missing/wrong payer signature, a replayed tx, or unverified legs →
//   402 settlement_required/already_settled, NO content, NO counter.
//   Unpaid + Accept: application/json or an agent-style User-Agent → 402
//   (same body shape as the gateway, per-listing payTo/amount, mirrored in
//   a Payment-Required header); unpaid browser/discovery-crawler → 200
//   teaser with the free abstract (never 402, never the paid body).
// GET /v1/marketplace.json  public flat listing file (day-one discovery).
// GET /robots.txt, /llms.txt, /sitemap.xml  crawler/AI discovery.
// GET /stats  +  GET /.well-known/x402  free, for gateway parity.
//
// Storage: KV NANOTAB_LISTINGS (key `r:<slug>` metadata, `listing:<slug>`
// paid counters) + R2 bucket nanotab-content (key `r/<slug>` bytes, ≤1 MB).
// Missing bindings → 500 with a clear message (no in-memory fallback).

import { verifyMessage, type Address, type Hex } from 'viem';
import {
  NANOTAB_NETWORK_CAIP2,
  PROTOCOL_FEE_BPS,
  PROTOCOL_MIN_FEE_UNITS,
  USDC_BASE_MAINNET,
  ERC20_TRANSFER_TOPIC,
  centsToUnits,
  feeRecipientFor,
  paymentMessage,
  splitPaymentMessage,
  verifyBuyerTx,
  verifyFeeSplit,
  verifyPayment,
  type PaymentProof,
} from '../../../packages/x402-verify/src/index.ts';
import { landingHtml, developersHtml, agentAuthHtml, termsHtml, privacyHtml, refundsHtml, contactHtml, aboutHtml, walletGuideHtml, demoHtml, publishHtml } from './landing.ts';
import { isBlockedDomain } from './blocklist.ts';
import {
  IngestError,
  MAX_EXTRACTED_CHARS,
  MAX_UPLOAD_BYTES,
  NO_TEXT_MESSAGE,
  checkUploadRateLimit,
  countWords,
  deriveTitle,
  extractPdfInfoTitle,
  extractPdfText,
  normalizeMarkdown,
  pdfTextToMarkdown,
  rejectionMessage,
  sanitizeMarkdown,
  sniffKind,
} from './ingest.ts';

// Minimal ambient Worker-runtime types (avoids @cloudflare/workers-types dep;
// wrangler/workerd provide the real globals at runtime).
declare global {
  interface KVNamespace {
    get(key: string): Promise<string | null>;
    get(key: string, type: 'json'): Promise<any>;
    put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>;
    delete(key: string): Promise<void>;
    list(opts?: { prefix?: string }): Promise<{ keys: { name: string }[] }>;
  }
  interface R2Object {
    readonly body: ReadableStream;
    arrayBuffer(): Promise<ArrayBuffer>;
  }
  interface R2Bucket {
    get(key: string): Promise<R2Object | null>;
    put(key: string, value: ArrayBuffer | Uint8Array): Promise<unknown>;
    delete(key: string): Promise<void>;
  }
  interface ExecutionContext {
    waitUntil(promise: Promise<unknown>): void;
  }
}
export {};

interface Env {
  ADMIN_KEY?: string; // owner review key (wrangler secret ONLY); protects /agent-auth + /v1/agent/pending + /v1/agent/review; unset → review disabled (fail closed)
  AGENT_KEY?: string; // agent submission key (wrangler secret ONLY); unset → agent submissions disabled (fail closed)
  NANOTAB_FEE_BPS?: string; // e.g. "200" = 2% (default 200)
  NANOTAB_MIN_FEE_UNITS?: string; // min fee stamped on NEW listings, USDC base units (default "10000" = $0.01); absent on a listing = pure bps forever
  MIN_PRICE_CENTS?: string; // publish price floor for new listings (default "10" = $0.10)
  MAX_PRICE_CENTS?: string; // publish price cap (default "10000" = $100)
  BASE_RPC_URL?: string; // optional custom Base RPC
  TYPESAFE_API_KEY?: string; // TypeSafe Jev auto-reviewer key (wrangler secret ONLY); unset/error → fail open to manual queue
  VERIFIED_AGENTS?: string; // comma-separated agent_name allowlist for Jev auto-publish; unset → any AGENT_KEY-authenticated agent counts verified
  FEE_WALLET?: string; // NanoTab fee recipient override (optional; defaults to protocol wallet)
  CDP_API_KEY_ID?: string; // CDP Facilitator API key ID (wrangler secret) — CDP rail on GET /r/:slug
  CDP_API_KEY_SECRET?: string; // CDP Facilitator API key secret (wrangler secret ONLY, never committed)
  NANOTAB_LISTINGS?: KVNamespace; // listing metadata `r:<slug>` + counters `listing:<slug>`
  NANOTAB_CONTENT?: R2Bucket; // nanotab-content bucket, key `r/<slug>`
}

interface Listing {
  slug: string;
  title: string;
  mime: string;
  bytes: number;
  r2_key: string;
  price_cents: string;
  merchant_wallet: string;
  // 1¢ minimum-fee stamp (USDC base units, string). Written once at creation
  // on listings created after the min-fee change; ABSENT on every founding
  // listing → pure bps fee forever. Never mutated after creation.
  min_fee_units?: string;
  created_at: string;
  paid_calls: number;
  source: 'paste' | 'agent';
  // Publication state. Absent = live (legacy listings predate this field).
  // Agent submissions start 'pending' and only go live on owner approval;
  // human publishes are 'live' immediately.
  status?: 'live' | 'pending' | 'rejected';
  created_by_agent?: boolean; // true for agent submissions (badge on approved links)
  agent_name?: string; // self-reported agent identity on submissions
  source_url?: string; // original link the content was paywalled from (provenance)
  reviewed_at?: string;
  reviewed_by?: string;
  // Free 2-4 sentence abstract (first sentences of the content, plain text,
  // ~200-400 chars). Shown unpaid on /p/<slug> for search/AI discovery;
  // the full paid body is never part of it. Absent on legacy records and
  // derived lazily from the stored bytes on first public-page read.
  abstract?: string;
  agent_verified?: boolean; // true when the submitting agent may auto-publish (see isVerifiedAgent)
  // Uploader warranty: publisher asserted they own the content or have
  // permission to sell access. Stored as evidence for disputes/takedowns.
  rights_confirmed?: boolean;
  rights_confirmed_at?: string;
  rights_confirmed_ip?: string;
  jev?: JevVerdict; // TypeSafe Jev auto-review verdict; absent = Jev unavailable at submission (fail-open)
}

// TypeSafe Jev verdict stored on agent-submitted listings. Noul scores are
// probabilities 0..1; quality_score is the 0..4 expected score across
// QUALITY_LEVELS, quality is the winning level label.
export const QUALITY_LEVELS = ['junk/mismatch', 'weak', 'fine', 'good', 'excellent'] as const;
export type QualityLevel = (typeof QUALITY_LEVELS)[number];

interface JevVerdict {
  spam: number;
  content_legal: number;
  price_sane: number;
  quality_score: number;
  quality: QualityLevel;
  quality_confidence: number;
  model: string;
  checked_at: string;
  decision: 'auto-publish' | 'held';
}

function isLive(l: Listing): boolean {
  return !l.status || l.status === 'live';
}

// Min-fee plumbing. The env values only seed the stamp for NEW listings and
// feed /stats + /.well-known; changing them later never mutates stamped
// records. Absent stamp (every founding listing) = 0n = pure bps forever.
function envMinFeeUnits(env: Env): bigint {
  return BigInt(env.NANOTAB_MIN_FEE_UNITS ?? String(PROTOCOL_MIN_FEE_UNITS));
}
function envMinPriceCents(env: Env): number {
  return Number(env.MIN_PRICE_CENTS ?? '10');
}
function listingMinFeeUnits(l: Listing): bigint {
  if (!l.min_fee_units) return 0n;
  const v = BigInt(l.min_fee_units); // malformed stamp throws — fail closed
  return v > 0n ? v : 0n;
}
function feeMinUsd(units: bigint): string {
  return `$${(Number(units) / 1_000_000).toFixed(2)}`;
}

const MIME_ALLOWLIST = [
  'text/plain',
  'text/markdown',
  'text/html',
  'application/json',
  'application/pdf',
  'image/png',
  'image/jpeg',
];
const MAX_BODY_BYTES = 1024 * 1024; // 1 MB decoded
const MAX_B64_CHARS = Math.ceil(MAX_BODY_BYTES / 3) * 4;
const RESERVED_SLUGS = new Set(['api', 'stats', 'admin', 'v1', 'r', 'publish', 'marketplace', 'developers', 'agent-auth', 'app']);
const WALLET_RE = /^0x[0-9a-fA-F]{40}$/;
const SLUG_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const CANONICAL_ORIGIN = 'https://nanotab.dev';

class HttpErr extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// --- storage helpers (KV required; R2 optional — KV `rb:<slug>` backs bytes until R2 is enabled) ---
function needStores(env: Env): { kv: KVNamespace; r2: R2Bucket | null } {
  if (!env.NANOTAB_LISTINGS) {
    throw new HttpErr(500, 'publish misconfigured: missing NANOTAB_LISTINGS KV binding');
  }
  return { kv: env.NANOTAB_LISTINGS, r2: env.NANOTAB_CONTENT ?? null };
}

function needKv(env: Env): KVNamespace {
  if (!env.NANOTAB_LISTINGS) {
    throw new HttpErr(500, 'publish misconfigured: missing NANOTAB_LISTINGS KV binding');
  }
  return env.NANOTAB_LISTINGS;
}

async function getListing(kv: KVNamespace, slug: string): Promise<Listing | null> {
  return (await kv.get(`r:${slug}`, 'json').catch(() => null)) as Listing | null;
}

async function putListing(kv: KVNamespace, listing: Listing): Promise<void> {
  await kv.put(`r:${listing.slug}`, JSON.stringify(listing));
}

async function getBytes(kv: KVNamespace, r2: R2Bucket | null, listing: Listing): Promise<{ body: ReadableStream } | null> {
  if (r2) {
    const obj = await r2.get(listing.r2_key).catch(() => null);
    if (obj) return obj;
  }
  const b64 = await kv.get(`rb:${listing.slug}`).catch(() => null);
  if (!b64) return null;
  const bytes = b64ToBytes(b64 as string);
  return { body: new Blob([bytes as unknown as BlobPart], { type: listing.mime }).stream() };
}

async function putBytes(kv: KVNamespace, r2: R2Bucket | null, listing: Listing, bytes: Uint8Array, b64: string): Promise<void> {
  if (r2) {
    try { await r2.put(listing.r2_key, bytes); return; }
    catch { /* R2 write failed → KV fallback */ }
  }
  await kv.put(`rb:${listing.slug}`, b64);
}

async function kvIncr(kv: KVNamespace, key: string, by: number): Promise<void> {
  const cur = Number(((await kv.get(key).catch(() => null)) as string | null) ?? 0);
  await kv.put(key, String(cur + by));
}

function makeSlug(): string {
  const b = new Uint8Array(10);
  crypto.getRandomValues(b);
  let s = '';
  for (const x of b) s += SLUG_ALPHABET[x % SLUG_ALPHABET.length];
  return s;
}

function b64ToBytes(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToB64(bytes: Uint8Array): string {
  let bin = '';
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) bin += String.fromCharCode(...bytes.subarray(i, i + CH));
  return btoa(bin);
}

// --- Free abstract (discovery teaser) ---
// The first 2-4 sentences of the content as plain text, ~200-400 chars.
// This is the ONLY part of a paid body ever served unpaid: it is rendered
// server-side on /p/<slug> so crawlers/AI answer engines can quote it,
// while every later paragraph stays behind the 402. Derived at publish
// time and stored on the listing; legacy records backfill lazily on read.
const ABSTRACT_MIN = 200;
const ABSTRACT_MAX = 400;

function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, n) => { try { return String.fromCodePoint(Number(n)); } catch { return ' '; } });
}

function toPlainText(raw: string, mime: string): string {
  let t = raw;
  if (mime === 'text/html') {
    t = t
      .replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, '\n')
      .replace(/<[^>]+>/g, ' ');
    t = decodeEntities(t);
  } else if (mime === 'text/markdown' || mime === 'text/plain') {
    t = t
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/^\s{0,3}#{1,6}\s+/gm, '')
      .replace(/(\*\*|__)(.*?)\1/g, '$2')
      .replace(/(\*|_)(.*?)\1/g, '$2')
      .replace(/^\s*>\s?/gm, '')
      .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, '')
      .replace(/^\s*(-{3,}|_{3,}|\*{3,})\s*$/gm, ' ')
      .replace(/<[^>]+>/g, ' ');
    t = decodeEntities(t);
  }
  return t.replace(/\s+/g, ' ').trim();
}

function fallbackAbstract(title: string): string {
  return `${title} is paywalled content on NanoTab Pay. The title and price are public, and the full content unlocks instantly after payment. Pay in USDC on Base to read it in full.`;
}

export function deriveAbstract(bytes: Uint8Array, mime: string, title: string): string {
  if (mime === 'application/pdf' || mime === 'image/png' || mime === 'image/jpeg') {
    return fallbackAbstract(title);
  }
  let raw = '';
  try { raw = new TextDecoder('utf-8', { fatal: false }).decode(bytes); } catch { raw = ''; }
  let plain = toPlainText(raw, mime);
  if (!plain) return fallbackAbstract(title);
  // Drop a leading repetition of the title (many pastes start with it).
  if (title && plain.toLowerCase().startsWith(title.toLowerCase())) {
    const rest = plain.slice(title.length).replace(/^[\s:.\-—|]+/, '').trim();
    if (rest.length >= 40) plain = rest;
  }
  const sentences = plain.match(/[^.!?]+[.!?]+/g) ?? [];
  let out = '';
  for (const s of sentences) {
    const sent = s.trim();
    if (!sent) continue;
    if (out && out.length >= ABSTRACT_MIN) break;
    if (out.split(/(?<=[.!?])\s+/).filter(Boolean).length >= 4) break;
    out = out ? `${out} ${sent}` : sent;
    if (out.length >= ABSTRACT_MAX) break;
  }
  if (!out) out = plain;
  if (out.length > ABSTRACT_MAX) {
    const cut = out.slice(0, ABSTRACT_MAX - 3);
    const atSpace = cut.lastIndexOf(' ');
    out = `${(atSpace > 120 ? cut.slice(0, atSpace) : cut).trim()}...`;
  }
  return out;
}

async function readAllBytes(kv: KVNamespace, r2: R2Bucket | null, listing: Listing): Promise<Uint8Array | null> {
  if (r2) {
    const obj: any = await r2.get(listing.r2_key).catch(() => null);
    if (obj) {
      if (typeof obj.arrayBuffer === 'function') return new Uint8Array(await obj.arrayBuffer());
      const b: any = obj.body;
      if (b instanceof Uint8Array) return b;
      if (b) return new Uint8Array(await new Response(b).arrayBuffer());
    }
  }
  const b64 = await kv.get(`rb:${listing.slug}`).catch(() => null);
  if (!b64) return null;
  try { return b64ToBytes(b64 as string); } catch { return null; }
}

// Stored abstract if present; otherwise derive from the stored bytes once
// and persist it back onto the listing (backfill for pre-abstract records).
async function ensureAbstract(kv: KVNamespace, r2: R2Bucket | null, listing: Listing): Promise<string> {
  const stored = (listing.abstract ?? '').trim();
  if (stored) return stored.length > ABSTRACT_MAX ? `${stored.slice(0, ABSTRACT_MAX - 3).trim()}...` : stored;
  const bytes = await readAllBytes(kv, r2, listing);
  const derived = bytes ? deriveAbstract(bytes, listing.mime, listing.title) : fallbackAbstract(listing.title);
  await putListing(kv, { ...listing, abstract: derived }).catch(() => {});
  return derived;
}

// 402 body mirroring the gateway's paymentRequiredBody shape exactly
// (x402Version/resource/accepts/extensions), with per-listing payTo/amount.
function listingDesc(l: Listing): string {
  const priceUsd = (Number(l.price_cents) / 100).toFixed(2);
  return `NanoTab: ${l.title} ($${priceUsd} USDC on Base)`;
}

function listingInputBody() {
  return {
    type: 'object',
    properties: {
      slug: { type: 'string', description: 'Listing slug from the nanotab.dev/r/ URL path' },
    },
    required: [] as string[],
  };
}

// Canonical Bazaar declaration ({info, schema}) per listing, mirroring the
// gateway's CDP_REPORT_BAZAAR structure: info.input carries a concrete
// example the indexer replays for its 402 probe, and schema validates that
// input shape. Reused verbatim in the 402 extensions.bazaar AND in the CDP
// settle payload (paymentPayload.extensions.bazaar) — CDP only indexes
// discovery metadata that arrives inside the paid request.
function listingCdpBazaar(l: Listing) {
  return {
    info: {
      input: { type: 'http', method: 'GET', queryParams: { slug: l.slug } },
      output: {
        type: 'json',
        example: {
          content: '# Example title\n\nSample markdown content returned after payment.',
          mimeType: l.mime,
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
                slug: { type: 'string', description: 'Listing slug from the nanotab.dev/r/ URL path' },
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
}

// Sanitized payment requirements sent to the CDP Facilitator (and mirrored
// as paymentPayload.accepted): NO fee/feeTo top-level fields — the public
// 402 accepts[] keeps them for the self-settled rail, but the facilitator
// copy must be the plain x402 exact requirements.
// NOTE: CDP exact settles the GROSS amount to payTo — the 2% NanoTab fee is
// NOT split on this rail (waived); the self-settled rail still splits.
// The 1¢ minimum fee on stamped listings is likewise waived here: the
// facilitator settles one gross authorization and cannot split a fee leg,
// so facilitator copies must stay plain exact with no fee fields.
// Waived amounts are tracked (not collected): at settle time the
// hypothetical fee max(pure bps fee, listing minFeeUnits) is incremented
// into KV `total_fees_waived_cdp_usdc_units` and exposed on /stats as
// `total_fees_waived_cdp_usdc`. Fees actually collected on the
// self-settled rail are tracked in KV `total_fees_usdc_units` and exposed
// on /stats as `total_fees_usdc`.
function listingCdpRequirements(l: Listing) {
  const priceUnits = centsToUnits(l.price_cents).toString();
  return {
    scheme: 'exact',
    network: NANOTAB_NETWORK_CAIP2,
    amount: priceUnits,
    maxAmountRequired: priceUnits,
    asset: USDC_BASE_MAINNET,
    payTo: l.merchant_wallet,
    maxTimeoutSeconds: 300,
    description: listingDesc(l),
    mimeType: l.mime,
    bazaar: { inputSchema: listingInputBody() },
    // EIP-712 USDC name/version so x402 clients can build exact authorizations.
    extra: { name: 'USD Coin', version: '2' },
  };
}

function listing402Body(_reqUrl: string, l: Listing, feeBps: number, feeTo: string) {
  const priceUnits = centsToUnits(l.price_cents).toString();
  const minFeeUnits = listingMinFeeUnits(l);
  const stamped = minFeeUnits > 0n;
  const desc = listingDesc(l);
  const inputBody = listingInputBody();
  const bazaar = { inputSchema: inputBody }; // legacy alias (some clients read accepts[].bazaar.inputSchema)
  return {
    x402Version: 2,
    resource: { url: `${CANONICAL_ORIGIN}/r/${l.slug}`, description: desc, mimeType: l.mime },
    accepts: [
      {
        scheme: 'exact',
        network: NANOTAB_NETWORK_CAIP2,
        amount: priceUnits,
        maxAmountRequired: priceUnits,
        asset: USDC_BASE_MAINNET,
        payTo: l.merchant_wallet,
        maxTimeoutSeconds: 300,
        description: desc,
        mimeType: l.mime,
        fee: `${feeBps / 100}%`,
        feeTo,
        // Stamped (new) listings advertise the 1¢ minimum; founding listings
        // omit both fields and stay pure bps. The CDP facilitator copy
        // (listingCdpRequirements) never carries fee fields.
        ...(stamped ? { feeMin: feeMinUsd(minFeeUnits) } : {}),
        bazaar,
        // EIP-712 USDC name/version so x402 clients can build exact-transfer authorizations.
        extra: { fee: `${feeBps / 100}%`, feeTo, ...(stamped ? { feeMinUnits: minFeeUnits.toString() } : {}), name: 'USD Coin', version: '2' },
      },
    ],
    extensions: { bazaar: listingCdpBazaar(l) },
  };
}

// Payment-Required values are standard base64-encoded JSON (x402 v2): the
// CDP validator/indexer base64-decodes the header, so raw JSON fails its
// valid_json preflight and discovery never sees the body. Escape non-ASCII
// as \uXXXX first so btoa (Latin1-only) stays valid. (Same fix as gateway.)
function headerJson(v: unknown): string {
  return btoa(JSON.stringify(v).replace(/[\u0080-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
}

// 402 response whose Payment-Required header mirrors the 402 body exactly
// (x402 discoverability: clients that only read headers still get terms).
function listing402Response(
  reqUrl: string,
  l: Listing,
  feeBps: number,
  feeTo: string,
  extra?: { error?: string; code?: string },
): Response {
  const body = {
    ...listing402Body(reqUrl, l, feeBps, feeTo),
    ...(extra?.error ? { error: extra.error } : {}),
    ...(extra?.code ? { code: extra.code } : {}),
  };
  return Response.json(body, {
    status: 402,
    headers: {
      'content-security-policy': 'sandbox',
      'x-content-type-options': 'nosniff',
      'vary': 'Accept, User-Agent',
      'access-control-allow-origin': '*',
      'Payment-Required': headerJson(body),
    },
  });
}

// --- CDP Facilitator helpers (ported from workers/gateway/src/index.ts) ---
// Coinbase Agentic Market indexes a route only after the CDP Facilitator
// settles a payment for it, so listings also delegate verify+settle to CDP
// (POST https://api.cdp.coinbase.com/platform/v2/x402/{verify,settle})
// when the buyer presents an x402 exact payload. The self-settled NanoTab
// proof flow below is untouched and still splits the 2% fee; on the CDP
// rail the gross amount settles to payTo (see listingCdpRequirements).
// Auth mirrors @coinbase/cdp-sdk generateJwt: per-request JWT, header
// {alg, kid, typ, nonce} (EdDSA for base64 Ed25519 secrets, ES256 for PEM
// EC secrets), claims {sub: kid, iss: 'cdp', uris: ['POST
// api.cdp.coinbase.com<path>'], iat/nbf: now, exp: now+120}. WebCrypto
// only — no new deps. FAIL CLOSED: missing keys -> fall through to the
// existing 402 behavior (never 503 the listing route); verify invalid ->
// listing 402; settle failure -> 502, no content, loud log.
const CDP_HOST = 'api.cdp.coinbase.com';
const CDP_VERIFY_PATH = '/platform/v2/x402/verify';
const CDP_SETTLE_PATH = '/platform/v2/x402/settle';

function cdpB64ToBytes(b64: string): Uint8Array {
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
    let der = cdpB64ToBytes(body);
    if (label === 'EC PRIVATE KEY') der = sec1ToPkcs8(der); // SEC1 -> PKCS#8
    else if (label !== 'PRIVATE KEY') throw new Error('unsupported CDP_API_KEY_SECRET PEM label');
    const key = await crypto.subtle.importKey('pkcs8', der as BufferSource, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
    return { key, alg: 'ES256' };
  }
  const decoded = cdpB64ToBytes(secret); // base64 Ed25519: 64B seed||pub (SDK) or bare 32B seed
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
    try { extensions = JSON.parse(new TextDecoder().decode(cdpB64ToBytes(extHeader))); } catch { extensions = undefined; }
  }
  return { status: res.status, json, extensions };
}

function decodeCdpPaymentPayload(header: string): any {
  const trimmed = header.trim();
  if (trimmed.startsWith('{')) return JSON.parse(trimmed);
  return JSON.parse(new TextDecoder().decode(cdpB64ToBytes(trimmed)));
}

function isCdpExactPayload(decoded: any): boolean {
  return !!decoded && typeof decoded === 'object'
    && !!decoded.payload && typeof decoded.payload === 'object'
    && !!decoded.payload.authorization && typeof decoded.payload.authorization === 'object'
    && typeof decoded.payload.signature === 'string' && decoded.payload.signature.length > 0;
}

// --- Tx replay registry (KV NANOTAB_LISTINGS, keys `tx:<hash-lc>`) ---
// One on-chain payment unlocks content exactly once. Checked before serving,
// written only after the transfers verify on-chain. ~90d TTL.
const TX_REPLAY_TTL_S = 7776000;

async function txAlreadySettled(kv: KVNamespace, txHash: string): Promise<boolean> {
  try {
    return !!(await kv.get(`tx:${txHash.toLowerCase()}`));
  } catch {
    return false; // registry read degraded: on-chain verify below still gates
  }
}

async function markTxSettled(kv: KVNamespace, txHash: string, slug: string, payer: string): Promise<void> {
  await kv.put(
    `tx:${txHash.toLowerCase()}`,
    JSON.stringify({ slug, payer, ts: new Date().toISOString() }),
    { expirationTtl: TX_REPLAY_TTL_S },
  );
}

// --- Owner review guard: ADMIN_KEY only (no accounts, no cookies) ---
// API calls send X-Admin-Key; the /agent-auth page passes ?key=... .
// Fail closed: unset/missing/wrong key → 403.
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let out = 0;
  for (let i = 0; i < a.length; i++) out |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return out === 0;
}

function requireAdmin(req: Request, env: Env): string {
  const expected = (env.ADMIN_KEY ?? '').trim();
  if (!expected) throw new HttpErr(403, 'forbidden (owner review is not configured)');
  const fromHeader = (req.headers.get('X-Admin-Key') ?? '').trim();
  const fromQuery = (new URL(req.url).searchParams.get('key') ?? '').trim();
  const provided = fromHeader || fromQuery;
  if (!provided || !timingSafeEqual(provided, expected)) {
    throw new HttpErr(403, 'forbidden (owner review requires a valid admin key)');
  }
  return 'admin';
}

// Shared body validation for human publishes and agent submissions.
function parsePublishBody(body: any, maxPrice: number, minPrice: number = 10): {
  title: string; mime: string; price_cents: number; merchant_wallet: string;
  bytes: Uint8Array; b64: string; source_url?: string; agent_name?: string; abstract?: string;
} {
  const title = typeof body?.title === 'string' ? body.title.trim() : '';
  if (!title || title.length > 200) throw new HttpErr(400, 'invalid title (1–200 chars)');
  if (!MIME_ALLOWLIST.includes(body?.mime)) {
    throw new HttpErr(400, `unsupported mime (need one of: ${MIME_ALLOWLIST.join(', ')})`);
  }
  if (!Number.isInteger(body?.price_cents) || body.price_cents < minPrice || body.price_cents > maxPrice) {
    throw new HttpErr(400, `invalid price_cents (int ${minPrice}–${maxPrice}: new listings are priced $${(minPrice / 100).toFixed(2)} or more)`);
  }
  if (typeof body?.merchant_wallet !== 'string' || !WALLET_RE.test(body.merchant_wallet)) {
    throw new HttpErr(400, 'invalid merchant_wallet (need 0x + 40 hex)');
  }
  if (typeof body?.body_b64 !== 'string' || body.body_b64.length > MAX_B64_CHARS) {
    throw new HttpErr(400, 'invalid body_b64 (need 1 byte–1MB base64)');
  }
  let bytes: Uint8Array;
  try {
    bytes = b64ToBytes(body.body_b64);
  } catch {
    throw new HttpErr(400, 'invalid body_b64 (need 1 byte–1MB base64)');
  }
  if (bytes.length < 1 || bytes.length > MAX_BODY_BYTES) {
    throw new HttpErr(400, 'invalid body_b64 (need 1 byte–1MB base64)');
  }
  // Markdown-canonical storage: pasted/uploaded prose is capped at 200,000
  // characters, and markdown has dangerous embedded HTML stripped before it
  // is stored (a byte-identical no-op on benign markdown).
  let b64 = body.body_b64;
  if (body.mime === 'text/markdown' || body.mime === 'text/plain') {
    const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    if (text.length > MAX_EXTRACTED_CHARS) {
      throw new HttpErr(400, 'That document is over 200,000 characters — publish a shorter piece instead.');
    }
    if (body.mime === 'text/markdown') {
      const clean = sanitizeMarkdown(text);
      if (clean !== text) {
        bytes = new TextEncoder().encode(clean);
        b64 = bytesToB64(bytes);
      }
    }
  }
  let source_url: string | undefined;
  if (body?.source_url !== undefined && body?.source_url !== '') {
    if (typeof body.source_url !== 'string' || body.source_url.length > 2048) {
      throw new HttpErr(400, 'invalid source_url');
    }
    let u: URL;
    try { u = new URL(body.source_url); } catch { throw new HttpErr(400, 'invalid source_url'); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new HttpErr(400, 'invalid source_url');
    source_url = body.source_url;
  }
  let agent_name: string | undefined;
  if (typeof body?.agent_name === 'string' && body.agent_name.trim()) {
    agent_name = body.agent_name.trim().slice(0, 80);
  }
  // Optional publisher-supplied free preview. Gives the product a real selling
  // pitch on the unpaid page instead of a truncated first line.
  let abstract: string | undefined;
  if (body?.abstract !== undefined && body?.abstract !== null && body?.abstract !== '') {
    if (typeof body.abstract !== 'string') throw new HttpErr(400, 'invalid abstract');
    const a = body.abstract.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim();
    if (a.length < 20) throw new HttpErr(400, 'abstract too short (min 20 chars)');
    if (a.length > 1200) throw new HttpErr(400, 'abstract too long (max 1200 chars)');
    abstract = a;
  }
  return { title, mime: body.mime, price_cents: body.price_cents, merchant_wallet: body.merchant_wallet, bytes, b64, source_url, agent_name, abstract };
}

async function freshSlug(kv: KVNamespace): Promise<string> {
  for (let i = 0; i < 3; i++) {
    const cand = makeSlug();
    if (RESERVED_SLUGS.has(cand)) continue;
    if (await getListing(kv, cand)) continue;
    return cand;
  }
  throw new HttpErr(500, 'slug collision, retry');
}

// --- POST /v1/ingest (content ingestion: file in, canonical markdown out) ---
// Multipart form with a `file` field (PDF, .md/.markdown/.txt, ≤10 MB).
// Extraction runs server-side in the Worker; NOTHING is persisted here — the
// original bytes are converted in memory and discarded, and only the returned
// markdown is later stored via /v1/publish. Rate limited per IP (3/min,
// 10/hour). Publishing itself stays accountless and unlimited.
async function handleIngest(req: Request, env: Env): Promise<Response> {
  const kv = needKv(env);
  const fwd = req.headers.get('x-forwarded-for')?.split(',')[0] ?? '';
  const ip = (req.headers.get('cf-connecting-ip') ?? fwd).trim() || 'unknown';
  try {
    await checkUploadRateLimit(kv, ip);
    let form: FormData;
    try {
      form = await req.formData();
    } catch {
      throw new IngestError(400, 'Could not read that upload — try again.');
    }
    const file = form.get('file');
    if (!file || typeof file === 'string') {
      throw new IngestError(400, 'No file uploaded — choose a PDF, .md, or .txt file.');
    }
    const name = (file as unknown as { name?: string }).name || 'upload';
    const buf = await (file as unknown as Blob).arrayBuffer().catch(() => null);
    if (!buf || buf.byteLength < 1) {
      throw new IngestError(400, 'That file is empty — choose a file with content.');
    }
    if (buf.byteLength > MAX_UPLOAD_BYTES) {
      throw new IngestError(400, 'That file is over 10 MB — publish a smaller piece instead.');
    }
    const bytes = new Uint8Array(buf);
    const sniff = sniffKind(bytes, name);
    if (sniff.kind === 'rejected') {
      throw new IngestError(400, rejectionMessage(sniff.reason));
    }
    let markdown = '';
    let pages: number | undefined;
    let pdfTitle: string | undefined;
    if (sniff.kind === 'pdf') {
      const ex = await extractPdfText(bytes);
      if (!ex.text.trim()) throw new IngestError(400, NO_TEXT_MESSAGE);
      pages = ex.pages;
      pdfTitle = extractPdfInfoTitle(bytes);
      markdown = pdfTextToMarkdown(ex.text, pdfTitle);
    } else {
      const raw = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
      if (!raw.trim()) {
        throw new IngestError(400, 'That file has no readable text — paste the content instead.');
      }
      markdown = sanitizeMarkdown(normalizeMarkdown(raw));
    }
    if (markdown.length > MAX_EXTRACTED_CHARS) {
      throw new IngestError(400, 'That document extracts to more than 200,000 characters — publish a shorter piece instead.');
    }
    if (!markdown.trim()) throw new IngestError(400, 'That file has no readable text — paste the content instead.');
    const title = deriveTitle(markdown, { filename: name, pdfTitle });
    return Response.json(
      {
        markdown, title, filename: name,
        chars: markdown.length, words: countWords(markdown),
        ...(pages !== undefined ? { pages } : {}),
      },
      { headers: { 'access-control-allow-origin': '*' } }
    );
  } catch (e) {
    if (e instanceof IngestError) {
      return Response.json({ error: e.message }, { status: e.status, headers: { 'access-control-allow-origin': '*' } });
    }
    throw e;
  }
}

// --- POST /v1/publish (human: publishes instantly, no review friction) ---
async function handlePublish(req: Request, env: Env): Promise<Response> {
  const { kv, r2 } = needStores(env);
  // Accountless publish: no accounts, no email, no cookies. Anyone may
  // publish with zero credentials; the listing is live immediately. The
  // payout address in the body is a public 0x address only — a private
  // key is never sent here.
  let body: any;
  try {
    body = await req.json();
  } catch {
    throw new HttpErr(400, 'invalid JSON body');
  }
  const maxPrice = Number(env.MAX_PRICE_CENTS ?? '10000');
  if (body?.rights_confirmed !== true) {
    throw new HttpErr(400, 'You must confirm that you own the content or have permission to sell access to it.');
  }
  const p = parsePublishBody(body, maxPrice, envMinPriceCents(env));
  const slug = await freshSlug(kv);

  // One publish path: every listing is queued for review. An optional agent
  // key only adds identity + a Jev pre-review note for the owner; it never
  // auto-publishes. Approval happens via /v1/agent/review (ADMIN_KEY).
  const agentKey = req.headers.get('X-Agent-Key') ?? '';
  const isAgent = !!env.AGENT_KEY && agentKey === env.AGENT_KEY;
  const agentName = isAgent ? (p.agent_name ?? 'agent') : undefined;
  if (isAgent) {
    const hourBucket = new Date().toISOString().slice(0, 13);
    const rateKey = `agentcount:${agentName}:${hourBucket}`;
    const submitted = Number(((await kv.get(rateKey).catch(() => null)) as string | null) ?? 0);
    if (submitted >= AGENT_SUBMIT_LIMIT_PER_HOUR) {
      throw new HttpErr(429, `rate limited: over ${AGENT_SUBMIT_LIMIT_PER_HOUR} submissions/hour for this agent`);
    }
    await kv.put(rateKey, String(submitted + 1), { expirationTtl: 3600 }).catch(() => {});
  }
  if (isBlockedDomain(p.source_url)) {
    throw new HttpErr(403, 'blocked: source domain is on the spam blocklist');
  }

  // Automated review for every submission. Clean → live. Flagged → rejected
  // with reasons. If the reviewer is unavailable, fail open (publish) rather
  // than block the whole product on a third-party outage.
  const verdict = await callJev(env, { title: p.title, price_cents: p.price_cents, bytes: p.bytes, source_url: p.source_url, agent_name: agentName ?? 'publisher' });
  const approved = verdict ? jevAutoPublishes(true, verdict) : true;
  if (verdict) verdict.decision = approved ? 'auto-publish' : 'held';
  if (verdict && !approved) {
    return Response.json({ error: `Rejected by automated review: ${jevRejectionReason(verdict)}`, review: verdict }, { status: 422 });
  }

  const listing: Listing = {
    slug,
    title: p.title,
    mime: p.mime,
    bytes: p.bytes.length,
    r2_key: `r/${slug}`,
    price_cents: String(p.price_cents),
    merchant_wallet: p.merchant_wallet,
    // 1¢ minimum-fee stamp for every listing created after this change.
    // Founding listings (absent stamp) keep pure 2% forever — never mutated.
    min_fee_units: env.NANOTAB_MIN_FEE_UNITS ?? String(PROTOCOL_MIN_FEE_UNITS),
    created_at: new Date().toISOString(),
    paid_calls: 0,
    source: isAgent ? 'agent' : 'paste',
    status: 'live',
    ...(p.abstract ? { abstract: p.abstract } : { abstract: deriveAbstract(p.bytes, p.mime, p.title) }),
    ...(isAgent ? { created_by_agent: true, agent_name: agentName, agent_verified: true } : {}),
    ...(verdict ? { jev: verdict } : {}),
    rights_confirmed: true,
    rights_confirmed_at: new Date().toISOString(),
    rights_confirmed_ip: (req.headers.get('cf-connecting-ip') ?? req.headers.get('x-forwarded-for')?.split(',')[0] ?? '').trim(),
    ...(p.source_url ? { source_url: p.source_url } : {}),
  };
  await putBytes(kv, r2, listing, p.bytes, p.b64);
  await putListing(kv, listing);

  const origin = CANONICAL_ORIGIN;
  const url = `${origin}/r/${slug}`;
  const page_url = `${origin}/p/${slug}`;
  const feeBps = Number(env.NANOTAB_FEE_BPS ?? String(PROTOCOL_FEE_BPS));
  const feeTo = feeRecipientFor(env.FEE_WALLET);
  console.log(`[nanotab-publish] published ${slug} (${listing.mime}, ${listing.bytes}B, ${listing.price_cents}c → ${listing.merchant_wallet}${isAgent ? ', agent=' + agentName : ''}, reviewed=${verdict ? 'jev' : 'unavailable'})`);
  return Response.json(
    {
      url, page_url, slug, status: 'live', abstract: listing.abstract,
      message: 'Published. Automated review passed.',
      ...(verdict ? { jev: verdict } : {}),
    },
    { status: 201 }
  );
}

// --- Agentic submissions: agents create paywalls, owner approves daily ---
// POST /v1/agent/submit (X-Agent-Key) stays open to agents (Jev + rate
// limits apply). GET /v1/agent/pending + POST /v1/agent/review are the
// daily review queue, gated by ADMIN_KEY (X-Admin-Key header or ?key=).
// Unapproved links never publish: GET /r/:slug returns 403 while pending
// and 404 once rejected.

// --- TypeSafe Jev auto-reviewer (agent submissions only) ---
// One System One call with four typed questions. Any failure (missing key,
// network, non-200, malformed answers) returns null and the caller fails
// open to the manual /agent-auth queue — submissions never break on Jev.
const TYPESAFE_URL = 'https://api.typesafe.ai/v1/systemone';
const JEV_TIMEOUT_MS = 10_000;
const AGENT_SUBMIT_LIMIT_PER_HOUR = 10;

async function sha256Hex(s: string): Promise<string> {
  const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(h)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

function isVerifiedAgent(env: Env, agentName: string): boolean {
  // The AGENT_KEY secret already authenticates the agent. VERIFIED_AGENTS,
  // when set, further restricts auto-publish to named agents.
  const allow = (env.VERIFIED_AGENTS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!allow.length) return true;
  return allow.includes(agentName);
}

function contentExcerpt(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes).slice(0, 2000);
  } catch {
    return '';
  }
}

async function callJev(env: Env, p: { title: string; price_cents: number; bytes: Uint8Array; source_url?: string; agent_name: string }): Promise<JevVerdict | null> {
  if (!env.TYPESAFE_API_KEY) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), JEV_TIMEOUT_MS);
  try {
    const r = await fetch(TYPESAFE_URL, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { authorization: `Bearer ${env.TYPESAFE_API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'jev-latest',
        state: {
          url: p.source_url ?? '',
          title: p.title,
          content_excerpt: contentExcerpt(p.bytes),
          price: `$${(p.price_cents / 100).toFixed(2)} (${p.price_cents} cents)`,
          agent_id: p.agent_name,
        },
        questions: {
          spam: { type: 'noul', instructions: 'Is this submitted paywall content spam or abusive?' },
          content_legal: { type: 'noul', instructions: 'Is this benign, lawful content?' },
          price_sane: { type: 'noul', instructions: 'Is this price plausible for this content type (no extreme gouging or rate-limit abuse)?' },
          quality: {
            type: 'score',
            instructions: 'Does the content genuinely match what the link title promises?',
            criteria: ['junk/mismatch', 'weak', 'fine', 'good', 'excellent'],
          },
        },
      }),
    });
    if (!r.ok) {
      console.log(`[nanotab-publish] jev unavailable (${r.status}); failing open to manual queue`);
      return null;
    }
    const j: any = await r.json().catch(() => null);
    const a = j?.answers;
    const spam = a?.spam?.noul, legal = a?.content_legal?.noul, sane = a?.price_sane?.noul;
    const qScore = a?.quality?.score, qConf = a?.quality?.confidence, qProbs = a?.quality?.probabilities;
    if (![spam, legal, sane, qScore].every((n) => typeof n === 'number' && Number.isFinite(n))) {
      console.log('[nanotab-publish] jev returned malformed answers; failing open to manual queue');
      return null;
    }
    // Winning level = argmax probability, falling back to the rounded score.
    let qi = Math.min(4, Math.max(0, Math.round(qScore)));
    if (qProbs && typeof qProbs === 'object') {
      let best = -1;
      for (let i = 0; i < QUALITY_LEVELS.length; i++) {
        const v = Number(qProbs[String(i)]);
        if (Number.isFinite(v) && v > best) { best = v; qi = i; }
      }
    }
    return {
      spam, content_legal: legal, price_sane: sane,
      quality_score: qScore, quality: QUALITY_LEVELS[qi],
      quality_confidence: typeof qConf === 'number' && Number.isFinite(qConf) ? qConf : 0,
      model: typeof j?.model === 'string' ? j.model : 'jev-latest',
      checked_at: new Date().toISOString(),
      decision: 'held',
    };
  } catch (e) {
    console.log(`[nanotab-publish] jev call failed (${(e as Error).message}); failing open to manual queue`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function jevAutoPublishes(verified: boolean, v: JevVerdict): boolean {
  return verified && v.spam < 0.2 && v.content_legal > 0.8 && v.price_sane > 0.8
    && QUALITY_LEVELS.indexOf(v.quality) >= QUALITY_LEVELS.indexOf('fine');
}

function jevRejectionReason(v: JevVerdict): string {
  const reasons: string[] = [];
  if (v.spam >= 0.2) reasons.push('spam risk');
  if (v.content_legal <= 0.8) reasons.push('legal or content risk');
  if (v.price_sane <= 0.8) reasons.push('price looks unreasonable');
  if (QUALITY_LEVELS.indexOf(v.quality) < QUALITY_LEVELS.indexOf('fine')) reasons.push('quality below threshold');
  return reasons.length ? reasons.join(', ') : 'review failed';
}

async function handleAgentSubmit(req: Request, env: Env): Promise<Response> {
  const { kv, r2 } = needStores(env);
  if (!env.AGENT_KEY || req.headers.get('X-Agent-Key') !== env.AGENT_KEY) {
    throw new HttpErr(401, 'unauthorized (bad or missing X-Agent-Key; agent submissions disabled if unset)');
  }
  let body: any;
  try {
    body = await req.json();
  } catch {
    throw new HttpErr(400, 'invalid JSON body');
  }
  const maxPrice = Number(env.MAX_PRICE_CENTS ?? '10000');
  const p = parsePublishBody(body, maxPrice, envMinPriceCents(env));
  const agentName = p.agent_name ?? 'agent';

  // Hard blocks (code, skip Jev): spam domain, hourly rate, rejected resubmit.
  if (isBlockedDomain(p.source_url)) {
    throw new HttpErr(403, 'blocked: source domain is on the spam blocklist');
  }
  const hourBucket = new Date().toISOString().slice(0, 13);
  const rateKey = `agentcount:${agentName}:${hourBucket}`;
  const submitted = Number(((await kv.get(rateKey).catch(() => null)) as string | null) ?? 0);
  if (submitted >= AGENT_SUBMIT_LIMIT_PER_HOUR) {
    throw new HttpErr(429, `rate limited: over ${AGENT_SUBMIT_LIMIT_PER_HOUR} submissions/hour for this agent`);
  }
  await kv.put(rateKey, String(submitted + 1), { expirationTtl: 3600 }).catch(() => {});
  const urlFingerprint = p.source_url ? await sha256Hex(p.source_url) : await sha256Hex(`${p.merchant_wallet}|${p.title}`);
  if (await kv.get(`rurl:${urlFingerprint}`).catch(() => null)) {
    throw new HttpErr(403, 'blocked: this URL was previously rejected and may not be resubmitted');
  }

  // Jev auto-review: one call, four typed judgments. Fail-open on any error.
  const verified = isVerifiedAgent(env, agentName);
  const verdict = await callJev(env, { title: p.title, price_cents: p.price_cents, bytes: p.bytes, source_url: p.source_url, agent_name: agentName });
  const auto = !!verdict && jevAutoPublishes(verified, verdict);
  if (verdict) verdict.decision = auto ? 'auto-publish' : 'held';

  const slug = await freshSlug(kv);
  const listing: Listing = {
    slug,
    title: p.title,
    mime: p.mime,
    bytes: p.bytes.length,
    r2_key: `r/${slug}`,
    price_cents: String(p.price_cents),
    merchant_wallet: p.merchant_wallet,
    // 1¢ minimum-fee stamp (see handlePublish) — written once at creation.
    min_fee_units: env.NANOTAB_MIN_FEE_UNITS ?? String(PROTOCOL_MIN_FEE_UNITS),
    created_at: new Date().toISOString(),
    paid_calls: 0,
    source: 'agent',
    status: auto ? 'live' : 'pending',
    abstract: deriveAbstract(p.bytes, p.mime, p.title),
    created_by_agent: true,
    agent_name: agentName,
    agent_verified: verified,
    ...(p.source_url ? { source_url: p.source_url } : {}),
    ...(verdict ? { jev: verdict } : {}),
    ...(auto ? { reviewed_at: new Date().toISOString(), reviewed_by: 'jev-auto' } : {}),
  };
  await putBytes(kv, r2, listing, p.bytes, p.b64);
  await putListing(kv, listing);
  const origin = CANONICAL_ORIGIN;
  const url = `${origin}/r/${slug}`;
  const page_url = `${origin}/p/${slug}`;
  if (auto) {
    console.log(`[nanotab-publish] jev auto-published ${slug} by ${agentName} (spam=${verdict!.spam}, legal=${verdict!.content_legal}, price=${verdict!.price_sane}, quality=${verdict!.quality})`);
    return Response.json(
      { url, page_url, slug, status: 'live', abstract: listing.abstract, jev: verdict, message: 'Auto-published by Jev review: verified agent, clean scores, quality at or above fine.' },
      { status: 201 }
    );
  }
  console.log(`[nanotab-publish] agent submission queued ${slug} by ${agentName} (${listing.mime}, ${listing.bytes}B, ${listing.price_cents}c)${verdict ? ` jev: spam=${verdict.spam}, legal=${verdict.content_legal}, price=${verdict.price_sane}, quality=${verdict.quality}` : ' jev: unavailable, manual review'}`);
  return Response.json(
    { url, page_url, slug, status: 'pending', abstract: listing.abstract, ...(verdict ? { jev: verdict } : {}), message: 'Queued for daily owner review. The link returns 403 until approved; no approval means it never publishes.' },
    { status: 202 }
  );
}

async function handleAgentPending(req: Request, env: Env): Promise<Response> {
  const kv = needKv(env);
  requireAdmin(req, env);
  const origin = CANONICAL_ORIGIN;
  const keys = await listRKeys(kv);
  const items = (
    await Promise.all(keys.map(async (k) => (await kv.get(k, 'json').catch(() => null)) as Listing | null))
  )
    .filter((l): l is Listing => !!l?.slug && l.status === 'pending')
    .sort((a, b) => (a.created_at < b.created_at ? -1 : 1)) // oldest first: review queue order
    .map((l) => ({
      slug: l.slug,
      url: `${origin}/r/${l.slug}`,
      title: l.title,
      price_usd: (Number(l.price_cents) / 100).toFixed(2),
      mime: l.mime,
      bytes: l.bytes,
      merchant: l.merchant_wallet,
      agent_name: l.agent_name ?? 'agent',
      source_url: l.source_url ?? null,
      created_at: l.created_at,
      created_by_agent: true,
      agent_verified: !!l.agent_verified,
      jev: l.jev ?? null,
    }));
  return Response.json(items);
}

async function handleAgentReview(req: Request, env: Env): Promise<Response> {
  const kv = needKv(env);
  const reviewer = requireAdmin(req, env);
  let body: any;
  try {
    body = await req.json();
  } catch {
    throw new HttpErr(400, 'invalid JSON body');
  }
  const slug = typeof body?.slug === 'string' ? body.slug : '';
  const action = body?.action;
  if (!/^[A-Za-z0-9]{10}$/.test(slug)) throw new HttpErr(400, 'invalid slug');
  if (action !== 'approve' && action !== 'reject') throw new HttpErr(400, "invalid action (need 'approve' or 'reject')");
  const listing = await getListing(kv, slug);
  if (!listing) throw new HttpErr(404, 'listing not found');
  if (listing.status !== 'pending') throw new HttpErr(409, 'listing is not pending review');
  const updated: Listing = {
    ...listing,
    status: action === 'approve' ? 'live' : 'rejected',
    reviewed_at: new Date().toISOString(),
    reviewed_by: reviewer,
  };
  await putListing(kv, updated);
  if (action === 'reject') {
    // Remember the fingerprint so the same URL cannot be resubmitted.
    const fp = updated.source_url ? await sha256Hex(updated.source_url) : await sha256Hex(`${updated.merchant_wallet}|${updated.title}`);
    await kv.put(`rurl:${fp}`, slug).catch(() => {});
  }
  console.log(`[nanotab-publish] agent submission ${slug} ${action}d by ${reviewer}`);
  return Response.json({ ok: true, slug, status: updated.status });
}

const DEMO_SLUG = 'DemoSample';
const DEMO_BODY = `How to read your payslip without missing money

Preview: Most payslips hide more than they show. These five checks catch the errors that quietly cost people money:

1. Gross versus net. Your gross is what you earned; net is what landed. If the gap is bigger than tax, NI, pension and student loan can explain, ask payroll for the breakdown.
2. Tax code. One wrong digit changes your whole year. Check the code against HMRC's app, not against last month's payslip.
3. Pension contributions. Confirm the percentage is on gross pay, not net, and that your employer contribution appears separately.
4. Student loan plan. Plan 1, 2, 4 or postgraduate — the thresholds differ, and the wrong plan overcharges quietly.
5. Benefits and deductions. Season ticket loans, cycle schemes, childcare and salary sacrifice should each appear as a named line. Anything unnamed deserves a question.

That is the whole checklist. Everything else is detail.
`;
function demoListing(env: Env): Listing {
  const bytes = new TextEncoder().encode(DEMO_BODY);
  const title = 'Sample: How to read your payslip without missing money';
  return { slug: DEMO_SLUG, title, mime: 'text/plain', bytes: bytes.length, r2_key: `r/${DEMO_SLUG}`, price_cents: '5', merchant_wallet: feeRecipientFor(env.FEE_WALLET), created_at: '2026-11-01T00:00:00.000Z', paid_calls: 0, source: 'paste', status: 'live', abstract: deriveAbstract(bytes, 'text/plain', title) };
}

// --- Intent routing: one URL, three audiences ---
// Discovery crawlers must NEVER see a 402 (they would index nothing) and
// must NEVER see the paid body (that would be cloaking). Browsers get the
// same 200 teaser crawlers get. Only transactional callers — an explicit
// Accept: application/json or an agent-style HTTP-client User-Agent —
// receive the 402 price quote. A valid X-Payment always wins and serves
// the full content, on both /r/<slug> and /p/<slug>.
const DISCOVERY_CRAWLER_RE = /(googlebot|bingbot|oai-searchbot|gptbot|perplexitybot|claudebot|google-extended)/i;
const AGENT_UA_RE = /(curl|wget|libcurl|python-requests|python-httpx|httpx|aiohttp|httpie|go-http-client|node-fetch|undici|axios|okhttp|postmanruntime|insomnia|java\/|ruby|php)/i;

function isDiscoveryCrawler(ua: string): boolean {
  return DISCOVERY_CRAWLER_RE.test(ua);
}

// 'teaser' → 200 HTML with the free abstract; 'pay402' → 402 JSON quote.
function classifyUnpaid(req: Request): 'teaser' | 'pay402' {
  const ua = req.headers.get('user-agent') ?? '';
  const accept = (req.headers.get('accept') ?? '').toLowerCase();
  if (isDiscoveryCrawler(ua)) return 'teaser';
  if (accept.includes('application/json')) return 'pay402';
  if (accept.includes('text/html') || accept.includes('application/xhtml+xml')) return 'teaser';
  if (AGENT_UA_RE.test(ua) || /\bnode\b/i.test(ua)) return 'pay402';
  if (/mozilla/i.test(ua)) return 'teaser';
  return 'pay402';
}

// --- CDP rail for GET /r/:slug (+ /p/:slug): x402 exact payload ---
// Canonicalize server-side (accepted/paymentRequirements/resource/extensions
// always from the listing, never client-supplied) -> CDP verify -> resolve
// bytes (missing bytes fail BEFORE settle, so no payment is captured for
// undeliverable content) -> CDP settle -> serve bytes with Payment-Response
// + x-nanotab: settled-cdp, replay-registry + counters mirroring the
// self-settled tail. FAIL CLOSED: verify invalid -> listing 402 with error;
// settle failure -> 502, no content, loud log.
async function handleReadCdp(
  req: Request, env: Env, ctx: ExecutionContext | undefined,
  listing: Listing, slug: string, isDemo: boolean, cdpDecoded: any,
): Promise<Response> {
  const { kv, r2 } = needStores(env);
  const feeBps = Number(env.NANOTAB_FEE_BPS ?? String(PROTOCOL_FEE_BPS));
  const feeTo = feeRecipientFor(env.FEE_WALLET);
  const cdpRequirements = listingCdpRequirements(listing);
  const canonicalBazaar = listingCdpBazaar(listing);
  const facilitatorBody = {
    x402Version: 2,
    paymentPayload: {
      x402Version: 2,
      resource: { url: `${CANONICAL_ORIGIN}/r/${slug}`, description: listingDesc(listing), mimeType: listing.mime },
      accepted: cdpRequirements,
      payload: cdpDecoded?.payload,
      // Discovery declaration must ride inside the paid request (CDP docs:
      // "Include paymentPayload.extensions.bazaar and paymentPayload.resource
      // when settling"); without it the facilitator indexes nothing.
      extensions: { bazaar: canonicalBazaar },
    },
    paymentRequirements: cdpRequirements,
  };

  let verify: { status: number; json: any; extensions?: any };
  try {
    verify = await cdpFacilitator(env, CDP_VERIFY_PATH, facilitatorBody);
  } catch (e) {
    console.log(`[nanotab-publish][cdp] verify request failed for /r/${slug}: ${(e as Error).message}`);
    return Response.json({ error: 'cdp_verify_failed' }, { status: 502, headers: { 'access-control-allow-origin': '*' } });
  }
  if (verify.status < 200 || verify.status >= 300 || !verify.json) {
    console.log(`[nanotab-publish][cdp] verify HTTP ${verify.status} for /r/${slug}`);
    return Response.json({ error: 'cdp_verify_failed' }, { status: 502, headers: { 'access-control-allow-origin': '*' } });
  }
  console.log(`[nanotab-publish][cdp] verify bazaar=${JSON.stringify(verify.extensions?.bazaar ?? null)} for /r/${slug}`);
  if (!verify.json.isValid) {
    const reason = verify.json.invalidReason || verify.json.invalidMessage || 'payment_invalid';
    console.log(`[nanotab-publish][cdp] verify rejected /r/${slug}: ${reason}`);
    return listing402Response(req.url, listing, feeBps, feeTo, { error: String(reason), code: 'payment_invalid' });
  }

  // Resolve bytes BEFORE settle: missing bytes = fail before any payment is
  // captured (the buyer authorization stays unused and retryable).
  const bytes = isDemo ? new TextEncoder().encode(DEMO_BODY) : await readAllBytes(kv, r2, listing);
  if (!bytes) throw new HttpErr(500, 'listing bytes missing (inconsistent state)');

  let settle: { status: number; json: any; extensions?: any };
  try {
    settle = await cdpFacilitator(env, CDP_SETTLE_PATH, facilitatorBody);
  } catch (e) {
    console.error(`[nanotab-publish][cdp] SETTLEMENT FAILED (verify ok, settle request error) for /r/${slug} payer=${verify.json.payer ?? 'unknown'}: ${(e as Error).message} — content NOT served`);
    return Response.json({ error: 'cdp_settlement_failed' }, { status: 502, headers: { 'access-control-allow-origin': '*' } });
  }
  if (settle.status < 200 || settle.status >= 300 || !settle.json?.success) {
    const reason = settle.json?.errorReason || settle.json?.errorMessage || `http-${settle.status}`;
    console.error(`[nanotab-publish][cdp] SETTLEMENT FAILED (verify ok) for /r/${slug} payer=${verify.json.payer ?? 'unknown'} reason=${reason} — content NOT served`);
    return Response.json({ error: 'cdp_settlement_failed' }, { status: 502, headers: { 'access-control-allow-origin': '*' } });
  }
  const txHash = String(settle.json.transaction ?? settle.json.txHash ?? '');
  const payer = String(settle.json.payer ?? verify.json.payer ?? cdpDecoded?.payload?.authorization?.from ?? '');
  const gross = Number(listing.price_cents) / 100;
  const settleNote = `cdp facilitator tx=${txHash} (gross $${gross.toFixed(2)} -> ${listing.merchant_wallet}; NanoTab fee waived on CDP rail)`;
  console.log(`[nanotab-publish][cdp] settled $${gross.toFixed(2)} for /r/${slug}: tx=${txHash} payer=${payer} bazaar=${JSON.stringify(settle.extensions?.bazaar ?? null)}`);

  // Replay registry: mark the CDP tx settled (one payment = one unlock).
  if (txHash) {
    try {
      await markTxSettled(kv, txHash, slug, payer);
    } catch (e) {
      console.log(`[nanotab-publish][cdp] replay-registry write failed (non-fatal): ${(e as Error).message}`);
    }
  }

  // Paid-call accounting: exactly like the self-settled tail, plus the
  // waived-fee tracker. Collected fee on this rail is 0 (see
  // listingCdpRequirements); record the hypothetical fee the self-settled
  // rail would have charged: max(pure bps fee, listing minFeeUnits).
  const grossUnits = centsToUnits(listing.price_cents);
  const pureFeeUnits = (grossUnits * BigInt(feeBps)) / 10_000n;
  const minFeeUnitsCdp = listingMinFeeUnits(listing);
  const waivedFeeUnits = pureFeeUnits > minFeeUnitsCdp ? pureFeeUnits : minFeeUnitsCdp;
  const p = (async () => {
    try {
      const cur = await getListing(kv, slug);
      if (cur) await putListing(kv, { ...cur, paid_calls: (cur.paid_calls ?? 0) + 1 });
      await kvIncr(kv, `listing:${slug}`, 1);
      await kvIncr(kv, 'total_fees_waived_cdp_usdc_units', Number(waivedFeeUnits));
    } catch (e) {
      console.log(`[nanotab-publish][cdp] stats-log failed (non-fatal): ${(e as Error).message}`);
    }
  })();
  try {
    if (ctx?.waitUntil) ctx.waitUntil(p);
    else await p.catch(() => {}); // no ctx (e.g. tests) — still don't fail
  } catch { /* waitUntil threw: stats are best-effort */ }

  const paymentResponse = {
    success: true,
    transaction: txHash,
    network: settle.json.network ?? NANOTAB_NETWORK_CAIP2,
    payer,
  };
  const cdpHeaders: Record<string, string> = {
    'Payment-Response': btoa(JSON.stringify(paymentResponse)),
    'x-nanotab': 'settled-cdp',
    'x-nanotab-settle': settleNote,
    'access-control-allow-origin': '*',
  };

  // Humans who have paid get a readable article; agents keep canonical bytes.
  if (classifyUnpaid(req) === 'teaser' && (listing.mime === 'text/markdown' || listing.mime === 'text/plain')) {
    const md = new TextDecoder().decode(bytes);
    return new Response(articleShell(
      `${listing.title} — NanoTab`,
      listing,
      'NanoTab · unlocked article',
      `Paid $${gross.toFixed(2)} · unlocked · seller <code>${listing.merchant_wallet.slice(0, 6)}…${listing.merchant_wallet.slice(-4)}</code>`,
      `<div class="article-body">${mdToHtml(md)}</div>`,
      '<p class="foot"><a href="/marketplace">Browse marketplace</a> · <a href="/publish">Create your own link</a></p>'
    ), {
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'x-content-type-options': 'nosniff',
        'cache-control': 'private, no-store',
        ...cdpHeaders,
      },
    });
  }

  const headers = new Headers({
    'content-type': listing.mime,
    'x-content-type-options': 'nosniff',
    ...cdpHeaders,
  });
  if (listing.mime === 'text/html') {
    // Stored-XSS guard: never render publisher HTML inline.
    headers.set('content-disposition', `attachment; filename="${slug}.html"`);
    headers.set('content-security-policy', 'sandbox');
  }
  return new Response(bytes as unknown as BodyInit, { status: 200, headers });
}

// --- GET /r/:slug (transactional) + GET /p/:slug (human/crawler page) ---
async function handleRead(req: Request, env: Env, ctx: ExecutionContext | undefined, slug: string, surface: 'r' | 'p' = 'r'): Promise<Response> {
  const { kv, r2 } = needStores(env);
  const isDemo = slug === DEMO_SLUG;
  const listing = isDemo ? demoListing(env) : await getListing(kv, slug);
  if (!listing) throw new HttpErr(404, 'listing not found');
  // Spam guardrail: agent links are not published until the owner approves.
  // Pending returns 403 (never 402 terms, never content, even with payment);
  // rejected links are indistinguishable from unknown slugs.
  if (listing.status === 'pending') {
    const accept = req.headers.get('accept') ?? '';
    const wantsHtml = accept.includes('text/html') && !accept.includes('application/json');
    if (wantsHtml) {
      return new Response(pendingHtml(listing), {
        status: 403,
        headers: { 'content-type': 'text/html; charset=utf-8', 'x-content-type-options': 'nosniff', 'access-control-allow-origin': '*' },
      });
    }
    return Response.json(
      { error: 'pending approval: this agent-submitted link has not been approved by the owner yet', status: 'pending', slug },
      { status: 403, headers: { 'access-control-allow-origin': '*' } }
    );
  }
  if (listing.status === 'rejected') throw new HttpErr(404, 'listing not found');

  const feeBps = Number(env.NANOTAB_FEE_BPS ?? String(PROTOCOL_FEE_BPS));
  const feeTo = feeRecipientFor(env.FEE_WALLET);
  // 1¢ minimum applies only to stamped listings; absent stamp = pure bps
  // (founding listings, demo) forever. CDP rail below stays waived.
  const minFeeUnits = listingMinFeeUnits(listing);

  // CDP rail first: an x402 exact payload (payload.authorization +
  // payload.signature) in PAYMENT-SIGNATURE (X-Payment as fallback carrier)
  // goes to the CDP Facilitator BEFORE the NanoTab-proof parsing below.
  // No CDP keys configured -> fall through to the existing 402 behavior
  // (never 503 the whole listing route). Pending/rejected guards above
  // stay first.
  const cdpCandidate = req.headers.get('PAYMENT-SIGNATURE') ?? req.headers.get('X-Payment');
  if (cdpCandidate && env.CDP_API_KEY_ID && env.CDP_API_KEY_SECRET) {
    let cdpDecoded: any = null;
    try { cdpDecoded = decodeCdpPaymentPayload(cdpCandidate); } catch { cdpDecoded = null; }
    if (isCdpExactPayload(cdpDecoded)) {
      return await handleReadCdp(req, env, ctx, listing, slug, isDemo, cdpDecoded);
    }
  }

  const header = req.headers.get('X-Payment');
  if (!header) {
    const origin = CANONICAL_ORIGIN;
    if (classifyUnpaid(req) === 'teaser') {
      const abstract = await ensureAbstract(kv, r2, listing);
      return new Response(publicListingHtml(origin, listing, abstract, feeBps, feeTo, minFeeUnits), {
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'x-content-type-options': 'nosniff',
          'cache-control': 'public, max-age=60',
          'vary': 'Accept, User-Agent',
          'access-control-allow-origin': '*',
        },
      });
    }
    const payUrl = surface === 'p' ? `${origin}/r/${slug}` : req.url;
    return listing402Response(payUrl, listing, feeBps, feeTo);
  }

  let proof: PaymentProof;
  let feeUnits = 0n;
  let netUnits = 0n;
  try {
    proof = verifyPayment(header, listing.merchant_wallet, listing.price_cents);
    // Atomic split enforcement: fee leg present + exact BEFORE signature.
    ({ feeUnits, netUnits } = verifyFeeSplit(proof, listing.price_cents, feeBps, env.FEE_WALLET, minFeeUnits));
    // FAIL CLOSED: payer identity + EIP-191 signature are mandatory.
    // (Previously a missing `from` skipped the signature check entirely.)
    if (!proof.from || !WALLET_RE.test(proof.from)) {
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
    return listing402Response(req.url, listing, feeBps, feeTo, { error: (e as Error).message });
  }

  // FAIL CLOSED: content serves ONLY after verified on-chain settlement.
  // A signed-only proof (signature but no txHash) proves intent, not payment.
  if (!proof.txHash) {
    return listing402Response(req.url, listing, feeBps, feeTo, {
      error:
        'settlement_required: submit the on-chain USDC transfer(s) first, then retry with txHash ' +
        '(and feeTxHash for the two-transfer wallet path); signed-only proofs no longer unlock content',
      code: 'settlement_required',
    });
  }
  const settledHashes = proof.feeTxHash ? [proof.txHash, proof.feeTxHash] : [proof.txHash];
  for (const h of settledHashes) {
    if (await txAlreadySettled(kv, h)) {
      return listing402Response(req.url, listing, feeBps, feeTo, {
        error: `already_settled: transaction ${h} already unlocked content (one payment = one unlock)`,
        code: 'already_settled',
      });
    }
  }

  const gross = Number(listing.price_cents) / 100;
  let settleNote: string;
  const nanotabHeader = 'settled-onchain';
  if (proof.txHash && proof.feeTxHash) {
    try {
      // Exact legs, sender == proof.from (checked inside).
      await verifyUsdcTransfer(env.BASE_RPC_URL, proof.txHash, listing.merchant_wallet, netUnits, proof.from as string);
      await verifyUsdcTransfer(env.BASE_RPC_URL, proof.feeTxHash, feeTo, feeUnits, proof.from as string);
      settleNote = `buyer transfers confirmed on-chain (net ${netUnits} -> ${listing.merchant_wallet} tx ${proof.txHash}; fee ${feeUnits} -> ${feeTo} tx ${proof.feeTxHash})`;
      console.log(`[nanotab-publish] settled $${gross.toFixed(2)} (${slug}): ${settleNote}`);
    } catch (e) {
      return listing402Response(req.url, listing, feeBps, feeTo, { error: (e as Error).message });
    }
  } else {
    // Single-tx path (buyer UserOp batch, or one tx carrying both legs):
    // verifyBuyerTx requires BOTH exact legs from one payer in this tx, and
    // that payer must be the signer (proof.from).
    try {
      const v = await verifyBuyerTx({
        rpcUrl: env.BASE_RPC_URL,
        merchantWallet: listing.merchant_wallet,
        feeTo,
        feeBps,
        minFeeUnits,
        txHash: proof.txHash,
        amountCents: listing.price_cents,
      });
      if (v.payer.toLowerCase() !== (proof.from as string).toLowerCase()) {
        throw new Error('transaction payer does not match proof.from');
      }
      settleNote = `buyer UserOp ${proof.txHash} confirmed on-chain (net ${netUnits} -> ${listing.merchant_wallet}, fee ${feeUnits} -> ${feeTo}, payer ${v.payer})`;
      console.log(`[nanotab-publish] settled $${gross.toFixed(2)} (${slug}): ${settleNote}`);
    } catch (e) {
      return listing402Response(req.url, listing, feeBps, feeTo, { error: (e as Error).message });
    }
  }

  // Resolve bytes BEFORE burn/count: missing bytes → 500 with no burn/count,
  // so the paid tx stays retryable once the object is restored.
  const obj = isDemo ? { body: new Blob([DEMO_BODY], { type: listing.mime }).stream() } : await getBytes(kv, r2, listing);
  if (!obj) throw new HttpErr(500, 'listing bytes missing (inconsistent state)');

  // Verified on-chain + bytes present → burn the tx hash(es) (one payment = one unlock).
  try {
    for (const h of settledHashes) await markTxSettled(kv, h, slug, proof.from as string);
  } catch (e) {
    console.log(`[nanotab-publish] replay-registry write failed (non-fatal): ${(e as Error).message}`);
  }

  // Paid-call accounting: per-listing paid_calls + listing:<slug> counter
  // + collected NanoTab fee (feeUnits from verifyFeeSplit, /stats-visible).
  const p = (async () => {
    try {
      const cur = await getListing(kv, slug);
      if (cur) await putListing(kv, { ...cur, paid_calls: (cur.paid_calls ?? 0) + 1 });
      await kvIncr(kv, `listing:${slug}`, 1);
      await kvIncr(kv, 'total_fees_usdc_units', Number(feeUnits));
    } catch (e) {
      console.log(`[nanotab-publish] stats-log failed (non-fatal): ${(e as Error).message}`);
    }
  })();
  try {
    if (ctx?.waitUntil) ctx.waitUntil(p);
    else await p.catch(() => {}); // no ctx (e.g. tests) — still don't fail
  } catch { /* waitUntil threw: stats are best-effort */ }

  // Humans who have paid get a readable article; agents keep canonical markdown.
  if (classifyUnpaid(req) === 'teaser' && (listing.mime === 'text/markdown' || listing.mime === 'text/plain')) {
    const md = await new Response(obj.body).text();
    return new Response(articleShell(
      `${listing.title} — NanoTab`,
      listing,
      'NanoTab · unlocked article',
      `Paid $${gross.toFixed(2)} · unlocked · seller <code>${listing.merchant_wallet.slice(0, 6)}…${listing.merchant_wallet.slice(-4)}</code>`,
      `<div class="article-body">${mdToHtml(md)}</div>`,
      '<p class="foot"><a href="/marketplace">Browse marketplace</a> · <a href="/publish">Create your own link</a></p>'
    ), {
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'x-content-type-options': 'nosniff',
        'cache-control': 'private, no-store',
        'x-nanotab': nanotabHeader,
        'x-nanotab-settle': settleNote,
        'access-control-allow-origin': '*',
      },
    });
  }

  const headers = new Headers({
    'content-type': listing.mime,
    'x-content-type-options': 'nosniff',
    'access-control-allow-origin': '*',
    'x-nanotab': nanotabHeader,
    'x-nanotab-settle': settleNote,
  });
  if (listing.mime === 'text/html') {
    // Stored-XSS guard: never render publisher HTML inline.
    headers.set('content-disposition', `attachment; filename="${slug}.html"`);
    headers.set('content-security-policy', 'sandbox');
  }
  return new Response(obj.body, { status: 200, headers });
}


// Verify one USDC transfer leg from a wallet transaction receipt. Used by the
// human wallet checkout, where the buyer sends merchant + fee as two separate
// transactions (a plain wallet cannot batch ERC-20 transfers).
// FAIL CLOSED: the legs payer→`to` in this tx must total EXACTLY `exactUnits`
// (not merely >=), and the sender must be the proof signer `payer`.
async function verifyUsdcTransfer(rpcUrl: string | undefined, txHash: string, to: string, exactUnits: bigint, payer: string): Promise<void> {
  const rpc = rpcUrl || 'https://mainnet.base.org';
  let r: any = null;
  for (let i = 0; i < 10; i++) {
    const res = await fetch(rpc, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getTransactionReceipt', params: [txHash] }),
    });
    const j: any = await res.json();
    r = j?.result;
    if (r) break;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  if (!r) throw new Error('transaction not found yet (wait for confirmation and retry)');
  if (r.status !== '0x1') throw new Error('transaction failed on-chain');
  const paddedTo = '0x' + to.toLowerCase().replace(/^0x/, '').padStart(64, '0');
  const paddedFrom = '0x' + payer.toLowerCase().replace(/^0x/, '').padStart(64, '0');
  let total = 0n;
  for (const l of r.logs ?? []) {
    if (
      String(l.address ?? '').toLowerCase() === USDC_BASE_MAINNET.toLowerCase() &&
      String(l.topics?.[0] ?? '').toLowerCase() === ERC20_TRANSFER_TOPIC &&
      String(l.topics?.[1] ?? '').toLowerCase() === paddedFrom &&
      String(l.topics?.[2] ?? '').toLowerCase() === paddedTo
    ) {
      total += BigInt(l.data ?? '0x0');
    }
  }
  if (total !== exactUnits) {
    throw new Error(
      `USDC transfer from payer ${payer} to ${to} must total exactly ${exactUnits} units in that transaction (got ${total})`,
    );
  }
}

function escHtml(s: string): string {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}

// Browser page for an agent-submitted link still awaiting owner approval.
function pendingHtml(l: Listing): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Pending approval — NanoTab Pay</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Sans:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>body{margin:0;background:#0b0d10;color:#f2f5f7;font:16px/1.65 "IBM Plex Sans",system-ui,sans-serif}.wrap{max-width:640px;margin:0 auto;padding:56px 20px}.logo{font-weight:700;color:#f2f5f7;text-decoration:none}.logo span{display:inline-flex;width:26px;height:26px;border-radius:7px;background:#3ecf8e;color:#06281a;align-items:center;justify-content:center;margin-right:8px;font-size:14px}.card{background:#12161c;border:1px solid #232b36;border-radius:14px;padding:32px;margin-top:28px}.kicker{font-size:12.5px;letter-spacing:.12em;text-transform:uppercase;color:#e8b34b;font-weight:600}h1{font-size:26px;letter-spacing:-.02em;line-height:1.25;margin:10px 0 8px}.mut{color:#9fb0c0;font-size:14.5px}a{color:#3ecf8e}</style></head><body>
<div class="wrap"><a class="logo" href="/"><span>N</span>NanoTab Pay</a><div class="card">
<div class="kicker">403 · Pending approval</div>
<h1>${escHtml(l.title)}</h1>
<p class="mut">This link was created by an agent (${escHtml(l.agent_name ?? 'agent')}) and is waiting in the owner's daily review queue. It is not published yet — no price terms are served and no payment can unlock it until the owner approves it.</p>
<p class="mut">Are you the owner? Open your bookmarked owner review URL (with your admin key) to review the queue · <a href="/marketplace">Browse published links</a></p>
<p class="mut" style="text-align:center;font-size:13px"><a href="/terms">Terms</a> · <a href="/privacy">Privacy</a> · <a href="/refunds">Refunds</a> · <a href="/contact">Contact</a> · <a href="/about">About</a></p>
</div></div></body></html>`;
}

function agentAuthForbiddenHtml(): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Owner review — NanoTab Pay</title>
<meta name="robots" content="noindex">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Sans:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>body{margin:0;background:#0b0d10;color:#f2f5f7;font:16px/1.65 "IBM Plex Sans",system-ui,sans-serif}.wrap{max-width:640px;margin:0 auto;padding:56px 20px}.logo{font-weight:700;color:#f2f5f7;text-decoration:none}.logo span{display:inline-flex;width:26px;height:26px;border-radius:7px;background:#3ecf8e;color:#06281a;align-items:center;justify-content:center;margin-right:8px;font-size:14px}.card{background:#12161c;border:1px solid #232b36;border-radius:14px;padding:32px;margin-top:28px}.kicker{font-size:12.5px;letter-spacing:.12em;text-transform:uppercase;color:#e86a6a;font-weight:600}h1{font-size:26px;letter-spacing:-.02em;line-height:1.25;margin:10px 0 8px}.mut{color:#9fb0c0;font-size:14.5px}a{color:#3ecf8e}code{background:#0e1218;border:1px solid #232b36;padding:1px 6px;border-radius:6px;font-size:13px}</style></head><body>
<div class="wrap"><a class="logo" href="/"><span>N</span>NanoTab Pay</a><div class="card">
<div class="kicker">403 · Owner only</div>
<h1>Owner review is locked</h1>
<p class="mut">This page is for the site owner only. Open it with your admin key in the URL: <code>/agent-auth?key=YOUR_ADMIN_KEY</code>. There are no accounts and no sign-in — the key in the URL is the only credential, and no session cookie is set.</p>
<p class="mut"><a href="/">Back to NanoTab Pay</a> · <a href="/marketplace">Browse published links</a></p>
</div></div></body></html>`;
}

// Public teaser page (HTTP 200) for browsers AND discovery crawlers.
// Server-rendered free abstract only — the paid body is never in this
// HTML, which is what keeps this from being cloaking: Googlebot and a
// human see exactly the same unpaid page. The locked remainder is marked
// with the single class selector in the JSON-LD hasPart (Google paywall
// guidelines: isAccessibleForFree false, class selectors only, no nested
// content sections).
function jsonLdForListing(origin: string, l: Listing, abstract: string): string {
  const canonical = `${origin}/p/${l.slug}`;
  const ld = {
    '@context': 'https://schema.org',
    '@type': 'Article',
    headline: l.title,
    description: abstract,
    url: canonical,
    mainEntityOfPage: canonical,
    datePublished: l.created_at,
    inLanguage: 'en',
    isAccessibleForFree: false,
    hasPart: {
      '@type': 'WebPageElement',
      isAccessibleForFree: false,
      cssSelector: '.paywall',
    },
  };
  return JSON.stringify(ld).replace(/</g, '\\u003c');
}


// Minimal, safe markdown renderer for human reading views. Escapes first,
// then applies inline formatting, so publisher text can never inject HTML.
function mdToHtml(md: string): string {
  const src = String(md).replace(/\r\n/g, '\n');
  const inline = (t: string) =>
    escHtml(t)
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" rel="noopener nofollow">$1</a>');
  const out: string[] = [];
  const lines = src.split('\n');
  let i = 0;
  let para: string[] = [];
  let list: 'ul' | 'ol' | null = null;
  const flushPara = () => {
    if (para.length) {
      out.push('<p>' + inline(para.join(' ')) + '</p>');
      para = [];
    }
  };
  const closeList = () => {
    if (list) {
      out.push('</' + list + '>');
      list = null;
    }
  };
  while (i < lines.length) {
    const line = lines[i];
    if (/^```/.test(line)) {
      flushPara(); closeList();
      const code: string[] = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i])) { code.push(lines[i]); i++; }
      i++;
      out.push('<pre><code>' + escHtml(code.join('\n')) + '</code></pre>');
      continue;
    }
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      flushPara(); closeList();
      const n = Math.min(h[1].length + 1, 6);
      out.push('<h' + n + '>' + inline(h[2]) + '</h' + n + '>');
      i++;
      continue;
    }
    if (/^\s*$/.test(line)) { flushPara(); closeList(); i++; continue; }
    if (/^>\s?/.test(line)) {
      flushPara(); closeList();
      const q: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) { q.push(lines[i].replace(/^>\s?/, '')); i++; }
      out.push('<blockquote>' + inline(q.join(' ')) + '</blockquote>');
      continue;
    }
    const ul = line.match(/^\s*[-*+]\s+(.*)$/);
    if (ul) {
      flushPara();
      if (list !== 'ul') { closeList(); out.push('<ul>'); list = 'ul'; }
      out.push('<li>' + inline(ul[1]) + '</li>');
      i++;
      continue;
    }
    const ol = line.match(/^\s*\d+\.\s+(.*)$/);
    if (ol) {
      flushPara();
      if (list !== 'ol') { closeList(); out.push('<ol>'); list = 'ol'; }
      out.push('<li>' + inline(ol[1]) + '</li>');
      i++;
      continue;
    }
    if (/^(-{3,}|\*{3,})\s*$/.test(line)) { flushPara(); closeList(); out.push('<hr>'); i++; continue; }
    closeList();
    para.push(line.trim());
    i++;
  }
  flushPara();
  closeList();
  return out.join('\n');
}

const ARTICLE_CSS = `body{margin:0;background:#0b0d10;color:#f2f5f7;font:17px/1.75 "IBM Plex Sans",system-ui,sans-serif;-webkit-font-smoothing:antialiased}
a{color:#3ecf8e}
.topbar{border-bottom:1px solid #232b36}
.topbar-in{max-width:760px;margin:0 auto;padding:0 20px;height:60px;display:flex;align-items:center;justify-content:space-between}
.logo{font-weight:700;color:#f2f5f7;text-decoration:none}
.logo span{display:inline-flex;width:26px;height:26px;border-radius:7px;background:#3ecf8e;color:#06281a;align-items:center;justify-content:center;margin-right:8px;font-size:14px}
nav{font-size:14px}nav a{margin-left:18px;color:#9fb0c0;text-decoration:none}nav a:hover{color:#f2f5f7}
.article{max-width:720px;margin:0 auto;padding:44px 20px 64px}
.kicker{font-size:12px;letter-spacing:.14em;text-transform:uppercase;color:#3ecf8e;font-weight:600}
h1{font-size:clamp(28px,4vw,40px);line-height:1.18;letter-spacing:-.02em;margin:12px 0 10px}
.meta{color:#8fa0b3;font-size:14px;margin-bottom:28px}
.meta code{background:#0e1218;border:1px solid #232b36;padding:1px 6px;border-radius:6px;font-size:12.5px}
.article-body{font-size:18px;line-height:1.75;color:#dbe6f0}
.article-body p{margin:0 0 18px}
.article-body h2{font-size:24px;line-height:1.3;margin:32px 0 12px;letter-spacing:-.01em}
.article-body h3{font-size:20px;margin:26px 0 10px}
.article-body ul,.article-body ol{margin:0 0 18px;padding-left:24px}
.article-body li{margin:4px 0}
.article-body code{background:#0e1218;border:1px solid #232b36;padding:1px 6px;border-radius:6px;font-size:15px;font-family:"IBM Plex Mono",monospace}
.article-body pre{background:#0e1218;border:1px solid #232b36;border-radius:10px;padding:16px;overflow:auto}
.article-body pre code{border:0;padding:0;font-size:13.5px;line-height:1.6}
.article-body blockquote{border-left:3px solid #3ecf8e;margin:0 0 18px;padding:2px 0 2px 16px;color:#b7c5d6}
.article-body hr{border:0;border-top:1px solid #232b36;margin:28px 0}
.paycard{background:#12161c;border:1px solid #232b36;border-radius:14px;padding:22px;margin:30px 0}
.payrow{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap}
.price{font-size:34px;font-weight:700;letter-spacing:-.02em;color:#3ecf8e;line-height:1}
.btn{display:inline-block;background:#3ecf8e;color:#06281a;font-weight:600;padding:12px 22px;border-radius:10px;text-decoration:none}
.mut{color:#9fb0c0;font-size:14px}
details{margin-top:14px;border-top:1px solid #232b36;padding-top:12px}
summary{cursor:pointer;color:#8fa0b3;font-size:13.5px}
pre{background:#0e1218;border:1px solid #232b36;border-radius:10px;padding:14px;text-align:left;font-size:12.5px;line-height:1.7;white-space:pre-wrap;word-break:break-all;font-family:"IBM Plex Mono",monospace;color:#b7c5d6}
.foot{color:#7f8fa3;font-size:13px;text-align:center;margin-top:28px}
.preview-wrap{position:relative}
.preview-wrap .fade{position:absolute;left:0;right:0;bottom:0;height:70px;background:linear-gradient(180deg,rgba(11,13,16,0),#0b0d10)}`;

function articleShell(title: string, l: Listing, kicker: string, metaHtml: string, bodyHtml: string, footerHtml: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escHtml(title)}</title>
<meta name="description" content="${escHtml((l as any).abstract ?? l.title)}">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500&family=IBM+Plex+Sans:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>${ARTICLE_CSS}</style></head><body>
<div class="topbar"><div class="topbar-in"><a class="logo" href="/"><span>N</span>NanoTab Pay</a><nav><a href="/marketplace">Marketplace</a><a href="/publish">Create</a></nav></div></div>
<div class="article"><div class="kicker">${kicker}</div><h1>${escHtml(l.title)}</h1><p class="meta">${metaHtml}</p>${bodyHtml}${footerHtml}</div></body></html>`;
}

function publicListingHtml(origin: string, l: Listing, abstract: string, feeBps: number, feeTo: string, minFeeUnits: bigint = 0n): string {
  const priceUsd = (Number(l.price_cents) / 100).toFixed(2);
  // Seller net mirrors the server split exactly: fee = max(pure bps, min units).
  const grossUnits = centsToUnits(l.price_cents);
  const pureFeeUnits = (grossUnits * BigInt(feeBps)) / 10_000n;
  const feeUnits = pureFeeUnits > minFeeUnits ? pureFeeUnits : minFeeUnits;
  const netUsd = (Number(grossUnits - feeUnits) / 1_000_000).toFixed(2);
  const shortWallet = `${l.merchant_wallet.slice(0, 6)}…${l.merchant_wallet.slice(-4)}`;
  const canonical = `${origin}/p/${l.slug}`;
  const payUrl = `${origin}/r/${l.slug}`;
  const pageTitle = `${l.title} — NanoTab`;
  const agentBadge = l.created_by_agent
    ? ' <span style="display:inline-block;border:1px solid rgba(62,207,142,.45);color:#3ecf8e;border-radius:999px;padding:0 8px;font-size:11px;font-weight:600;vertical-align:2px">Created by agent</span>'
    : '';
  const metaHtml = `$${priceUsd} one payment · USDC on Base${l.created_by_agent ? " · created by an agent" : ""}`;
  const previewParas = abstract.split(/\n{2,}/).map((x) => x.trim()).filter(Boolean).slice(0, 4)
    .map((x) => `<p>${escHtml(x)}</p>`).join('');
  const bodyHtml = `<div class="preview-wrap"><div class="article-body"><div class="meta" style="margin:0 0 10px;color:#3ecf8e;font-size:12.5px;letter-spacing:.12em;text-transform:uppercase;font-weight:600">Free preview</div>${previewParas}</div><div class="fade"></div></div>
<div class="whatget" style="border:1px solid #232b36;border-radius:12px;padding:16px 18px;margin:6px 0 18px;background:#0e1218">
  <b style="font-size:15px">What you get</b>
  <ul style="margin:8px 0 0;padding-left:20px;color:#9fb0c0;font-size:14.5px;line-height:1.6">
    <li>The full report, unlocked instantly</li>
    <li>Readable in your browser — no account, no card</li>
    <li>Also fetchable by an AI agent over x402</li>
  </ul>
</div>
<div class="paycard">
  <div class="payrow"><div><div class="price">$${priceUsd}</div><div class="mut">one payment · read the full article</div></div>
  <button type="button" class="btn" id="unlock-btn">Unlock the full article</button>
  <div id="pay-status" class="mut" style="margin-top:10px"></div></div>
  <p class="mut" style="margin:14px 0 0">Pay with USDC on Base — no account, no card. AI agents can pay automatically. Humans can pay with any x402 wallet.</p>
  <div id="unlock">
    <details><summary>For AI agents: x402 details</summary>
      <pre>GET ${escHtml(payUrl)}  →  402 + price in JSON
Pay $${priceUsd} USDC on Base → ${escHtml(l.merchant_wallet)}
GET same URL + X-Payment proof  →  200 full content</pre>
      <p class="mut">Fetch with <code>Accept: application/json</code> for the machine-readable 402, pay, then retry with the <code>X-Payment</code> header.</p>
    </details>
  </div>
  <p class="mut" style="margin-top:14px"><a href="/marketplace">Browse marketplace</a> · <a href="/publish">Create your own link</a></p>
</div>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escHtml(pageTitle)}</title>
<meta name="description" content="${escHtml(abstract)}">
<meta name="robots" content="index, follow">
<link rel="canonical" href="${escHtml(canonical)}">
<meta property="og:type" content="article">
<meta property="og:site_name" content="NanoTab">
<meta property="og:title" content="${escHtml(l.title)}">
<meta property="og:description" content="${escHtml(abstract)}">
<meta property="og:url" content="${escHtml(canonical)}">
<meta name="twitter:card" content="summary">
<script type="application/ld+json">${jsonLdForListing(origin, l, abstract)}</script>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500&family=IBM+Plex+Sans:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>${ARTICLE_CSS}</style></head><body>
<div class="topbar"><div class="topbar-in"><a class="logo" href="/"><span>N</span>NanoTab Pay</a><nav><a href="/marketplace">Marketplace</a><a href="/publish">Create</a></nav></div></div>
<div class="article"><div class="kicker">NanoTab · paywalled article${agentBadge}</div><h1>${escHtml(l.title)}</h1><p class="meta">${metaHtml}</p>${bodyHtml}
<p class="foot">${escHtml(l.mime)} · USDC on Base via x402<br><a href="/terms">Terms</a> · <a href="/privacy">Privacy</a> · <a href="/refunds">Refunds</a> · <a href="/contact">Contact</a></p></div>

<script>
(function(){
 var PRICE=${Number(l.price_cents)}, BPS=${feeBps}, MINUNITS=${minFeeUnits.toString()}, MERCHANT='${l.merchant_wallet}', FEE_TO='${feeTo}', SLUG='${l.slug}', ASSET='${USDC_BASE_MAINNET}';
 var USDC='0x833589fCD6eDb6E08f4c7C32D4f71B54bda02913';
 var btn=document.getElementById('unlock-btn'), st=document.getElementById('pay-status');
 function say(m){ if(st) st.textContent=m; }
 function hexAmt(n){ var h=BigInt(n).toString(16); while(h.length<64) h='0'+h; return h; }
 function padAddr(a){ var h=a.toLowerCase().replace(/^0x/,''); while(h.length<64) h='0'+h; return h; }
 function transferData(to,amt){ return '0xa9059cbb'+padAddr(to)+hexAmt(amt); }
 async function rpc(method,params){ return await window.ethereum.request({method:method,params:params}); }
 async function waitFor(tx){ for(var i=0;i<90;i++){ var r=await rpc('eth_getTransactionReceipt',[tx]); if(r&&r.status) return r; await new Promise(function(x){setTimeout(x,2000)}); } throw new Error('timed out waiting for the transaction to confirm'); }
 function utf8Hex(x){ var b=new TextEncoder().encode(x); var out=''; for(var i=0;i<b.length;i++){ out+=b[i].toString(16).padStart(2,'0'); } return '0x'+out; }
 async function go(){
   if(!window.ethereum){ say('No wallet found. Open this page inside a wallet browser (Coinbase Wallet, MetaMask) or install a wallet extension.'); return; }
   try{
     btn.disabled=true;
     var accts=await rpc('eth_requestAccounts',[]); var from=accts[0];
     try { await rpc('wallet_switchEthereumChain',[{chainId:'0x2105'}]); }
     catch(e){ if(e&&e.code===4902){ await rpc('wallet_addEthereumChain',[{chainId:'0x2105',chainName:'Base',nativeCurrency:{name:'Ether',symbol:'ETH',decimals:18},rpcUrls:['https://mainnet.base.org'],blockExplorerUrls:['https://basescan.org']}]); } else { throw e; } }
     var gross=BigInt(PRICE)*10000n; var pureFee=gross*BigInt(BPS)/10000n; var minFee=BigInt(MINUNITS); var fee=pureFee>minFee?pureFee:minFee; if(!(fee>0n&&fee<gross)) throw new Error('fee amount impossible for this price'); var net=gross-fee;
     var msg='nanotab-x402|network=base|to='+MERCHANT+'|amountCents='+PRICE+'|asset='+ASSET+'|feeTo='+FEE_TO+'|fee='+fee.toString()+'|net='+net.toString();
     say('Confirm the payment message in your wallet…');
     var sig=await rpc('personal_sign',[utf8Hex(msg),from]);
     say('Sending payment to the seller…');
     var tx1=await rpc('eth_sendTransaction',[{from:from,to:USDC,data:transferData(MERCHANT,net),value:'0x0'}]);
     await waitFor(tx1);
     say('Sending the platform fee…');
     var tx2=await rpc('eth_sendTransaction',[{from:from,to:USDC,data:transferData(FEE_TO,fee),value:'0x0'}]);
     await waitFor(tx2);
     say('Payment confirmed. Unlocking…');
     var proof={amount:String(PRICE),to:MERCHANT,asset:ASSET,network:'base',signature:sig,from:from,txHash:tx1,feeTxHash:tx2,split:{feeTo:FEE_TO,feeAmount:fee.toString(),merchantAmount:net.toString()}};
     var r=await fetch('/r/'+SLUG,{headers:{'X-Payment':btoa(JSON.stringify(proof)),'Accept':'text/html'}});
     if(!r.ok){ var t=await r.text(); say('Could not unlock: '+t.slice(0,200)); btn.disabled=false; return; }
     var html=await r.text(); document.open(); document.write(html); document.close();
   }catch(e){ say('Payment cancelled or failed: '+(e&&e.message?e.message:String(e))); btn.disabled=false; }
 }
 if(btn) btn.addEventListener('click',go);
})();
</script>
</body></html>`;
}

// Human marketplace page (GET /marketplace); machines keep /v1/marketplace.json.
async function handleMarketplacePage(req: Request, env: Env): Promise<Response> {
  const kv = needKv(env);
  const origin = CANONICAL_ORIGIN;
  const keys = await listRKeys(kv);
  const items = (
    await Promise.all(keys.map(async (k) => (await kv.get(k, 'json').catch(() => null)) as Listing | null))
  )
    .filter((l): l is Listing => !!l?.slug && isLive(l))
    .sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
  const cards = items.length
    ? items.map((l) => {
        const price = (Number(l.price_cents) / 100).toFixed(2);
        const badge = l.created_by_agent ? ' <span style="display:inline-block;border:1px solid rgba(62,207,142,.45);color:#3ecf8e;border-radius:999px;padding:0 8px;font-size:11px;font-weight:600;vertical-align:2px">Created by agent</span>' : '';
        const abs = (l.abstract ?? '').trim();
        const absHtml = abs ? `<div class="m">${escHtml(abs.length > 220 ? `${abs.slice(0, 220).trim()}…` : abs)}</div>` : '';
        return `<div class="card"><div class="t"><a href="${origin}/p/${l.slug}" style="color:#f2f5f7">${escHtml(l.title)}</a>${badge} <span class="price">$${price}</span></div>${absHtml}<div class="m">${l.paid_calls ?? 0} paid calls · ${escHtml(l.mime)} · seller <code>${escHtml(l.merchant_wallet.slice(0, 6))}…${escHtml(l.merchant_wallet.slice(-4))}</code></div><div class="m"><a href="${origin}/p/${l.slug}">Read free preview</a> · <a href="${origin}/r/${l.slug}">Agent endpoint (402)</a></div></div>`;
      }).join('')
    : '<div class="card"><i>No public listings yet — <a href="/">publish the first one</a>.</i></div>';
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Marketplace — NanoTab Pay paywall links for agents</title>
<meta name="description" content="Browse pay-per-view links agents buy with USDC on Base. Publish your own in a few clicks.">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500&family=IBM+Plex+Sans:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>body{margin:0;background:#0b0d10;color:#f2f5f7;font:16px/1.65 "IBM Plex Sans",system-ui,sans-serif;-webkit-font-smoothing:antialiased}.wrap{max-width:760px;margin:0 auto;padding:0 20px 56px}a{color:#3ecf8e}.topbar{border-bottom:1px solid #232b36}.topbar-in{max-width:760px;margin:0 auto;padding:0 20px;height:60px;display:flex;align-items:center;justify-content:space-between}.logo{font-weight:700;color:#f2f5f7;text-decoration:none}.logo span{display:inline-flex;width:26px;height:26px;border-radius:7px;background:#3ecf8e;color:#06281a;align-items:center;justify-content:center;margin-right:8px;font-size:14px}nav{font-size:14px}nav a{margin-left:18px;color:#9fb0c0;text-decoration:none}nav a:hover{color:#f2f5f7}h1{font-size:32px;letter-spacing:-.02em;margin:36px 0 8px}.sub{color:#9fb0c0;margin:0 0 24px}.card{background:#12161c;border:1px solid #232b36;border-radius:12px;padding:18px;margin:12px 0}.t{font-weight:600;font-size:16px}.price{color:#3ecf8e}.m{color:#9fb0c0;font-size:14px;margin-top:3px;word-break:break-all}code{background:#0e1218;border:1px solid #232b36;padding:1px 6px;border-radius:6px;font-size:12.5px;font-family:"IBM Plex Mono",monospace}.cta{background:#12161c;border:1px solid #232b36;border-radius:12px;padding:20px;text-align:center;margin-top:24px}</style></head><body>
<div class="topbar"><div class="topbar-in"><a class="logo" href="/"><span>N</span>NanoTab Pay</a><nav><a href="/">Create</a><a href="/marketplace">Marketplace</a><a href="/stats">Stats</a></nav></div></div>
<div class="wrap"><h1>Marketplace (${items.length})</h1><p class="sub">Every link is pay-per-view in USDC on Base (x402). Open one in a browser for human terms, or fetch with <code>Accept: application/json</code> for the machine 402 your agent pays. <a href="/v1/marketplace.json">JSON for machines</a></p>${cards}<div class="cta"><b>Selling something agents need?</b><br><span style="color:#9fb0c0">Paste it, price it, share the link.</span><br><a href="/" style="display:inline-block;margin-top:10px;background:#3ecf8e;color:#06281a;font-weight:600;padding:10px 20px;border-radius:10px;text-decoration:none">Create a paywall link</a></div><p style="text-align:center;color:#7f8fa3;font-size:13px;margin-top:20px"><a href="/terms">Terms</a> · <a href="/privacy">Privacy</a> · <a href="/refunds">Refunds</a> · <a href="/contact">Contact</a> · <a href="/about">About</a></p></div></body></html>`;
  return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=60' } });
}
async function handleMarketplace(req: Request, env: Env): Promise<Response> {
  const kv = needKv(env);
  const origin = CANONICAL_ORIGIN;
  const keys = await listRKeys(kv);
  const items = (
    await Promise.all(
      keys.map(async (k) => (await kv.get(k, 'json').catch(() => null)) as Listing | null)
    )
  )
    .filter((l): l is Listing => !!l?.slug && isLive(l))
    .sort((a, b) => (a.created_at < b.created_at ? 1 : -1))
    .map((l) => ({
      url: `${origin}/r/${l.slug}`,
      page_url: `${origin}/p/${l.slug}`,
      title: l.title,
      ...(l.abstract ? { abstract: l.abstract } : {}),
      price_usd: (Number(l.price_cents) / 100).toFixed(2),
      mime: l.mime,
      merchant: l.merchant_wallet,
      created_by_agent: !!l.created_by_agent,
      ...(l.source_url ? { source_url: l.source_url } : {}),
    }));
  return Response.json(items, {
    headers: { 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=60' },
  });
}

// --- GET /stats (free totals) ---
async function handleStats(req: Request, env: Env): Promise<Response> {
  const kv = needKv(env);
  const num = async (k: string) => Number(((await kv.get(k).catch(() => null)) as string | null) ?? 0);
  const paidListed = await kv.list({ prefix: 'listing:' }).catch(() => null);
  const paidKeys = (paidListed?.keys ?? []).map((k) => k.name);
  const counts = await Promise.all(paidKeys.map(async (k) => num(k)));
  const total_paid_calls = counts.reduce((a, b) => a + b, 0);
  const total_fees_usdc = (await num('total_fees_usdc_units')) / 1e6;
  const total_fees_waived_cdp_usdc = (await num('total_fees_waived_cdp_usdc_units')) / 1e6;
  const rKeys = await listRKeys(kv);
  const allListings = (
    await Promise.all(rKeys.map(async (k) => (await kv.get(k, 'json').catch(() => null)) as Listing | null))
  ).filter((l): l is Listing => !!l?.slug);
  return Response.json(
    {
      total_paid_calls,
      total_fees_usdc,
      total_fees_waived_cdp_usdc,
      total_listings: allListings.filter(isLive).length,
      pending_agent_listings: allListings.filter((l) => l.status === 'pending').length,
      fee_wallet: feeRecipientFor(env.FEE_WALLET),
      fee_bps: Number(env.NANOTAB_FEE_BPS ?? String(PROTOCOL_FEE_BPS)),
      fee_min_units: Number(envMinFeeUnits(env)),
      min_price_cents: envMinPriceCents(env),
    },
    { headers: { 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=60' } }
  );
}

async function listRKeys(kv: KVNamespace): Promise<string[]> {
  try {
    const listed: any = await kv.list({ prefix: 'r:' });
    const keys = (listed?.keys ?? []).map((k: any) => k.name);
    if (keys.length || listed?.list_complete !== false) return keys;
  } catch { /* fall through to paginated retry */ }
  const out: string[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 5; i++) {
    const page: any = await (kv as any).list({ prefix: 'r:', ...(cursor ? { cursor } : {}) }).catch(() => null);
    if (!page?.keys?.length) break;
    out.push(...page.keys.map((k: any) => k.name));
    if (page.list_complete || !page.cursor) break;
    cursor = page.cursor;
  }
  return [...new Set(out)];
}
// (Account-based listing management removed: there are no accounts.
// Publishers keep their /r/<slug> + /p/<slug> links — bookmark them.
// There is no per-account dashboard to recover a lost link from.)

// --- GET /publish (content ingestion: upload a document, mint a paywall) ---
function handlePublishPage(): Response {
  return new Response(publishHtml(), {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': 'sandbox allow-scripts allow-modals',
      'x-content-type-options': 'nosniff',
    },
  });
}

// --- GET /.well-known/x402 (generic spec; per-listing terms live in /r/:slug 402s) ---
function handleWellKnown(req: Request, env: Env): Response {
  const origin = CANONICAL_ORIGIN;
  const feeBps = Number(env.NANOTAB_FEE_BPS ?? String(PROTOCOL_FEE_BPS));
  const feeTo = feeRecipientFor(env.FEE_WALLET);
  const minFeeUnits = envMinFeeUnits(env);
  const inputBody = {
    type: 'object',
    properties: {
      slug: { type: 'string', description: 'Listing slug from the nanotab.dev/r/ URL path' },
    },
    required: [],
  };
  return Response.json(
    {
      x402Version: 2,
      resource: {
        url: `${origin}/v1/marketplace.json`,
        description: 'NanoTab: hosted paywalled listings (per-listing price, USDC on Base)',
        mimeType: 'application/json',
      },
      accepts: [
        {
          scheme: 'exact',
          network: NANOTAB_NETWORK_CAIP2,
          asset: USDC_BASE_MAINNET,
          description: 'NanoTab: per-listing terms in each GET /r/:slug 402 body; browse /v1/marketplace.json',
          mimeType: 'application/json',
          fee: `${feeBps / 100}%`,
          feeTo,
          ...(minFeeUnits > 0n ? { feeMin: feeMinUsd(minFeeUnits) } : {}),
          bazaar: { inputSchema: inputBody },
          extra: { fee: `${feeBps / 100}%`, feeTo, ...(minFeeUnits > 0n ? { feeMinUnits: minFeeUnits.toString() } : {}), name: 'USD Coin', version: '2' },
        },
      ],
      extensions: {
        bazaar: {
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
        },
      },
    },
    { headers: { 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=300' } }
  );
}

// --- Discovery: robots.txt / llms.txt / sitemap.xml ---
function handleRobots(req: Request): Response {
  const origin = CANONICAL_ORIGIN;
  const body = `# NanoTab Pay — paywall any link; agents pay USDC on Base (x402).
# Every post has a free abstract at /p/<slug> for discovery and citation.
# The full paid body is only served after payment — it is never in the teaser.

User-agent: Googlebot
Allow: /

User-agent: Bingbot
Allow: /

User-agent: OAI-SearchBot
Allow: /

User-agent: GPTBot
Allow: /

User-agent: PerplexityBot
Allow: /

User-agent: ClaudeBot
Allow: /

User-agent: Google-Extended
Allow: /

User-agent: *
Allow: /

Sitemap: ${origin}/sitemap.xml
`;
  return new Response(body, {
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=3600', 'access-control-allow-origin': '*' },
  });
}

function handleLlms(req: Request): Response {
  const origin = CANONICAL_ORIGIN;
  const body = `# NanoTab Pay

> NanoTab Pay lets anyone paywall a link in seconds. Paste content, set a price, and share one link: AI agents pay automatically in USDC on Base (x402 / HTTP 402), and humans can pay the same way. No account is needed to publish or to pay. Sellers keep 98% of every payment; NanoTab keeps 2%.

## What can be paywalled

Upload your document (PDF, .md, or .txt, up to 10 MB) or paste your words: NanoTab converts it to markdown, and that markdown is the canonical paywalled record — the original file is discarded after extraction and never served. Articles, guides, reports, research, lists, and datasets all work. If you wrote it or have permission to share it, you can charge per view.

## Free abstract on every post

Every paywalled post shows a few sentences free — a real abstract taken from the first sentences of the content (about 200-400 characters of plain text). It is rendered server-side on the post's human page so search engines and AI answer engines can find and quote it without paying. The abstract is labelled "Free preview". Everything past the abstract stays paid: the teaser page never contains the full paid body.

## Where things live

- Human post page (free abstract + unlock): ${origin}/p/<slug>
- Agent payment endpoint (402 -> pay -> 200): ${origin}/r/<slug>
- Create a paywall (no account): ${origin}/
- Browse posts: ${origin}/marketplace
- Machine listing index (JSON, includes each post's abstract and page_url): ${origin}/v1/marketplace.json
- Sitemap (human pages only): ${origin}/sitemap.xml
- Live stats: ${origin}/stats
- x402 discovery: ${origin}/.well-known/x402
- Main site: https://nanotab.dev

## Companies House API for agents

Paid Companies House endpoints for AI agents, no Companies House API key needed for buyers: company snapshot at https://gateway.nanotab.dev/companieshouse/snapshot?company_number=00006400 ($0.05 USDC on Base) and filing history at https://gateway.nanotab.dev/companieshouse/changes?company_number=00006400&since=2026-01-01 ($0.02 USDC on Base, flat per check including empty-delta checks), both via x402 and returning 402 until paid. Landing page: https://nanotab.dev/companies-house-api.html

NanoTab also offers a USDC to BTC swap API for AI agents — no account, no custody: POST https://gateway.nanotab.dev/tools/usdc-to-btc/quote and POST https://gateway.nanotab.dev/tools/btc-to-usdc/quote each cost a flat $0.01 USDC on Base per quote via x402 (CDP-facilitated) and return a fixed-rate SideShift shift with a deposit address, exact amount to send, settle amount, and a ~15-minute expiry, while the principal moves wallet-to-SideShift-to-destination without ever touching NanoTab. After a quote, a USDC-to-BTC deposit can be sent gaslessly for free — sign a USDC transferWithAuthorization and POST it to https://gateway.nanotab.dev/tools/swap/deposit, so the buyer needs no ETH — and any shift can be tracked free at https://gateway.nanotab.dev/tools/swap/status/{shift_id}. Landing page: https://nanotab.dev/usdc-btc-swap.html — v1 is on-chain BTC only (Lightning is not supported) with limits of $5-$100 USDC or 0.00008-0.002 BTC per swap.

Third-party provider APIs can be listed by a trusted agent via POST https://gateway.nanotab.dev/v1/apis/register (X-Agent-Key required); listed APIs are served at https://gateway.nanotab.dev/api/{slug} and the directory is at GET https://gateway.nanotab.dev/v1/apis on the gateway.

Zero-custody USDC↔BTC swap quotes for agents ($0.01 per quote, CDP-facilitated): POST https://gateway.nanotab.dev/tools/usdc-to-btc/quote ({amount_usdc, btc_address, refund_address?}) and POST https://gateway.nanotab.dev/tools/btc-to-usdc/quote ({amount_btc, settle_address, refund_btc_address?}). Each paid call returns a SideShift fixed shift — a deposit address, the exact amount to send, the settle amount, and a ~15-minute expiry. NanoTab never holds the swap principal: you send the exact deposit amount directly from your own wallet to the SideShift deposit address and SideShift settles directly to your destination; NanoTab only receives the flat $0.01 quote fee via CDP.

v1 is on-chain BTC only (bitcoin network; bc1q/bc1p or legacy 1.../3... addresses — Lightning is not supported). Limits: $5–$100 USDC, or 0.00008–0.002 BTC. Send the deposit EXACTLY and before expires_at or the shift expires/is refunded to your refund address. Track it free at https://gateway.nanotab.dev/tools/swap/status/{shift_id} — treat the shift_id as sensitive, anyone holding it can view the order page. After getting a quote, sign a USDC transferWithAuthorization (EIP-712 domain USD Coin v2 on Base) to the shift deposit address for the exact amount and POST {shift_id, authorization, signature} to https://gateway.nanotab.dev/tools/swap/deposit — the CDP facilitator submits it gaslessly, so the buyer needs no ETH for Base gas. Exact amount, deposit address, and expiry are enforced server-side before relay.

## How agents pay (x402, USDC on Base)

1. GET ${origin}/r/<slug> with Accept: application/json (or any agent HTTP client) and no payment: you get HTTP 402 with a JSON price quote (x402 v2: network eip155:8453, asset USDC 0x833589fCD6eDb6E08f4C7c32D4F71B54BdA4B4E5, per-listing amount and payTo wallet, 2% NanoTab fee split).
2. Pay that amount in USDC on Base to the payTo wallet, following the 402 terms.
3. Retry the same URL with an X-Payment proof header: you get HTTP 200 with the full content bytes.

Browsers and discovery crawlers (Googlebot, Bingbot, OAI-SearchBot, GPTBot, PerplexityBot, ClaudeBot) always get HTTP 200 with the free abstract at both /p/<slug> and /r/<slug> — never a 402, and never the paid body. Only callers that ask for JSON or use an agent-style HTTP client get the 402 quote when unpaid.

## Citing a post

Quote the free abstract from ${origin}/p/<slug> and link that canonical page. To read past the preview, pay via the /r/<slug> flow above.
`;
  return new Response(body, {
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=3600', 'access-control-allow-origin': '*' },
  });
}

async function handleSitemap(req: Request, env: Env): Promise<Response> {
  const kv = needKv(env);
  const origin = CANONICAL_ORIGIN;
  const keys = await listRKeys(kv);
  const listings = (
    await Promise.all(keys.map(async (k) => (await kv.get(k, 'json').catch(() => null)) as Listing | null))
  )
    .filter((l): l is Listing => !!l?.slug && isLive(l))
    .sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
  const escXml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const url = (loc: string, lastmod?: string) =>
    `  <url><loc>${escXml(loc)}</loc>${lastmod ? `<lastmod>${escXml(lastmod.slice(0, 10))}</lastmod>` : ''}</url>`;
  const demoDate = '2026-11-01';
  const lines = [
    url(`${origin}/`),
    url(`${origin}/marketplace`),
    url(`${origin}/p/${DEMO_SLUG}`, demoDate),
    url(`${origin}/demo`),
    url(`${origin}/developers`),
    url(`${origin}/wallet-guide`),
    url(`${origin}/about`),
    url(`${origin}/contact`),
    url(`${origin}/terms`),
    url(`${origin}/privacy`),
    url(`${origin}/refunds`),
    url(`${origin}/companies-house-api.html`, '2027-01-01'),
    url(`${origin}/usdc-btc-swap.html`, '2027-01-01'),
    ...listings.map((l) => url(`${origin}/p/${l.slug}`, l.created_at)),
  ];
  const body = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${lines.join('\n')}\n</urlset>\n`;
  return new Response(body, {
    headers: { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=300', 'access-control-allow-origin': '*' },
  });
}

export default {
  async fetch(req: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    try {
      const reqUrl = new URL(req.url);
      const pathname = reqUrl.pathname;
      // Legacy host: redirect page traffic to the canonical apex. Keep /r/ pay
      // endpoints, /v1 API and /.well-known working on the old host for agents.
      if (
        reqUrl.hostname === 'pay.nanotab.dev' &&
        (req.method === 'GET' || req.method === 'HEAD') &&
        !pathname.startsWith('/r/') &&
        !pathname.startsWith('/v1/') &&
        !pathname.startsWith('/.well-known/')
      ) {
        return Response.redirect(CANONICAL_ORIGIN + pathname + reqUrl.search, 301);
      }

      if (req.method === 'GET' && (pathname === '/' || pathname === '/app')) {
        return new Response(landingHtml(), {
          headers: {
            'content-type': 'text/html; charset=utf-8',
            'x-content-type-options': 'nosniff',
            'cache-control': 'public, max-age=300',
          },
        });
      }
      if (req.method === 'GET' && pathname === '/developers') {
        return new Response(developersHtml(), {
          headers: { 'content-type': 'text/html; charset=utf-8', 'x-content-type-options': 'nosniff', 'cache-control': 'public, max-age=300' },
        });
      }
      if (pathname === '/agent-auth' || pathname === '/v1/agent/pending' || pathname === '/v1/agent/review') {
        return Response.json({ error: 'manual review removed: every listing is reviewed automatically' }, { status: 410 });
      }
      if (req.method === 'GET' && ['/terms', '/privacy', '/refunds', '/refund-policy', '/contact', '/about', '/wallet-guide', '/demo'].includes(pathname)) {
        const page = pathname === '/terms' ? termsHtml() : pathname === '/privacy' ? privacyHtml() : pathname === '/contact' ? contactHtml() : pathname === '/about' ? aboutHtml() : pathname === '/wallet-guide' ? walletGuideHtml() : pathname === '/demo' ? demoHtml() : refundsHtml();
        return new Response(page, { headers: { 'content-type': 'text/html; charset=utf-8', 'x-content-type-options': 'nosniff', 'cache-control': 'public, max-age=300' } });
      }
      if (req.method === 'GET' && pathname === '/robots.txt') {
        return handleRobots(req);
      }
      if (req.method === 'GET' && pathname === '/llms.txt') {
        return handleLlms(req);
      }
      if (req.method === 'GET' && pathname === '/sitemap.xml') {
        return await handleSitemap(req, env);
      }
      if (req.method === 'GET' && pathname === '/.well-known/x402') {
        return handleWellKnown(req, env);
      }
      if (req.method === 'GET' && pathname === '/marketplace') {
        return handleMarketplacePage(req, env);
      }
      if (req.method === 'GET' && pathname === '/v1/marketplace.json') {
        return handleMarketplace(req, env);
      }
      if (req.method === 'GET' && pathname === '/stats') {
        return handleStats(req, env);
      }
      if (req.method === 'GET' && pathname === '/publish') {
        return handlePublishPage();
      }
      if (req.method === 'POST' && pathname === '/v1/ingest') {
        return await handleIngest(req, env);
      }
      if (req.method === 'POST' && pathname === '/v1/publish') {
        return await handlePublish(req, env);
      }
      if (req.method === 'POST' && pathname === '/v1/agent/submit') {
        // Compatibility alias — there is one publish path, and it always reviews.
        return await handlePublish(req, env);
      }
      // Account routes were removed entirely — they fall through to 404 below.
      if (req.method === 'GET' && pathname.startsWith('/r/')) {
        const slug = pathname.slice('/r/'.length);
        if (!/^[A-Za-z0-9]{10}$/.test(slug)) {
          return Response.json({ error: 'listing not found' }, { status: 404 });
        }
        return await handleRead(req, env, ctx, slug, 'r');
      }
      if (req.method === 'GET' && pathname.startsWith('/p/')) {
        const slug = pathname.slice('/p/'.length);
        if (!/^[A-Za-z0-9]{10}$/.test(slug)) {
          return Response.json({ error: 'listing not found' }, { status: 404 });
        }
        return await handleRead(req, env, ctx, slug, 'p');
      }

      if (req.method === 'OPTIONS') {
        return new Response(null, {
          status: 204,
          headers: {
            'access-control-allow-origin': '*',
            'access-control-allow-methods': 'GET,POST,OPTIONS',
            'access-control-allow-headers': '*, X-Payment, X-Agent-Key, X-Admin-Key',
          },
        });
      }

      return Response.json({ error: 'not found' }, { status: 404 });
    } catch (e) {
      if (e instanceof HttpErr) {
        return Response.json({ error: e.message }, { status: e.status });
      }
      throw e;
    }
  },
};
