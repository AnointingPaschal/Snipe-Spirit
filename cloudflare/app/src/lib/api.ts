// Snipe Spirit API client (Cloudflare Worker).
// The Worker URL is baked in at build time via VITE_API_URL. If the Worker
// cannot be reached, the Solana tab falls back to DexScreener directly and
// the UI says so — prices are never invented.
const API = (import.meta.env.VITE_API_URL as string | undefined)?.replace(/\/$/, '') || '';

export function apiBase(): string {
  return API;
}

export function apiAvailable(): boolean {
  return Boolean(API);
}

async function req(path: string, init?: RequestInit): Promise<any> {
  if (!API) throw new Error('Worker API not configured');
  const r = await fetch(`${API}${path}`, { ...init, headers: { 'Content-Type': 'application/json', ...(init?.headers || {}) } });
  const text = await r.text();
  let data: any = {};
  try { data = JSON.parse(text); } catch { /* non-JSON error body */ }
  if (!r.ok) throw new Error(data?.error || `Request failed (${r.status})`);
  return data;
}

export const api = {
  state: () => req('/api/state'),
  health: () => req('/api/health'),
  solana: (params: Record<string, string> = {}) => {
    const q = new URLSearchParams(params).toString();
    return req(`/api/scanner/solana${q ? `?${q}` : ''}`);
  },
  alpha: () => req('/api/scanner/alpha'),
  klines: (symbol: string) => req(`/api/klines?symbol=${encodeURIComponent(symbol)}`),
  ohlcv: (address: string) => req(`/api/ohlcv?address=${encodeURIComponent(address)}`),
  pair: (address: string) => req(`/api/pair?address=${encodeURIComponent(address)}`),
  buy: (body: Record<string, unknown>) => req('/api/buy', { method: 'POST', body: JSON.stringify(body) }),
  sell: (positionId: number, pct = 1) => req('/api/sell', { method: 'POST', body: JSON.stringify({ positionId, pct }) }),
  close: (positionId: number) => req('/api/close', { method: 'POST', body: JSON.stringify({ positionId }) }),
  tick: () => req('/api/tick', { method: 'POST' }),
  saveSettings: (patch: object) => req('/api/settings', { method: 'POST', body: JSON.stringify(patch) }),
  killswitch: (on: boolean) => req('/api/killswitch', { method: 'POST', body: JSON.stringify({ on }) }),
  mode: (body: { mode: string; confirm?: boolean; iUnderstandRisk?: boolean }) => req('/api/mode', { method: 'POST', body: JSON.stringify(body) }),
  // Raw mode call — returns the full JSON (including the `missing` list on a refused live switch).
  modeRaw: async (body: { mode: string; confirm?: boolean; iUnderstandRisk?: boolean }) => {
    const r = await fetch(`${API}/api/mode`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return r.json();
  },
  reset: () => req('/api/reset', { method: 'POST' }),
  analytics: () => req('/api/analytics'),
  watchlist: () => req('/api/watchlist'),
  watchAdd: (body: Record<string, unknown>) => req('/api/watchlist', { method: 'POST', body: JSON.stringify(body) }),
  watchRemove: (mint: string) => req(`/api/watchlist?mint=${encodeURIComponent(mint)}`, { method: 'DELETE' }),
  safety: (params: { mint?: string; pairAddress?: string }) => {
    const q = new URLSearchParams(params as Record<string, string>).toString();
    return req(`/api/safety?${q}`);
  },
  sniperFeed: () => req('/api/sniper/feed'),
  sniperLog: () => req('/api/sniper/log'),
  sniperSettings: () => req('/api/sniper/settings'),
  saveSniperSettings: (patch: object) => req('/api/sniper/settings', { method: 'POST', body: JSON.stringify(patch) }),
  sniperTest: (body: Record<string, unknown> = {}) => req('/api/sniper/test', { method: 'POST', body: JSON.stringify(body) }),
};

// Direct DexScreener fallback (public, CORS-open) when the Worker is down.
// Used ONLY for the Solana search box — never for balances or trades.
export async function dexSearchDirect(q: string) {
  const r = await fetch(`https://api.dexscreener.com/latest/dex/search?q=${encodeURIComponent(q)}`);
  if (!r.ok) throw new Error('DexScreener unreachable');
  const d = await r.json();
  return (d?.pairs || []).filter((p: any) => p?.chainId === 'solana');
}

// -- formatting -------------------------------------------------------------
export const fmtUsd = (n: number, digits = 2) =>
  '$' + Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });

export const fmtPrice = (n: number) => {
  if (!n || Number.isNaN(n)) return '—';
  if (n >= 1000) return fmtUsd(n, 2);
  if (n >= 1) return fmtUsd(n, 2);
  if (n >= 0.01) return fmtUsd(n, 4);
  return '$' + n.toFixed(8).replace(/0+$/, '').replace(/\.$/, '');
};

export const fmtCompact = (n: number) => {
  if (!n) return '—';
  if (n >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
  if (n >= 1e6) return '$' + (n / 1e6).toFixed(2) + 'M';
  if (n >= 1e3) return '$' + (n / 1e3).toFixed(1) + 'K';
  return fmtUsd(n, 0);
};

export const fmtPct = (n?: number) => {
  if (n === undefined || n === null || Number.isNaN(n)) return '—';
  return (n >= 0 ? '+' : '') + n.toFixed(1) + '%';
};

export const timeAgo = (iso?: string | null) => {
  if (!iso) return '';
  const s = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
};
