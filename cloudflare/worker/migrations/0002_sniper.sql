-- Snipe Spirit Cloudflare — D1 schema (0002_sniper)
-- Pump.fun sniper feed/log, live-snipe queue, and watchlist.
-- Also created at runtime by ensureSchema() in worker/src/index.ts.
CREATE TABLE IF NOT EXISTS sniper_feed (
  mint TEXT PRIMARY KEY,
  symbol TEXT, name TEXT, image_uri TEXT,
  mcap REAL, price_usd REAL, source TEXT,
  detected_at TEXT, created_timestamp INTEGER
);
CREATE TABLE IF NOT EXISTS sniper_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mint TEXT, symbol TEXT, event TEXT, detail TEXT, source TEXT, created_at TEXT
);
CREATE TABLE IF NOT EXISTS sniper_pending (
  mint TEXT PRIMARY KEY, symbol TEXT, name TEXT, payload TEXT, created_at TEXT
);
CREATE TABLE IF NOT EXISTS watchlist (
  mint TEXT PRIMARY KEY, symbol TEXT, name TEXT, chain TEXT, source TEXT,
  pair_address TEXT, alpha_symbol TEXT, icon_url TEXT, added_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_sniper_feed_detected ON sniper_feed(detected_at);
CREATE INDEX IF NOT EXISTS idx_sniper_log_created ON sniper_log(created_at);
