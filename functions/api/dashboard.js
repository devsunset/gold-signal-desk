// 데스크(대시보드) API — 현재 금 1g 추정가 · 오늘의 신호 · 거시 지표 5종 · 수수료 · 자동매매(포워드) 현황
import {
  VERSION, FEE_PCT, ROUNDTRIP_PCT, TAX_PCT, TICK, SCHEDULE, MANAGED_IDS, STATUS_LABELS,
  STRATEGY_IDS, STRATEGY_META,
  frictionPct, kstDateStr, kstIso, marketStatus, jsonResponse, errorResponse, serverError, readSettings, normalizeRules,
  KRX_HOLIDAYS, nextPredictionDate, roundTripBreakEven, breakEvenText,
  DEFAULT_INITIAL_CAPITAL, computeSeedScale, scaleKrw, scaleGrams, loadUserInitialSeed, scaleTradeRow,
} from '../_lib/domain.js';
import { loadReferencePrice, prevCloseFor, changeFromPrevClose } from '../_lib/price.js';
import { getSessionUser } from '../_lib/auth.js';
import { runCatchUp } from '../_lib/catchup.js';
import { buildMorningTp } from '../_lib/forward.js';
import { ensureUserAutoAccounts, loadUserBotStatesUser, buildUserAutoCore } from '../_lib/user_auto.js';

function pctChange(v, prev) {
  if (v === null || v === undefined || !prev) return null;
  return Math.round(((Number(v) / Number(prev) - 1) * 100) * 100) / 100;
}
function round2(n) { return Math.round(Number(n || 0) * 100) / 100; }
function safeParse(s, fb) { try { return s ? JSON.parse(s) : fb; } catch (e) { return fb; } }

export async function onRequestGet(context) {
  const { env, request } = context;
  try {
    // v2.3.0 — 접속 시 미처리 거래일 단계를 소급 보정(멱등·실패해도 화면은 정상 응답)
    let user = null;
    try { user = await getSessionUser(env, request); } catch (e) { user = null; }
    // v2.4.0 — 로그인 사용자: 내 자동매매 계좌 활성화(없으면 생성) 후 소급 보정 대상에 포함
    if (user) {
      try { await ensureUserAutoAccounts(env, user); } catch (e) {
        try { console.error('[USER_AUTO_ENSURE_SKIPPED]', e && e.message ? e.message : e); } catch (_) { /* ignore */ }
      }
    }
    let catchup = null;
    try { catchup = await runCatchUp(env, { userId: user ? user.id : null }); } catch (e) {
      catchup = null;
      try { console.error('[CATCHUP_SKIPPED]', e && e.message ? e.message : e); } catch (_) { /* ignore */ }
    }
    const today = kstDateStr();
    const ms = marketStatus();
    const settings = await readSettings(env);
    const userSeed = await loadUserInitialSeed(env, user);
    const stmts = [
      env.DB.prepare('SELECT * FROM daily_prices WHERE is_trading_day = 1 ORDER BY trade_date DESC LIMIT 1'),
      env.DB.prepare('SELECT * FROM daily_prices WHERE is_trading_day = 1 ORDER BY trade_date DESC LIMIT 1 OFFSET 1'),
      env.DB.prepare('SELECT trade_date, gold_usd, usdkrw, dxy, us10y, vix, gold_krw, quant_score FROM daily_prices WHERE is_trading_day = 1 ORDER BY trade_date DESC LIMIT 30'),
      env.DB.prepare('SELECT * FROM market_signal WHERE id = 1'),
      env.DB.prepare('SELECT * FROM forward_predictions WHERE predict_date = ?').bind(today),
      env.DB.prepare('SELECT * FROM forward_predictions ORDER BY predict_date DESC LIMIT 6'),
      env.DB.prepare('SELECT * FROM forward_open_checks WHERE trade_date = ?').bind(today),
      env.DB.prepare('SELECT COUNT(*) AS total, SUM(CASE WHEN evaluated_at IS NOT NULL THEN 1 ELSE 0 END) AS evaluated, SUM(CASE WHEN hit = 1 THEN 1 ELSE 0 END) AS hits FROM forward_predictions'),
      env.DB.prepare('SELECT * FROM forward_accounts'),
      env.DB.prepare('SELECT * FROM risk_rules'),
      env.DB.prepare('SELECT COUNT(*) AS n FROM forward_trades WHERE trade_date = ?').bind(today),
      env.DB.prepare(`SELECT s.strategy_id, s.equity_krw, s.trade_date FROM forward_daily_snapshots s
                      JOIN (SELECT strategy_id, MAX(trade_date) AS md FROM forward_daily_snapshots GROUP BY strategy_id) m
                        ON s.strategy_id = m.strategy_id AND s.trade_date = m.md`),
      env.DB.prepare(`SELECT COUNT(*) AS c, MAX(collected_at) AS last,
                        SUM(CASE WHEN sentiment_score >= 15 THEN 1 ELSE 0 END) AS pos,
                        SUM(CASE WHEN sentiment_score <= -15 THEN 1 ELSE 0 END) AS neg,
                        SUM(CASE WHEN sentiment_score > -15 AND sentiment_score < 15 THEN 1 ELSE 0 END) AS neu
                      FROM news`),
      env.DB.prepare('SELECT * FROM news ORDER BY published_at DESC LIMIT 4'),
      env.DB.prepare('SELECT COUNT(DISTINCT trade_date) AS n FROM forward_daily_snapshots'),
      env.DB.prepare('SELECT * FROM risk_events ORDER BY id DESC LIMIT 6'),
      env.DB.prepare('SELECT 1 AS x FROM forward_daily_snapshots WHERE trade_date = ? LIMIT 1').bind(today),
      env.DB.prepare("SELECT status, summary FROM pipeline_runs WHERE job = 'trade' AND trade_date = ? ORDER BY id DESC LIMIT 1").bind(today),
      env.DB.prepare('SELECT * FROM forward_trades ORDER BY id DESC LIMIT 6'),
    ];
    const res = await env.DB.batch(stmts);
    const ref = await loadReferencePrice(env);
    const r = (i) => res[i].results || [];
    const latest = r(0)[0] || null;
    const prev = r(1)[0] || null;
    const hist = r(2).slice().reverse();
    const draft = r(3)[0] || null;
    const todayPred = r(4)[0] || null;
    const recentPreds = r(5).slice().reverse();
    const todayCheck = r(6)[0] || null;
    // v2.1.0 — 오늘 09:40 개장 체크의 아침 급등 목표 익절 신호(있으면 데스크 타임라인에 건수 표시)
    let mtpHitsToday = [];
    try {
      const mtpRes = await env.DB.prepare('SELECT strategy_id FROM forward_morning_tp_signals WHERE trade_date = ?').bind(today).all();
      mtpHitsToday = (mtpRes.results || []).map((x) => x.strategy_id);
    } catch (e) { mtpHitsToday = []; }
    const todayCheckOut = todayCheck
      ? { ...todayCheck, morning_tp: mtpHitsToday.map((sid) => ({ strategy_id: sid })), morning_tp_hits: mtpHitsToday }
      : null;
    const predCount = r(7)[0] || { total: 0, evaluated: 0, hits: 0 };
    const accounts = r(8);
    const acctBySid = {}; accounts.forEach((a) => { acctBySid[a.strategy_id] = a; });
    const baseSeed = accounts.length && Number(accounts[0].initial_capital) > 0 ? Number(accounts[0].initial_capital) : DEFAULT_INITIAL_CAPITAL;
    const seedInfo = computeSeedScale(userSeed, baseSeed);
    const globalScale = seedInfo.scale;
    const scaleFor = (a) => {
      if (!userSeed) return 1;
      const b = Number(a && a.initial_capital) > 0 ? Number(a.initial_capital) : baseSeed;
      return b > 0 ? userSeed / b : globalScale;
    };
    const ruleRows = r(9);
    const tradesToday = Number((r(10)[0] || {}).n || 0);
    const latestSnaps = r(11);
    const newsAgg = r(12)[0] || { c: 0, last: null, pos: 0, neg: 0, neu: 0 };
    const newsPreview = r(13);
    const distinctSnaps = Number((r(14)[0] || {}).n || 0);
    const riskEvents = r(15);
    const snapshotToday = r(16).length > 0;
    const tradeRun = r(17)[0] || null;
    const recentTradesBench = (r(18) || []).map((t) => {
      const sc = scaleFor(acctBySid[t.strategy_id]);
      return scaleTradeRow({
        id: t.id, strategy_id: t.strategy_id, trade_date: t.trade_date, executed_at: t.executed_at,
        timing: t.timing, side: t.side, grams: Number(t.grams), ref_price: Number(t.ref_price),
        fill_price: Number(t.fill_price), slippage_krw: Number(t.slippage_krw || 0),
        gross_krw: Number(t.gross_krw), fee_krw: Number(t.fee_krw), net_krw: Number(t.net_krw),
        realized_pnl_krw: t.realized_pnl_krw === null ? null : Number(t.realized_pnl_krw),
        reason: t.reason, note: t.note, signal: t.signal,
      }, sc);
    });

    if (!latest && !ref) {
      return errorResponse('NO_MARKET_DATA', '시세 데이터가 아직 적재되지 않았습니다. 파이프라인을 먼저 실행하세요.', 503);
    }

    const snapBySid = {}; latestSnaps.forEach((s) => { snapBySid[s.strategy_id] = s; });
    const ruleBySid = {}; ruleRows.forEach((x) => { ruleBySid[x.strategy_id] = normalizeRules(x); });
    const commonRules = normalizeRules(ruleRows.find((x) => x.strategy_id === 'fee_guard') || ruleRows[0] || {});
    const startDate = accounts.length ? accounts[0].start_date : today;
    const tradingDays = Math.max(0, distinctSnaps - 1); // 개시일(D+0) 스냅샷 제외

    const spark = (key) => hist.map((h) => (h[key] === null || h[key] === undefined ? null : Number(h[key])));
    const indicators = [
      { id: 'gold', symbol: 'GC=F', name: '국제 금 선물', value: latest.gold_usd, prev: prev?.gold_usd, change_pct: pctChange(latest.gold_usd, prev?.gold_usd), unit: 'USD/oz', date: latest.trade_date, spark: spark('gold_usd') },
      { id: 'usdkrw', symbol: 'USD/KRW', name: '원/달러 환율', value: latest.usdkrw, prev: prev?.usdkrw, change_pct: pctChange(latest.usdkrw, prev?.usdkrw), unit: '원', date: latest.trade_date, spark: spark('usdkrw') },
      { id: 'dxy', symbol: 'DX-Y.NYB', name: '달러인덱스', value: latest.dxy, prev: prev?.dxy, change_pct: pctChange(latest.dxy, prev?.dxy), unit: 'pt', date: latest.trade_date, spark: spark('dxy') },
      { id: 'us10y', symbol: '^TNX', name: '미 10년물 국채금리', value: latest.us10y, prev: prev?.us10y, change_pct: pctChange(latest.us10y, prev?.us10y), change_bp: (latest.us10y !== null && prev?.us10y !== null) ? round2((Number(latest.us10y) - Number(prev.us10y)) * 100) : null, unit: '%', date: latest.trade_date, spark: spark('us10y') },
      { id: 'vix', symbol: '^VIX', name: 'VIX 공포지수', value: latest.vix, prev: prev?.vix, change_pct: pctChange(latest.vix, prev?.vix), unit: 'pt', date: latest.trade_date, spark: spark('vix') },
    ];

    const goldKrw = ref ? Number(ref.price) : Number(latest.gold_krw);
    // v2.3.0 — 오늘 단계별 실행 경로(cron/worker/dispatch/catchup) + 최근 소급 보정 이력
    let stepTriggers = {};
    let catchupRecent = [];
    try {
      const runRes = await env.DB.prepare("SELECT job, trigger FROM pipeline_runs WHERE trade_date = ? AND status = 'ok' AND job IN ('premarket','open_check','trade','settle') ORDER BY id ASC").bind(today).all();
      for (const rr of runRes.results || []) stepTriggers[rr.job] = rr.trigger || 'cron';
      const cRes = await env.DB.prepare("SELECT job, trade_date, run_at FROM pipeline_runs WHERE trigger = 'catchup' AND status = 'ok' ORDER BY id DESC LIMIT 10").all();
      catchupRecent = (cRes.results || []).map((r) => ({ job: r.job, trade_date: r.trade_date, run_at: r.run_at }));
    } catch (e) { stepTriggers = {}; catchupRecent = []; }
    // v2.2.4 — 전일 종가·등락은 price.js 공용 헬퍼로 계산한다(수동매매 /api/portfolio 와 같은 규칙·같은 값).
    // 실시간/장중 기준가(latest_quote)가 최신 일봉(전일 종가)보다 뒤 날짜의 "장중·장후" 시세면 직전 종가는 최신 일봉이다.
    // (장전 스냅샷 source_kind='premarket' 은 최신 일봉 종가 자체가 기준가이므로 그 전일 일봉이 전일 종가다.)
    const prevKrw = prevCloseFor(ref, latest, prev);
    const chgMain = changeFromPrevClose(goldKrw, prevKrw);
    const krxActual = ref ? (ref.krx_price !== undefined ? ref.krx_price : ref.krx_actual) : null;
    const theoryPrice = ref ? (ref.theoretical_price !== undefined ? ref.theoretical_price : null) : Number(latest.gold_krw_theory !== undefined && latest.gold_krw_theory !== null ? latest.gold_krw_theory : latest.gold_krw);
    const premiumPct = ref ? (ref.premium_pct !== undefined && ref.premium_pct !== null ? ref.premium_pct : null) : null;
    const premiumKrw = (krxActual && theoryPrice) ? Math.round(Number(krxActual) - Number(theoryPrice)) : null;
    const isFallback = krxActual === null || krxActual === undefined;
    const friction = frictionPct(settings.slippage_pct, settings.slippage_enabled);
    const be = roundTripBreakEven(goldKrw, settings);

    // v2.4.0 — 로그인 사용자: 내 실제 자동매매 계좌(user_auto_*)로 데스크 봇 보드·리스크·최근 자동매매를 구성(×배율 환산 제거)
    let userCore = null;
    if (user) {
      try {
        const myBotStates = await loadUserBotStatesUser(env, user.id);
        const morningTp = buildMorningTp(myBotStates, settings, goldKrw, user);
        userCore = await buildUserAutoCore(env, user, {
          now: new Date(), today, price: goldKrw, latestDailyPrice: latest ? Number(latest.gold_krw) : null,
          ref, settings, ruleBySid, commonRules, myBotStates, morningTp, nextPredictionDate: nextPredictionDate(),
        });
      } catch (e) {
        userCore = null;
        try { console.error('[USER_AUTO_CORE_SKIPPED]', e && e.message ? e.message : e); } catch (_) { /* ignore */ }
      }
    }

    // 데스크 '전략 봇 보드' 요약 — 4대 봇 현재 자산·수익률·상태 (계좌 + 실시간 기준가 평가)
    //  v2.1.2 — 로그인 사용자 initial_seed 기준으로 금액(원)·보유 g 만 환산, 수익률은 벤치마크 기준 그대로
    const deskBots = userCore ? userCore.accounts.map((a) => {
      const meta = STRATEGY_META[a.strategy_id] || {};
      let st = 'NORMAL';
      if (Number(a.paused)) st = 'PAUSED';
      else if (Number(a.cooldown_days_left) > 0) st = 'COOLDOWN';
      else if (Number(a.defensive)) st = 'DEFENSIVE';
      return {
        strategy_id: a.strategy_id, name: a.name || meta.name || a.strategy_id, badge: meta.badge || '',
        risk_managed: !!meta.riskManaged,
        initial_capital: a.initial_capital, equity: a.equity, cum_return_pct: a.cum_return_pct,
        grams: a.grams, trade_count: a.trade_count,
        paused: Number(a.paused || 0), status: st, status_label: STATUS_LABELS[st] || st,
        cooldown_days_left: Number(a.cooldown_days_left || 0), fee_brake: Number(a.fee_brake || 0),
      };
    }) : STRATEGY_IDS.map((sid) => {
      const a = acctBySid[sid];
      if (!a) return null;
      const sc = scaleFor(a);
      const baseInitial = Number(a.initial_capital) || 1;
      const baseEquity = Number(a.cash_krw) + Number(a.grams) * goldKrw;
      const equity = sc === 1 ? baseEquity : scaleKrw(baseEquity, sc);
      const grams = sc === 1 ? Number(a.grams || 0) : scaleGrams(Number(a.grams || 0), sc);
      const initial = sc === 1 ? baseInitial : scaleKrw(baseInitial, sc);
      let st = 'NORMAL';
      if (Number(a.paused)) st = 'PAUSED';
      else if (Number(a.cooldown_days_left) > 0) st = 'COOLDOWN';
      else if (Number(a.defensive)) st = 'DEFENSIVE';
      const meta = STRATEGY_META[sid] || {};
      return {
        strategy_id: sid, name: a.name || meta.name || sid, badge: meta.badge || '',
        risk_managed: !!meta.riskManaged,
        initial_capital: initial,
        equity, cum_return_pct: round2((baseEquity / baseInitial - 1) * 100),
        grams, trade_count: Number(a.trade_count || 0),
        paused: Number(a.paused || 0), status: st, status_label: STATUS_LABELS[st] || st,
        cooldown_days_left: Number(a.cooldown_days_left || 0), fee_brake: Number(a.fee_brake || 0),
      };
    }).filter(Boolean);

    // 오늘의 신호: 오늘 장전 확정 예측이 있으면 그것, 없으면 참고(draft) 신호
    let signal;
    if (todayPred) {
      signal = {
        confirmed: true, source: 'prediction', predict_date: todayPred.predict_date,
        generated_at: todayPred.generated_at, as_of_date: latest.trade_date,
        price_basis: Number(todayPred.price_basis),
        composite_score: Number(todayPred.composite_score), quant_score: Number(todayPred.quant_score),
        news_score: Number(todayPred.news_score), signal: todayPred.signal, signal_label: todayPred.signal_label,
        expected_move_pct: Number(todayPred.expected_move_pct), expected_signed_pct: Number(todayPred.expected_signed_pct),
        expected_low_pct: Number(todayPred.expected_low_pct), expected_high_pct: Number(todayPred.expected_high_pct),
        fee_roundtrip_pct: ROUNDTRIP_PCT, fee_edge_pct: Number(todayPred.fee_edge_pct),
        friction_pct: Number(todayPred.friction_pct), passes_fee: Number(todayPred.passes_fee),
        passes_friction: Number(todayPred.passes_friction), confidence: Number(todayPred.confidence),
        vol20_pct: todayPred.vol20_pct === null ? null : Number(todayPred.vol20_pct),
        reasons: [todayPred.reason1, todayPred.reason2, todayPred.reason3],
        quant_parts: draft ? safeParse(draft.quant_json, {}) : {},
        news_meta: draft ? safeParse(draft.news_meta_json, {}) : {},
      };
    } else if (draft) {
      signal = {
        confirmed: false, source: 'draft', predict_date: null, generated_at: draft.generated_at,
        as_of_date: draft.as_of_date, price_basis: Number(draft.price_basis),
        composite_score: Number(draft.composite_score), quant_score: Number(draft.quant_score),
        news_score: Number(draft.news_score), signal: draft.signal, signal_label: draft.signal_label,
        expected_move_pct: Number(draft.expected_move_pct), expected_signed_pct: Number(draft.expected_signed_pct),
        expected_low_pct: Number(draft.expected_low_pct), expected_high_pct: Number(draft.expected_high_pct),
        fee_roundtrip_pct: Number(draft.fee_roundtrip_pct), fee_edge_pct: Number(draft.fee_edge_pct),
        friction_pct: Number(draft.friction_pct), passes_fee: Number(draft.passes_fee),
        passes_friction: Number(draft.passes_friction), confidence: Number(draft.confidence),
        vol20_pct: draft.vol20_pct === null ? null : Number(draft.vol20_pct),
        reasons: [draft.reason1, draft.reason2, draft.reason3],
        quant_parts: safeParse(draft.quant_json, {}), news_meta: safeParse(draft.news_meta_json, {}),
      };
    } else {
      signal = null;
    }

    // 오늘 4단계 진행 상태 (trade 단계는 성공한 trade 실행이 있을 때만 'no_trade')
    const tradeRunOk = !!tradeRun && tradeRun.status === 'ok';
    const scopeTradeRunOk = userCore ? (!!(userCore.user_auto_runs_today && userCore.user_auto_runs_today.trade_ok) || tradeRunOk) : tradeRunOk;
    const scopeTradesToday = userCore ? Number(userCore.user_auto_trades_today || 0) : tradesToday;
    const scopeSnapshotToday = userCore ? !!userCore.equity_series.find((x) => x.date === today) : snapshotToday;
    const phases = {
      premarket: todayPred ? 'done' : 'pending',
      open_check: todayCheck ? (todayCheck.status === 'overheated' ? 'overheated' : 'done') : 'pending',
      trade: scopeTradesToday > 0 ? 'done' : (scopeTradeRunOk && todayPred ? 'no_trade' : 'pending'),
      settle: scopeSnapshotToday ? 'done' : 'pending',
    };
    const recentTrades = userCore
      ? (userCore.user_auto_trades_all || []).slice().sort((a, b) => Number(b.id) - Number(a.id)).slice(0, 6).map((t) => ({
        id: t.id, strategy_id: t.bot_id, trade_date: t.trade_date, executed_at: t.executed_at,
        timing: t.timing, side: t.side, grams: Number(t.grams), ref_price: Number(t.ref_price),
        fill_price: Number(t.fill_price), slippage_krw: Number(t.slippage_krw || 0),
        gross_krw: Number(t.gross_krw), fee_krw: Number(t.fee_krw), net_krw: Number(t.net_krw),
        realized_pnl_krw: t.realized_pnl_krw === null || t.realized_pnl_krw === undefined ? null : Number(t.realized_pnl_krw),
        reason: t.reason, note: t.note, signal: t.signal,
      })) : recentTradesBench;

    // 리스크 요약
    const riskBots = userCore ? userCore.risk_states.map((s) => ({
      strategy_id: s.strategy_id, name: s.name, status: s.status, status_label: s.statusLabel,
      pause_reason: s.pause_reason || null, paused_at: s.paused_at || null,
      cooldown_days_left: Number(s.cooldown_days_left || 0), fee_brake: Number(s.fee_brake || 0),
      to_circuit_loss_pp: s.to_circuit_loss_pp, to_circuit_mdd_pp: s.to_circuit_mdd_pp, to_defensive_pp: s.to_defensive_pp,
    })) : MANAGED_IDS.map((sid) => {
      const a = acctBySid[sid];
      if (!a) return null;
      const rules = ruleBySid[sid] || commonRules;
      const equity = snapBySid[sid] ? Number(snapBySid[sid].equity_krw) : Number(a.cash_krw) + Number(a.grams) * goldKrw;
      const baseline = (a.risk_baseline_equity !== null && a.risk_baseline_equity !== undefined) ? Number(a.risk_baseline_equity) : Number(a.initial_capital);
      const cumRisk = round2((equity / baseline - 1) * 100);
      const peak = Math.max(Number(a.peak_equity || baseline), equity);
      const dd = peak > 0 ? round2((equity / peak - 1) * 100) : 0;
      let status = 'NORMAL';
      if (Number(a.paused)) status = 'PAUSED';
      else if (Number(a.cooldown_days_left) > 0) status = 'COOLDOWN';
      else if (Number(a.defensive)) status = 'DEFENSIVE';
      return {
        strategy_id: sid, name: a.name, status, status_label: STATUS_LABELS[status],
        pause_reason: a.pause_reason || null, paused_at: a.paused_at || null,
        cooldown_days_left: Number(a.cooldown_days_left || 0),
        fee_brake: Number(a.fee_brake || 0),
        to_circuit_loss_pp: round2(cumRisk + rules.circuit_loss_pct),
        to_circuit_mdd_pp: round2(dd + rules.circuit_mdd_pct),
        to_defensive_pp: round2(cumRisk + rules.defensive_loss_pct),
      };
    }).filter(Boolean);

    const slipRound = settings.slippage_enabled ? round2(settings.slippage_pct * 2) : 0;
    const nextPred = nextPredictionDate();

    const payload = {
      ok: true, version: VERSION, kstNow: ms.kstNow, market_status: ms,
      account_scope: userCore ? 'user' : 'benchmark',
      auto_settings: userCore ? userCore.auto_settings : null,
      catchup,
      catchup_recent: catchupRecent,
      seed_scale: userCore ? 1 : globalScale,
      display_seed: userCore ? userCore.display_seed : seedInfo.displaySeed,
      base_seed: userCore ? userCore.base_seed : seedInfo.baseSeed,
      user_seed: userCore ? userCore.user_seed : seedInfo.userSeed,
      user: user ? { id: user.id, username: user.username, display_name: user.display_name } : null,
      price: {
        gold_krw: goldKrw, prev_gold_krw: prevKrw,
        last_close_krw: latest ? Number(latest.gold_krw) : null,
        last_close_date: latest ? latest.trade_date : null,
        change_krw: chgMain.change_krw,
        change_pct: chgMain.change_pct,
        as_of_date: ref ? ref.trade_date : latest.trade_date,
        price_as_of: ref ? ref.price_as_of : latest.trade_date,
        price_as_of_is_date: ref ? ref.source_kind === 'daily_close' : true,
        quote_time: ref ? ref.quote_time || null : null,
        source: ref ? ref.source_kind : (latest.price_source === 'krx' ? 'daily_close' : 'theoretical'),
        source_kind: ref ? ref.source_kind : 'daily_close',
        source_label: ref ? ref.source_label : 'KRX 종가 기준',
        price_kind: isFallback ? 'theoretical' : 'krx',
        is_fallback: isFallback,
        krx_price: krxActual === undefined ? null : krxActual,
        theoretical_price: theoryPrice,
        premium_pct: premiumPct,
        premium_krw: premiumKrw,
        krx_source: '네이버 증권 KRX 금시장 금 99.99% 1g (M04020000)',
        source_note: isFallback
          ? 'KRX 금현물 시세를 불러오지 못해 Yahoo Finance 이론 환산가(GC=F × USD/KRW ÷ 31.1034768)로 대체 표시하고 있습니다. 실제 KRX 체결가와 차이(괴리율)가 있을 수 있습니다.'
          : '한국거래소(KRX) 금시장 금 99.99% 1g 실제 체결가입니다. 국제 이론가(GC=F × USD/KRW ÷ 31.1034768)와의 괴리율을 함께 표시합니다.',
        usd_oz: ref ? ref.gold_usd : Number(latest.gold_usd),
        usdkrw: ref ? ref.usdkrw : Number(latest.usdkrw),
        tick: TICK, formula: '국제 이론가 = (GC=F × USD/KRW) ÷ 31.1034768 → 10원 호가 반올림',
        krx_actual: krxActual, krx_premium_pct: premiumPct,
        spark: hist.map((h) => (h.gold_krw === null || h.gold_krw === undefined ? null : Number(h.gold_krw))),
        spark_dates: hist.map((h) => h.trade_date),
        mom5_pct: latest.mom5_pct === null ? null : Number(latest.mom5_pct),
        mom20_pct: latest.mom20_pct === null ? null : Number(latest.mom20_pct),
        vol20_pct: latest.vol20_pct === null ? null : Number(latest.vol20_pct),
        quant_score: latest.quant_score === null ? null : Number(latest.quant_score),
      },
      bots: deskBots,
      risk_rules: commonRules,
      indicators,
      signal,
      settings: {
        slippage_enabled: settings.slippage_enabled, slippage_pct: settings.slippage_pct,
        slippage_min_krw: settings.slippage_min_krw, open_check_gap_pct: settings.open_check_gap_pct,
      },
      calendar: {
        holidays: KRX_HOLIDAYS,
        today,
        next_trading_day: ms.next_trading_day,
        next_prediction_date: nextPred,
        guard_pct: settings.open_check_gap_pct,
      },
      fee: {
        buy_pct: FEE_PCT, sell_pct: FEE_PCT, roundtrip_pct: ROUNDTRIP_PCT, tax_pct: TAX_PCT,
        slippage_enabled: settings.slippage_enabled, slippage_pct: settings.slippage_pct,
        slippage_min_krw: settings.slippage_min_krw,
        slip_roundtrip_pct: slipRound,
        friction_pct: round2(friction),
        actual_break_even_price: be ? be.break_even_ref : null,
        actual_break_even_rise_pct: be ? be.rise_pct : null,
        actual_break_even_buy_fill: be ? be.buy_fill : null,
        // 손익분기 통일 필드(portfolio.js 와 동일 이름·동일 계산)
        break_even_price: be ? be.break_even_ref : null,
        break_even_rise_pct: be ? be.rise_pct : null,
        break_even_cost_1g: be ? be.cost_1g : null,
        break_even_fee_text: '수수료만 계산 시 +0.44% 이상 상승해야 본전',
        break_even_text: breakEvenText(be, settings),
        tax_note: '매매차익 비과세(0%) · 실물 인출 시 부가세 10% 별도 안내',
        unit_note: '거래 단위 1g 정수 · 호가 단위 10원 · 장 운영 평일 09:00~15:30 KST',
      },
      forward: {
        start_date: userCore ? userCore.start_date : startDate,
        trading_days_completed: userCore ? userCore.trading_days_completed : tradingDays,
        day_label: userCore ? userCore.day_label : `D+${tradingDays}`,
        status: (userCore ? userCore.trading_days_completed : tradingDays) === 0 ? 'waiting' : 'running',
        snapshot_today: scopeSnapshotToday,
        first_prediction_pending: Number(predCount.total || 0) === 0,
        next_prediction_date: nextPred,
        prediction_stats: {
          total: Number(predCount.total || 0), evaluated: Number(predCount.evaluated || 0),
          hits: Number(predCount.hits || 0),
          hit_rate_pct: Number(predCount.evaluated || 0) > 0 ? round2(Number(predCount.hits) / Number(predCount.evaluated) * 100) : null,
          pending: Number(predCount.total || 0) - Number(predCount.evaluated || 0),
        },
        today: {
          date: today, prediction: todayPred ? { signal: todayPred.signal, signal_label: todayPred.signal_label, composite_score: Number(todayPred.composite_score), generated_at: todayPred.generated_at } : null,
          open_check: todayCheckOut, trades_today: scopeTradesToday,
          trade_run_status: tradeRun ? tradeRun.status : null,
          phases,
          step_triggers: stepTriggers,
          catchup_used: Object.values(stepTriggers).includes('catchup'),
        },
        recent_predictions: recentPreds.slice(-4).reverse().map((p) => ({
          predict_date: p.predict_date, generated_at: p.generated_at, signal: p.signal, signal_label: p.signal_label,
          composite_score: Number(p.composite_score), expected_move_pct: p.expected_move_pct === null ? null : Number(p.expected_move_pct),
          reason3: p.reason3 || null,
          actual_return_pct: p.actual_return_pct === null ? null : Number(p.actual_return_pct),
          hit: p.hit === null ? null : Number(p.hit), evaluated_at: p.evaluated_at,
        })),
        recent_trades: recentTrades,
        schedule: SCHEDULE,
      },
      risk_summary: {
        bots: riskBots,
        paused_count: riskBots.filter((b) => b.status === 'PAUSED').length,
        recent_events: userCore ? [] : riskEvents.map((e) => ({ id: e.id, strategy_id: e.strategy_id, event_at: e.event_at, code: e.code, message: e.message })),
      },
      news_preview: {
        count: Number(newsAgg.c || 0), collected_at: newsAgg.last || null,
        counts: { total: Number(newsAgg.c || 0), pos: Number(newsAgg.pos || 0), neg: Number(newsAgg.neg || 0), neu: Number(newsAgg.neu || 0) },
        news_score: draft ? Number(draft.news_score) : null,
        items: newsPreview.map((n) => ({
          url_hash: n.url_hash, title: n.title, title_ko: (n.title_ko && String(n.title_ko).trim()) || null,
          link: n.link, source: n.source, lang: n.lang || null, published_at: n.published_at,
          sentiment_score: n.sentiment_score === null ? null : Number(n.sentiment_score), sentiment_label: n.sentiment_label,
        })),
      },
    };
    return jsonResponse(payload);
  } catch (e) {
    return serverError('DASHBOARD_FAILED', e);
  }
}
