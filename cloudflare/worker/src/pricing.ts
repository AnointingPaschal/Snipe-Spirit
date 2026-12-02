/**
 * Exit-price sanity — shared by the main Worker engine and the SniperRoom DO.
 * ============================================================================
 * THE YELLBAG LESSON (2026-12-02): the sniper bought `yellbag` at a
 * bonding-curve price of $2.416e-12 (trade #25) and the exit engine sold it
 * 36 seconds later at a DexScreener pair price of $1.062e-06 (trade #26,
 * SELL TP2) — a ~439,000× price-source mismatch — crediting +$439,547.57 of
 * paper proceeds and taking the balance from ~$10,000 to $449,543.08.
 *
 * Two defects combined:
 *  1. ENTRY: the DO's poll path priced the token from `usd_market_cap /
 *     total_supply` where total_supply is in RAW units (1e15) instead of
 *     tokens (1e9) — a 1e6× units slip (fixed in sniper-room.ts). The entry
 *     price was garbage-tiny, so $1 bought 4.1e11 tokens (41% of supply).
 *  2. EXIT: the engine valued the exit at the DexScreener marginal price
 *     times the full qty. Selling 41% of a bonding-curve supply at the
 *     marginal price is not a real trade — the curve would crash — so the
 *     linear price × qty math booked a fantasy gain.
 *
 * The fixes, in order of strength:
 *  - GUARD (this file): an exit price more than 100× the entry price (or
 *    less than 1/100×) is treated as a bad quote, never executed. Normal
 *    exits are SL −20% (0.8×), TP1 +100% (2×), TP2 +300% (4×) — all far
 *    inside the guard — so it never blocks a legitimate exit, only a
 *    broken quote. The position stays open and the engine retries next tick.
 *  - SAME SOURCE: a pump.fun position is exited at its bonding-curve price
 *    (read on-chain from the curve PDA) when available — the same source
 *    that priced the entry — and only falls back to DexScreener when the
 *    curve is gone (graduated) or unreadable. See pumpCurvePrice() in
 *    index.ts. The curve and DexScreener prices agree to ~0.1% when both
 *    are live (verified 2026-12-02 on JOKEBEAR and yellbag), so the
 *    preference only matters when one source is wrong.
 *  - MANUAL CLOSE: when no fresh quote exists, use the last known sane
 *    price (stored last_price), not the entry price — and say so in the
 *    trade note. Entry is the last resort only when no price was ever seen.
 *
 * This module is PURE (no Worker APIs, no fetch) so it can be unit-tested
 * with plain node: `node test-pricing.mjs` in worker/.
 */

/** An exit quote outside this multiple of the entry is a bad quote, not a trade. */
export const PRICE_GUARD_MAX_RATIO = 100;

export interface GuardCheck {
  ok: boolean;
  /** exit / entry — NaN when either price is not a positive finite number. */
  ratio: number;
  /** Human-readable reason when rejected, null when accepted. */
  reason: string | null;
}

/** Is `exitPrice` a credible price to close a position entered at `entryPrice`? */
export function checkExitPrice(entryPrice: number, exitPrice: number): GuardCheck {
  if (!Number.isFinite(entryPrice) || !(entryPrice > 0)) {
    return { ok: false, ratio: NaN, reason: 'entry price is not a positive finite number' };
  }
  if (!Number.isFinite(exitPrice) || !(exitPrice > 0)) {
    return { ok: false, ratio: NaN, reason: 'exit price is not a positive finite number' };
  }
  const ratio = exitPrice / entryPrice;
  if (ratio > PRICE_GUARD_MAX_RATIO) {
    return { ok: false, ratio, reason: `exit price is ${ratio.toLocaleString('en-US', { maximumFractionDigits: 1 })}× the entry price (guard: max ${PRICE_GUARD_MAX_RATIO}×)` };
  }
  if (ratio < 1 / PRICE_GUARD_MAX_RATIO) {
    return { ok: false, ratio, reason: `exit price is ${(1 / ratio).toLocaleString('en-US', { maximumFractionDigits: 1 })}× below the entry price (guard: max ${PRICE_GUARD_MAX_RATIO}×)` };
  }
  return { ok: true, ratio, reason: null };
}

/**
 * Bonding-curve price from ON-CHAIN reserves.
 * `virtualSolReservesLamports` is in lamports (1e9 per SOL) and
 * `virtualTokenReservesRaw` in raw token units (10^decimals per token,
 * 6 for pump.fun). Price per token in USD =
 * (vsol / 1e9) / (vtok / 10^decimals) × solPriceUsd.
 * Returns null when the reserves are missing/zero (curve empty or gone).
 */
export function curvePriceUsd(
  virtualSolReservesLamports: bigint | number,
  virtualTokenReservesRaw: bigint | number,
  solPriceUsd: number,
  tokenDecimals = 6,
): number | null {
  const vsol = Number(virtualSolReservesLamports);
  const vtok = Number(virtualTokenReservesRaw);
  if (!Number.isFinite(vsol) || !Number.isFinite(vtok) || vsol <= 0 || vtok <= 0) return null;
  if (!Number.isFinite(solPriceUsd) || solPriceUsd <= 0) return null;
  const price = (vsol / 1e9 / (vtok / Math.pow(10, tokenDecimals))) * solPriceUsd;
  return Number.isFinite(price) && price > 0 ? price : null;
}

/**
 * Normalise a pump.fun `total_supply` to TOKENS. The API reports it in raw
 * units (1e15 for a 1e9-token supply); dividing a market cap by the raw
 * number prices the token 1e6× too low — the yellbag entry bug. A supply
 * already in tokens (<= 1e12) passes through unchanged.
 */
export function supplyToTokens(totalSupplyRaw: number, tokenDecimals = 6): number {
  if (!Number.isFinite(totalSupplyRaw) || totalSupplyRaw <= 0) return 0;
  return totalSupplyRaw > 1e12 ? totalSupplyRaw / Math.pow(10, tokenDecimals) : totalSupplyRaw;
}
