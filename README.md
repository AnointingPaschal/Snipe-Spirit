# 🎯 Snipe Spirit v3: Solana + Binance Alpha Sniper Terminal (live-ready)

Paper-first trading bot that discovers trending tokens on Solana and Binance Alpha, scores them with a built-in rule-based brain, and trades them with staged exits (stop-loss, TP1 partial, TP2 moonbag). A local Express + Socket.io dashboard (`server.cjs`) shows the scanner, open positions, live signals and logs at `http://localhost:5000`.

> **Built by [AnointingPaschal](https://github.com/AnointingPaschal)**

![Solana](https://img.shields.io/badge/Solana-SVM-purple)
![Binance](https://img.shields.io/badge/Binance_Alpha-yellow)
![License](https://img.shields.io/badge/License-MIT-green)

> **DRY_RUN is default true.** The bot paper-trades with no private key and no real money. Going live is a deliberate, explicit flip — see **Going live** below. Never paste keys in chat or commit `.env`.

## ⚡ What v3 adds (live-ready)

- **Live safety framework (`src/live.ts`):** live mode is explicit — `LIVE_TRADING=true` + `DRY_RUN=false` + `LIVE_I_UNDERSTAND_RISK=YES`. If any condition is missing the bot refuses to start live (never silently paper, never silently live). Live caps: `LIVE_MAX_TRADE_USD` (default $5, hard cap), `LIVE_DAILY_LOSS_USD` (default $20, no new buys once hit), `MAX_PRICE_IMPACT_PCT` (default 5%, abort a live Jupiter swap above it). Kill switch: `LIVE_KILL_SWITCH=1` or a `kill.switch` file (dashboard button creates it) pauses buying — SL/TP exits still run.
- **Preflight (`npm run preflight`, `src/preflight.ts`):** read-only checks before going live — Solana RPC + wallet balance, Jupiter quote (quote only), DexScreener, Alpha list, and (when Binance keys are present) Spot account `canTrade` + API restrictions. It FAILS if withdrawals are enabled on the keys. Exit 0 only when every configured check passes; with no keys it says "not configured for live" and exits non-zero.
- **Binance Alpha LIVE trading (`src/alphaLive.ts`):** signed Binance Spot REST (HMAC-SHA256, no new deps). Spot symbol is `<BASE>USDT`, verified against `exchangeInfo` first — unlisted tokens are skipped, never guessed. MARKET buy with `quoteOrderQty`; MARKET sell with quantity floored to LOT_SIZE stepSize and MIN_NOTIONAL (TP1 sells 50%, remainder below minimum sells all). Gated by `LIVE_TRADING` + `LIVE_ALPHA` + Binance keys.
- **Solana live hardening (`src/executor.ts`):** before a live swap the wallet must hold trade amount + 0.01 SOL fee buffer, and the Jupiter quote's `priceImpactPct` must be under the cap. Every live tx is logged with a Solscan link.
- **Realised P&L + daily loss (`src/live.ts`):** every close stores `exitPriceUsd` / `pnlUsd` on the position; TP1 partials accumulate `realizedPnlUsd`. Daily loss = negative realised P&L closed today (UTC), computed from `positions.json` only.
- **Dashboard live status:** `GET /api/live-status` (booleans/numbers only, never keys), a red 🔴 LIVE badge / 📄 PAPER badge in the header, and a Kill switch button (`POST /api/killswitch`).
- **Tests (`scripts/test-live.mjs`, `npm test`):** exit maths 14/14, Binance HMAC against a known test vector, Alpha symbol mapping, preflight with no keys, live-start refusal, daily-loss buy block, mocked-quote price-impact abort.

## ⚡ What v2 adds

- **Binance Alpha source (`src/alpha.ts`):** public Alpha token list + ticker/klines — no API key needed for reads. Alpha candidates go through the same brain and the same paper positions (tagged `source: 'alpha'`).
- **Staged exits (`src/exits.ts`):** stop-loss sells 100%, TP1 sells a configurable %, TP2 sells the rest. `executeSell` now takes a `pct` parameter for partial sells.
- **Discovery fix:** DexScreener boosts/profiles are best-effort (their root endpoints are often Cloudflare-challenged). The primary Solana source is now DexScreener `/latest/dex/*` search + token-pairs, with GeckoTerminal new/trending pools as fallback. A failing source logs honestly and never crashes the loop.
- **No key needed to paper trade:** `SOLANA_PRIVATE_KEY` is optional while `DRY_RUN=true` (a throwaway keypair is used for dry-run paths only). It is still required for live trading.
- **Configurable dev fee:** `DEV_FEE_BPS` env (default 100 = 1%, 0 = off) — the dashboard reads it instead of a hardcoded 1%. The dev wallet is unchanged.
- **Restyled dashboard:** black `#0B0E11` + white cards + Binance yellow `#F0B90B` (Stelix-like, mobile-first, floating bottom nav), a new **Alpha** tab, and SL / TP1 / TP2 shown on every open position.

## 🧠 How the brain works

Rule-based scoring, no API key needed (see `src/brain.ts` — the `decideWithClaude` name is historical; it is a local weighted scorer):

| Signal | What it checks |
|--------|---------------|
| Liquidity & MCAP | Minimums from config; sweet spot $50K–$2M mcap |
| Volume | 24h volume vs liquidity (wash-trading guard) |
| Price action | 24h / 1h momentum — avoids heavy dumps and extreme pumps |
| Organic score | Heuristic from liquidity, volume, volatility, mcap |
| Age | Fresh tokens (1–48h) score highest |
| Red flags | No price data, extreme vol/liq ratio |

`ENTER` needs confidence ≥ 0.60.

## 📁 Project structure

```text
Snipe-Spirit/
├── src/
│   ├── index.ts       # Bot loop: discover → validate → enrich → brain → paper/live trade
│   ├── alpha.ts       # Binance Alpha discovery + ticker/klines (public)
│   ├── alphaLive.ts   # Binance Spot signed REST — live Alpha buys/sells
│   ├── live.ts        # Live safety: gates, kill switch, daily loss, P&L
│   ├── preflight.ts   # Read-only live-readiness checks (`npm run preflight`)
│   ├── exits.ts       # Pure staged-exit logic (SL / TP1 / TP2)
│   ├── discovery.ts   # Solana discovery: DexScreener + GeckoTerminal fallback
│   ├── brain.ts       # Rule-based decision engine
│   ├── executor.ts    # Jupiter swaps/sells (Solana), partial sells
│   ├── config.ts      # Env config (zod) — DRY_RUN-first, staged exits
│   ├── validator.ts   # Pool validation (thresholds; Alpha skips TVL checks)
│   ├── enrichment.ts  # DexScreener pair enrichment (+ source-metric fallback)
│   └── logger.ts      # pino logger
├── server.cjs         # Dashboard backend — Express + Socket.io, port 5000
├── server.js          # Thin re-export: `node server.js` runs server.cjs
├── public/
│   └── index.html     # Dashboard UI (Scanner, Alpha, Watchlist, Signals, Logs)
├── positions.json             # Open/closed paper positions (starts empty in v2)
├── scripts/
│   └── test-live.mjs  # Unit tests: exits, HMAC, mapping, preflight, gates (`npm test`)
├── positions.archive.2026-03-30.json  # Archived stale dry-run positions from v1
├── database.json      # (GitIgnored) Dashboard local memory, keys, PnL
├── .env.example       # Copy to .env — matches the real defaults
└── README.md
```

## 🚀 Quick start

### Prerequisites

- **Node.js** v18+

### Run the bot (paper first)

```bash
git clone https://github.com/AnointingPaschal/Snipe-Spirit.git
cd Snipe-Spirit
npm install
cp .env.example .env   # DRY_RUN=true already — no key needed to paper trade
npm start              # paper loop, 15s poll
```

Smoke test (2 loop iterations, then exits — no key needed):

```bash
DRY_RUN=true npm start -- --smoke=2
```

### Run the dashboard

```bash
node server.cjs        # http://localhost:5000
```

Configure in the UI (Core Settings / Advanced Settings): network (SOL/BSC/ETH), keys, RPC, trade size, SL / TP1 / TP2, dev fee. The dashboard's auto-sell monitor checks open positions every 10s.

## 💡 How it works (step by step)

```text
1. DISCOVER  → Solana: DexScreener search/token-pairs + GeckoTerminal fallback.
              Alpha: Binance Alpha public token list + ticker/klines.
2. VALIDATE  → TVL/volume thresholds (Alpha skips TVL — it needs a live price).
3. ENRICH    → DexScreener pair data (falls back to source metrics for Alpha).
4. DECIDE    → Rule-based brain scores the candidate (ENTER needs ≥ 0.60).
5. EXECUTE   → DRY_RUN: paper position recorded, no chain call.
              Live Solana: Jupiter swap (SOL → token). Live Alpha: Binance
              Spot MARKET order (only if spot-listed, see Going live).
6. MONITOR   → Every loop: SL (-20%) sells 100%, TP1 (+100%) sells 50%,
              TP2 (+300%) sells the rest.
```

## 🔴 Going live

The code is live-ready. Going live is YOUR flip — the bot never trades real money unless you set all of this yourself. **No real trade has been placed by this build.**

### Steps
1. **Use a small dedicated wallet.** Create a fresh Solana wallet just for this bot and fund it with only what you can afford to lose. Start with $1–5 trades. Never point the bot at your main wallet.
2. **Binance keys (only if you want live Alpha):** in your Binance account create an API key with **Spot trading only, withdrawals OFF**, and IP-restrict it to your machine if you can. If preflight ever reports withdrawals enabled, it FAILS on purpose — make new keys.
3. **Set these in `.env` (names only — values are yours, never in chat):**
   - `DRY_RUN=false`
   - `LIVE_TRADING=true`
   - `LIVE_I_UNDERSTAND_RISK=YES`
   - `SOLANA_PRIVATE_KEY` (base58 or JSON array)
   - `TRADE_AMOUNT_USD` (must stay under `LIVE_MAX_TRADE_USD`, default $5)
   - For live Alpha, also: `LIVE_ALPHA=true`, `BINANCE_API_KEY`, `BINANCE_API_SECRET`
   - Optional caps: `LIVE_MAX_TRADE_USD`, `LIVE_DAILY_LOSS_USD` (default $20), `MAX_PRICE_IMPACT_PCT` (default 5)
4. **Run `npm run preflight`** and fix every ❌ before starting. It is read-only — it never places an order or sends a transaction. It must say PREFLIGHT PASSED.
5. **Start small:** `npm start`, watch the first fills in the logs and on the dashboard. The header shows a red 🔴 LIVE badge when live. The Kill switch button (or `LIVE_KILL_SWITCH=1`, or a `kill.switch` file) pauses buying any time — exits still run.
6. **Keep watching:** the first live days are a test. If daily loss hits the limit, the bot stops opening new positions for the day.

### Risks, stated plainly
- Degen tokens can **rug or lose liquidity in seconds**. A stop-loss cannot always save a trade — if there is no buyer, the sell fails or fills far below the trigger.
- Slippage and failed quotes happen, especially on fresh pairs. The price-impact guard aborts bad quotes, but it cannot guarantee a fill price.
- Jupiter and Binance can be down or rate-limited; the bot logs the failure and moves on.
- A live bug can lose money. That is why the caps, the kill switch and the $1–5 start exist. Use them.

### What is NOT tested with real funds
Live paths are code-complete and read-only tested only (preflight + mocked-quote tests). **No live trade, live buy or live sell has ever been executed by this bot.** The first live fill is yours to watch.

## 🔧 Configuration (.env)

| Variable | Default | Description |
|----------|---------|-------------|
| `DRY_RUN` | `true` | Paper trade (no key, no real funds). Set `false` for live. |
| `SOLANA_PRIVATE_KEY` | — | Base58 or JSON array. Optional in dry-run, required live. |
| `TRADE_AMOUNT_USD` | `1` | USD per trade |
| `MAX_CONCURRENT_POSITIONS` | `3` | Max open paper/live positions |
| `MIN_TVL_USD` | `5000` | Minimum pool liquidity USD |
| `MIN_VOLUME_24H_USD` | `10000` | Minimum 24h volume USD |
| `SLIPPAGE_BPS` | `300` | Jupiter slippage (3%) |
| `STOP_LOSS_PCT` | `-20` | Stop-loss — sells 100% |
| `TAKE_PROFIT_PCT` | `100` | TP1 gain trigger |
| `TP1_SELL_PCT` | `50` | % sold at TP1 |
| `TP2_PCT` | `300` | TP2 gain trigger — sells the rest |
| `DEV_FEE_BPS` | `100` | Dev fee on dashboard trades (100 = 1%, 0 = off) |
| `LIVE_TRADING` | `false` | Set `true` to go live (also needs `DRY_RUN=false` + risk ack) |
| `LIVE_I_UNDERSTAND_RISK` | — | Must be exactly `YES` to go live |
| `LIVE_ALPHA` | `false` | Set `true` for live Alpha (needs Binance keys) |
| `LIVE_MAX_TRADE_USD` | `5` | Hard cap on `TRADE_AMOUNT_USD` in live mode |
| `LIVE_DAILY_LOSS_USD` | `20` | No new live buys once today's realised loss hits this |
| `DAILY_LOSS_LIMIT_USD` | `200` | Same, for paper mode |
| `MAX_PRICE_IMPACT_PCT` | `5` | Abort a live Jupiter swap above this quote impact % |
| `LIVE_KILL_SWITCH` | `0` | `1` pauses buying (exits still run) |
| `POLL_INTERVAL_MS` | `15000` | Bot loop interval |
| `BINANCE_API_KEY` / `BINANCE_API_SECRET` | — | Live Alpha (Spot). Spot-only keys, withdrawals OFF. |

## 📊 Example output

```text
> [SYS] IGNITING RECON RADAR...
> [SOL_SCAN] Target Locked (1/10): F9ytdb...
> [EXECUTE] Engaging Jupiter API for: F9ytdb...
> [AUTO-SELL] TAKE-PROFIT 1 TRIGGERED (115.00%) for 3TYgKw
> [EXECUTE] Routing Sell: 50% of 3TYgKw...
> [EXECUTE] SELL SUCCESS! TXID: 5yTrQw...
```

## ⚠️ Disclaimers

- **This is experimental trading software.** Use at your own risk.
- **Paper first:** run with `DRY_RUN=true` until you understand the exits. Live trading can lose everything — memecoins and Alpha tokens are extremely volatile.
- **Private keys:** never upload `.env` or `database.json` (both git-ignored). Keys live only on your machine, in `.env` or the dashboard's local `database.json`.
- **Live Alpha trading is implemented** (Binance Spot, gated — see Going live). It has never executed a real order; the first live fill is yours to watch.
- **Not financial advice.** Do your own research.

## 📜 License

MIT — do whatever you want with it. If you make money, enjoy the snipes! ☕

---

**Built with precision by [AnointingPaschal](https://github.com/AnointingPaschal)**
