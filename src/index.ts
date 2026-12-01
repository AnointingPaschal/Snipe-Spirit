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
  signer: import('@solana/web3.js').Keypair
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
      const sell = await executeSell({
        connection,
        signer,
        tokenMint: pos.outputMint,
        slippageBps: config.SLIPPAGE_BPS,
        dryRun: config.DRY_RUN,
        pct: decision.sellPct
      });
      if (decision.kind === 'TP1') {
        pos.tp1_done = true;
        pos.notes = `${pos.notes ?? ''} | TP1 at ${pnlPct.toFixed(2)}% — sold ${decision.sellPct}% | sell tx: ${sell.signature}`;
        logger.info({ positionId: pos.id, sellSig: sell.signature }, '✅ TP1 partial sell done — holding the rest for TP2');
      } else {
        pos.status = 'CLOSED';
        pos.notes = `${pos.notes ?? ''} | ${label} at ${pnlPct.toFixed(2)}% | sell tx: ${sell.signature} | SOL received: ${Number(sell.outAmount) / 1e9}`;
        logger.info({ positionId: pos.id, sellSig: sell.signature, solReceived: Number(sell.outAmount) / 1e9 }, `✅ Position closed (${label.toLowerCase()})`);
      }
      changed = true;
    } catch (e) {
      logger.error({ err: e, positionId: pos.id }, `Failed to execute ${label} sell`);
    }
  }

  return changed;
}

async function main() {
  // --smoke: run N loop iterations then exit (for dry-run smoke tests).
  const smokeArg = process.argv.find((a) => a.startsWith('--smoke'));
  const smokeIterations = smokeArg ? Number(smokeArg.split('=')[1] || '2') : 0;
  let iterations = 0;

  const solPrice = await getSolPrice();
  const tradeAmountSol = config.TRADE_AMOUNT_USD / solPrice;

  logger.info({
    rpc: config.SOLANA_RPC_URL,
    tradeAmountUsd: config.TRADE_AMOUNT_USD,
    solPrice,
    tradeAmountSol: tradeAmountSol.toFixed(6),
    dryRun: config.DRY_RUN,
    exits: `SL ${config.STOP_LOSS_PCT}% / TP1 +${config.TAKE_PROFIT_PCT}% sell ${config.TP1_SELL_PCT}% / TP2 +${config.TP2_PCT}%`,
    smoke: smokeIterations || undefined
  }, 'Starting Snipe Spirit v2 (Solana + Binance Alpha paper)');

  const connection = new Connection(config.SOLANA_RPC_URL, 'confirmed');
  // Dry-run needs no key: a throwaway keypair is generated for signing
  // dry-run paths only. Live mode requires SOLANA_PRIVATE_KEY (config).
  const signer = loadKeypairOrGenerate(config.SOLANA_PRIVATE_KEY, config.DRY_RUN);

  logger.info({ pubkey: signer.publicKey.toBase58(), dryRun: config.DRY_RUN }, 'Wallet loaded');

  const limit = pLimit(4);

  while (true) {
    try {
      const positions = await readPositions();
      const positionsChanged = await checkPositionsAndExit(positions, connection, signer);
      if (positionsChanged) await writePositions(positions);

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

        // ALPHA_LIVE_GATE: live Binance Alpha trading is NOT implemented.
        // Alpha candidates are paper-traded only (DRY_RUN). Refuse live.
        if (candidate.source === 'alpha' && !config.DRY_RUN) {
          logger.warn({ symbol: candidate.symbolA }, 'Live Alpha trading is not implemented — skipping (paper only until Binance API keys are configured)');
          continue;
        }

        try {
          const swap = await executeSwap({
            connection,
            signer,
            outputMint,
            amountSol: tradeAmountSol,
            slippageBps: config.SLIPPAGE_BPS,
            dryRun: config.DRY_RUN
          });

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
