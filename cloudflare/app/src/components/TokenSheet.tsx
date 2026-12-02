import { useEffect, useState } from 'react';
import { BookmarkPlus, ExternalLink, Loader2, ShieldAlert, ShieldCheck, TrendingDown, TrendingUp, X } from 'lucide-react';
import { api, fmtCompact, fmtPct, fmtPrice, fmtUsd } from '../lib/api';
import type { SafetyCheck, Settings, Token } from '../lib/types';
import { Sparkline } from './charts';

function TokenLogo({ token, size = 48 }: { token: Token; size?: number }) {
  const [broken, setBroken] = useState(false);
  if (token.iconUrl && !broken) {
    return (
      <img
        src={token.iconUrl}
        alt=""
        style={{ width: size, height: size }}
        className="shrink-0 rounded-full bg-white/10 object-cover"
        onError={() => setBroken(true)}
      />
    );
  }
  return (
    <div
      style={{ width: size, height: size }}
      className="flex shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-violet to-cyan text-xl font-black text-abyss"
    >
      {(token.symbol || '?').slice(0, 1)}
    </div>
  );
}

export default function TokenSheet({
  token, settings, isLive, onClose, onBought,
}: {
  token: Token;
  settings: Settings;
  isLive: boolean;
  onClose: () => void;
  onBought: (msg: string) => void;
}) {
  const [closes, setCloses] = useState<number[] | null>(null);
  const [chartNote, setChartNote] = useState('');
  const [safety, setSafety] = useState<SafetyCheck[] | null>(null);
  const [safetyNote, setSafetyNote] = useState('');
  const [amount, setAmount] = useState(settings.trade_size_usd);
  const [sl, setSl] = useState(settings.sl_pct);
  const [tp1, setTp1] = useState(settings.tp1_pct);
  const [tp2, setTp2] = useState(settings.tp2_pct);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [watched, setWatched] = useState(false);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        if (token.source === 'alpha' && token.alphaSymbol) {
          const d = await api.klines(token.alphaSymbol);
          if (alive && d?.closes?.length > 1) setCloses(d.closes);
          else if (alive) setChartNote('No chart data for this Alpha token yet.');
        } else if (token.pairAddress) {
          const d = await api.ohlcv(token.pairAddress);
          if (alive && d?.closes?.length > 1) setCloses(d.closes);
          else if (alive) setChartNote('No chart history for this pair yet.');
        } else {
          setChartNote('No chart history for this token yet.');
        }
      } catch {
        if (alive) setChartNote('Chart unavailable right now.');
      }
    })();
    (async () => {
      try {
        const d = await api.safety({ mint: token.mint, pairAddress: token.pairAddress || undefined });
        if (alive && d?.checks) setSafety(d.checks);
        else if (alive) setSafetyNote('Safety data unavailable right now.');
      } catch {
        if (alive) setSafetyNote('Safety data unavailable right now.');
      }
    })();
    return () => { alive = false; };
  }, [token]);

  const slPrice = token.priceUsd * (1 - Number(sl || 0) / 100);
  const tp1Price = token.priceUsd * (1 + Number(tp1 || 0) / 100);
  const tp2Price = token.priceUsd * (1 + Number(tp2 || 0) / 100);

  async function buy() {
    setBusy(true); setMsg('');
    try {
      const r = await api.buy({
        symbol: token.symbol, name: token.name, mint: token.mint,
        chain: token.source === 'alpha' ? token.chain : 'solana',
        source: token.source, priceUsd: token.priceUsd,
        amountUsd: Number(amount), slPct: Number(sl), tp1Pct: Number(tp1), tp2Pct: Number(tp2),
        alphaSymbol: token.alphaSymbol, pairAddress: token.pairAddress,
      });
      onBought(`${r.live ? 'LIVE' : 'Paper'} buy filled: ${token.symbol} @ ${fmtPrice(r.entry)} — ${fmtUsd(Number(amount))}. ${r.note || ''}`);
      onClose();
    } catch (e: any) {
      setMsg(e?.message || 'Buy failed.');
    } finally { setBusy(false); }
  }

  async function addWatch() {
    try {
      await api.watchAdd({
        mint: token.mint, symbol: token.symbol, name: token.name,
        chain: token.source === 'alpha' ? token.chain : 'solana', source: token.source,
        pairAddress: token.pairAddress, alphaSymbol: token.alphaSymbol, iconUrl: token.iconUrl,
      });
      setWatched(true);
    } catch (e: any) { setMsg(e?.message || 'Could not add to watchlist.'); }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center" role="dialog" aria-modal="true">
      <button aria-label="Close" className="absolute inset-0 bg-black/70 backdrop-blur-sm" onClick={onClose} />
      <div className="animate-slideUp relative max-h-[88vh] w-full max-w-[720px] overflow-y-auto rounded-t-3xl border border-line bg-[#0D1430] p-5 pb-8 text-white shadow-lift">
        <div className="mx-auto mb-4 h-1.5 w-12 rounded-full bg-white/15" />
        <div className="flex items-start justify-between">
          <div className="flex items-center gap-3">
            <TokenLogo token={token} />
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-xl font-black">{token.symbol}</h2>
                <span className="rounded-full bg-gradient-to-r from-violet to-cyan px-2 py-0.5 text-[10px] font-black uppercase tracking-wide text-abyss">
                  {token.source === 'alpha' ? 'Binance Alpha' : token.source === 'pumpfun' ? 'pump.fun' : 'Solana'}
                </span>
              </div>
              <p className="text-sm text-muted">{token.name}</p>
              <p className="mt-0.5 break-all font-mono text-[11px] text-muted/70">{token.mint}</p>
            </div>
          </div>
          <button onClick={onClose} className="rounded-full bg-white/10 p-2 text-white" aria-label="Close detail">
            <X size={18} />
          </button>
        </div>

        <div className="mt-4 flex items-end justify-between">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wide text-muted">Price</p>
            <p className="text-3xl font-black tabular-nums">{fmtPrice(token.priceUsd)}</p>
          </div>
          <div className={`flex items-center gap-1 rounded-full px-2.5 py-1 text-sm font-bold ${(token.change24h ?? 0) >= 0 ? 'bg-mint/15 text-mint' : 'bg-rose/15 text-rose'}`}>
            {(token.change24h ?? 0) >= 0 ? <TrendingUp size={15} /> : <TrendingDown size={15} />}
            {fmtPct(token.change24h)} / 24h
          </div>
        </div>

        <div className="mt-4 rounded-2xl bg-white/[0.04] p-3">
          {closes ? <Sparkline data={closes} height={72} /> : <p className="py-6 text-center text-sm text-muted">{chartNote || 'Loading chart…'}</p>}
          <p className="mt-1 text-center text-[11px] text-muted">Last 48 candles</p>
        </div>

        <div className="mt-4 grid grid-cols-3 gap-2 text-center">
          {[
            ['Market cap', fmtCompact(token.mcap || token.fdv || 0)],
            ['Liquidity', fmtCompact(token.liquidityUsd || 0)],
            ['24h volume', fmtCompact(token.volume24h || 0)],
          ].map(([label, value]) => (
            <div key={label} className="rounded-2xl bg-white/[0.04] p-3">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-muted">{label}</p>
              <p className="mt-0.5 text-sm font-black">{value}</p>
            </div>
          ))}
        </div>

        {/* Safety panel */}
        <div className="mt-4 rounded-2xl bg-white/[0.04] p-4">
          <p className="flex items-center gap-2 text-sm font-black">
            <ShieldCheck size={16} className="text-cyan" /> Safety checks
          </p>
          {safety ? (
            <div className="mt-2 space-y-2">
              {safety.map((c) => (
                <div key={c.label} className="flex items-start gap-2 text-sm">
                  <span className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-black ${c.ok === true ? 'bg-mint/20 text-mint' : c.ok === false ? 'bg-rose/20 text-rose' : 'bg-white/10 text-muted'}`}>
                    {c.ok === true ? '✓' : c.ok === false ? '!' : '?'}
                  </span>
                  <span><b>{c.label}:</b> <span className="text-white/80">{c.detail}</span></span>
                </div>
              ))}
            </div>
          ) : (
            <p className="mt-2 text-sm text-muted">{safetyNote || 'Checking mint, freeze authority, liquidity and age…'}</p>
          )}
          <p className="mt-2 text-[11px] text-muted">Checks use live DexScreener + Solana RPC data where available. A clean panel is not a guarantee — new tokens can still rug.</p>
        </div>

        <div className="mt-5">
          <div className="mb-2 flex items-center justify-between">
            <p className="text-sm font-black">{isLive ? 'LIVE trade setup — real money' : 'Paper trade setup'}</p>
            <button onClick={addWatch} disabled={watched} className="flex items-center gap-1 rounded-full bg-white/10 px-3 py-1.5 text-xs font-bold disabled:opacity-60">
              <BookmarkPlus size={14} /> {watched ? 'Watching ✓' : 'Watch'}
            </button>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <label className="rounded-2xl bg-white/[0.04] p-3">
              <span className="text-[11px] font-semibold uppercase tracking-wide text-muted">Amount ({isLive ? 'real USDC' : 'paper USDC'})</span>
              <input type="number" min={1} value={amount} onChange={(e) => setAmount(e.target.value)} className="mt-1 w-full bg-transparent text-lg font-black outline-none" />
            </label>
            <label className="rounded-2xl bg-white/[0.04] p-3">
              <span className="text-[11px] font-semibold uppercase tracking-wide text-muted">Stop-loss %</span>
              <input type="number" min={1} max={90} value={sl} onChange={(e) => setSl(e.target.value)} className="mt-1 w-full bg-transparent text-lg font-black outline-none" />
              <span className="text-xs text-muted">exits @ {fmtPrice(slPrice)}</span>
            </label>
            <label className="rounded-2xl bg-white/[0.04] p-3">
              <span className="text-[11px] font-semibold uppercase tracking-wide text-muted">Take-profit 1 %</span>
              <input type="number" min={1} value={tp1} onChange={(e) => setTp1(e.target.value)} className="mt-1 w-full bg-transparent text-lg font-black outline-none" />
              <span className="text-xs text-muted">sells 50% @ {fmtPrice(tp1Price)}</span>
            </label>
            <label className="rounded-2xl bg-white/[0.04] p-3">
              <span className="text-[11px] font-semibold uppercase tracking-wide text-muted">Take-profit 2 %</span>
              <input type="number" min={1} value={tp2} onChange={(e) => setTp2(e.target.value)} className="mt-1 w-full bg-transparent text-lg font-black outline-none" />
              <span className="text-xs text-muted">sells rest @ {fmtPrice(tp2Price)}</span>
            </label>
          </div>
        </div>

        {msg && <p className="mt-3 rounded-xl bg-rose/15 p-3 text-sm font-semibold text-rose">{msg}</p>}

        <button
          onClick={buy}
          disabled={busy}
          className={`mt-5 w-full rounded-full py-4 text-base font-black transition active:scale-[0.98] disabled:opacity-60 ${isLive ? 'bg-rose text-white' : 'btn-gradient'}`}
        >
          {busy ? (isLive ? 'Placing LIVE buy…' : 'Placing paper buy…') : `Buy ${token.symbol} — ${fmtUsd(Number(amount) || 0)} ${isLive ? 'LIVE (real money)' : 'paper'}`}
        </button>

        <div className="mt-3 flex items-start gap-2 rounded-2xl bg-white/[0.04] p-3 text-xs leading-relaxed text-muted">
          <ShieldAlert size={15} className="mt-0.5 shrink-0" />
          <span>
            {isLive ? 'LIVE TRADE — real money moves. ' : 'Paper trade only — no real money moves. '}The Worker checks this position every minute and
            auto-sells on stop-loss / take-profit. {token.dexUrl && (
              <a href={token.dexUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-bold text-white underline">
                View on {token.source === 'alpha' ? 'Binance Alpha' : 'GeckoTerminal'} <ExternalLink size={12} />
              </a>
            )}
          </span>
        </div>
        {busy && <p className="mt-2 flex items-center justify-center gap-2 text-xs text-muted"><Loader2 size={13} className="animate-spin" /> Placing order…</p>}
      </div>
    </div>
  );
}
