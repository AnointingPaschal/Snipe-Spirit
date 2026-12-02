// Position detail — the wallet token screen for an open position.
// Big live price, real chart, market stats, safety checks, the position's
// entry / SL / TP with a progress bar, and the real Sell 50% / Close
// actions. Every number is live data — the chart comes from the Worker's
// OHLCV/klines endpoints, stats from the DexScreener quote, safety from
// /api/safety. Nothing is invented.
import { useEffect, useState } from 'react';
import { Check, Copy, ExternalLink, Loader2, ShieldAlert, ShieldCheck, TrendingDown, TrendingUp, X } from 'lucide-react';
import { api, dexPairAddressForMint, fmtCompact, fmtPct, fmtPrice, fmtUsd, geckoOhlcvDirect, timeAgo, truncateMint } from '../lib/api';
import type { LiveQuote } from '../lib/livePrices';
import type { Position, SafetyCheck } from '../lib/types';
import { ProgressBar, Sparkline } from './charts';

function PositionLogo({ symbol, iconUrl, size = 52 }: { symbol: string; iconUrl?: string | null; size?: number }) {
  const [broken, setBroken] = useState(false);
  useEffect(() => { setBroken(false); }, [iconUrl]);
  if (iconUrl && !broken) {
    return <img src={iconUrl} alt="" style={{ width: size, height: size }} className="shrink-0 rounded-full bg-panel object-cover" onError={() => setBroken(true)} />;
  }
  return (
    <div style={{ width: size, height: size }} className="flex shrink-0 items-center justify-center rounded-full bg-green text-2xl font-black text-white">
      {(symbol || '?').slice(0, 1)}
    </div>
  );
}

export default function PositionDetail({
  position, quote, liveAgeSec, isLive, onClose, onChanged, onToast,
}: {
  position: Position;
  quote?: LiveQuote | null;
  liveAgeSec: number | null;
  isLive: boolean;
  onClose: () => void;
  onChanged: () => void;
  onToast: (m: string) => void;
}) {
  const [closes, setCloses] = useState<number[] | null>(null);
  const [chartNote, setChartNote] = useState('');
  const [safety, setSafety] = useState<SafetyCheck[] | null>(null);
  const [safetyNote, setSafetyNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);

  // Live price: DexScreener quote first, then the Worker's last tick price,
  // then the entry price. P&L is recomputed from that price every render,
  // so it moves as the quote updates — no waiting for the 1-minute cron.
  // Cost basis is entry price × REMAINING qty — the original amount is too
  // big after a partial TP1 sell halves the qty (CURL: +152% vs entry,
  // not +26% against the original $1).
  const livePrice = quote && quote.priceUsd > 0 ? quote.priceUsd : (position.last_price ?? position.entry_price);
  const priceIsLive = Boolean(quote && quote.priceUsd > 0);
  const cost = position.entry_price * position.qty;
  const holdingValue = livePrice * position.qty;
  const pnl = holdingValue - cost;
  const pnlPct = cost ? (pnl / cost) * 100 : 0;

  const pairAddress = quote?.pairAddress || position.pair_address || null;
  const sourceLabel = position.source === 'alpha' ? 'Binance Alpha' : position.source === 'pumpfun' ? 'pump.fun' : 'Solana';

  useEffect(() => {
    let alive = true;
    (async () => {
      // Alpha: Worker klines only (Binance's Alpha endpoint is not
      // callable directly from a browser).
      if (position.source === 'alpha' && position.alpha_symbol) {
        try {
          const d = await api.klines(position.alpha_symbol);
          if (alive && d?.closes?.length > 1) setCloses(d.closes);
          else if (alive) setChartNote('No chart data for this Alpha token yet.');
        } catch {
          if (alive) setChartNote('Chart unavailable — the Worker could not reach Binance for this token.');
        }
        return;
      }
      // Solana: resolve the pair (pump.fun positions store none), then try
      // the Worker's OHLCV, then GeckoTerminal directly from this device —
      // GeckoTerminal rate-limits the Worker's egress IP (HTTP 429), which
      // used to leave every fresh token chartless even though the data exists.
      let pair = pairAddress;
      if (!pair) {
        try { pair = await dexPairAddressForMint(position.mint); } catch { /* no pair found */ }
      }
      if (!pair) {
        if (alive) setChartNote('No trading pair found for this token yet — it may be too new for a chart.');
        return;
      }
      try {
        const d = await api.ohlcv(pair);
        if (alive && d?.closes?.length > 1) { setCloses(d.closes); return; }
      } catch { /* fall through to the direct fetch */ }
      try {
        const closes = await geckoOhlcvDirect(pair);
        if (alive) setCloses(closes);
      } catch {
        if (alive) setChartNote('Chart unavailable — GeckoTerminal did not respond from the Worker or your device. Try again in a minute.');
      }
    })();
    (async () => {
      try {
        const d = await api.safety({ mint: position.mint, pairAddress: pairAddress || undefined });
        if (alive && d?.checks) setSafety(d.checks);
        else if (alive) setSafetyNote('Safety data unavailable right now.');
      } catch {
        if (alive) setSafetyNote('Safety data unavailable right now.');
      }
    })();
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [position.id, pairAddress]);

  async function act(kind: 'sell50' | 'close') {
    setBusy(true);
    try {
      const r = kind === 'close' ? await api.close(position.id) : await api.sell(position.id, 0.5);
      onToast(`${r.live ? 'LIVE' : 'Paper'} sell filled @ ${fmtPrice(r.price)} — P&L ${fmtUsd(r.pnl)}.`);
      onChanged();
      onClose();
    } catch (e: any) {
      onToast(e?.message || 'Sell failed.');
    } finally { setBusy(false); }
  }

  async function copyMint() {
    try {
      await navigator.clipboard.writeText(position.mint);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      onToast('Could not copy — long-press the address to copy it.');
    }
  }

  const span = position.tp2_price - position.sl_price;
  const posPct = span > 0 ? Math.max(0, Math.min(100, ((livePrice - position.sl_price) / span) * 100)) : 50;
  const change24h = quote?.change24h ?? null;

  return (
    <div role="dialog" aria-modal="true">
      <button aria-label="Close" className="modal-backdrop" onClick={onClose} />
      <div className="config-modal">
        <div className="modal-header">
          <div className="flex items-center gap-3">
            <PositionLogo symbol={position.symbol} iconUrl={quote?.iconUrl} />
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-xl font-black">{position.symbol}</h2>
                <span className="bg-green px-2 py-0.5 text-[10px] font-black tracking-wide text-white">{sourceLabel}</span>
              </div>
              <p className="text-sm text-muted">{position.name}</p>
              <button onClick={copyMint} className="no-upper mt-0.5 flex items-center gap-1 font-mono text-[11px] text-muted" title={position.mint}>
                {truncateMint(position.mint)} {copied ? <Check size={12} className="text-green" /> : <Copy size={12} />}
                <span className="font-sans">{copied ? 'Copied' : 'Tap to copy'}</span>
              </button>
            </div>
          </div>
          <button onClick={onClose} className="btn" aria-label="Close detail"><X size={18} /></button>
        </div>

        <div className="mt-4 flex items-end justify-between gap-3">
          <div>
            <p className="flex items-center gap-2 text-xs font-semibold tracking-wide text-muted">
              Live price
              {priceIsLive ? (
                <span className="flex items-center gap-1 font-bold text-green">
                  <span className="h-2 w-2 animate-pulseDot rounded-full bg-green" />
                  LIVE{liveAgeSec !== null ? ` · ${liveAgeSec}s ago` : ''}
                </span>
              ) : (
                <span className="font-bold text-yellow">Last known price</span>
              )}
            </p>
            <p className="text-4xl font-black tabular-nums">{fmtPrice(livePrice)}</p>
            <p className="mt-1 text-sm text-muted">
              Holding value <b className="text-main">{fmtUsd(holdingValue)}</b> · {position.qty.toFixed(4)} {position.symbol}
            </p>
          </div>
          <div className={`flex shrink-0 items-center gap-1 rounded-lg px-2.5 py-1 text-sm font-bold ${change24h === null ? 'bg-panel text-muted' : change24h >= 0 ? 'bg-green/15 text-green' : 'bg-red/15 text-red'}`}>
            {change24h === null ? '24h —' : (<>{change24h >= 0 ? <TrendingUp size={15} /> : <TrendingDown size={15} />} {fmtPct(change24h)} / 24h</>)}
          </div>
        </div>

        <div className="mt-4 rounded-lg bg-panel p-3 ring-1 ring-line">
          {closes ? <Sparkline data={closes} height={96} /> : <p className="py-8 text-center text-sm text-muted">{chartNote || 'Loading chart…'}</p>}
          <p className="mt-1 text-center text-[11px] text-muted">Last 48 minutes · live pair data</p>
        </div>

        <div className="mt-4 grid grid-cols-3 gap-2 text-center">
          {[
            ['Market cap', fmtCompact(quote?.mcap || 0)],
            ['Liquidity', fmtCompact(quote?.liquidityUsd || 0)],
            ['24h volume', fmtCompact(quote?.volume24h || 0)],
          ].map(([label, value]) => (
            <div key={label} className="rounded-lg bg-panel p-3 ring-1 ring-line">
              <p className="text-[11px] font-semibold tracking-wide text-muted">{label}</p>
              <p className="mt-0.5 text-sm font-black">{value}</p>
            </div>
          ))}
        </div>
        <p className="mt-2 text-xs text-muted">
          Pair {pairAddress ? <span className="no-upper font-mono">{truncateMint(pairAddress)}</span> : '—'}
          {quote?.pairCreatedAt ? ` · created ${timeAgo(quote.pairCreatedAt)}` : ''}
          {quote?.dexId ? ` · ${quote.dexId}` : ''}
        </p>

        <div className="mt-4 rounded-lg bg-panel p-4 ring-1 ring-line">
          <p className="text-sm font-black">Your position</p>
          <div className="mt-3 grid grid-cols-2 gap-2 text-sm">
            <div className="flex justify-between bg-surface px-3 py-2.5"><span className="text-muted">Entry</span><b className="tabular-nums">{fmtPrice(position.entry_price)}</b></div>
            <div className="flex justify-between bg-surface px-3 py-2.5"><span className="text-muted">Size</span><b>{fmtUsd(position.amount_usd)}</b></div>
            <div className="flex justify-between bg-surface px-3 py-2.5">
              <span className="text-muted">P&amp;L</span>
              <b className={pnl >= 0 ? 'text-green' : 'text-red'}>{pnl >= 0 ? '+' : ''}{fmtUsd(pnl)} ({pnlPct.toFixed(1)}%)</b>
            </div>
            <div className="flex justify-between bg-surface px-3 py-2.5"><span className="text-muted">Opened</span><b>{timeAgo(position.created_at)}</b></div>
          </div>
          <div className="mt-3">
            <div className="mb-1 flex justify-between text-[11px] font-bold text-muted">
              <span>SL {fmtPrice(position.sl_price)}</span>
              <span>TP1 {fmtPrice(position.tp1_price)}{position.tp1_done ? ' ✓ done' : ''}</span>
              <span>TP2 {fmtPrice(position.tp2_price)}</span>
            </div>
            <ProgressBar value={posPct} tone={pnl >= 0 ? 'gain' : 'loss'} />
            <p className="mt-1.5 text-[11px] text-muted">The Worker checks this position every minute and auto-sells on stop-loss / take-profit.</p>
          </div>
        </div>

        <div className="mt-4 rounded-lg bg-panel p-4 ring-1 ring-line">
          <p className="flex items-center gap-2 text-sm font-black"><ShieldCheck size={16} className="text-blue" /> Safety checks</p>
          {safety ? (
            <div className="mt-2 space-y-2">
              {safety.map((c) => (
                <div key={c.label} className="flex items-start gap-2 text-sm">
                  <span className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-black ${c.ok === true ? 'bg-green/20 text-green' : c.ok === false ? 'bg-red/20 text-red' : 'bg-panel text-muted'}`}>
                    {c.ok === true ? '✓' : c.ok === false ? '!' : '?'}
                  </span>
                  <span><b>{c.label}:</b> <span className="text-main">{c.detail}</span></span>
                </div>
              ))}
            </div>
          ) : (
            <p className="mt-2 text-sm text-muted">{safetyNote || 'Checking mint, freeze authority, liquidity and age…'}</p>
          )}
          <p className="mt-2 text-[11px] text-muted">Checks use live DexScreener + Solana RPC data where available. A clean panel is not a guarantee — new tokens can still rug.</p>
        </div>

        <div className="mt-5 flex gap-2">
          <button disabled={busy} onClick={() => act('sell50')}
            className="flex-1 rounded-lg bg-panel py-3.5 text-sm font-black text-main ring-1 ring-line transition active:scale-[0.98] disabled:opacity-50">
            Sell 50%
          </button>
          <button disabled={busy} onClick={() => act('close')}
            className="btn btn-green flex-1 py-3.5 text-sm font-black transition active:scale-[0.98] disabled:opacity-50">
            {busy ? 'Selling…' : 'Close position'}
          </button>
        </div>

        <div className="mt-3 flex items-start gap-2 rounded-lg bg-panel p-3 text-xs leading-relaxed text-muted ring-1 ring-line">
          <ShieldAlert size={15} className="mt-0.5 shrink-0" />
          <span>{isLive ? 'LIVE TRADE — real money moves. ' : 'Paper trade only — no real money moves. '}Prices refresh every 10 seconds from DexScreener, direct from your device.</span>
        </div>
        {busy && <p className="mt-2 flex items-center justify-center gap-2 text-xs text-muted"><Loader2 size={13} className="animate-spin" /> Selling…</p>}
      </div>
    </div>
  );
}
