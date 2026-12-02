// Live price engine — browser-direct DexScreener batch quotes.
//
// WHY: position prices only move on the Worker's 1-minute cron tick, and
// when DexScreener/GeckoTerminal are down *from the Worker's egress IP*
// (the "3 feeds down" state) the Worker's prices go stale, so every
// position sits at +0.0% and the app looks dormant. The browser fetches
// DexScreener directly from the user's own device/IP, which usually works
// even when the Worker is rate-limited — so prices move every 10 seconds.
//
// One call covers all open positions (DexScreener allows up to 30 token
// addresses per batch call). For each mint we keep the pair with the
// highest liquidity — that avoids same-symbol copycats priced on dead
// pairs. A failed fetch keeps the last known prices and is reported as
// stale — a price is never invented.
export interface LiveQuote {
  priceUsd: number;
  change24h?: number | null;
  change1h?: number | null;
  pairAddress?: string | null;
  iconUrl?: string | null;
  mcap?: number | null;
  liquidityUsd?: number | null;
  volume24h?: number | null;
  pairCreatedAt?: string | null;
  chainId?: string | null;
  dexId?: string | null;
}

export type LiveQuoteMap = Record<string, LiveQuote>;

const DEX_TOKENS = 'https://api.dexscreener.com/latest/dex/tokens/';
const BATCH_SIZE = 30;

const num = (v: unknown): number | null => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

function bestPairForMint(pairs: any[]): any | null {
  if (!pairs.length) return null;
  // Highest liquidity wins; fall back to highest 24h volume, then first.
  const withLiq = pairs.filter((p) => num(p?.liquidity?.usd) !== null);
  const pool = withLiq.length ? withLiq : pairs;
  return pool.reduce((best: any, p: any) => {
    const bLiq = num(best?.liquidity?.usd) ?? -1;
    const pLiq = num(p?.liquidity?.usd) ?? -1;
    if (pLiq !== bLiq) return pLiq > bLiq ? p : best;
    const bVol = num(best?.volume?.h24) ?? -1;
    const pVol = num(p?.volume?.h24) ?? -1;
    return pVol > bVol ? p : best;
  });
}

function mapPair(p: any): LiveQuote {
  return {
    priceUsd: num(p?.priceUsd) ?? 0,
    change24h: num(p?.priceChange?.h24),
    change1h: num(p?.priceChange?.h1),
    pairAddress: p?.pairAddress || null,
    iconUrl: p?.info?.imageUrl || null,
    mcap: num(p?.marketCap) ?? num(p?.fdv),
    liquidityUsd: num(p?.liquidity?.usd),
    volume24h: num(p?.volume?.h24),
    pairCreatedAt: p?.pairCreatedAt ? new Date(p.pairCreatedAt).toISOString() : null,
    chainId: p?.chainId || null,
    dexId: p?.dexId || null,
  };
}

/** Fetch live quotes for a list of token mints (Solana or EVM addresses).
 *  Returns a map keyed by lowercase mint. Mints with no DexScreener pair
 *  are simply absent — callers fall back to the Worker's last price.
 *  Each chunk has a 6s timeout: a hung request must never stall the 10s
 *  loop forever (a stuck fetch used to leave the "LIVE" age counting up
 *  while no new price ever landed). */
export async function fetchLiveQuotes(mints: string[]): Promise<LiveQuoteMap> {
  const clean = [...new Set(mints.filter(Boolean).map((m) => m.trim()))];
  const out: LiveQuoteMap = {};
  for (let i = 0; i < clean.length; i += BATCH_SIZE) {
    const chunk = clean.slice(i, i + BATCH_SIZE);
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 6000);
    let r: Response;
    try {
      r = await fetch(`${DEX_TOKENS}${encodeURIComponent(chunk.join(','))}`, {
        headers: { Accept: 'application/json' },
        signal: ctl.signal,
      });
    } catch (e: any) {
      if (e?.name === 'AbortError') throw new Error('DexScreener timed out (6s)');
      throw e;
    } finally {
      clearTimeout(t);
    }
    if (!r.ok) throw new Error(`DexScreener ${r.status}${r.status === 429 ? ' — rate-limited' : ''}`);
    const d = await r.json();
    const byMint: Record<string, any[]> = {};
    for (const p of d?.pairs || []) {
      const addr = String(p?.baseToken?.address || '').toLowerCase();
      if (!addr) continue;
      (byMint[addr] ||= []).push(p);
    }
    for (const mint of chunk) {
      const best = bestPairForMint(byMint[mint.toLowerCase()] || []);
      if (best) out[mint.toLowerCase()] = mapPair(best);
    }
  }
  return out;
}

/** Live price for a position: DexScreener quote first, then the Worker's
 *  last price from the cron tick, then the entry price. Returns null only
 *  when nothing is known at all (never happens — entry always exists). */
export function livePriceFor(
  mint: string,
  quotes: LiveQuoteMap,
  lastPrice?: number | null,
  entryPrice?: number,
): { price: number; live: boolean } {
  const q = quotes[mint.toLowerCase()];
  if (q && q.priceUsd > 0) return { price: q.priceUsd, live: true };
  if (lastPrice && lastPrice > 0) return { price: lastPrice, live: false };
  return { price: entryPrice || 0, live: false };
}
