import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity as ActivityIcon, Bookmark, Briefcase, ChevronRight, Home as HomeIcon, Loader2, OctagonX,
  Power, Radar, RefreshCw, Search, Settings as SettingsIcon, ShieldAlert, TrendingDown,
  TrendingUp, Trophy, Wallet, X, Zap, Crosshair, Star,
} from 'lucide-react';
import { api, apiAvailable, dexSearchDirect, fmtCompact, fmtPct, fmtPrice, fmtProfitFactor, fmtUsd, timeAgo, truncateMint } from './lib/api';
import { fetchLiveQuotes, livePriceFor, type LiveQuote, type LiveQuoteMap } from './lib/livePrices';
import {
  DEFAULT_SETTINGS, DEFAULT_SNIPER_SETTINGS,
  type Analytics, type Position, type Settings, type SniperLogEntry, type SniperSettings,
  type SniperToken, type State, type Token, type Trade, type WatchItem,
} from './lib/types';
import TokenSheet from './components/TokenSheet';
import PositionDetail from './components/PositionDetail';
import TabErrorBoundary from './components/ErrorBoundary';
import { EquityCurve, Sparkline } from './components/charts';

type Tab = 'home' | 'sniper' | 'scanner' | 'positions' | 'activity' | 'settings';

const TABS: { id: Tab; label: string; icon: typeof HomeIcon }[] = [
  { id: 'home', label: 'Home', icon: HomeIcon },
  { id: 'sniper', label: 'Sniper', icon: Crosshair },
  { id: 'scanner', label: 'Scanner', icon: Radar },
  { id: 'positions', label: 'Positions', icon: Briefcase },
  { id: 'activity', label: 'Activity', icon: ActivityIcon },
  { id: 'settings', label: 'Settings', icon: SettingsIcon },
];

/** Tween a number toward its new value over ~300ms (ease-out cubic) so
 *  balances, equity and P&L glide instead of jumping on every 10s live
 *  refresh. Returns the currently displayed value. */
function useTweenedNumber(value: number, duration = 300): number {
  const [display, setDisplay] = useState(value);
  const displayRef = useRef(value);
  useEffect(() => {
    const from = displayRef.current;
    if (from === value) return;
    let raf = 0;
    const start = performance.now();
    const step = (now: number) => {
      const t = Math.min(1, (now - start) / duration);
      const eased = 1 - Math.pow(1 - t, 3);
      const v = from + (value - from) * eased;
      displayRef.current = v;
      setDisplay(v);
      if (t < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [value, duration]);
  return display;
}

/** A USD amount that tweens to its new value instead of jumping. */
function TweenUsd({ value, className }: { value: number; className?: string }) {
  const v = useTweenedNumber(value);
  return <span className={className}>{fmtUsd(v)}</span>;
}

// /api/health check names -> human labels for the header status pill.
const HEALTH_LABELS: Record<string, string> = {
  dexscreener: 'DexScreener',
  geckoterminal: 'Solana feed',
  binance_alpha: 'Alpha feed',
};

function TokenLogo({ token, size = 44 }: { token: Token | WatchItem | SniperToken; size?: number }) {
  const [broken, setBroken] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const iconUrl = (token as Token).iconUrl || (token as WatchItem).icon_url || (token as SniperToken).image_uri || null;
  useEffect(() => { setBroken(false); setLoaded(false); }, [iconUrl]);
  useEffect(() => {
    // Slow/hanging image hosts (IPFS gateways, random pump.fun CDNs) never
    // fire onError — without a timeout the grey placeholder circle sits
    // there forever. After 4s, fall back to the token's initial letter.
    if (!iconUrl || broken || loaded) return;
    const t = setTimeout(() => setBroken(true), 4000);
    return () => clearTimeout(t);
  }, [iconUrl, broken, loaded]);
  if (iconUrl && !broken) {
    return (
      <img
        src={iconUrl}
        alt=""
        style={{ width: size, height: size }}
        className="shrink-0 bg-panel object-cover"
        onError={() => setBroken(true)}
        onLoad={() => setLoaded(true)}
      />
    );
  }
  return (
    <div
      style={{ width: size, height: size }}
      className="flex shrink-0 items-center justify-center bg-green text-lg font-black text-white"
    >
      {(token.symbol || '?').slice(0, 1)}
    </div>
  );
}

function Skeleton({ className = '' }: { className?: string }) {
  return <div className={`skeleton ${className}`} />;
}

function ageSeconds(iso: string): number {
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return 0;
  return Math.max(0, Math.floor((Date.now() - t) / 1000));
}

/** One row per mint, first (latest) wins — the feed endpoint already dedupes
 *  server-side; this is defence in depth for the rendered list. */
function dedupeByMint<T extends { mint: string }>(rows: T[]): T[] {
  const seen = new Set<string>();
  return rows.filter((r) => {
    if (!r.mint || seen.has(r.mint)) return false;
    seen.add(r.mint);
    return true;
  });
}

export default function App() {
  const [tab, setTab] = useState<Tab>('home');
  const [state, setState] = useState<State | null>(null);
  const [stateError, setStateError] = useState('');
  const [loading, setLoading] = useState(true);
  const [health, setHealth] = useState<Record<string, string>>({});
  const [toast, setToast] = useState('');
  const [analytics, setAnalytics] = useState<Analytics | null>(null);

  // -- Live price engine ---------------------------------------------------
  // The Worker only reprices positions on its 1-minute cron tick, and when
  // DexScreener is down from the Worker's egress IP the prices go stale —
  // that is why the app looked "dormant". The browser fetches DexScreener
  // directly (its own device/IP) every 10s for every open position, so
  // prices and P&L move between ticks. A failed fetch keeps the last known
  // prices and is shown as stale — never silently frozen, never invented.
  // The fetch has a 6s timeout (see livePrices.ts): a hung request used to
  // block the loop, so the "LIVE · updated Xs ago" age counted up while no
  // new price ever landed. A 429 backs off 30s instead of hammering.
  const [liveQuotes, setLiveQuotes] = useState<LiveQuoteMap>({});
  const [liveFetchedAt, setLiveFetchedAt] = useState<Date | null>(null);
  const [liveFailed, setLiveFailed] = useState(false);
  const [liveError, setLiveError] = useState('');
  const [liveRefreshNonce, setLiveRefreshNonce] = useState(0);
  const [nowTick, setNowTick] = useState(Date.now());
  const liveFetchingRef = useRef(false);
  const liveBackoffUntilRef = useRef(0);
  useEffect(() => {
    const t = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const liveMints = useMemo(
    () => (state?.positions || []).map((p) => p.mint).filter(Boolean),
    [state?.positions],
  );
  const liveMintsKey = liveMints.join(',');
  useEffect(() => {
    if (!liveMintsKey) return;
    let cancelled = false;
    const run = async () => {
      if (liveFetchingRef.current) return;
      if (Date.now() < liveBackoffUntilRef.current) return;
      liveFetchingRef.current = true;
      try {
        const quotes = await fetchLiveQuotes(liveMintsKey.split(','));
        if (cancelled) return;
        setLiveQuotes((prev) => ({ ...prev, ...quotes }));
        setLiveFetchedAt(new Date());
        setLiveFailed(false);
        setLiveError('');
      } catch (e: any) {
        if (cancelled) return;
        setLiveFailed(true);
        const msg = String(e?.message || 'DexScreener unreachable');
        setLiveError(msg);
        // Rate-limited: back off 30s instead of hammering every 10s.
        if (/429/.test(msg)) liveBackoffUntilRef.current = Date.now() + 30000;
      } finally {
        liveFetchingRef.current = false;
      }
    };
    run();
    const t = setInterval(run, 10000);
    return () => { cancelled = true; clearInterval(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveMintsKey, liveRefreshNonce]);
  // Seconds since the last successful live-price fetch (null = never yet).
  const liveAgeSec = liveFetchedAt ? Math.max(0, Math.floor((nowTick - liveFetchedAt.getTime()) / 1000)) : null;
  const liveStale = liveAgeSec === null || liveAgeSec >= 30 || liveFailed;
  // Live equity: cash balance + live value of every open position.
  const liveEquity = useMemo(() => {
    if (!state) return null;
    return state.balance + state.positions.reduce((sum, p) => {
      const { price } = livePriceFor(p.mint, liveQuotes, p.last_price, p.entry_price);
      return sum + price * p.qty;
    }, 0);
  }, [state, liveQuotes]);
  // Position currently open in the token-detail sheet (wallet tap).
  const [detailPosition, setDetailPosition] = useState<Position | null>(null);

  const [modeSheetOpen, setModeSheetOpen] = useState(false);
  const [modeBusy, setModeBusy] = useState(false);
  const [modeConfirm, setModeConfirm] = useState(false);
  const [modeRisk, setModeRisk] = useState(false);
  const [modeMissing, setModeMissing] = useState<string[]>([]);
  const isLive = state?.mode === 'live' || state?.settings?.mode === 'live';

  // Header status pill — per-source and honest. The Worker-side feed checks
  // and the browser-side live price engine are SEPARATE sources: when the
  // live engine is fetching prices fine from the user's device, the headline
  // must not claim everything is down just because the Worker's egress IP is
  // rate-limited by DexScreener. One feed being down must not paint the
  // whole API red: amber names the down source, red is only for the
  // Worker/API itself being unreachable (stateError).
  const healthDown = Object.entries(health).filter(([, v]) => v === 'down').map(([k]) => k);
  const healthStatus = stateError
    ? { label: 'API DOWN', tone: 'bg-red/20 text-red', dot: 'bg-red animate-pulseDot' }
    : !liveStale
      ? { label: 'LIVE · prices direct', tone: 'bg-green/20 text-green', dot: 'bg-green animate-pulseDot' }
      : healthDown.length === 0
        ? { label: 'API OK', tone: 'bg-panel text-main', dot: 'bg-blue animate-pulseDot' }
        : healthDown.length === 1
          ? { label: `${HEALTH_LABELS[healthDown[0]] || healthDown[0]} down`, tone: 'bg-yellow/20 text-yellow', dot: 'bg-yellow' }
          : { label: `${healthDown.length} feeds down`, tone: 'bg-yellow/20 text-yellow', dot: 'bg-yellow' };
  const healthTitle = [
    `Live engine (your device): ${liveStale ? `stale${liveError ? ` — ${liveError}` : ''}` : 'OK — prices direct from DexScreener'}`,
    ...Object.entries(health).map(([k, v]) => `${HEALTH_LABELS[k] || k} (Worker): ${v}`),
  ].join(' · ') || 'Worker status unknown';

  // Scanner
  const [scanSource, setScanSource] = useState<'solana' | 'alpha'>('solana');
  const [sort, setSort] = useState<'new' | 'volume'>('new');
  const [tokens, setTokens] = useState<Token[]>([]);
  const [scanNote, setScanNote] = useState('');
  const [scanLoading, setScanLoading] = useState(false);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<Token | null>(null);
  const [watchlist, setWatchlist] = useState<WatchItem[]>([]);
  const [watchLoading, setWatchLoading] = useState(false);

  // Sniper
  const [sniperFeed, setSniperFeed] = useState<SniperToken[]>([]);
  const [sniperLog, setSniperLog] = useState<SniperLogEntry[]>([]);
  const [sniperSettings, setSniperSettings] = useState<SniperSettings>(DEFAULT_SNIPER_SETTINGS);
  // Last sniper settings synced from the Worker (/api/state). The Sniper tab
  // displays the Worker's own values — never local defaults — and a 30s
  // background refresh must not wipe the user's unsaved edits.
  const sniperSyncedRef = useRef<string | null>(null);
  const sniperSettingsRef = useRef<SniperSettings>(DEFAULT_SNIPER_SETTINGS);
  useEffect(() => { sniperSettingsRef.current = sniperSettings; }, [sniperSettings]);
  const [sniperStatus, setSniperStatus] = useState<{ wsConnected?: boolean; lastPollAt?: string | null; lastPollCount?: number } | null>(null);
  const [sniperLoading, setSniperLoading] = useState(false);
  const [sniperBusy, setSniperBusy] = useState(false);
  const [sniperSaving, setSniperSaving] = useState(false);
  // Sniper log filter — 'ALL' or one event type. BOUGHT rows are buried
  // within seconds by the ~2/sec detection stream, so filtering fetches
  // that event type directly from the Worker instead of paging the UI.
  const [logFilter, setLogFilter] = useState<string>('ALL');
  const logFilterRef = useRef<string>('ALL');

  // Settings form
  const [form, setForm] = useState<Settings>(DEFAULT_SETTINGS);
  const [saving, setSaving] = useState(false);
  const [resetArmed, setResetArmed] = useState(false);

  // Sniper settings as the Worker reports them in /api/state (the same values
  // the engine enforces). Missing keys fall back to the code defaults, but
  // the form never invents values the Worker doesn't have.
  const pickSniperSettings = (s: Settings): SniperSettings => ({
    sniper_enabled: s.sniper_enabled ?? DEFAULT_SNIPER_SETTINGS.sniper_enabled,
    sniper_buy_usd: s.sniper_buy_usd ?? DEFAULT_SNIPER_SETTINGS.sniper_buy_usd,
    sniper_max_mcap_usd: s.sniper_max_mcap_usd ?? DEFAULT_SNIPER_SETTINGS.sniper_max_mcap_usd,
    sniper_min_liquidity_usd: s.sniper_min_liquidity_usd ?? DEFAULT_SNIPER_SETTINGS.sniper_min_liquidity_usd,
    sniper_slippage_bps: s.sniper_slippage_bps ?? DEFAULT_SNIPER_SETTINGS.sniper_slippage_bps,
    sniper_cooldown_sec: s.sniper_cooldown_sec ?? DEFAULT_SNIPER_SETTINGS.sniper_cooldown_sec,
    sniper_max_per_hour: s.sniper_max_per_hour ?? DEFAULT_SNIPER_SETTINGS.sniper_max_per_hour,
  });

  const loadState = useCallback(async () => {
    if (!apiAvailable()) { setLoading(false); setStateError('Worker API URL is not configured in this build.'); return; }
    try {
      const s = await api.state();
      setState(s);
      setForm(s.settings || DEFAULT_SETTINGS);
      // Sniper settings come from /api/state. Only overwrite the form when
      // the user has no unsaved edits (local copy still equals last sync).
      const picked = pickSniperSettings(s.settings || DEFAULT_SETTINGS);
      if (sniperSyncedRef.current === null || JSON.stringify(sniperSettingsRef.current) === sniperSyncedRef.current) {
        sniperSyncedRef.current = JSON.stringify(picked);
        setSniperSettings(picked);
      }
      setStateError('');
    } catch (e: any) {
      setStateError(e?.message || 'Could not reach the Snipe Spirit Worker.');
    } finally { setLoading(false); }
  }, []);

  const loadAnalytics = useCallback(async () => {
    try { const a = await api.analytics(); setAnalytics(a); } catch { /* analytics is best-effort */ }
  }, []);

  // -- Activity feed -------------------------------------------------------
  // The Activity tab loads its own feed from /api/activity (trades + the
  // sniper's buy/failure events). If that fetch fails, the tab falls back
  // to the trades already in /api/state and says so — it never blanks.
  const [activityTrades, setActivityTrades] = useState<Trade[] | null>(null);
  const [activitySniper, setActivitySniper] = useState<SniperLogEntry[]>([]);
  const [activityError, setActivityError] = useState('');
  const loadActivity = useCallback(async () => {
    try {
      const d = await api.activity();
      setActivityTrades(d?.trades || []);
      setActivitySniper(d?.sniper || []);
      setActivityError('');
    } catch (e: any) {
      setActivityError(e?.message || 'Activity feed unavailable.');
    }
  }, []);
  useEffect(() => { if (tab === 'activity') loadActivity(); }, [tab, loadActivity]);

  // Activity rows: merge the /api/activity feed with the trades already in
  // /api/state (newest first, deduped by id). A short or partial activity
  // response must never shrink the list below what state already knows —
  // the /api/activity limit bug once replaced the full list with a single
  // row while the user was scrolling.
  const activityRows = useMemo(() => {
    const byId = new Map<number, Trade>();
    for (const t of [...(activityTrades ?? []), ...(state?.trades ?? [])]) {
      if (t && typeof t.id === 'number') byId.set(t.id, t);
    }
    return [...byId.values()].sort((a, b) => b.id - a.id);
  }, [activityTrades, state]);

  const loadWatchlist = useCallback(async () => {
    setWatchLoading(true);
    try { const d = await api.watchlist(); setWatchlist(d?.items || []); } catch { /* keep old list */ }
    finally { setWatchLoading(false); }
  }, []);

  const loadSniper = useCallback(async () => {
    setSniperLoading(true);
    try {
      const f = logFilterRef.current;
      const [feedRes, logRes, s] = await Promise.allSettled([
        api.sniperFeed(),
        api.sniperLog({ event: f, limit: 50 }),
        api.sniperSettings(),
      ]);
      // Defence in depth: one row per mint (latest wins) even if the API
      // ever returns a repeated mint.
      if (feedRes.status === 'fulfilled') setSniperFeed(dedupeByMint(feedRes.value?.tokens || []));
      if (logRes.status === 'fulfilled') setSniperLog(logRes.value?.log || []);
      // Sniper SETTINGS come from /api/state (see loadState) — this route is
      // only used for the Durable Object connection status. The form must
      // never silently fall back to local defaults if a fetch fails.
      if (s.status === 'fulfilled' && s.value?.status) setSniperStatus(s.value.status);
    } catch { /* sniper panel shows its own empty state */ }
    finally { setSniperLoading(false); }
  }, []);

  const changeLogFilter = useCallback(async (f: string) => {
    setLogFilter(f);
    logFilterRef.current = f;
    setSniperLoading(true);
    try {
      const d = await api.sniperLog({ event: f, limit: 50 });
      setSniperLog(d?.log || []);
    } catch { /* log keeps its previous rows */ }
    finally { setSniperLoading(false); }
  }, []);

  useEffect(() => { loadState(); loadAnalytics(); }, [loadState, loadAnalytics]);
  useEffect(() => {
    // Keep the header status pill honest over time — health was previously
    // fetched only once on mount, so a feed that recovered (or failed)
    // later never updated the pill.
    const refreshHealth = () => { if (apiAvailable()) api.health().then((h) => setHealth(h?.checks || {})).catch(() => {}); };
    const t = setInterval(() => { loadState(); loadAnalytics(); refreshHealth(); }, 30000);
    return () => clearInterval(t);
  }, [loadState, loadAnalytics]);
  useEffect(() => {
    if (!apiAvailable()) return;
    api.health().then((h) => setHealth(h?.checks || {})).catch(() => {});
  }, []);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(''), 5000);
    return () => clearTimeout(t);
  }, [toast]);
  useEffect(() => { if (tab === 'sniper') loadSniper(); }, [tab, loadSniper]);
  useEffect(() => {
    if (tab !== 'sniper') return;
    const t = setInterval(loadSniper, 15000);
    return () => clearInterval(t);
  }, [tab, loadSniper]);
  useEffect(() => { if (tab === 'scanner') loadWatchlist(); }, [tab, loadWatchlist]);

  const loadScanner = useCallback(async (source: 'solana' | 'alpha', q = '', srt: 'new' | 'volume' = sort) => {
    setScanLoading(true); setScanNote('');
    try {
      if (source === 'alpha') {
        const d = await api.alpha();
        setTokens(d?.tokens || []);
        if (!d?.ok) setScanNote(d?.note || 'Binance Alpha list unavailable right now.');
      } else if (q.trim()) {
        try {
          const d = await api.solana({ q: q.trim() });
          setTokens((d?.tokens || []).map((t: any) => ({ ...t, source: 'solana' })));
          if (!d?.ok) setScanNote(d?.note || 'Search unavailable right now.');
        } catch {
          const pairs = await dexSearchDirect(q.trim());
          setTokens(pairs.map((p: any) => ({
            mint: p.baseToken?.address, pairAddress: p.pairAddress, symbol: p.baseToken?.symbol,
            name: p.baseToken?.name, chain: 'solana', source: 'solana' as const,
            priceUsd: Number(p.priceUsd), fdv: Number(p.fdv), mcap: Number(p.marketCap),
            liquidityUsd: Number(p.liquidity?.usd), change24h: Number(p.priceChange?.h24),
            change1h: Number(p.priceChange?.h1), volume24h: Number(p.volume?.h24),
            dexUrl: p.url, pairCreatedAt: p.pairCreatedAt ? new Date(p.pairCreatedAt).toISOString() : null,
          })));
          setScanNote('Worker unreachable — showing DexScreener results directly. Paper buys are paused until the Worker is back.');
        }
      } else {
        const d = await api.solana({ sort: srt });
        setTokens(d?.tokens || []);
        if (!d?.ok) setScanNote(d?.note || 'Solana scanner unavailable right now.');
        else if (d?.note) setScanNote(d.note);
      }
    } catch (e: any) {
      setTokens([]);
      setScanNote(e?.message || 'Scanner unavailable right now — try again in a minute.');
    } finally { setScanLoading(false); }
  }, [sort]);

  useEffect(() => { if (tab === 'scanner') loadScanner(scanSource, '', sort); }, [tab, scanSource, sort, loadScanner]);

  const killOn = state?.settings?.kill_switch === '1';
  const equitySeries = useMemo(() => analytics?.equityCurve || [10000], [analytics]);

  async function toggleKill() {
    if (!state) return;
    try {
      const r = await api.killswitch(!killOn);
      setState({ ...state, settings: { ...state.settings, kill_switch: r.killSwitch ? '1' : '0' } });
      setToast(r.killSwitch ? 'Kill switch ON — auto-trading and the sniper are paused.' : 'Kill switch OFF — auto-trading resumed.');
    } catch (e: any) { setToast(e?.message || 'Could not change kill switch.'); }
  }

  async function switchMode(target: 'paper' | 'live') {
    setModeBusy(true); setModeMissing([]);
    try {
      const r = await api.modeRaw({ mode: target, confirm: target === 'live' ? modeConfirm : undefined, iUnderstandRisk: target === 'live' ? modeRisk : undefined });
      if (!r?.ok) {
        setModeMissing(r?.missing || [r?.error || 'Mode switch refused.']);
        setToast(r?.error || 'Could not switch mode.');
        return;
      }
      setToast(r.note || `Mode: ${target.toUpperCase()}`);
      setModeSheetOpen(false); setModeConfirm(false); setModeRisk(false); setModeMissing([]);
      await loadState();
    } catch (e: any) { setToast(e?.message || 'Could not switch mode.'); }
    finally { setModeBusy(false); }
  }

  async function saveSettings() {
    setSaving(true);
    try {
      const r = await api.saveSettings(form);
      if (state) setState({ ...state, settings: r.settings });
      setToast('Settings saved — new paper trades use these values.');
    } catch (e: any) { setToast(e?.message || 'Could not save settings.'); }
    finally { setSaving(false); }
  }

  async function doReset() {
    if (!resetArmed) { setResetArmed(true); return; }
    try {
      await api.reset();
      setResetArmed(false);
      await loadState(); await loadAnalytics();
      setToast('Paper account reset to $10,000. Positions and history cleared.');
    } catch (e: any) { setToast(e?.message || 'Reset failed.'); }
  }

  async function saveSniper() {
    setSniperSaving(true);
    try {
      await api.saveSniperSettings(sniperSettings);
      // The saved values are now the server's values — mark them synced so a
      // background refresh keeps showing them instead of stale ones.
      sniperSyncedRef.current = JSON.stringify(sniperSettings);
      setToast(sniperSettings.sniper_enabled === '1' ? 'Sniper is ON — new pump.fun tokens will be auto-sniped when they pass your filters.' : 'Sniper settings saved. Sniper is OFF.');
      await loadState(); await loadSniper();
    } catch (e: any) { setToast(e?.message || 'Could not save sniper settings.'); }
    finally { setSniperSaving(false); }
  }

  async function runSniperTest(forceBuy: boolean) {
    setSniperBusy(true);
    try {
      const r = await api.sniperTest({ forceBuy });
      if (r?.bought) setToast(`Sniper test bought ${r.bought.symbol} (paper) @ ${fmtPrice(r.bought.entry)} — position #${r.bought.positionId}.`);
      else setToast(`Detection cycle ran via ${r?.detectPath || 'poll'} — ${r?.detected ?? 0} new token(s) found. ${r?.detectError ? 'Note: ' + r.detectError : ''}`);
      await loadSniper(); await loadState(); await loadAnalytics();
    } catch (e: any) { setToast(e?.message || 'Sniper test failed.'); }
    finally { setSniperBusy(false); }
  }

  async function buySniperToken(t: SniperToken) {
    if (!t.price_usd || t.price_usd <= 0) { setToast('No live price for this token yet — try again in a few seconds.'); return; }
    setSniperBusy(true);
    try {
      const amount = Number(sniperSettings.sniper_buy_usd || state?.settings.trade_size_usd || 1);
      const r = await api.buy({
        symbol: t.symbol, name: t.name, mint: t.mint, chain: 'solana', source: 'pumpfun',
        priceUsd: t.price_usd, amountUsd: amount,
        slPct: Number(state?.settings.sl_pct || 20), tp1Pct: Number(state?.settings.tp1_pct || 100), tp2Pct: Number(state?.settings.tp2_pct || 300),
        alphaSymbol: null, pairAddress: null,
      });
      setToast(`${r.live ? 'LIVE' : 'Paper'} buy filled: ${t.symbol} @ ${fmtPrice(r.entry)} — ${fmtUsd(amount)}.`);
      await loadState(); await loadSniper();
    } catch (e: any) { setToast(e?.message || 'Buy failed.'); }
    finally { setSniperBusy(false); }
  }

  const sniperOn = sniperSettings.sniper_enabled === '1';
  const wsLive = sniperStatus?.wsConnected === true;

  return (
    <div className="min-h-full pb-28 text-main">
      <div className="relative w-full">
        <div className="header-container">
          <div className="brand-row">
            <div className="brand-area">
              <div className="brand"><Crosshair size={22} /> Snipe Spirit</div>
              <select
                className="network-select"
                value="SOL"
                onChange={(e) => { if (e.target.value !== 'SOL') setToast('BSC / ETH trading is not wired into this Cloudflare build — Solana only.'); }}
                aria-label="Active network"
              >
                <option value="SOL">◎ Solana (SVM)</option>
                <option value="BSC">⟠ Binance (EVM)</option>
                <option value="ETH">Ξ Ethereum (EVM)</option>
              </select>
            </div>
          </div>
          <div className="top-bar">
            <div className="balances">
              <div>Paper balance: <span className="bal-val">{state ? <TweenUsd value={state.balance} /> : '—'}</span></div>
              {/* ONE equity everywhere: the same live-price equity the wallet
                  hero shows (cash + live value of open positions). The
                  Worker's own equity (last cron-tick prices) is only the
                  fallback when the live engine has no quotes yet. */}
              <div>Equity: <span className="bal-val">{state ? <TweenUsd value={liveEquity ?? state.equity} /> : '—'}</span></div>
              <div>Open: <span className="bal-val">{state ? `${state.positions.length} / ${state.settings.max_positions}` : '—'}</span></div>
            </div>
            <div className="controls">
              <button onClick={() => setModeSheetOpen(true)} aria-label="Trading mode" className={`btn ${isLive ? 'btn-red' : 'btn-green'}`}>
                {isLive ? '● LIVE' : '● PAPER'}
              </button>
              <span
                title={healthTitle}
                className={`flex items-center gap-1.5 border border-line px-2.5 py-1.5 text-[11px] font-bold ${healthStatus.tone}`}
              >
                <span className={`h-2 w-2 ${healthStatus.dot}`} />
                {healthStatus.label}
              </span>
            </div>
          </div>
        </div>
        {/* ONE honest freshness line for the whole page. The browser live
            engine (10s DexScreener, direct from this device) is the primary
            price source; the 30s /api/state refresh is only the backup. The
            old dual lines ("Last updated … refreshes every 30s" AND
            "LIVE · prices updated Xs ago") are gone — this line is the only
            freshness claim on the page. */}
        <p className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px] text-muted">
          <span className={`h-2 w-2 rounded-full ${liveStale ? 'bg-yellow' : 'animate-pulseDot bg-green'}`} />
          <span className={`font-bold ${liveStale ? 'text-yellow' : 'text-green'}`}>
            {liveAgeSec === null
              ? 'Connecting to live prices…'
              : liveStale
                ? `Prices stale — last good fetch ${liveAgeSec}s ago${liveError ? ` (${liveError})` : ''}`
                : `LIVE · updated ${liveAgeSec}s ago`}
          </span>
          <button onClick={() => { loadState(); loadAnalytics(); setLiveRefreshNonce((n) => n + 1); }} className="ml-1 font-bold text-blue underline">Refresh now</button>
        </p>

        {stateError && (
          <div className="mt-4 flex items-start gap-2 bg-red/15 p-3 text-sm text-main ring-1 ring-red/30">
            <ShieldAlert size={18} className="mt-0.5 shrink-0 text-red" />
            <span>{stateError} Paper balances and trades need the Worker — scanner search may still work directly.</span>
          </div>
        )}

        {loading && (
          <div className="mt-6 space-y-3">
            <Skeleton className="h-28" />
            <Skeleton className="h-40" />
            <Skeleton className="h-24" />
            <p className="pt-2 text-center text-sm text-muted">Loading paper account…</p>
          </div>
        )}

        {/* A render error in one tab must show this tab's error card, never
            a blank white screen for the whole app. key={tab} remounts the
            boundary (and resets any error) when the user switches tabs. */}
        <TabErrorBoundary key={tab} tab={tab}>
          {!loading && tab === 'home' && state && (
            <HomeTab state={state} analytics={analytics} equitySeries={equitySeries} killOn={killOn} onToggleKill={toggleKill} onGo={setTab} isLive={isLive} onOpenMode={() => { setModeMissing([]); setModeSheetOpen(true); }}
              liveQuotes={liveQuotes} liveAgeSec={liveAgeSec} liveStale={liveStale} liveEquity={liveEquity} onOpenPosition={setDetailPosition} />
          )}
          {!loading && tab === 'sniper' && state && (
            <SniperTab
              feed={sniperFeed} log={sniperLog} settings={sniperSettings} setSettings={setSniperSettings}
              status={sniperStatus} loading={sniperLoading} busy={sniperBusy} saving={sniperSaving}
              onRefresh={loadSniper} onSave={saveSniper} onTest={(fb) => runSniperTest(fb)} onBuy={buySniperToken}
              isLive={isLive} killOn={killOn} sniperOn={sniperOn} wsLive={wsLive}
              logFilter={logFilter} onLogFilter={changeLogFilter}
              maxPositions={state?.settings?.max_positions}
            />
          )}
          {!loading && tab === 'scanner' && (
            <ScannerTab
              source={scanSource} setSource={setScanSource} sort={sort} setSort={setSort}
              tokens={tokens} loading={scanLoading} note={scanNote} query={query} setQuery={setQuery}
              onSearch={() => loadScanner('solana', query, sort)}
              onRefresh={() => { loadScanner(scanSource, scanSource === 'solana' ? query : '', sort); loadWatchlist(); }}
              onSelect={setSelected} killOn={killOn} isLive={isLive}
              watchlist={watchlist} watchLoading={watchLoading} onWatchChanged={loadWatchlist} onToast={setToast}
            />
          )}
          {!loading && tab === 'positions' && state && (
            <PositionsTab positions={state.positions} onChanged={() => { loadState(); loadAnalytics(); }} onToast={setToast}
              liveQuotes={liveQuotes} liveAgeSec={liveAgeSec} liveStale={liveStale} onOpenPosition={setDetailPosition} />
          )}
          {!loading && tab === 'activity' && state && (
            <ActivityTab trades={activityRows} analytics={analytics}
              sniperEvents={activitySniper} activityError={activityError} onRetryActivity={loadActivity} />
          )}
          {!loading && tab === 'settings' && state && (
            <SettingsTab form={form} setForm={setForm} saving={saving} onSave={saveSettings}
              killOn={killOn} onToggleKill={toggleKill} resetArmed={resetArmed} onReset={doReset}
              onCancelReset={() => setResetArmed(false)}
              isLive={isLive} state={state} onOpenMode={() => { setModeMissing([]); setModeSheetOpen(true); }} onGoSniper={() => setTab('sniper')} />
          )}
        </TabErrorBoundary>
      </div>


      <TabErrorBoundary key="sheets" tab="detail sheets">
        {selected && state && (
          <TokenSheet token={selected} settings={state.settings} isLive={isLive} onClose={() => setSelected(null)} onBought={(m) => { setToast(m); loadState(); loadAnalytics(); }} />
        )}

        {detailPosition && state && (
          <PositionDetail
            position={detailPosition}
            quote={liveQuotes[detailPosition.mint.toLowerCase()] || null}
            liveAgeSec={liveAgeSec}
            isLive={isLive}
            onClose={() => setDetailPosition(null)}
            onChanged={() => { loadState(); loadAnalytics(); }}
            onToast={setToast}
          />
        )}

        {modeSheetOpen && state && (
          <ModeSheet
            state={state} isLive={isLive} busy={modeBusy}
            confirm={modeConfirm} setConfirm={setModeConfirm}
            risk={modeRisk} setRisk={setModeRisk}
            missing={modeMissing}
            onClose={() => setModeSheetOpen(false)}
            onSwitch={switchMode}
          />
        )}
      </TabErrorBoundary>

      {toast && (
        <div className="fixed left-1/2 top-4 z-[60] w-[calc(100%-2rem)] max-w-[560px] -translate-x-1/2">
          <div className="term-toast flex items-start gap-2 text-sm font-semibold">
            <span className="mt-0.5 h-2.5 w-2.5 shrink-0 bg-green" />
            <span className="flex-1">{toast}</span>
            <button onClick={() => setToast('')} aria-label="Dismiss"><X size={16} /></button>
          </div>
        </div>
      )}

      {/* Stelix-style floating bottom menu — the ONLY navigation, on every
          screen size. Centred floating rounded pill; the active tab is a
          solid navy pill with white icon/text. The page carries bottom
          padding (pb-28) so the bar never overlaps content. */}
      <nav className="pointer-events-none fixed inset-x-0 bottom-[max(1rem,env(safe-area-inset-bottom))] z-50 flex justify-center px-3" aria-label="Main navigation">
        <div className="pointer-events-auto flex items-center gap-0.5 rounded-full bg-white px-1.5 py-1.5 shadow-[0_10px_30px_rgba(15,23,42,0.20)] ring-1 ring-line sm:gap-1 sm:px-2">
          {TABS.map(({ id, label, icon: Icon }) => {
            const active = tab === id;
            const badge = id === 'positions' ? state?.positions?.length || 0 : id === 'sniper' ? sniperFeed.length : 0;
            return (
              <button key={id} onClick={() => setTab(id)} aria-label={label}
                className={`relative flex min-w-[52px] flex-col items-center gap-0.5 rounded-full px-2.5 py-2 text-[10px] font-bold transition-all duration-200 active:scale-95 sm:px-3.5 sm:text-[11px] ${active ? 'bg-navy text-white shadow-sm' : 'text-slate-500 hover:bg-slate-100 hover:text-main'}`}>
                <span className="relative">
                  <Icon size={20} strokeWidth={active ? 2.5 : 2} />
                  {badge > 0 && (
                    <span className={`absolute -right-2.5 -top-1.5 flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[9px] font-black ${active ? 'bg-white text-navy' : 'bg-blue text-white'}`}>
                      {badge > 99 ? '99+' : badge}
                    </span>
                  )}
                </span>
                {label}
              </button>
            );
          })}
        </div>
      </nav>
    </div>
  );
}

/* ------------------------------------------------------------------ Home */
function HomeTab({ state, analytics, equitySeries, killOn, onToggleKill, onGo, isLive, onOpenMode, liveQuotes, liveAgeSec, liveStale, liveEquity, onOpenPosition }: {
  state: State; analytics: Analytics | null; equitySeries: number[]; killOn: boolean; onToggleKill: () => void; onGo: (t: Tab) => void;
  isLive: boolean; onOpenMode: () => void;
  liveQuotes: LiveQuoteMap; liveAgeSec: number | null; liveStale: boolean; liveEquity: number | null;
  onOpenPosition: (p: Position) => void;
}) {
  const winRate = analytics?.winRate ?? 0;
  const pf = analytics?.profitFactor ?? 0;
  // Live wallet totals — equity and P&L recomputed from the 10-second
  // DexScreener quotes, so the hero moves between Worker ticks too.
  // Unrealised P&L is measured against entry price × REMAINING qty: after
  // a partial TP1 sell the original amount is too big a cost basis (CURL
  // sold half at TP1, so $1 in would read +26% instead of +152% vs entry).
  const equity = liveEquity ?? state.equity;
  const totalPnl = equity - 10000;
  const totalPnlPct = (totalPnl / 10000) * 100;
  const unrealised = state.positions.reduce((sum, p) => {
    const { price } = livePriceFor(p.mint, liveQuotes, p.last_price, p.entry_price);
    return sum + (price * p.qty - p.entry_price * p.qty);
  }, 0);
  // Live value of everything still held — the hero shows the balance as
  // cash + open-positions value, so where the money sits is obvious.
  const openValue = state.positions.reduce((sum, p) => {
    const { price } = livePriceFor(p.mint, liveQuotes, p.last_price, p.entry_price);
    return sum + price * p.qty;
  }, 0);
  return (
    <div className="animate-fadeUp mt-5 main-grid">
      <section className={`span-2 p-5 ring-1 ${isLive ? 'bg-red/20 ring-red/40' : 'bg-panel ring-line'}`}>
        <div className="flex items-center justify-between gap-3">
          <div>
            <p className="text-2xl font-black tracking-tight">{isLive ? '● LIVE TRADING' : '● PAPER TRADING'}</p>
            <p className="mt-1 text-xs leading-relaxed text-main">
              {isLive
                ? 'Real money is at risk. Buys and sells execute for real (Jupiter / Binance Spot). Switch back to paper any time — open live positions keep exiting for real.'
                : 'Virtual $10,000 — no real money moves. Flip to live when you are ready, only after adding the Worker secrets.'}
            </p>
            {isLive && state.liveBalances && (
              <p className="mt-2 text-xs font-bold">
                Live wallet: {state.liveBalances.sol !== null ? `${state.liveBalances.sol.toFixed(4)} SOL` : 'SOL —'} · {state.liveBalances.usdt !== null ? `$${state.liveBalances.usdt.toFixed(2)} USDT` : 'USDT —'}
              </p>
            )}
          </div>
          <button onClick={onOpenMode} className="shrink-0 bg-green px-4 py-3 text-sm font-black text-white transition active:scale-[0.97]">
            {isLive ? 'Switch to paper' : 'Go live…'}
          </button>
        </div>
      </section>

      <section className="panel p-5">
        <div className="flex items-center justify-between">
          <p className="flex items-center gap-1.5 text-xs font-bold tracking-wide text-muted">
            <Wallet size={14} /> {isLive ? 'Live wallet' : 'Paper wallet'}
          </p>
          <span className={`px-2 py-1 text-[10px] font-black tracking-wider ${isLive ? 'bg-red text-white' : 'bg-green text-white'}`}>
            {isLive ? '● LIVE' : '● PAPER'} · Virtual $10,000 start
          </span>
        </div>
        <p className="mt-3 text-xs font-semibold tracking-wide text-muted">Total balance</p>
        <p className="text-5xl font-black tabular-nums tracking-tight text-main"><TweenUsd value={equity} /></p>
        <div className="mt-1 flex flex-wrap items-center gap-3 text-sm">
          <span className={`flex items-center gap-1 font-bold ${totalPnl >= 0 ? 'text-green' : 'text-red'}`}>
            {totalPnl >= 0 ? <TrendingUp size={15} /> : <TrendingDown size={15} />}
            {totalPnl >= 0 ? '+' : ''}{fmtUsd(totalPnl)} ({totalPnlPct.toFixed(2)}%) all-time
          </span>
          <span className="text-muted">Cash <b className="text-main"><TweenUsd value={state.balance} /></b></span>
          <span className="text-muted">In positions <b className="text-main"><TweenUsd value={openValue} /></b> · {state.positions.length} open</span>
          <span className={`font-bold ${unrealised >= 0 ? 'text-green' : 'text-red'}`}>
            Unrealised {unrealised >= 0 ? '+' : ''}{fmtUsd(unrealised)}
          </span>
        </div>
        <div className="mt-4">
          <EquityCurve data={equitySeries} height={110} />
          <p className="mt-1 text-center text-[11px] text-muted">Equity curve · from closed-trade P&amp;L</p>
        </div>
        <div className="mt-4 grid grid-cols-3 gap-2 text-center">
          {[
            ['Open', `${state.positions.length} / ${state.settings.max_positions}`],
            ['Win rate', `${winRate}%`],
            ['Daily loss', `${fmtUsd(state.dailyLoss)} / ${fmtUsd(Number(state.settings.daily_loss_limit_usd))}`],
          ].map(([label, value]) => (
            <div key={label} className=" bg-panel p-3">
              <p className="text-[11px] font-semibold tracking-wide text-muted">{label}</p>
              <p className="mt-0.5 text-sm font-black">{value}</p>
            </div>
          ))}
        </div>
      </section>

      {/* P&L analytics */}
      <section className="panel p-5">
        <p className="text-sm font-black">P&amp;L analytics</p>
        {analytics && analytics.totalTrades > 0 ? (
          <div className="mt-3 grid grid-cols-2 gap-2 text-sm sm:grid-cols-4">
            {[
              ['Profit factor', fmtProfitFactor(pf, analytics?.losses ?? 0)],
              ['Avg win', fmtUsd(analytics.avgWin)],
              ['Avg loss', fmtUsd(analytics.avgLoss)],
              ['Best trade', fmtUsd(analytics.best)],
              ['Worst trade', fmtUsd(analytics.worst)],
              ['Wins / losses', `${analytics.wins} / ${analytics.losses}`],
              ['Closed trades', `${analytics.totalTrades}`],
              ['Total P&L', fmtUsd(analytics.totalPnl)],
            ].map(([k, v]) => (
              <div key={k} className=" bg-panel px-3 py-2.5">
                <p className="text-[11px] font-semibold tracking-wide text-muted">{k}</p>
                <p className="mt-0.5 font-black tabular-nums">{v}</p>
              </div>
            ))}
          </div>
        ) : (
          <p className="mt-2 text-sm text-muted">No closed trades yet — win rate, profit factor and best/worst trade will appear here once positions close.</p>
        )}
      </section>

      <section className={` p-5 ring-1 ${killOn ? 'bg-red/20 ring-red/40' : 'panel'}`}>
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <span className={`flex h-11 w-11 items-center justify-center ${killOn ? 'bg-panel' : 'bg-green text-white'}`}>
              <Power size={22} />
            </span>
            <div>
              <p className="font-black">{killOn ? 'Auto-trading PAUSED' : isLive ? 'Auto-trading LIVE (real money)' : 'Auto-trading LIVE (paper)'}</p>
              <p className="text-xs text-muted">{killOn ? 'Kill switch is ON — no new buys, sniper paused, SL/TP engine paused.' : 'Worker checks open positions every minute for SL / TP.'}</p>
            </div>
          </div>
          <button
            onClick={onToggleKill}
            className={`toggle ${killOn ? 'off-danger on' : 'on'}`}
            aria-label={killOn ? 'Resume auto-trading' : 'Pause auto-trading'}
          >
            {killOn ? 'PAUSED' : 'LIVE'}
          </button>
        </div>
      </section>

      <section className="panel p-5">
        <p className="text-sm font-black">Default trade rules</p>
        <div className="mt-3 grid grid-cols-2 gap-2 text-sm">
          {[
            ['Trade size', fmtUsd(Number(state.settings.trade_size_usd)) + ' paper'],
            ['Stop-loss', `-${state.settings.sl_pct}%`],
            ['Take-profit 1', `+${state.settings.tp1_pct}% · sells ${state.settings.tp1_sell_pct}%`],
            ['Take-profit 2', `+${state.settings.tp2_pct}% · sells rest`],
          ].map(([k, v]) => (
            <div key={k} className="flex items-center justify-between bg-panel px-3 py-2.5">
              <span className="text-muted">{k}</span><b>{v}</b>
            </div>
          ))}
        </div>
        <div className="mt-4 grid grid-cols-2 gap-2">
          <button onClick={() => onGo('sniper')} className="btn btn-green py-3.5 text-sm font-black transition active:scale-[0.98]">
            Open pump.fun sniper
          </button>
          <button onClick={() => onGo('scanner')} className=" bg-panel py-3.5 text-sm font-black ring-1 ring-line transition active:scale-[0.98]">
            Scan for trades →
          </button>
        </div>
      </section>

      <section className="span-2">
        <div className="mb-2 flex items-center justify-between gap-2">
          <p className="text-sm font-black">Assets</p>
          <button onClick={() => onGo('positions')} className="text-xs font-bold text-blue">View all →</button>
        </div>
        {state.positions.length === 0 ? (
          <div className="panel p-6 text-center">
            <Wallet size={28} className="mx-auto text-blue" />
            <p className="mt-3 font-black">Your wallet is empty</p>
            <p className="mt-1 text-sm text-muted">Buy a token from the Scanner or let the Sniper catch the next pump.fun launch — it will show up here with a live price.</p>
            <button onClick={() => onGo('scanner')} className="btn btn-green mt-4 px-5 py-3 text-sm font-black">Scan for trades →</button>
          </div>
        ) : (
          <div className="space-y-2">
            {state.positions.map((p) => <PositionRow key={p.id} p={p} quotes={liveQuotes} onOpen={onOpenPosition} />)}
          </div>
        )}
        <p className="mt-2 text-[11px] text-muted">Tap any asset for its live chart, market stats, safety checks and SL / TP. Values refresh every 10 seconds.</p>
      </section>
    </div>
  );
}

/* -------------------------------------------------------------- Sniper */
function SniperTab({ feed, log, settings, setSettings, status, loading, busy, saving, onRefresh, onSave, onTest, onBuy, isLive, killOn, sniperOn, wsLive, logFilter, onLogFilter, maxPositions }: {
  feed: SniperToken[]; log: SniperLogEntry[]; settings: SniperSettings; setSettings: (s: SniperSettings) => void;
  status: { wsConnected?: boolean; lastPollAt?: string | null; lastPollCount?: number } | null;
  loading: boolean; busy: boolean; saving: boolean;
  onRefresh: () => void; onSave: () => void; onTest: (forceBuy: boolean) => void; onBuy: (t: SniperToken) => void;
  isLive: boolean; killOn: boolean; sniperOn: boolean; wsLive: boolean;
  logFilter: string; onLogFilter: (f: string) => void; maxPositions?: string;
}) {
  const field = (key: keyof SniperSettings, label: string, suffix: string) => (
    <label className="block bg-panel p-4">
      <span className="text-xs font-bold tracking-wide text-muted">{label}</span>
      <span className="mt-1 flex items-center gap-2">
        <input type="number" min={0} value={settings[key]} onChange={(e) => setSettings({ ...settings, [key]: e.target.value })}
          className="w-full bg-transparent text-xl font-black outline-none" />
        <span className="text-sm font-bold text-muted">{suffix}</span>
      </span>
    </label>
  );
  return (
    <div className="animate-fadeUp mt-5 space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="flex items-center gap-2 text-xl font-black"><Zap size={20} className="text-blue" /> pump.fun Sniper</h2>
        <button onClick={onRefresh} className="flex items-center gap-1.5 bg-panel px-3 py-2 text-xs font-bold ring-1 ring-line" aria-label="Refresh sniper feed">
          <RefreshCw size={14} className={loading ? 'animate-spin' : ''} /> Refresh
        </button>
      </div>

      <section className="panel p-5">
        <div className="flex flex-wrap items-center gap-2">
          <span className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-black ${sniperOn ? 'bg-green/20 text-green' : 'bg-panel text-muted'}`}>
            <span className={`h-2 w-2 ${sniperOn ? 'bg-green animate-pulseDot' : 'bg-muted'}`} />
            SNIPER {sniperOn ? 'ON' : 'OFF'}
          </span>
          <span className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-black ${wsLive ? 'bg-blue/20 text-blue' : 'bg-blue/20 text-blue'}`}>
            {wsLive ? '● LIVE WS — same-second detection' : '◐ POLL FALLBACK — ~15s detection'}
          </span>
          {status?.lastPollAt && <span className="text-[11px] text-muted">Last poll {timeAgo(status.lastPollAt)} · {status.lastPollCount ?? 0} coins seen</span>}
        </div>
        <p className="mt-3 text-xs leading-relaxed text-muted">
          A Durable Object holds a websocket to PumpPortal&apos;s public feed for near-instant new-token events.
          If the websocket drops, a 15-second poll of pump.fun&apos;s public newest-coins endpoint takes over — the
          feed below always shows which path detected each token, so &ldquo;instant&rdquo; is never claimed when the
          fallback ran. The cron tick is 1 minute and only handles exits + queued live snipes.
        </p>
        {killOn && (
          <p className="mt-3 flex items-center gap-2 bg-red/15 p-3 text-xs font-bold text-main">
            <OctagonX size={16} className="text-red" /> Kill switch is ON — the sniper will not buy until you resume.
          </p>
        )}
        <div className="mt-3 flex gap-2">
          <button onClick={() => onTest(false)} disabled={busy} className="flex-1 bg-panel py-3 text-sm font-black ring-1 ring-line transition active:scale-[0.98] disabled:opacity-50">
            {busy ? 'Running…' : 'Run detection cycle'}
          </button>
          <button onClick={() => onTest(true)} disabled={busy} className="btn btn-green flex-1 py-3 text-sm font-black transition active:scale-[0.98] disabled:opacity-50">
            {busy ? 'Buying…' : 'Test: force paper buy'}
          </button>
        </div>
        <p className="mt-2 text-[11px] text-muted">Detection cycle forces one poll of pump.fun&apos;s newest coins. &ldquo;Force paper buy&rdquo; buys the newest just-listed token with your sniper size (paper only, kill switch + limits still apply).</p>
      </section>

      <section className="panel p-5">
        <p className="text-sm font-black">Sniper settings</p>
        <p className="mt-1 text-xs text-muted">Loaded live from the Worker — these are the exact values the sniper enforces{isLive ? ' (live snipes are capped at your live max trade).' : '.'}</p>
        <div className="mt-3 grid grid-cols-2 gap-2">
          {field('sniper_buy_usd', 'Buy size', 'USDC')}
          {field('sniper_max_mcap_usd', 'Max entry mcap', 'USDC')}
          {field('sniper_min_liquidity_usd', 'Min liquidity', 'USDC')}
          {field('sniper_slippage_bps', 'Slippage cap', 'bps')}
          {field('sniper_cooldown_sec', 'Cooldown', 'sec')}
          {field('sniper_max_per_hour', 'Max snipes / hour', '')}
        </div>
        <label className="mt-3 flex items-center justify-between bg-panel p-4">
          <span className="text-sm font-black">Auto-snipe new pump.fun tokens</span>
          <button
            onClick={() => setSettings({ ...settings, sniper_enabled: sniperOn ? '0' : '1' })}
            className={`toggle ${sniperOn ? 'on' : ''}`}
            aria-label={sniperOn ? 'Turn sniper off' : 'Turn sniper on'}
          >
            {sniperOn ? 'ON' : 'OFF'}
          </button>
        </label>
        <p className="mt-3 bg-panel p-4 text-xs leading-relaxed text-muted">
          Max open positions: <b className="text-main">{maxPositions || '5'}</b> — enforced by the auto-trader across all sources.
          Change it in Settings (it is not a sniper-only value, so it is shown here read-only, never edited twice).
        </p>
        <button onClick={onSave} disabled={saving} className="btn btn-green mt-3 w-full py-4 text-base font-black transition active:scale-[0.98] disabled:opacity-60">
          {saving ? 'Saving…' : 'Save sniper settings'}
        </button>
      </section>

      <section>
        <p className="mb-2 text-sm font-black">Live feed — just created on pump.fun</p>
        {loading && feed.length === 0 ? (
          <div className="space-y-2"><Skeleton className="h-20" /><Skeleton className="h-20" /><Skeleton className="h-20" /></div>
        ) : feed.length === 0 ? (
          <div className="panel p-6 text-center">
            <Crosshair size={28} className="mx-auto text-blue" />
            <p className="mt-3 font-black">No pump.fun tokens detected yet</p>
            <p className="mt-1 text-sm text-muted">Tap &ldquo;Run detection cycle&rdquo; to poll pump.fun&apos;s newest coins now, or wait for the Durable Object&apos;s websocket / 15s poll to fill the feed.</p>
          </div>
        ) : (
          <div className="space-y-2">
            {feed.map((t) => (
            <div key={t.mint} className="panel flex flex-row items-center gap-2.5 p-2.5">
              <TokenLogo token={t} size={36} />
              <div className="min-w-0 flex-1 leading-tight">
                <div className="flex items-center gap-2">
                  <b className="truncate text-sm">{t.symbol}</b>
                  <span className={`shrink-0 px-2 py-0.5 text-[10px] font-black ${t.source === 'ws' ? 'bg-blue/20 text-blue' : 'bg-blue/20 text-blue'}`}>
                    {t.source === 'ws' ? 'WS · instant' : 'POLL · ~15s'}
                  </span>
                  <span className="shrink-0 bg-panel px-2 py-0.5 text-[10px] font-bold text-muted">{ageSeconds(t.detected_at)}s ago</span>
                </div>
                <p className="truncate text-[11px] text-muted">{t.name} <span className="no-upper font-mono" title={t.mint}>· {truncateMint(t.mint)}</span></p>
                <p className="text-[11px] font-semibold text-muted">
                  Mcap {t.mcap ? fmtCompact(t.mcap) : '—'}{t.price_usd ? ` · ${fmtPrice(t.price_usd)}` : ' · price pending'}
                </p>
              </div>
              <button
                onClick={() => onBuy(t)}
                disabled={busy || !t.price_usd}
                className="btn btn-green shrink-0 px-3 py-2 text-xs font-black transition active:scale-[0.97] disabled:opacity-40"
              >
                Buy ${settings.sniper_buy_usd || '1'}
              </button>
            </div>
            ))}
          </div>
        )}
      </section>

      <section>
        <p className="mb-2 text-sm font-black">Sniper log</p>
        <div className="mb-2 flex flex-wrap gap-1.5">
          {['ALL', 'BOUGHT', 'DETECTED', 'SKIPPED', 'FILTERED', 'FAILED'].map((f) => (
            <button key={f} onClick={() => onLogFilter(f)}
              className={`px-2.5 py-1.5 text-[11px] font-black ${logFilter === f ? 'bg-blue text-white' : 'bg-panel text-muted ring-1 ring-line'}`}>
              {f === 'ALL' ? 'All' : f.charAt(0) + f.slice(1).toLowerCase()}
            </button>
          ))}
        </div>
        <p className="mb-2 text-[11px] text-muted">
          {logFilter === 'ALL'
            ? 'Latest events — detections stream in fast, so buys scroll away quickly; filter “Bought” to see every buy.'
            : `Latest ${logFilter.charAt(0) + logFilter.slice(1).toLowerCase()} events — fetched live from the Worker, newest first.`}
        </p>
        {log.length === 0 ? (
          <div className="panel p-5 text-center text-sm text-muted">
            {logFilter === 'BOUGHT'
              ? 'No buys logged yet — when the sniper buys, the price and position number appear here.'
              : logFilter === 'ALL'
                ? 'No sniper events yet — detections, filters, skips and buys will be logged here with their reason.'
                : `No ${logFilter.toLowerCase()} events logged yet.`}
          </div>
        ) : (
          <div className="space-y-2">
            {log.map((e) => (
              <div key={e.id} className="panel p-3.5">
                <div className="flex items-center gap-2">
                  <span className={` px-2 py-0.5 text-[10px] font-black ${
                    e.event === 'BOUGHT' ? 'bg-green/20 text-green'
                    : e.event === 'FILTERED' || e.event === 'SKIPPED' ? 'bg-panel text-muted'
                    : e.event === 'FAILED' ? 'bg-red/20 text-red'
                    : e.event === 'QUEUED_LIVE' ? 'bg-blue/20 text-blue' : 'bg-blue/20 text-blue'}`}>
                    {e.event}
                  </span>
                  <b className="text-sm">{e.symbol}</b>
                  <span className="no-upper shrink-0 font-mono text-[11px] text-muted" title={e.mint}>{truncateMint(e.mint)}</span>
                  <span className="ml-auto text-[11px] text-muted">{timeAgo(e.created_at)} · via {e.source}</span>
                </div>
                <p className="mt-1 text-xs leading-relaxed text-main">{e.detail}</p>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

/* -------------------------------------------------------------- Scanner */
function RowSpark({ token }: { token: Token }) {
  const [data, setData] = useState<number[] | null>(null);
  useEffect(() => {
    let alive = true;
    if (!token.pairAddress) return;
    api.ohlcv(token.pairAddress).then((d) => { if (alive && d?.closes?.length > 1) setData(d.closes); }).catch(() => {});
    return () => { alive = false; };
  }, [token.pairAddress]);
  if (!data) return <div className="h-8 w-20 bg-panel" />;
  return <div className="w-20"><Sparkline data={data} height={32} width={80} /></div>;
}

function ScannerTab({ source, setSource, sort, setSort, tokens, loading, note, query, setQuery, onSearch, onRefresh, onSelect, killOn, isLive, watchlist, watchLoading, onWatchChanged, onToast }: {
  source: 'solana' | 'alpha'; setSource: (s: 'solana' | 'alpha') => void;
  sort: 'new' | 'volume'; setSort: (s: 'new' | 'volume') => void;
  tokens: Token[]; loading: boolean; note: string; query: string; setQuery: (q: string) => void;
  onSearch: () => void; onRefresh: () => void; onSelect: (t: Token) => void; killOn: boolean; isLive: boolean;
  watchlist: WatchItem[]; watchLoading: boolean; onWatchChanged: () => void; onToast: (m: string) => void;
}) {
  return (
    <div className="animate-fadeUp mt-5">
      <div className="flex items-center justify-between">
        <h2 className="text-xl font-black">Scanner</h2>
        <button onClick={onRefresh} className="flex items-center gap-1.5 bg-panel px-3 py-2 text-xs font-bold ring-1 ring-line" aria-label="Refresh scanner">
          <RefreshCw size={14} className={loading ? 'animate-spin' : ''} /> Refresh
        </button>
      </div>

      <div className="mt-3 grid grid-cols-2 gap-1 bg-panel p-1 ring-1 ring-line">
        {(['solana', 'alpha'] as const).map((s) => (
          <button key={s} onClick={() => setSource(s)}
            className={` py-2.5 text-sm font-black transition ${source === s ? 'bg-green text-white' : 'text-muted'}`}>
            {s === 'solana' ? 'Solana Degen' : 'Binance Alpha'}
          </button>
        ))}
      </div>

      {source === 'solana' && (
        <>
          <form className="mt-3 flex items-center gap-2 bg-panel px-4 py-3 ring-1 ring-line"
            onSubmit={(e) => { e.preventDefault(); onSearch(); }}>
            <Search size={17} className="shrink-0 text-muted" />
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search symbol or contract address…"
              className="w-full bg-transparent text-sm outline-none placeholder:text-muted" />
            {query && <button type="button" onClick={() => setQuery('')} aria-label="Clear search"><X size={16} className="text-muted" /></button>}
          </form>
          <div className="mt-3 flex items-center gap-2">
            <span className="text-xs font-bold text-muted">Sort:</span>
            {(['new', 'volume'] as const).map((s) => (
              <button key={s} onClick={() => setSort(s)}
                className={` px-3 py-1.5 text-xs font-bold ${sort === s ? 'bg-green text-white' : 'bg-panel text-muted ring-1 ring-line'}`}>
                {s === 'new' ? 'Newest first' : 'Top volume'}
              </button>
            ))}
            <span className="ml-auto bg-panel px-2.5 py-1.5 text-[11px] font-bold text-muted ring-1 ring-line">Liq ≥ $5K · MC ≥ $10K</span>
          </div>
        </>
      )}
      {source === 'alpha' && (
        <p className="mt-3 bg-panel p-3 text-xs leading-relaxed text-main ring-1 ring-line">
          Official Binance Alpha list, sorted by 24h volume. Prices are live public data — {isLive ? 'buys execute for REAL on Binance Spot (spot-listed tokens only).' : 'paper buys only.'}
        </p>
      )}

      {killOn && (
        <p className="mt-3 flex items-center gap-2 bg-red/15 p-3 text-xs font-bold text-main ring-1 ring-red/30">
          <OctagonX size={16} className="text-red" /> Kill switch is ON — {isLive ? 'live' : 'paper'} buys are paused until you resume on Home.
        </p>
      )}

      {note && <p className="mt-3 bg-blue/10 p-3 text-xs leading-relaxed text-main ring-1 ring-blue/30">{note}</p>}

      {/* Watchlist */}
      <section className="mt-5">
        <div className="mb-2 flex items-center gap-2">
          <Star size={15} className="text-blue" />
          <p className="text-sm font-black">Watchlist</p>
          <span className="text-xs text-muted">{watchlist.length} saved</span>
        </div>
        {watchLoading && watchlist.length === 0 ? (
          <Skeleton className="h-16" />
        ) : watchlist.length === 0 ? (
          <p className=" bg-panel p-4 text-center text-xs text-muted ring-1 ring-line">
            Nothing watched yet — open any token and tap <b className="text-main">Watch</b> to track it here with a live price.
          </p>
        ) : (
          <div className="space-y-2">
            {watchlist.map((w) => (
              <div key={w.mint} className="panel flex flex-row items-center gap-2.5 p-2.5">
                <TokenLogo token={w} size={36} />
                <button
                  className="min-w-0 flex-1 text-left"
                  onClick={() => onSelect({
                    mint: w.mint, symbol: w.symbol, name: w.name, chain: w.chain,
                    source: (w.source === 'alpha' ? 'alpha' : 'solana') as Token['source'],
                    priceUsd: w.priceUsd ?? 0, pairAddress: w.pair_address, alphaSymbol: w.alpha_symbol,
                    iconUrl: w.icon_url || undefined,
                  })}
                >
                  <b className="block truncate text-sm">{w.symbol}</b>
                  <span className="block truncate text-xs text-muted">{w.name}</span>
                </button>
                <span className="shrink-0 text-right text-sm font-black tabular-nums">{w.priceUsd ? fmtPrice(w.priceUsd) : '—'}</span>
                <button
                  aria-label={`Remove ${w.symbol} from watchlist`}
                  onClick={async () => { try { await api.watchRemove(w.mint); onWatchChanged(); } catch (e: any) { onToast(e?.message || 'Could not remove.'); } }}
                  className="shrink-0 bg-panel p-1.5 text-muted hover:text-main"
                >
                  <X size={14} />
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      {loading ? (
        <div className="mt-6 space-y-2"><Skeleton className="h-20" /><Skeleton className="h-20" /><Skeleton className="h-20" /></div>
      ) : tokens.length === 0 ? (
        <div className="mt-6 bg-panel p-6 text-center ring-1 ring-line">
          <Radar size={28} className="mx-auto text-blue" />
          <p className="mt-3 font-black">No tokens found</p>
          <p className="mt-1 text-sm text-muted">The scanner returned nothing for these filters. Try refreshing or a different search.</p>
        </div>
      ) : (
        <div className="mt-5 space-y-2">
          {tokens.map((t, i) => (
            <button key={`${t.source}-${t.mint}-${t.pairAddress || ''}`} onClick={() => onSelect(t)}
              className="panel flex w-full flex-row items-center gap-2.5 p-2 text-left transition active:scale-[0.99]">
              <TokenLogo token={t} size={36} />
              <span className="min-w-0 flex-1 leading-tight">
                <span className="flex items-center gap-2">
                  <b className="truncate text-sm">{t.symbol}</b>
                  {source === 'solana' && t.pairCreatedAt && <span className="shrink-0 bg-panel px-2 py-0.5 text-[10px] font-bold text-muted">{timeAgo(t.pairCreatedAt)}</span>}
                  {source === 'alpha' && <span className="shrink-0 bg-panel px-2 py-0.5 text-[10px] font-bold text-muted">{t.chain}</span>}
                </span>
                <span className="block truncate text-[11px] text-muted">
                  {t.name} · Liq {fmtCompact(t.liquidityUsd || 0)} · MC {fmtCompact(t.mcap || t.fdv || 0)}{t.volume24h ? ` · Vol ${fmtCompact(t.volume24h)}` : ''}
                </span>
              </span>
              {i < 12 && t.pairAddress && <RowSpark token={t} />}
              <span className="shrink-0 text-right leading-tight">
                <span className="block text-sm font-black tabular-nums">{fmtPrice(t.priceUsd)}</span>
                <span className={`block text-[11px] font-bold ${(t.change24h ?? 0) >= 0 ? 'text-green' : 'text-red'}`}>{fmtPct(t.change24h)}</span>
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------ Positions */
/** Wallet asset row — one open position, live-priced. The holding value and
 *  P&L recompute from the 10-second DexScreener quotes, so the numbers move
 *  between Worker ticks. Tapping opens the token detail sheet. */
function PositionRow({ p, quotes, onOpen }: { p: Position; quotes?: LiveQuoteMap; onOpen?: (p: Position) => void }) {
  const [logoBroken, setLogoBroken] = useState(false);
  const quote = quotes?.[p.mint.toLowerCase()];
  const { price, live } = livePriceFor(p.mint, quotes || {}, p.last_price, p.entry_price);
  // P&L against entry price × REMAINING qty — the original amount_usd is
  // too big a cost basis after a partial TP1 sell halves the qty.
  const cost = p.entry_price * p.qty;
  const value = price * p.qty;
  const pnl = value - cost;
  const pnlPct = cost ? (pnl / cost) * 100 : 0;
  const change24h = quote?.change24h ?? null;
  return (
    <button onClick={() => onOpen?.(p)} className="panel flex w-full flex-row items-center gap-3 p-3.5 text-left transition active:scale-[0.99]">
      {quote?.iconUrl && !logoBroken ? (
        <img src={quote.iconUrl} alt="" className="h-11 w-11 shrink-0 rounded-full bg-panel object-cover" onError={() => setLogoBroken(true)} />
      ) : (
        <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-green text-lg font-black text-white">{(p.symbol || '?').slice(0, 1)}</div>
      )}
      <span className="min-w-0 flex-1 leading-tight">
        <span className="flex items-center gap-2">
          <b className="truncate text-[15px]">{p.symbol}</b>
          <span className="shrink-0 rounded bg-panel px-2 py-0.5 text-[10px] font-bold text-main ring-1 ring-line">{p.source === 'alpha' ? 'Alpha' : p.source === 'pumpfun' ? 'pump.fun' : 'Solana'}</span>
          {change24h !== null && (
            <span className={`shrink-0 text-[11px] font-bold ${change24h >= 0 ? 'text-green' : 'text-red'}`}>{fmtPct(change24h)}</span>
          )}
        </span>
        <span className="mt-0.5 block truncate text-xs text-muted">
          {p.name} · {fmtPrice(price)}{live ? '' : ' · last known'}
        </span>
      </span>
      <span className="shrink-0 text-right leading-tight">
        <span className="block text-[15px] font-black tabular-nums"><TweenUsd value={value} /></span>
        <span className={`block text-xs font-bold ${pnl >= 0 ? 'text-green' : 'text-red'}`}>{pnl >= 0 ? '+' : ''}<TweenUsd value={Math.abs(pnl)} /> ({pnlPct.toFixed(1)}%)</span>
      </span>
      <ChevronRight size={16} className="shrink-0 text-muted" />
    </button>
  );
}

function PositionsTab({ positions, onChanged, onToast, liveQuotes, liveAgeSec, liveStale, onOpenPosition }: {
  positions: Position[]; onChanged: () => void; onToast: (m: string) => void;
  liveQuotes: LiveQuoteMap; liveAgeSec: number | null; liveStale: boolean; onOpenPosition: (p: Position) => void;
}) {
  const [busy, setBusy] = useState<number | null>(null);
  async function act(id: number, kind: 'sell50' | 'close') {
    setBusy(id);
    try {
      const r = kind === 'close' ? await api.close(id) : await api.sell(id, 0.5);
      onToast(`${r.live ? 'LIVE' : 'Paper'} sell filled @ ${fmtPrice(r.price)} — P&L ${fmtUsd(r.pnl)}.`);
      await onChanged();
    } catch (e: any) { onToast(e?.message || 'Sell failed.'); }
    finally { setBusy(null); }
  }
  return (
    <div className="animate-fadeUp mt-5">
      <div className="flex items-center justify-between">
        <h2 className="text-xl font-black">Positions</h2>
        <button onClick={async () => { await api.tick(); await onChanged(); onToast('SL/TP check run — positions updated.'); }}
          className="flex items-center gap-1.5 bg-panel px-3 py-2 text-xs font-bold ring-1 ring-line">
          <RefreshCw size={14} /> Check SL/TP now
        </button>
      </div>
      {/* Freshness lives in the one line under the header — this tab keeps
          only the tap hint, not a second copy of the same claim. */}
      <p className="mt-2 text-xs text-muted">Tap a position for its chart and SL / TP — prices follow the live feed shown at the top of the page.</p>
      {positions.length === 0 ? (
        <div className="mt-6 bg-panel p-6 text-center ring-1 ring-line">
          <Briefcase size={28} className="mx-auto text-blue" />
          <p className="mt-3 font-black">No open positions</p>
          <p className="mt-1 text-sm text-muted">Paper buys from the Scanner or the Sniper will appear here with live SL / TP progress.</p>
        </div>
      ) : (
        <div className="mt-4 space-y-3">
          {positions.map((p) => (
            <div key={p.id}>
              <PositionRow p={p} quotes={liveQuotes} onOpen={onOpenPosition} />
              <div className="mt-2 flex gap-2">
                <button disabled={busy === p.id} onClick={() => act(p.id, 'sell50')}
                  className="flex-1 bg-panel py-3 text-sm font-black text-main ring-1 ring-line transition active:scale-[0.98] disabled:opacity-50">
                  Sell 50%
                </button>
                <button disabled={busy === p.id} onClick={() => act(p.id, 'close')}
                  className="btn btn-green flex-1 py-3 text-sm font-black transition active:scale-[0.98] disabled:opacity-50">
                  {busy === p.id ? 'Selling…' : 'Close position'}
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------- Activity */
function ActivityTab({ trades, analytics, sniperEvents, activityError, onRetryActivity }: {
  trades: Trade[]; analytics: Analytics | null;
  sniperEvents?: SniperLogEntry[]; activityError?: string; onRetryActivity?: () => void;
}) {
  // Defensive: a missing/undefined trade list must render an empty state,
  // never throw and blank the app.
  const rows = trades || [];
  const [filter, setFilter] = useState<'all' | 'buys' | 'sells' | 'auto' | 'manual'>('all');
  const [symbolFilter, setSymbolFilter] = useState<string>('all');
  const symbols = useMemo(() => [...new Set(rows.map((t) => t.symbol))].sort(), [rows]);
  const filtered = rows.filter((t) => {
    if (symbolFilter !== 'all' && t.symbol !== symbolFilter) return false;
    if (filter === 'buys') return t.side.startsWith('BUY');
    if (filter === 'sells') return t.side.startsWith('SELL');
    if (filter === 'auto') return t.side.includes('AUTO') || t.side.includes('SNIPER');
    if (filter === 'manual') return !t.side.includes('AUTO') && !t.side.includes('SNIPER') && (t.side.includes('PAPER') || t.side.includes('LIVE'));
    return true;
  });
  const sniperBuys = (sniperEvents || []).filter((e) => e.event === 'BOUGHT');
  // Largest closed trade by P&L — the wallet hero's balance is mostly this
  // one trade (yellbag +$439,547.57 TP2), so it gets its own highlight card
  // instead of hiding in the list. Only closed trades carry a pnl.
  const bestTrade = useMemo(() => {
    const closed = rows.filter((t) => t.pnl !== null && t.pnl !== undefined);
    if (!closed.length) return null;
    return closed.reduce((best, t) => ((t.pnl ?? 0) > (best.pnl ?? 0) ? t : best));
  }, [rows]);
  return (
    <div className="animate-fadeUp mt-5">
      <h2 className="text-xl font-black">Activity</h2>
      {activityError && (
        <p className="mt-3 bg-yellow/15 p-3 text-xs font-semibold leading-relaxed text-main ring-1 ring-yellow/40">
          Activity feed could not be loaded ({activityError}) — showing trades from the last account refresh.
          {onRetryActivity && <button onClick={onRetryActivity} className="ml-2 font-bold text-blue underline">Retry</button>}
        </p>
      )}
      {analytics && analytics.totalTrades > 0 && (
        <p className="mt-1 text-xs text-muted">
          {analytics.totalTrades} closed · {analytics.winRate}% win rate · profit factor {fmtProfitFactor(analytics.profitFactor, analytics.losses)} · total P&amp;L {fmtUsd(analytics.totalPnl)}
        </p>
      )}
      {bestTrade && (
        <div className="mt-3 flex items-start gap-3 rounded-xl bg-blue/5 p-4 ring-1 ring-blue/25">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-blue text-white">
            <Trophy size={18} />
          </span>
          <div className="min-w-0">
            <p className="text-[11px] font-bold tracking-wide text-muted">Largest closed trade — where most of the balance came from</p>
            <p className="mt-0.5 text-[15px] font-black text-main">
              {bestTrade.symbol} · {bestTrade.side} ·{' '}
              <span className={(bestTrade.pnl ?? 0) >= 0 ? 'text-green' : 'text-red'}>
                {(bestTrade.pnl ?? 0) >= 0 ? '+' : ''}{fmtUsd(bestTrade.pnl ?? 0)}
              </span>
            </p>
            <p className="mt-0.5 text-xs text-muted">
              {timeAgo(bestTrade.created_at)} · {bestTrade.qty.toLocaleString()} @ {fmtPrice(bestTrade.price)}
              {bestTrade.note ? ` · ${bestTrade.note}` : ''}
            </p>
          </div>
        </div>
      )}
      <div className="mt-3 flex flex-wrap gap-2">
        {(['all', 'buys', 'sells', 'auto', 'manual'] as const).map((f) => (
          <button key={f} onClick={() => setFilter(f)}
            className={` px-3.5 py-2 text-xs font-black capitalize transition ${filter === f ? 'bg-green text-white' : 'bg-panel text-muted ring-1 ring-line'}`}>
            {f}
          </button>
        ))}
      </div>
      {symbols.length > 1 && (
        <select value={symbolFilter} onChange={(e) => setSymbolFilter(e.target.value)}
          className="mt-3 w-full bg-panel px-3 py-3 text-sm font-bold text-main ring-1 ring-line outline-none [[&>option]:text-white>option]:text-black">
          <option value="all">All tokens</option>
          {symbols.map((s) => <option key={s} value={s}>{s} only</option>)}
        </select>
      )}
      {rows.length === 0 ? (
        <div className="mt-6 bg-panel p-6 text-center ring-1 ring-line">
          <ActivityIcon size={28} className="mx-auto text-blue" />
          <p className="mt-3 font-black">No trades yet</p>
          <p className="mt-1 text-sm text-muted">Buys, SL/TP auto-sells and manual sells will be listed here.</p>
        </div>
      ) : filtered.length === 0 ? (
        <div className="mt-6 bg-panel p-6 text-center ring-1 ring-line">
          <p className="font-black">Nothing matches this filter</p>
          <p className="mt-1 text-sm text-muted">Try another filter or token.</p>
        </div>
      ) : (
        <div className="mt-4 space-y-2">
          {filtered.map((t) => (
            <div key={t.id} className="panel p-4">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <p className="font-black">{t.symbol} <span className="ml-1 text-xs font-bold text-muted">{t.side}</span></p>
                  <p className="text-xs text-muted">{timeAgo(t.created_at)} · {t.qty.toFixed(4)} @ {fmtPrice(t.price)}</p>
                  {t.note && <p className="mt-0.5 text-xs text-muted">{t.note}</p>}
                </div>
                <div className="text-right">
                  <p className="text-sm font-black tabular-nums">{fmtUsd(t.amount_usd)}</p>
                  {t.pnl !== null && t.pnl !== undefined && (
                    <p className={`text-xs font-bold ${t.pnl >= 0 ? 'text-green' : 'text-red'}`}>{t.pnl >= 0 ? '+' : ''}{fmtUsd(t.pnl)}</p>
                  )}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
      {sniperBuys.length > 0 && (
        <section className="mt-6">
          <p className="mb-2 text-sm font-black">Sniper buys — from the sniper log</p>
          <p className="mb-2 text-[11px] text-muted">Same buys as above, with the detection path and position number the trade row does not carry.</p>
          <div className="space-y-2">
            {sniperBuys.map((e) => (
              <div key={e.id} className="panel p-3.5">
                <div className="flex items-center gap-2">
                  <span className="bg-green/20 px-2 py-0.5 text-[10px] font-black text-green">BOUGHT</span>
                  <b className="text-sm">{e.symbol}</b>
                  <span className="no-upper shrink-0 font-mono text-[11px] text-muted" title={e.mint}>{truncateMint(e.mint)}</span>
                  <span className="ml-auto text-[11px] text-muted">{timeAgo(e.created_at)} · via {e.source}</span>
                </div>
                <p className="mt-1 text-xs leading-relaxed text-main">{e.detail}</p>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
function SettingsTab({ form, setForm, saving, onSave, killOn, onToggleKill, resetArmed, onReset, onCancelReset, isLive, state, onOpenMode, onGoSniper }: {
  form: Settings; setForm: (s: Settings) => void; saving: boolean; onSave: () => void;
  killOn: boolean; onToggleKill: () => void; resetArmed: boolean; onReset: () => void; onCancelReset: () => void;
  isLive: boolean; state: State; onOpenMode: () => void; onGoSniper: () => void;
}) {
  const field = (key: keyof Settings, label: string, suffix: string) => (
    <label className="block bg-panel p-4">
      <span className="text-xs font-bold tracking-wide text-muted">{label}</span>
      <span className="mt-1 flex items-center gap-2">
        <input type="number" min={0} value={form[key]} onChange={(e) => setForm({ ...form, [key]: e.target.value })}
          className="w-full bg-transparent text-xl font-black outline-none" />
        <span className="text-sm font-bold text-muted">{suffix}</span>
      </span>
    </label>
  );
  return (
    <div className="animate-fadeUp mt-5 space-y-4">
      <h2 className="text-xl font-black">Settings</h2>
      <p className="text-sm text-muted">These rules apply to every new paper trade. Existing positions keep the SL / TP they opened with.</p>
      <div className="grid grid-cols-2 gap-2">
        {field('trade_size_usd', 'Trade size', 'USDC')}
        {field('sl_pct', 'Stop-loss', '%')}
        {field('tp1_pct', 'Take-profit 1', '%')}
        {field('tp1_sell_pct', 'TP1 sells', '%')}
        {field('tp2_pct', 'Take-profit 2', '%')}
        {field('max_positions', 'Max positions', '')}
        {field('daily_loss_limit_usd', 'Daily loss limit', 'USDC')}
        {field('live_max_trade_usd', 'Live max trade', 'USDC')}
        {field('live_daily_loss_usd', 'Live daily loss', 'USDC')}
        {field('max_price_impact_pct', 'Max price impact', '%')}
      </div>
      <button onClick={onGoSniper} className="panel flex flex-row w-full items-center justify-between p-4 text-left">
        <span>
          <span className="flex items-center gap-2 font-black"><Zap size={16} className="text-blue" /> pump.fun sniper settings</span>
          <span className="mt-0.5 block text-xs text-muted">Buy size, max entry mcap, slippage, cooldown and hourly cap live on the Sniper tab.</span>
        </span>
        <span className="text-blue">→</span>
      </button>
      <section className={` p-5 ring-1 ${isLive ? 'bg-red/20 ring-red/40' : 'bg-panel ring-line'}`}>
        <p className="font-black">{isLive ? '● LIVE TRADING IS ON' : '● PAPER TRADING'}</p>
        <p className="mt-1 text-sm leading-relaxed text-main">
          {isLive
            ? 'Real money moves on every buy and sell. Caps: max trade $' + (state.settings.live_max_trade_usd || '5') + ', daily loss $' + (state.settings.live_daily_loss_usd || '20') + '.'
            : 'No real money moves. Switching to live needs the Worker secrets (SOLANA_PRIVATE_KEY, and BINANCE_API_KEY + BINANCE_API_SECRET for Alpha) plus your confirmation in the sheet.'}
        </p>
        <button onClick={onOpenMode} className="mt-3 w-full bg-green py-3.5 text-sm font-black text-white transition active:scale-[0.98]">
          {isLive ? 'Switch back to paper' : 'Switch to live…'}
        </button>
      </section>
      <button onClick={onSave} disabled={saving}
        className="btn btn-green w-full py-4 text-base font-black transition active:scale-[0.98] disabled:opacity-60">
        {saving ? 'Saving…' : 'Save settings'}
      </button>

      <section className="panel p-5">
        <p className="font-black">Kill switch</p>
        <p className="mt-1 text-sm text-muted">Pauses all new paper buys, the sniper and the SL/TP engine until you switch it back off.</p>
        <button onClick={onToggleKill} className={`mt-3 w-full py-3.5 text-sm font-black transition active:scale-[0.98] ${killOn ? 'bg-green text-white' : 'btn btn-green'}`}>
          {killOn ? 'Resume auto-trading' : 'Pause auto-trading'}
        </button>
      </section>

      <section className="panel p-5">
        <p className="font-black">Reset paper account</p>
        <p className="mt-1 text-sm text-muted">Back to $10,000 virtual USDC. Clears all positions and history.</p>
        <div className="mt-3 flex gap-2">
          <button onClick={onReset} className={`flex-1 py-3.5 text-sm font-black transition active:scale-[0.98] ${resetArmed ? 'bg-red text-white' : 'bg-green text-white'}`}>
            {resetArmed ? 'Tap again to confirm reset' : 'Reset paper account'}
          </button>
          {resetArmed && <button onClick={onCancelReset} className=" bg-panel px-4 text-sm font-bold text-main ring-1 ring-line">Cancel</button>}
        </div>
      </section>
      <p className="pb-2 text-center text-xs text-muted">Snipe Spirit · Cloudflare · Paper / Live — not financial advice</p>
    </div>
  );
}

/* ------------------------------------------------------------ Mode sheet */
function ModeSheet({ state, isLive, busy, confirm, setConfirm, risk, setRisk, missing, onClose, onSwitch }: {
  state: State; isLive: boolean; busy: boolean;
  confirm: boolean; setConfirm: (v: boolean) => void;
  risk: boolean; setRisk: (v: boolean) => void;
  missing: string[]; onClose: () => void; onSwitch: (m: 'paper' | 'live') => void;
}) {
  const sec = state.secrets || { solana: false, binance: false };
  const killOn = state.settings.kill_switch === '1';
  const canGoLive = sec.solana && !killOn;
  const reqs: [string, boolean][] = [
    ['SOLANA_PRIVATE_KEY Worker secret set', sec.solana],
    ['BINANCE_API_KEY + BINANCE_API_SECRET set (Alpha live trades only)', sec.binance],
    ['Kill switch OFF', !killOn],
  ];
  return (
    <div role="dialog" aria-modal="true">
      <button aria-label="Close" className="modal-backdrop" onClick={onClose} />
      <div className="config-modal">
        <div className="modal-header">
          <div>
            <h2 className="text-xl font-black">Trading mode</h2>
            <p className="text-sm text-muted">
              Current mode: <b className={isLive ? 'text-red' : 'text-green'}>{isLive ? '● LIVE (real money)' : '● PAPER (virtual $10,000)'}</b>
            </p>
          </div>
          <button onClick={onClose} className="btn" aria-label="Close"><X size={18} /></button>
        </div>

        {!isLive && (
          <>
            <p className="mt-4 text-sm font-black">What live mode needs</p>
            <div className="mt-2 space-y-2">
              {reqs.map(([label, ok]) => (
                <div key={label} className="flex items-center gap-2 bg-panel p-3 text-sm">
                  <span className={`flex h-6 w-6 shrink-0 items-center justify-center text-xs font-black ${ok ? 'bg-green text-white' : 'bg-red text-white'}`}>
                    {ok ? '✓' : '✕'}
                  </span>
                  <span className={ok ? '' : 'font-semibold'}>{label}</span>
                </div>
              ))}
              <div className="flex items-center gap-2 bg-panel p-3 text-sm">
                <span className="flex h-6 w-6 shrink-0 items-center justify-center bg-green text-xs font-black text-white">$</span>
                <span>Live caps: max trade ${state.settings.live_max_trade_usd || '5'} · daily loss ${state.settings.live_daily_loss_usd || '20'} · max price impact {state.settings.max_price_impact_pct || '5'}% (change in Settings)</span>
              </div>
            </div>
            <div className="mt-3 bg-red/10 p-3 text-sm leading-relaxed text-red ring-1 ring-red/30">
              <b>Real money is at risk.</b> Degen tokens can rug or lose liquidity in seconds — a stop-loss cannot
              always save a trade. Start small, keep the kill switch handy, and never trade money you cannot afford to lose.
              Secrets are added in the Cloudflare dashboard (Worker → Settings → Variables → Secrets), never in chat.
            </div>
            <label className="mt-3 flex items-start gap-2 bg-panel p-3 text-sm font-semibold">
              <input type="checkbox" checked={confirm} onChange={(e) => setConfirm(e.target.checked)} className="mt-0.5 h-5 w-5 accent-[#2563EB]" />
              I confirm I want to switch to LIVE trading.
            </label>
            <label className="mt-2 flex items-start gap-2 bg-panel p-3 text-sm font-semibold">
              <input type="checkbox" checked={risk} onChange={(e) => setRisk(e.target.checked)} className="mt-0.5 h-5 w-5 accent-[#2563EB]" />
              I understand real money is at risk and I can lose it.
            </label>
            {missing.length > 0 && (
              <div className="mt-3 bg-red/10 p-3 text-sm text-red ring-1 ring-red/30">
                <b>Cannot switch to LIVE yet:</b>
                <ul className="mt-1 list-disc pl-5">{missing.map((m) => <li key={m}>{m}</li>)}</ul>
              </div>
            )}
            <button
              onClick={() => onSwitch('live')}
              disabled={busy || !confirm || !risk || !canGoLive}
              className="mt-4 w-full bg-red py-4 text-base font-black text-white transition active:scale-[0.98] disabled:opacity-40"
            >
              {busy ? 'Switching…' : 'Switch to LIVE trading'}
            </button>
            {!canGoLive && <p className="mt-2 text-center text-xs text-muted">Add the missing secret(s) in the Cloudflare dashboard first, or turn the kill switch off.</p>}
          </>
        )}

        {isLive && (
          <>
            <div className="mt-4 bg-red/10 p-3 text-sm leading-relaxed text-red ring-1 ring-red/30">
              <b>You are LIVE.</b> Switching back to paper stops all new live buys immediately. Any open live
              positions stay live — they keep exiting for real on SL / TP, and the reset button stays blocked
              until they are closed.
            </div>
            <button
              onClick={() => onSwitch('paper')}
              disabled={busy}
              className="mt-4 w-full bg-green py-4 text-base font-black text-white transition active:scale-[0.98] disabled:opacity-60"
            >
              {busy ? 'Switching…' : 'Switch back to PAPER — one tap'}
            </button>
          </>
        )}
      </div>
    </div>
  );
}
