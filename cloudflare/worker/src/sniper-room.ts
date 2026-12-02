/**
 * SniperRoom — Durable Object for the pump.fun instant sniper.
 * ============================================================
 * One global instance ("global") holds a long-lived WebSocket to
 * PumpPortal's public data feed (wss://pumpportal.fun/api/data,
 * subscribeNewToken) for near-instant new-token events, and an alarm
 * every 15s that polls pump.fun's public newest-coins endpoint as a
 * fallback when the WS is down.
 *
 * Detection path is recorded per token ("ws" or "poll") — the UI and
 * README never claim "instant" when the fallback poll detected it.
 *
 * The DO writes detections + decisions to D1 (sniper_feed / sniper_log)
 * so the main Worker and the frontend can read them even if this DO
 * is restarted. Paper auto-buys are executed here directly against D1
 * (virtual balance, same SL/TP1/TP2 staging as the main engine).
 * Live snipes are NEVER executed here: they are queued in D1
 * (sniper_pending) and executed by the main Worker's cron tick, which
 * owns the Jupiter/Binance live paths and their caps.
 *
 * Safety: sniper defaults OFF; kill switch + daily-loss limit stop it;
 * a mint is never sniped twice (dedupe by mint in D1).
 */

import { supplyToTokens } from './pricing';

export interface SniperEnv {
  SNIPE_DB?: any;
}

const PUMP_NEWEST =
  'https://frontend-api-v3.pump.fun/coins?offset=0&limit=10&sort=created_timestamp&order=DESC&includeNsfw=false';
const PUMPPORTAL_WS = 'wss://pumpportal.fun/api/data';
const STARTING_BALANCE = 10000;

const num = (v: unknown, d = 0) => {
  // A missing value (null / undefined / '') must use the default: Number(null)
  // is 0, which silently turned defaults into 0 (e.g. a missing total_supply
  // became 0 instead of the standard 1,000,000,000). An explicit 0 still
  // means 0.
  if (v === null || v === undefined || v === '') return d;
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};
const nowIso = () => new Date().toISOString();

async function fetchJson(url: string, timeoutMs = 9000): Promise<any> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      signal: ctl.signal,
      headers: { Accept: 'application/json', 'User-Agent': 'SnipeSpirit-Sniper/4.0 (cloudflare-do)' },
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`HTTP ${r.status}: ${text.slice(0, 200)}`);
    return JSON.parse(text);
  } finally {
    clearTimeout(t);
  }
}

async function solPriceUsd(): Promise<number> {
  try {
    const d = await fetchJson('https://api.dexscreener.com/latest/dex/tokens/So11111111111111111111111111111111111111112', 8000);
    const pairs: any[] = (d?.pairs || []).filter(
      (p: any) => p?.chainId === 'solana' && (p?.quoteToken?.symbol === 'USDC' || p?.quoteToken?.symbol === 'USDT'),
    );
    pairs.sort((a: any, b: any) => num(b?.liquidity?.usd) - num(a?.liquidity?.usd));
    const price = num(pairs[0]?.priceUsd);
    if (price > 0) return price;
  } catch {
    /* fall through */
  }
  return 130;
}

export interface PumpToken {
  mint: string;
  name: string;
  symbol: string;
  image_uri?: string | null;
  mcap?: number;
  priceUsd?: number;
  /** Which source priced this token — the exit engine prefers the same one.
   *  'curve' = bonding-curve reserves, 'dexscreener' = DexScreener enrichment,
   *  'mcap' = market-cap / supply fallback, 'portal' = PumpPortal's own price. */
  priceSource?: 'curve' | 'dexscreener' | 'mcap' | 'portal';
  created_timestamp?: number;
}

/** Normalise a pump.fun v3 coin row into our token shape. */
function mapPumpCoin(c: any, solPrice: number): PumpToken | null {
  const mint = String(c?.mint || '');
  if (!mint) return null;
  const vsol = num(c?.virtual_sol_reserves);
  const vtok = num(c?.virtual_token_reserves);
  let priceUsd = 0;
  let priceSource: PumpToken['priceSource'];
  if (vsol > 0 && vtok > 0) {
    // The list API reports reserves in human units (SOL / tokens), so
    // (vsol/vtok) × SOL price is the per-token price directly.
    priceUsd = (vsol / vtok) * solPrice;
    priceSource = 'curve';
  }
  if (!(priceUsd > 0)) {
    const mc = num(c?.usd_market_cap);
    // total_supply is reported in RAW units (1e15 for a 1e9-token supply).
    // Dividing the market cap by it priced tokens 1e6× too low — yellbag
    // entered at $2.416e-12 this way. Normalise to tokens first.
    const supply = supplyToTokens(num(c?.total_supply, 1_000_000_000));
    if (mc > 0 && supply > 0) {
      priceUsd = mc / supply;
      priceSource = 'mcap';
    }
  }
  return {
    mint,
    name: String(c?.name || '?'),
    symbol: String(c?.symbol || '?'),
    image_uri: c?.image_uri || null,
    mcap: num(c?.usd_market_cap) || undefined,
    priceUsd: priceUsd > 0 ? priceUsd : undefined,
    priceSource,
    created_timestamp: num(c?.created_timestamp) || undefined,
  };
}

/** Normalise a PumpPortal WS new-token message into our token shape. */
function mapPortalToken(m: any, solPrice: number): PumpToken | null {
  const mint = String(m?.mint || m?.tokenMint || '');
  if (!mint) return null;
  const mcSol = num(m?.marketCapSol);
  const mcap = mcSol > 0 ? mcSol * solPrice : num(m?.marketCap) || undefined;
  let priceUsd = num(m?.priceUsd) || undefined;
  let priceSource: PumpToken['priceSource'];
  if (priceUsd) priceSource = 'portal';
  if (!priceUsd && mcap) {
    // Same raw-supply normalisation as mapPumpCoin — never divide a market
    // cap by raw units (1e15), or the price comes out 1e6× too low.
    const supply = supplyToTokens(num(m?.supply, 1_000_000_000));
    if (supply > 0) {
      priceUsd = mcap / supply;
      priceSource = 'mcap';
    }
  }
  return {
    mint,
    name: String(m?.name || '?'),
    symbol: String(m?.symbol || '?'),
    image_uri: m?.image || m?.image_uri || null,
    mcap,
    priceUsd,
    priceSource,
    created_timestamp: Date.now(),
  };
}

/** Fill in a price/mcap from DexScreener for tokens the bonding-curve math
 *  could not price (brand-new coins often report no reserves yet). One call
 *  covers many mints. Never invents a $0 price — a token that still has no
 *  price keeps priceUsd undefined and is shown as "price pending". */
async function enrichPrices(tokens: PumpToken[]): Promise<void> {
  const need = tokens.filter((t) => !t.priceUsd || t.priceUsd <= 0);
  if (!need.length) return;
  try {
    const mints = need.map((t) => t.mint).join(',');
    const d = await fetchJson(`https://api.dexscreener.com/latest/dex/tokens/${encodeURIComponent(mints)}`, 8000);
    const byMint = new Map<string, any>();
    for (const p of d?.pairs || []) {
      const m = p?.baseToken?.address;
      if (!m) continue;
      const cur = byMint.get(m);
      if (!cur || num(p?.liquidity?.usd) > num(cur?.liquidity?.usd)) byMint.set(m, p);
    }
    for (const t of need) {
      const p = byMint.get(t.mint);
      if (!p) continue;
      const price = num(p?.priceUsd);
      if (price > 0) {
        t.priceUsd = price;
        t.priceSource = 'dexscreener';
      }
      const mc = num(p?.marketCap) || num(p?.fdv);
      if (mc > 0) t.mcap = mc;
    }
  } catch {
    /* enrichment is best-effort; the token stays price-pending */
  }
}

export class SniperRoom {
  private state: DurableObjectState;
  private env: SniperEnv;
  private ws: WebSocket | null = null;
  private wsConnected = false;
  private lastWsAt: string | null = null;
  private lastPollAt: string | null = null;
  private lastPollCount = 0;
  private connecting = false;

  constructor(state: DurableObjectState, env: SniperEnv) {
    this.state = state;
    this.env = env;
    // Resume the 15s poll alarm on wake-up; WS reconnects lazily on first fetch.
    this.state.blockConcurrencyWhile(async () => {
      const alarm = await this.state.storage.getAlarm();
      if (!alarm) await this.state.storage.setAlarm(Date.now() + 15000);
      this.lastWsAt = ((await this.state.storage.get<string>('lastWsAt')) as string) || null;
      this.lastPollAt = ((await this.state.storage.get<string>('lastPollAt')) as string) || null;
    });
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    try {
      if (path.endsWith('/status')) {
        return Response.json({
          ok: true,
          wsConnected: this.wsConnected,
          wsUrl: PUMPPORTAL_WS,
          lastWsAt: this.lastWsAt,
          lastPollAt: this.lastPollAt,
          lastPollCount: this.lastPollCount,
          fallbackPollSeconds: 15,
        });
      }
      if (path.endsWith('/detect') && req.method === 'POST') {
        const n = await this.pollCycle('poll');
        return Response.json({ ok: true, detected: n, wsConnected: this.wsConnected, path: 'poll' });
      }
      if (path.endsWith('/connect') && req.method === 'POST') {
        this.connectWs();
        return Response.json({ ok: true, connecting: true });
      }
      return Response.json({ ok: true, wsConnected: this.wsConnected, lastPollAt: this.lastPollAt });
    } catch (e: any) {
      return Response.json({ ok: false, error: e?.message || 'SniperRoom error' }, { status: 500 });
    }
  }

  async alarm(): Promise<void> {
    try {
      await this.pollCycle('poll');
    } catch {
      /* alarm must never throw */
    }
    try {
      await this.state.storage.setAlarm(Date.now() + 15000);
    } catch {
      /* ignore */
    }
    if (!this.wsConnected && !this.connecting) this.connectWs();
  }

  // -- WebSocket -----------------------------------------------------------
  private connectWs() {
    if (this.connecting || this.wsConnected) return;
    this.connecting = true;
    try {
      const ws = new WebSocket(PUMPPORTAL_WS);
      this.ws = ws;
      ws.addEventListener('open', () => {
        this.wsConnected = true;
        this.connecting = false;
        this.lastWsAt = nowIso();
        void this.state.storage.put('lastWsAt', this.lastWsAt);
        try {
          ws.send(JSON.stringify({ method: 'subscribeNewToken' }));
        } catch {
          /* ignore */
        }
      });
      ws.addEventListener('message', (ev: MessageEvent) => {
        void this.onWsMessage(ev);
      });
      const drop = () => {
        this.wsConnected = false;
        this.connecting = false;
        if (this.ws === ws) this.ws = null;
      };
      ws.addEventListener('close', drop);
      ws.addEventListener('error', drop);
    } catch {
      this.connecting = false;
      this.wsConnected = false;
    }
  }

  private async onWsMessage(ev: MessageEvent) {
    try {
      const data = typeof ev.data === 'string' ? JSON.parse(ev.data) : null;
      if (!data || typeof data !== 'object') return;
      // PumpPortal sends new-token payloads directly, or wrapped with txType.
      const payload = data.txType === 'create' ? data : data.mint ? data : null;
      if (!payload) return;
      const sol = await solPriceUsd();
      const token = mapPortalToken(payload, sol);
      if (!token) return;
      if (!token.priceUsd) await enrichPrices([token]);
      await this.processToken(token, 'ws');
    } catch {
      /* a bad WS frame must never kill the room */
    }
  }

  // -- Fallback poll ---------------------------------------------------------
  private async pollCycle(source: 'poll'): Promise<number> {
    const sol = await solPriceUsd();
    const rows = await fetchJson(PUMP_NEWEST, 12000);
    const list: any[] = Array.isArray(rows) ? rows : [];
    this.lastPollAt = nowIso();
    this.lastPollCount = list.length;
    await this.state.storage.put('lastPollAt', this.lastPollAt);
    const mapped: PumpToken[] = [];
    for (const row of list) {
      const token = mapPumpCoin(row, sol);
      if (token) mapped.push(token);
    }
    // Price the ones the bonding-curve math could not price before storing.
    await enrichPrices(mapped);
    let n = 0;
    for (const token of mapped) {
      const isNew = await this.processToken(token, source);
      if (isNew) n++;
    }
    return n;
  }

  // -- Shared detection / filter / buy --------------------------------------
  private async ensureSchema() {
    const db = this.env.SNIPE_DB;
    if (!db) return;
    await db.exec(
      "CREATE TABLE IF NOT EXISTS sniper_feed (mint TEXT PRIMARY KEY, symbol TEXT, name TEXT, image_uri TEXT, mcap REAL, price_usd REAL, source TEXT, detected_at TEXT, created_timestamp INTEGER);" +
        "CREATE TABLE IF NOT EXISTS sniper_log (id INTEGER PRIMARY KEY AUTOINCREMENT, mint TEXT, symbol TEXT, event TEXT, detail TEXT, source TEXT, created_at TEXT);" +
        "CREATE TABLE IF NOT EXISTS sniper_pending (mint TEXT PRIMARY KEY, symbol TEXT, name TEXT, payload TEXT, created_at TEXT);" +
        "CREATE TABLE IF NOT EXISTS watchlist (mint TEXT PRIMARY KEY, symbol TEXT, name TEXT, chain TEXT, source TEXT, pair_address TEXT, alpha_symbol TEXT, icon_url TEXT, added_at TEXT);",
    );
  }

  private async getSettings(): Promise<Record<string, string>> {
    const db = this.env.SNIPE_DB;
    const defaults: Record<string, string> = {
      mode: 'paper',
      trade_size_usd: '1',
      sl_pct: '20',
      tp1_pct: '100',
      tp1_sell_pct: '50',
      tp2_pct: '300',
      max_positions: '3',
      daily_loss_limit_usd: '200',
      live_daily_loss_usd: '20',
      live_max_trade_usd: '5',
      kill_switch: '0',
      sniper_enabled: '0',
      sniper_buy_usd: '1',
      sniper_max_mcap_usd: '50000',
      sniper_min_liquidity_usd: '0',
      sniper_slippage_bps: '300',
      sniper_cooldown_sec: '60',
      sniper_max_per_hour: '5',
    };
    if (!db) return defaults;
    try {
      const { results } = await db.prepare('SELECT key, value FROM settings').all();
      for (const r of results || []) defaults[r.key as string] = String(r.value);
    } catch {
      /* ignore */
    }
    return defaults;
  }

  private async log(mint: string, symbol: string, event: string, detail: string, source: string) {
    const db = this.env.SNIPE_DB;
    if (!db) return;
    try {
      await db
        .prepare('INSERT INTO sniper_log (mint, symbol, event, detail, source, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(mint, symbol, event, detail, source, nowIso())
        .run();
    } catch {
      /* ignore */
    }
  }

  /** Returns true when the mint was newly inserted into the feed. */
  private async processToken(token: PumpToken, source: 'ws' | 'poll'): Promise<boolean> {
    await this.ensureSchema();
    const db = this.env.SNIPE_DB;
    if (!db) return false;
    const ageSec =
      token.created_timestamp && token.created_timestamp > 0
        ? Math.max(0, Math.round(Date.now() / 1000 - token.created_timestamp))
        : null;
    // Atomic upsert: INSERT OR IGNORE + changes count replaces the old
    // SELECT-then-INSERT, which could race (WS + poll for the same mint in
    // the same instant) and either duplicate the feed row or abort the
    // poll cycle on a PK conflict.
    const r = await db
      .prepare(
        'INSERT OR IGNORE INTO sniper_feed (mint, symbol, name, image_uri, mcap, price_usd, source, detected_at, created_timestamp) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .bind(
        token.mint,
        token.symbol,
        token.name,
        token.image_uri ?? null,
        token.mcap ?? null,
        token.priceUsd ?? null,
        source,
        nowIso(),
        token.created_timestamp ?? null,
      )
      .run();
    const inserted = num((r.meta as any)?.changes, 0) > 0;
    if (!inserted) {
      // Already seen: refresh price/mcap/icon but do not re-evaluate or re-buy.
      await db
        .prepare('UPDATE sniper_feed SET price_usd = COALESCE(?, price_usd), mcap = COALESCE(?, mcap), image_uri = COALESCE(?, image_uri) WHERE mint = ?')
        .bind(token.priceUsd ?? null, token.mcap ?? null, token.image_uri ?? null, token.mint)
        .run();
      return false;
    }
    await this.log(token.mint, token.symbol, 'DETECTED', `New pump.fun token — mcap ${token.mcap ? '$' + Math.round(token.mcap).toLocaleString() : 'n/a'}${ageSec !== null ? `, age ${ageSec}s` : ''}`, source);
    // Keep the feed bounded: latest 50 unique mints only (matches the
    // /api/sniper/feed cap, so old rows never linger or re-surface).
    await db
      .prepare('DELETE FROM sniper_feed WHERE mint NOT IN (SELECT mint FROM sniper_feed ORDER BY detected_at DESC LIMIT 50)')
      .run();

    const settings = await this.getSettings();
    if (settings.sniper_enabled !== '1') {
      await this.log(token.mint, token.symbol, 'SKIPPED', 'Sniper is OFF — detected only, no buy attempted.', source);
      return true;
    }
    if (settings.kill_switch === '1') {
      await this.log(token.mint, token.symbol, 'SKIPPED', 'Kill switch is ON.', source);
      return true;
    }
    // Filters.
    const maxMcap = num(settings.sniper_max_mcap_usd, 50000);
    if (token.mcap && token.mcap > maxMcap) {
      await this.log(token.mint, token.symbol, 'FILTERED', `Market cap $${Math.round(token.mcap).toLocaleString()} exceeds max entry $${maxMcap.toLocaleString()}.`, source);
      return true;
    }
    if (!token.priceUsd || token.priceUsd <= 0) {
      await this.log(token.mint, token.symbol, 'FILTERED', 'No usable entry price from the bonding curve yet.', source);
      return true;
    }
    // Cooldown + hourly cap.
    const cooldownSec = num(settings.sniper_cooldown_sec, 60);
    const lastBuy = await db
      .prepare("SELECT created_at FROM sniper_log WHERE event = 'BOUGHT' ORDER BY id DESC LIMIT 1")
      .first();
    if (lastBuy?.created_at && Date.now() - new Date(String(lastBuy.created_at)).getTime() < cooldownSec * 1000) {
      await this.log(token.mint, token.symbol, 'SKIPPED', `Cooldown: last snipe was under ${cooldownSec}s ago.`, source);
      return true;
    }
    const hourAgo = new Date(Date.now() - 3600_000).toISOString();
    const hourRow = await db
      .prepare("SELECT COUNT(*) AS c FROM sniper_log WHERE event = 'BOUGHT' AND created_at >= ?")
      .bind(hourAgo)
      .first();
    if (num(hourRow?.c, 0) >= num(settings.sniper_max_per_hour, 5)) {
      await this.log(token.mint, token.symbol, 'SKIPPED', `Hourly cap reached (${settings.sniper_max_per_hour} snipes/hour).`, source);
      return true;
    }
    // Daily loss limit.
    const today = nowIso().slice(0, 10);
    const { results: trades } = await db.prepare('SELECT pnl, created_at FROM trades ORDER BY id DESC LIMIT 500').all();
    const loss = (trades || [])
      .filter((t: any) => String(t.created_at || '').slice(0, 10) === today && num(t.pnl) < 0)
      .reduce((s: number, t: any) => s + Math.abs(num(t.pnl)), 0);
    const limit =
      settings.mode === 'live' ? num(settings.live_daily_loss_usd, 20) : num(settings.daily_loss_limit_usd, 200);
    if (loss >= limit) {
      await this.log(token.mint, token.symbol, 'SKIPPED', `Daily loss limit reached ($${loss.toFixed(2)} / $${limit}).`, source);
      return true;
    }
    const openRow = await db.prepare("SELECT COUNT(*) AS c FROM positions WHERE status = 'open'").first();
    if (num(openRow?.c, 0) >= num(settings.max_positions, 3)) {
      await this.log(token.mint, token.symbol, 'SKIPPED', `Max open positions reached (${settings.max_positions}).`, source);
      return true;
    }

    const buyUsd =
      settings.mode === 'live'
        ? Math.min(num(settings.sniper_buy_usd, 1), num(settings.live_max_trade_usd, 5))
        : num(settings.sniper_buy_usd, num(settings.trade_size_usd, 1));
    if (settings.mode === 'live') {
      // Live execution stays with the main Worker cron tick (Jupiter path).
      await db
        .prepare('INSERT OR REPLACE INTO sniper_pending (mint, symbol, name, payload, created_at) VALUES (?, ?, ?, ?, ?)')
        .bind(
          token.mint,
          token.symbol,
          token.name,
          JSON.stringify({ ...token, amountUsd: buyUsd, source }),
          nowIso(),
        )
        .run();
      await this.log(token.mint, token.symbol, 'QUEUED_LIVE', `Passed filters — queued for live Jupiter buy of $${buyUsd} (main Worker executes it).`, source);
      return true;
    }

    // PAPER buy — virtual balance, same staged exits as the main engine.
    try {
      const balRow = await db.prepare('SELECT balance FROM account WHERE id = 1').first();
      const balance = num(balRow?.balance, STARTING_BALANCE);
      if (buyUsd > balance) {
        await this.log(token.mint, token.symbol, 'SKIPPED', `Not enough paper balance ($${balance.toFixed(2)}).`, source);
        return true;
      }
      const entry = token.priceUsd;
      const qty = buyUsd / entry;
      const slPct = num(settings.sl_pct, 20) / 100;
      const tp1Pct = num(settings.tp1_pct, 100) / 100;
      const tp2Pct = num(settings.tp2_pct, 300) / 100;
      const r = await db
        .prepare(
          'INSERT INTO positions (symbol, name, mint, chain, source, entry_price, qty, amount_usd, sl_price, tp1_price, tp2_price, tp1_done, status, created_at, alpha_symbol, pair_address, base_qty, spot_symbol, score, reasoning, live, last_price, entry_price_source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(
          token.symbol,
          token.name,
          token.mint,
          'solana',
          'pumpfun',
          entry,
          qty,
          buyUsd,
          entry * (1 - slPct),
          entry * (1 + tp1Pct),
          entry * (1 + tp2Pct),
          'open',
          nowIso(),
          null,
          null,
          null,
          null,
          null,
          `Pump.fun snipe via ${source} — mcap $${token.mcap ? Math.round(token.mcap).toLocaleString() : 'n/a'}`,
          0,
          entry,
          token.priceSource ?? 'curve',
        )
        .run();
      await db.prepare('UPDATE account SET balance = ? WHERE id = 1').bind(balance - buyUsd).run();
      await db
        .prepare('INSERT INTO trades (symbol, side, price, qty, amount_usd, pnl, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(token.symbol, 'BUY (SNIPER PAPER)', entry, qty, buyUsd, null, `Pump.fun snipe (${source}) — SL -${settings.sl_pct}% / TP1 +${settings.tp1_pct}% / TP2 +${settings.tp2_pct}%`, nowIso())
        .run();
      await this.log(
        token.mint,
        token.symbol,
        'BOUGHT',
        `Paper snipe $${buyUsd} @ $${entry} (position #${Number((r.meta as any)?.last_row_id || 0)}, detected via ${source}).`,
        source,
      );
    } catch (e: any) {
      await this.log(token.mint, token.symbol, 'FAILED', `Paper snipe failed: ${e?.message || 'unknown error'}`, source);
    }
    return true;
  }
}
