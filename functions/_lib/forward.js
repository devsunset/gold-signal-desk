// 포워드 테스트 데이터 로더 — 실전 포워드(오늘부터 앞으로 쌓이는 기록) 계산
import {
  STRATEGY_IDS, MANAGED_IDS, STRATEGY_META, STATUS_LABELS, SCHEDULE,
  normalizeRules, mddPct, kstDateStr, marketStatus, readSettings, VERSION,
} from './domain.js';

async function bq(env, items) {
  const stmts = items.map(([sql, params = []]) => env.DB.prepare(sql).bind(...params));
  const res = await env.DB.batch(stmts);
  return res.map((r) => r.results || []);
}

function round2(n) { return Math.round(Number(n || 0) * 100) / 100; }

export async function loadCore(env) {
  const today = kstDateStr();
  const [
    accounts, snapRows, ruleRows, settings, sellRows, feeWinRows, latestPriceRows, eventRows,
  ] = await Promise.all([
    bq(env, [['SELECT * FROM forward_accounts', []]]).then((x) => x[0]),
    bq(env, [['SELECT strategy_id, trade_date, equity_krw, cash_krw, grams, price_krw, daily_return_pct, cum_return_pct FROM forward_daily_snapshots ORDER BY trade_date ASC, strategy_id ASC', []]]).then((x) => x[0]),
    bq(env, [['SELECT * FROM risk_rules', []]]).then((x) => x[0]),
    readSettings(env),
    bq(env, [[`SELECT strategy_id, COUNT(*) AS n, SUM(CASE WHEN realized_pnl_krw > 0 THEN 1 ELSE 0 END) AS w
               FROM forward_trades WHERE side = 'sell' GROUP BY strategy_id`, []]]).then((x) => x[0]),
    bq(env, [[`SELECT strategy_id, SUM(fee_krw) AS s FROM forward_trades
               WHERE trade_date >= COALESCE((SELECT MIN(trade_date) FROM (SELECT DISTINCT trade_date FROM forward_daily_snapshots ORDER BY trade_date DESC LIMIT 20)), '0000-00-00')
               GROUP BY strategy_id`, []]]).then((x) => x[0]),
    bq(env, [['SELECT trade_date, gold_krw FROM daily_prices ORDER BY trade_date DESC LIMIT 1', []]]).then((x) => x[0]),
    bq(env, [['SELECT * FROM risk_events ORDER BY id DESC LIMIT 25', []]]).then((x) => x[0]),
  ]);

  const acctBySid = {};
  for (const a of accounts) acctBySid[a.strategy_id] = a;
  const ruleBySid = {};
  for (const r of ruleRows) ruleBySid[r.strategy_id] = normalizeRules(r);
  const commonRules = normalizeRules(ruleRows.find((r) => r.strategy_id === 'fee_guard') || ruleRows[0] || {});
  const sellBySid = {}; sellRows.forEach((r) => { sellBySid[r.strategy_id] = r; });
  const feeWinBySid = {}; feeWinRows.forEach((r) => { feeWinBySid[r.strategy_id] = Number(r.s || 0); });

  const startDate = accounts.length ? accounts[0].start_date : today;
  const dates = [...new Set(snapRows.map((r) => r.trade_date))].sort();
  const latestSnapDate = dates.length ? dates[dates.length - 1] : null;
  const latestSnapPriceRow = [...snapRows].reverse().find((r) => r.trade_date === latestSnapDate);
  const latestDailyPrice = latestPriceRows.length ? Number(latestPriceRows[0].gold_krw) : null;
  const price = latestSnapPriceRow ? Number(latestSnapPriceRow.price_krw) : latestDailyPrice;

  // 전략별 스냅샷 시리즈
  const seriesBySid = {};
  STRATEGY_IDS.forEach((sid) => { seriesBySid[sid] = []; });
  for (const r of snapRows) {
    if (seriesBySid[r.strategy_id]) seriesBySid[r.strategy_id].push({ date: r.trade_date, equity: Number(r.equity_krw), cumReturnPct: Number(r.cum_return_pct) });
  }
  const equitySeries = dates.map((d) => {
    const row = { date: d };
    for (const sid of STRATEGY_IDS) {
      const pt = seriesBySid[sid].find((x) => x.date === d);
      row[sid] = pt ? pt.equity : null;
    }
    return row;
  });

  const tradingDaysCompleted = dates.filter((d) => d > startDate).length;
  const baseAccounts = {};
  for (const sid of STRATEGY_IDS) {
    const a = acctBySid[sid] || null;
    if (!a) continue;
    const initial = Number(a.initial_capital);
    const cash = Number(a.cash_krw);
    const grams = Number(a.grams);
    const equity = price ? cash + grams * price : (seriesBySid[sid].length ? seriesBySid[sid][seriesBySid[sid].length - 1].equity : initial);
    const netProfit = equity - initial;
    const cumReturnPct = round2((equity / initial - 1) * 100);
    const mdd = mddPct(seriesBySid[sid].map((p) => p.equity));
    const sell = sellBySid[sid] || { n: 0, w: 0 };
    const winRatePct = Number(sell.n) > 0 ? round2((Number(sell.w) / Number(sell.n)) * 100) : null;
    const meta = STRATEGY_META[sid];
    baseAccounts[sid] = {
      strategy_id: sid,
      name: a.name || meta.name,
      badge: meta.badge,
      tagline: meta.tagline,
      risk_managed: meta.riskManaged,
      start_date: a.start_date,
      initial_capital: initial,
      cash_krw: cash,
      grams,
      avg_cost: a.avg_cost === null ? null : Number(a.avg_cost),
      market_value: price ? grams * price : 0,
      equity,
      net_profit_krw: netProfit,
      cum_return_pct: cumReturnPct,
      realized_pnl_krw: Number(a.realized_pnl_krw || 0),
      total_fees_krw: Number(a.total_fees_krw || 0),
      trade_count: Number(a.trade_count || 0),
      win_rate_pct: winRatePct,
      mdd_pct: mdd,
      last_trade_date: a.last_trade_date || null,
      peak_equity: Number(a.peak_equity || initial),
      risk_baseline_equity: a.risk_baseline_equity === null || a.risk_baseline_equity === undefined ? null : Number(a.risk_baseline_equity),
      paused: Number(a.paused || 0),
      status: a.status || 'NORMAL',
      pause_code: a.pause_code || null,
      pause_reason: a.pause_reason || null,
      paused_at: a.paused_at || null,
      cooldown_days_left: Number(a.cooldown_days_left || 0),
      consecutive_stops: Number(a.consecutive_stops || 0),
      defensive: Number(a.defensive || 0),
      fee_brake: Number(a.fee_brake || 0),
      tranche_count: Number(a.tranche_count || 0),
      last_buy_price: a.last_buy_price === null || a.last_buy_price === undefined ? null : Number(a.last_buy_price),
      resumed_at: a.resumed_at || null,
    };
  }
  const bh = baseAccounts.buy_hold;
  const bhReturn = bh ? bh.cum_return_pct : 0;
  for (const sid of STRATEGY_IDS) {
    const a = baseAccounts[sid];
    if (!a) continue;
    a.alpha_pct = round2(a.cum_return_pct - bhReturn);
    a.excess_vs_hold_krw = bh ? a.equity - bh.equity : 0;
  }

  // 리스크 상태 (자동매매 봇 3종)
  const riskStates = [];
  for (const sid of MANAGED_IDS) {
    const a = baseAccounts[sid];
    if (!a) continue;
    const rules = ruleBySid[sid] || commonRules;
    const baseline = a.risk_baseline_equity || a.initial_capital;
    const cumRiskPct = round2((a.equity / baseline - 1) * 100);
    const peak = Math.max(a.peak_equity, a.equity);
    const drawdownPct = peak > 0 ? round2((a.equity / peak - 1) * 100) : 0;
    let status = 'NORMAL';
    if (a.paused) status = 'PAUSED';
    else if (a.cooldown_days_left > 0) status = 'COOLDOWN';
    else if (a.defensive) status = 'DEFENSIVE';
    let statusLabel = STATUS_LABELS[status];
    if (status === 'COOLDOWN') statusLabel = `쿨다운 ${a.cooldown_days_left}일`;
    let statusDetail = '';
    if (status === 'PAUSED') statusDetail = a.pause_reason || '자동매매가 정지되었습니다.';
    else if (status === 'COOLDOWN') statusDetail = `신규 매수 금지 · 잔여 ${a.cooldown_days_left}거래일`;
    else if (status === 'DEFENSIVE') statusDetail = `1회 매수 비중 ${rules.defensive_size_cut_pct}% 축소`;
    else if (a.fee_brake) statusDetail = `보수 모드 · 확신도 임계 +${rules.fee_brake_score_boost}점`;
    const feesLast20 = feeWinBySid[sid] || 0;
    const feeThreshold = a.initial_capital * rules.fee_brake_pct / 100;
    riskStates.push({
      strategy_id: sid, name: a.name, badge: a.badge,
      status, statusLabel, statusDetail,
      paused: a.paused, pause_code: a.pause_code, pause_reason: a.pause_reason, paused_at: a.paused_at,
      cooldown_days_left: a.cooldown_days_left, consecutive_stops: a.consecutive_stops,
      defensive: a.defensive, fee_brake: a.fee_brake,
      rules,
      equity: a.equity, cum_return_pct: a.cum_return_pct,
      risk_baseline_equity: baseline,
      risk_cum_return_pct: cumRiskPct,
      drawdown_pct: drawdownPct,
      peak_equity: peak,
      to_circuit_loss_pp: round2(cumRiskPct + rules.circuit_loss_pct),
      to_circuit_mdd_pp: round2(drawdownPct + rules.circuit_mdd_pct),
      to_defensive_pp: round2(cumRiskPct + rules.defensive_loss_pct),
      fees_last_window: feesLast20,
      fee_threshold: round2(feeThreshold),
      fee_brake_ratio_pct: feeThreshold > 0 ? round2(feesLast20 / feeThreshold * 100) : 0,
      last_trade_date: a.last_trade_date,
      resumed_at: a.resumed_at,
    });
  }

  const pendingPredictions = [];
  return {
    start_date: startDate,
    trading_days_completed: tradingDaysCompleted,
    day_label: `D+${tradingDaysCompleted}`,
    status: tradingDaysCompleted === 0 ? 'waiting' : 'running',
    latest_snapshot_date: latestSnapDate,
    price,
    latest_daily_price: latestDailyPrice,
    accounts: STRATEGY_IDS.map((sid) => baseAccounts[sid]).filter(Boolean),
    accountsById: baseAccounts,
    equity_series: equitySeries,
    rules: commonRules,
    rulesByStrategy: ruleBySid,
    risk_states: riskStates,
    risk_events: eventRows.map((e) => ({
      id: e.id, strategy_id: e.strategy_id, strategy_name: (STRATEGY_META[e.strategy_id] || {}).name || e.strategy_id,
      event_at: e.event_at, trade_date: e.trade_date, event_type: e.event_type, code: e.code, message: e.message,
    })),
    settings,
    schedule: SCHEDULE,
    today: today,
  };
}

export async function loadPredictions(env) {
  const today = kstDateStr();
  const [predRows, countRows, openRows, todayTradeRows] = await Promise.all([
    bq(env, [['SELECT * FROM forward_predictions ORDER BY predict_date DESC LIMIT 90', []]]).then((x) => x[0]),
    bq(env, [[`SELECT COUNT(*) AS total, SUM(CASE WHEN evaluated_at IS NOT NULL THEN 1 ELSE 0 END) AS evaluated,
               SUM(CASE WHEN hit = 1 THEN 1 ELSE 0 END) AS hits FROM forward_predictions`, []]]).then((x) => x[0]),
    bq(env, [['SELECT * FROM forward_open_checks ORDER BY trade_date DESC LIMIT 10', []]]).then((x) => x[0]),
    bq(env, [['SELECT strategy_id, COUNT(*) AS n FROM forward_trades WHERE trade_date = ? GROUP BY strategy_id', [today]]]).then((x) => x[0]),
  ]);
  const c = countRows[0] || { total: 0, evaluated: 0, hits: 0 };
  const total = Number(c.total || 0), evaluated = Number(c.evaluated || 0), hits = Number(c.hits || 0);
  const predictions = predRows.map((p) => ({
    predict_date: p.predict_date, generated_at: p.generated_at,
    price_basis: p.price_basis, price_basis_source: p.price_basis_source,
    composite_score: p.composite_score, quant_score: p.quant_score, news_score: p.news_score,
    signal: p.signal, signal_label: p.signal_label,
    expected_move_pct: p.expected_move_pct, expected_signed_pct: p.expected_signed_pct,
    expected_low_pct: p.expected_low_pct, expected_high_pct: p.expected_high_pct,
    fee_edge_pct: p.fee_edge_pct, friction_pct: p.friction_pct,
    passes_fee: p.passes_fee, passes_friction: p.passes_friction, confidence: p.confidence,
    vol20_pct: p.vol20_pct, reason1: p.reason1, reason2: p.reason2, reason3: p.reason3,
    actual_date: p.actual_date, actual_close: p.actual_close,
    actual_return_pct: p.actual_return_pct, actual_direction: p.actual_direction,
    hit: p.hit === null || p.hit === undefined ? null : Number(p.hit), evaluated_at: p.evaluated_at,
  }));
  const todayPrediction = predictions.find((p) => p.predict_date === today) || null;
  const todayOpenCheck = openRows.find((o) => o.trade_date === today) || null;
  const tradesTodayBy = {}; todayTradeRows.forEach((r) => { tradesTodayBy[r.strategy_id] = Number(r.n); });
  return {
    predictions,
    prediction_stats: {
      total, evaluated, hits, pending: total - evaluated,
      hit_rate_pct: evaluated > 0 ? round2(hits / evaluated * 100) : null,
    },
    open_checks: openRows,
    today: {
      date: today,
      prediction: todayPrediction,
      open_check: todayOpenCheck,
      trades_today_by_strategy: tradesTodayBy,
      trades_today_total: Object.values(tradesTodayBy).reduce((a, b) => a + b, 0),
    },
  };
}

export async function buildForwardPayload(env) {
  const [core, preds] = await Promise.all([loadCore(env), loadPredictions(env)]);
  const [tradesRows] = await bq(env, [[`SELECT * FROM forward_trades ORDER BY id DESC LIMIT 300`, []]]);
  const trades = tradesRows.map((t) => ({
    id: t.id, strategy_id: t.strategy_id,
    strategy_name: (STRATEGY_META[t.strategy_id] || {}).name || t.strategy_id,
    trade_date: t.trade_date, executed_at: t.executed_at, timing: t.timing, timing_note: t.timing_note,
    side: t.side, grams: Number(t.grams), ref_price: Number(t.ref_price), fill_price: Number(t.fill_price),
    slippage_krw: Number(t.slippage_krw || 0), gross_krw: Number(t.gross_krw), fee_krw: Number(t.fee_krw),
    net_krw: Number(t.net_krw), realized_pnl_krw: t.realized_pnl_krw === null ? null : Number(t.realized_pnl_krw),
    cash_after: Number(t.cash_after), grams_after: Number(t.grams_after),
    reason: t.reason, note: t.note, signal: t.signal,
    composite_score: t.composite_score === null ? null : Number(t.composite_score), price_source: t.price_source,
  }));
  const ms = marketStatus();
  // 오늘 4단계 진행 상태
  const todayPred = preds.today.prediction;
  const todayCheck = preds.today.open_check;
  const snapshotToday = core.equity_series.find((r) => r.date === preds.today.date) || null;
  const phases = {
    premarket: todayPred ? 'done' : 'pending',
    open_check: todayCheck ? (todayCheck.status === 'overheated' ? 'overheated' : 'done') : 'pending',
    trade: preds.today.trades_today_total > 0 ? 'done' : (snapshotToday && todayPred ? 'no_trade' : 'pending'),
    settle: snapshotToday ? 'done' : 'pending',
  };
  return {
    ok: true, version: VERSION, kstNow: ms.kstNow, market_status: ms,
    progress: {
      start_date: core.start_date,
      trading_days_completed: core.trading_days_completed,
      day_label: core.day_label,
      status: core.status,
      latest_snapshot_date: core.latest_snapshot_date,
      price: core.price,
    },
    schedule: core.schedule,
    accounts: core.accounts,
    equity_series: core.equity_series,
    predictions: preds.predictions,
    prediction_stats: preds.prediction_stats,
    open_checks: preds.open_checks,
    trades,
    today: { ...preds.today, snapshot_today: snapshotToday, phases },
    risk: {
      rules: core.rules,
      settings: core.settings,
      states: core.risk_states,
      events: core.risk_events,
    },
  };
}
