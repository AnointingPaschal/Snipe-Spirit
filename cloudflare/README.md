# Snipe Spirit on Cloudflare

Snipe Spirit v3, hosted on Cloudflare: a **paper / live mode switch** for the
same engine that runs locally in `../src`.

- **Frontend:** Vite + React + TS + Tailwind on Cloudflare Pages
  (`snipe-spirit`), black `#0B0E11`, white cards, Binance yellow `#F0B90B`.
- **Backend:** Cloudflare Worker (`snipe-spirit-api`) + D1
  (`snipe-spirit-db`), cron every 1 minute running the SL/TP engine +
  auto-buy.
- **Mode switch (the point of this folder):** Home and Settings show a big
  mode badge — **● PAPER (green)** or **● LIVE (red)**. Switching to live
  requires (a) the Worker secrets configured, (b) `confirm: true` and
  `iUnderstandRisk: true`, (c) kill switch off. Otherwise the API returns
  400 with a `missing` list explaining exactly what is missing. Switching
  back to paper is one tap, no confirmation — new live buys stop
  immediately, and open live positions keep exiting for real (a live
  position is never trapped by flipping back to paper).

## Engine rules (ported from `../src`)

- Brain score (liquidity, volume, price action, mcap, organic score, age,
  1h momentum, red flags), weighted, ENTER at confidence ≥ 0.60.
- Staged exits: SL −20% sells all, TP1 +100% sells 50%, TP2 +300% sells
  the rest. Stop-loss always wins.
- Discovery: DexScreener `/latest/dex/*` + GeckoTerminal new/trending
  pools (Solana), Binance Alpha public list (Alpha). DexScreener root
  endpoints (`/token-boosts`, `/token-profiles`) are Cloudflare-challenged
  and are NOT used.
- Paper: virtual $10,000 in D1, $1/trade default, max 3 positions,
  daily loss limit $200.
- Live caps: max trade $5 default (`live_max_trade_usd`), daily loss $20
  default (`live_daily_loss_usd`), max Jupiter price impact 5%
  (`max_price_impact_pct`), kill switch pauses buys.

One adaptation from the local bot: brain signals with missing data are
skipped (weight 0) instead of scored −50 — a missing field is not evidence
against a token. Same weights and thresholds otherwise.

## Going live (user action — secrets never go in chat or code)

In the Cloudflare dashboard, Worker `snipe-spirit-api` → Settings →
Variables → Secrets, add:

- `SOLANA_PRIVATE_KEY` — Solana wallet key (base58 or JSON array) for
  Jupiter swaps. Required for any live trading.
- `BINANCE_API_KEY` + `BINANCE_API_SECRET` — Binance Spot keys, **spot
  trading only, withdrawals OFF**. Required only for live Alpha trades.

Then open the app, tap the mode badge, tick both confirmations, and switch
to LIVE. Run a tiny trade first ($1–5). Risks, stated plainly: degen
tokens can rug or lose liquidity in seconds; a stop-loss cannot always
save a trade; slippage and failed quotes happen.

## Layout

```
cloudflare/
  app/                  Vite + React frontend (Pages: snipe-spirit)
  worker/
    src/index.ts        Worker: API + engine + live execution
    wrangler.toml       Worker config (D1 binding SNIPE_DB, cron 1 min)
    migrations/0001_init.sql   D1 schema (also created at runtime)
  deploy_pages.py       Pages direct-upload deploy (5-step protocol)
  README.md             this file
```

## Deploy

```sh
# 1. D1 + Worker (from cloudflare/worker)
python3 ~/workspace/custom-connectors/custom.cloudflare-wrangler/bin/run-wrangler.py d1 create snipe-spirit-db
# paste the database id into wrangler.toml, then:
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
# Mode gate (no secrets configured — must be refused):
curl -X POST https://snipe-spirit-api.<account>.workers.dev/api/mode \
  -H 'Content-Type: application/json' \
  -d '{"mode":"live","confirm":true,"iUnderstandRisk":true}'   # 400 + missing list
```
