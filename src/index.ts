import { Connection } from '@solana/web3.js';
import pLimit from 'p-limit';
import { config } from './config.js';
import { logger } from './logger.js';
import { discoverPools } from './discovery.js';
import { validatePool } from './validator.js';
import { enrichPool } from './enrichment.js';
import { decideWithClaude } from './brain.js';
import { executeSwap, executeSell, loadKeypairOrGenerate, MINTS } from './executor.js';
import { decideExit } from './exits.js';
import { fetchAlphaPrice } from './alpha.js';
import { BinanceSpot } from './alphaLive.js';
import {
  isLiveMode,
  canOpenNewBuy,
  applyClose,
  startupBanner
} from './live.js';
import { runPreflight } from './preflight.js';
import type { EnrichedPool, Position, PositionsFile, ValidatedPool } from './types.js';
import { readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

const POSITIONS_PATH = new URL('../positions.json', import.meta.url).pathname;

async function getSolPrice(): Promise<number> {
  try {
    const res = await fetch('https://api.dexscreener.com/latest/dex/tokens/So11111111111111111111111111111111111111112');
    if (!res.ok) throw new Error('Failed to fetch SOL price');
    const json: any = await res.json();
    const pairs: any[] = json?.pairs ?? [];
    // Find SOL/USDC pair with most liquidity
    const usdc = pairs.filter((p: any) => 
      p.chainId === 'solana' && 
      (p.quoteToken?.symbol === 'USDC' || p.quoteToken?.symbol === 'USDT')
    );
    usdc.sort((a: any, b: any) => (b?.liquidity?.usd ?? 0) - (a?.liquidity?.usd ?? 0));
    const price = Number(usdc[0]?.priceUsd);
    if (Number.isFinite(price) && price > 0) return price;
  } catch {}
  // Fallback: use Jupiter quote (SOL → USDC)
  return 130; // safe fallback
}

async function sleep(ms: number) {
  await new Promise((r) => setTimeout(r, ms));
}

async function readPositions(): Promise<PositionsFile> {
  try {
    const raw = await readFile(POSITIONS_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed?.positions)) return { positions: parsed.positions };
  } catch {
    // ignore
  }
  return { positions: [] };
}

async function writePositions(file: PositionsFile) {
  await writeFile(POSITIONS_PATH, JSON.stringify(file, null, 2));
}

function openPositionsCount(file: PositionsFile): number {
  return file.positions.filter((p) => p.status === 'OPEN').length;
}

function pickOutputMint(candidate: EnrichedPool): string {
  if (candidate.tokenMintA === MINTS.SOL) return candidate.tokenMintB;
  return candidate.tokenMintA;
}

function getHeldMints(file: PositionsFile): Set<string> {
  const mints = new Set<string>();
  for (const p of file.positions) {
    if (p.status === 'OPEN') mints.add(p.outputMint);
  }
  return mints;
}

async function getPositionPrice(pos: Position): Promise<number | undefined> {
  // Binance Alpha positions price via the public Alpha ticker.
  if (pos.source === 'alpha' && pos.alphaSymbol) {
    return fetchAlphaPrice(pos.alphaSymbol);
  }
  try {
    const res = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${pos.outputMint}`);
    if (!res.ok) return undefined;
    const json: any = await res.json();
    const pairs: any[] = Array.isArray(json?.pairs) ? json.pairs : [];
    const sol = pairs.filter((x: any) => x.chainId === 'solana');
    sol.sort((a: any, b: any) => (b?.liquidity?.usd ?? 0) - (a?.liquidity?.usd ?? 0));
    const px = Number(sol?.[0]?.priceUsd);
    return Number.isFinite(px) ? px : undefined;
  } catch {
    return undefined;
  }
}

async function checkPositionsAndExit(
  file: PositionsFile,
  connection: Connection,
  signer: import('@solana/web3.js').Keypair,
  spot?: BinanceSpot | null
): Promise<boolean> {
  const open = file.positions.filter((p) => p.status === 'OPEN');
  if (!open.length) return false;

  let changed = false;

  for (const pos of open) {
    if (!pos.entryPriceUsd) continue;

    const px = await getPositionPrice(pos);
    if (px === undefined) continue;

    const pnlPct = ((px - pos.entryPriceUsd) / pos.entryPriceUsd) * 100;
    logger.info({ positionId: pos.id, entry: pos.entryPriceUsd, now: px, pnlPct: pnlPct.toFixed(2) }, 'PnL update');

    // Staged exits: SL sells 100%, TP1 sells TP1_SELL_PCT, TP2 sells the rest.
    const decision = decideExit(pnlPct, pos.tp1_done ?? false, {
      stopLossPct: config.STOP_LOSS_PCT,
      tp1Pct: config.TAKE_PROFIT_PCT,
      tp1SellPct: config.TP1_SELL_PCT,
      tp2Pct: config.TP2_PCT
    });
    if (decision.kind === 'NONE') continue;

    const label = decision.kind === 'SL' ? 'STOP-LOSS' : decision.kind === 'TP1' ? 'TAKE-PROFIT 1' : 'TAKE-PROFIT 2';
    logger.warn({ positionId: pos.id, pnlPct: pnlPct.toFixed(2), exit: decision.kind, sellPct: decision.sellPct }, `🎯 ${label} triggered — selling ${decision.sellPct}%`);
    try {
      // Live Alpha positions exit on Binance Spot; everything else via Jupiter.
      if (pos.source === 'alpha' && isLiveMode(config) && spot && pos.spotSymbol) {
        const order = await spot.marketSellFraction(pos.spotSymbol, decision.sellPct / 100);
        const exitPrice = order.avgPrice > 0 ? order.avgPrice : px;
        if (decision.kind === 'TP1') {
          pos.tp1_done = true;
          applyClose(pos, exitPrice, { sellFraction: decision.sellPct / 100, closePosition: false });
          pos.notes = `${pos.notes ?? ''} | TP1 at ${pnlPct.toFixed(2)}% — sold ${decision.sellPct}% on Binance Spot (order ${order.orderId}) | realised ${pos.realizedPnlUsd ?? 0} USD`;
          logger.info({ positionId: pos.id, orderId: order.orderId }, '✅ TP1 partial sell done on Binance Spot — holding the rest for TP2');
        } else {
          applyClose(pos, exitPrice, { sellFraction: 1, closePosition: true });
          pos.notes = `${pos.notes ?? ''} | ${label} at ${pnlPct.toFixed(2)}% | Binance Spot order ${order.orderId} | pnl ${pos.pnlUsd ?? 0} USD`;
          logger.info({ positionId: pos.id, orderId: order.orderId, pnlUsd: pos.pnlUsd }, `✅ Position closed on Binance Spot (${label.toLowerCase()})`);
        }
        changed = true;
        continue;
      }

      const sell = await executeSell({
        connection,
        signer,
        tokenMint: pos.outputMint,
        slippageBps: config.SLIPPAGE_BPS,
        dryRun: config.DRY_RUN,
        pct: decision.sellPct,
        maxPriceImpactPct: isLiveMode(config) ? config.MAX_PRICE_IMPACT_PCT : undefined
      });
      if (isLiveMode(config)) {
        logger.info({ positionId: pos.id, tx: sell.signature, solscan: `https://solscan.io/tx/${sell.signature}` }, 'Live sell tx');
      }
      if (decision.kind === 'TP1') {
        pos.tp1_done = true;
        applyClose(pos, px, { sellFraction: decision.sellPct / 100, closePosition: false });
        pos.notes = `${pos.notes ?? ''} | TP1 at ${pnlPct.toFixed(2)}% — sold ${decision.sellPct}% | sell tx: ${sell.signature} | realised ${pos.realizedPnlUsd ?? 0} USD`;
        logger.info({ positionId: pos.id, sellSig: sell.signature }, '✅ TP1 partial sell done — holding the rest for TP2');
      } else {
        applyClose(pos, px, { sellFraction: 1, closePosition: true });
        pos.notes = `${pos.notes ?? ''} | ${label} at ${pnlPct.toFixed(2)}% | sell tx: ${sell.signature} | SOL received: ${Number(sell.outAmount) / 1e9} | pnl ${pos.pnlUsd ?? 0} USD`;
        logger.info({ positionId: pos.id, sellSig: sell.signature, solReceived: Number(sell.outAmount) / 1e9, pnlUsd: pos.pnlUsd }, `✅ Position closed (${label.toLowerCase()})`);
      }
      changed = true;
    } catch (e) {
      logger.error({ err: e, positionId: pos.id }, `Failed to execute ${label} sell`);
    }
  }

  return changed;
}

async function main() {
  // --preflight: run the read-only live-readiness checks and exit.
  if (process.argv.includes('--preflight')) {
    const report = await runPreflight();
    for (const c of report.checks) {
      const mark = c.status === 'ok' ? '✅' : c.status === 'fail' ? '❌' : '⚪';
      logger.info(`${mark} ${c.name}: ${c.detail}`);
    }
    logger.info(report.summary);
    process.exit(report.liveReady ? 0 : 1);
  }

  // --smoke: run N loop iterations then exit (for dry-run smoke tests).
  const smokeArg = process.argv.find((a) => a.startsWith('--smoke'));
  const smokeIterations = smokeArg ? Number(smokeArg.split('=')[1] || '2') : 0;
  let iterations = 0;

  const solPrice = await getSolPrice();
  const tradeAmountSol = config.TRADE_AMOUNT_USD / solPrice;

  const connection = new Connection(config.SOLANA_RPC_URL, 'confirmed');
  // Dry-run needs no key: a throwaway keypair is generated for signing
  // dry-run paths only. Live mode requires SOLANA_PRIVATE_KEY (config).
  const signer = loadKeypairOrGenerate(config.SOLANA_PRIVATE_KEY, config.DRY_RUN);

  // Live-mode banner (mode, public wallet only, limits — never a secret).
  // If LIVE_TRADING was requested but any condition is missing, config
  // already refused at import — this banner only ever prints a consistent state.
  logger.info(startupBanner(config, signer.publicKey.toBase58()));
  logger.info({
    rpc: config.SOLANA_RPC_URL,
    tradeAmountUsd: config.TRADE_AMOUNT_USD,
    solPrice,
    tradeAmountSol: tradeAmountSol.toFixed(6),
    dryRun: config.DRY_RUN,
    liveTrading: isLiveMode(config),
    liveAlpha: config.LIVE_ALPHA,
    exits: `SL ${config.STOP_LOSS_PCT}% / TP1 +${config.TAKE_PROFIT_PCT}% sell ${config.TP1_SELL_PCT}% / TP2 +${config.TP2_PCT}%`,
    smoke: smokeIterations || undefined
  }, 'Starting Snipe Spirit v3 (Solana + Binance Alpha)');

  logger.info({ pubkey: signer.publicKey.toBase58(), dryRun: config.DRY_RUN }, 'Wallet loaded');

  // Binance Spot client for LIVE Alpha only (keys from .env, never logged).
  const spot = isLiveMode(config) && config.LIVE_ALPHA && config.BINANCE_API_KEY && config.BINANCE_API_SECRET
    ? new BinanceSpot(config.BINANCE_API_KEY, config.BINANCE_API_SECRET)
    : null;

  const limit = pLimit(4);
  let lastBuyBlockReason = '';

  while (true) {
    try {
      const positions = await readPositions();
      // Exits ALWAYS run — even with the kill switch on, a stop-loss must
      // still be able to get you out of a position.
      const positionsChanged = await checkPositionsAndExit(positions, connection, signer, spot);
      if (positionsChanged) await writePositions(positions);

      // Buy gate: kill switch + daily loss limit, checked every iteration.
      const buyGate = canOpenNewBuy(config, positions.positions);
      if (!buyGate.ok) {
        if (buyGate.reason !== lastBuyBlockReason) {
          logger.warn({ reason: buyGate.reason }, 'Buying paused');
          lastBuyBlockReason = buyGate.reason;
        }
        iterations += 1;
        if (smokeIterations > 0 && iterations >= smokeIterations) {
          logger.info({ iterations }, 'Smoke test complete — exiting');
          return;
        }
        await sleep(config.POLL_INTERVAL_MS);
        continue;
      }
      lastBuyBlockReason = '';

      if (openPositionsCount(positions) >= config.MAX_CONCURRENT_POSITIONS) {
        logger.info('Max concurrent positions reached; waiting');
        iterations += 1;
        if (smokeIterations > 0 && iterations >= smokeIterations) {
          logger.info({ iterations }, 'Smoke test complete — exiting');
          return;
        }
        await sleep(config.POLL_INTERVAL_MS);
        continue;
      }

      const discovered = await discoverPools(20);
      logger.info({ count: discovered.length }, 'Discovered pools');

      const validated: ValidatedPool[] = [];
      for (const p of discovered) {
        const v = await validatePool(connection, p, {
          minTvlUsd: config.MIN_TVL_USD,
          minVolume24hUsd: config.MIN_VOLUME_24H_USD
        });
        if (v) validated.push(v);
      }

      logger.info({ count: validated.length }, 'Validated pools');

      const enriched = await Promise.all(
        validated.slice(0, 10).map((p) => limit(() => enrichPool(p)))
      );

      for (const candidate of enriched) {
        if (openPositionsCount(positions) >= config.MAX_CONCURRENT_POSITIONS) break;

        logger.info({ summary: candidate.summary }, 'Candidate');

        let decision;
        try {
          decision = await decideWithClaude({
            openRouterApiKey: config.OPENROUTER_API_KEY,
            model: config.OPENROUTER_MODEL,
            candidate
          });
        } catch (e) {
          logger.warn({ err: e }, 'AI decision failed; skipping candidate');
          continue;
        }

        logger.info({ decision }, 'AI decision');
        if (decision.action !== 'ENTER' || decision.confidence < 0.6) continue;

        const outputMint = pickOutputMint(candidate);
        const heldMints = getHeldMints(positions);

        if (heldMints.has(outputMint)) {
          logger.info({ mint: outputMint, symbol: candidate.symbolA }, 'Skipping — already holding this token');
          continue;
        }

        // LIVE Alpha: buy on Binance Spot (gated: LIVE_TRADING + LIVE_ALPHA
        // + Binance keys, enforced in config.ts). Paper Alpha and all
        // Solana trades go through Jupiter below.
        if (candidate.source === 'alpha') {
          if (!isLiveMode(config)) {
            // Paper Alpha: record the position, no chain call (Jupiter
            // dry-run path returns immediately — see executeSwap).
          } else if (spot) {
            try {
              const spotSymbol = await spot.resolveSpotSymbol(candidate.symbolA ?? '');
              if (!spotSymbol) continue; // not spot-listed — honest skip, no guess
              const entryPrice = candidate.dex?.priceUsd ?? (await fetchAlphaPrice(candidate.symbolA ?? ''));
              const order = await spot.marketBuyQuote(spotSymbol, config.TRADE_AMOUNT_USD);
              const pos: Position = {
                id: randomUUID(),
                openedAt: Date.now(),
                inputMint: 'USDT',
                outputMint: `alpha:${candidate.symbolA ?? ''}`,
                entrySignature: `BINANCE:${order.orderId}`,
                entryPriceUsd: order.avgPrice > 0 ? order.avgPrice : entryPrice,
                amountInLamports: '0',
                estimatedOutAmount: String(order.executedQty),
                amountUsd: config.TRADE_AMOUNT_USD,
                status: 'OPEN',
                tp1_done: false,
                source: 'alpha',
                alphaSymbol: candidate.symbolA,
                spotSymbol,
                baseQty: order.executedQty,
                notes: `AI: ${decision.reasoning} | Binance Spot buy order ${order.orderId}`
              };
              positions.positions.push(pos);
              await writePositions(positions);
              logger.info({ position: pos, orderId: order.orderId }, 'Live Alpha position opened on Binance Spot');
            } catch (e) {
              logger.error({ err: e, symbol: candidate.symbolA }, 'Live Alpha buy failed — no position recorded');
            }
            continue;
          } else {
            logger.warn({ symbol: candidate.symbolA }, 'Live Alpha trading needs LIVE_ALPHA=true + Binance keys — skipping (paper only until configured)');
            continue;
          }
        }

        try {
          const swap = await executeSwap({
            connection,
            signer,
            outputMint,
            amountSol: tradeAmountSol,
            slippageBps: config.SLIPPAGE_BPS,
            dryRun: config.DRY_RUN,
            maxPriceImpactPct: isLiveMode(config) ? config.MAX_PRICE_IMPACT_PCT : undefined
          });
          if (isLiveMode(config)) {
            logger.info({ tx: swap.signature, solscan: `https://solscan.io/tx/${swap.signature}` }, 'Live buy tx');
          }

          const pos: Position = {
            id: randomUUID(),
            openedAt: Date.now(),
            poolAddress: candidate.poolAddress,
            inputMint: swap.inputMint,
            outputMint: swap.outputMint,
            entrySignature: swap.signature,
            entryPriceUsd: candidate.dex?.priceUsd,
            amountInLamports: swap.inAmountLamports.toString(),
            estimatedOutAmount: swap.outAmount.toString(),
            amountUsd: config.TRADE_AMOUNT_USD,
            status: 'OPEN',
            tp1_done: false,
            source: candidate.source === 'alpha' ? 'alpha' : 'solana',
            alphaSymbol: candidate.source === 'alpha' ? candidate.symbolA : undefined,
            notes: `AI: ${decision.reasoning}`
          };

          positions.positions.push(pos);
          await writePositions(positions);

          logger.info({ position: pos }, 'Position opened');
        } catch (e) {
          logger.error({ err: e }, 'Swap failed');
        }
      }
    } catch (e) {
      logger.error({ err: e }, 'Main loop error');
    }

    iterations += 1;
    if (smokeIterations > 0 && iterations >= smokeIterations) {
      logger.info({ iterations }, 'Smoke test complete — exiting');
      return;
    }
    await sleep(config.POLL_INTERVAL_MS);
  }
}

main().catch((e) => {
  logger.fatal({ err: e }, 'Fatal error');
  process.exit(1);
});
