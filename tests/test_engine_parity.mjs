// Python(gold_core.run_backtest) ↔ JS(public/engine.js runBacktest) 결과 일치 검증 (픽스처 기반, data/ 없이 재현)
// 실행: node tests/test_engine_parity.mjs   (python3 필요)
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { runBacktest, STRATEGY_IDS, endOfDayCooldown, registerSellOutcome, cooldownStartedToday, mergeRiskRules, newAccount, roundTripBreakEven, breakEvenSellRef, breakEvenText, decideAction } from '../public/engine.js';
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

// ---- v2.1.0: 아침 급등 목표가 익절 — Python ↔ JS decide_action 동일 의미 확인 ----
const mtpCases = [
  { sid: 'ai_signal', grams: 10, avg: 150000, cash: 8500000, ctx: { score: 0, price: 154500, morning_tp_enabled: true, morning_tp_pct: 3.0 } },        // 정확히 도달 → sell
  { sid: 'fee_guard', grams: 10, avg: 150000, cash: 8500000, ctx: { score: 0, price: 154490, morning_tp_enabled: true, morning_tp_pct: 3.0 } },        // 목표 미달 → null
  { sid: 'momentum_dca', grams: 10, avg: 150000, cash: 8500000, ctx: { score: 0, price: 153000, morning_tp_enabled: true, morning_tp_pct: 2.0 } },     // 사용자 +2.0% 도달 → sell
  { sid: 'ai_signal', grams: 10, avg: 150000, cash: 8500000, ctx: { score: 5, price: 151000, morning_tp_enabled: true, morning_tp_pct: 3.0, morning_tp_signal: true } }, // 09:40 신호 → sell
  { sid: 'buy_hold', grams: 10, avg: 150000, cash: 8500000, ctx: { score: 0, price: 200000, morning_tp_enabled: true, morning_tp_pct: 3.0 } },        // 기준선 제외 → null
  { sid: 'fee_guard', grams: 10, avg: 150000, cash: 8500000, ctx: { score: 0, price: 200000, morning_tp_enabled: false, morning_tp_pct: 3.0 } },       // 꺼짐 → null
];
const pyMtpScript = `
import json, sys
sys.path.insert(0, 'scripts')
import gold_core as gc
cases = json.loads(${JSON.stringify(JSON.stringify(mtpCases))})
out = []
for c in cases:
    acct = gc.new_account(10000000)
    acct['grams'] = c['grams']; acct['avg_cost'] = c['avg']; acct['cash_krw'] = c['cash']
    ctx = dict(c['ctx']); ctx.setdefault('expected_move_pct', 0)
    risk = {'paused': False, 'blocked_buy': False, 'defensive': False, 'fee_brake': False, 'liquidate': False}
    act = gc.decide_action(c['sid'], acct, ctx, {}, gc.merge_risk_rules(), risk)
    out.append(None if act is None else {'side': act['side'], 'grams': act.get('grams'), 'reason': act['reason']})
print(json.dumps(out, ensure_ascii=False))
`;
const pyMtp = JSON.parse(execFileSync('python3', ['-c', pyMtpScript], { cwd: root }).toString());
const jsMtp = mtpCases.map((c) => {
  const acct = newAccount(10000000);
  acct.grams = c.grams; acct.avg_cost = c.avg; acct.cash_krw = c.cash;
  const ctx = { expected_move_pct: 0, ...c.ctx };
  const risk = { paused: false, blocked_buy: false, defensive: false, fee_brake: false, liquidate: false };
  const act = decideAction(c.sid, acct, ctx, {}, mergeRiskRules(), risk);
  return act === null ? null : { side: act.side, grams: act.grams === undefined ? null : act.grams, reason: act.reason || null };
});
pyMtp.forEach((p, i) => {
  if (JSON.stringify(p) !== JSON.stringify(jsMtp[i])) {
    failures += 1; console.error(`MORNING TP MISMATCH case ${i}: py=${JSON.stringify(p)} js=${JSON.stringify(jsMtp[i])}`);
  }
});
const mtpExpect = ['sell', null, 'sell', 'sell', null, null];
mtpExpect.forEach((e, i) => {
  const got = jsMtp[i] ? jsMtp[i].reason : null;
  if (e && (got !== 'morning_gap_tp' || jsMtp[i].side !== 'sell' || jsMtp[i].grams !== 10)) { failures += 1; console.error(`MORNING TP EXPECT case ${i}: got ${JSON.stringify(jsMtp[i])}`); }
  if (!e && jsMtp[i] !== null) { failures += 1; console.error(`MORNING TP EXPECT null case ${i}: got ${JSON.stringify(jsMtp[i])}`); }
});

// ---- v2.1.0: 아침 급등 목표 익절 백테스트 옵션 — Python ↔ JS 동일 결과 ----
const pyMtpBtScript = `
import json, sys
sys.path.insert(0, 'scripts')
import gold_core as gc
fx = json.loads(open('tests/fixtures/backtest_days.json', encoding='utf-8').read())
o = fx['opts']
bt = gc.run_backtest(fx['days'], o['initial_capital'], o['fee_guard_margin_pct'], o['take_profit_pct'], o['stop_loss_pct'],
                     o['slippage_enabled'], o['slippage_pct'], o['slippage_min_krw'], rules=o.get('rules'),
                     pause_resume_days=o.get('pause_resume_days', 10), morning_tp_enabled=True, morning_tp_pct=3.0)
print(json.dumps(bt, ensure_ascii=False))
`;
const pyMtpBt = JSON.parse(execFileSync('python3', ['-c', pyMtpBtScript], { cwd: root, maxBuffer: 64 * 1024 * 1024 }).toString());
const jsMtpBt = runBacktest(fx.days, {
  initial_capital: o.initial_capital, fee_guard_margin_pct: o.fee_guard_margin_pct, take_profit_pct: o.take_profit_pct,
  stop_loss_pct: o.stop_loss_pct, slippage_enabled: o.slippage_enabled, slippage_pct: o.slippage_pct,
  slippage_min_krw: o.slippage_min_krw, pause_resume_days: o.pause_resume_days, rules: o.rules,
  morning_tp_enabled: true, morning_tp_pct: 3.0,
});
for (const sid of STRATEGY_IDS) {
  const ta = pyMtpBt.trades[sid], tb = jsMtpBt.trades[sid];
  if (ta.length !== tb.length) { failures += 1; console.error(`MTP BT TRADE COUNT MISMATCH ${sid}: py=${ta.length} js=${tb.length}`); }
  for (let i = 0; i < Math.min(ta.length, tb.length); i += 1) {
    for (const k of ['date', 'side', 'grams', 'ref_price', 'fill_price', 'fee_krw', 'net_krw', 'realized_pnl_krw', 'reason']) {
      if ((ta[i][k] ?? null) !== (tb[i][k] ?? null)) {
        failures += 1; console.error(`MTP BT TRADE MISMATCH ${sid}[${i}].${k}: py=${ta[i][k]} js=${tb[i][k]} (${ta[i].date})`);
      }
    }
  }
  for (const k of ['final_value', 'return_pct', 'total_fees_krw', 'trade_count']) {
    if (pyMtpBt.results[sid][k] !== jsMtpBt.results[sid][k]) { failures += 1; console.error(`MTP BT METRIC MISMATCH ${sid}.${k}: py=${pyMtpBt.results[sid][k]} js=${jsMtpBt.results[sid][k]}`); }
  }
}
const mtpBtHits = STRATEGY_IDS.reduce((n, sid) => n + pyMtpBt.trades[sid].filter((t) => t.reason === 'morning_gap_tp').length, 0);
if (mtpBtHits < 1) { failures += 1; console.error('MORNING TP BACKTEST COVERAGE: no morning_gap_tp trade in fixture'); }

// ---- v2.1.3: 익절 0.5~30% · 손절 0.5~20% 경계값 — Python ↔ JS 클램핑·결과 동일 ----
const btBoundCases = [
  { tp: 0.5, sl: 0.5 },
  { tp: 30, sl: 20 },
  { tp: 50, sl: 30 },   // 범위 밖 → 30/20 클램핑
  { tp: 0, sl: 0 },     // 범위 밖 → 0.5/0.5 클램핑
];
const pyBoundScript = `
import json, sys
sys.path.insert(0, 'scripts')
import gold_core as gc
fx = json.loads(open('tests/fixtures/backtest_days.json', encoding='utf-8').read())
o = fx['opts']
cases = json.loads(${JSON.stringify(JSON.stringify(btBoundCases))})
out = []
for c in cases:
    bt = gc.run_backtest(fx['days'], o['initial_capital'], o['fee_guard_margin_pct'], c['tp'], c['sl'],
                         o['slippage_enabled'], o['slippage_pct'], o['slippage_min_krw'], rules=o.get('rules'),
                         pause_resume_days=o.get('pause_resume_days', 10))
    out.append({'params': bt['params'],
                'results': {sid: {k: bt['results'][sid][k] for k in ('final_value', 'return_pct', 'trade_count', 'total_fees_krw')} for sid in bt['results']},
                'trades': {sid: [{k: t[k] for k in ('date','side','grams','ref_price','fill_price','reason')} for t in bt['trades'][sid]] for sid in bt['trades']}})
print(json.dumps(out, ensure_ascii=False))
`;
const pyBound = JSON.parse(execFileSync('python3', ['-c', pyBoundScript], { cwd: root, maxBuffer: 64 * 1024 * 1024 }).toString());
btBoundCases.forEach((c, i) => {
  const jsBt = runBacktest(fx.days, {
    initial_capital: o.initial_capital, fee_guard_margin_pct: o.fee_guard_margin_pct,
    take_profit_pct: c.tp, stop_loss_pct: c.sl, slippage_enabled: o.slippage_enabled,
    slippage_pct: o.slippage_pct, slippage_min_krw: o.slippage_min_krw,
    pause_resume_days: o.pause_resume_days, rules: o.rules,
  });
  if (jsBt.params.take_profit_pct !== pyBound[i].params.take_profit_pct || jsBt.params.stop_loss_pct !== pyBound[i].params.stop_loss_pct) {
    failures += 1; console.error(`BT BOUNDS PARAM MISMATCH case ${i}: py=${pyBound[i].params.take_profit_pct}/${pyBound[i].params.stop_loss_pct} js=${jsBt.params.take_profit_pct}/${jsBt.params.stop_loss_pct}`);
  }
  for (const sid of STRATEGY_IDS) {
    for (const k of ['final_value', 'return_pct', 'trade_count', 'total_fees_krw']) {
      if (pyBound[i].results[sid][k] !== jsBt.results[sid][k]) { failures += 1; console.error(`BT BOUNDS RESULT MISMATCH case ${i} ${sid}.${k}: py=${pyBound[i].results[sid][k]} js=${jsBt.results[sid][k]}`); }
    }
    const ta = pyBound[i].trades[sid], tb = jsBt.trades[sid];
    if (ta.length !== tb.length) { failures += 1; console.error(`BT BOUNDS TRADE COUNT MISMATCH case ${i} ${sid}: py=${ta.length} js=${tb.length}`); }
    for (let j = 0; j < Math.min(ta.length, tb.length); j += 1) {
      for (const k of ['date', 'side', 'grams', 'ref_price', 'fill_price', 'reason']) {
        if ((ta[j][k] ?? null) !== (tb[j][k] ?? null)) { failures += 1; console.error(`BT BOUNDS TRADE MISMATCH case ${i} ${sid}[${j}].${k}: py=${ta[j][k]} js=${tb[j][k]}`); }
      }
    }
  }
});
if (pyBound[2].params.take_profit_pct !== 30 || pyBound[2].params.stop_loss_pct !== 20 || pyBound[3].params.take_profit_pct !== 0.5 || pyBound[3].params.stop_loss_pct !== 0.5) {
  failures += 1; console.error(`BT BOUNDS CLAMP EXPECT failed: ${JSON.stringify(pyBound.map((x) => [x.params.take_profit_pct, x.params.stop_loss_pct]))}`);
}

// ---- v2.4.0: 매매 성향(risk profile) — 임계값·기본값·백테스트 결과 Python ↔ JS 동일 ----
const profileCases = ['conservative', 'balanced', 'aggressive'];
const pyProfScript = `
import json, sys
sys.path.insert(0, 'scripts')
import gold_core as gc
fx = json.loads(open('tests/fixtures/backtest_days.json', encoding='utf-8').read())
o = fx['opts']
out = {'thresholds': {p: gc.risk_profile_thresholds(p) for p in gc.RISK_PROFILES}, 'default': gc.DEFAULT_RISK_PROFILE, 'runs': {}}
for p in gc.RISK_PROFILES:
    bt = gc.run_backtest(fx['days'], o['initial_capital'], fee_guard_margin_pct=None, take_profit_pct=o['take_profit_pct'], stop_loss_pct=o['stop_loss_pct'],
                         slippage_enabled=o['slippage_enabled'], slippage_pct=o['slippage_pct'], slippage_min_krw=o['slippage_min_krw'], rules=o.get('rules'),
                         pause_resume_days=o.get('pause_resume_days', 10), profile=p)
    out['runs'][p] = {'params': {k: bt['params'].get(k) for k in ('ai_buy_score','ai_sell_score','fee_guard_score','fee_guard_margin_pct','dca_min_score','dca_strong_score','profile')},
                      'results': {sid: {k: bt['results'][sid][k] for k in ('final_value','return_pct','trade_count','total_fees_krw','mdd_pct')} for sid in bt['results']},
                      'trades': {sid: [{k: t[k] for k in ('date','side','grams','ref_price','fill_price','fee_krw','reason')} for t in bt['trades'][sid]] for sid in bt['trades']}}
print(json.dumps(out, ensure_ascii=False))
`;
const pyProf = JSON.parse(execFileSync('python3', ['-c', pyProfScript], { cwd: root, maxBuffer: 64 * 1024 * 1024 }).toString());
if (pyProf.default !== 'balanced' || domain.DEFAULT_RISK_PROFILE !== 'balanced') { failures += 1; console.error(`PROFILE DEFAULT MISMATCH: py=${pyProf.default} js=${domain.DEFAULT_RISK_PROFILE}`); }
for (const p of profileCases) {
  if (JSON.stringify(pyProf.thresholds[p]) !== JSON.stringify(domain.riskProfileThresholds(p))) {
    failures += 1; console.error(`PROFILE THRESHOLDS MISMATCH ${p}: py=${JSON.stringify(pyProf.thresholds[p])} js=${JSON.stringify(domain.riskProfileThresholds(p))}`);
  }
  const jsBt = runBacktest(fx.days, {
    initial_capital: o.initial_capital, take_profit_pct: o.take_profit_pct, stop_loss_pct: o.stop_loss_pct,
    slippage_enabled: o.slippage_enabled, slippage_pct: o.slippage_pct, slippage_min_krw: o.slippage_min_krw,
    pause_resume_days: o.pause_resume_days, rules: o.rules, profile: p,
  });
  const pp = pyProf.runs[p];
  for (const k of ['ai_buy_score', 'ai_sell_score', 'fee_guard_score', 'fee_guard_margin_pct', 'dca_min_score', 'dca_strong_score', 'profile']) {
    if ((pp.params[k] ?? null) !== (jsBt.params[k] ?? null)) { failures += 1; console.error(`PROFILE PARAM MISMATCH ${p}.${k}: py=${pp.params[k]} js=${jsBt.params[k]}`); }
  }
  for (const sid of STRATEGY_IDS) {
    for (const k of ['final_value', 'return_pct', 'trade_count', 'total_fees_krw', 'mdd_pct']) {
      if (pp.results[sid][k] !== jsBt.results[sid][k]) { failures += 1; console.error(`PROFILE RESULT MISMATCH ${p} ${sid}.${k}: py=${pp.results[sid][k]} js=${jsBt.results[sid][k]}`); }
    }
    const ta = pp.trades[sid], tb = jsBt.trades[sid];
    if (ta.length !== tb.length) { failures += 1; console.error(`PROFILE TRADE COUNT MISMATCH ${p} ${sid}: py=${ta.length} js=${tb.length}`); }
    for (let j = 0; j < Math.min(ta.length, tb.length); j += 1) {
      for (const k of ['date', 'side', 'grams', 'ref_price', 'fill_price', 'fee_krw', 'reason']) {
        if ((ta[j][k] ?? null) !== (tb[j][k] ?? null)) { failures += 1; console.error(`PROFILE TRADE MISMATCH ${p} ${sid}[${j}].${k}: py=${ta[j][k]} js=${tb[j][k]}`); }
      }
    }
  }
}
// 기본값(balanced) = 명시 balanced 와 동일 · 세 성향이 실제로 서로 다른 매매 결과를 낸다(픽스처 커버리지)
const jsDefault = runBacktest(fx.days, {
  initial_capital: o.initial_capital, take_profit_pct: o.take_profit_pct, stop_loss_pct: o.stop_loss_pct,
  slippage_enabled: o.slippage_enabled, slippage_pct: o.slippage_pct, slippage_min_krw: o.slippage_min_krw,
  pause_resume_days: o.pause_resume_days, rules: o.rules,
});
for (const sid of STRATEGY_IDS) {
  if (jsDefault.results[sid].final_value !== pyProf.runs.balanced.results[sid].final_value) { failures += 1; console.error(`PROFILE DEFAULT!=BALANCED ${sid}`); }
}
// decide_action 프로필별 판정 Python ↔ JS 동일 (임계값 경계 케이스 — 성향 차이가 실제 판정에 반영되는지 확인)
const profCtxCases = [
  { sid: 'ai_signal', profile: 'conservative', score: 34.9, em: 2.0 }, { sid: 'ai_signal', profile: 'conservative', score: 35.1, em: 2.0 },
  { sid: 'ai_signal', profile: 'balanced', score: 30.1, em: 2.0 }, { sid: 'ai_signal', profile: 'balanced', score: 30.0, em: 2.0 },
  { sid: 'ai_signal', profile: 'aggressive', score: 15.1, em: 2.0 },
  { sid: 'fee_guard', profile: 'balanced', score: 30, em: 1.34 }, { sid: 'fee_guard', profile: 'balanced', score: 30, em: 1.33 },
  { sid: 'fee_guard', profile: 'conservative', score: 35, em: 1.44 }, { sid: 'fee_guard', profile: 'conservative', score: 35, em: 1.43 },
  { sid: 'fee_guard', profile: 'aggressive', score: 25, em: 1.44 }, { sid: 'fee_guard', profile: 'aggressive', score: 25, em: 1.43 },
  { sid: 'momentum_dca', profile: 'balanced', score: 5, em: 1, day_ret: -1.2 }, { sid: 'momentum_dca', profile: 'balanced', score: 35, em: 1, day_ret: 0 },
  { sid: 'momentum_dca', profile: 'balanced', score: 34.9, em: 1, day_ret: 0 },
  { sid: 'momentum_dca', profile: 'conservative', score: 10, em: 1, day_ret: -1.2 }, { sid: 'momentum_dca', profile: 'conservative', score: 35, em: 1, day_ret: 0 },
  { sid: 'momentum_dca', profile: 'aggressive', score: 0, em: 1, day_ret: -1.2 }, { sid: 'momentum_dca', profile: 'aggressive', score: 25, em: 1, day_ret: 0 },
  { sid: 'momentum_dca', profile: 'aggressive', score: 24.9, em: 1, day_ret: 1.5 },
  // 같은 스코어라도 성향에 따라 갈리는 교차 케이스
  { sid: 'ai_signal', profile: 'conservative', score: 30.5, em: 2.0 }, { sid: 'ai_signal', profile: 'balanced', score: 30.5, em: 2.0 },
  { sid: 'fee_guard', profile: 'conservative', score: 30, em: 2.0 }, { sid: 'fee_guard', profile: 'balanced', score: 30, em: 2.0 },
  { sid: 'momentum_dca', profile: 'balanced', score: 25, em: 1, day_ret: 0 }, { sid: 'momentum_dca', profile: 'aggressive', score: 25, em: 1, day_ret: 0 },
];
const pyProfDecideScript = `
import json, sys
sys.path.insert(0, 'scripts')
import gold_core as gc
cases = json.loads(${JSON.stringify(JSON.stringify(profCtxCases))})
out = []
for c in cases:
    acct = gc.new_account(10000000)
    ctx = {'score': c['score'], 'expected_move_pct': c['em'], 'price': 150000, 'day_ret_pct': c.get('day_ret', 0), 'sma20': None, 'open_overheat': False}
    risk = {'paused': False, 'blocked_buy': False, 'defensive': False, 'fee_brake': False, 'liquidate': False, 'cooldown_active': False}
    act = gc.decide_action(c['sid'], acct, ctx, gc.risk_profile_params(c['profile']), gc.merge_risk_rules(), risk)
    out.append(None if act is None else {'side': act['side'], 'reason': act['reason']})
print(json.dumps(out, ensure_ascii=False))
`;
const pyProfDecide = JSON.parse(execFileSync('python3', ['-c', pyProfDecideScript], { cwd: root }).toString());
const jsProfDecide = profCtxCases.map((c) => {
  const acct = newAccount(10000000);
  const ctx = { score: c.score, expected_move_pct: c.em, price: 150000, day_ret_pct: c.day_ret || 0, sma20: null, open_overheat: false };
  const risk = { paused: false, blocked_buy: false, defensive: false, fee_brake: false, liquidate: false, cooldown_active: false };
  const act = decideAction(c.sid, acct, ctx, domain.riskProfileParams(c.profile), mergeRiskRules(), risk);
  return act === null ? null : { side: act.side, reason: act.reason || null };
});
pyProfDecide.forEach((pv, i) => {
  if (JSON.stringify(pv) !== JSON.stringify(jsProfDecide[i])) {
    failures += 1; console.error(`PROFILE DECIDE MISMATCH case ${i} ${JSON.stringify(profCtxCases[i])}: py=${JSON.stringify(pv)} js=${JSON.stringify(jsProfDecide[i])}`);
  }
});
const profBuyCounts = profileCases.map((p) => profCtxCases.filter((c, i) => c.profile === p && jsProfDecide[i] && jsProfDecide[i].side === 'buy').length);
if (new Set(profBuyCounts).size < 2) { failures += 1; console.error(`PROFILE DECIDE COVERAGE: no difference across profiles ${JSON.stringify(profBuyCounts)}`); }

if (failures) {
  console.error(`FAILED: ${failures} mismatches`);
  process.exit(1);
}
const totalTrades = STRATEGY_IDS.reduce((n, sid) => n + py.trades[sid].length, 0);
const resumeSids = STRATEGY_IDS.filter((sid) => (py.results[sid].pause_meta || {}).resumed_at).map((sid) => `${sid}@${py.results[sid].pause_meta.resumed_at}`);
console.log(`OK — Python ↔ JS backtest parity confirmed (${fx.days.length} days, 4 strategies, ${totalTrades} trades, pause+resume: ${resumeSids.join(', ') || 'none'})`);
