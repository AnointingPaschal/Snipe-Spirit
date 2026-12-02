/**
 * Live-trading safety framework (v3 — live-ready).
 *
 * Rules:
 *  - Live mode is OPT-IN and explicit: LIVE_TRADING=true AND DRY_RUN=false
 *    AND LIVE_I_UNDERSTAND_RISK=YES. Anything else is paper. The bot
 *    NEVER silently falls back to paper when live was requested, and NEVER
 *    silently goes live when paper was requested — config validation refuses
 *    to start with a clear error instead (see config.ts).
 *  - Kill switch: LIVE_KILL_SWITCH=1 OR a `kill.switch` file in the repo
 *    root pauses live BUYING (positions still get SL/TP exits — the kill
 *    switch never traps you in a position). Checked every loop iteration.
 *  - Live caps: LIVE_MAX_TRADE_USD (hard cap on TRADE_AMOUNT_USD in live
 *    mode), LIVE_DAILY_LOSS_USD (no new buys once the day's realised loss
 *    reaches it), MAX_PRICE_IMPACT_PCT (abort a live swap whose Jupiter
 *    quote impact exceeds it).
 *  - Realised P&L lives on the position record (exitPriceUsd / pnlUsd /
 *    realizedPnlUsd), so daily loss is computed from positions.json only.
 *    No new database, no secrets anywhere in here.
 */
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Position } from './types.js';

export const KILL_SWITCH_FILE = join(dirname(fileURLToPath(import.meta.url)), '..', 'kill.switch');

export interface LiveFlags {
  DRY_RUN: boolean;
  LIVE_TRADING: boolean;
  LIVE_I_UNDERSTAND_RISK: string;
  LIVE_ALPHA: boolean;
  TRADE_AMOUNT_USD: number;
  LIVE_MAX_TRADE_USD: number;
  LIVE_DAILY_LOSS_USD: number;
  DAILY_LOSS_LIMIT_USD: number;
  MAX_PRICE_IMPACT_PCT: number;
  LIVE_KILL_SWITCH: string;
  SOLANA_PRIVATE_KEY: string;
  BINANCE_API_KEY: string;
  BINANCE_API_SECRET: string;
}

/** True only when the user explicitly asked for live trading. */
export function isLiveMode(cfg: LiveFlags): boolean {
  return cfg.LIVE_TRADING === true && cfg.DRY_RUN === false;
}

/**
 * Validate a live request. Returns a list of refusal reasons (empty = OK).
 * Used by config.ts (startup refusal) and by the unit tests.
 */
export function checkLiveConfig(cfg: LiveFlags): string[] {
  const problems: string[] = [];
  if (!cfg.LIVE_TRADING) return problems; // paper mode — nothing to check
  if (cfg.DRY_RUN) {
    problems.push('LIVE_TRADING=true but DRY_RUN is not false — set DRY_RUN=false to go live (never silently paper).');
  }
  if (cfg.LIVE_I_UNDERSTAND_RISK !== 'YES') {
    problems.push('LIVE_I_UNDERSTAND_RISK must be exactly YES to go live.');
  }
  if (!cfg.SOLANA_PRIVATE_KEY) {
    problems.push('SOLANA_PRIVATE_KEY is required for live trading.');
  }
  if (cfg.TRADE_AMOUNT_USD > cfg.LIVE_MAX_TRADE_USD) {
    problems.push(
      `TRADE_AMOUNT_USD ($${cfg.TRADE_AMOUNT_USD}) exceeds the live hard cap LIVE_MAX_TRADE_USD ($${cfg.LIVE_MAX_TRADE_USD}). ` +
        'Raise LIVE_MAX_TRADE_USD deliberately if you really want bigger live trades.'
    );
  }
  if (cfg.LIVE_ALPHA && (!cfg.BINANCE_API_KEY || !cfg.BINANCE_API_SECRET)) {
    problems.push('LIVE_ALPHA=true but BINANCE_API_KEY / BINANCE_API_SECRET are not set.');
  }
  return problems;
}

/** Kill switch: env var OR the kill.switch file (created by the dashboard). */
export function killSwitchActive(cfg: LiveFlags): boolean {
  if (String(cfg.LIVE_KILL_SWITCH).trim() === '1') return true;
  try {
    return existsSync(KILL_SWITCH_FILE);
  } catch {
    return false;
  }
}

/** UTC date string (YYYY-MM-DD) for daily-loss accounting. */
export function todayUtc(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

function closedToday(pos: Position, day: string): boolean {
  return !!pos.closedAt && new Date(pos.closedAt).toISOString().slice(0, 10) === day;
}

function realizedToday(pos: Position, day: string): boolean {
  return !!pos.realizedAt && new Date(pos.realizedAt).toISOString().slice(0, 10) === day;
}

/**
 * Today's realised loss in USD (positive number = money lost).
 * Counts negative pnlUsd on positions closed today plus negative realised
 * P&L from TP1 partial sells taken today.
 */
export function dailyLossUsd(positions: Position[], now = new Date()): number {
  const day = todayUtc(now);
  let loss = 0;
  for (const p of positions) {
    if (p.status === 'CLOSED' && closedToday(p, day) && typeof p.pnlUsd === 'number' && p.pnlUsd < 0) {
      loss += -p.pnlUsd;
    }
    if (typeof p.realizedPnlUsd === 'number' && p.realizedPnlUsd < 0 && realizedToday(p, day)) {
      loss += -p.realizedPnlUsd;
    }
  }
  return Math.round(loss * 100) / 100;
}

/** Daily loss limit that applies right now (live vs paper). */
export function dailyLossLimitUsd(cfg: LiveFlags): number {
  return isLiveMode(cfg) ? cfg.LIVE_DAILY_LOSS_USD : cfg.DAILY_LOSS_LIMIT_USD;
}

/** Can the bot open a NEW position right now? { ok, reason } — reason is '' when ok. */
export function canOpenNewBuy(
  cfg: LiveFlags,
  positions: Position[],
  now = new Date()
): { ok: boolean; reason: string } {
  if (killSwitchActive(cfg)) {
    return { ok: false, reason: 'Kill switch is ON — buying paused (exits still run).' };
  }
  const loss = dailyLossUsd(positions, now);
  const limit = dailyLossLimitUsd(cfg);
  if (loss >= limit) {
    return { ok: false, reason: `Daily loss limit reached ($${loss.toFixed(2)} / $${limit}) — no new buys today.` };
  }
  return { ok: true, reason: '' };
}

/** Jupiter quote price-impact guard. Returns a refusal reason or '' when OK. */
export function checkPriceImpact(quote: any, maxPct: number): string {
  const impact = Number(quote?.priceImpactPct);
  if (!Number.isFinite(impact)) return ''; // no impact data — cannot judge, let slippage guard handle it
  if (impact > maxPct) {
    return `Jupiter price impact ${impact.toFixed(2)}% exceeds MAX_PRICE_IMPACT_PCT ${maxPct}% — aborting swap.`;
  }
  return '';
}

/** SOL balance guard: wallet must hold trade amount + 0.01 SOL fee buffer. */
export function hasEnoughSol(balanceLamports: number, tradeAmountSol: number): boolean {
  const needed = Math.ceil((tradeAmountSol + 0.01) * 1e9);
  return balanceLamports >= needed;
}

/**
 * Record a close on a position. amountUsd is the USD size of the position
 * (TRADE_AMOUNT_USD at open). For a TP1 partial, pass the fraction sold and
 * it accumulates into realizedPnlUsd instead of closing the position.
 */
export function applyClose(
  pos: Position,
  exitPriceUsd: number,
  opts: { sellFraction: number; closePosition: boolean; now?: number } = { sellFraction: 1, closePosition: true }
): void {
  const now = opts.now ?? Date.now();
  const entry = pos.entryPriceUsd ?? 0;
  const amountUsd = pos.amountUsd ?? 0;
  const pnlUsd =
    entry > 0 && amountUsd > 0 ? Math.round(((exitPriceUsd - entry) / entry) * amountUsd * opts.sellFraction * 100) / 100 : 0;
  if (opts.closePosition) {
    pos.exitPriceUsd = exitPriceUsd;
    const prior = pos.realizedPnlUsd ?? 0;
    pos.pnlUsd = Math.round((prior + pnlUsd) * 100) / 100;
    pos.status = 'CLOSED';
    pos.closedAt = now;
  } else {
    pos.realizedPnlUsd = Math.round(((pos.realizedPnlUsd ?? 0) + pnlUsd) * 100) / 100;
    pos.realizedAt = now;
  }
}

/** Startup banner — mode, public wallet only, limits. Never contains a secret. */
export function startupBanner(cfg: LiveFlags, pubkey: string): string {
  const mode = isLiveMode(cfg) ? '🔴 LIVE' : '📄 PAPER';
  const kill = killSwitchActive(cfg) ? 'ON ⛔' : 'off';
  return [
    `Snipe Spirit v3 — ${mode} mode`,
    `wallet: ${pubkey}`,
    `trade: $${cfg.TRADE_AMOUNT_USD} (live cap $${cfg.LIVE_MAX_TRADE_USD})`,
    `daily loss limit: $${dailyLossLimitUsd(cfg)} (live $${cfg.LIVE_DAILY_LOSS_USD} / paper $${cfg.DAILY_LOSS_LIMIT_USD})`,
    `max price impact: ${cfg.MAX_PRICE_IMPACT_PCT}%`,
    `kill switch: ${kill}`,
    isLiveMode(cfg) ? 'LIVE TRADING IS ON — real money is at risk.' : 'Paper mode — no real funds move.'
  ].join(' | ');
}
