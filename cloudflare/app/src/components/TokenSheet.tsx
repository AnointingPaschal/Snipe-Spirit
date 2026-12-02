import { useEffect, useState } from 'react';
import { ExternalLink, Loader2, ShieldAlert, TrendingDown, TrendingUp, X } from 'lucide-react';
import { api, fmtCompact, fmtPct, fmtPrice, fmtUsd } from '../lib/api';
import type { Settings, Token } from '../lib/types';
import { Sparkline } from './charts';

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
  const [amount, setAmount] = useState(settings.trade_size_usd);
  const [sl, setSl] = useState(settings.sl_pct);
  const [tp1, setTp1] = useState(settings.tp1_pct);
  const [tp2, setTp2] = useState(settings.tp2_pct);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');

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

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center" role="dialog" aria-modal="true">
      <button aria-label="Close" className="absolute inset-0 bg-black/70" onClick={onClose} />
      <div className="animate-slideUp relative max-h-[88vh] w-full max-w-[720px] overflow-y-auto rounded-t-3xl bg-white p-5 pb-8 text-ink shadow-lift">
        <div className="mx-auto mb-4 h-1.5 w-12 rounded-full bg-black/15" />
        <div className="flex items-start justify-between">
          <div className="flex items-center gap-3">
            {token.iconUrl ? (
              <img src={token.iconUrl} alt="" className="h-12 w-12 rounded-full bg-mist object-cover" onError={(e) => { e.currentTarget.style.display = 'none'; }} />
            ) : (
              <div className="flex h-12 w-12 items-center justify-center rounded-full bg-binance text-xl font-black text-ink">
                {(token.symbol || '?').slice(0, 1)}
              </div>
            )}
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-xl font-black">{token.symbol}</h2>
                <span className="rounded-full bg-ink px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-white">
                  {token.source === 'alpha' ? 'Binance Alpha' : 'Solana'}
                </span>
              </div>
              <p className="text-sm text-mutedDark">{token.name}</p>
            </div>
          </div>
          <button onClick={onClose} className="rounded-full bg-mist p-2 text-ink" aria-label="Close detail">
            <X size={18} />
          </button>
        </div>

        <div className="mt-4 flex items-end justify-between">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wide text-mutedDark">Price</p>
            <p className="text-3xl font-black tabular-nums">{fmtPrice(token.priceUsd)}</p>
          </div>
          <div className={`flex items-center gap-1 rounded-full px-2.5 py-1 text-sm font-bold ${ (token.change24h ?? 0) >= 0 ? 'bg-binance/20 text-binanceDark' : 'bg-loss/10 text-loss' }`}>
            {(token.change24h ?? 0) >= 0 ? <TrendingUp size={15} /> : <TrendingDown size={15} />}
            {fmtPct(token.change24h)} / 24h
          </div>
        </div>

        <div className="mt-4 rounded-2xl bg-mist p-3">
          {closes ? <Sparkline data={closes} height={72} /> : <p className="py-6 text-center text-sm text-mutedDark">{chartNote || 'Loading chart…'}</p>}
          <p className="mt-1 text-center text-[11px] text-mutedDark">Last 48 candles · paper prices only</p>
        </div>

        <div className="mt-4 grid grid-cols-3 gap-2 text-center">
          {[
            ['Market cap', fmtCompact(token.mcap || token.fdv || 0)],
            ['Liquidity', fmtCompact(token.liquidityUsd || 0)],
            ['24h volume', fmtCompact(token.volume24h || 0)],
          ].map(([label, value]) => (
            <div key={label} className="rounded-2xl bg-mist p-3">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-mutedDark">{label}</p>
              <p className="mt-0.5 text-sm font-black">{value}</p>
            </div>
          ))}
        </div>

        <div className="mt-5">
          <p className="mb-2 text-sm font-black">{isLive ? 'LIVE trade setup — real money' : 'Paper trade setup'}</p>
          <div className="grid grid-cols-2 gap-2">
            <label className="rounded-2xl bg-mist p-3">
              <span className="text-[11px] font-semibold uppercase tracking-wide text-mutedDark">Amount ({isLive ? 'real USDC' : 'paper USDC'})</span>
              <input type="number" min={1} value={amount} onChange={(e) => setAmount(e.target.value)} className="mt-1 w-full bg-transparent text-lg font-black outline-none" />
            </label>
            <label className="rounded-2xl bg-mist p-3">
              <span className="text-[11px] font-semibold uppercase tracking-wide text-mutedDark">Stop-loss %</span>
              <input type="number" min={1} max={90} value={sl} onChange={(e) => setSl(e.target.value)} className="mt-1 w-full bg-transparent text-lg font-black outline-none" />
              <span className="text-xs text-mutedDark">exits @ {fmtPrice(slPrice)}</span>
            </label>
            <label className="rounded-2xl bg-mist p-3">
              <span className="text-[11px] font-semibold uppercase tracking-wide text-mutedDark">Take-profit 1 %</span>
              <input type="number" min={1} value={tp1} onChange={(e) => setTp1(e.target.value)} className="mt-1 w-full bg-transparent text-lg font-black outline-none" />
              <span className="text-xs text-mutedDark">sells 50% @ {fmtPrice(tp1Price)}</span>
            </label>
            <label className="rounded-2xl bg-mist p-3">
              <span className="text-[11px] font-semibold uppercase tracking-wide text-mutedDark">Take-profit 2 %</span>
              <input type="number" min={1} value={tp2} onChange={(e) => setTp2(e.target.value)} className="mt-1 w-full bg-transparent text-lg font-black outline-none" />
              <span className="text-xs text-mutedDark">sells rest @ {fmtPrice(tp2Price)}</span>
            </label>
          </div>
        </div>

        {msg && <p className="mt-3 rounded-xl bg-loss/10 p-3 text-sm font-semibold text-loss">{msg}</p>}

        <button
          onClick={buy}
          disabled={busy}
          className={`mt-5 w-full rounded-full py-4 text-base font-black shadow-card transition active:scale-[0.98] disabled:opacity-60 ${isLive ? 'bg-loss text-white' : 'bg-binance text-ink'}`}
        >
          {busy ? (isLive ? 'Placing LIVE buy…' : 'Placing paper buy…') : `Buy ${token.symbol} — ${fmtUsd(Number(amount) || 0)} ${isLive ? 'LIVE (real money)' : 'paper'}`}
        </button>

        <div className="mt-3 flex items-start gap-2 rounded-2xl bg-mist p-3 text-xs leading-relaxed text-mutedDark">
          <ShieldAlert size={15} className="mt-0.5 shrink-0" />
          <span>
            {isLive ? 'LIVE TRADE — real money moves. ' : 'Paper trade only — no real money moves. '}The Worker checks this position every minute and
            auto-sells on stop-loss / take-profit. {token.dexUrl && (
              <a href={token.dexUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-bold text-ink underline">
                View on {token.source === 'alpha' ? 'Binance Alpha' : 'GeckoTerminal'} <ExternalLink size={12} />
              </a>
            )}
          </span>
        </div>
      </div>
    </div>
  );
}
