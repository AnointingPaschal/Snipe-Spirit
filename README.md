# 🎯 Snipe Spirit v2: Solana + Binance Alpha Sniper Terminal

Paper-first trading bot that discovers trending tokens on Solana and Binance Alpha, scores them with a built-in rule-based brain, and paper-trades them with staged exits (stop-loss, TP1 partial, TP2 moonbag). A local Express + Socket.io dashboard (`server.cjs`) shows the scanner, open positions, live signals and logs at `http://localhost:5000`.

> **Built by [AnointingPaschal](https://github.com/AnointingPaschal)**

![Solana](https://img.shields.io/badge/Solana-SVM-purple)
![Binance](https://img.shields.io/badge/Binance_Alpha-yellow)
![License](https://img.shields.io/badge/License-MIT-green)

> **DRY_RUN is default true.** The bot paper-trades with no private key and no real money. Live trading needs `DRY_RUN=false` **and** a funded key in `.env` — never paste keys in chat or commit `.env`.

## ⚡ What v2 adds

- **Binance Alpha source (`src/alpha.ts`):** public Alpha token list + ticker/klines — no API key needed for reads. Alpha candidates go through the same brain and the same paper positions (tagged `source: 'alpha'`). Live Alpha trading is **not implemented** — the bot refuses live Alpha trades until Binance API keys are configured (see TODO in `src/alpha.ts`).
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
│   ├── alpha.ts       # Binance Alpha discovery + ticker/klines (public, paper only)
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
              Live Solana: Jupiter swap (SOL → token). Live Alpha: REFUSED.
6. MONITOR   → Every loop: SL (-20%) sells 100%, TP1 (+100%) sells 50%,
              TP2 (+300%) sells the rest.
```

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
| `POLL_INTERVAL_MS` | `15000` | Bot loop interval |
| `BINANCE_API_KEY` / `BINANCE_API_SECRET` | — | Reserved for future live Alpha trading. Not used yet. |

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
- **Live Alpha trading is not implemented.** The bot paper-trades Alpha and refuses live Alpha orders.
- **Not financial advice.** Do your own research.

## 📜 License

MIT — do whatever you want with it. If you make money, enjoy the snipes! ☕

---

**Built with precision by [AnointingPaschal](https://github.com/AnointingPaschal)**
