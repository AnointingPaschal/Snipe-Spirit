/**
 * Snipe Spirit v3 live-readiness tests (`npm test` — runs after `npm run build`).
 * Plain node, no test framework. Imports the compiled dist/ output.
 *
 * Covers:
 *  - Staged-exit maths (14 cases, same as v2)
 *  - Binance HMAC-SHA256 against RFC 4231 test vector 1
 *  - Alpha -> Spot symbol mapping (listed / unlisted / unmappable)
 *  - LOT_SIZE floor-to-step
 *  - Live config gate (checkLiveConfig)
 *  - Daily-loss buy block + kill switch (canOpenNewBuy)
 *  - P&L recording (applyClose)
 *  - Price-impact guard + SOL balance guard (incl. mocked-quote abort)
 *  - Preflight with NO keys (subprocess): reports not-configured, exit != 0, no crash
 *  - Live-start refusal (subprocess): LIVE_TRADING without risk ack exits non-zero
 *  - Dry-run smoke is covered separately by `npm start -- --smoke=2`
 *
 * No real money, no real orders, no keys: subprocesses run with keys scrubbed.
 */
import { spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { decideExit } from '../dist/exits.js';
import { buildSignature, toSpotSymbol, mapAlphaToSpot, floorToStep } from '../dist/alphaLive.js';
import { checkLiveConfig, canOpenNewBuy, dailyLossUsd, applyClose, checkPriceImpact, hasEnoughSol } from '../dist/live.js';
import { executeSwap } from '../dist/executor.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
  try {
    const result = fn();
    if (result && typeof result.then === 'function') {
      return result.then(
        () => { passed += 1; console.log(`  ✅ ${name}`); },
        (e) => { failed += 1; failures.push(name); console.log(`  ❌ ${name}: ${e?.message ?? e}`); }
      );
    }
    passed += 1;
    console.log(`  ✅ ${name}`);
  } catch (e) {
    failed += 1;
    failures.push(name);
    console.log(`  ❌ ${name}: ${e?.message ?? e}`);
  }
  return Promise.resolve();
}

function eq(actual, expected, label = '') {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${label} expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function throws(fn, contains, label = '') {
  let threw = null;
  try { fn(); } catch (e) { threw = e; }
  if (!threw) throw new Error(`${label} expected a throw, got none`);
  if (contains && !String(threw.message).includes(contains)) {
    throw new Error(`${label} expected error containing "${contains}", got "${threw.message}"`);
  }
}

const EXIT_CFG = { stopLossPct: -20, tp1Pct: 100, tp1SellPct: 50, tp2Pct: 300 };

async function main() {
  console.log('— staged exits (14 cases) —');
  const exitCases = [
    [0, false, 'NONE'], [50, false, 'NONE'], [99.9, false, 'NONE'], [-19.9, false, 'NONE'],
    [100, false, 'TP1'], [150, false, 'TP1'],
    [150, true, 'NONE'], // TP1 never re-fires
    [300, false, 'TP2'], [500, false, 'TP2'],
    [350, true, 'TP2'], // TP2 after TP1
    [-20, false, 'SL'], [-50, false, 'SL'],
    [-25, true, 'SL'], // SL wins even after TP1
    [NaN, false, 'NONE']
  ];
  for (const [pnl, done, kind] of exitCases) {
    await test(`exit pnl=${pnl} tp1Done=${done} -> ${kind}`, () => {
      eq(decideExit(pnl, done, EXIT_CFG).kind, kind);
    });
  }
  await test('exit TP1 sells 50%', () => eq(decideExit(100, false, EXIT_CFG).sellPct, 50));

  console.log('— Binance HMAC (RFC 4231 test case 1) —');
  await test('HMAC-SHA256 known vector', () => {
    const key = Buffer.alloc(20, 0x0b);
    const expected = 'b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7';
    eq(buildSignature('Hi There', key.toString('latin1')), expected);
    // sanity: matches node crypto directly
    eq(createHmac('sha256', key).update('Hi There').digest('hex'), expected);
  });

  console.log('— Alpha symbol mapping —');
  await test('base symbol -> spot symbol', () => eq(toSpotSymbol('SHARE'), 'SHAREUSDT'));
  await test('lowercase base symbol', () => eq(toSpotSymbol('clear'), 'CLEARUSDT'));
  await test('ticker-style ALPHA_118USDT is unmappable (null, never a guess)', () => eq(toSpotSymbol('ALPHA_118USDT'), null));
  await test('listed token maps', () => eq(mapAlphaToSpot('SHARE', new Set(['SHAREUSDT', 'BTCUSDT'])), 'SHAREUSDT'));
  await test('unlisted token maps to null', () => eq(mapAlphaToSpot('WARD', new Set(['SHAREUSDT'])), null));

  console.log('— LOT_SIZE floor-to-step —');
  await test('floor 1.234 @ 0.1 -> 1.2', () => eq(floorToStep(1.234, 0.1), 1.2));
  await test('floor 0.299 @ 0.001 -> 0.299', () => eq(floorToStep(0.299, 0.001), 0.299));
  await test('floor 0.05 @ 0.1 -> 0 (below step)', () => eq(floorToStep(0.05, 0.1), 0));
  await test('floor 5 @ 1 -> 5', () => eq(floorToStep(5, 1), 5));

  console.log('— live config gate —');
  const baseCfg = {
    DRY_RUN: false, LIVE_TRADING: true, LIVE_I_UNDERSTAND_RISK: 'YES', LIVE_ALPHA: false,
    TRADE_AMOUNT_USD: 5, LIVE_MAX_TRADE_USD: 5, LIVE_DAILY_LOSS_USD: 20, DAILY_LOSS_LIMIT_USD: 200,
    MAX_PRICE_IMPACT_PCT: 5, LIVE_KILL_SWITCH: '0',
    SOLANA_PRIVATE_KEY: 'x'.repeat(44), BINANCE_API_KEY: '', BINANCE_API_SECRET: ''
  };
  await test('valid live config passes', () => eq(checkLiveConfig(baseCfg), []));
  await test('paper mode passes (no live checks)', () => eq(checkLiveConfig({ ...baseCfg, LIVE_TRADING: false, DRY_RUN: true }), []));
  await test('missing risk ack is refused', () => {
    const p = checkLiveConfig({ ...baseCfg, LIVE_I_UNDERSTAND_RISK: '' });
    if (!p.some((s) => s.includes('LIVE_I_UNDERSTAND_RISK'))) throw new Error('no risk-ack refusal: ' + p.join(' | '));
  });
  await test('DRY_RUN still true with LIVE_TRADING is refused', () => {
    const p = checkLiveConfig({ ...baseCfg, DRY_RUN: true });
    if (!p.some((s) => s.includes('DRY_RUN'))) throw new Error('no DRY_RUN refusal');
  });
  await test('trade above live cap is refused', () => {
    const p = checkLiveConfig({ ...baseCfg, TRADE_AMOUNT_USD: 50 });
    if (!p.some((s) => s.includes('LIVE_MAX_TRADE_USD'))) throw new Error('no cap refusal');
  });
  await test('live Alpha without Binance keys is refused', () => {
    const p = checkLiveConfig({ ...baseCfg, LIVE_ALPHA: true });
    if (!p.some((s) => s.includes('BINANCE_API_KEY'))) throw new Error('no Binance refusal');
  });

  console.log('— daily loss + kill switch —');
  const closedToday = (pnl) => ({
    id: 'x', openedAt: Date.now() - 3600e3, inputMint: 'SOL', outputMint: 'abc',
    amountInLamports: '0', estimatedOutAmount: '0', status: 'CLOSED',
    pnlUsd: pnl, closedAt: Date.now()
  });
  await test('daily loss sums closed losses today', () => eq(dailyLossUsd([closedToday(-15), closedToday(-10), closedToday(30)]), 25));
  await test('buy blocked at daily loss limit (live $20)', () => {
    const r = canOpenNewBuy({ ...baseCfg }, [closedToday(-25)]);
    if (r.ok) throw new Error('buy should be blocked');
  });
  await test('buy allowed under daily loss limit', () => {
    const r = canOpenNewBuy({ ...baseCfg }, [closedToday(-10)]);
    if (!r.ok) throw new Error('buy should be allowed: ' + r.reason);
  });
  await test('kill switch env blocks buys', () => {
    const r = canOpenNewBuy({ ...baseCfg, LIVE_KILL_SWITCH: '1' }, []);
    if (r.ok) throw new Error('kill switch should block buys');
    if (!r.reason.includes('Kill switch')) throw new Error('wrong reason: ' + r.reason);
  });

  console.log('— P&L recording —');
  await test('TP1 partial then close accumulates P&L', () => {
    const pos = {
      id: 'p1', openedAt: Date.now(), inputMint: 'SOL', outputMint: 'abc',
      amountInLamports: '0', estimatedOutAmount: '0', status: 'OPEN',
      entryPriceUsd: 1, amountUsd: 10
    };
    applyClose(pos, 2, { sellFraction: 0.5, closePosition: false });
    eq(pos.realizedPnlUsd, 5);
    eq(pos.status, 'OPEN');
    applyClose(pos, 0.5, { sellFraction: 1, closePosition: true });
    eq(pos.pnlUsd, 0); // +5 realised, -5 on the rest
    eq(pos.status, 'CLOSED');
    eq(pos.exitPriceUsd, 0.5);
  });

  console.log('— price impact + SOL balance guards —');
  await test('impact above cap refuses', () => {
    if (!checkPriceImpact({ priceImpactPct: 9 }, 5).includes('exceeds')) throw new Error('should refuse');
  });
  await test('impact under cap passes', () => eq(checkPriceImpact({ priceImpactPct: 2 }, 5), ''));
  await test('missing impact data passes (slippage guard handles it)', () => eq(checkPriceImpact({}, 5), ''));
  await test('SOL balance: 10 SOL covers $1 + buffer', () => eq(hasEnoughSol(10e9, 1), true));
  await test('SOL balance: 0.5 SOL does not cover $1 + buffer', () => eq(hasEnoughSol(0.5e9, 1), false));

  await test('mocked quote: impact 9% aborts before any swap tx', async () => {
    const fakeConn = { getBalance: async () => 10e9 };
    const fakeSigner = { publicKey: { toBase58: () => 'DYw8jCTfwHNRJhhmFcbXvVDTqWMEVFBX6ZKUmG5CNSKK' } };
    let swapCalled = false;
    try {
      await executeSwap({
        connection: fakeConn, signer: fakeSigner, outputMint: 'abc', amountSol: 0.01,
        slippageBps: 300, dryRun: false, maxPriceImpactPct: 5,
        quoteFn: async () => ({ outAmount: '100', priceImpactPct: 9 }),
        swapTxFn: async () => { swapCalled = true; return { swapTransaction: '' }; }
      });
      throw new Error('swap should have been aborted');
    } catch (e) {
      if (!String(e.message).includes('price impact')) throw new Error('wrong abort: ' + e.message);
    }
    if (swapCalled) throw new Error('swap tx was built despite the abort');
  });
  await test('mocked quote: impact 1% passes the guard (reaches swap tx)', async () => {
    const fakeConn = { getBalance: async () => 10e9 };
    const fakeSigner = { publicKey: { toBase58: () => 'DYw8jCTfwHNRJhhmFcbXvVDTqWMEVFBX6ZKUmG5CNSKK' } };
    try {
      await executeSwap({
        connection: fakeConn, signer: fakeSigner, outputMint: 'abc', amountSol: 0.01,
        slippageBps: 300, dryRun: false, maxPriceImpactPct: 5,
        quoteFn: async () => ({ outAmount: '100', priceImpactPct: 1 }),
        swapTxFn: async () => ({ swapTransaction: Buffer.from('not-a-real-tx').toString('base64') })
      });
      throw new Error('expected a deserialize error after passing the guard');
    } catch (e) {
      if (String(e.message).includes('price impact')) throw new Error('guard wrongly blocked a 1% quote');
    }
  });

  console.log('— subprocess: preflight with NO keys —');
  await test('preflight reports not-configured, exits non-zero, no crash', () => {
    const env = { ...process.env };
    for (const k of ['SOLANA_PRIVATE_KEY', 'BINANCE_API_KEY', 'BINANCE_API_SECRET', 'LIVE_TRADING', 'LIVE_I_UNDERSTAND_RISK']) delete env[k];
    env.DRY_RUN = 'true';
    const r = spawnSync(process.execPath, [join(ROOT, 'dist', 'preflight.js')], { env, encoding: 'utf8', timeout: 90000 });
    const out = (r.stdout ?? '') + (r.stderr ?? '');
    if (r.status === 0) throw new Error('preflight should exit non-zero with no keys configured');
    if (r.status === null) throw new Error('preflight timed out or crashed');
    if (!out.includes('Solana wallet') || !out.includes('Binance account')) throw new Error('preflight did not report key checks');
    if (!/not-configured|not configured/i.test(out)) throw new Error('preflight did not say not-configured');
    if (/placed an order|sendTransaction/i.test(out)) throw new Error('preflight must never trade');
  });

  console.log('— subprocess: live-start refusal —');
  await test('LIVE_TRADING without risk ack refuses to start', () => {
    const env = { ...process.env, DRY_RUN: 'false', LIVE_TRADING: 'true', LIVE_I_UNDERSTAND_RISK: '' };
    delete env.SOLANA_PRIVATE_KEY;
    const r = spawnSync(process.execPath, [join(ROOT, 'dist', 'index.js')], { env, encoding: 'utf8', timeout: 30000 });
    const out = (r.stdout ?? '') + (r.stderr ?? '');
    if (r.status === 0) throw new Error('bot should refuse to start live without risk ack');
    if (!/LIVE_I_UNDERSTAND_RISK/.test(out)) throw new Error('refusal did not name the missing ack. Output: ' + out.slice(0, 500));
  });

  console.log(`\n${passed} passed, ${failed} failed${failed ? ` — ${failures.join(', ')}` : ''}`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error('Test runner crashed:', e);
  process.exit(1);
});
