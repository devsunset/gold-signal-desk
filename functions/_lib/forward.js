// 포워드(자동매매) 테스트 데이터 로더 — 오늘부터 앞으로 쌓이는 자동매매 기록 계산
import {
  STRATEGY_IDS, MANAGED_IDS, STRATEGY_META, STATUS_LABELS, SCHEDULE,
  normalizeRules, mddPct, kstDateStr, marketStatus, readSettings, VERSION, nextPredictionDate,
  krxHolidayName, roundTripBreakEven, frictionPct,
  DEFAULT_MORNING_TP_ENABLED, DEFAULT_MORNING_TP_PCT, MORNING_TP_MIN_PCT, MORNING_TP_MAX_PCT, MORNING_TP_QUICK_PCTS,
  DEFAULT_INITIAL_CAPITAL, computeSeedScale, scaleKrw, scaleGrams, loadUserInitialSeed, scaleTradeRow,
} from './domain.js';
import { loadReferencePrice } from './price.js';
import { buildUserAutoCore, buildBuyCriteria, profileOptions } from './user_auto.js';

async function bq(env, items) {
  const stmts = items.map(([sql, params = []]) => env.DB.prepare(sql).bind(...params));
  const res = await env.DB.batch(stmts);
  return res.map((r) => r.results || []);
}

function round2(n) { return Math.round(Number(n || 0) * 100) / 100; }

/** KRX 거래일 여부(평일이고 공휴일 아님) */
export function isKrxTradingDate(ds) {
  const s = String(ds || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const dow = new Date(`${s}T00:00:00Z`).getUTCDay();
  return dow !== 0 && dow !== 6 && !krxHolidayName(s);
}

/**
 * 수수료 브레이크 창(최근 N거래일)에 쓸 거래일 목록 — 완료 스냅샷 거래일 + 오늘(거래일일 때만).
 * 오늘이 주말·휴장일이면 목록에 넣지 않는다. 휴장일을 끼워 넣으면 창이 가장 오래된 거래일을
 * 하루 일찍 밀어내는 경계 버그(휴장일 낀 경우)가 생기므로 거래일만 담는다.
 */
export function feeWindowTradingDates(dates, today) {
  const set = new Set((dates || []).map((d) => String(d)));
  if (isKrxTradingDate(today)) set.add(String(today));
  return [...set].sort();
}

/** 로그인 사용자의 개인 봇 상태(user_bot_states) — 일시정지/재개·아침 급등 목표가는 계정별로만 저장된다. */
export async function loadUserBotStates(env, userId) {
  const map = {};
  if (!userId) return map;
  for (const r of await selectUserBotStates(env, userId)) {
    map[r.bot_id] = {
      bot_id: r.bot_id, paused: Number(r.paused || 0),
      custom_note: r.custom_note || null, updated_at: r.updated_at || null,
      morning_tp_enabled: Number(r.morning_tp_enabled === null || r.morning_tp_enabled === undefined ? 1 : r.morning_tp_enabled),
      morning_tp_pct: round2Or(r.morning_tp_pct, DEFAULT_MORNING_TP_PCT),
    };
  }
  return map;
}

/** user_bot_states 조회 — 0005 마이그레이션 전(컬럼 없음) DB 에서도 기본값으로 안전하게 동작한다. */
async function selectUserBotStates(env, userId) {
  try {
    const res = await env.DB.prepare(
      'SELECT bot_id, paused, custom_note, morning_tp_enabled, morning_tp_pct, updated_at FROM user_bot_states WHERE user_id = ?'
    ).bind(userId).all();
    return res.results || [];
  } catch (e) {
    const res = await env.DB.prepare(
      'SELECT bot_id, paused, custom_note, updated_at FROM user_bot_states WHERE user_id = ?'
    ).bind(userId).all();
    return res.results || [];
  }
}

function round2Or(v, dflt) {
  const n = Number(v);
  return Number.isFinite(n) && v !== null && v !== undefined && v !== '' ? Math.round(n * 100) / 100 : dflt;
}

/**
 * 아침 급등 목표가 설정 요약 (v2.1.0)
 *  - 로그인: 본인 user_bot_states 의 morning_tp_enabled · morning_tp_pct 병합 (설정 행이 없으면 기본 +3.0%)
 *  - 비로그인: 기본 +3.0% 표시
 *  - net_pct: 목표 수익률에서 실제 왕복 마찰(손익분기 상승률 · 10원 호가 반올림 반영)을 뺀 예상 순수익률
 */
export function buildMorningTp(myBotStates, settings, price, user) {
  const byBot = {};
  for (const sid of MANAGED_IDS) {
    const mine = myBotStates && myBotStates[sid];
    const hasRow = !!(user && mine);
    const en = hasRow && mine.morning_tp_enabled !== null && mine.morning_tp_enabled !== undefined ? Number(mine.morning_tp_enabled) : null;
    const p = hasRow ? mine.morning_tp_pct : null;
    const pct = (hasRow && Number.isFinite(Number(p)) && Number(p) >= MORNING_TP_MIN_PCT && Number(p) <= MORNING_TP_MAX_PCT)
      ? Math.round(Number(p) * 100) / 100 : DEFAULT_MORNING_TP_PCT;
    byBot[sid] = { enabled: en === null ? DEFAULT_MORNING_TP_ENABLED : en === 1, pct, saved: hasRow };
  }
  // 대표값: 본인 설정 행 중 가장 최근에 저장된 값(없으면 기본값)
  let source = 'default';
  let enabled = DEFAULT_MORNING_TP_ENABLED;
  let pct = DEFAULT_MORNING_TP_PCT;
  if (user) {
    const rows = MANAGED_IDS.map((sid) => (myBotStates && myBotStates[sid] ? { sid, ...myBotStates[sid] } : null)).filter(Boolean)
      .sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
    if (rows.length) {
      const r = rows[0];
      source = 'user';
      enabled = Number(r.morning_tp_enabled === null || r.morning_tp_enabled === undefined ? 1 : r.morning_tp_enabled) === 1;
      const v = Number(r.morning_tp_pct);
      if (Number.isFinite(v) && v >= MORNING_TP_MIN_PCT && v <= MORNING_TP_MAX_PCT) pct = Math.round(v * 100) / 100;
    }
  }
  const be = price ? roundTripBreakEven(price, settings) : null;
  const friction = round2(frictionPct(settings && settings.slippage_pct, settings && settings.slippage_enabled !== false));
  const breakEvenPct = be && Number.isFinite(Number(be.rise_pct)) ? Number(be.rise_pct) : friction;
  return {
    enabled, pct, source,
    default_enabled: DEFAULT_MORNING_TP_ENABLED,
    default_pct: DEFAULT_MORNING_TP_PCT, min_pct: MORNING_TP_MIN_PCT, max_pct: MORNING_TP_MAX_PCT,
    quick_pcts: MORNING_TP_QUICK_PCTS,
    friction_pct: friction, break_even_pct: breakEvenPct,
    net_pct: Math.round((pct - breakEvenPct) * 100) / 100,
    by_bot: byBot,
    can_edit: !!user,
  };
}

export async function loadCore(env, user = null) {
  const today = kstDateStr();
  const [
    accounts, snapRows, ruleRows, settings, sellRows, feeRows, eventRows, ref,
  ] = await Promise.all([
    bq(env, [['SELECT * FROM forward_accounts', []]]).then((x) => x[0]),
    bq(env, [['SELECT strategy_id, trade_date, equity_krw, cash_krw, grams, price_krw, daily_return_pct, cum_return_pct FROM forward_daily_snapshots ORDER BY trade_date ASC, strategy_id ASC', []]]).then((x) => x[0]),
    bq(env, [['SELECT * FROM risk_rules', []]]).then((x) => x[0]),
    readSettings(env),
    bq(env, [[`SELECT strategy_id, COUNT(*) AS n, SUM(CASE WHEN realized_pnl_krw > 0 THEN 1 ELSE 0 END) AS w
               FROM forward_trades WHERE side = 'sell' GROUP BY strategy_id`, []]]).then((x) => x[0]),
    bq(env, [['SELECT strategy_id, trade_date, fee_krw FROM forward_trades', []]]).then((x) => x[0]),
    bq(env, [['SELECT * FROM risk_events ORDER BY id DESC LIMIT 25', []]]).then((x) => x[0]),
    loadReferencePrice(env),
  ]);
  const myStateRows = user ? await selectUserBotStates(env, user.id) : [];
  // v2.1.2 — 로그인 사용자의 initial_seed 기준 환산(공용 벤치마크 DB 는 그대로)
  const userSeed = await loadUserInitialSeed(env, user);
  const myBotStates = {};
  for (const r of myStateRows) {
    myBotStates[r.bot_id] = {
      bot_id: r.bot_id, paused: Number(r.paused || 0),
      custom_note: r.custom_note || null, updated_at: r.updated_at || null,
      morning_tp_enabled: Number(r.morning_tp_enabled === null || r.morning_tp_enabled === undefined ? 1 : r.morning_tp_enabled),
      morning_tp_pct: round2Or(r.morning_tp_pct, DEFAULT_MORNING_TP_PCT),
    };
  }

  const acctBySid = {};
  for (const a of accounts) acctBySid[a.strategy_id] = a;
  const baseSeed = accounts.length && Number(accounts[0].initial_capital) > 0 ? Number(accounts[0].initial_capital) : DEFAULT_INITIAL_CAPITAL;
  const seedInfo = computeSeedScale(userSeed, baseSeed);
  const globalScale = seedInfo.scale;
  const scaleFor = (a) => {
    if (!userSeed) return 1;
    const b = Number(a && a.initial_capital) > 0 ? Number(a.initial_capital) : baseSeed;
    return b > 0 ? userSeed / b : globalScale;
  };
  const seedScales = {};
  for (const sid of STRATEGY_IDS) seedScales[sid] = scaleFor(acctBySid[sid]);
  const ruleBySid = {};
  for (const r of ruleRows) ruleBySid[r.strategy_id] = normalizeRules(r);
  const commonRules = normalizeRules(ruleRows.find((r) => r.strategy_id === 'fee_guard') || ruleRows[0] || {});
  const sellBySid = {}; sellRows.forEach((r) => { sellBySid[r.strategy_id] = r; });

  const startDate = accounts.length ? accounts[0].start_date : today;
  const dates = [...new Set(snapRows.map((r) => r.trade_date))].sort();
  const latestSnapDate = dates.length ? dates[dates.length - 1] : null;
  const latestSnapPriceRow = [...snapRows].reverse().find((r) => r.trade_date === latestSnapDate);
  const latestDailyPrice = ref ? Number(ref.price) : (latestSnapPriceRow ? Number(latestSnapPriceRow.price_krw) : null);
  const price = ref ? Number(ref.price) : latestDailyPrice;

  // 수수료 브레이크 창: 파이프라인(_fees_last_window)과 동일하게 '최근 N거래일(스냅샷 거래일 + 오늘)' 합산
  // 휴장일(주말·공휴일)인 오늘은 창에 넣지 않는다(거래일 경계 유지).
  const tradingDates = feeWindowTradingDates(dates, today);
  const feeWinBySid = {};
  for (const sid of STRATEGY_IDS) {
    const w = Math.max(1, Number((ruleBySid[sid] || commonRules).fee_window_days || 20));
    const winDates = tradingDates.slice(-w);
    const cutoff = winDates.length ? winDates[0] : today;
    feeWinBySid[sid] = feeRows
      .filter((r) => r.strategy_id === sid && String(r.trade_date) >= cutoff && String(r.trade_date) <= today)
      .reduce((s, r) => s + Number(r.fee_krw || 0), 0);
  }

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
      if (!pt) { row[sid] = null; continue; }
      const sc = seedScales[sid] || 1;
      row[sid] = sc === 1 ? pt.equity : scaleKrw(pt.equity, sc);
    }
    return row;
  });

  const tradingDaysCompleted = dates.filter((d) => d > startDate).length;
  const baseAccounts = {};
  for (const sid of STRATEGY_IDS) {
    const a = acctBySid[sid] || null;
    if (!a) continue;
    const sc = seedScales[sid] || 1;
    // 벤치마크 기준 값(수익률·MDD 계산용) — 환산 전
    const baseInitial = Number(a.initial_capital);
    const baseCash = Number(a.cash_krw);
    const baseGrams = Number(a.grams);
    const baseEquity = price ? baseCash + baseGrams * price : (seriesBySid[sid].length ? seriesBySid[sid][seriesBySid[sid].length - 1].equity : baseInitial);
    const cumReturnPct = round2((baseEquity / baseInitial - 1) * 100);
    const mdd = mddPct(seriesBySid[sid].map((p) => p.equity));
    const sell = sellBySid[sid] || { n: 0, w: 0 };
    const winRatePct = Number(sell.n) > 0 ? round2((Number(sell.w) / Number(sell.n)) * 100) : null;
    const meta = STRATEGY_META[sid];
    // 금액(원)·보유 g 만 환산 — 수익률·MDD·승률·건수·단가(avg_cost·last_buy_price)는 그대로
    const initial = sc === 1 ? baseInitial : scaleKrw(baseInitial, sc);
    const cash = sc === 1 ? baseCash : scaleKrw(baseCash, sc);
    const grams = sc === 1 ? baseGrams : scaleGrams(baseGrams, sc);
    const equity = sc === 1 ? baseEquity : scaleKrw(baseEquity, sc);
    const marketValue = sc === 1 ? (price ? baseGrams * price : 0) : equity - cash;
    const netProfit = equity - initial;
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
      market_value: marketValue,
      equity,
      net_profit_krw: netProfit,
      cum_return_pct: cumReturnPct,
      realized_pnl_krw: sc === 1 ? Number(a.realized_pnl_krw || 0) : scaleKrw(Number(a.realized_pnl_krw || 0), sc),
      total_fees_krw: sc === 1 ? Number(a.total_fees_krw || 0) : scaleKrw(Number(a.total_fees_krw || 0), sc),
      trade_count: Number(a.trade_count || 0),
      win_rate_pct: winRatePct,
      mdd_pct: mdd,
      last_trade_date: a.last_trade_date || null,
      peak_equity: sc === 1 ? Number(a.peak_equity || baseInitial) : scaleKrw(Number(a.peak_equity || baseInitial), sc),
      risk_baseline_equity: a.risk_baseline_equity === null || a.risk_baseline_equity === undefined ? null
        : (sc === 1 ? Number(a.risk_baseline_equity) : scaleKrw(Number(a.risk_baseline_equity), sc)),
      seed_scale: sc,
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

  // 내 상태(계정별) 병합 — 공용 공식 계좌·상태는 그대로 두고, 내 일시정지 여부·아침 목표가만 따로 얹는다.
  for (const sid of STRATEGY_IDS) {
    const a = baseAccounts[sid];
    if (!a) continue;
    const mine = myBotStates[sid];
    a.my_paused = mine ? Number(mine.paused || 0) : 0;
    a.my_paused_at = mine && mine.paused ? mine.updated_at : null;
    a.my_custom_note = mine && mine.paused ? mine.custom_note : null;
    a.my_morning_tp_enabled = mine ? Number(mine.morning_tp_enabled) : (DEFAULT_MORNING_TP_ENABLED ? 1 : 0);
    a.my_morning_tp_pct = mine ? Number(mine.morning_tp_pct) : DEFAULT_MORNING_TP_PCT;
  }
  const morningTp = buildMorningTp(myBotStates, settings, price, user);

  // v2.4.0 — 로그인 사용자: 공용 1,000만 원 벤치마크 ×배율 환산 대신 '내 실제 자동매매 계좌'(user_auto_*)를 기본으로 돌려준다.
  //          공용 벤치마크는 비교용 요약(benchmark)으로만 남긴다(읽기 전용·원값 그대로, 환산 없음).
  if (user) {
    const ua = await buildUserAutoCore(env, user, {
      now: new Date(), today, price, latestDailyPrice, ref, settings,
      ruleBySid, commonRules, myBotStates, morningTp, schedule: SCHEDULE,
      nextPredictionDate: nextPredictionDate(),
    });
    const benchAccounts = STRATEGY_IDS.map((sid) => {
      const a = acctBySid[sid];
      if (!a) return null;
      const meta = STRATEGY_META[sid] || {};
      const initial = Number(a.initial_capital) || 1;
      const cash = Number(a.cash_krw);
      const grams = Number(a.grams || 0);
      const equity = price ? cash + grams * price : initial;
      const sell = sellBySid[sid] || { n: 0, w: 0 };
      return {
        strategy_id: sid, name: a.name || meta.name || sid, badge: meta.badge || '',
        risk_managed: !!meta.riskManaged,
        initial_capital: initial, cash_krw: cash, grams, equity,
        cum_return_pct: round2((equity / initial - 1) * 100),
        trade_count: Number(a.trade_count || 0),
        win_rate_pct: Number(sell.n) > 0 ? round2((Number(sell.w) / Number(sell.n)) * 100) : null,
        mdd_pct: mddPct(seriesBySid[sid].map((p) => p.equity)),
        last_trade_date: a.last_trade_date || null,
      };
    }).filter(Boolean);
    return {
      ...ua,
      benchmark: {
        base_seed: baseSeed, start_date: startDate, trading_days_completed: tradingDaysCompleted,
        day_label: `D+${tradingDaysCompleted}`, accounts: benchAccounts,
      },
    };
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
    const sc = seedScales[sid] || 1;
    const feesBase = feeWinBySid[sid] || 0;
    const feesLast20 = sc === 1 ? feesBase : scaleKrw(feesBase, sc);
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
      my_paused: a.my_paused,
      my_paused_at: a.my_paused_at,
      my_custom_note: a.my_custom_note,
    });
  }

  return {
    start_date: startDate,
    trading_days_completed: tradingDaysCompleted,
    day_label: `D+${tradingDaysCompleted}`,
    status: tradingDaysCompleted === 0 ? 'waiting' : 'running',
    latest_snapshot_date: latestSnapDate,
    price,
    latest_daily_price: latestDailyPrice,
    ref,
    price_meta: ref ? {
      price: Number(ref.price), price_as_of: ref.price_as_of, price_as_of_is_date: ref.source_kind === 'daily_close',
      source_kind: ref.source_kind, source_label: ref.source_label, trade_date: ref.trade_date,
      quote_time: ref.quote_time || null,
      krx_price: ref.krx_price !== undefined ? ref.krx_price : null,
      theoretical_price: ref.theoretical_price !== undefined ? ref.theoretical_price : null,
      premium_pct: ref.premium_pct !== undefined ? ref.premium_pct : null,
      is_fallback: !!(ref.is_fallback || !ref.krx_price),
    } : null,
    next_prediction_date: nextPredictionDate(),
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
    my_bot_states: myBotStates,
    morning_tp: morningTp,
    seed_scale: globalScale,
    display_seed: seedInfo.displaySeed,
    base_seed: seedInfo.baseSeed,
    user_seed: seedInfo.userSeed,
    seed_scales: seedScales,
  };
}

export async function loadPredictions(env) {
  const today = kstDateStr();
  const [predRows, countRows, openRows, todayTradeRows, tradeRunRows] = await Promise.all([
    bq(env, [['SELECT * FROM forward_predictions ORDER BY predict_date DESC LIMIT 90', []]]).then((x) => x[0]),
    bq(env, [[`SELECT COUNT(*) AS total, SUM(CASE WHEN evaluated_at IS NOT NULL THEN 1 ELSE 0 END) AS evaluated,
               SUM(CASE WHEN hit = 1 THEN 1 ELSE 0 END) AS hits FROM forward_predictions`, []]]).then((x) => x[0]),
    bq(env, [['SELECT * FROM forward_open_checks ORDER BY trade_date DESC LIMIT 10', []]]).then((x) => x[0]),
    bq(env, [['SELECT strategy_id, COUNT(*) AS n FROM forward_trades WHERE trade_date = ? GROUP BY strategy_id', [today]]]).then((x) => x[0]),
    bq(env, [["SELECT status, summary FROM pipeline_runs WHERE job = 'trade' AND trade_date = ? ORDER BY id DESC LIMIT 1", [today]]]).then((x) => x[0]),
  ]);
  const tradeRun = tradeRunRows[0] || null;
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
  // v2.1.0 — 09:40 개장 체크의 아침 급등 목표 익절 신호(forward_morning_tp_signals)를 날짜별로 묶어 open_checks 에 붙인다.
  let mtpRows = [];
  try {
    const res = await env.DB.prepare(
      'SELECT trade_date, strategy_id, checked_at, check_price, avg_cost, target_pct, target_price, rise_pct, status, note FROM forward_morning_tp_signals ORDER BY trade_date DESC, strategy_id ASC LIMIT 60'
    ).all();
    mtpRows = res.results || [];
  } catch (e) { mtpRows = []; }
  const mtpByDate = {};
  for (const r of mtpRows) {
    if (!mtpByDate[r.trade_date]) mtpByDate[r.trade_date] = [];
    mtpByDate[r.trade_date].push({
      strategy_id: r.strategy_id, strategy_name: (STRATEGY_META[r.strategy_id] || {}).name || r.strategy_id,
      checked_at: r.checked_at, check_price: Number(r.check_price), avg_cost: Number(r.avg_cost),
      target_pct: Number(r.target_pct), target_price: r.target_price === null ? null : Number(r.target_price),
      rise_pct: Number(r.rise_pct), status: r.status, note: r.note,
    });
  }
  const openChecks = openRows.map((o) => ({ ...o, morning_tp: mtpByDate[o.trade_date] || [], morning_tp_hits: (mtpByDate[o.trade_date] || []).map((x) => x.strategy_id) }));
  const todayPrediction = predictions.find((p) => p.predict_date === today) || null;
  const todayOpenCheck = openChecks.find((o) => o.trade_date === today) || null;
  const tradesTodayBy = {}; todayTradeRows.forEach((r) => { tradesTodayBy[r.strategy_id] = Number(r.n); });
  return {
    predictions,
    prediction_stats: {
      total, evaluated, hits, pending: total - evaluated,
      hit_rate_pct: evaluated > 0 ? round2(hits / evaluated * 100) : null,
    },
    open_checks: openChecks,
    today: {
      date: today,
      prediction: todayPrediction,
      open_check: todayOpenCheck,
      trades_today_by_strategy: tradesTodayBy,
      trades_today_total: Object.values(tradesTodayBy).reduce((a, b) => a + b, 0),
      trade_run_status: tradeRun ? tradeRun.status : null,
    },
  };
}

async function todayCriteriaContext(env, today, price) {
  // 오늘 매수 기준 판정용 — 개장 체크·체결 단계(_sma_context / smaContext)와 같은 20일선·전일 대비 계산
  let sma20 = null, dayRet = 0;
  try {
    const res = await env.DB.prepare('SELECT gold_krw FROM daily_prices WHERE is_trading_day = 1 AND trade_date < ? ORDER BY trade_date DESC LIMIT 20').bind(today).all();
    const closes = (res.results || []).map((r) => Number(r.gold_krw)).filter((n) => Number.isFinite(n) && n > 0).reverse();
    const prevClose = closes.length ? closes[closes.length - 1] : price;
    const series = closes.length ? [...closes.slice(-19), price] : [price];
    sma20 = series.length >= 10 ? series.reduce((a, b) => a + b, 0) / series.length : null;
    dayRet = prevClose ? Math.round((price / prevClose - 1) * 100 * 10000) / 10000 : 0;
  } catch (e) { sma20 = null; dayRet = 0; }
  return { sma20, dayRet };
}

export async function buildForwardPayload(env, user = null) {
  const [core, preds] = await Promise.all([loadCore(env, user), loadPredictions(env)]);
  const isUserScope = core.account_scope === 'user';
  let trades = [];
  if (isUserScope) {
    // v2.4.0 — 내 실제 체결 이력(user_auto_trades) 원값 그대로(환산 없음)
    const all = (core.user_auto_trades_all || []).slice().sort((a, b) => Number(b.id) - Number(a.id)).slice(0, 300);
    trades = all.map((t) => ({
      id: t.id, strategy_id: t.bot_id,
      strategy_name: (STRATEGY_META[t.bot_id] || {}).name || t.bot_id,
      trade_date: t.trade_date, executed_at: t.executed_at, timing: t.timing, timing_note: t.timing_note,
      side: t.side, grams: Number(t.grams), ref_price: Number(t.ref_price), fill_price: Number(t.fill_price),
      slippage_krw: Number(t.slippage_krw || 0), gross_krw: Number(t.gross_krw), fee_krw: Number(t.fee_krw),
      net_krw: Number(t.net_krw),
      realized_pnl_krw: t.realized_pnl_krw === null || t.realized_pnl_krw === undefined ? null : Number(t.realized_pnl_krw),
      cash_after: Number(t.cash_after), grams_after: Number(t.grams_after),
      reason: t.reason, note: t.note, signal: t.signal,
      composite_score: t.composite_score === null || t.composite_score === undefined ? null : Number(t.composite_score),
      price_source: t.price_source, risk_profile: t.risk_profile || null,
    }));
  } else {
    const [tradesRows] = await bq(env, [[`SELECT * FROM forward_trades ORDER BY id DESC LIMIT 300`, []]]);
    trades = tradesRows.map((t) => {
      const sc = (core.seed_scales && core.seed_scales[t.strategy_id]) || core.seed_scale || 1;
      // 금액·수량만 환산 — ref_price·fill_price·slippage_krw 는 원/g 단가이므로 그대로
      return scaleTradeRow({
        id: t.id, strategy_id: t.strategy_id,
        strategy_name: (STRATEGY_META[t.strategy_id] || {}).name || t.strategy_id,
        trade_date: t.trade_date, executed_at: t.executed_at, timing: t.timing, timing_note: t.timing_note,
        side: t.side, grams: Number(t.grams), ref_price: Number(t.ref_price), fill_price: Number(t.fill_price),
        slippage_krw: Number(t.slippage_krw || 0), gross_krw: Number(t.gross_krw), fee_krw: Number(t.fee_krw),
        net_krw: Number(t.net_krw), realized_pnl_krw: t.realized_pnl_krw === null ? null : Number(t.realized_pnl_krw),
        cash_after: Number(t.cash_after), grams_after: Number(t.grams_after),
        reason: t.reason, note: t.note, signal: t.signal,
        composite_score: t.composite_score === null ? null : Number(t.composite_score), price_source: t.price_source,
      }, sc);
    });
  }
  const ms = marketStatus();
  // v2.3.0 — 오늘 단계별 실행 경로(cron/worker/dispatch/catchup) + 최근 소급 보정 이력 — UI 표기용(없으면 빈 값)
  let stepTriggers = {};
  let catchupRecent = [];
  try {
    const [runRows, cRows] = await bq(env, [
      ["SELECT job, trigger FROM pipeline_runs WHERE trade_date = ? AND status = 'ok' AND job IN ('premarket','open_check','trade','settle') ORDER BY id ASC", [preds.today.date]],
      ["SELECT job, trade_date, run_at FROM pipeline_runs WHERE trigger = 'catchup' AND status = 'ok' ORDER BY id DESC LIMIT 10", []],
    ]);
    for (const r of runRows) stepTriggers[r.job] = r.trigger || 'cron';
    catchupRecent = cRows.map((r) => ({ job: r.job, trade_date: r.trade_date, run_at: r.run_at }));
  } catch (e) { stepTriggers = {}; catchupRecent = []; }
  // 오늘 4단계 진행 상태 (trade 단계는 성공한 trade 실행이 있을 때만 'no_trade')
  const todayPred = preds.today.prediction;
  const todayCheck = preds.today.open_check;
  const snapshotToday = core.equity_series.find((r) => r.date === preds.today.date) || null;
  const tradeRunOk = preds.today.trade_run_status === 'ok';
  const scopeTradeOk = isUserScope ? !!(core.user_auto_runs_today && core.user_auto_runs_today.trade_ok) : tradeRunOk;
  const scopeTradesToday = isUserScope ? Number(core.user_auto_trades_today || 0) : preds.today.trades_today_total;
  const phases = {
    premarket: todayPred ? 'done' : 'pending',
    open_check: todayCheck ? (todayCheck.status === 'overheated' ? 'overheated' : 'done') : 'pending',
    trade: scopeTradesToday > 0 ? 'done' : (scopeTradeOk && todayPred ? 'no_trade' : 'pending'),
    settle: snapshotToday ? 'done' : 'pending',
  };
  // 오늘 매수 기준 · '왜 오늘은 안 샀는지' (로그인=내 계좌 기준 / 비로그인=공용 벤치마크 기준)
  const critCtx = await todayCriteriaContext(env, preds.today.date, core.price);
  const activeProfile = isUserScope && core.auto_settings ? core.auto_settings.risk_profile : 'balanced';
  let buyCriteria = null;
  try {
    buyCriteria = buildBuyCriteria({
      accountsById: core.accountsById, riskStates: core.risk_states,
      prediction: todayPred, openCheck: todayCheck, price: core.price,
      dayRet: critCtx.dayRet, sma20: critCtx.sma20, profile: activeProfile,
      settings: core.settings, commonRules: core.rules,
    });
  } catch (e) { buyCriteria = null; }
  const todayBlock = {
    ...preds.today,
    trades_today_by_strategy: isUserScope
      ? (core.user_auto_trades_all || []).reduce((acc, t) => { if (t.trade_date === preds.today.date) acc[t.bot_id] = (acc[t.bot_id] || 0) + 1; return acc; }, {})
      : preds.today.trades_today_by_strategy,
    trades_today_total: scopeTradesToday,
    snapshot_today: snapshotToday,
    phases,
    step_triggers: stepTriggers,
    catchup_used: Object.values(stepTriggers).includes('catchup'),
  };
  void todayCheck;
  return {
    ok: true, version: VERSION, kstNow: ms.kstNow, market_status: ms,
    account_scope: core.account_scope || 'benchmark',
    benchmark: core.benchmark || null,
    auto_settings: core.auto_settings || null,
    profile_options: profileOptions(),
    buy_criteria: buyCriteria,
    seed_scale: core.seed_scale,
    display_seed: core.display_seed,
    base_seed: core.base_seed,
    user_seed: core.user_seed,
    progress: {
      start_date: core.start_date,
      trading_days_completed: core.trading_days_completed,
      day_label: core.day_label,
      status: core.status,
      latest_snapshot_date: core.latest_snapshot_date,
      price: core.price,
      price_as_of: core.ref ? core.ref.price_as_of : null,
      price_as_of_is_date: core.ref ? core.ref.source_kind === 'daily_close' : true,
      source_kind: core.ref ? core.ref.source_kind : null,
      source_label: core.ref ? core.ref.source_label : null,
      krx_price: core.ref && core.ref.krx_price !== undefined ? core.ref.krx_price : null,
      theoretical_price: core.ref && core.ref.theoretical_price !== undefined ? core.ref.theoretical_price : null,
      premium_pct: core.ref && core.ref.premium_pct !== undefined ? core.ref.premium_pct : null,
      is_fallback: core.ref ? !!(core.ref.is_fallback || !core.ref.krx_price) : true,
      next_prediction_date: core.next_prediction_date,
    },
    price_meta: core.price_meta,
    settings: core.settings,
    morning_tp: core.morning_tp,
    calendar: { today: core.today, next_prediction_date: core.next_prediction_date, next_trading_day: ms.next_trading_day },
    schedule: core.schedule,
    accounts: core.accounts,
    equity_series: core.equity_series,
    predictions: preds.predictions,
    prediction_stats: preds.prediction_stats,
    open_checks: preds.open_checks,
    trades,
    user: user ? { id: user.id, username: user.username, display_name: user.display_name } : null,
    my_bot_states: core.my_bot_states,
    today: todayBlock,
    catchup_recent: catchupRecent,
    risk: {
      rules: core.rules,
      settings: core.settings,
      states: core.risk_states,
      events: core.risk_events,
    },
  };
}
