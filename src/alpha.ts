import { fetch } from 'undici';
import { logger } from './logger.js';
import type { DiscoveredPool } from './types.js';

/**
 * Binance Alpha discovery (public endpoints — no API key needed for reads).
 *
 * Sources:
 *  - Token list:  GET /bapi/defi/v1/public/wallet-direct/buw/wallet/cex/alpha/all/token/list
 *  - Ticker:      GET /bapi/defi/v1/public/alpha-trade/ticker?symbol=ALPHA_123USDT
 *  - Klines:      GET /bapi/defi/v1/public/alpha-trade/klines?symbol=...&interval=1h&limit=24
 *
 * Alpha tokens have no Solana mint, so they are tagged source='alpha' and
 * chain='alpha', with outputMint `alpha:<tokenId>` (see discovery.ts).
 * They can only be PAPER traded by this bot: live Alpha trading needs
 * Binance API keys (BINANCE_API_KEY / BINANCE_API_SECRET) and is NOT
 * implemented — index.ts refuses live Alpha trades (see ALPHA_LIVE_GATE).
 *
 * TODO (live Alpha): implement signed Binance Alpha order placement
 * (POST /bapi/defi/v1/private/alpha-trade/order) behind BINANCE_API_KEY /
 * BINANCE_API_SECRET env vars, spot-only, withdrawals OFF. Never put keys
 * in chat or in code.
 */

const ALPHA_BASE = 'https://www.binance.com';

export interface AlphaToken {
  tokenId: string;
  symbol: string; // e.g. ALPHA_118USDT
  name?: string;
  chain?: string;
  contractAddress?: string;
  priceUsd?: number;
  priceChange24hPct?: number;
  volume24hUsd?: number;
  marketCapUsd?: number;
  liquidityUsd?: number;
}

async function getJson(url: string): Promise<any> {
  const res = await fetch(url, {
    headers: { accept: 'application/json', 'User-Agent': 'SnipeSpirit/2.0 (paper-bot)' }
  });
  if (!res.ok) throw new Error(`Alpha API error ${res.status} for ${url}`);
  return res.json();
}

/** Full Alpha token list (public, no auth). Returns [] on failure — never throws. */
export async function fetchAlphaTokens(limit = 50): Promise<AlphaToken[]> {
  try {
    const json = await getJson(
      `${ALPHA_BASE}/bapi/defi/v1/public/wallet-direct/buw/wallet/cex/alpha/all/token/list`
    );
    const list: any[] = Array.isArray(json?.data) ? json.data : Array.isArray(json) ? json : [];
    const tokens: AlphaToken[] = list
      .map((t: any) => ({
        tokenId: String(t.tokenId ?? t.id ?? t.symbol ?? ''),
        symbol: String(t.symbol ?? t.tokenId ?? ''),
        name: t.name ?? t.fullName,
        chain: t.chain ?? t.network,
        contractAddress: t.contractAddress ?? t.address,
        priceUsd: t.price ? Number(t.price) : t.priceUsd ? Number(t.priceUsd) : undefined,
        volume24hUsd: t.volume24h ? Number(t.volume24h) : undefined,
        marketCapUsd: t.marketCap ? Number(t.marketCap) : undefined
      }))
      .filter((t) => t.tokenId && t.symbol);
    logger.info({ count: tokens.length }, 'Binance Alpha tokens listed');
    return tokens.slice(0, limit);
  } catch (e) {
    logger.warn({ err: e }, 'Binance Alpha token list failed');
    return [];
  }
}

/** Live price for one Alpha symbol via the public ticker. Returns undefined on failure. */
export async function fetchAlphaPrice(symbol: string): Promise<number | undefined> {
  try {
    const json = await getJson(
      `${ALPHA_BASE}/bapi/defi/v1/public/alpha-trade/ticker?symbol=${encodeURIComponent(symbol)}`
    );
    const d = json?.data ?? json;
    const price = Number(d?.lastPrice ?? d?.price ?? d?.close);
    return Number.isFinite(price) && price > 0 ? price : undefined;
  } catch (e) {
    logger.debug({ err: e, symbol }, 'Alpha ticker failed');
    return undefined;
  }
}

/** Recent hourly closes for one Alpha symbol (for momentum), [] on failure. */
export async function fetchAlphaKlines(symbol: string, limit = 24): Promise<number[]> {
  try {
    const json = await getJson(
      `${ALPHA_BASE}/bapi/defi/v1/public/alpha-trade/klines?symbol=${encodeURIComponent(symbol)}&interval=1h&limit=${limit}`
    );
    const rows: any[] = Array.isArray(json?.data) ? json.data : Array.isArray(json) ? json : [];
    return rows.map((r: any) => Number(Array.isArray(r) ? r[4] : r?.close)).filter((n) => Number.isFinite(n) && n > 0);
  } catch {
    return [];
  }
}

/**
 * Map Alpha tokens to DiscoveredPool candidates for the shared brain.
 * Price/volume come from the list when present; the ticker enriches the
 * top candidates. Candidates that never get a price are still returned
 * with priceUsd undefined — the brain scores them down, never crashes.
 */
export async function discoverAlphaPools(limit = 10): Promise<DiscoveredPool[]> {
  const tokens = await fetchAlphaTokens(limit * 2);
  const pools: DiscoveredPool[] = [];
  for (const t of tokens.slice(0, limit)) {
    let priceUsd = t.priceUsd;
    let priceChange24hPct = t.priceChange24hPct;
    if (priceUsd === undefined) {
      priceUsd = await fetchAlphaPrice(t.symbol);
    }
    // 24h change from klines when the list did not provide one
    if (priceChange24hPct === undefined && priceUsd !== undefined) {
      const closes = await fetchAlphaKlines(t.symbol, 24);
      if (closes.length >= 2 && closes[0] > 0) {
        priceChange24hPct = ((closes[closes.length - 1] - closes[0]) / closes[0]) * 100;
      }
    }
    pools.push({
      source: 'alpha',
      chain: 'alpha',
      tokenMintA: `alpha:${t.tokenId}`,
      tokenMintB: 'USDC',
      symbolA: t.symbol, // full Alpha symbol, e.g. ALPHA_118USDT — used for ticker lookups
      symbolB: 'USDC',
      tvlUsd: t.liquidityUsd,
      volume24hUsd: t.volume24hUsd,
      priceUsd,
      marketCapUsd: t.marketCapUsd,
      priceChange24hPct,
      ageHours: undefined,
      pairCreatedAt: undefined
    });
  }
  logger.info({ count: pools.length }, 'Binance Alpha candidates discovered');
  return pools;
}
