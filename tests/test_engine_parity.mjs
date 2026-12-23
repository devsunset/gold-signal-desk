// Python(gold_core.run_backtest) ↔ JS(public/engine.js runBacktest) 결과 일치 검증 (픽스처 기반, data/ 없이 재현)
// 실행: node tests/test_engine_parity.mjs   (python3 필요)
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { runBacktest, STRATEGY_IDS, endOfDayCooldown, registerSellOutcome, cooldownStartedToday, mergeRiskRules, newAccount, roundTripBreakEven, breakEvenSellRef, breakEvenText } from '../public/engine.js';
import * as domain from '../functions/_lib/domain.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const fx = JSON.parse(readFileSync(join(root, 'tests/fixtures/backtest_days.json'), 'utf8'));
const o = fx.opts;
const pyOut = execFileSync('python3', [join(here, 'run_backtest_fixture.py')], { cwd: root, maxBuffer: 64 * 1024 * 1024 }).toString();
const py = JSON.parse(pyOut);
const js = runBacktest(fx.days, {
  initial_capital: o.initial_capital,
  fee_guard_margin_pct: o.fee_guard_margin_pct,
  take_profit_pct: o.take_profit_pct,
  stop_loss_pct: o.stop_loss_pct,
  slippage_enabled: o.slippage_enabled,
  slippage_pct: o.slippage_pct,
  slippage_min_krw: o.slippage_min_krw,
  pause_resume_days: o.pause_resume_days,
  rules: o.rules,
});

let failures = 0;
const keys = ['final_value', 'net_profit_krw', 'return_pct', 'total_fees_krw', 'trade_count', 'win_rate_pct', 'mdd_pct', 'alpha_pct', 'final_grams', 'paused_during_test'];
for (const sid of STRATEGY_IDS) {
  const a = py.results[sid], b = js.results[sid];
  for (const k of keys) {
    if (JSON.stringify(a[k] ?? null) !== JSON.stringify(b[k] ?? null)) { failures += 1; console.error(`METRIC MISMATCH ${sid}.${k}: py=${a[k]} js=${b[k]}`); }
  }
  // pause_meta 도 동일해야 함
  if (JSON.stringify(a.pause_meta ?? null) !== JSON.stringify(b.pause_meta ?? null)) { failures += 1; console.error(`PAUSE META MISMATCH ${sid}: py=${JSON.stringify(a.pause_meta)} js=${JSON.stringify(b.pause_meta)}`); }
  const ta = py.trades[sid], tb = js.trades[sid];
  if (ta.length !== tb.length) { failures += 1; console.error(`TRADE COUNT MISMATCH ${sid}: py=${ta.length} js=${tb.length}`); }
  for (let i = 0; i < Math.min(ta.length, tb.length); i += 1) {
    for (const k of ['date', 'side', 'grams', 'ref_price', 'fill_price', 'slippage_krw', 'gross_krw', 'fee_krw', 'net_krw', 'realized_pnl_krw', 'cash_after', 'grams_after', 'reason']) {
      if ((ta[i][k] ?? null) !== (tb[i][k] ?? null)) {
        failures += 1;
        console.error(`TRADE MISMATCH ${sid}[${i}].${k}: py=${ta[i][k]} js=${tb[i][k]} (${ta[i].date} ${ta[i].side})`);
      }
    }
  }
  const ea = py.equity_curves[sid], eb = js.equity_curves[sid];
  if (ea.length !== eb.length) { failures += 1; console.error(`EQ LEN MISMATCH ${sid}`); }
  for (let i = 0; i < Math.min(ea.length, eb.length); i += 1) {
    if (ea[i].date !== eb[i].date || ea[i].equity !== eb[i].equity) {
      failures += 1; console.error(`EQ MISMATCH ${sid}[${i}]: py=${JSON.stringify(ea[i])} js=${JSON.stringify(eb[i])}`);
      break;
    }
  }
}
// 파라미터·휴장일 제외 확인
if (py.params.pause_resume_days !== o.pause_resume_days || js.params.pause_resume_days !== o.pause_resume_days) { failures += 1; console.error('PARAM pause_resume_days mismatch'); }
// 픽스처가 실제로 서킷 정지·재개 경로를 지나는지 확인(경로 커버리지)
const anyResume = STRATEGY_IDS.some((sid) => (py.results[sid].pause_meta || {}).resumed_at);
if (!anyResume) { failures += 1; console.error('FIXTURE COVERAGE: no pause/resume path exercised'); }

// ---- R3: 이미 쿨다운 중 재손절 시 새 쿨다운이 1거래일 짧아지던 off-by-one — Python ↔ JS 동일 의미 확인 ----
function jsCooldownRefresh(stopLoss) {
  const acct = newAccount(10000000);
  acct.grams = 10;
  acct.cooldown_days_left = stopLoss ? 1 : 2;
  acct.consecutive_stops = stopLoss ? 0 : 1;
  const evs = registerSellOutcome(acct, mergeRiskRules(), -10000, stopLoss);
  const started = cooldownStartedToday(evs);
  const before = acct.cooldown_days_left;
  endOfDayCooldown(acct, true, started);
  return { events: evs.map((e) => e.code), started, before, after: acct.cooldown_days_left };
}
const pyCooldownScript = `
import json, sys
sys.path.insert(0, 'scripts')
import gold_core as gc
def run(stop):
    a = gc.new_account(10000000); a['grams'] = 10
    a['cooldown_days_left'] = 1 if stop else 2
    a['consecutive_stops'] = 0 if stop else 1
    ev = gc.register_sell_outcome(a, gc.merge_risk_rules(), -10000, stop)
    started = gc.cooldown_started_today(ev)
    before = a['cooldown_days_left']
    gc.end_of_day_cooldown(a, True, started)
    return {'events': [e['code'] for e in ev], 'started': started, 'before': before, 'after': a['cooldown_days_left']}
print(json.dumps({'stop': run(True), 'consec': run(False)}))
`;
const pyCd = JSON.parse(execFileSync('python3', ['-c', pyCooldownScript], { cwd: root }).toString());
const jsCd = { stop: jsCooldownRefresh(true), consec: jsCooldownRefresh(false) };
for (const k of ['stop', 'consec']) {
  if (JSON.stringify(pyCd[k]) !== JSON.stringify(jsCd[k])) {
    failures += 1; console.error(`COOLDOWN REFRESH MISMATCH ${k}: py=${JSON.stringify(pyCd[k])} js=${JSON.stringify(jsCd[k])}`);
  }
  if (jsCd[k].after !== 3) {
    failures += 1; console.error(`COOLDOWN REFRESH EXPECTED 3 (${k}): got ${jsCd[k].after}`);
  }
}
// ---- R4: 손익분기 통일 — Python(gold_core) ↔ JS(engine.js) ↔ Functions(domain.js) 동일 값 ----
const beCases = [
  [154630, 0.05, true, 10], [154630, 0.05, false, 10], [154820, 0.05, true, 10],
  [10000, 0.1, true, 10], [200010, 0.0, true, 10], [350000, 0.05, true, 50], [154630, 0.1, true, 10],
];
const pyBeScript = `
import json, sys
sys.path.insert(0, 'scripts')
import gold_core as gc
cases = json.loads(${JSON.stringify(JSON.stringify(beCases))})
out = []
for ref, pct, en, mn in cases:
    be = gc.round_trip_break_even(ref, pct, en, mn)
    out.append({'be': be, 'text': gc.break_even_rise_text(pct, en, ref_price=ref, min_krw=mn), 'sellRef': gc.break_even_sell_ref(be['cost_1g'], pct, en, mn)})
print(json.dumps(out, ensure_ascii=False))
`;
const pyBe = JSON.parse(execFileSync('python3', ['-c', pyBeScript], { cwd: root }).toString());
beCases.forEach(([ref, pct, en, mn], i) => {
  const settings = { slippage_enabled: en, slippage_pct: pct, slippage_min_krw: mn };
  const jsBe = roundTripBreakEven(ref, settings);
  const domBe = domain.roundTripBreakEven(ref, settings);
  for (const [label, be] of [['engine', jsBe], ['domain', domBe]]) {
    if (JSON.stringify(be) !== JSON.stringify(pyBe[i].be)) {
      failures += 1; console.error(`BREAK-EVEN MISMATCH (${label}) case ${i} ref=${ref}: py=${JSON.stringify(pyBe[i].be)} js=${JSON.stringify(be)}`);
    }
  }
  if (breakEvenSellRef(pyBe[i].be.cost_1g, settings) !== pyBe[i].sellRef) {
    failures += 1; console.error(`BREAK-EVEN SELL REF MISMATCH case ${i}: py=${pyBe[i].sellRef} js=${breakEvenSellRef(pyBe[i].be.cost_1g, settings)}`);
  }
  if (breakEvenText(jsBe, settings) !== pyBe[i].text) {
    failures += 1; console.error(`BREAK-EVEN TEXT MISMATCH case ${i}:\n  py=${pyBe[i].text}\n  js=${breakEvenText(jsBe, settings)}`);
  }
});
// 154,630원 1g 매수→매도 — 데스크·수동 체험·계좌 설정 공통 정답
const be154630 = roundTripBreakEven(154630, { slippage_enabled: true, slippage_pct: 0.05, slippage_min_krw: 10 });
if (be154630.break_even_ref !== 155480 || be154630.rise_pct !== 0.55 || be154630.buy_fill !== 154710 || be154630.cost_1g !== 155050) {
  failures += 1; console.error(`BREAK-EVEN 154630 EXPECTED 155480/+0.55%: got ${JSON.stringify(be154630)}`);
}

if (failures) {
  console.error(`FAILED: ${failures} mismatches`);
  process.exit(1);
}
const totalTrades = STRATEGY_IDS.reduce((n, sid) => n + py.trades[sid].length, 0);
const resumeSids = STRATEGY_IDS.filter((sid) => (py.results[sid].pause_meta || {}).resumed_at).map((sid) => `${sid}@${py.results[sid].pause_meta.resumed_at}`);
console.log(`OK — Python ↔ JS backtest parity confirmed (${fx.days.length} days, 4 strategies, ${totalTrades} trades, pause+resume: ${resumeSids.join(', ') || 'none'})`);
