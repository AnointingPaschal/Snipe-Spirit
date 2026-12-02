# Snipe Spirit on Cloudflare — v7 "Wallet"

Snipe Spirit v7, hosted on Cloudflare: a **paper / live mode switch** for the
same engine that runs locally in `../src`, now a **Stelix-style wallet**
with a **pump.fun instant sniper that really buys** and **live prices that
move every 10 seconds**.

- **Frontend:** Vite + React + TS + Tailwind on Cloudflare Pages
  (`snipe-spirit`). Light theme: white `#FFFFFF` page, white cards with
  soft grey `#E5E7EB` borders, dark slate `#0F172A` text, one calm blue
  `#2563EB` accent (green `#16A34A` gains/buy, red `#DC2626` losses/sell),
  Inter/system sans, sentence case, 8px rounded corners. **No dark
  backgrounds, no neon, no gradients, no glass.** Every number comes from
  the Worker APIs or a live DexScreener quote — no demo/placeholder data.
  The Worker URL is baked into the bundle at build time via
  `VITE_API_URL`; the build **fails loudly** without it (see Deploy) —
  a build without it ships an app that shows "WORKER API URL IS NOT
  CONFIGURED" with blank Home/Sniper/Settings tabs (this happened on
  the 2026-12-02 fix deploy and was the reason for the guard).
- **Wallet (v7):** Home is a wallet — balance hero (live equity, all-time
  P&L, cash, unrealised P&L) and an Assets list where each open position
  is a wallet asset row (logo or initial fallback, symbol + name, live
  price + 24h change, holding value + live P&L). Tapping a row opens a
  token detail sheet: big live price, real 48-candle chart (Worker
  OHLCV/klines), market cap / liquidity / 24h volume / pair age, safety
  checks, entry + SL/TP progress, Sell 50% / Close. Phones get a fixed
  bottom tab bar; desktop keeps the top tabs.
- **Live prices (v7):** the browser fetches DexScreener's batch tokens
  endpoint directly every 10 seconds for every open position
  (`app/src/lib/livePrices.ts`) and recomputes prices, P&L and equity
  in the UI — the Worker's 1-minute cron tick still owns SL/TP exits
  and the auto-trader. A "LIVE · updated Xs ago" indicator counts up
  honestly; a failed fetch keeps the last known price and shows stale.
  This exists because the Worker often cannot price positions at all
  (DexScreener rate-limits the Worker's egress IP — the "3 feeds down"
  state — so `last_price` comes back null and every position sat at
  +0.0%). Proof 2026-12-02: CURL $0.000004091 → $0.000004529 in 65s
  (+10.7%) across two consecutive DexScreener reads.
- **v7.1 fixes (2026-12-02):** (1) the Activity tab has its own real
  endpoint `GET /api/activity` (trades + sniper buy/failure events,
  newest first) and every tab is wrapped in an error boundary — a failed
  tab shows its own error card, never a blank white screen. (2) P&L is
  measured against entry price × **remaining** qty, not the original
  amount: after a partial TP1 sell halves the qty, the original amount
  understates the return (CURL read +26% instead of +152% vs entry) and
  the recorded P&L of the later close was wrong by $0.50 (fixed in D1,
  trade #14: −$0.50 → $0.00). Partial sells now also halve `amount_usd`
  at the source (TP1 exit + manual sell), so later exits stay right.
  Entry / SL / TP are always the Worker's stored values, never recomputed.
  (3) Charts are 48 one-minute candles and fall back to calling
  GeckoTerminal directly from the browser when the Worker's `/api/ohlcv`
  is rate-limited (HTTP 429 from the Worker's egress IP); pair addresses
  for pump.fun positions are resolved from the mint. (4) Equity is one
  number everywhere: the header shows the same live-price equity as the
  wallet hero (Worker equity is only the fallback). (5) The 10s live loop
  has a 6s fetch timeout and backs off 30s on a 429, and the copy now
  says "account refreshes every 30s · live prices every 10s" with the
  stale reason shown. (6) The header pill shows "LIVE · prices direct"
  when the browser live engine is fetching fine, even while Worker-side
  feeds are down — the live engine is listed as a source in the tooltip.
- **v7.2 (2026-12-02):** navy `#142B4A` token, 12px cards, 200ms
  transitions, modal entrance, floating bottom nav, unified live
  freshness (one line), tweened numbers, balance clarity.
- **v7.3 fixes (2026-12-02):** (1) Activity list disappearing on scroll —
  root cause was the Worker's `num()` helper: `Number(null)` is `0`, so
  `/api/activity`'s `limit` default of 100 became `LIMIT 1` and the feed
  returned a single trade, which replaced the full list as soon as the
  fetch landed. `num()` now returns the default for a missing value
  (`null`/`undefined`/`''`) in both the Worker and the SniperRoom; the
  same fix also restores the scanner's `minLiq`/`minFdv` defaults
  (5000/10000, were silently 0) and the sniper log's limit default.
  The Activity tab now also merges the `/api/activity` feed with the
  trades already in `/api/state` (deduped by id, newest first), so a
  short feed can never shrink the list again. (2) The second freshness
  line next to the "Assets" heading is removed — the single main
  "LIVE · updated Xs ago" line plus the status pill are the only
  freshness claims on the page.
- **Backend:** Cloudflare Worker (`snipe-spirit-api`) + D1
  (`snipe-spirit-db`), cron every 1 minute running the SL/TP engine +
  auto-buy, plus a **SniperRoom Durable Object** for pump.fun.
- **Mode switch:** Home and Settings show a big mode badge —
  **● PAPER (green)** or **● LIVE (red)**. Switching to live requires
  (a) the Worker secrets configured, (b) `confirm: true` and
  `iUnderstandRisk: true`, (c) kill switch off. Otherwise the API returns
  400 with a `missing` list. Switching back to paper is one tap, no
  confirmation — new live buys stop immediately, and open live positions
  keep exiting for real (a live position is never trapped by flipping
  back to paper).

## Engine rules (ported from `../src`)

- Brain score (liquidity, volume, price action, mcap, organic score, age,
  1h momentum, red flags), weighted, ENTER at confidence ≥ 0.60.
- Staged exits: SL −20% sells all, TP1 +100% sells 50%, TP2 +300% sells
  the rest. Stop-loss always wins.
- Discovery: DexScreener `/latest/dex/*` + GeckoTerminal new/trending
  pools (Solana), Binance Alpha public list (Alpha). DexScreener root
  endpoints (`/token-boosts`, `/token-profiles`) are Cloudflare-challenged
  and are NOT used.
- Paper: virtual $10,000 in D1, $1/trade default, max 5 positions (raised
  from 3 on 2026-12-02 so the sniper has room alongside the Alpha
  auto-buyer), daily loss limit $200. Sniper max entry mcap $50,000.
- Live caps: max trade $5 default (`live_max_trade_usd`), daily loss $20
  default (`live_daily_loss_usd`), max Jupiter price impact 5%
  (`max_price_impact_pct`), kill switch pauses buys.

One adaptation from the local bot: brain signals with missing data are
skipped (weight 0) instead of scored −50 — a missing field is not evidence
against a token. Same weights and thresholds otherwise.

## pump.fun instant sniper (headline feature)

Architecture:

- **SniperRoom Durable Object** (`worker/src/sniper-room.ts`, one global
  instance) holds a WebSocket to PumpPortal's public data feed
  (`wss://pumpportal.fun/api/data`, `subscribeNewToken`) for near-instant
  new-token events.
- **Fallback poll:** a DO alarm every 15s polls pump.fun's public
  newest-coins endpoint
  (`https://frontend-api-v3.pump.fun/coins?sort=created_timestamp&order=DESC`)
  — note: the v1 `frontend-api.pump.fun` host is Cloudflare-blocked from
  some networks (HTTP 1016); the v3 host works. If the WS drops, the poll
  takes over.
- **Honest latency:** every feed row and log entry records its detection
  path (`ws` = same-second, `poll` = ~15s). The UI shows a
  "LIVE WS — same-second detection" pill only when the WS is actually
  connected, otherwise "POLL FALLBACK — ~15s detection". Never claim
  "instant" when the fallback ran. The 1-minute cron only handles exits
  and queued live snipes.
- **Filters on detection:** max entry market cap, min liquidity,
  slippage cap, plus cooldown between snipes and a max-snipes-per-hour
  cap. Every decision is logged with its reason
  (DETECTED → FILTERED / SKIPPED → BOUGHT / QUEUED_LIVE / FAILED).
- **Paper first:** when the sniper is on and a token passes, the DO buys
  it against the virtual D1 balance with the same staged exits
  (SL/TP1/TP2). **Live snipes are never executed by the DO** — they are
  queued in D1 (`sniper_pending`) and executed by the main Worker's cron
  tick through the existing Jupiter live path, under the live caps.
- **Safety:** sniper defaults OFF in paper and in live; sniper buy size
  defaults to the paper trade size ($1) / live cap ($5); the kill switch
  and daily-loss limit stop the sniper too; a mint is never sniped twice
  (dedupe by mint in D1).
- **Proven live 2026-12-02:** first real paper snipe — CURL, $1 @
  $0.0000021665, position #11, detected via WS, 06:33:24 WAT
  (mint BZMgEfW2…). It had been blocked before by a $2,000 max-mcap
  filter and 3/3 full positions; raising max mcap to $50,000 and max
  positions to 5 unblocked it.
- **Proving it:** `POST /api/sniper/test` forces one detection cycle
  through the fallback poll path (no waiting for a WS event). With
  `{"forceBuy": true}` it also buys the newest just-listed pump token
  in paper, respecting kill switch / limits / dedupe.

Sniper routes: `GET /api/sniper/feed`, `GET /api/sniper/log`,
`GET/POST /api/sniper/settings`, `POST /api/sniper/test`.

## More advanced features (v4)

- **Equity curve + P&L analytics** (`GET /api/analytics`): win rate,
  avg win/loss, best/worst trade, profit factor, total P&L, equity curve
  built from closed-trade P&L — shown on Home and Activity.
- **Watchlist** (`GET/POST/DELETE /api/watchlist`): add/remove any
  scanned token, persisted in D1, with live prices on refresh; shown in
  the Scanner tab, tap a row to open its detail sheet.
- **Token detail sheet:** price chart (klines for Alpha, OHLCV for
  Solana pairs), safety panel (`GET /api/safety` — liquidity, pair age,
  24h activity, 24h move, mint + freeze authority from Solana RPC),
  Buy/Sell wired to the real endpoints, Watch button.
- **Activity filters:** all / buys / sells / auto / manual, plus a
  per-token filter.
- **Sparklines** on scanner rows (real OHLCV, first 12 rows) and an
  equity curve on Home; skeleton loading states; honest empty/error
  states (never a blank screen).
- **Auto-refresh with visible "last updated" time** on Home; manual
  refresh buttons on Home, Scanner and Sniper that actually refetch.
- Token logos hide on error (never a broken-image icon).
- Existing Alpha + Solana scanners, positions with SL→TP2 progress,
  settings (all risk values editable + saved), reset paper account
  (paper only, blocked while a live position is open) all kept working.

## Going live (user action — secrets never go in chat or code)

In the Cloudflare dashboard, Worker `snipe-spirit-api` → Settings →
Variables → Secrets, add:

- `SOLANA_PRIVATE_KEY` — Solana wallet key (base58 or JSON array) for
  Jupiter swaps. Required for any live trading, **including live
  sniping**.
- `BINANCE_API_KEY` + `BINANCE_API_SECRET` — Binance Spot keys, **spot
  trading only, withdrawals OFF**. Required only for live Alpha trades.

Then open the app, tap the mode badge, tick both confirmations, and switch
to LIVE. Turn the sniper on from the Sniper tab if you want live snipes
(it defaults OFF even in live mode). Run a tiny trade first ($1–5).
Risks, stated plainly: degen tokens can rug or lose liquidity in seconds;
a stop-loss cannot always save a trade; slippage and failed quotes happen;
pump.fun snipes are the riskiest trades in the app — most new tokens go
to zero within minutes.

## Layout

```
cloudflare/
  app/                  Vite + React frontend (Pages: snipe-spirit)
  worker/
    src/index.ts        Worker: API + engine + live execution + sniper routes
    src/sniper-room.ts  SniperRoom Durable Object (PumpPortal WS + 15s poll)
    wrangler.toml       Worker config (D1 binding SNIPE_DB, DO binding SNIPER_ROOM, cron 1 min)
    migrations/0001_init.sql   D1 schema (also created at runtime)
    migrations/0002_sniper.sql D1 sniper/watchlist schema
  deploy_pages.py       Pages direct-upload deploy (5-step protocol)
  README.md             this file
```

## Deploy

```sh
# 1. D1 + Worker (from cloudflare/worker)
python3 ~/workspace/custom-connectors/custom.cloudflare-wrangler/bin/run-wrangler.py d1 migrations apply snipe-spirit-db
python3 ~/workspace/custom-connectors/custom.cloudflare-wrangler/bin/run-wrangler.py deploy

# 2. Frontend (from cloudflare/app)
npm install
VITE_API_URL=https://snipe-spirit-api.<account>.workers.dev npm run build

# 3. Pages (from cloudflare/)
python3 deploy_pages.py
```

Pages deploy uses the fixed 5-step direct-upload protocol (upload-token
JWT → check-missing → assets/upload → upsert-hashes → deployments as
multipart with a `manifest` form field; hash = blake3(base64(file bytes) +
extension).hex()[:32]). A single multipart manifest+files POST to
`/deployments` silently creates an EMPTY deployment (HTTP 500) — never
use it.

## Verify

```sh
curl https://snipe-spirit.pages.dev/                                   # 200
curl https://snipe-spirit-api.<account>.workers.dev/api/health          # ok, mode paper
curl https://snipe-spirit-api.<account>.workers.dev/api/state           # mode paper, balance 10000
curl https://snipe-spirit-api.<account>.workers.dev/api/sniper/feed     # just-created pump.fun tokens
curl -X POST https://snipe-spirit-api.<account>.workers.dev/api/sniper/test \
  -H 'Content-Type: application/json' -d '{"forceBuy":true}'           # forced poll + paper snipe buy
# Mode gate (no secrets configured — must be refused):
curl -X POST https://snipe-spirit-api.<account>.workers.dev/api/mode \
  -H 'Content-Type: application/json' \
  -d '{"mode":"live","confirm":true,"iUnderstandRisk":true}'   # 400 + missing list
```
