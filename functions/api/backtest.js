// 백테스트(과거 참고) API — 과거 1년 데이터로 4대 전략 + 리스크 안전장치 참고 시뮬레이션
import {
  VERSION, DEFAULT_INITIAL_CAPITAL, DEFAULT_RISK_RULES, STRATEGY_IDS,
  normalizeRules, kstIso, jsonResponse, serverError, readSettings,
  computeSeedScale, loadUserInitialSeed,
  BT_INITIAL_CAPITAL_MIN, BT_INITIAL_CAPITAL_DEFAULT_MAX,
  BT_TAKE_PROFIT_MIN_PCT, BT_TAKE_PROFIT_MAX_PCT, BT_STOP_LOSS_MIN_PCT, BT_STOP_LOSS_MAX_PCT,
  normalizeRiskProfile,
} from '../_lib/domain.js';
import { getSessionUser } from '../_lib/auth.js';
// v2.2.0 — UI(btRun)와 같은 엔진으로 서버에서도 재계산해 API results·equity·trades 와 화면이 100% 일치하게 한다.
import { runBacktest as runEngineBacktest } from '../../public/engine.js';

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

    const storedResults = {};
    for (const x of resultRows) {
      let pause = null;
      try { pause = x.pause_json ? JSON.parse(x.pause_json) : null; } catch (e) { pause = null; }
      storedResults[x.strategy_id] = {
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
    const storedEquity = Object.values(eqMap).sort((a, b) => (a.date < b.date ? -1 : 1));
    const storedTrades = trRows.map((t) => ({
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
    const pauseResume = Number.isFinite(pauseResumeDays) ? pauseResumeDays : 10;
    // v2.1.3 — 로그인 사용자의 초기 시드(user_manual_accounts.initial_seed)를 백테스트 기본 초기 시드로 사용. 미로그인 시 10,000,000원.
    const user = await getSessionUser(env, request);
    const userSeed = await loadUserInitialSeed(env, user);
    // v2.4.0 — 백테스트도 내 매매 성향(로그인 사용자 설정, 미로그인·미설정은 균형) 기준으로 계산한다.
    let profileId = 'balanced';
    if (user) {
      try {
        const pr = await env.DB.prepare('SELECT risk_profile FROM user_auto_settings WHERE user_id = ?').bind(user.id).first();
        if (pr && pr.risk_profile) profileId = normalizeRiskProfile(pr.risk_profile);
      } catch (e) { /* 0008 이전 스키마 */ }
    }
    const baseSeed = runRow ? Number(runRow.initial_capital) : DEFAULT_INITIAL_CAPITAL;
    const seedInfo = computeSeedScale(userSeed, baseSeed);
    const takeProfitPct = clampPct(runRow ? runRow.take_profit_pct : 5.0, BT_TAKE_PROFIT_MIN_PCT, BT_TAKE_PROFIT_MAX_PCT, 5.0);
    const stopLossPct = clampPct(runRow ? runRow.stop_loss_pct : 3.0, BT_STOP_LOSS_MIN_PCT, BT_STOP_LOSS_MAX_PCT, 3.0);
    const marginPct = clampPct(runRow ? runRow.fee_guard_margin_pct : 1.0, 0, 3, 1.0);
    const rules = ruleRow ? normalizeRules(ruleRow) : DEFAULT_RISK_RULES;

    // v2.2.0 — 저장 run·display_seed 가 달라도 UI(btRun)와 같은 엔진·prices·defaults 로 재계산한다.
    // 엔진 재계산이 실패할 때만 저장 결과에 시드 배율(scale)을 반영한 값으로 폴백한다.
    let results = STRATEGY_IDS.map((sid) => storedResults[sid]).filter(Boolean);
    let equity = storedEquity;
    let trades = storedTrades;
    let resultsSource = 'stored_scaled';
    try {
      const engineDays = prices.map((p) => ({ date: p.d, price: p.p, quant_score: p.q, vol20_pct: p.v }));
      const engineOut = runEngineBacktest(engineDays, {
        initial_capital: seedInfo.displaySeed,
        profile: profileId,
        fee_guard_margin_pct: marginPct,
        take_profit_pct: takeProfitPct,
        stop_loss_pct: stopLossPct,
        pause_resume_days: pauseResume,
        slippage_enabled: settings.slippage_enabled,
        slippage_pct: settings.slippage_pct,
        slippage_min_krw: settings.slippage_min_krw,
        rules,
      });
      results = STRATEGY_IDS.map((sid) => {
        const r = engineOut.results[sid];
        const base = storedResults[sid] || {};
        return {
          strategy_id: sid, name: r.name, badge: r.badge,
          initial_capital: Number(r.initial_capital), final_value: Number(r.final_value),
          net_profit_krw: Number(r.net_profit_krw), return_pct: Number(r.return_pct),
          total_fees_krw: Number(r.total_fees_krw), trade_count: Number(r.trade_count),
          win_rate_pct: r.win_rate_pct === null ? null : Number(r.win_rate_pct),
          mdd_pct: Number(r.mdd_pct), alpha_pct: Number(r.alpha_pct),
          final_grams: Number(r.final_grams), final_cash_krw: Number(r.final_cash_krw),
          paused_during_test: !!r.paused_during_test, pause_meta: r.pause_meta || base.pause_meta || null,
        };
      });
      const dates = engineOut.equity_curves.buy_hold.map((pt) => pt.date);
      equity = dates.map((d, i) => {
        const row = { date: d };
        for (const sid of STRATEGY_IDS) row[sid] = Number(engineOut.equity_curves[sid][i].equity);
        return row;
      });
      const rebuilt = [];
      for (const sid of STRATEGY_IDS) {
        engineOut.trades[sid].forEach((t, i) => {
          rebuilt.push({
            id: `${sid}-${i + 1}`, strategy_id: sid, seq: i + 1, trade_date: t.date, side: t.side,
            grams: Number(t.grams),
            ref_price: t.ref_price === null || t.ref_price === undefined ? null : Number(t.ref_price),
            fill_price: Number(t.fill_price), slippage_krw: Number(t.slippage_krw || 0),
            gross_krw: Number(t.gross_krw), fee_krw: Number(t.fee_krw), net_krw: Number(t.net_krw),
            realized_pnl_krw: t.realized_pnl_krw === null || t.realized_pnl_krw === undefined ? null : Number(t.realized_pnl_krw),
            cash_after: Number(t.cash_after), grams_after: Number(t.grams_after),
            reason: t.reason, note: t.note, is_stop_loss: !!t.is_stop_loss,
          });
        });
      }
      rebuilt.sort((a, b) => String(a.trade_date).localeCompare(String(b.trade_date))
        || STRATEGY_IDS.indexOf(a.strategy_id) - STRATEGY_IDS.indexOf(b.strategy_id) || a.seq - b.seq);
      trades = rebuilt;
      resultsSource = 'engine_recomputed';
    } catch (e) {
      const sc = seedInfo.scale;
      results = STRATEGY_IDS.map((sid) => {
        const x = storedResults[sid];
        if (!x) return null;
        return {
          ...x,
          initial_capital: Math.round(x.initial_capital * sc), final_value: Math.round(x.final_value * sc),
          net_profit_krw: Math.round(x.net_profit_krw * sc), total_fees_krw: Math.round(x.total_fees_krw * sc),
          final_cash_krw: Math.round(x.final_cash_krw * sc),
        };
      }).filter(Boolean);
    }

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
      results_source: resultsSource,
      results,
      equity, trades, prices,
      defaults: {
        initial_capital: seedInfo.displaySeed,
        profile: profileId,
        fee_guard_margin_pct: marginPct,
        take_profit_pct: takeProfitPct,
        stop_loss_pct: stopLossPct,
        pause_resume_days: pauseResume,
        initial_capital_min: BT_INITIAL_CAPITAL_MIN,
        initial_capital_max: Math.max(BT_INITIAL_CAPITAL_DEFAULT_MAX, seedInfo.displaySeed),
        take_profit_min_pct: BT_TAKE_PROFIT_MIN_PCT,
        take_profit_max_pct: BT_TAKE_PROFIT_MAX_PCT,
        stop_loss_min_pct: BT_STOP_LOSS_MIN_PCT,
        stop_loss_max_pct: BT_STOP_LOSS_MAX_PCT,
        slippage_enabled: settings.slippage_enabled,
        slippage_pct: settings.slippage_pct,
        slippage_min_krw: settings.slippage_min_krw,
        rules,
      },
    });
  } catch (e) {
    return serverError('BACKTEST_FAILED', e);
  }
}
