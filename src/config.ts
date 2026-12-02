import 'dotenv/config';
import { z } from 'zod';

const envSchema = z
  .object({
    SOLANA_RPC_URL: z.string().default('https://api.mainnet-beta.solana.com'),
    // Optional in dry-run (paper trading needs no key — a throwaway keypair
    // is generated for signing dry-run paths only, never for live sends).
    // REQUIRED when DRY_RUN=false — enforced by the superRefine below.
    SOLANA_PRIVATE_KEY: z.string().optional().default(''),

    // OpenRouter is now OPTIONAL — built-in brain works without it
    OPENROUTER_API_KEY: z.string().optional().default(''),
    OPENROUTER_MODEL: z.string().default('anthropic/claude-3.5-sonnet'),

    TRADE_AMOUNT_USD: z.coerce.number().positive().default(1),
    MAX_CONCURRENT_POSITIONS: z.coerce.number().int().positive().default(3),
    MIN_TVL_USD: z.coerce.number().nonnegative().default(5000),
    MIN_VOLUME_24H_USD: z.coerce.number().nonnegative().default(10000),
    SLIPPAGE_BPS: z.coerce.number().int().min(1).max(5000).default(300),
    DRY_RUN: z
      .string()
      .optional()
      .transform((v) => (v ?? 'true').toLowerCase() === 'true'),

    // Staged exits (v2): SL sells 100%, TP1 sells TP1_SELL_PCT, TP2 sells the rest.
    STOP_LOSS_PCT: z.coerce.number().default(-20),
    TAKE_PROFIT_PCT: z.coerce.number().default(100),
    TP1_SELL_PCT: z.coerce.number().min(1).max(100).default(50),
    TP2_PCT: z.coerce.number().default(300),

    // Dev fee applied by server.cjs on manual buys/sells (basis points).
    // Default 100 = the historical 1%. Set 0 to disable.
    DEV_FEE_BPS: z.coerce.number().int().min(0).max(1000).default(100),

    // ---- Live-trading safety (v3) ----
    // Live mode is OPT-IN and explicit: LIVE_TRADING=true AND DRY_RUN=false
    // AND LIVE_I_UNDERSTAND_RISK=YES. Anything else is paper. If live is
    // requested but any condition is missing, startup REFUSES (see
    // superRefine below) — it never silently falls back to paper.
    LIVE_TRADING: z
      .string()
      .optional()
      .transform((v) => (v ?? 'false').toLowerCase() === 'true'),
    LIVE_I_UNDERSTAND_RISK: z.string().optional().default(''),
    // Live Binance Alpha (spot). Requires LIVE_TRADING + Binance keys.
    LIVE_ALPHA: z
      .string()
      .optional()
      .transform((v) => (v ?? 'false').toLowerCase() === 'true'),
    // Hard cap on TRADE_AMOUNT_USD in live mode — refuse bigger trades
    // unless the user raises this cap deliberately.
    LIVE_MAX_TRADE_USD: z.coerce.number().positive().default(5),
    // Stop opening new positions for the day once realised loss hits this.
    LIVE_DAILY_LOSS_USD: z.coerce.number().nonnegative().default(20),
    // Paper-mode daily loss limit (same idea, paper money).
    DAILY_LOSS_LIMIT_USD: z.coerce.number().nonnegative().default(200),
    // Abort a live Jupiter swap whose quote price impact exceeds this %.
    MAX_PRICE_IMPACT_PCT: z.coerce.number().positive().default(5),
    // Kill switch: 1 = paused (buying only; SL/TP exits still run).
    LIVE_KILL_SWITCH: z.string().optional().default('0'),

    // Binance Spot live trading (Alpha). Keys live ONLY in .env, never
    // in chat or code. Spot trading only — withdrawals must be OFF.
    BINANCE_API_KEY: z.string().optional().default(''),
    BINANCE_API_SECRET: z.string().optional().default(''),

    POLL_INTERVAL_MS: z.coerce.number().int().positive().default(15000)
  })
  .superRefine((cfg, ctx) => {
    if (!cfg.DRY_RUN && !cfg.SOLANA_PRIVATE_KEY) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['SOLANA_PRIVATE_KEY'],
        message: 'SOLANA_PRIVATE_KEY is required when DRY_RUN=false (live trading). Set DRY_RUN=true to paper trade without a key.'
      });
    }
    // Live-mode gate: refuse to start live unless every condition holds.
    // This runs at startup (config parse) — the bot exits with this message
    // instead of silently paper-trading or silently going live.
    if (cfg.LIVE_TRADING) {
      if (cfg.DRY_RUN) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['LIVE_TRADING'],
          message: 'LIVE_TRADING=true but DRY_RUN is not false — set DRY_RUN=false to go live. Refusing to start (never silently paper).'
        });
      }
      if (cfg.LIVE_I_UNDERSTAND_RISK !== 'YES') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['LIVE_I_UNDERSTAND_RISK'],
          message: 'LIVE_I_UNDERSTAND_RISK must be exactly YES to go live. Refusing to start.'
        });
      }
      if (cfg.TRADE_AMOUNT_USD > cfg.LIVE_MAX_TRADE_USD) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['TRADE_AMOUNT_USD'],
          message: `TRADE_AMOUNT_USD ($${cfg.TRADE_AMOUNT_USD}) exceeds the live hard cap LIVE_MAX_TRADE_USD ($${cfg.LIVE_MAX_TRADE_USD}). Raise LIVE_MAX_TRADE_USD deliberately to go bigger.`
        });
      }
      if (cfg.LIVE_ALPHA && (!cfg.BINANCE_API_KEY || !cfg.BINANCE_API_SECRET)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['BINANCE_API_KEY'],
          message: 'LIVE_ALPHA=true but BINANCE_API_KEY / BINANCE_API_SECRET are not set. Refusing to start.'
        });
      }
    }
    if (cfg.TP2_PCT <= cfg.TAKE_PROFIT_PCT) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['TP2_PCT'],
        message: 'TP2_PCT must be greater than TAKE_PROFIT_PCT (TP1).'
      });
    }
  });

export type AppConfig = z.infer<typeof envSchema>;

export const config: AppConfig = envSchema.parse({
  SOLANA_RPC_URL: process.env.SOLANA_RPC_URL,
  SOLANA_PRIVATE_KEY: process.env.SOLANA_PRIVATE_KEY,
  OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
  OPENROUTER_MODEL: process.env.OPENROUTER_MODEL,
  TRADE_AMOUNT_USD: process.env.TRADE_AMOUNT_USD,
  MAX_CONCURRENT_POSITIONS: process.env.MAX_CONCURRENT_POSITIONS,
  MIN_TVL_USD: process.env.MIN_TVL_USD,
  MIN_VOLUME_24H_USD: process.env.MIN_VOLUME_24H_USD,
  SLIPPAGE_BPS: process.env.SLIPPAGE_BPS,
  DRY_RUN: process.env.DRY_RUN,
  STOP_LOSS_PCT: process.env.STOP_LOSS_PCT,
  TAKE_PROFIT_PCT: process.env.TAKE_PROFIT_PCT,
  TP1_SELL_PCT: process.env.TP1_SELL_PCT,
  TP2_PCT: process.env.TP2_PCT,
  DEV_FEE_BPS: process.env.DEV_FEE_BPS,
  LIVE_TRADING: process.env.LIVE_TRADING,
  LIVE_I_UNDERSTAND_RISK: process.env.LIVE_I_UNDERSTAND_RISK,
  LIVE_ALPHA: process.env.LIVE_ALPHA,
  LIVE_MAX_TRADE_USD: process.env.LIVE_MAX_TRADE_USD,
  LIVE_DAILY_LOSS_USD: process.env.LIVE_DAILY_LOSS_USD,
  DAILY_LOSS_LIMIT_USD: process.env.DAILY_LOSS_LIMIT_USD,
  MAX_PRICE_IMPACT_PCT: process.env.MAX_PRICE_IMPACT_PCT,
  LIVE_KILL_SWITCH: process.env.LIVE_KILL_SWITCH,
  BINANCE_API_KEY: process.env.BINANCE_API_KEY,
  BINANCE_API_SECRET: process.env.BINANCE_API_SECRET,
  POLL_INTERVAL_MS: process.env.POLL_INTERVAL_MS
});
