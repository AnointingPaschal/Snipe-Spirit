/**
 * Preflight checks — run BEFORE going live: `npm run preflight`.
 *
 * READ-ONLY: this script never sends a transaction, never places an order,
 * never moves funds. It only reads: RPC health, wallet balance, a Jupiter
 * quote (quote only, never a swap), DexScreener, the Alpha list, and — when
 * Binance keys are present — the Spot account + API restrictions.
 *
 * Exit code 0 only when every configured check passes. With no keys at all
 * it reports "not configured for live" honestly and exits non-zero (the bot
 * can still paper-trade; it just is not live-ready). A check that fails
 * because withdrawals are ENABLED on the Binance keys is a FAIL — keys must
 * be spot-only with withdrawals OFF.
 *
 * Usage: `npm run preflight` or `node src/index.ts --preflight`.
 * Importable as runPreflight() for the unit tests.
 */
import 'dotenv/config';
import { Connection, PublicKey } from '@solana/web3.js';
import { fetch } from 'undici';
import { config } from './config.js';
import { loadKeypairOrGenerate } from './executor.js';
import { jupiterQuote } from './executor.js';
import { BinanceSpot } from './alphaLive.js';
import { logger } from './logger.js';

export interface CheckResult {
  name: string;
  status: 'ok' | 'fail' | 'not-configured';
  detail: string;
}

export interface PreflightReport {
  checks: CheckResult[];
  liveReady: boolean;
  summary: string;
}

const SOL_MINT = 'So11111111111111111111111111111111111111112';

async function getJson(url: string, timeoutMs = 15000): Promise<any> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers: { accept: 'application/json' }, signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  } finally {
    clearTimeout(timer);
  }
}

export async function runPreflight(): Promise<PreflightReport> {
  const checks: CheckResult[] = [];
  const ok = (name: string, detail: string) => checks.push({ name, status: 'ok', detail });
  const fail = (name: string, detail: string) => checks.push({ name, status: 'fail', detail });
  const nc = (name: string, detail: string) => checks.push({ name, status: 'not-configured', detail });

  // ---- Solana RPC + wallet ----
  let connection: Connection | null = null;
  let walletPubkey: string | null = null;
  try {
    connection = new Connection(config.SOLANA_RPC_URL, 'confirmed');
    const version = await connection.getVersion();
    ok('Solana RPC', `${config.SOLANA_RPC_URL} reachable (solana-core ${version['solana-core'] ?? 'unknown'})`);
  } catch (e: any) {
    fail('Solana RPC', `unreachable: ${e?.message ?? e}`);
  }

  if (config.SOLANA_PRIVATE_KEY) {
    try {
      const kp = loadKeypairOrGenerate(config.SOLANA_PRIVATE_KEY, false);
      walletPubkey = kp.publicKey.toBase58();
      if (connection) {
        const lamports = await connection.getBalance(new PublicKey(walletPubkey));
        const sol = lamports / 1e9;
        if (sol <= 0) fail('Solana wallet balance', `${walletPubkey.slice(0, 8)}… holds 0 SOL — fund the wallet before going live`);
        else ok('Solana wallet balance', `${walletPubkey.slice(0, 8)}… holds ${sol.toFixed(4)} SOL`);
      }
    } catch (e: any) {
      fail('Solana wallet', `key could not be loaded: ${e?.message ?? e}`);
    }
  } else {
    nc('Solana wallet', 'SOLANA_PRIVATE_KEY not set — live Solana trading not configured');
  }

  // ---- Jupiter quote (quote only — never a swap) ----
  try {
    const quote = await jupiterQuote({
      inputMint: SOL_MINT,
      outputMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', // USDC
      amountLamports: 100_000_000n, // 0.1 SOL
      slippageBps: config.SLIPPAGE_BPS
    });
    if (quote?.outAmount) {
      ok('Jupiter quote', `SOL→USDC quote works (0.1 SOL → ${Number(quote.outAmount) / 1e6} USDC, impact ${quote.priceImpactPct ?? '?'}%)`);
    } else {
      fail('Jupiter quote', 'quote returned no outAmount');
    }
  } catch (e: any) {
    fail('Jupiter quote', `quote failed: ${e?.message ?? e}`);
  }

  // ---- DexScreener ----
  try {
    await getJson(`https://api.dexscreener.com/latest/dex/tokens/${SOL_MINT}`);
    ok('DexScreener', 'reachable (SOL pairs endpoint)');
  } catch (e: any) {
    fail('DexScreener', `unreachable: ${e?.message ?? e}`);
  }

  // ---- Binance Alpha list (public) ----
  try {
    const list = await getJson('https://www.binance.com/bapi/defi/v1/public/wallet-direct/buw/wallet/cex/alpha/all/token/list');
    const count = Array.isArray(list?.data) ? list.data.length : 0;
    if (count > 0) ok('Binance Alpha list', `${count} Alpha tokens listed`);
    else fail('Binance Alpha list', 'list returned 0 tokens');
  } catch (e: any) {
    fail('Binance Alpha list', `unreachable: ${e?.message ?? e}`);
  }

  // ---- Binance Spot account (only when keys are present) ----
  if (config.BINANCE_API_KEY && config.BINANCE_API_SECRET) {
    const spot = new BinanceSpot(config.BINANCE_API_KEY, config.BINANCE_API_SECRET);
    try {
      const r = await spot.accountRestrictions();
      if (!r.canTrade) fail('Binance account', 'canTrade is false — enable Spot trading on these keys');
      else ok('Binance account', 'Spot account reachable, canTrade true');
      if (r.enableWithdrawals) {
        fail(
          'Binance withdrawals',
          'WITHDRAWALS ARE ENABLED on these API keys — live trading REFUSES keys that can withdraw. Create spot-only keys with withdrawals OFF.'
        );
      } else {
        ok('Binance withdrawals', 'withdrawals OFF — keys are spot-only as required');
      }
      if (!r.enableSpotAndMarginTrading) {
        fail('Binance Spot permission', 'enableSpotAndMarginTrading is false — enable Spot trading on these keys');
      }
    } catch (e: any) {
      fail('Binance account', `account check failed: ${e?.message ?? e}`);
    }
  } else {
    nc('Binance account', 'BINANCE_API_KEY / BINANCE_API_SECRET not set — live Alpha trading not configured');
  }

  const hasFail = checks.some((c) => c.status === 'fail');
  const configured = checks.some((c) => c.status !== 'not-configured');
  const liveReady = !hasFail && checks.every((c) => c.status === 'ok');
  const summary = hasFail
    ? 'PREFLIGHT FAILED — fix every fail before going live.'
    : !configured
      ? 'Not configured for live — no keys set. Paper trading still works; live needs SOLANA_PRIVATE_KEY and/or Binance keys in .env.'
      : checks.some((c) => c.status === 'not-configured')
        ? 'Preflight passed for configured checks, but some live paths are not configured (see above).'
        : 'PREFLIGHT PASSED — all configured live checks are green. Still: start with $1–5 trades and watch the first fills.';
  return { checks, liveReady, summary };
}

// CLI entry: `npm run preflight` / `tsx src/preflight.ts`
const isMain = process.argv[1] && (process.argv[1].endsWith('preflight.ts') || process.argv[1].endsWith('preflight.js'));
if (isMain) {
  runPreflight()
    .then((report) => {
      for (const c of report.checks) {
        const mark = c.status === 'ok' ? '✅' : c.status === 'fail' ? '❌' : '⚪';
        logger.info(`${mark} ${c.name}: ${c.detail}`);
      }
      logger.info(report.summary);
      process.exit(report.liveReady ? 0 : 1);
    })
    .catch((e) => {
      logger.fatal({ err: e }, 'Preflight crashed');
      process.exit(1);
    });
}
