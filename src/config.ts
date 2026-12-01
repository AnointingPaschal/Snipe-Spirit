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

    // Binance Alpha live trading is NOT implemented (paper only).
    // When it is, these env vars (never in chat/code) will gate it.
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
  BINANCE_API_KEY: process.env.BINANCE_API_KEY,
  BINANCE_API_SECRET: process.env.BINANCE_API_SECRET,
  POLL_INTERVAL_MS: process.env.POLL_INTERVAL_MS
});
