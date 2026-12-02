/**
 * Snipe Spirit on Cloudflare — Worker (v3, Cloudflare-hosted)
 * =============================================================
 * Port of the Snipe Spirit v2/v3 engine (../src) to Cloudflare Workers + D1.
 *
 * Modes:
 *  - PAPER (default): virtual $10,000 paper USDC in D1. No real funds, no
 *    keys touched. Safe to test.
 *  - LIVE: real money. Solana via Jupiter (quote-api.jup.ag/v6), Binance
 *    Alpha via signed Binance Spot REST. Requires Worker secrets
 *    SOLANA_PRIVATE_KEY (and BINANCE_API_KEY / BINANCE_API_SECRET for
 *    Alpha) plus an explicit mode switch with confirmation (POST /api/mode).
 *    Live caps: max trade $5 default (LIVE_MAX_TRADE_USD), daily loss $20
 *    default (LIVE_DAILY_LOSS_USD), kill switch pauses buys. Paper mode
 *    NEVER touches real funds or real keys.
 *
 * Secrets are read from env only and are NEVER logged or returned by any
 * route. /api/state only reports booleans (solanaConfigured, binanceConfigured).
 *
 * Engine rules (ported from ../src):
 *  - Brain score: liquidity, volume, price action, mcap, organic score,
 *    age, 1h momentum, red flags — weighted, ENTER at confidence >= 0.60.
 *  - Staged exits: SL -20% sells all, TP1 +100% sells 50%, TP2 +300% sells
 *    the rest. Stop-loss always wins.
 *  - Discovery: DexScreener /latest/dex/* + GeckoTerminal new/trending
 *    pools (Solana), Binance Alpha public list (Alpha). DexScreener root
 *    endpoints (/token-boosts, /token-profiles) are Cloudflare-challenged
 *    and are NOT used.
 */

import { Connection, Keypair, PublicKey, VersionedTransaction } from '@solana/web3.js';
import bs58 from 'bs58';
import { checkExitPrice, curvePriceUsd } from './pricing';

export { SniperRoom } from './sniper-room';

export interface Env {
  SNIPE_DB?: any; // D1 binding
  SNIPER_ROOM?: any; // Durable Object binding (pump.fun sniper)
  SOLANA_PRIVATE_KEY?: string; // Worker secret — never logged
  BINANCE_API_KEY?: string; // Worker secret — never logged
  BINANCE_API_SECRET?: string; // Worker secret — never logged
  SOLANA_RPC_URL?: string;
  MODE?: string; // "paper" (default)
}

const SOL_MINT = 'So11111111111111111111111111111111111111112';
const JUP_QUOTE = 'https://quote-api.jup.ag/v6/quote';
const JUP_SWAP = 'https://quote-api.jup.ag/v6/swap';
const BINANCE_REST = 'https://api.binance.com';
// Pump.fun program — the bonding-curve PDA for a mint is
// findProgramAddress(["bonding-curve", mint], PUMP_PROGRAM_ID).
const PUMP_PROGRAM_ID = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';

// ---------------------------------------------------------------------------
// Defaults (seeded into D1 settings on first run) — Snipe Spirit v2/v3 values
// ---------------------------------------------------------------------------
const DEFAULT_SETTINGS: Record<string, string> = {
  trade_size_usd: '1',
  sl_pct: '20',
  tp1_pct: '100',
  tp1_sell_pct: '50',
  tp2_pct: '300',
  max_positions: '3',
  daily_loss_limit_usd: '200',
  kill_switch: '0', // 0 = trading allowed, 1 = paused
  mode: 'paper', // 'paper' | 'live'
  auto_trade: '1', // 1 = cron auto-buys scored candidates
  live_max_trade_usd: '5',
  live_daily_loss_usd: '20',
  max_price_impact_pct: '5',
  // Pump.fun sniper (defaults OFF — see README; kill switch + daily loss stop it too)
  sniper_enabled: '0',
  sniper_buy_usd: '1',
  sniper_max_mcap_usd: '50000',
  sniper_min_liquidity_usd: '0',
  sniper_slippage_bps: '300',
  sniper_cooldown_sec: '60',
  sniper_max_per_hour: '5',
};
const STARTING_BALANCE = 10000;

// In-memory fallback when no D1 binding is attached (dev / misconfig).
interface Position {
  id: number; symbol: string; name: string; mint: string; chain: string;
  source: string; entry_price: number; qty: number; amount_usd: number;
  sl_price: number; tp1_price: number; tp2_price: number; tp1_done: number;
  status: string; created_at: string; last_price?: number | null;
  // Which source priced the entry ('curve' | 'dexscreener' | 'mcap' |
  // 'portal' | 'alpha' | 'live'). The exit engine prefers the SAME source.
  entry_price_source?: string | null;
  alpha_symbol?: string | null; pair_address?: string | null;
  base_qty?: number | null; spot_symbol?: string | null;
  score?: number | null; reasoning?: string | null;
  live?: number | null; // 1 = opened with real money (exits stay live even if mode flips back to paper)
}
interface Trade {
  id: number; symbol: string; side: string; price: number; qty: number;
  amount_usd: number; pnl: number | null; note: string; created_at: string;
}
const mem = {
  settings: { ...DEFAULT_SETTINGS },
  balance: STARTING_BALANCE,
  positions: [] as Position[],
  trades: [] as Trade[],
  nextPos: 1,
  nextTrade: 1,
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
const err = (message: string, status = 400) => json({ ok: false, error: message }, status);
const nowIso = () => new Date().toISOString();
const num = (v: unknown, d = 0) => {
  // A missing value (null / undefined / '') must use the default: Number(null)
  // is 0, which silently turned defaults into 0 — /api/activity's limit
  // default 100 became LIMIT 1 (the Activity list collapsed to one row),
  // and the scanner's minLiq/minFdv defaults 5000/10000 became 0.
  // An explicit 0 still means 0.
  if (v === null || v === undefined || v === '') return d;
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};
const isLive = (s: Record<string, string>) => s.mode === 'live';

async function fetchJson(url: string, init?: RequestInit, timeoutMs = 9000): Promise<any> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      ...init,
      signal: ctl.signal,
      headers: { Accept: 'application/json', 'User-Agent': 'SnipeSpirit/3.0 (cloudflare-worker)', ...(init?.headers || {}) },
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`HTTP ${r.status}: ${text.slice(0, 200)}`);
    return JSON.parse(text);
  } finally { clearTimeout(t); }
}

// ---------------------------------------------------------------------------
// D1 store (with in-memory fallback)
// ---------------------------------------------------------------------------
async function ensureSchema(env: Env) {
  if (!env.SNIPE_DB) return;
  const stmts = [
    'CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)',
    'CREATE TABLE IF NOT EXISTS account (id INTEGER PRIMARY KEY, balance REAL NOT NULL)',
    "CREATE TABLE IF NOT EXISTS positions (id INTEGER PRIMARY KEY AUTOINCREMENT, symbol TEXT, name TEXT, mint TEXT, chain TEXT, source TEXT, entry_price REAL, qty REAL, amount_usd REAL, sl_price REAL, tp1_price REAL, tp2_price REAL, tp1_done INTEGER DEFAULT 0, status TEXT DEFAULT 'open', created_at TEXT, alpha_symbol TEXT, pair_address TEXT, base_qty REAL, spot_symbol TEXT, score REAL, reasoning TEXT, live INTEGER DEFAULT 0)",
    'CREATE TABLE IF NOT EXISTS trades (id INTEGER PRIMARY KEY AUTOINCREMENT, symbol TEXT, side TEXT, price REAL, qty REAL, amount_usd REAL, pnl REAL, note TEXT, created_at TEXT)',
    "CREATE TABLE IF NOT EXISTS sniper_feed (mint TEXT PRIMARY KEY, symbol TEXT, name TEXT, image_uri TEXT, mcap REAL, price_usd REAL, source TEXT, detected_at TEXT, created_timestamp INTEGER)",
    'CREATE TABLE IF NOT EXISTS sniper_log (id INTEGER PRIMARY KEY AUTOINCREMENT, mint TEXT, symbol TEXT, event TEXT, detail TEXT, source TEXT, created_at TEXT)',
    'CREATE TABLE IF NOT EXISTS sniper_pending (mint TEXT PRIMARY KEY, symbol TEXT, name TEXT, payload TEXT, created_at TEXT)',
    'CREATE TABLE IF NOT EXISTS watchlist (mint TEXT PRIMARY KEY, symbol TEXT, name TEXT, chain TEXT, source TEXT, pair_address TEXT, alpha_symbol TEXT, icon_url TEXT, added_at TEXT)',
  ];
  for (const sql of stmts) await env.SNIPE_DB.exec(sql);
  // Price-guard columns (2026-12-02, yellbag): last known SANE live price per
  // position (manual-close fallback — never the entry price while a real
  // quote was seen) and which source priced the entry (exit prefers the
  // same source). ALTER throws when the column already exists — ignore it.
  for (const sql of [
    'ALTER TABLE positions ADD COLUMN last_price REAL',
    'ALTER TABLE positions ADD COLUMN entry_price_source TEXT',
  ]) {
    try { await env.SNIPE_DB.exec(sql); } catch { /* column already exists */ }
  }
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
    await env.SNIPE_DB.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)').bind(k, v).run();
  }
  const row = await env.SNIPE_DB.prepare('SELECT balance FROM account WHERE id = 1').first();
  if (!row) await env.SNIPE_DB.prepare('INSERT INTO account (id, balance) VALUES (1, ?)').bind(STARTING_BALANCE).run();
}

async function getSettings(env: Env): Promise<Record<string, string>> {
  if (!env.SNIPE_DB) return { ...mem.settings };
  const { results } = await env.SNIPE_DB.prepare('SELECT key, value FROM settings').all();
  const out = { ...DEFAULT_SETTINGS };
  for (const r of results || []) out[r.key] = r.value;
  return out;
}
async function setSettings(env: Env, patch: Record<string, string>) {
  if (!env.SNIPE_DB) { Object.assign(mem.settings, patch); return; }
  for (const [k, v] of Object.entries(patch)) {
    await env.SNIPE_DB.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(k, String(v)).run();
  }
}
async function getBalance(env: Env): Promise<number> {
  if (!env.SNIPE_DB) return mem.balance;
  const row = await env.SNIPE_DB.prepare('SELECT balance FROM account WHERE id = 1').first();
  return row ? row.balance : STARTING_BALANCE;
}
async function setBalance(env: Env, v: number) {
  if (!env.SNIPE_DB) { mem.balance = v; return; }
  await env.SNIPE_DB.prepare('UPDATE account SET balance = ? WHERE id = 1').bind(v).run();
}
async function getPositions(env: Env, status = 'open'): Promise<Position[]> {
  if (!env.SNIPE_DB) return mem.positions.filter((p) => p.status === status);
  const { results } = await env.SNIPE_DB.prepare('SELECT * FROM positions WHERE status = ? ORDER BY created_at DESC').bind(status).all();
  return (results || []) as Position[];
}
async function getTrades(env: Env, limit = 100): Promise<Trade[]> {
  if (!env.SNIPE_DB) return [...mem.trades].reverse().slice(0, limit);
  const { results } = await env.SNIPE_DB.prepare('SELECT * FROM trades ORDER BY id DESC LIMIT ?').bind(limit).all();
  return (results || []) as Trade[];
}
async function addTrade(env: Env, t: Omit<Trade, 'id' | 'created_at'>) {
  const created = nowIso();
  if (!env.SNIPE_DB) { mem.trades.push({ id: mem.nextTrade++, created_at: created, ...t }); return; }
  await env.SNIPE_DB.prepare(
    'INSERT INTO trades (symbol, side, price, qty, amount_usd, pnl, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(t.symbol, t.side, t.price, t.qty, t.amount_usd, t.pnl, t.note, created).run();
}
async function insertPosition(env: Env, p: Omit<Position, 'id' | 'status' | 'created_at' | 'tp1_done'>): Promise<number> {
  if (!env.SNIPE_DB) { const id = mem.nextPos++; mem.positions.push({ id, status: 'open', tp1_done: 0, created_at: nowIso(), ...p }); return id; }
  // last_price starts at the entry price: the entry IS the last known price
  // until the engine sees a live quote.
  const lastPrice = p.last_price ?? p.entry_price;
  const r = await env.SNIPE_DB.prepare(
    'INSERT INTO positions (symbol, name, mint, chain, source, entry_price, qty, amount_usd, sl_price, tp1_price, tp2_price, tp1_done, status, created_at, alpha_symbol, pair_address, base_qty, spot_symbol, score, reasoning, live, last_price, entry_price_source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(p.symbol, p.name, p.mint, p.chain, p.source, p.entry_price, p.qty, p.amount_usd, p.sl_price, p.tp1_price, p.tp2_price, 'open', nowIso(), p.alpha_symbol ?? null, p.pair_address ?? null, p.base_qty ?? null, p.spot_symbol ?? null, p.score ?? null, p.reasoning ?? null, p.live ?? 0, lastPrice, p.entry_price_source ?? null).run();
  return Number((r.meta as any)?.last_row_id || 0);
}
async function updatePosition(env: Env, id: number, patch: Partial<Position>) {
  if (!env.SNIPE_DB) { const p = mem.positions.find((x) => x.id === id); if (p) Object.assign(p, patch); return; }
  const sets: string[] = []; const vals: unknown[] = [];
  for (const [k, v] of Object.entries(patch)) { sets.push(`${k} = ?`); vals.push(v); }
  if (!sets.length) return;
  await env.SNIPE_DB.prepare(`UPDATE positions SET ${sets.join(', ')} WHERE id = ?`).bind(...vals, id).run();
}
async function dailyRealizedLoss(env: Env): Promise<number> {
  const today = nowIso().slice(0, 10);
  const trades = await getTrades(env, 500);
  return trades.filter((t) => (t.created_at || '').slice(0, 10) === today && (t.pnl ?? 0) < 0)
    .reduce((s, t) => s + Math.abs(t.pnl ?? 0), 0);
}
function secretsConfigured(env: Env) {
  return {
    solana: Boolean(env.SOLANA_PRIVATE_KEY && env.SOLANA_PRIVATE_KEY.trim()),
    binance: Boolean(env.BINANCE_API_KEY && env.BINANCE_API_KEY.trim() && env.BINANCE_API_SECRET && env.BINANCE_API_SECRET.trim()),
  };
}

// ---------------------------------------------------------------------------
// Brain — ported from ../src/brain.ts + ../src/enrichment.ts (computeOrganicScore)
// Signals with missing data are SKIPPED (weight 0) instead of scored -50:
// the Worker often has no organic-score source, and a missing field is not
// evidence against a token. Same weights, same thresholds as the local bot.
// ENTER at confidence >= 0.60.
// ---------------------------------------------------------------------------
export interface Candidate {
  symbol: string; name: string; mint: string; chain: string; source: string;
  priceUsd?: number; liquidityUsd?: number; volume24hUsd?: number;
  marketCapUsd?: number; fdvUsd?: number; priceChange24hPct?: number;
  priceChange1hPct?: number; ageHours?: number; pairAddress?: string | null;
  alphaSymbol?: string | null; iconUrl?: string;
}

function computeOrganicScore(c: Candidate): number {
  const liq = c.liquidityUsd ?? 0;
  const vol = c.volume24hUsd ?? 0;
  const pc = Math.abs(c.priceChange24hPct ?? 0);
  const mc = c.marketCapUsd ?? c.fdvUsd ?? 0;
  const liqScore = Math.min(40, Math.log10(1 + liq) * 8);
  const volScore = Math.min(40, Math.log10(1 + vol) * 8);
  const volPenalty = Math.min(30, pc * 0.5);
  const capScore = mc > 0 ? Math.min(20, Math.log10(1 + mc) * 2) : 0;
  return Math.max(0, Math.min(100, Number((liqScore + volScore + capScore - volPenalty).toFixed(2))));
}

interface Signal { name: string; score: number; weight: number; reason: string }
function scoreCandidate(c: Candidate): { confidence: number; action: 'ENTER' | 'SKIP'; reasoning: string; score: number } {
  const signals: Signal[] = [];
  const liq = c.liquidityUsd;
  if (liq !== undefined) {
    if (liq < 5000) signals.push({ name: 'liquidity', score: -80, weight: 0.25, reason: `Low liquidity ($${Math.round(liq)})` });
    else if (liq < 20000) signals.push({ name: 'liquidity', score: 20, weight: 0.25, reason: `Decent liquidity ($${Math.round(liq)})` });
    else if (liq < 100000) signals.push({ name: 'liquidity', score: 60, weight: 0.25, reason: `Good liquidity ($${Math.round(liq)})` });
    else signals.push({ name: 'liquidity', score: 80, weight: 0.25, reason: `Strong liquidity ($${Math.round(liq)})` });
  }
  const vol = c.volume24hUsd;
  if (vol !== undefined) {
    const l = liq ?? 1;
    const volToLiq = vol / l;
    if (vol < 5000) signals.push({ name: 'volume', score: -60, weight: 0.2, reason: `Very low volume ($${Math.round(vol)})` });
    else if (volToLiq > 10) signals.push({ name: 'volume', score: -40, weight: 0.2, reason: `Suspicious vol/liq ratio (${volToLiq.toFixed(1)}x) — possible wash trading` });
    else if (volToLiq > 3) signals.push({ name: 'volume', score: 30, weight: 0.2, reason: `High volume relative to liquidity (${volToLiq.toFixed(1)}x)` });
    else if (vol > 50000) signals.push({ name: 'volume', score: 70, weight: 0.2, reason: `Strong volume ($${Math.round(vol)})` });
    else signals.push({ name: 'volume', score: 40, weight: 0.2, reason: `Moderate volume ($${Math.round(vol)})` });
  }
  const chg = c.priceChange24hPct;
  if (chg !== undefined) {
    if (chg < -20) signals.push({ name: 'priceAction', score: -70, weight: 0.15, reason: `Heavy dump (${chg.toFixed(1)}%)` });
    else if (chg < -5) signals.push({ name: 'priceAction', score: -30, weight: 0.15, reason: `Declining (${chg.toFixed(1)}%)` });
    else if (chg < 5) signals.push({ name: 'priceAction', score: 10, weight: 0.15, reason: `Stable (${chg.toFixed(1)}%)` });
    else if (chg < 30) signals.push({ name: 'priceAction', score: 70, weight: 0.15, reason: `Good momentum (${chg.toFixed(1)}%)` });
    else if (chg < 80) signals.push({ name: 'priceAction', score: 40, weight: 0.15, reason: `Strong pump — be careful (${chg.toFixed(1)}%)` });
    else signals.push({ name: 'priceAction', score: -50, weight: 0.15, reason: `Extreme pump — likely too late (${chg.toFixed(1)}%)` });
  }
  const mc = c.marketCapUsd ?? c.fdvUsd;
  if (mc !== undefined && mc > 0) {
    if (mc < 10000) signals.push({ name: 'marketCap', score: -60, weight: 0.15, reason: `Micro cap ($${Math.round(mc)}) — very risky` });
    else if (mc < 50000) signals.push({ name: 'marketCap', score: 20, weight: 0.15, reason: `Small cap ($${Math.round(mc)}) — early but risky` });
    else if (mc < 500000) signals.push({ name: 'marketCap', score: 80, weight: 0.15, reason: `Sweet spot cap ($${Math.round(mc)})` });
    else if (mc < 2000000) signals.push({ name: 'marketCap', score: 60, weight: 0.15, reason: `Mid cap ($${Math.round(mc)})` });
    else if (mc < 10000000) signals.push({ name: 'marketCap', score: 30, weight: 0.15, reason: `Larger cap ($${Math.round(mc)}) — less upside` });
    else signals.push({ name: 'marketCap', score: 10, weight: 0.15, reason: `Large cap ($${Math.round(mc)}) — stable but limited snipe potential` });
  }
  const organic = computeOrganicScore(c);
  if (organic < 20) signals.push({ name: 'organic', score: -50, weight: 0.15, reason: `Low organic score (${organic})` });
  else if (organic < 40) signals.push({ name: 'organic', score: 10, weight: 0.15, reason: `Below average organic (${organic})` });
  else if (organic < 60) signals.push({ name: 'organic', score: 40, weight: 0.15, reason: `Decent organic score (${organic})` });
  else if (organic < 80) signals.push({ name: 'organic', score: 70, weight: 0.15, reason: `Good organic score (${organic})` });
  else signals.push({ name: 'organic', score: 90, weight: 0.15, reason: `Excellent organic score (${organic})` });
  const age = c.ageHours;
  if (age !== undefined && Number.isFinite(age)) {
    if (age < 1) signals.push({ name: 'age', score: 50, weight: 0.1, reason: `Very fresh (${age.toFixed(1)}h) — high risk/reward` });
    else if (age < 6) signals.push({ name: 'age', score: 80, weight: 0.1, reason: `Fresh token (${age.toFixed(1)}h) — prime window` });
    else if (age < 24) signals.push({ name: 'age', score: 60, weight: 0.1, reason: `Young (${age.toFixed(1)}h) — still early` });
    else if (age < 72) signals.push({ name: 'age', score: 30, weight: 0.1, reason: `Established (${age.toFixed(1)}h)` });
    else signals.push({ name: 'age', score: -10, weight: 0.1, reason: `Old token (${age.toFixed(0)}h) — less upside` });
  }
  const m1 = c.priceChange1hPct ?? chg;
  if (m1 !== undefined) {
    if (m1 < -15) signals.push({ name: 'momentum1h', score: -70, weight: 0.1, reason: `Dumping hard 1h (${m1.toFixed(1)}%)` });
    else if (m1 < -5) signals.push({ name: 'momentum1h', score: -30, weight: 0.1, reason: `Declining 1h (${m1.toFixed(1)}%)` });
    else if (m1 < 5) signals.push({ name: 'momentum1h', score: 20, weight: 0.1, reason: `Stable 1h (${m1.toFixed(1)}%)` });
    else if (m1 < 20) signals.push({ name: 'momentum1h', score: 70, weight: 0.1, reason: `Good 1h momentum (${m1.toFixed(1)}%)` });
    else if (m1 < 50) signals.push({ name: 'momentum1h', score: 40, weight: 0.1, reason: `Strong 1h pump (${m1.toFixed(1)}%) — watch for pullback` });
    else signals.push({ name: 'momentum1h', score: -20, weight: 0.1, reason: `Extreme 1h pump (${m1.toFixed(1)}%) — likely top` });
  }
  const reasons: string[] = [];
  let penalty = 0;
  if (!c.priceUsd) { reasons.push('No price data'); penalty += 30; }
  if ((liq ?? 0) > 0 && (vol ?? 0) > 0 && vol! / liq! > 20) { reasons.push('Volume/liquidity ratio extreme — wash trading'); penalty += 40; }
  signals.push(reasons.length === 0
    ? { name: 'redFlags', score: 10, weight: 0.1, reason: 'No red flags detected' }
    : { name: 'redFlags', score: -penalty, weight: 0.1, reason: reasons.join('; ') });
  const totalWeight = signals.reduce((s, x) => s + x.weight, 0) || 1;
  const weighted = signals.reduce((s, x) => s + x.score * x.weight, 0) / totalWeight;
  const confidence = Math.max(0, Math.min(1, (weighted + 100) / 200));
  const reasoning = signals.map((s) => `[${s.name}] ${s.reason} (${s.score > 0 ? '+' : ''}${s.score})`).join(' | ');
  return { confidence, score: Math.round(weighted * 100) / 100, action: confidence >= 0.6 ? 'ENTER' : 'SKIP', reasoning };
}

// Staged exits — ported from ../src/exits.ts (SL wins, then TP2, then TP1).
export type ExitAction = { kind: 'NONE' } | { kind: 'SL'; sellPct: 100 } | { kind: 'TP1'; sellPct: number } | { kind: 'TP2'; sellPct: 100 };
function decideExit(pnlPct: number, tp1Done: boolean, cfg: { sl: number; tp1: number; tp1Sell: number; tp2: number }): ExitAction {
  if (!Number.isFinite(pnlPct)) return { kind: 'NONE' };
  if (pnlPct <= cfg.sl) return { kind: 'SL', sellPct: 100 };
  if (pnlPct >= cfg.tp2) return { kind: 'TP2', sellPct: 100 };
  if (!tp1Done && pnlPct >= cfg.tp1) return { kind: 'TP1', sellPct: Math.min(100, Math.max(1, cfg.tp1Sell)) };
  return { kind: 'NONE' };
}

// ---------------------------------------------------------------------------
// Live prices (public endpoints only)
// ---------------------------------------------------------------------------
async function priceSolana(mint: string, pairAddress?: string | null): Promise<number | null> {
  try {
    if (pairAddress) {
      const d = await fetchJson(`https://api.dexscreener.com/latest/dex/pairs/solana/${pairAddress}`);
      const p = d?.pairs?.[0] || d?.pair;
      if (p?.priceUsd) return num(p.priceUsd, 0) || null;
    }
    const d = await fetchJson(`https://api.dexscreener.com/latest/dex/tokens/${mint}`);
    const p = (d?.pairs || []).sort((a: any, b: any) => num(b?.liquidity?.usd) - num(a?.liquidity?.usd))[0];
    return p?.priceUsd ? num(p.priceUsd, 0) || null : null;
  } catch { return null; }
}
async function priceAlpha(alphaSymbol: string | null | undefined): Promise<number | null> {
  if (!alphaSymbol) return null;
  try {
    const d = await fetchJson(`https://www.binance.com/bapi/defi/v1/public/alpha-trade/ticker?symbol=${encodeURIComponent(alphaSymbol)}`);
    const t = d?.data?.[0] || d?.data;
    return t?.lastPrice ? num(t.lastPrice, 0) || null : null;
  } catch { return null; }
}
/** Bonding-curve price for a pump.fun mint, read ON-CHAIN from the curve PDA.
 *  This is the SAME source that priced the sniper's entry (the DO computes
 *  the entry from the curve's virtual reserves), so an exit at this price is
 *  comparable to the entry. Verified 2026-12-02: curve vs DexScreener agree
 *  to ~0.1% when both are live (JOKEBEAR $2.0247e-06 vs $2.023e-06, yellbag
 *  $1.586e-07 vs $1.585e-07). Returns null when the curve is gone
 *  (graduated — `complete`, the curve is frozen and the token trades on a
 *  DEX pair), unreadable, or RPC fails — the caller falls back to DexScreener.
 *  Layout: 8-byte discriminator, u64 virtualTokenReserves @8, u64
 *  virtualSolReserves @16, ..., bool complete @48. */
async function pumpCurvePrice(env: Env, mint: string): Promise<number | null> {
  try {
    const conn = solConnection(env);
    const [curvePda] = PublicKey.findProgramAddressSync(
      [new TextEncoder().encode('bonding-curve'), new PublicKey(mint).toBytes()],
      new PublicKey(PUMP_PROGRAM_ID),
    );
    const info = await Promise.race([
      conn.getAccountInfo(curvePda),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000)),
    ]);
    if (!info || !info.data || info.data.length < 49) return null;
    const bytes = info.data as unknown as Uint8Array;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint8(48) !== 0) return null; // graduated — curve frozen
    const vtok = view.getBigUint64(8, true);
    const vsol = view.getBigUint64(16, true);
    if (vtok <= 0n || vsol <= 0n) return null;
    const sol = await solPriceUsd();
    return curvePriceUsd(vsol, vtok, sol);
  } catch { return null; }
}
async function livePrice(env: Env, p: Position): Promise<number | null> {
  if (p.source === 'alpha') return priceAlpha(p.alpha_symbol);
  if (p.source === 'pumpfun') {
    // Exit at the SAME source that priced the entry when the entry was
    // curve-priced (the usual sniper case). If the entry was priced from
    // DexScreener (enrichment fallback) or the curve is gone/unreadable,
    // use the DexScreener pair price — the guard still applies either way.
    if (p.entry_price_source !== 'dexscreener') {
      const curve = await pumpCurvePrice(env, p.mint);
      if (curve && curve > 0) return curve;
    }
    return priceSolana(p.mint, p.pair_address);
  }
  return priceSolana(p.mint, p.pair_address);
}
async function solPriceUsd(): Promise<number> {
  try {
    const d = await fetchJson('https://api.dexscreener.com/latest/dex/tokens/So11111111111111111111111111111111111111112');
    const pairs: any[] = (d?.pairs || []).filter((p: any) => p?.chainId === 'solana' && (p?.quoteToken?.symbol === 'USDC' || p?.quoteToken?.symbol === 'USDT'));
    pairs.sort((a, b) => num(b?.liquidity?.usd) - num(a?.liquidity?.usd));
    const price = num(pairs[0]?.priceUsd);
    if (price > 0) return price;
  } catch { /* fall through */ }
  return 130;
}

// ---------------------------------------------------------------------------
// Scanners (public data, proxied) — same sources as the local bot
// ---------------------------------------------------------------------------
function mapDexPair(p: any) {
  return {
    mint: p?.baseToken?.address, pairAddress: p?.pairAddress, symbol: p?.baseToken?.symbol,
    name: p?.baseToken?.name, chain: 'solana', source: 'solana',
    priceUsd: num(p?.priceUsd), fdv: num(p?.fdv), mcap: num(p?.marketCap),
    liquidityUsd: num(p?.liquidity?.usd), change24h: num(p?.priceChange?.h24),
    change1h: num(p?.priceChange?.h1), volume24h: num(p?.volume?.h24),
    txns24h: (p?.txns?.h24?.buys || 0) + (p?.txns?.h24?.sells || 0),
    pairCreatedAt: p?.pairCreatedAt ? new Date(p.pairCreatedAt).toISOString() : null,
    dexUrl: p?.url,
  };
}
/** Dedupe raw DexScreener pairs by pairAddress, keeping the highest-liquidity
 *  row per pair (the search endpoint can return the same pair twice with
 *  different volumes). Pairs with no address cannot be deduped and pass through. */
function dedupePairs(pairs: any[]): any[] {
  const best = new Map<string, any>();
  const out: any[] = [];
  for (const p of pairs) {
    const key = p?.pairAddress || '';
    if (!key) { out.push(p); continue; }
    const prev = best.get(key);
    if (!prev || num(p?.liquidity?.usd) > num(prev?.liquidity?.usd)) best.set(key, p);
  }
  return [...out, ...best.values()];
}
async function scanSolana(url: URL) {
  const q = (url.searchParams.get('q') || '').trim();
  const minLiq = num(url.searchParams.get('minLiq'), 5000);
  const minFdv = num(url.searchParams.get('minFdv'), 10000);
  const sort = url.searchParams.get('sort') || 'new';
  if (q) {
    const d = await fetchJson(`https://api.dexscreener.com/latest/dex/search?q=${encodeURIComponent(q)}`);
    const pairs = (d?.pairs || []).filter((p: any) => p?.chainId === 'solana');
    return { ok: true, source: 'dexscreener-search', tokens: dedupePairs(pairs).slice(0, 30).map(mapDexPair), note: null };
  }
  const [fresh, hot] = await Promise.allSettled([
    fetchJson('https://api.geckoterminal.com/api/v2/networks/solana/new_pools?page=1'),
    fetchJson('https://api.geckoterminal.com/api/v2/networks/solana/trending_pools'),
  ]);
  const pools: any[] = [];
  const seen = new Set<string>();
  for (const res of [fresh, hot]) {
    if (res.status !== 'fulfilled') continue;
    for (const item of res.value?.data || []) {
      const a = item?.attributes; if (!a?.address || seen.has(a.address)) continue;
      seen.add(a.address);
      pools.push(a);
    }
  }
  // GeckoTerminal is flaky from Workers (often 5xx/timeout while DexScreener
  // answers fine) — fall back to DexScreener search so the Solana tab still
  // lists tokens instead of failing the whole tab on one source.
  if (!pools.length) {
    const fb = await scanSolanaDexFallback(minLiq, minFdv, sort);
    if (fb.tokens.length) {
      return {
        ok: true, source: 'dexscreener-search-fallback', tokens: fb.tokens,
        note: 'GeckoTerminal is down — showing DexScreener results instead.',
      };
    }
    return { ok: false, source: 'geckoterminal+dexscreener', tokens: [], note: 'Solana scanner unreachable right now — both GeckoTerminal and DexScreener did not respond. Try again in a minute.' };
  }
  const tokens = pools
    .map((a) => {
      const [base, quote] = String(a.name || '').split(' / ');
      const created = a.pool_created_at ? new Date(a.pool_created_at).getTime() : NaN;
      return {
        mint: a.address, pairAddress: a.address, symbol: base || '?', name: a.name || base || '?',
        chain: 'solana', source: 'solana', priceUsd: num(a.base_token_price_usd),
        fdv: num(a.fdv_usd), mcap: num(a.market_cap_usd) || num(a.fdv_usd),
        liquidityUsd: num(a.reserve_in_usd), change24h: num(a.price_change_percentage?.h24),
        change1h: num(a.price_change_percentage?.h1), volume24h: num(a.h24_volume_usd),
        txns24h: (a.transactions?.h24?.buys || 0) + (a.transactions?.h24?.sells || 0),
        pairCreatedAt: a.pool_created_at, ageHours: Number.isFinite(created) ? (Date.now() - created) / 3600000 : undefined,
        dexUrl: `https://www.geckoterminal.com/solana/pools/${a.address}`,
      };
    })
    .filter((t) => t.liquidityUsd >= minLiq && t.fdv >= minFdv);
  tokens.sort((a, b) => sort === 'volume'
    ? b.volume24h - a.volume24h
    : (b.pairCreatedAt || '').localeCompare(a.pairCreatedAt || ''));
  return { ok: true, source: 'geckoterminal', tokens: tokens.slice(0, 40), note: 'Market cap shown as FDV where GeckoTerminal does not report mcap.' };
}

/** DexScreener search fallback for the Solana tab when GeckoTerminal is down.
 *  Searches pump.fun pairs first, then a broad Solana search if that is thin.
 *  Returns mapped tokens (same shape as the GeckoTerminal path). */
async function scanSolanaDexFallback(minLiq: number, minFdv: number, sort: string): Promise<{ tokens: any[] }> {
  const all: any[] = [];
  for (const q of ['pump.fun', 'solana']) {
    if (all.length >= 40) break;
    try {
      const d = await fetchJson(`https://api.dexscreener.com/latest/dex/search?q=${encodeURIComponent(q)}`);
      for (const p of (d?.pairs || []).filter((x: any) => x?.chainId === 'solana')) all.push(p);
    } catch { /* one failed search must not kill the fallback */ }
  }
  const created = (t: any) => (t.pairCreatedAt ? new Date(t.pairCreatedAt).getTime() : 0);
  // Dedupe by pairAddress first (highest liquidity wins), then map/filter/sort.
  const tokens = dedupePairs(all)
    .map(mapDexPair)
    .filter((t) => (t.liquidityUsd || 0) >= minLiq && (t.fdv || 0) >= minFdv)
    .map((t) => ({ ...t, ageHours: created(t) ? (Date.now() - created(t)) / 3600000 : undefined }))
    .sort((a, b) => sort === 'volume' ? b.volume24h - a.volume24h : created(b) - created(a))
    .slice(0, 40);
  return { tokens };
}
async function scanAlpha() {
  const d = await fetchJson('https://www.binance.com/bapi/defi/v1/public/wallet-direct/buw/wallet/cex/alpha/all/token/list');
  const list = d?.data || [];
  if (!Array.isArray(list) || !list.length) {
    return { ok: false, source: 'binance-alpha', tokens: [], note: 'Binance Alpha list unreachable right now — try again in a minute.' };
  }
  const tokens = list
    .filter((t: any) => !t.fullyDelisted && !t.offline)
    .map((t: any) => ({
      mint: t.contractAddress || t.tokenId, tokenId: t.tokenId, alphaId: t.alphaId,
      alphaSymbol: t.alphaId ? `${t.alphaId}USDT` : null,
      symbol: t.symbol, name: t.name, chain: String(t.chainName || '').toLowerCase().includes('sol') ? 'solana' : (t.chainName || 'BSC'),
      source: 'alpha', priceUsd: num(t.price), change24h: num(t.percentChange24h),
      volume24h: num(t.volume24h), mcap: num(t.marketCap), fdv: num(t.fdv),
      liquidityUsd: num(t.liquidity), holders: num(t.holders),
      iconUrl: t.iconUrl, dexUrl: 'https://www.binance.com/en/alpha',
    }))
    .sort((a: any, b: any) => b.volume24h - a.volume24h)
    .slice(0, 50);
  return { ok: true, source: 'binance-alpha', tokens, note: null };
}

// ---------------------------------------------------------------------------
// LIVE execution — Solana via Jupiter, Alpha via Binance Spot.
// These run ONLY in live mode with secrets configured. Every function throws
// on failure and the caller must NOT record a position when it throws.
// Secrets are never logged.
// ---------------------------------------------------------------------------
function loadKeypair(secret: string): Keypair {
  const trimmed = secret.trim();
  if (trimmed.startsWith('[')) {
    const arr = JSON.parse(trimmed);
    return Keypair.fromSecretKey(Uint8Array.from(arr));
  }
  return Keypair.fromSecretKey(bs58.decode(trimmed));
}
function solConnection(env: Env): Connection {
  return new Connection(env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com', 'confirmed');
}
function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64.replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}
async function jupiterQuote(inputMint: string, outputMint: string, amountLamports: bigint, slippageBps: number): Promise<any> {
  const u = new URL(JUP_QUOTE);
  u.searchParams.set('inputMint', inputMint);
  u.searchParams.set('outputMint', outputMint);
  u.searchParams.set('amount', amountLamports.toString());
  u.searchParams.set('slippageBps', String(slippageBps));
  const q = await fetchJson(u.toString(), undefined, 15000);
  if (!q?.outAmount) throw new Error('Jupiter returned no valid quote');
  return q;
}
async function jupiterSwap(env: Env, signer: Keypair, quote: any): Promise<string> {
  const connection = solConnection(env);
  const res = await fetch(JUP_SWAP, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      userPublicKey: signer.publicKey.toBase58(),
      quoteResponse: quote,
      wrapAndUnwrapSol: true,
      dynamicComputeUnitLimit: true,
      prioritizationFeeLamports: 'auto',
    }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Jupiter swap error ${res.status}: ${text.slice(0, 300)}`);
  const j: any = JSON.parse(text);
  if (!j?.swapTransaction) throw new Error('Jupiter swap: invalid response');
  const tx = VersionedTransaction.deserialize(b64ToBytes(j.swapTransaction));
  tx.sign([signer]);
  const sig = await connection.sendRawTransaction(tx.serialize(), { maxRetries: 3 });
  await connection.confirmTransaction(sig, 'confirmed');
  return sig;
}
/** Live SOL -> token buy. Returns { signature, outAmount (raw), qty (base units) }. */
async function liveJupiterBuy(env: Env, outputMint: string, amountSol: number, maxImpactPct: number): Promise<{ signature: string; qty: number }> {
  const signer = loadKeypair(env.SOLANA_PRIVATE_KEY!);
  const connection = solConnection(env);
  const balanceLamports = await connection.getBalance(signer.publicKey);
  const inLamports = BigInt(Math.floor(amountSol * 1e9));
  const needed = inLamports + BigInt(10_000_000); // trade + 0.01 SOL fee buffer
  if (BigInt(balanceLamports) < needed) {
    throw new Error(`Not enough SOL: wallet holds ${(balanceLamports / 1e9).toFixed(4)} SOL, need ${amountSol.toFixed(4)} + 0.01 fee.`);
  }
  const quote = await jupiterQuote(SOL_MINT, outputMint, inLamports, 300);
  const impact = Number(quote?.priceImpactPct);
  if (Number.isFinite(impact) && impact > maxImpactPct) {
    throw new Error(`Jupiter price impact ${impact.toFixed(2)}% exceeds max ${maxImpactPct}% — aborting live swap.`);
  }
  const sig = await jupiterSwap(env, signer, quote);
  const supply = await connection.getTokenSupply(new PublicKey(outputMint));
  const decimals = supply?.value?.decimals ?? 9;
  const qty = Number(quote.outAmount) / Math.pow(10, decimals);
  return { signature: sig, qty };
}
/** Live token -> SOL sell of a fraction (1 = all) of the wallet's balance. */
async function liveJupiterSell(env: Env, tokenMint: string, sellFraction: number, maxImpactPct: number): Promise<{ signature: string; solReceived: number }> {
  const signer = loadKeypair(env.SOLANA_PRIVATE_KEY!);
  const connection = solConnection(env);
  const accounts = await connection.getParsedTokenAccountsByOwner(signer.publicKey, { mint: new PublicKey(tokenMint) });
  const account = accounts.value[0];
  if (!account) throw new Error('No token account found for this mint');
  const rawAmount = account.account.data.parsed?.info?.tokenAmount?.amount;
  if (!rawAmount || rawAmount === '0') throw new Error('Zero token balance');
  let amountLamports = BigInt(rawAmount);
  if (sellFraction < 1) {
    amountLamports = (amountLamports * BigInt(Math.round(sellFraction * 100))) / BigInt(100);
    if (amountLamports <= BigInt(0)) throw new Error('Sell fraction rounds to zero tokens');
  }
  const quote = await jupiterQuote(tokenMint, SOL_MINT, amountLamports, 300);
  const impact = Number(quote?.priceImpactPct);
  if (Number.isFinite(impact) && impact > maxImpactPct) {
    throw new Error(`Jupiter price impact ${impact.toFixed(2)}% exceeds max ${maxImpactPct}% — aborting live sell.`);
  }
  const sig = await jupiterSwap(env, signer, quote);
  return { signature: sig, solReceived: Number(quote.outAmount) / 1e9 };
}

// --- Binance Spot (signed, WebCrypto HMAC-SHA256) — ported from ../src/alphaLive.ts ---
async function binanceSign(queryString: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(queryString));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
async function binanceRequest(env: Env, path: string, params: Record<string, string | number> = {}, signed = false, method = 'GET'): Promise<any> {
  let query = new URLSearchParams(Object.entries(params).map(([k, v]): [string, string] => [k, String(v)])).toString();
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (signed) {
    query = query ? `${query}&` : '';
    query += `recvWindow=5000&timestamp=${Date.now()}`;
    query += `&signature=${await binanceSign(query, env.BINANCE_API_SECRET!)}`;
    headers['X-MBX-APIKEY'] = env.BINANCE_API_KEY!;
  }
  const res = await fetch(`${BINANCE_REST}${path}${query ? `?${query}` : ''}`, { method, headers });
  const text = await res.text();
  if (!res.ok) throw new Error(`Binance ${method} ${path} HTTP ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}
function toSpotSymbol(alphaSymbol: string): string {
  let base = String(alphaSymbol ?? '').trim().toUpperCase();
  base = base.replace(/^ALPHA_\d+_?/, '');
  base = base.replace(/USDT$/, '');
  return `${base}USDT`;
}
function floorToStep(qty: number, stepSize: number): number {
  if (!Number.isFinite(qty) || !Number.isFinite(stepSize) || stepSize <= 0) return 0;
  const floored = Math.floor(qty / stepSize) * stepSize;
  const decimals = stepSize.toString().includes('e-')
    ? parseInt(stepSize.toString().split('e-')[1], 10)
    : (stepSize.toString().split('.')[1] ?? '').length;
  return Number(floored.toFixed(decimals));
}
let exchangeInfoCache: any = null;
let exchangeInfoAt = 0;
async function binanceExchangeInfo(env: Env): Promise<any> {
  if (exchangeInfoCache && Date.now() - exchangeInfoAt < 10 * 60 * 1000) return exchangeInfoCache;
  const info = await binanceRequest(env, '/api/v3/exchangeInfo');
  exchangeInfoCache = info; exchangeInfoAt = Date.now();
  return info;
}
async function binanceResolveSpot(env: Env, alphaSymbol: string): Promise<string | null> {
  const info = await binanceExchangeInfo(env);
  const listed = new Set<string>((info?.symbols ?? []).filter((s: any) => s?.status === 'TRADING').map((s: any) => String(s.symbol)));
  const spot = toSpotSymbol(alphaSymbol);
  return listed.has(spot) ? spot : null;
}
async function binanceBuy(env: Env, spotSymbol: string, quoteUsd: number): Promise<{ executedQty: number; avgPrice: number; orderId: number }> {
  const order = await binanceRequest(env, '/api/v3/order', { symbol: spotSymbol, side: 'BUY', type: 'MARKET', quoteOrderQty: quoteUsd.toFixed(2) }, true, 'POST');
  const fills: any[] = Array.isArray(order?.fills) ? order.fills : [];
  let qty = 0; let notional = 0;
  for (const f of fills) { const q = Number(f.qty ?? 0); const p = Number(f.price ?? 0); qty += q; notional += q * p; }
  const executedQty = Number(order?.executedQty ?? qty);
  if (executedQty <= 0) throw new Error(`Binance buy ${spotSymbol}: no quantity executed`);
  return { executedQty, avgPrice: executedQty > 0 && notional > 0 ? notional / executedQty : 0, orderId: Number(order?.orderId ?? 0) };
}
async function binanceSellFraction(env: Env, spotSymbol: string, sellFraction: number): Promise<{ executedQty: number; avgPrice: number; orderId: number }> {
  const baseAsset = spotSymbol.replace(/USDT$/, '');
  const info = await binanceExchangeInfo(env);
  const sym = (info?.symbols ?? []).find((s: any) => s?.symbol === spotSymbol && s?.status === 'TRADING');
  if (!sym) throw new Error(`Spot symbol ${spotSymbol} is not listed/trading on Binance Spot`);
  const lot = (sym.filters ?? []).find((f: any) => f?.filterType === 'LOT_SIZE');
  const minNotional = (sym.filters ?? []).find((f: any) => f?.filterType === 'MIN_NOTIONAL');
  const stepSize = Number(lot?.stepSize ?? '1');
  const minQty = Number(lot?.minQty ?? '0');
  const minNot = Number(minNotional?.minNotional ?? minNotional?.notional ?? '0');
  const account = await binanceRequest(env, '/api/v3/account', {}, true);
  const row = (account?.balances ?? []).find((b: any) => b?.asset === baseAsset);
  const balance = Number(row?.free ?? 0);
  if (balance <= 0) throw new Error(`No ${baseAsset} balance to sell on Binance Spot`);
  const fraction = Math.min(1, Math.max(0, sellFraction));
  let qty = fraction >= 1 ? balance : floorToStep(balance * fraction, stepSize);
  if (qty <= 0) qty = floorToStep(balance, stepSize);
  const ticker = await binanceRequest(env, '/api/v3/ticker/price', { symbol: spotSymbol });
  const price = Number(ticker?.price);
  if (qty < minQty || qty * price < minNot) {
    qty = floorToStep(balance, stepSize);
    if (qty <= 0 || qty * price < minNot) throw new Error(`Cannot sell ${baseAsset}: ${qty} (${(qty * price).toFixed(2)} USDT) is below MIN_NOTIONAL ${minNot} USDT — manual sell needed`);
  }
  const order = await binanceRequest(env, '/api/v3/order', { symbol: spotSymbol, side: 'SELL', type: 'MARKET', quantity: qty.toString() }, true, 'POST');
  const fills: any[] = Array.isArray(order?.fills) ? order.fills : [];
  let q2 = 0; let notional = 0;
  for (const f of fills) { const q = Number(f.qty ?? 0); const p = Number(f.price ?? 0); q2 += q; notional += q * p; }
  const executedQty = Number(order?.executedQty ?? q2);
  if (executedQty <= 0) throw new Error(`Binance sell ${spotSymbol}: no quantity executed`);
  return { executedQty, avgPrice: executedQty > 0 && notional > 0 ? notional / executedQty : 0, orderId: Number(order?.orderId ?? 0) };
}

// ---------------------------------------------------------------------------
// Engine — exits first, then auto-buy. Runs on cron (1 min) and /api/tick.
// In PAPER mode everything moves virtual D1 numbers. In LIVE mode buys/sells
// execute for real (Jupiter / Binance) — gated by mode + secrets + caps.
// ---------------------------------------------------------------------------
interface ExitOutcome { kind: string; price: number; sellQty: number; proceeds: number; pnl: number; note: string }
async function executeExit(env: Env, settings: Record<string, string>, p: Position, action: ExitAction, price: number): Promise<ExitOutcome> {
  // Execution follows the position's own live flag: a live position keeps
  // exiting for real even if the user flipped the mode back to paper
  // (switching to paper stops new live buys, it never traps you in a trade).
  const live = p.live === 1;
  const sellFraction = action.kind === 'TP1' ? action.sellPct / 100 : 1;
  const sellQty = p.qty * sellFraction;
  const cost = p.amount_usd * sellFraction;
  let proceeds = sellQty * price;
  let note = '';
  if (!live) {
    // Paper: proceeds are virtual, at the live price.
    note = `${action.kind} at $${price} (paper)`;
  } else if (p.source === 'alpha') {
    if (!p.spot_symbol) throw new Error('Alpha position has no spot symbol — cannot sell live');
    const r = await binanceSellFraction(env, p.spot_symbol, sellFraction);
    proceeds = r.executedQty * (r.avgPrice || price);
    note = `${action.kind} — Binance order #${r.orderId} @ $${(r.avgPrice || price).toFixed(6)} (live)`;
  } else {
    const r = await liveJupiterSell(env, p.mint, sellFraction, num(settings.max_price_impact_pct, 5));
    const solPrice = await solPriceUsd();
    proceeds = r.solReceived * solPrice;
    note = `${action.kind} — Jupiter sell ${r.signature} — ${r.solReceived.toFixed(4)} SOL (live)`;
  }
  return { kind: action.kind, price, sellQty, proceeds, pnl: proceeds - cost, note };
}

async function runTick(env: Env): Promise<{ checked: number; actions: string[] }> {
  const settings = await getSettings(env);
  const actions: string[] = [];
  const live = isLive(settings);
  if (settings.kill_switch === '1') return { checked: 0, actions: ['kill-switch ON — engine paused'] };
  const exitCfg = { sl: -num(settings.sl_pct, 20), tp1: num(settings.tp1_pct, 100), tp1Sell: num(settings.tp1_sell_pct, 50), tp2: num(settings.tp2_pct, 300) };
  const open = await getPositions(env, 'open');

  // 1) Exits — SL/TP1/TP2 on every open position.
  for (const p of open) {
    const price = await livePrice(env, p);
    if (!price) { actions.push(`${p.symbol}: no live price — skipped`); continue; }
    // EXIT-PRICE SANITY GUARD (yellbag 2026-12-02: entry $2.4e-12, exit
    // $1.06e-06 — a 439,000× quote booked +$439,547 of fantasy paper).
    // A quote >100× or <1/100× the entry is a bad quote, not a trade:
    // never execute on it, never store it as the last known price. The
    // position stays open and the engine retries on the next tick.
    // Normal exits (SL 0.8×, TP1 2×, TP2 4×) are far inside the guard.
    // This also protects LIVE exits — a wild Jupiter/Binance quote must
    // never trigger a real-money swap.
    const chk = checkExitPrice(p.entry_price, price);
    if (!chk.ok) {
      actions.push(`${p.symbol}: PRICE_MISMATCH — live $${price} vs entry $${p.entry_price} (${chk.reason}) — exit skipped, position kept open`);
      await sniperLog(env, p.mint, p.symbol, 'PRICE_MISMATCH', `Exit price $${price} vs entry $${p.entry_price} — ${chk.reason}. No exit executed; will retry next tick.`, p.source);
      continue;
    }
    // Sane quote: remember it — manual closes use it when no fresh quote exists.
    await updatePosition(env, p.id, { last_price: price });
    const pnlPct = p.entry_price > 0 ? ((price - p.entry_price) / p.entry_price) * 100 : 0;
    const action = decideExit(pnlPct, p.tp1_done === 1, exitCfg);
    if (action.kind === 'NONE') continue;
    try {
      const out = await executeExit(env, settings, p, action, price);
      if (p.live !== 1) {
        const balance = await getBalance(env);
        await setBalance(env, balance + out.proceeds);
      }
      if (action.kind === 'TP1') {
        // Selling half the qty also halves the cost still in the trade —
        // amount_usd must stay the REMAINING cost basis, or every later
        // exit and P&L for this position is understated by the sold half.
        await updatePosition(env, p.id, { qty: p.qty - out.sellQty, amount_usd: p.amount_usd * (1 - action.sellPct / 100), tp1_done: 1 });
      } else {
        await updatePosition(env, p.id, { status: 'closed', qty: 0 });
      }
      await addTrade(env, { symbol: p.symbol, side: `SELL (${action.kind})${live ? ' LIVE' : ''}`, price: out.price, qty: out.sellQty, amount_usd: out.proceeds, pnl: out.pnl, note: out.note });
      actions.push(`${p.symbol}: ${action.kind} hit — sold ${action.kind === 'TP1' ? `${action.sellPct}%` : 'all'} @ $${price}${live ? ' (LIVE)' : ''}`);
    } catch (e: any) {
      actions.push(`${p.symbol}: ${action.kind} FAILED — ${e?.message || 'unknown error'} (position kept open)`);
    }
  }

  // 1b) Queued live snipes from the pump.fun DO (live mode only).
  if (live) {
    try { await processPendingSnipes(env, settings, actions); } catch { /* never kill the tick */ }
  }

  // 2) Auto-buy — one best scored candidate per tick.
  if (settings.auto_trade !== '1') return { checked: open.length, actions };
  const loss = await dailyRealizedLoss(env);
  const limit = live ? num(settings.live_daily_loss_usd, 20) : num(settings.daily_loss_limit_usd, 200);
  if (loss >= limit) { actions.push(`Daily loss limit reached ($${loss.toFixed(2)} / $${limit}) — no new buys`); return { checked: open.length, actions }; }
  const stillOpen = await getPositions(env, 'open');
  if (stillOpen.length >= num(settings.max_positions, 3)) { actions.push('Max open positions reached — no new buys'); return { checked: open.length, actions }; }
  const held = new Set(stillOpen.map((p) => p.mint));
  const candidates: Candidate[] = [];
  try {
    const sol = await scanSolana(new URL('https://x/?sort=volume'));
    for (const t of sol.tokens || []) {
      if (held.has(t.mint)) continue;
      candidates.push({ symbol: t.symbol, name: t.name, mint: t.mint, chain: 'solana', source: 'solana', priceUsd: t.priceUsd, liquidityUsd: t.liquidityUsd, volume24hUsd: t.volume24h, marketCapUsd: t.mcap || t.fdv, fdvUsd: t.fdv, priceChange24hPct: t.change24h, priceChange1hPct: t.change1h, ageHours: t.ageHours, pairAddress: t.pairAddress, iconUrl: undefined });
    }
  } catch { /* scanner failure must not kill the tick */ }
  try {
    const al = await scanAlpha();
    for (const t of al.tokens || []) {
      if (held.has(t.mint)) continue;
      candidates.push({ symbol: t.symbol, name: t.name, mint: t.mint, chain: 'alpha', source: 'alpha', priceUsd: t.priceUsd, liquidityUsd: t.liquidityUsd, volume24hUsd: t.volume24h, marketCapUsd: t.mcap || t.fdv, fdvUsd: t.fdv, priceChange24hPct: t.change24h, pairAddress: null, alphaSymbol: t.alphaSymbol, iconUrl: t.iconUrl });
    }
  } catch { /* same */ }
  let best: { c: Candidate; conf: number; reasoning: string } | null = null;
  for (const c of candidates) {
    if (!c.priceUsd || c.priceUsd <= 0) continue;
    const r = scoreCandidate(c);
    if (r.action === 'ENTER' && (!best || r.confidence > best.conf)) best = { c, conf: r.confidence, reasoning: r.reasoning };
  }
  if (!best) { actions.push('Auto-buy: no candidate scored ENTER this tick'); return { checked: open.length, actions }; }
  const { c } = best;
  const amount = live
    ? Math.min(num(settings.trade_size_usd, 1), num(settings.live_max_trade_usd, 5))
    : num(settings.trade_size_usd, 1);
  try {
    if (!live) {
      const balance = await getBalance(env);
      if (amount > balance) { actions.push(`Auto-buy ${c.symbol}: not enough paper balance ($${balance.toFixed(2)})`); return { checked: open.length, actions }; }
      const entry = c.priceUsd!;
      const qty = amount / entry;
      await insertPosition(env, {
        symbol: c.symbol, name: c.name, mint: c.mint, chain: c.chain, source: c.source,
        entry_price: entry, qty, amount_usd: amount,
        sl_price: entry * (1 - num(settings.sl_pct, 20) / 100),
        tp1_price: entry * (1 + num(settings.tp1_pct, 100) / 100),
        tp2_price: entry * (1 + num(settings.tp2_pct, 300) / 100),
        alpha_symbol: c.alphaSymbol ?? null, pair_address: c.pairAddress ?? null,
        base_qty: null, spot_symbol: null, score: Math.round(best.conf * 100) / 100, reasoning: best.reasoning.slice(0, 500), live: 0,
        entry_price_source: c.source === 'alpha' ? 'alpha' : 'dexscreener',
      });
      await setBalance(env, balance - amount);
      await addTrade(env, { symbol: c.symbol, side: 'BUY (AUTO PAPER)', price: entry, qty, amount_usd: amount, pnl: null, note: `Brain confidence ${(best.conf * 100).toFixed(0)}% — SL -${settings.sl_pct}% / TP1 +${settings.tp1_pct}% / TP2 +${settings.tp2_pct}%` });
      actions.push(`Auto-buy ${c.symbol} (paper) $${amount} @ $${entry} — brain ${(best.conf * 100).toFixed(0)}%`);
    } else if (c.source === 'alpha') {
      const sec = secretsConfigured(env);
      if (!sec.binance) { actions.push(`Auto-buy ${c.symbol}: Binance keys not configured — live Alpha buy refused`); return { checked: open.length, actions }; }
      const spot = await binanceResolveSpot(env, c.symbol);
      if (!spot) { actions.push(`Auto-buy ${c.symbol}: not spot-listed on Binance — skipped`); return { checked: open.length, actions }; }
      const r = await binanceBuy(env, spot, amount);
      const entry = r.avgPrice || c.priceUsd!;
      await insertPosition(env, {
        symbol: c.symbol, name: c.name, mint: c.mint, chain: 'alpha', source: 'alpha',
        entry_price: entry, qty: r.executedQty, amount_usd: amount,
        sl_price: entry * (1 - num(settings.sl_pct, 20) / 100),
        tp1_price: entry * (1 + num(settings.tp1_pct, 100) / 100),
        tp2_price: entry * (1 + num(settings.tp2_pct, 300) / 100),
        alpha_symbol: c.alphaSymbol ?? null, pair_address: null,
        base_qty: r.executedQty, spot_symbol: spot, score: Math.round(best.conf * 100) / 100, reasoning: best.reasoning.slice(0, 500), live: 1,
        entry_price_source: 'alpha',
      });
      await addTrade(env, { symbol: c.symbol, side: 'BUY (AUTO LIVE)', price: entry, qty: r.executedQty, amount_usd: amount, pnl: null, note: `Binance order #${r.orderId} ${spot} — brain ${(best.conf * 100).toFixed(0)}% (LIVE, real money)` });
      actions.push(`Auto-buy ${c.symbol} (LIVE) $${amount} on Binance ${spot} — brain ${(best.conf * 100).toFixed(0)}%`);
    } else {
      const sec = secretsConfigured(env);
      if (!sec.solana) { actions.push(`Auto-buy ${c.symbol}: Solana key not configured — live buy refused`); return { checked: open.length, actions }; }
      const solPrice = await solPriceUsd();
      const amountSol = amount / solPrice;
      const r = await liveJupiterBuy(env, c.mint, amountSol, num(settings.max_price_impact_pct, 5));
      const entry = c.priceUsd!;
      await insertPosition(env, {
        symbol: c.symbol, name: c.name, mint: c.mint, chain: 'solana', source: 'solana',
        entry_price: entry, qty: r.qty, amount_usd: amount,
        sl_price: entry * (1 - num(settings.sl_pct, 20) / 100),
        tp1_price: entry * (1 + num(settings.tp1_pct, 100) / 100),
        tp2_price: entry * (1 + num(settings.tp2_pct, 300) / 100),
        alpha_symbol: null, pair_address: c.pairAddress ?? null,
        base_qty: null, spot_symbol: null, score: Math.round(best.conf * 100) / 100, reasoning: best.reasoning.slice(0, 500), live: 1,
        entry_price_source: 'dexscreener',
      });
      await addTrade(env, { symbol: c.symbol, side: 'BUY (AUTO LIVE)', price: entry, qty: r.qty, amount_usd: amount, pnl: null, note: `Jupiter swap ${r.signature} — brain ${(best.conf * 100).toFixed(0)}% (LIVE, real money)` });
      actions.push(`Auto-buy ${c.symbol} (LIVE) $${amount} via Jupiter ${r.signature} — brain ${(best.conf * 100).toFixed(0)}%`);
    }
  } catch (e: any) {
    actions.push(`Auto-buy ${c.symbol} FAILED — ${e?.message || 'unknown error'} (no position recorded)`);
  }
  return { checked: open.length, actions };
}

// Manual buy — same rules as auto-buy, single token. Live buys execute for real.
async function doBuy(env: Env, b: any): Promise<{ positionId: number; entry: number; qty: number; note: string; live: boolean }> {
  const settings = await getSettings(env);
  const live = isLive(settings);
  if (settings.kill_switch === '1') throw new Error('Kill switch is ON — trading is paused.');
  const loss = await dailyRealizedLoss(env);
  const limit = live ? num(settings.live_daily_loss_usd, 20) : num(settings.daily_loss_limit_usd, 200);
  if (loss >= limit) throw new Error(`Daily loss limit reached ($${loss.toFixed(2)} / $${limit}) — trading paused for today.`);
  const open = await getPositions(env, 'open');
  if (open.length >= num(settings.max_positions, 3)) throw new Error(`Max ${settings.max_positions} open positions reached.`);
  const amount = live
    ? Math.min(num(b.amountUsd, num(settings.trade_size_usd, 1)), num(settings.live_max_trade_usd, 5))
    : num(b.amountUsd, num(settings.trade_size_usd, 1));
  const price = num(b.priceUsd);
  if (!b.symbol || !price || price <= 0) throw new Error('A valid token and price are required.');
  if (amount < 1) throw new Error('Trade size must be at least $1.');
  const slPct = num(b.slPct, num(settings.sl_pct, 20)) / 100;
  const tp1Pct = num(b.tp1Pct, num(settings.tp1_pct, 100)) / 100;
  const tp2Pct = num(b.tp2Pct, num(settings.tp2_pct, 300)) / 100;
  const base = {
    symbol: b.symbol, name: b.name || b.symbol, mint: b.mint || '', chain: b.chain || 'solana', source: b.source || 'solana',
    sl_price: 0, tp1_price: 0, tp2_price: 0, alpha_symbol: b.alphaSymbol || null, pair_address: b.pairAddress || null,
  };
  if (!live) {
    const balance = await getBalance(env);
    if (amount > balance) throw new Error(`Not enough paper balance ($${balance.toFixed(2)} available).`);
    const probe: Position = { id: 0, ...base, entry_price: price, qty: 0, amount_usd: amount, status: 'open', created_at: nowIso(), tp1_done: 0 };
    const livePriceNow = await livePrice(env, probe);
    const entry = livePriceNow && livePriceNow > 0 ? livePriceNow : price;
    const qty = amount / entry;
    const id = await insertPosition(env, {
      ...base, entry_price: entry, qty, amount_usd: amount,
      sl_price: entry * (1 - slPct), tp1_price: entry * (1 + tp1Pct), tp2_price: entry * (1 + tp2Pct),
      base_qty: null, spot_symbol: null, score: null, reasoning: null, live: 0,
      entry_price_source: b.source === 'pumpfun' ? 'curve' : b.source === 'alpha' ? 'alpha' : 'dexscreener',
    });
    await setBalance(env, balance - amount);
    await addTrade(env, { symbol: b.symbol, side: 'BUY (PAPER)', price: entry, qty, amount_usd: amount, pnl: null, note: `Paper buy — SL -${Math.round(slPct * 100)}% / TP1 +${Math.round(tp1Pct * 100)}% / TP2 +${Math.round(tp2Pct * 100)}%` });
    return { positionId: id, entry, qty, note: livePriceNow ? 'Filled at live price.' : 'Filled at shown price (live price check unavailable).', live: false };
  }
  // LIVE manual buy
  if (b.source === 'alpha') {
    const sec = secretsConfigured(env);
    if (!sec.binance) throw new Error('Binance keys are not configured — live Alpha buy refused. Add BINANCE_API_KEY / BINANCE_API_SECRET as Worker secrets first.');
    const spot = await binanceResolveSpot(env, b.symbol);
    if (!spot) throw new Error(`Alpha token ${b.symbol} is not spot-listed on Binance — cannot buy on CEX.`);
    const r = await binanceBuy(env, spot, amount);
    const entry = r.avgPrice || price;
    const id = await insertPosition(env, {
      ...base, chain: 'alpha', entry_price: entry, qty: r.executedQty, amount_usd: amount,
      sl_price: entry * (1 - slPct), tp1_price: entry * (1 + tp1Pct), tp2_price: entry * (1 + tp2Pct),
      base_qty: r.executedQty, spot_symbol: spot, score: null, reasoning: null, live: 1,
      entry_price_source: 'alpha',
    });
    await addTrade(env, { symbol: b.symbol, side: 'BUY (LIVE)', price: entry, qty: r.executedQty, amount_usd: amount, pnl: null, note: `Binance order #${r.orderId} ${spot} (LIVE, real money)` });
    return { positionId: id, entry, qty: r.executedQty, note: `Live buy on Binance ${spot} — order #${r.orderId}.`, live: true };
  }
  const sec = secretsConfigured(env);
  if (!sec.solana) throw new Error('Solana key is not configured — live buy refused. Add SOLANA_PRIVATE_KEY as a Worker secret first.');
  const solPrice = await solPriceUsd();
  const r = await liveJupiterBuy(env, b.mint, amount / solPrice, num(settings.max_price_impact_pct, 5));
  const entry = price;
  const id = await insertPosition(env, {
    ...base, entry_price: entry, qty: r.qty, amount_usd: amount,
    sl_price: entry * (1 - slPct), tp1_price: entry * (1 + tp1Pct), tp2_price: entry * (1 + tp2Pct),
    base_qty: null, spot_symbol: null, score: null, reasoning: null, live: 1,
    entry_price_source: 'live',
  });
  await addTrade(env, { symbol: b.symbol, side: 'BUY (LIVE)', price: entry, qty: r.qty, amount_usd: amount, pnl: null, note: `Jupiter swap ${r.signature} (LIVE, real money)` });
  return { positionId: id, entry, qty: r.qty, note: `Live buy via Jupiter — tx ${r.signature}.`, live: true };
}

// ---------------------------------------------------------------------------
// Pump.fun sniper — main-Worker side
// The Durable Object (SniperRoom) owns the PumpPortal WS + 15s poll and
// writes sniper_feed / sniper_log in D1. This side owns: the HTTP routes,
// the /api/sniper/test forced poll cycle, and executing queued LIVE snipes
// on the cron tick (Jupiter path — the DO never touches live money).
// ---------------------------------------------------------------------------
const SNIPER_ALLOWED = ['sniper_enabled', 'sniper_buy_usd', 'sniper_max_mcap_usd', 'sniper_min_liquidity_usd', 'sniper_slippage_bps', 'sniper_cooldown_sec', 'sniper_max_per_hour'];

function sniperStub(env: Env): any | null {
  try {
    if (!env.SNIPER_ROOM) return null;
    return env.SNIPER_ROOM.get(env.SNIPER_ROOM.idFromName('global'));
  } catch { return null; }
}

async function sniperLog(env: Env, mint: string, symbol: string, event: string, detail: string, source: string) {
  if (!env.SNIPE_DB) return;
  try {
    await env.SNIPE_DB.prepare('INSERT INTO sniper_log (mint, symbol, event, detail, source, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(mint, symbol, event, detail, source, nowIso()).run();
  } catch { /* ignore */ }
}

/** Execute queued live snipes (placed by the DO when mode=live). Runs on the cron tick. */
async function processPendingSnipes(env: Env, settings: Record<string, string>, actions: string[]): Promise<void> {
  if (!env.SNIPE_DB) return;
  const { results } = await env.SNIPE_DB.prepare('SELECT * FROM sniper_pending ORDER BY created_at ASC LIMIT 5').all();
  for (const row of results || []) {
    let payload: any = {};
    try { payload = JSON.parse(String(row.payload || '{}')); } catch { payload = {}; }
    try {
      const r = await doBuy(env, {
        symbol: row.symbol, name: row.name, mint: row.mint, chain: 'solana', source: 'pumpfun',
        priceUsd: payload.priceUsd, amountUsd: payload.amountUsd,
        alphaSymbol: null, pairAddress: null,
      });
      await env.SNIPE_DB.prepare('DELETE FROM sniper_pending WHERE mint = ?').bind(row.mint).run();
      await sniperLog(env, String(row.mint), String(row.symbol), 'BOUGHT', `Live snipe executed via Jupiter — position #${r.positionId} @ $${r.entry} (tx in trade note).`, 'ws/poll');
      actions.push(`Sniper (LIVE): bought ${row.symbol} via Jupiter — position #${r.positionId}`);
    } catch (e: any) {
      await env.SNIPE_DB.prepare('DELETE FROM sniper_pending WHERE mint = ?').bind(row.mint).run();
      await sniperLog(env, String(row.mint), String(row.symbol), 'FAILED', `Live snipe failed: ${e?.message || 'unknown error'} — not retried.`, 'ws/poll');
      actions.push(`Sniper (LIVE): ${row.symbol} FAILED — ${e?.message || 'unknown error'}`);
    }
  }
}

function computeAnalytics(trades: Trade[]) {
  const sells = trades.filter((t) => t.side.startsWith('SELL') && t.pnl !== null && t.pnl !== undefined);
  const wins = sells.filter((t) => (t.pnl ?? 0) > 0);
  const losses = sells.filter((t) => (t.pnl ?? 0) < 0);
  const winPnl = wins.reduce((s, t) => s + (t.pnl ?? 0), 0);
  const lossPnl = Math.abs(losses.reduce((s, t) => s + (t.pnl ?? 0), 0));
  const avgWin = wins.length ? winPnl / wins.length : 0;
  const avgLoss = losses.length ? lossPnl / losses.length : 0;
  const best = sells.length ? Math.max(...sells.map((t) => t.pnl ?? 0)) : 0;
  const worst = sells.length ? Math.min(...sells.map((t) => t.pnl ?? 0)) : 0;
  const equityCurve: number[] = [STARTING_BALANCE];
  let run = STARTING_BALANCE;
  for (const t of [...trades].reverse()) {
    if (t.pnl !== null && t.pnl !== undefined) { run += t.pnl; equityCurve.push(run); }
  }
  return {
    totalTrades: sells.length,
    wins: wins.length,
    losses: losses.length,
    winRate: sells.length ? Math.round((wins.length / sells.length) * 100) : 0,
    avgWin, avgLoss, best, worst,
    profitFactor: lossPnl > 0 ? winPnl / lossPnl : winPnl > 0 ? Infinity : 0,
    totalPnl: sells.reduce((s, t) => s + (t.pnl ?? 0), 0),
    equityCurve,
  };
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------
export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    try {
      await ensureSchema(env);

      if (path === '/api/health') {
        const settings = await getSettings(env);
        const checks: Record<string, string> = {};
        for (const [name, u] of Object.entries({
          dexscreener: 'https://api.dexscreener.com/latest/dex/tokens/So11111111111111111111111111111111111111112',
          geckoterminal: 'https://api.geckoterminal.com/api/v2/networks/solana/trending_pools',
          binance_alpha: 'https://www.binance.com/bapi/defi/v1/public/alpha-trade/get-exchange-info',
        })) {
          try { await fetchJson(u, undefined, 8000); checks[name] = 'ok'; } catch { checks[name] = 'down'; }
        }
        return json({ ok: true, mode: settings.mode || 'paper', store: env.SNIPE_DB ? 'd1' : 'memory', checks, secrets: secretsConfigured(env) });
      }

      if (path === '/api/state') {
        const [settings, balance, positions, trades] = await Promise.all([
          getSettings(env), getBalance(env), getPositions(env, 'open'), getTrades(env, 100),
        ]);
        const enriched = await Promise.all(positions.map(async (p) => {
          const last = await livePrice(env, p);
          // Cost basis is entry price × REMAINING qty — not amount_usd, which
          // is the original amount and stops tracking the position after a
          // partial TP1 sell halves the qty (CURL: $1 in, half sold at TP1,
          // $0.50 of cost left — value − $1 would understate the return).
          const cost = p.entry_price * p.qty;
          return { ...p, last_price: last, pnl_usd: last ? last * p.qty - cost : null };
        }));
        const openValue = enriched.reduce((s, p) => s + (p.last_price ? p.last_price * p.qty : p.entry_price * p.qty), 0);
        const realized = trades.reduce((s, t) => s + (t.pnl ?? 0), 0);
        const live = isLive(settings);
        let liveBalances: { sol: number | null; usdt: number | null } | null = null;
        if (live) {
          liveBalances = { sol: null, usdt: null };
          try {
            if (secretsConfigured(env).solana) {
              const conn = solConnection(env);
              const kp = loadKeypair(env.SOLANA_PRIVATE_KEY!);
              liveBalances.sol = (await conn.getBalance(kp.publicKey)) / 1e9;
            }
          } catch { /* best effort */ }
          try {
            if (secretsConfigured(env).binance) {
              const account = await binanceRequest(env, '/api/v3/account', {}, true);
              const row = (account?.balances ?? []).find((b: any) => b?.asset === 'USDT');
              liveBalances.usdt = Number(row?.free ?? 0);
            }
          } catch { /* best effort */ }
        }
        return json({
          ok: true, mode: settings.mode || 'paper', store: env.SNIPE_DB ? 'd1' : 'memory',
          settings, balance, equity: balance + openValue, openValue,
          positions: enriched, trades, realizedPnl: realized,
          dailyLoss: await dailyRealizedLoss(env),
          secrets: secretsConfigured(env), liveBalances,
        });
      }

      if (path === '/api/analytics') {
        const trades = await getTrades(env, 500);
        return json({ ok: true, ...computeAnalytics(trades) });
      }

      if (path === '/api/activity') {
        // The Activity tab's own feed: trade history (newest first) plus
        // the sniper's buy/failure events from its log, so the tab never
        // depends on an endpoint that does not exist.
        const limit = Math.min(Math.max(num(url.searchParams.get('limit'), 100), 1), 200);
        const trades = await getTrades(env, limit);
        const sniper = env.SNIPE_DB
          ? (await env.SNIPE_DB.prepare("SELECT * FROM sniper_log WHERE event IN ('BOUGHT','FAILED','QUEUED_LIVE') ORDER BY id DESC LIMIT 20").all()).results || []
          : [];
        return json({ ok: true, trades, sniper, totalTrades: trades.length });
      }

      if (path === '/api/watchlist' && req.method === 'GET') {
        const { results } = env.SNIPE_DB
          ? await env.SNIPE_DB.prepare('SELECT * FROM watchlist ORDER BY added_at DESC').all()
          : { results: [] };
        const items = await Promise.all((results || []).map(async (w: any) => {
          let price: number | null = null;
          try {
            price = w.source === 'alpha' ? await priceAlpha(w.alpha_symbol) : await priceSolana(w.mint, w.pair_address);
          } catch { /* best effort */ }
          return { ...w, priceUsd: price };
        }));
        return json({ ok: true, items });
      }
      if (path === '/api/watchlist' && req.method === 'POST') {
        const b: any = await req.json().catch(() => ({}));
        if (!b.mint || !b.symbol) return err('mint and symbol are required');
        if (!env.SNIPE_DB) return err('Watchlist needs D1');
        await env.SNIPE_DB.prepare(
          'INSERT OR REPLACE INTO watchlist (mint, symbol, name, chain, source, pair_address, alpha_symbol, icon_url, added_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        ).bind(b.mint, b.symbol, b.name || b.symbol, b.chain || 'solana', b.source || 'solana', b.pairAddress || null, b.alphaSymbol || null, b.iconUrl || null, nowIso()).run();
        return json({ ok: true, added: b.symbol });
      }
      if (path === '/api/watchlist' && req.method === 'DELETE') {
        const mint = url.searchParams.get('mint') || '';
        if (!mint) return err('mint query param required');
        if (env.SNIPE_DB) await env.SNIPE_DB.prepare('DELETE FROM watchlist WHERE mint = ?').bind(mint).run();
        return json({ ok: true, removed: mint });
      }

      if (path === '/api/safety') {
        const mint = url.searchParams.get('mint') || '';
        const pairAddress = url.searchParams.get('pairAddress') || '';
        if (!mint && !pairAddress) return err('mint or pairAddress required');
        const checks: { label: string; ok: boolean | null; detail: string }[] = [];
        let pair: any = null;
        try {
          if (pairAddress) {
            const d = await fetchJson(`https://api.dexscreener.com/latest/dex/pairs/solana/${pairAddress}`);
            pair = d?.pairs?.[0] || d?.pair || null;
          } else {
            const d = await fetchJson(`https://api.dexscreener.com/latest/dex/tokens/${mint}`);
            const pairs: any[] = (d?.pairs || []).sort((a: any, b: any) => num(b?.liquidity?.usd) - num(a?.liquidity?.usd));
            pair = pairs[0] || null;
          }
        } catch { /* pair data unavailable */ }
        if (pair) {
          const liq = num(pair?.liquidity?.usd);
          checks.push({ label: 'Liquidity', ok: liq >= 5000, detail: liq ? `$${Math.round(liq).toLocaleString()} in the top pair` : 'No liquidity data' });
          const created = pair?.pairCreatedAt ? new Date(pair.pairCreatedAt).getTime() : NaN;
          const ageH = Number.isFinite(created) ? (Date.now() - created) / 3600000 : null;
          checks.push({ label: 'Pair age', ok: ageH === null ? null : ageH >= 1, detail: ageH === null ? 'Age unknown' : ageH < 1 ? `${Math.max(1, Math.round(ageH * 60))} minutes old — very fresh` : `${ageH.toFixed(1)} hours old` });
          const txns = (pair?.txns?.h24?.buys || 0) + (pair?.txns?.h24?.sells || 0);
          checks.push({ label: '24h activity', ok: txns >= 10, detail: `${txns} transactions in 24h` });
          const chg = num(pair?.priceChange?.h24);
          checks.push({ label: '24h price move', ok: Math.abs(chg) < 80, detail: `${chg >= 0 ? '+' : ''}${chg.toFixed(1)}% in 24h` });
        } else {
          checks.push({ label: 'DexScreener pair', ok: null, detail: 'No pair found for this mint yet — it may be too new to trade on a DEX.' });
        }
        let mintAuthority: string | null = null;
        let freezeAuthority: string | null = null;
        let mintAuthChecked = false;
        if (mint) {
          try {
            const conn = solConnection(env);
            const info: any = await conn.getParsedAccountInfo(new PublicKey(mint));
            const parsed = info?.value?.data?.parsed?.info;
            if (parsed) {
              mintAuthChecked = true;
              mintAuthority = parsed.mintAuthority ?? null;
              freezeAuthority = parsed.freezeAuthority ?? null;
            }
          } catch { /* RPC unavailable */ }
        }
        if (mintAuthChecked) {
          checks.push({ label: 'Mint authority', ok: mintAuthority === null, detail: mintAuthority ? `Still active (${mintAuthority.slice(0, 8)}…) — supply can be increased` : 'Renounced — no new minting possible' });
          checks.push({ label: 'Freeze authority', ok: freezeAuthority === null, detail: freezeAuthority ? `Still active (${freezeAuthority.slice(0, 8)}…) — holders can be frozen` : 'Renounced — holders cannot be frozen' });
        } else {
          checks.push({ label: 'Mint / freeze authority', ok: null, detail: 'Could not read the mint account from Solana RPC right now.' });
        }
        return json({ ok: true, pair: pair ? mapDexPair(pair) : null, checks });
      }

      // ---- Pump.fun sniper routes (state lives in D1; the DO owns detection) ----
      if (path === '/api/sniper/feed') {
        // One row per mint, latest detection wins (GROUP BY + MAX: SQLite
        // returns the bare columns from the row that produced the MAX).
        // The table PK already enforces this, but the endpoint guarantees
        // the invariant even if the schema ever drifts.
        const { results } = env.SNIPE_DB
          ? await env.SNIPE_DB.prepare(
              'SELECT mint, symbol, name, image_uri, mcap, price_usd, source, MAX(detected_at) AS detected_at, MAX(created_timestamp) AS created_timestamp FROM sniper_feed GROUP BY mint ORDER BY detected_at DESC LIMIT 50',
            ).all()
          : { results: [] };
        return json({ ok: true, tokens: results || [] });
      }
      if (path === '/api/sniper/log') {
        // ?event=BOUGHT|DETECTED|SKIPPED|FILTERED|FAILED|QUEUED_LIVE filters
        // to one event type (a BOUGHT row is otherwise buried within seconds:
        // detections stream at ~2 rows/sec, so the latest-100 window only
        // covers about a minute). ?limit= caps at 500.
        const limit = Math.min(Math.max(num(url.searchParams.get('limit'), 100), 1), 500);
        const event = (url.searchParams.get('event') || '').toUpperCase();
        const ALLOWED_EVENTS = ['BOUGHT', 'DETECTED', 'SKIPPED', 'FILTERED', 'FAILED', 'QUEUED_LIVE', 'PRICE_MISMATCH'];
        const { results } = env.SNIPE_DB
          ? event && ALLOWED_EVENTS.includes(event)
            ? await env.SNIPE_DB.prepare('SELECT * FROM sniper_log WHERE event = ? ORDER BY id DESC LIMIT ?').bind(event, limit).all()
            : await env.SNIPE_DB.prepare('SELECT * FROM sniper_log ORDER BY id DESC LIMIT ?').bind(limit).all()
          : { results: [] };
        return json({ ok: true, log: results || [] });
      }
      if (path === '/api/sniper/settings' && req.method === 'GET') {
        const settings = await getSettings(env);
        const out: Record<string, string> = {};
        for (const k of SNIPER_ALLOWED) out[k] = settings[k];
        let status: any = { wsConnected: false, lastPollAt: null };
        const stub = sniperStub(env);
        if (stub) {
          try {
            const r = await stub.fetch(new Request('https://sniper/status', { method: 'GET' }));
            status = await r.json();
          } catch { /* DO unreachable — status unknown, D1 feed still works */ }
        }
        return json({ ok: true, settings: out, status });
      }
      if (path === '/api/sniper/settings' && req.method === 'POST') {
        const b: any = await req.json().catch(() => ({}));
        const patch: Record<string, string> = {};
        for (const k of SNIPER_ALLOWED) if (b[k] !== undefined) patch[k] = String(b[k]);
        await setSettings(env, patch);
        const stub = sniperStub(env);
        if (stub && patch.sniper_enabled === '1') {
          try { await stub.fetch(new Request('https://sniper/connect', { method: 'POST' })); } catch { /* best effort */ }
        }
        return json({ ok: true, settings: await getSettings(env) });
      }
      if (path === '/api/sniper/test' && req.method === 'POST') {
        const b: any = await req.json().catch(() => ({}));
        const forceBuy = b.forceBuy === true;
        const settings = await getSettings(env);
        // 1) Force one detection cycle through the fallback poll path (DO alarm path).
        let detected = 0; let detectPath = 'poll'; let detectError = '';
        const stub = sniperStub(env);
        if (stub) {
          try {
            const r = await stub.fetch(new Request('https://sniper/detect', { method: 'POST' }));
            const d: any = await r.json();
            detected = num(d?.detected, 0);
          } catch (e: any) { detectError = e?.message || 'SniperRoom unreachable'; }
        } else {
          detectError = 'SniperRoom DO binding is not configured on this Worker';
        }
        // 2) Optional forced paper buy of the newest just-listed pump token.
        let bought: any = null;
        if (forceBuy) {
          if (settings.kill_switch === '1') return err('Kill switch is ON — sniper test buy refused.', 400);
          if (!env.SNIPE_DB) return err('Sniper test buy needs D1.', 400);
          const { results } = await env.SNIPE_DB.prepare('SELECT * FROM sniper_feed ORDER BY detected_at DESC LIMIT 5').all();
          const held = new Set((await getPositions(env, 'open')).map((p) => p.mint));
          const pick = (results || []).find((t: any) => t.price_usd > 0 && !held.has(t.mint));
          if (!pick) return json({ ok: false, detected, detectPath, error: 'No buyable just-listed pump token in the feed yet — run the test again after the next poll.', detectError: detectError || undefined }, 400);
          try {
            const r = await doBuy(env, {
              symbol: pick.symbol, name: pick.name, mint: pick.mint, chain: 'solana', source: 'pumpfun',
              priceUsd: pick.price_usd, amountUsd: num(settings.sniper_buy_usd, 1),
              alphaSymbol: null, pairAddress: null,
            });
            bought = { positionId: r.positionId, symbol: pick.symbol, entry: r.entry, qty: r.qty, mint: pick.mint };
            await sniperLog(env, String(pick.mint), String(pick.symbol), 'BOUGHT', `Sniper test forced paper buy $${num(settings.sniper_buy_usd, 1)} @ $${r.entry} (position #${r.positionId}).`, 'test');
          } catch (e: any) {
            return json({ ok: false, detected, detectPath, error: `Test buy failed: ${e?.message || 'unknown error'}`, detectError: detectError || undefined }, 400);
          }
        }
        const feed = env.SNIPE_DB
          ? (await env.SNIPE_DB.prepare('SELECT * FROM sniper_feed ORDER BY detected_at DESC LIMIT 10').all()).results
          : [];
        return json({ ok: true, detected, detectPath, detectError: detectError || undefined, bought, feed: feed || [] });
      }

      if (path === '/api/scanner/solana') return json(await scanSolana(url));
      if (path === '/api/scanner/alpha') return json(await scanAlpha());

      if (path === '/api/klines') {
        const symbol = url.searchParams.get('symbol') || '';
        const interval = url.searchParams.get('interval') || '15m';
        if (!symbol) return err('symbol required');
        const d = await fetchJson(`https://www.binance.com/bapi/defi/v1/public/alpha-trade/klines?symbol=${encodeURIComponent(symbol)}&interval=${interval}&limit=48`);
        const closes = (d?.data || []).map((k: any) => num(k[4]));
        return json({ ok: true, closes });
      }

      if (path === '/api/pair') {
        const addr = url.searchParams.get('address') || '';
        if (!addr) return err('address required');
        const d = await fetchJson(`https://api.dexscreener.com/latest/dex/pairs/solana/${addr}`);
        const p = d?.pairs?.[0] || d?.pair;
        if (!p) return json({ ok: false, error: 'pair not found on DexScreener' });
        return json({ ok: true, pair: mapDexPair(p) });
      }

      if (path === '/api/ohlcv') {
        const addr = url.searchParams.get('address') || '';
        if (!addr) return err('address required');
        // Minute candles: hourly gives a 2-hour-old token only ~2 points —
        // 48 one-minute candles is a real chart. GeckoTerminal rate-limits
        // the Worker's egress IP (HTTP 429); the app falls back to calling
        // this same endpoint directly from the user's device.
        const d = await fetchJson(`https://api.geckoterminal.com/api/v2/networks/solana/pools/${addr}/ohlcv/minute?aggregate=1&limit=48`);
        const closes = (d?.data?.attributes?.ohlcv_list || []).map((c: any) => num(c[4]));
        return json({ ok: true, closes });
      }

      if (path === '/api/tick' && req.method === 'POST') {
        return json({ ok: true, ...(await runTick(env)) });
      }

      if (path === '/api/buy' && req.method === 'POST') {
        const b: any = await req.json().catch(() => ({}));
        try {
          const r = await doBuy(env, b);
          return json({ ok: true, ...r });
        } catch (e: any) {
          return err(e?.message || 'Buy failed', 400);
        }
      }

      if ((path === '/api/sell' || path === '/api/close') && req.method === 'POST') {
        const b: any = await req.json().catch(() => ({}));
        const id = num(b.positionId);
        const settings = await getSettings(env);
        const open = await getPositions(env, 'open');
        const p = open.find((x) => x.id === id);
        if (!p) return err('Open position not found.');
        const live = p.live === 1; // live positions always sell for real
        const pct = path === '/api/close' ? 1 : Math.min(1, Math.max(0.01, num(b.pct, 1)));
        try {
          // Price fallback chain (honest, in order): fresh live quote →
          // last known SANE price the engine stored → entry price, and ONLY
          // entry when no price was ever recorded. The old code fell back
          // straight to entry, so 5 manual closes on 2026-12-02 all booked
          // exactly $0 P&L while the tokens had moved. Which fallback was
          // used is recorded in the trade note.
          const liveNow = await livePrice(env, p);
          let price: number;
          let priceBasis: string;
          if (liveNow && liveNow > 0) {
            price = liveNow; priceBasis = 'live quote';
          } else if (p.last_price && p.last_price > 0) {
            price = p.last_price; priceBasis = `last known price $${p.last_price} (no fresh quote)`;
          } else {
            price = p.entry_price; priceBasis = 'entry price (no live price ever recorded)';
          }
          // Same sanity guard as the auto-exits: refuse a wild quote even
          // when the user taps Close — a 439,000× quote is a bad quote.
          const chk = checkExitPrice(p.entry_price, price);
          if (!chk.ok) {
            return err(`Sell refused: ${priceBasis} $${price} vs entry $${p.entry_price} — ${chk.reason}. This looks like a bad quote, not a real move. Position kept open; try again when the quote normalises.`, 400);
          }
          const sellQty = p.qty * pct;
          const cost = p.amount_usd * pct;
          let proceeds = sellQty * price;
          let note = `Manual ${live ? 'LIVE' : 'paper'} sell — ${Math.round(pct * 100)}% @ $${price} (${priceBasis})`;
          if (live && p.source === 'alpha') {
            if (!p.spot_symbol) return err('Alpha position has no spot symbol — cannot sell live.');
            const r = await binanceSellFraction(env, p.spot_symbol, pct);
            proceeds = r.executedQty * (r.avgPrice || price);
            note = `Manual LIVE sell — Binance order #${r.orderId}`;
          } else if (live) {
            const r = await liveJupiterSell(env, p.mint, pct, num(settings.max_price_impact_pct, 5));
            const solPrice = await solPriceUsd();
            proceeds = r.solReceived * solPrice;
            note = `Manual LIVE sell — Jupiter ${r.signature}`;
          }
          if (!live) {
            const balance = await getBalance(env);
            await setBalance(env, balance + proceeds);
          }
          const remaining = p.qty - sellQty;
          if (remaining <= 0.00000001) await updatePosition(env, p.id, { status: 'closed', qty: 0 });
          else await updatePosition(env, p.id, { qty: remaining, amount_usd: p.amount_usd * (1 - pct) });
          await addTrade(env, { symbol: p.symbol, side: `SELL (${live ? 'LIVE' : 'PAPER'})`, price, qty: sellQty, amount_usd: proceeds, pnl: proceeds - cost, note });
          return json({ ok: true, price, proceeds, pnl: proceeds - cost, live });
        } catch (e: any) {
          return err(e?.message || 'Sell failed', 400);
        }
      }

      // ---- Mode switch (the core request) ----
      if (path === '/api/mode' && req.method === 'POST') {
        const b: any = await req.json().catch(() => ({}));
        const target = String(b.mode || '').toLowerCase();
        if (target !== 'paper' && target !== 'live') return err("mode must be 'paper' or 'live'");
        const settings = await getSettings(env);
        if (target === 'paper') {
          // One tap back to paper — no confirmation needed. Live stops immediately.
          await setSettings(env, { mode: 'paper' });
          return json({ ok: true, mode: 'paper', note: 'Back to paper — no real funds move. Live trading is off.' });
        }
        // Switch to LIVE — requires everything, or a clear refusal.
        const missing: string[] = [];
        const sec = secretsConfigured(env);
        if (!sec.solana) missing.push('SOLANA_PRIVATE_KEY Worker secret is not configured');
        if (b.confirm !== true) missing.push('confirm: true is required in the request body');
        if (b.iUnderstandRisk !== true) missing.push('iUnderstandRisk: true is required — you must confirm you understand real money is at risk');
        if (settings.kill_switch === '1') missing.push('Kill switch is ON — turn it off before going live');
        if (missing.length) {
          return json({ ok: false, mode: settings.mode || 'paper', error: 'Cannot switch to LIVE yet.', missing }, 400);
        }
        await setSettings(env, { mode: 'live' });
        return json({
          ok: true, mode: 'live', secrets: sec,
          note: 'LIVE MODE IS ON — real money is at risk. Solana trades execute via Jupiter; Alpha trades via Binance Spot. Caps apply: max trade $' + (settings.live_max_trade_usd || '5') + ', daily loss $' + (settings.live_daily_loss_usd || '20') + '. Switch back to paper any time.',
        });
      }

      if (path === '/api/settings' && req.method === 'POST') {
        const b: any = await req.json().catch(() => ({}));
        const allowed = ['trade_size_usd', 'sl_pct', 'tp1_pct', 'tp1_sell_pct', 'tp2_pct', 'max_positions', 'daily_loss_limit_usd', 'auto_trade', 'live_max_trade_usd', 'live_daily_loss_usd', 'max_price_impact_pct', ...SNIPER_ALLOWED];
        const patch: Record<string, string> = {};
        for (const k of allowed) if (b[k] !== undefined) patch[k] = String(b[k]);
        await setSettings(env, patch);
        return json({ ok: true, settings: await getSettings(env) });
      }

      if (path === '/api/killswitch' && req.method === 'POST') {
        const b: any = await req.json().catch(() => ({}));
        const on = b.on === true || b.on === '1' || b.on === 1;
        await setSettings(env, { kill_switch: on ? '1' : '0' });
        return json({ ok: true, killSwitch: on });
      }

      if (path === '/api/reset' && req.method === 'POST') {
        const settings = await getSettings(env);
        if (isLive(settings)) return err('Reset is paper-only. Switch back to paper first.', 400);
        const openLive = (await getPositions(env, 'open')).filter((p) => p.live === 1);
        if (openLive.length) return err(`Cannot reset: ${openLive.length} LIVE position(s) still open (${openLive.map((p) => p.symbol).join(', ')}). Close them first — reset only clears paper history.`, 400);
        if (env.SNIPE_DB) {
          await env.SNIPE_DB.exec('DELETE FROM positions; DELETE FROM trades; UPDATE account SET balance = 10000 WHERE id = 1;');
        } else { mem.positions = []; mem.trades = []; mem.balance = STARTING_BALANCE; }
        await setSettings(env, { kill_switch: '0' });
        return json({ ok: true, balance: STARTING_BALANCE });
      }

      if (path === '/' || path === '/api') {
        return json({ ok: true, name: 'Snipe Spirit (Cloudflare)', version: '4.0.0', endpoints: ['/api/health', '/api/state', '/api/scanner/solana', '/api/scanner/alpha', '/api/buy', '/api/sell', '/api/close', '/api/tick', '/api/mode', '/api/settings', '/api/killswitch', '/api/reset', '/api/analytics', '/api/activity', '/api/watchlist', '/api/safety', '/api/sniper/feed', '/api/sniper/log', '/api/sniper/settings', '/api/sniper/test'] });
      }
      return err('Not found', 404);
    } catch (e: any) {
      return err(e?.message || 'Worker error', 500);
    }
  },

  // Cron: every 1 minute — runs the SL/TP engine + auto-buy (paper or live).
  async scheduled(_event: any, env: Env) {
    try { await ensureSchema(env); await runTick(env); } catch { /* cron must never throw */ }
  },
};
