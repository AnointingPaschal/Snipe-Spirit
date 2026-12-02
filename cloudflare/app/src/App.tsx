import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity as ActivityIcon, Briefcase, Home as HomeIcon, Loader2, OctagonX,
  Power, Radar, RefreshCw, Search, Settings as SettingsIcon, ShieldAlert,
  TrendingDown, TrendingUp, Wallet, X,
} from 'lucide-react';
import { api, apiAvailable, dexSearchDirect, fmtCompact, fmtPct, fmtPrice, fmtUsd, timeAgo } from './lib/api';
import { DEFAULT_SETTINGS, type Position, type Settings, type State, type Token, type Trade } from './lib/types';
import TokenSheet from './components/TokenSheet';
import { ProgressBar, Sparkline } from './components/charts';

type Tab = 'home' | 'scanner' | 'positions' | 'activity' | 'settings';

const TABS: { id: Tab; label: string; icon: typeof HomeIcon }[] = [
  { id: 'home', label: 'Home', icon: HomeIcon },
  { id: 'scanner', label: 'Scanner', icon: Radar },
  { id: 'positions', label: 'Positions', icon: Briefcase },
  { id: 'activity', label: 'Activity', icon: ActivityIcon },
  { id: 'settings', label: 'Settings', icon: SettingsIcon },
];

export default function App() {
  const [tab, setTab] = useState<Tab>('home');
  const [state, setState] = useState<State | null>(null);
  const [stateError, setStateError] = useState('');
  const [loading, setLoading] = useState(true);
  const [health, setHealth] = useState<Record<string, string>>({});
  const [toast, setToast] = useState('');

  // Mode switch (paper <-> live)
  const [modeSheetOpen, setModeSheetOpen] = useState(false);
  const [modeBusy, setModeBusy] = useState(false);
  const [modeConfirm, setModeConfirm] = useState(false);
  const [modeRisk, setModeRisk] = useState(false);
  const [modeMissing, setModeMissing] = useState<string[]>([]);
  const isLive = state?.mode === 'live' || state?.settings?.mode === 'live';

  // Scanner
  const [scanSource, setScanSource] = useState<'solana' | 'alpha'>('solana');
  const [sort, setSort] = useState<'new' | 'volume'>('new');
  const [tokens, setTokens] = useState<Token[]>([]);
  const [scanNote, setScanNote] = useState('');
  const [scanLoading, setScanLoading] = useState(false);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<Token | null>(null);

  // Settings form
  const [form, setForm] = useState<Settings>(DEFAULT_SETTINGS);
  const [saving, setSaving] = useState(false);
  const [resetArmed, setResetArmed] = useState(false);

  const loadState = useCallback(async () => {
    if (!apiAvailable()) { setLoading(false); setStateError('Worker API URL is not configured in this build.'); return; }
    try {
      const s = await api.state();
      setState(s);
      setForm(s.settings || DEFAULT_SETTINGS);
      setStateError('');
    } catch (e: any) {
      setStateError(e?.message || 'Could not reach the Snipe Spirit Worker.');
    } finally { setLoading(false); }
  }, []);

  useEffect(() => { loadState(); }, [loadState]);
  useEffect(() => {
    const t = setInterval(loadState, 30000);
    return () => clearInterval(t);
  }, [loadState]);
  useEffect(() => {
    if (!apiAvailable()) return;
    api.health().then((h) => setHealth(h?.checks || {})).catch(() => {});
  }, []);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(''), 5000);
    return () => clearTimeout(t);
  }, [toast]);

  const loadScanner = useCallback(async (source: 'solana' | 'alpha', q = '', srt: 'new' | 'volume' = sort) => {
    setScanLoading(true); setScanNote('');
    try {
      if (source === 'alpha') {
        const d = await api.alpha();
        setTokens(d?.tokens || []);
        if (!d?.ok) setScanNote(d?.note || 'Binance Alpha list unavailable right now.');
      } else if (q.trim()) {
        // Search path: Worker first, direct DexScreener as fallback.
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
  const equitySeries = useMemo(() => {
    if (!state) return [10000];
    const pts = [10000];
    let run = 10000;
    [...(state.trades || [])].reverse().forEach((t) => { if (t.pnl) { run += t.pnl; pts.push(run); } });
    return pts.length > 1 ? pts : [10000, state.equity];
  }, [state]);

  async function toggleKill() {
    if (!state) return;
    try {
      const r = await api.killswitch(!killOn);
      setState({ ...state, settings: { ...state.settings, kill_switch: r.killSwitch ? '1' : '0' } });
      setToast(r.killSwitch ? 'Kill switch ON — auto-trading paused.' : 'Kill switch OFF — auto-trading resumed.');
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
      await loadState();
      setToast('Paper account reset to $10,000. Positions and history cleared.');
    } catch (e: any) { setToast(e?.message || 'Reset failed.'); }
  }

  return (
    <div className="min-h-full bg-ink text-white">
      <div className="mx-auto max-w-[720px] px-4 pb-32 pt-5">
        {/* Header */}
        <header className="flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-binance text-xl font-black text-ink">S</div>
            <div>
              <h1 className="text-lg font-black leading-none tracking-tight">SNIPE SPIRIT</h1>
              <p className="mt-1 text-[11px] font-bold uppercase tracking-widest text-muted">Alpha + Solana Degen · Cloudflare</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button onClick={() => setModeSheetOpen(true)} aria-label="Trading mode"
              className={`flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[12px] font-black tracking-wide ${isLive ? 'bg-loss text-white' : 'bg-[#22C55E] text-white'}`}>
              <span className="h-2 w-2 rounded-full bg-white animate-pulseDot" />
              {isLive ? '● LIVE' : '● PAPER'}
            </button>
            <span className="hidden items-center gap-1.5 rounded-full bg-panel px-2.5 py-1.5 text-[11px] font-bold sm:flex">
              <span className={`h-2 w-2 rounded-full ${Object.values(health).some((v) => v === 'down') ? 'bg-loss' : 'bg-binance animate-pulseDot'}`} />
              {Object.values(health).some((v) => v === 'down') ? 'API ISSUE' : 'API OK'}
            </span>
          </div>
        </header>

        {stateError && (
          <div className="mt-4 flex items-start gap-2 rounded-2xl bg-loss/15 p-3 text-sm text-white">
            <ShieldAlert size={18} className="mt-0.5 shrink-0 text-loss" />
            <span>{stateError} Paper balances and trades need the Worker — scanner search may still work directly.</span>
          </div>
        )}

        {loading && (
          <div className="mt-16 flex flex-col items-center gap-3 text-muted">
            <Loader2 className="animate-spin" size={28} />
            <p className="text-sm">Loading paper account…</p>
          </div>
        )}

        {!loading && tab === 'home' && state && <HomeTab state={state} equitySeries={equitySeries} killOn={killOn} onToggleKill={toggleKill} onGo={setTab} isLive={isLive} onOpenMode={() => { setModeMissing([]); setModeSheetOpen(true); }} />}
        {!loading && tab === 'scanner' && (
          <ScannerTab
            source={scanSource} setSource={setScanSource} sort={sort} setSort={setSort}
            tokens={tokens} loading={scanLoading} note={scanNote} query={query} setQuery={setQuery}
            onSearch={() => loadScanner('solana', query, sort)}
            onRefresh={() => loadScanner(scanSource, scanSource === 'solana' ? query : '', sort)}
            onSelect={setSelected} killOn={killOn} isLive={isLive}
          />
        )}
        {!loading && tab === 'positions' && state && <PositionsTab positions={state.positions} onChanged={loadState} onToast={setToast} />}
        {!loading && tab === 'activity' && state && <ActivityTab trades={state.trades} />}
        {!loading && tab === 'settings' && state && (
          <SettingsTab form={form} setForm={setForm} saving={saving} onSave={saveSettings}
            killOn={killOn} onToggleKill={toggleKill} resetArmed={resetArmed} onReset={doReset}
            onCancelReset={() => setResetArmed(false)}
            isLive={isLive} state={state} onOpenMode={() => { setModeMissing([]); setModeSheetOpen(true); }} />
        )}
      </div>

      {/* Floating bottom nav — 5 tabs, yellow active pill, no green */}
      <nav className="fixed inset-x-0 bottom-0 z-40 flex justify-center px-4 pb-4" style={{ paddingBottom: 'max(1rem, env(safe-area-inset-bottom))' }}>
        <div className="flex w-full max-w-[720px] items-center justify-between rounded-full bg-panel px-2 py-2 shadow-nav ring-1 ring-white/10">
          {TABS.map(({ id, label, icon: Icon }) => {
            const active = tab === id;
            const badge = id === 'positions' ? state?.positions?.length || 0 : 0;
            return (
              <button
                key={id}
                onClick={() => setTab(id)}
                aria-label={label}
                className={`relative flex flex-1 flex-col items-center gap-0.5 rounded-full px-1 py-2 text-[11px] font-bold transition ${active ? 'bg-binance text-ink' : 'text-white/70 hover:text-white'}`}
              >
                <span className="relative">
                  <Icon size={20} strokeWidth={active ? 2.5 : 2} />
                  {badge > 0 && (
                    <span className="absolute -right-2.5 -top-1.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-white px-1 text-[10px] font-black text-ink">{badge}</span>
                  )}
                </span>
                {label}
              </button>
            );
          })}
        </div>
      </nav>

      {selected && state && (
        <TokenSheet token={selected} settings={state.settings} isLive={isLive} onClose={() => setSelected(null)} onBought={(m) => { setToast(m); loadState(); }} />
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

      {toast && (
        <div className="fixed left-1/2 top-4 z-[60] w-[calc(100%-2rem)] max-w-[560px] -translate-x-1/2">
          <div className="flex items-start gap-2 rounded-2xl bg-white p-3.5 text-sm font-semibold text-ink shadow-lift">
            <span className="mt-0.5 h-2.5 w-2.5 shrink-0 rounded-full bg-binance" />
            <span className="flex-1">{toast}</span>
            <button onClick={() => setToast('')} aria-label="Dismiss"><X size={16} /></button>
          </div>
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ Home */
function HomeTab({ state, equitySeries, killOn, onToggleKill, onGo, isLive, onOpenMode }: {
  state: State; equitySeries: number[]; killOn: boolean; onToggleKill: () => void; onGo: (t: Tab) => void;
  isLive: boolean; onOpenMode: () => void;
}) {
  const wins = state.trades.filter((t) => (t.pnl ?? 0) > 0).length;
  const closed = state.trades.filter((t) => t.side.startsWith('SELL')).length;
  const winRate = closed ? Math.round((wins / closed) * 100) : 0;
  return (
    <div className="animate-fadeUp mt-5 space-y-4">
      {/* Mode — the big switch. Green = paper (safe), red = live (real money). */}
      <section className={`rounded-3xl p-5 shadow-card ${isLive ? 'bg-loss text-white' : 'bg-[#22C55E] text-white'}`}>
        <div className="flex items-center justify-between gap-3">
          <div>
            <p className="text-2xl font-black tracking-tight">{isLive ? '● LIVE TRADING' : '● PAPER TRADING'}</p>
            <p className="mt-1 text-xs leading-relaxed opacity-90">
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
          <button onClick={onOpenMode} className="shrink-0 rounded-full bg-white px-4 py-3 text-sm font-black text-ink transition active:scale-[0.97]">
            {isLive ? 'Switch to paper' : 'Go live…'}
          </button>
        </div>
      </section>

      {/* Balance — white card on black */}
      <section className="rounded-3xl bg-white p-5 text-ink shadow-card">
        <div className="flex items-center justify-between">
          <p className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-mutedDark">
            <Wallet size={14} /> Paper balance
          </p>
          <span className="rounded-full bg-ink px-2 py-1 text-[10px] font-black uppercase tracking-wider text-binance">Virtual $10,000 start</span>
        </div>
        <p className="mt-2 text-4xl font-black tabular-nums">{fmtUsd(state.balance)}</p>
        <div className="mt-1 flex flex-wrap items-center gap-3 text-sm">
          <span className="text-mutedDark">Equity <b className="text-ink">{fmtUsd(state.equity)}</b></span>
          <span className={`flex items-center gap-1 font-bold ${(state.realizedPnl ?? 0) >= 0 ? 'text-binanceDark' : 'text-loss'}`}>
            {(state.realizedPnl ?? 0) >= 0 ? <TrendingUp size={15} /> : <TrendingDown size={15} />}
            {fmtUsd(state.realizedPnl ?? 0)} realised
          </span>
        </div>
        <div className="mt-4">
          <Sparkline data={equitySeries} height={64} />
          <p className="mt-1 text-center text-[11px] text-mutedDark">Equity curve · paper only</p>
        </div>
        <div className="mt-4 grid grid-cols-3 gap-2 text-center">
          {[
            ['Open', `${state.positions.length} / ${state.settings.max_positions}`],
            ['Win rate', `${winRate}%`],
            ['Daily loss', `${fmtUsd(state.dailyLoss)} / ${fmtUsd(Number(state.settings.daily_loss_limit_usd))}`],
          ].map(([label, value]) => (
            <div key={label} className="rounded-2xl bg-mist p-3">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-mutedDark">{label}</p>
              <p className="mt-0.5 text-sm font-black">{value}</p>
            </div>
          ))}
        </div>
      </section>

      {/* Kill switch */}
      <section className={`rounded-3xl p-5 shadow-card ${killOn ? 'bg-loss text-white' : 'bg-panel text-white'}`}>
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <span className={`flex h-11 w-11 items-center justify-center rounded-2xl ${killOn ? 'bg-white/20' : 'bg-binance text-ink'}`}>
              <Power size={22} />
            </span>
            <div>
              <p className="font-black">{killOn ? 'Auto-trading PAUSED' : isLive ? 'Auto-trading LIVE (real money)' : 'Auto-trading LIVE (paper)'}</p>
              <p className="text-xs opacity-80">{killOn ? 'Kill switch is ON — no new buys, SL/TP engine paused.' : 'Worker checks open positions every minute for SL / TP.'}</p>
            </div>
          </div>
          <button
            onClick={onToggleKill}
            className={`relative h-8 w-14 shrink-0 rounded-full transition ${killOn ? 'bg-white' : 'bg-binance'}`}
            aria-label={killOn ? 'Resume auto-trading' : 'Pause auto-trading'}
          >
            <span className={`absolute top-1 h-6 w-6 rounded-full bg-ink transition-all ${killOn ? 'left-7' : 'left-1'}`} />
          </button>
        </div>
      </section>

      {/* Quick stats / defaults */}
      <section className="rounded-3xl bg-panel p-5">
        <p className="text-sm font-black">Default trade rules</p>
        <div className="mt-3 grid grid-cols-2 gap-2 text-sm">
          {[
            ['Trade size', fmtUsd(Number(state.settings.trade_size_usd)) + ' paper'],
            ['Stop-loss', `-${state.settings.sl_pct}%`],
            ['Take-profit 1', `+${state.settings.tp1_pct}% · sells ${state.settings.tp1_sell_pct}%`],
            ['Take-profit 2', `+${state.settings.tp2_pct}% · sells rest`],
          ].map(([k, v]) => (
            <div key={k} className="flex items-center justify-between rounded-xl bg-ink/60 px-3 py-2.5">
              <span className="text-muted">{k}</span><b>{v}</b>
            </div>
          ))}
        </div>
        <button onClick={() => onGo('scanner')} className="mt-4 w-full rounded-full bg-binance py-3.5 text-sm font-black text-ink transition active:scale-[0.98]">
          Scan for trades →
        </button>
      </section>

      {state.positions.length > 0 && (
        <section>
          <div className="mb-2 flex items-center justify-between">
            <p className="text-sm font-black">Open positions</p>
            <button onClick={() => onGo('positions')} className="text-xs font-bold text-binance">View all →</button>
          </div>
          <div className="space-y-2">
            {state.positions.slice(0, 3).map((p) => <PositionRow key={p.id} p={p} compact />)}
          </div>
        </section>
      )}
    </div>
  );
}

/* -------------------------------------------------------------- Scanner */
function ScannerTab({ source, setSource, sort, setSort, tokens, loading, note, query, setQuery, onSearch, onRefresh, onSelect, killOn, isLive }: {
  source: 'solana' | 'alpha'; setSource: (s: 'solana' | 'alpha') => void;
  sort: 'new' | 'volume'; setSort: (s: 'new' | 'volume') => void;
  tokens: Token[]; loading: boolean; note: string; query: string; setQuery: (q: string) => void;
  onSearch: () => void; onRefresh: () => void; onSelect: (t: Token) => void; killOn: boolean; isLive: boolean;
}) {
  return (
    <div className="animate-fadeUp mt-5">
      <div className="flex items-center justify-between">
        <h2 className="text-xl font-black">Scanner</h2>
        <button onClick={onRefresh} className="flex items-center gap-1.5 rounded-full bg-panel px-3 py-2 text-xs font-bold" aria-label="Refresh scanner">
          <RefreshCw size={14} className={loading ? 'animate-spin' : ''} /> Refresh
        </button>
      </div>

      {/* Source tabs */}
      <div className="mt-3 grid grid-cols-2 gap-1 rounded-full bg-panel p-1">
        {(['solana', 'alpha'] as const).map((s) => (
          <button key={s} onClick={() => setSource(s)}
            className={`rounded-full py-2.5 text-sm font-black transition ${source === s ? 'bg-binance text-ink' : 'text-white/70'}`}>
            {s === 'solana' ? 'Solana Degen' : 'Binance Alpha'}
          </button>
        ))}
      </div>

      {source === 'solana' && (
        <>
          <form className="mt-3 flex items-center gap-2 rounded-full bg-panel px-4 py-3"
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
                className={`rounded-full px-3 py-1.5 text-xs font-bold ${sort === s ? 'bg-white text-ink' : 'bg-panel text-white/70'}`}>
                {s === 'new' ? 'Newest first' : 'Top volume'}
              </button>
            ))}
            <span className="ml-auto rounded-full bg-panel px-2.5 py-1.5 text-[11px] font-bold text-muted">Liq ≥ $5K · MC ≥ $10K</span>
          </div>
        </>
      )}
      {source === 'alpha' && (
        <p className="mt-3 rounded-2xl bg-panel p-3 text-xs leading-relaxed text-white/80">
          Official Binance Alpha list, sorted by 24h volume. Prices are live public data — {isLive ? 'buys execute for REAL on Binance Spot (spot-listed tokens only).' : 'paper buys only.'}
        </p>
      )}

      {killOn && (
        <p className="mt-3 flex items-center gap-2 rounded-2xl bg-loss/15 p-3 text-xs font-bold text-white">
          <OctagonX size={16} className="text-loss" /> Kill switch is ON — {isLive ? 'live' : 'paper'} buys are paused until you resume on Home.
        </p>
      )}

      {note && <p className="mt-3 rounded-2xl bg-binance/15 p-3 text-xs leading-relaxed text-white">{note}</p>}

      {loading ? (
        <div className="mt-10 flex flex-col items-center gap-3 text-muted">
          <Loader2 className="animate-spin" size={26} /><p className="text-sm">Scanning…</p>
        </div>
      ) : tokens.length === 0 ? (
        <div className="mt-10 rounded-3xl bg-panel p-6 text-center">
          <Radar size={28} className="mx-auto text-binance" />
          <p className="mt-3 font-black">No tokens found</p>
          <p className="mt-1 text-sm text-muted">The scanner returned nothing for these filters. Try refreshing or a different search.</p>
        </div>
      ) : (
        <div className="mt-3 space-y-2">
          {tokens.map((t) => (
            <button key={`${t.source}-${t.mint}-${t.pairAddress || ''}`} onClick={() => onSelect(t)}
              className="flex w-full items-center gap-3 rounded-3xl bg-white p-3.5 text-left text-ink shadow-card transition active:scale-[0.99]">
              {t.iconUrl ? (
                <img src={t.iconUrl} alt="" className="h-11 w-11 shrink-0 rounded-full bg-mist object-cover" onError={(e) => { e.currentTarget.style.display = 'none'; }} />
              ) : (
                <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-binance text-lg font-black">{(t.symbol || '?').slice(0, 1)}</span>
              )}
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-2">
                  <b className="truncate text-[15px]">{t.symbol}</b>
                  {source === 'solana' && t.pairCreatedAt && <span className="shrink-0 rounded-full bg-mist px-2 py-0.5 text-[10px] font-bold text-mutedDark">{timeAgo(t.pairCreatedAt)}</span>}
                  {source === 'alpha' && <span className="shrink-0 rounded-full bg-mist px-2 py-0.5 text-[10px] font-bold text-mutedDark">{t.chain}</span>}
                </span>
                <span className="block truncate text-xs text-mutedDark">{t.name}</span>
                <span className="mt-0.5 block text-[11px] font-semibold text-mutedDark">
                  Liq {fmtCompact(t.liquidityUsd || 0)} · MC {fmtCompact(t.mcap || t.fdv || 0)}{t.volume24h ? ` · Vol ${fmtCompact(t.volume24h)}` : ''}
                </span>
              </span>
              <span className="shrink-0 text-right">
                <span className="block text-[15px] font-black tabular-nums">{fmtPrice(t.priceUsd)}</span>
                <span className={`block text-xs font-bold ${(t.change24h ?? 0) >= 0 ? 'text-binanceDark' : 'text-loss'}`}>{fmtPct(t.change24h)}</span>
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------ Positions */
function PositionRow({ p, compact }: { p: Position; compact?: boolean }) {
  const price = p.last_price ?? p.entry_price;
  const pnl = p.pnl_usd ?? (price * p.qty - p.amount_usd);
  const pnlPct = p.amount_usd ? (pnl / p.amount_usd) * 100 : 0;
  // Progress from SL (0%) to TP2 (100%), entry sits part-way along.
  const span = p.tp2_price - p.sl_price;
  const posPct = span > 0 ? Math.max(0, Math.min(100, ((price - p.sl_price) / span) * 100)) : 50;
  return (
    <div className="rounded-3xl bg-white p-4 text-ink shadow-card">
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-3">
          <span className="flex h-11 w-11 items-center justify-center rounded-full bg-binance text-lg font-black">{(p.symbol || '?').slice(0, 1)}</span>
          <div>
            <p className="font-black">{p.symbol} <span className="ml-1 rounded-full bg-ink px-2 py-0.5 text-[10px] font-bold uppercase text-white">{p.source === 'alpha' ? 'Alpha' : 'Solana'}</span></p>
            <p className="text-xs text-mutedDark">Entry {fmtPrice(p.entry_price)} · {timeAgo(p.created_at)}</p>
          </div>
        </div>
        <div className="text-right">
          <p className="font-black tabular-nums">{fmtPrice(price)}</p>
          <p className={`text-xs font-bold ${pnl >= 0 ? 'text-binanceDark' : 'text-loss'}`}>{pnl >= 0 ? '+' : ''}{fmtUsd(pnl)} ({pnlPct.toFixed(1)}%)</p>
        </div>
      </div>
      {!compact && (
        <>
          <div className="mt-3">
            <div className="mb-1 flex justify-between text-[11px] font-bold text-mutedDark">
              <span>SL {fmtPrice(p.sl_price)}</span>
              <span>TP1 {fmtPrice(p.tp1_price)}{p.tp1_done ? ' ✓ done' : ''}</span>
              <span>TP2 {fmtPrice(p.tp2_price)}</span>
            </div>
            <ProgressBar value={posPct} tone={pnl >= 0 ? 'bg-binance' : 'bg-loss'} />
          </div>
          <p className="mt-2 text-xs text-mutedDark">Size {fmtUsd(p.amount_usd)} paper · {p.qty.toFixed(4)} {p.symbol}</p>
        </>
      )}
    </div>
  );
}

function PositionsTab({ positions, onChanged, onToast }: { positions: Position[]; onChanged: () => void; onToast: (m: string) => void }) {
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
          className="flex items-center gap-1.5 rounded-full bg-panel px-3 py-2 text-xs font-bold">
          <RefreshCw size={14} /> Check SL/TP now
        </button>
      </div>
      {positions.length === 0 ? (
        <div className="mt-6 rounded-3xl bg-panel p-6 text-center">
          <Briefcase size={28} className="mx-auto text-binance" />
          <p className="mt-3 font-black">No open positions</p>
          <p className="mt-1 text-sm text-muted">Paper buys from the Scanner will appear here with live SL / TP progress.</p>
        </div>
      ) : (
        <div className="mt-4 space-y-3">
          {positions.map((p) => (
            <div key={p.id}>
              <PositionRow p={p} />
              <div className="mt-2 flex gap-2">
                <button disabled={busy === p.id} onClick={() => act(p.id, 'sell50')}
                  className="flex-1 rounded-full bg-panel py-3 text-sm font-black text-white transition active:scale-[0.98] disabled:opacity-50">
                  Sell 50%
                </button>
                <button disabled={busy === p.id} onClick={() => act(p.id, 'close')}
                  className="flex-1 rounded-full bg-binance py-3 text-sm font-black text-ink transition active:scale-[0.98] disabled:opacity-50">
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
function ActivityTab({ trades }: { trades: Trade[] }) {
  return (
    <div className="animate-fadeUp mt-5">
      <h2 className="text-xl font-black">Activity</h2>
      {trades.length === 0 ? (
        <div className="mt-6 rounded-3xl bg-panel p-6 text-center">
          <ActivityIcon size={28} className="mx-auto text-binance" />
          <p className="mt-3 font-black">No trades yet</p>
          <p className="mt-1 text-sm text-muted">Buys, SL/TP auto-sells and manual sells will be listed here.</p>
        </div>
      ) : (
        <div className="mt-4 space-y-2">
          {trades.map((t) => (
            <div key={t.id} className="rounded-3xl bg-white p-4 text-ink shadow-card">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <p className="font-black">{t.symbol} <span className="ml-1 text-xs font-bold text-mutedDark">{t.side}</span></p>
                  <p className="text-xs text-mutedDark">{timeAgo(t.created_at)} · {t.qty.toFixed(4)} @ {fmtPrice(t.price)}</p>
                  {t.note && <p className="mt-0.5 text-xs text-mutedDark">{t.note}</p>}
                </div>
                <div className="text-right">
                  <p className="text-sm font-black tabular-nums">{fmtUsd(t.amount_usd)}</p>
                  {t.pnl !== null && t.pnl !== undefined && (
                    <p className={`text-xs font-bold ${t.pnl >= 0 ? 'text-binanceDark' : 'text-loss'}`}>{t.pnl >= 0 ? '+' : ''}{fmtUsd(t.pnl)}</p>
                  )}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------- Settings */
function SettingsTab({ form, setForm, saving, onSave, killOn, onToggleKill, resetArmed, onReset, onCancelReset, isLive, state, onOpenMode }: {
  form: Settings; setForm: (s: Settings) => void; saving: boolean; onSave: () => void;
  killOn: boolean; onToggleKill: () => void; resetArmed: boolean; onReset: () => void; onCancelReset: () => void;
  isLive: boolean; state: State; onOpenMode: () => void;
}) {
  const field = (key: keyof Settings, label: string, suffix: string) => (
    <label className="block rounded-2xl bg-panel p-4">
      <span className="text-xs font-bold uppercase tracking-wide text-muted">{label}</span>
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
      <section className={`rounded-3xl p-5 ${isLive ? 'bg-loss text-white' : 'bg-[#22C55E] text-white'}`}>
        <p className="font-black">{isLive ? '● LIVE TRADING IS ON' : '● PAPER TRADING'}</p>
        <p className="mt-1 text-sm leading-relaxed opacity-90">
          {isLive
            ? 'Real money moves on every buy and sell. Caps: max trade $' + (state.settings.live_max_trade_usd || '5') + ', daily loss $' + (state.settings.live_daily_loss_usd || '20') + '.'
            : 'No real money moves. Switching to live needs the Worker secrets (SOLANA_PRIVATE_KEY, and BINANCE_API_KEY + BINANCE_API_SECRET for Alpha) plus your confirmation in the sheet.'}
        </p>
        <button onClick={onOpenMode} className="mt-3 w-full rounded-full bg-white py-3.5 text-sm font-black text-ink transition active:scale-[0.98]">
          {isLive ? 'Switch back to paper' : 'Switch to live…'}
        </button>
      </section>
      <button onClick={onSave} disabled={saving}
        className="w-full rounded-full bg-binance py-4 text-base font-black text-ink transition active:scale-[0.98] disabled:opacity-60">
        {saving ? 'Saving…' : 'Save settings'}
      </button>

      <section className="rounded-3xl bg-panel p-5">
        <p className="font-black">Kill switch</p>
        <p className="mt-1 text-sm text-muted">Pauses all new paper buys and the SL/TP engine until you switch it back off.</p>
        <button onClick={onToggleKill} className={`mt-3 w-full rounded-full py-3.5 text-sm font-black transition active:scale-[0.98] ${killOn ? 'bg-white text-ink' : 'bg-binance text-ink'}`}>
          {killOn ? 'Resume auto-trading' : 'Pause auto-trading'}
        </button>
      </section>

      <section className="rounded-3xl bg-panel p-5">
        <p className="font-black">Reset paper account</p>
        <p className="mt-1 text-sm text-muted">Back to $10,000 virtual USDC. Clears all positions and history.</p>
        <div className="mt-3 flex gap-2">
          <button onClick={onReset} className={`flex-1 rounded-full py-3.5 text-sm font-black transition active:scale-[0.98] ${resetArmed ? 'bg-loss text-white' : 'bg-white text-ink'}`}>
            {resetArmed ? 'Tap again to confirm reset' : 'Reset paper account'}
          </button>
          {resetArmed && <button onClick={onCancelReset} className="rounded-full bg-ink px-4 text-sm font-bold text-white">Cancel</button>}
        </div>
      </section>
      <p className="pb-2 text-center text-xs text-muted">Snipe Spirit v3.0.0 · Cloudflare · Paper / Live — not financial advice</p>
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
    <div className="fixed inset-0 z-50 flex items-end justify-center" role="dialog" aria-modal="true">
      <button aria-label="Close" className="absolute inset-0 bg-black/70" onClick={onClose} />
      <div className="animate-slideUp relative max-h-[88vh] w-full max-w-[720px] overflow-y-auto rounded-t-3xl bg-white p-5 pb-8 text-ink shadow-lift">
        <div className="mx-auto mb-4 h-1.5 w-12 rounded-full bg-black/15" />
        <div className="flex items-start justify-between">
          <div>
            <h2 className="text-xl font-black">Trading mode</h2>
            <p className="text-sm text-mutedDark">
              Current mode: <b className={isLive ? 'text-loss' : 'text-[#16A34A]'}>{isLive ? '● LIVE (real money)' : '● PAPER (virtual $10,000)'}</b>
            </p>
          </div>
          <button onClick={onClose} className="rounded-full bg-mist p-2" aria-label="Close"><X size={18} /></button>
        </div>

        {!isLive && (
          <>
            <p className="mt-4 text-sm font-black">What live mode needs</p>
            <div className="mt-2 space-y-2">
              {reqs.map(([label, ok]) => (
                <div key={label} className="flex items-center gap-2 rounded-2xl bg-mist p-3 text-sm">
                  <span className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-black ${ok ? 'bg-[#22C55E] text-white' : 'bg-loss text-white'}`}>
                    {ok ? '✓' : '✕'}
                  </span>
                  <span className={ok ? '' : 'font-semibold'}>{label}</span>
                </div>
              ))}
              <div className="flex items-center gap-2 rounded-2xl bg-mist p-3 text-sm">
                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-binance text-xs font-black text-ink">$</span>
                <span>Live caps: max trade ${state.settings.live_max_trade_usd || '5'} · daily loss ${state.settings.live_daily_loss_usd || '20'} · max price impact {state.settings.max_price_impact_pct || '5'}% (change in Settings)</span>
              </div>
            </div>
            <div className="mt-3 rounded-2xl bg-loss/10 p-3 text-sm leading-relaxed text-loss">
              <b>Real money is at risk.</b> Degen tokens can rug or lose liquidity in seconds — a stop-loss cannot
              always save a trade. Start small, keep the kill switch handy, and never trade money you cannot afford to lose.
              Secrets are added in the Cloudflare dashboard (Worker → Settings → Variables → Secrets), never in chat.
            </div>
            <label className="mt-3 flex items-start gap-2 rounded-2xl bg-mist p-3 text-sm font-semibold">
              <input type="checkbox" checked={confirm} onChange={(e) => setConfirm(e.target.checked)} className="mt-0.5 h-5 w-5 accent-[#F0B90B]" />
              I confirm I want to switch to LIVE trading.
            </label>
            <label className="mt-2 flex items-start gap-2 rounded-2xl bg-mist p-3 text-sm font-semibold">
              <input type="checkbox" checked={risk} onChange={(e) => setRisk(e.target.checked)} className="mt-0.5 h-5 w-5 accent-[#F0B90B]" />
              I understand real money is at risk and I can lose it.
            </label>
            {missing.length > 0 && (
              <div className="mt-3 rounded-2xl bg-loss/10 p-3 text-sm text-loss">
                <b>Cannot switch to LIVE yet:</b>
                <ul className="mt-1 list-disc pl-5">{missing.map((m) => <li key={m}>{m}</li>)}</ul>
              </div>
            )}
            <button
              onClick={() => onSwitch('live')}
              disabled={busy || !confirm || !risk || !canGoLive}
              className="mt-4 w-full rounded-full bg-loss py-4 text-base font-black text-white transition active:scale-[0.98] disabled:opacity-40"
            >
              {busy ? 'Switching…' : 'Switch to LIVE trading'}
            </button>
            {!canGoLive && <p className="mt-2 text-center text-xs text-mutedDark">Add the missing secret(s) in the Cloudflare dashboard first, or turn the kill switch off.</p>}
          </>
        )}

        {isLive && (
          <>
            <div className="mt-4 rounded-2xl bg-loss/10 p-3 text-sm leading-relaxed text-loss">
              <b>You are LIVE.</b> Switching back to paper stops all new live buys immediately. Any open live
              positions stay live — they keep exiting for real on SL / TP, and the reset button stays blocked
              until they are closed.
            </div>
            <button
              onClick={() => onSwitch('paper')}
              disabled={busy}
              className="mt-4 w-full rounded-full bg-[#22C55E] py-4 text-base font-black text-white transition active:scale-[0.98] disabled:opacity-60"
            >
              {busy ? 'Switching…' : 'Switch back to PAPER — one tap'}
            </button>
          </>
        )}
      </div>
    </div>
  );
}
