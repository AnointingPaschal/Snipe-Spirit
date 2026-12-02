// Unit-level check for the exit-price guard + bonding-curve math (pricing.ts).
// Run:  node test-pricing.mjs        (Node 24 type-strips the .ts import)
// Exit code 0 = all checks pass. No network, no Worker, no D1.
import { PRICE_GUARD_MAX_RATIO, checkExitPrice, curvePriceUsd, supplyToTokens } from './src/pricing.ts';

let pass = 0;
let fail = 0;
function check(name, cond, detail = '') {
  if (cond) {
    pass++;
    console.log(`PASS  ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    fail++;
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}
const approx = (a, b, pct = 1) => Math.abs(a - b) / b <= pct / 100;

// --- The yellbag case: entry $2.416e-12, exit $1.062e-06 (~439,000×) ---
const yell = checkExitPrice(2.4161152272808682e-12, 1.062e-6);
check('yellbag 439,000× exit is REJECTED', yell.ok === false, `ratio=${yell.ratio?.toFixed(0)}×, reason="${yell.reason}"`);
check('guard threshold is 100×', PRICE_GUARD_MAX_RATIO === 100);

// --- Normal staged exits still execute ---
check('TP1 (2×) executes', checkExitPrice(0.0000021665, 0.000004333).ok === true);
check('TP2 (4×) executes', checkExitPrice(0.0000021665, 0.000008666).ok === true);
check('SL (0.8×) executes', checkExitPrice(0.0000021665, 0.0000017332).ok === true);
check('small gain (1.1×) executes', checkExitPrice(2.3, 2.53).ok === true);
check('small loss (0.5×) executes', checkExitPrice(2.3, 1.15).ok === true);

// --- Guard boundaries (inclusive) ---
check('exactly 100× executes', checkExitPrice(1, 100).ok === true);
check('100.01× is rejected', checkExitPrice(1, 100.01).ok === false);
check('exactly 0.01× executes', checkExitPrice(1, 0.01).ok === true);
check('0.009× is rejected', checkExitPrice(1, 0.009).ok === false);

// --- Invalid prices never execute ---
check('exit price 0 rejected', checkExitPrice(1, 0).ok === false);
check('exit price NaN rejected', checkExitPrice(1, NaN).ok === false);
check('exit price negative rejected', checkExitPrice(1, -5).ok === false);
check('exit price Infinity rejected', checkExitPrice(1, Infinity).ok === false);
check('entry price 0 rejected', checkExitPrice(0, 1).ok === false);

// --- Bonding-curve math vs DexScreener (live reserves, 2026-12-02) ---
// JOKEBEAR: curve $2.0247e-06 vs DexScreener $2.023e-06.
const joke = curvePriceUsd(30017875480n, 1072361036972502n, 72.33);
check('JOKEBEAR curve price ≈ DexScreener', joke !== null && approx(joke, 2.023e-6), `curve=$${joke}`);
// yellbag now: curve $1.586e-07 vs DexScreener $1.585e-07.
const yb = curvePriceUsd(2000594982n, 912284854077993n, 72.33);
check('yellbag curve price ≈ DexScreener', yb !== null && approx(yb, 1.585e-7), `curve=$${yb}`);
check('zero SOL reserves → null', curvePriceUsd(0n, 1072361036972502n, 72.33) === null);
check('zero token reserves → null', curvePriceUsd(30017875480n, 0n, 72.33) === null);
check('zero SOL price → null', curvePriceUsd(30017875480n, 1072361036972502n, 0) === null);

// --- Supply normalisation (the entry-side units bug) ---
check('raw supply 1e15 → 1e9 tokens', supplyToTokens(1e15) === 1e9);
check('token supply 1e9 passes through', supplyToTokens(1e9) === 1e9);
check('zero supply → 0', supplyToTokens(0) === 0);
// Nina: mc $2,705.72 — raw division gave $2.7e-12 (garbage), normalised $2.7e-06 (sane).
const ninaRaw = 2705.7231290666987 / 1e15;
const ninaFixed = 2705.7231290666987 / supplyToTokens(1e15);
check('Nina fallback price is sane after normalisation', ninaFixed > 1e-6 && ninaFixed < 1e-5, `raw=$${ninaRaw} fixed=$${ninaFixed}`);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
