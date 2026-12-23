// 백테스트(과거 참고) API — 과거 1년 데이터로 4대 전략 + 리스크 안전장치 참고 시뮬레이션
import {
  VERSION, DEFAULT_INITIAL_CAPITAL, DEFAULT_RISK_RULES, STRATEGY_IDS,
  normalizeRules, kstIso, jsonResponse, serverError, readSettings,
  computeSeedScale, loadUserInitialSeed,
  BT_INITIAL_CAPITAL_MIN, BT_INITIAL_CAPITAL_DEFAULT_MAX,
  BT_TAKE_PROFIT_MIN_PCT, BT_TAKE_PROFIT_MAX_PCT, BT_STOP_LOSS_MIN_PCT, BT_STOP_LOSS_MAX_PCT,
} from '../_lib/domain.js';
import { getSessionUser } from '../_lib/auth.js';

function clampPct(v, lo, hi, dflt) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
}

export async function onRequestGet(context) {
  const { env, request } = context;
  try {
    const settings = await readSettings(env);
    const res = await env.DB.batch([
      env.DB.prepare("SELECT * FROM backtest_runs WHERE run_id = 'default'"),
      env.DB.prepare("SELECT * FROM backtest_strategy_results WHERE run_id = 'default'"),
      env.DB.prepare("SELECT strategy_id, trade_date, equity_krw FROM backtest_equity_curve WHERE run_id = 'default' ORDER BY trade_date ASC"),
      env.DB.prepare("SELECT * FROM backtest_trades WHERE run_id = 'default' ORDER BY trade_date ASC, strategy_id ASC, seq ASC"),
      env.DB.prepare('SELECT trade_date, gold_krw, quant_score, vol20_pct FROM daily_prices WHERE is_trading_day = 1 ORDER BY trade_date ASC'),
      env.DB.prepare('SELECT * FROM risk_rules LIMIT 1'),
    ]);
    const r = (i) => res[i].results || [];
    const runRow = r(0)[0] || null;
    const resultRows = r(1);
    const eqRows = r(2);
    const trRows = r(3);
    const priceRows = r(4);
    const ruleRow = r(5)[0] || null;

    const results = {};
    for (const x of resultRows) {
      let pause = null;
      try { pause = x.pause_json ? JSON.parse(x.pause_json) : null; } catch (e) { pause = null; }
      results[x.strategy_id] = {
        strategy_id: x.strategy_id, name: x.name, badge: x.badge,
        initial_capital: Number(x.initial_capital), final_value: Number(x.final_value),
        net_profit_krw: Number(x.net_profit_krw), return_pct: Number(x.return_pct),
        total_fees_krw: Number(x.total_fees_krw), trade_count: Number(x.trade_count),
        win_rate_pct: x.win_rate_pct === null ? null : Number(x.win_rate_pct),
        mdd_pct: Number(x.mdd_pct), alpha_pct: Number(x.alpha_pct),
        final_grams: Number(x.final_grams), final_cash_krw: Number(x.final_cash_krw),
        paused_during_test: !!x.paused_during_test, pause_meta: pause,
      };
    }
    const eqMap = {};
    for (const e of eqRows) {
      if (!eqMap[e.trade_date]) eqMap[e.trade_date] = { date: e.trade_date };
      eqMap[e.trade_date][e.strategy_id] = Number(e.equity_krw);
    }
    const equity = Object.values(eqMap).sort((a, b) => (a.date < b.date ? -1 : 1));
    const trades = trRows.map((t) => ({
      id: `${t.strategy_id}-${t.seq}`, strategy_id: t.strategy_id, seq: Number(t.seq),
      trade_date: t.trade_date, side: t.side, grams: Number(t.grams),
      ref_price: t.ref_price === null ? null : Number(t.ref_price), fill_price: Number(t.fill_price),
      slippage_krw: Number(t.slippage_krw || 0), gross_krw: Number(t.gross_krw), fee_krw: Number(t.fee_krw),
      net_krw: Number(t.net_krw), realized_pnl_krw: t.realized_pnl_krw === null ? null : Number(t.realized_pnl_krw),
      cash_after: Number(t.cash_after), grams_after: Number(t.grams_after),
      reason: t.reason, note: t.note, is_stop_loss: !!t.is_stop_loss,
    }));
    const prices = priceRows.map((p) => ({
      d: p.trade_date, p: Number(p.gold_krw),
      q: p.quant_score === null ? 0 : Number(p.quant_score),
      v: p.vol20_pct === null ? 1.0 : Number(p.vol20_pct),
    }));

    let params = null;
    try { params = runRow ? JSON.parse(runRow.params_json || '{}') : null; } catch (e) { params = null; }
    const pauseResumeDays = params && params.pause_resume_days !== undefined ? Number(params.pause_resume_days) : 10;
    // v2.1.3 — 로그인 사용자의 초기 시드(user_manual_accounts.initial_seed)를 백테스트 기본 초기 시드로 사용. 미로그인 시 10,000,000원.
    const user = await getSessionUser(env, request);
    const userSeed = await loadUserInitialSeed(env, user);
    const baseSeed = runRow ? Number(runRow.initial_capital) : DEFAULT_INITIAL_CAPITAL;
    const seedInfo = computeSeedScale(userSeed, baseSeed);
    const takeProfitPct = clampPct(runRow ? runRow.take_profit_pct : 5.0, BT_TAKE_PROFIT_MIN_PCT, BT_TAKE_PROFIT_MAX_PCT, 5.0);
    const stopLossPct = clampPct(runRow ? runRow.stop_loss_pct : 3.0, BT_STOP_LOSS_MIN_PCT, BT_STOP_LOSS_MAX_PCT, 3.0);

    return jsonResponse({
      ok: true, version: VERSION, kstNow: kstIso(),
      notice: '과거 참고용 백테스트 — 실전 포워드 테스트가 아닙니다. 과거 데이터로 규칙을 검증하는 참고 화면입니다.',
      user: user || null,
      seed_scale: seedInfo.scale,
      display_seed: seedInfo.displaySeed,
      base_seed: seedInfo.baseSeed,
      user_seed: seedInfo.userSeed,
      run: runRow ? {
        run_id: runRow.run_id, created_at: runRow.created_at, params,
        initial_capital: Number(runRow.initial_capital),
        fee_guard_margin_pct: Number(runRow.fee_guard_margin_pct),
        take_profit_pct: takeProfitPct, stop_loss_pct: stopLossPct,
        start_date: runRow.start_date, end_date: runRow.end_date, trading_days: Number(runRow.trading_days),
        data_source: runRow.data_source,
      } : null,
      results: STRATEGY_IDS.map((sid) => results[sid]).filter(Boolean),
      equity, trades, prices,
      defaults: {
        initial_capital: seedInfo.displaySeed,
        fee_guard_margin_pct: runRow ? Number(runRow.fee_guard_margin_pct) : 1.0,
        take_profit_pct: takeProfitPct,
        stop_loss_pct: stopLossPct,
        pause_resume_days: Number.isFinite(pauseResumeDays) ? pauseResumeDays : 10,
        initial_capital_min: BT_INITIAL_CAPITAL_MIN,
        initial_capital_max: Math.max(BT_INITIAL_CAPITAL_DEFAULT_MAX, seedInfo.displaySeed),
        take_profit_min_pct: BT_TAKE_PROFIT_MIN_PCT,
        take_profit_max_pct: BT_TAKE_PROFIT_MAX_PCT,
        stop_loss_min_pct: BT_STOP_LOSS_MIN_PCT,
        stop_loss_max_pct: BT_STOP_LOSS_MAX_PCT,
        slippage_enabled: settings.slippage_enabled,
        slippage_pct: settings.slippage_pct,
        slippage_min_krw: settings.slippage_min_krw,
        rules: ruleRow ? normalizeRules(ruleRow) : DEFAULT_RISK_RULES,
      },
    });
  } catch (e) {
    return serverError('BACKTEST_FAILED', e);
  }
}
