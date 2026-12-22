// Python(gold_core.run_backtest) ↔ JS(public/engine.js runBacktest) 결과 일치 검증
// 실행: node tests/test_engine_parity.mjs
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { runBacktest, STRATEGY_IDS, DEFAULT_RISK_RULES } from '../public/engine.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const collect = JSON.parse(readFileSync(join(root, 'data/latest/collect_report.json'), 'utf8'));
const pyReport = JSON.parse(readFileSync(join(root, 'data/latest/backtest_report.json'), 'utf8'));

const days = collect.history.map((h) => ({ date: h.trade_date, price: h.gold_krw, quant_score: h.quant_score, vol20_pct: h.vol20_pct }));
const p = pyReport.params;
const js = runBacktest(days, {
  initial_capital: p.initial_capital,
  fee_guard_margin_pct: p.fee_guard_margin_pct,
  take_profit_pct: p.take_profit_pct,
  stop_loss_pct: p.stop_loss_pct,
  slippage_enabled: p.slippage_enabled,
  slippage_pct: p.slippage_pct,
  slippage_min_krw: p.slippage_min_krw,
  rules: DEFAULT_RISK_RULES,
});

let failures = 0;
const keys = ['final_value', 'net_profit_krw', 'return_pct', 'total_fees_krw', 'trade_count', 'win_rate_pct', 'mdd_pct', 'alpha_pct', 'final_grams'];
for (const sid of STRATEGY_IDS) {
  const a = pyReport.results[sid], b = js.results[sid];
  for (const k of keys) {
    if (a[k] !== b[k]) { failures += 1; console.error(`METRIC MISMATCH ${sid}.${k}: py=${a[k]} js=${b[k]}`); }
  }
  const ta = pyReport.trades[sid], tb = js.trades[sid];
  if (ta.length !== tb.length) { failures += 1; console.error(`TRADE COUNT MISMATCH ${sid}: py=${ta.length} js=${tb.length}`); }
  for (let i = 0; i < Math.min(ta.length, tb.length); i += 1) {
    for (const k of ['date', 'side', 'grams', 'ref_price', 'fill_price', 'slippage_krw', 'gross_krw', 'fee_krw', 'net_krw', 'realized_pnl_krw', 'cash_after', 'grams_after', 'reason']) {
      if ((ta[i][k] ?? null) !== (tb[i][k] ?? null)) {
        failures += 1;
        console.error(`TRADE MISMATCH ${sid}[${i}].${k}: py=${ta[i][k]} js=${tb[i][k]} (${ta[i].date} ${ta[i].side})`);
      }
    }
  }
  // equity curve
  const ea = pyReport.equity_curves[sid], eb = js.equity_curves[sid];
  if (ea.length !== eb.length) { failures += 1; console.error(`EQ LEN MISMATCH ${sid}`); }
  for (let i = 0; i < Math.min(ea.length, eb.length); i += 1) {
    if (ea[i].date !== eb[i].date || ea[i].equity !== eb[i].equity) {
      failures += 1; console.error(`EQ MISMATCH ${sid}[${i}]: py=${JSON.stringify(ea[i])} js=${JSON.stringify(eb[i])}`);
      break;
    }
  }
}
if (failures) {
  console.error(`FAILED: ${failures} mismatches`);
  process.exit(1);
}
console.log(`OK — Python ↔ JS backtest parity confirmed (${days.length} days, 4 strategies, ${pyReport.trades.buy_hold.length + pyReport.trades.ai_signal.length + pyReport.trades.fee_guard.length + pyReport.trades.momentum_dca.length} trades)`);
