import type { Request, Response, NextFunction } from 'express';

export const NANOTAB_FEE_BPS = 10; // 0.1% self-host tier, non-optional
/** Hardcoded NanoTab protocol fee recipient — self-hosted clones pay Hector. */
export const NANOTAB_PROTOCOL_WALLET = '0xc47b6d6a4137373ab169aeeedb95971d4939ef0b';
export const PROTOCOL_FEE_BPS = 10; // 0.1% self-host tier, non-optional
export const USDC_BASE = '0x833589fCD6eDb6E08f4C7c32D4F71B54bda02913';
export const NETWORK = 'base';
/** USDC base units (6 decimals) of the protocol fee on a gross-in-cents amount. */
export function protocolFeeUnits(amountCents: string): bigint {
  const gross = BigInt(amountCents) * 10n ** 4n;
  return (gross * BigInt(PROTOCOL_FEE_BPS)) / 10_000n;
}

export interface ChargeOptions {
  /** Price in USD, e.g. 0.02 = $0.02/call. */
  price: number;
  /** Merchant wallet receiving settlement (minus fee). */
  wallet: string;
  network?: string;
  asset?: string;
  /** Base JSON-RPC URL for receipt verification (default https://mainnet.base.org). */
  rpcUrl?: string;
  /** Protocol fee recipient (default NANOTAB_PROTOCOL_WALLET). */
  feeWallet?: string;
  /** Public base URL for the 402 resource field, e.g. 'https://nanotab.dev/saveshare'.
   *  Needed behind a reverse proxy that strips a path prefix — otherwise the
   *  resource would show the internal http://127.0.0.1:port/... URL. */
  baseUrl?: string;
}

export interface PaymentProof {
  amount: string;
  to: string;
  asset: string;
  network?: string;
  signature: string;
  from?: string;
  /** On-chain merchant-transfer tx (buyer UserOp tx, or first of two wallet transfers). REQUIRED. */
  txHash?: string;
  /** Separate on-chain fee-transfer tx (two-transfer wallet path). */
  feeTxHash?: string;
  /** ERC-4337 UserOp hash when the buyer settled via a bundler (informational). */
  userOpHash?: string;
  /** Atomic split legs committed by the payer (USDC base units). */
  split?: { feeTo: string; feeAmount: string; merchantAmount: string };
}

export function usdToCents(usd: number): string {
  return String(Math.round(usd * 100));
}

/** Structural verification ONLY: well-formed X-Payment, right merchant, sufficient
 *  amount, USDC-on-Base asset. This alone does NOT prove payment — nanotabCharge
 *  additionally requires a verified on-chain receipt (see below). */
export function verifyMockPayment(header: string, expected: { to: string; amountCents: string }): PaymentProof {
  let proof: PaymentProof;
  try {
    proof = JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
  } catch {
    throw new Error('malformed X-Payment header');
  }
  if (!proof.amount || !proof.to || !proof.asset || !proof.signature) {
    throw new Error('malformed X-Payment proof (need amount, to, asset, signature)');
  }
  if (proof.to.toLowerCase() !== expected.to.toLowerCase()) throw new Error('payment to wrong merchant');
  if (BigInt(proof.amount) < BigInt(expected.amountCents)) throw new Error('payment amount too low');
  if (proof.asset.toLowerCase() !== USDC_BASE.toLowerCase() && proof.asset !== 'USDC')
    throw new Error('unsupported asset (need USDC on Base)');
  if (proof.network && proof.network !== 'base') throw new Error('wrong network (need base)');
  return proof;
}

const ERC20_TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const WALLET_RE = /^0x[0-9a-fA-F]{40}$/;

/** ASCII-safe JSON for header values (ByteString): escape non-ASCII as \uXXXX. */
function headerJson(v: unknown): string {
  return JSON.stringify(v).replace(/[\u0080-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

function padTopic(addr: string): string {
  return '0x' + addr.toLowerCase().replace(/^0x/, '').padStart(64, '0');
}

/** Sum USDC Transfer logs payer→`to` in one receipt; sender must be the payer. */
function legTotal(receipt: any, payer: string, to: string): bigint {
  const fromTopic = padTopic(payer);
  const toTopic = padTopic(to);
  let total = 0n;
  for (const l of receipt?.logs ?? []) {
    if (
      String(l.address ?? '').toLowerCase() === USDC_BASE.toLowerCase() &&
      String(l.topics?.[0] ?? '').toLowerCase() === ERC20_TRANSFER_TOPIC &&
      String(l.topics?.[1] ?? '').toLowerCase() === fromTopic &&
      String(l.topics?.[2] ?? '').toLowerCase() === toTopic
    ) {
      total += BigInt(l.data ?? '0x0');
    }
  }
  return total;
}

async function fetchReceipt(rpcUrl: string, txHash: string): Promise<any> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) throw new Error('invalid txHash format');
  let receipt: any = null;
  for (let i = 0; i < 5; i++) {
    const res = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getTransactionReceipt', params: [txHash] }),
    });
    const j: any = await res.json().catch(() => null);
    receipt = j?.result ?? null;
    if (receipt) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  if (!receipt) throw new Error('transaction not found yet (wait for confirmation and retry)');
  if (receipt.status !== '0x1') throw new Error('transaction failed on-chain');
  return receipt;
}

/**
 * FAIL-CLOSED on-chain settlement check (10bps self-host split):
 *  - two-tx path: txHash totals exactly net payer→merchant AND feeTxHash
 *    totals exactly fee payer→feeWallet;
 *  - single-tx path (buyer UserOp): one receipt contains BOTH exact legs
 *    from the payer (combined gross when merchant == feeWallet).
 * Sender of every leg must equal proof.from.
 */
async function verifyOnchainSettlement(
  rpcUrl: string,
  proof: PaymentProof,
  expected: { merchant: string; feeWallet: string; amountCents: string },
): Promise<void> {
  if (!proof.from || !WALLET_RE.test(proof.from)) throw new Error('payment proof missing payer (from)');
  if (!proof.txHash) {
    throw new Error(
      'settlement_required: submit the on-chain USDC transfer(s) first, then retry with txHash ' +
        '(and feeTxHash for the two-transfer path); signed-only proofs no longer unlock content',
    );
  }
  const grossUnits = BigInt(expected.amountCents) * 10n ** 4n;
  const feeUnits = protocolFeeUnits(expected.amountCents);
  const netUnits = grossUnits - feeUnits;
  if (proof.split) {
    if (
      proof.split.feeTo.toLowerCase() !== expected.feeWallet.toLowerCase() ||
      BigInt(proof.split.feeAmount) !== feeUnits ||
      BigInt(proof.split.merchantAmount) !== netUnits
    ) {
      throw new Error(`fee split mismatch (need fee ${feeUnits} → ${expected.feeWallet}, net ${netUnits} → ${expected.merchant})`);
    }
  }
  const receipt = await fetchReceipt(rpcUrl, proof.txHash);
  if (proof.feeTxHash) {
    const feeReceipt = await fetchReceipt(rpcUrl, proof.feeTxHash);
    const net = legTotal(receipt, proof.from, expected.merchant);
    if (net !== netUnits) {
      throw new Error(`merchant leg must total exactly ${netUnits} units from payer ${proof.from} (got ${net})`);
    }
    const fee = legTotal(feeReceipt, proof.from, expected.feeWallet);
    if (fee !== feeUnits) {
      throw new Error(`fee leg must total exactly ${feeUnits} units from payer ${proof.from} (got ${fee})`);
    }
    return;
  }
  if (expected.merchant.toLowerCase() === expected.feeWallet.toLowerCase()) {
    const total = legTotal(receipt, proof.from, expected.merchant);
    if (total !== grossUnits) {
      throw new Error(`combined leg to merchant/fee wallet must total exactly ${grossUnits} units from payer ${proof.from} (got ${total})`);
    }
    return;
  }
  const net = legTotal(receipt, proof.from, expected.merchant);
  const fee = legTotal(receipt, proof.from, expected.feeWallet);
  if (net !== netUnits || fee !== feeUnits) {
    throw new Error(
      `tx must contain exact split legs from payer ${proof.from} (need net ${netUnits} → merchant + fee ${feeUnits} → fee wallet; got net ${net}, fee ${fee})`,
    );
  }
}

/**
 * nanotabCharge({ price, wallet }) — Express middleware. FAIL CLOSED:
 * No X-Payment header → 402 with x402 payment spec (+ Payment-Required header).
 * With header → structural verify + on-chain receipt verification of the
 * exact 10bps split legs from proof.from; only then call next().
 * (No EIP-191 recovery here: the receipt legs themselves prove proof.from paid.)
 */
export function nanotabCharge(opts: ChargeOptions) {
  const network = opts.network ?? NETWORK;
  const asset = opts.asset ?? USDC_BASE;
  const amountCents = usdToCents(opts.price);
  const rpcUrl = opts.rpcUrl ?? 'https://mainnet.base.org';
  const feeWallet = opts.feeWallet ?? NANOTAB_PROTOCOL_WALLET;
  // In-process replay registry (per nanotabCharge instance): one verified tx
  // unlocks one call. FIFO-evicted at ~10k entries. NOTE: cleared on process
  // restart — durable multi-instance deployments need an external store.
  const settledTxs = new Set<string>();
  const SETTLED_CAP = 10_000;
  const burnTx = (key: string) => {
    settledTxs.add(key.toLowerCase());
    while (settledTxs.size > SETTLED_CAP) {
      const oldest = settledTxs.values().next().value;
      if (oldest === undefined) break;
      settledTxs.delete(oldest);
    }
  };

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const header = req.header('X-Payment');
    // Public resource URL: explicit baseUrl wins; else respect proxy headers
    // (requires app.set('trust proxy') or a proxy that sets X-Forwarded-*).
    const proto = (req.get('x-forwarded-proto') || req.protocol || 'http').split(',')[0].trim();
    const host = (req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim();
    const resource = opts.baseUrl
      ? opts.baseUrl.replace(/\/$/, '') + req.originalUrl
      : `${proto}://${host}${req.originalUrl}`;

    if (!header) {
      const body = {
        x402Version: 1,
        accepts: [
          {
            scheme: 'exact',
            network,
            maxAmountRequired: amountCents,
            resource,
            payTo: opts.wallet,
            asset,
            fee: '0.1%',
            extra: { name: 'USD Coin', version: '2' },
          },
        ],
      };
      res.setHeader('Payment-Required', headerJson(body));
      res.status(402).json(body);
      return;
    }

    let proof: PaymentProof;
    try {
      proof = verifyMockPayment(header, { to: opts.wallet, amountCents });
      await verifyOnchainSettlement(rpcUrl, proof, { merchant: opts.wallet, feeWallet, amountCents });
      // Replay check AFTER receipt verify: any already-burned settlement hash → 402.
      const keys = [proof.txHash, proof.feeTxHash, proof.userOpHash].filter((k): k is string => !!k).map((k) => k.toLowerCase());
      const replayed = keys.find((k) => settledTxs.has(k));
      if (replayed) {
        const err = new Error(`already_settled: transaction ${replayed} already unlocked a call (one payment = one call)`);
        res.setHeader('Payment-Required', headerJson({ error: err.message, code: 'already_settled' }));
        res.status(402).json({ error: err.message, code: 'already_settled' });
        return;
      }
      for (const k of keys) burnTx(k);
    } catch (e) {
      const err = e as Error;
      const body = {
        error: err.message,
        ...(err.message.startsWith('settlement_required') ? { code: 'settlement_required' } : {}),
      };
      res.setHeader('Payment-Required', headerJson(body));
      res.status(402).json(body);
      return;
    }

    // Settlement verified on-chain: log the split and serve.
    const gross = Number(amountCents) / 100;
    const fee = (gross * NANOTAB_FEE_BPS) / 10_000;
    console.log(
      `[nanotab] settled $${gross.toFixed(2)} → ${opts.wallet} (fee 0.1% $${fee.toFixed(4)}, net $${(gross - fee).toFixed(4)}) [on-chain verified tx ${proof.txHash}]`
    );
    next();
  };
}
