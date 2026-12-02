-- Snipe Spirit Cloudflare — D1 schema (0001_init)
-- Also created at runtime by ensureSchema() in worker/src/index.ts, so a
-- fresh D1 works even if this migration was never applied manually.
-- Paper balance lives in `account` (virtual $10,000 start). Live trades do
-- NOT touch it — live balances live on-chain / on Binance.
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS account (id INTEGER PRIMARY KEY, balance REAL NOT NULL);
CREATE TABLE IF NOT EXISTS positions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT, name TEXT, mint TEXT, chain TEXT, source TEXT,
  entry_price REAL, qty REAL, amount_usd REAL,
  sl_price REAL, tp1_price REAL, tp2_price REAL,
  tp1_done INTEGER DEFAULT 0, status TEXT DEFAULT 'open', created_at TEXT,
  alpha_symbol TEXT, pair_address TEXT,
  base_qty REAL, spot_symbol TEXT, score REAL, reasoning TEXT
);
CREATE TABLE IF NOT EXISTS trades (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT, side TEXT, price REAL, qty REAL, amount_usd REAL,
  pnl REAL, note TEXT, created_at TEXT
);
ALTER TABLE positions ADD COLUMN live INTEGER DEFAULT 0;
