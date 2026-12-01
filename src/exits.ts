/**
 * Staged-exit decision logic (pure — no I/O, unit-testable).
 *
 * Rules, in priority order:
 *  - SL:  pnl <= STOP_LOSS_PCT  -> sell 100% (always, even if TP1 already fired)
 *  - TP2: pnl >= TP2_PCT        -> sell the rest (100% of what is left)
 *  - TP1: pnl >= TP1_PCT and TP1 not yet fired -> sell TP1_SELL_PCT of the
 *          original position; mark tp1_done so it never fires twice.
 *
 * Percentages here are plain numbers (e.g. -20, 100, 300), matching config.
 */

export interface ExitConfig {
  stopLossPct: number; // e.g. -20
  tp1Pct: number; // e.g. 100
  tp1SellPct: number; // e.g. 50 — % of the ORIGINAL position sold at TP1
  tp2Pct: number; // e.g. 300
}

export type ExitAction =
  | { kind: 'NONE' }
  | { kind: 'SL'; sellPct: 100 }
  | { kind: 'TP1'; sellPct: number }
  | { kind: 'TP2'; sellPct: 100 };

export function decideExit(pnlPct: number, tp1Done: boolean, cfg: ExitConfig): ExitAction {
  if (!Number.isFinite(pnlPct)) return { kind: 'NONE' };
  // Stop-loss always wins — it protects the downside even after a TP1 partial.
  if (pnlPct <= cfg.stopLossPct) return { kind: 'SL', sellPct: 100 };
  if (pnlPct >= cfg.tp2Pct) return { kind: 'TP2', sellPct: 100 };
  if (!tp1Done && pnlPct >= cfg.tp1Pct) {
    const sellPct = Math.min(100, Math.max(1, cfg.tp1SellPct));
    return { kind: 'TP1', sellPct };
  }
  return { kind: 'NONE' };
}

/** Fraction of the ORIGINAL position still held after a TP1 partial sell. */
export function remainingAfterTp1(tp1SellPct: number): number {
  return Math.max(0, 100 - Math.min(100, Math.max(0, tp1SellPct))) / 100;
}
