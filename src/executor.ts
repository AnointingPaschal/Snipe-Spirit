import { Connection, Keypair, PublicKey, VersionedTransaction } from '@solana/web3.js';
import bs58 from 'bs58';
import { fetch } from 'undici';
import type { SwapResult } from './types.js';
import { checkPriceImpact, hasEnoughSol } from './live.js';

const SOL_MINT = 'So11111111111111111111111111111111111111112';
/** Fee buffer (SOL) a live swap must leave in the wallet on top of the trade. */
export const LIVE_FEE_BUFFER_SOL = 0.01;

export function loadKeypairFromEnv(secret: string): Keypair {
  // Accept base58 or JSON array
  const trimmed = secret.trim();
  if (trimmed.startsWith('[')) {
    const arr = JSON.parse(trimmed);
    if (!Array.isArray(arr)) throw new Error('Invalid SOLANA_PRIVATE_KEY JSON');
    return Keypair.fromSecretKey(Uint8Array.from(arr));
  }
  const bytes = bs58.decode(trimmed);
  return Keypair.fromSecretKey(bytes);
}

/**
 * Dry-run signer: a throwaway keypair used ONLY for signing dry-run paths
 * (which never hit the network). Never used for live sends — live mode
 * requires a real SOLANA_PRIVATE_KEY (enforced in config.ts).
 */
export function loadKeypairOrGenerate(secret: string | undefined, dryRun: boolean): Keypair {
  if (secret && secret.trim()) return loadKeypairFromEnv(secret);
  if (!dryRun) throw new Error('SOLANA_PRIVATE_KEY is required for live trading');
  return Keypair.generate();
}

export async function jupiterQuote(args: {
  inputMint: string;
  outputMint: string;
  amountLamports: bigint;
  slippageBps: number;
}): Promise<any> {
  const url = new URL('https://lite-api.jup.ag/swap/v1/quote');
  url.searchParams.set('inputMint', args.inputMint);
  url.searchParams.set('outputMint', args.outputMint);
  url.searchParams.set('amount', args.amountLamports.toString());
  url.searchParams.set('slippageBps', String(args.slippageBps));

  const res = await fetch(url.toString(), { headers: { accept: 'application/json' } });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Jupiter quote error ${res.status}: ${text}`);
  }
  return res.json();
}

export async function jupiterSwapTx(args: {
  userPublicKey: string;
  quoteResponse: any;
}): Promise<{ swapTransaction: string }> {
  const res = await fetch('https://lite-api.jup.ag/swap/v1/swap', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      userPublicKey: args.userPublicKey,
      quoteResponse: args.quoteResponse,
      wrapAndUnwrapSol: true,
      dynamicComputeUnitLimit: true,
      prioritizationFeeLamports: 'auto'
    })
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Jupiter swap error ${res.status}: ${text}`);
  }
  const json: any = await res.json();
  if (!json?.swapTransaction || typeof json.swapTransaction !== 'string') {
    throw new Error('Jupiter swap: invalid response');
  }
  return { swapTransaction: json.swapTransaction };
}

export async function executeSwap(args: {
  connection: Connection;
  signer: Keypair;
  outputMint: string;
  amountSol: number;
  slippageBps: number;
  dryRun: boolean;
  /** Abort a live swap whose Jupiter quote price impact exceeds this %. */
  maxPriceImpactPct?: number;
  /** Test hook: inject a mock quote function (never used in production). */
  quoteFn?: typeof jupiterQuote;
  /** Test hook: inject a mock swap-tx function (never used in production). */
  swapTxFn?: typeof jupiterSwapTx;
}): Promise<SwapResult> {
  const inAmountLamports = BigInt(Math.floor(args.amountSol * 1e9));
  const inputMint = SOL_MINT;

  // In dry run mode, skip Jupiter entirely — just log the intent
  if (args.dryRun) {
    return {
      signature: 'DRY_RUN',
      inputMint,
      outputMint: args.outputMint,
      inAmountLamports,
      outAmount: BigInt(0)
    };
  }

  // LIVE hardening: wallet must hold trade amount + fee buffer.
  const balanceLamports = await args.connection.getBalance(args.signer.publicKey);
  if (!hasEnoughSol(balanceLamports, args.amountSol)) {
    throw new Error(
      `Insufficient SOL: wallet holds ${(balanceLamports / 1e9).toFixed(4)} SOL, need ${args.amountSol} + ${LIVE_FEE_BUFFER_SOL} fee buffer — aborting live swap`
    );
  }

  const quoteFn = args.quoteFn ?? jupiterQuote;
  const quote = await quoteFn({
    inputMint,
    outputMint: args.outputMint,
    amountLamports: inAmountLamports,
    slippageBps: args.slippageBps
  });

  // Jupiter v6 returns the quote object directly (not wrapped in data[])
  if (!quote || !quote.outAmount) throw new Error('Jupiter returned no valid quote');

  // LIVE hardening: abort on excessive price impact (degen tokens can move
  // fast — a bad quote is worse than no trade).
  if (args.maxPriceImpactPct !== undefined) {
    const refusal = checkPriceImpact(quote, args.maxPriceImpactPct);
    if (refusal) throw new Error(refusal);
  }

  const outAmount = BigInt(quote.outAmount);

  const swapTxFn = args.swapTxFn ?? jupiterSwapTx;
  const swap = await swapTxFn({
    userPublicKey: args.signer.publicKey.toBase58(),
    quoteResponse: quote
  });

  const txBuf = Buffer.from(swap.swapTransaction, 'base64');
  const tx = VersionedTransaction.deserialize(txBuf);
  tx.sign([args.signer]);

  const sig = await args.connection.sendTransaction(tx, { maxRetries: 3 });
  await args.connection.confirmTransaction(sig, 'confirmed');

  return {
    signature: sig,
    inputMint,
    outputMint: args.outputMint,
    inAmountLamports,
    outAmount
  };
}

/**
 * Sell a token back to SOL via Jupiter.
 *
 * @param pct - % of the token balance to sell (1-100, default 100 = sell all).
 *   TP1 partial sells pass e.g. 50; stop-loss / TP2 pass 100.
 * In dry-run mode no balance is read and no Jupiter call is made — the
 * intent is logged and a DRY_RUN_SELL result is returned immediately.
 */
export async function executeSell(args: {
  connection: Connection;
  signer: Keypair;
  tokenMint: string;
  slippageBps: number;
  dryRun: boolean;
  /** % of the token balance to sell (1-100). Default 100. */
  pct?: number;
  /** Exact raw token amount to sell (overrides pct when given). */
  amountLamports?: bigint;
  /** Abort a live sell whose Jupiter quote price impact exceeds this %. */
  maxPriceImpactPct?: number;
  /** Test hooks (never used in production). */
  quoteFn?: typeof jupiterQuote;
  swapTxFn?: typeof jupiterSwapTx;
}): Promise<SwapResult> {
  const pct = Math.min(100, Math.max(1, args.pct ?? 100));

  // Dry-run: never touch the chain or Jupiter — just report the intent.
  if (args.dryRun) {
    return {
      signature: `DRY_RUN_SELL_${pct}PCT`,
      inputMint: args.tokenMint,
      outputMint: SOL_MINT,
      inAmountLamports: args.amountLamports ?? BigInt(0),
      outAmount: BigInt(0)
    };
  }

  // First, get the token balance
  const tokenAccounts = await args.connection.getParsedTokenAccountsByOwner(
    args.signer.publicKey,
    { mint: new PublicKey(args.tokenMint) }
  );

  const account = tokenAccounts.value[0];
  if (!account) throw new Error('No token account found for this mint');

  const balance = account.account.data.parsed?.info?.tokenAmount;
  const rawAmount = balance?.amount;
  if (!rawAmount || rawAmount === '0') throw new Error('Zero token balance');

  const fullAmount = BigInt(rawAmount);
  const amountLamports = args.amountLamports ?? (pct >= 100 ? fullAmount : (fullAmount * BigInt(pct)) / 100n);
  if (amountLamports <= 0n) throw new Error('Sell amount is zero');

  // Quote: token → SOL
  const quoteFn = args.quoteFn ?? jupiterQuote;
  const quote = await quoteFn({
    inputMint: args.tokenMint,
    outputMint: SOL_MINT,
    amountLamports,
    slippageBps: args.slippageBps
  });

  if (!quote || !quote.outAmount) throw new Error('Jupiter returned no valid sell quote');

  // LIVE hardening: abort a sell whose quote impact is excessive.
  if (args.maxPriceImpactPct !== undefined) {
    const refusal = checkPriceImpact(quote, args.maxPriceImpactPct);
    if (refusal) throw new Error(refusal);
  }

  const outAmount = BigInt(quote.outAmount);

  const swapTxFn = args.swapTxFn ?? jupiterSwapTx;
  const swap = await swapTxFn({
    userPublicKey: args.signer.publicKey.toBase58(),
    quoteResponse: quote
  });

  const txBuf = Buffer.from(swap.swapTransaction, 'base64');
  const tx = VersionedTransaction.deserialize(txBuf);
  tx.sign([args.signer]);

  const sig = await args.connection.sendTransaction(tx, { maxRetries: 3 });
  await args.connection.confirmTransaction(sig, 'confirmed');

  return {
    signature: sig,
    inputMint: args.tokenMint,
    outputMint: SOL_MINT,
    inAmountLamports: amountLamports,
    outAmount
  };
}

export const MINTS = {
  SOL: SOL_MINT
};
