export interface Token {
  mint: string;
  pairAddress?: string | null;
  tokenId?: string;
  alphaId?: string;
  alphaSymbol?: string | null;
  symbol: string;
  name: string;
  chain: string;
  source: 'solana' | 'alpha' | 'pumpfun';
  priceUsd: number;
  fdv?: number;
  mcap?: number;
  liquidityUsd?: number;
  change24h?: number;
  change1h?: number;
  volume24h?: number;
  txns24h?: number;
  holders?: number;
  pairCreatedAt?: string | null;
  dexUrl?: string;
  iconUrl?: string;
}

export interface Position {
  id: number;
  symbol: string;
  name: string;
  mint: string;
  chain: string;
  source: string;
  entry_price: number;
  qty: number;
  amount_usd: number;
  sl_price: number;
  tp1_price: number;
  tp2_price: number;
  tp1_done: number;
  status: string;
  created_at: string;
  last_price?: number | null;
  pnl_usd?: number | null;
  pair_address?: string | null;
  alpha_symbol?: string | null;
}

export interface Trade {
  id: number;
  symbol: string;
  side: string;
  price: number;
  qty: number;
  amount_usd: number;
  pnl: number | null;
  note: string;
  created_at: string;
}

export interface Settings {
  trade_size_usd: string;
  sl_pct: string;
  tp1_pct: string;
  tp1_sell_pct: string;
  tp2_pct: string;
  max_positions: string;
  daily_loss_limit_usd: string;
  kill_switch: string;
  mode: string;
  auto_trade: string;
  live_max_trade_usd: string;
  live_daily_loss_usd: string;
  max_price_impact_pct: string;
  sniper_enabled?: string;
  sniper_buy_usd?: string;
  sniper_max_mcap_usd?: string;
  sniper_min_liquidity_usd?: string;
  sniper_slippage_bps?: string;
  sniper_cooldown_sec?: string;
  sniper_max_per_hour?: string;
}

export interface Secrets {
  solana: boolean;
  binance: boolean;
}

export interface State {
  ok: boolean;
  mode: string;
  store: string;
  settings: Settings;
  balance: number;
  equity: number;
  openValue: number;
  positions: Position[];
  trades: Trade[];
  realizedPnl: number;
  dailyLoss: number;
  secrets?: Secrets;
  liveBalances?: { sol: number | null; usdt: number | null } | null;
}

export const DEFAULT_SETTINGS: Settings = {
  trade_size_usd: '1',
  sl_pct: '20',
  tp1_pct: '100',
  tp1_sell_pct: '50',
  tp2_pct: '300',
  max_positions: '3',
  daily_loss_limit_usd: '200',
  kill_switch: '0',
  mode: 'paper',
  auto_trade: '1',
  live_max_trade_usd: '5',
  live_daily_loss_usd: '20',
  max_price_impact_pct: '5',
  sniper_enabled: '0',
  sniper_buy_usd: '1',
  sniper_max_mcap_usd: '50000',
  sniper_min_liquidity_usd: '0',
  sniper_slippage_bps: '300',
  sniper_cooldown_sec: '60',
  sniper_max_per_hour: '5',
};

export interface SniperToken {
  mint: string;
  symbol: string;
  name: string;
  image_uri?: string | null;
  mcap?: number | null;
  price_usd?: number | null;
  source: 'ws' | 'poll' | 'test';
  detected_at: string;
  created_timestamp?: number | null;
}

export interface SniperLogEntry {
  id: number;
  mint: string;
  symbol: string;
  event: string;
  detail: string;
  source: string;
  created_at: string;
}

export interface SniperSettings {
  sniper_enabled: string;
  sniper_buy_usd: string;
  sniper_max_mcap_usd: string;
  sniper_min_liquidity_usd: string;
  sniper_slippage_bps: string;
  sniper_cooldown_sec: string;
  sniper_max_per_hour: string;
}

export const DEFAULT_SNIPER_SETTINGS: SniperSettings = {
  sniper_enabled: '0',
  sniper_buy_usd: '1',
  sniper_max_mcap_usd: '50000',
  sniper_min_liquidity_usd: '0',
  sniper_slippage_bps: '300',
  sniper_cooldown_sec: '60',
  sniper_max_per_hour: '5',
};

export interface WatchItem {
  mint: string;
  symbol: string;
  name: string;
  chain: string;
  source: string;
  pair_address?: string | null;
  alpha_symbol?: string | null;
  icon_url?: string | null;
  added_at: string;
  priceUsd?: number | null;
}

export interface Analytics {
  totalTrades: number;
  wins: number;
  losses: number;
  winRate: number;
  avgWin: number;
  avgLoss: number;
  best: number;
  worst: number;
  profitFactor: number;
  totalPnl: number;
  equityCurve: number[];
}

export interface SafetyCheck {
  label: string;
  ok: boolean | null;
  detail: string;
}
