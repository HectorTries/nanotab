# @nanotab/merchant

Express middleware for x402-style 402 charges. **Base mainnet, USDC `0x833589fCD6eDb6E08f4C7c32D4F71B54bda02913`.**

```ts
import express from 'express';
import { nanotabCharge } from '@nanotab/merchant';

const app = express();
app.get('/keyword/:term', nanotabCharge({ price: 0.02, wallet: '0xMERCHANT' }), (req, res) => {
  res.json({ term: req.params.term });
});
```

## 402 schema

`{ x402Version: 1, accepts: [{ scheme: 'exact', network: 'base', maxAmountRequired: '<cents>', resource, payTo, asset: USDC_BASE, fee: '0.1%' }] }`

## Verification

Structural: well-formed header, `to` == merchant (case-insensitive), `amount` ≥ price (BigInt compare), asset == USDC-on-Base, network == `base` when present — **plus fail-closed on-chain verification**: the proof must carry `txHash` (single-tx UserOp carrying both split legs, or the merchant leg of the two-transfer path) and/or `feeTxHash` (fee leg), `from` must be present, and `eth_getTransactionReceipt` must show the exact 10bps split legs (net → merchant, fee → protocol wallet) with sender == `from`. Signed-only proofs get `402 settlement_required`. (No EIP-191 recovery in this package: the receipt legs prove `from` paid.)

Pass `rpcUrl` in charge options to use a private Base RPC instead of `https://mainnet.base.org`. Settlement (0.1% self-host fee split) is verified on-chain per call and logged; there is no gateway settler fallback.

> 0.1% self-host protocol fee to NanoTab on every paid call, non-optional (2% via the managed gateway).
