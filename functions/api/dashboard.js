// 데스크(대시보드) API — 현재 금 1g 추정가 · 오늘의 신호 · 거시 지표 5종 · 수수료 · 포워드 현황
import {
  VERSION, FEE_PCT, ROUNDTRIP_PCT, TAX_PCT, TICK, SCHEDULE, MANAGED_IDS, STATUS_LABELS,
  frictionPct, kstDateStr, kstIso, marketStatus, jsonResponse, errorResponse, readSettings, normalizeRules,
} from '../_lib/domain.js';

function pctChange(v, prev) {
  if (v === null || v === undefined || !prev) return null;
  return Math.round(((Number(v) / Number(prev) - 1) * 100) * 100) / 100;
}
function round2(n) { return Math.round(Number(n || 0) * 100) / 100; }
function safeParse(s, fb) { try { return s ? JSON.parse(s) : fb; } catch (e) { return fb; } }

export async function onRequestGet(context) {
  const { env } = context;
  try {
    const today = kstDateStr();
    const ms = marketStatus();
    const settings = await readSettings(env);
    const stmts = [
      env.DB.prepare('SELECT * FROM daily_prices ORDER BY trade_date DESC LIMIT 1'),
      env.DB.prepare('SELECT * FROM daily_prices ORDER BY trade_date DESC LIMIT 1 OFFSET 1'),
      env.DB.prepare('SELECT trade_date, gold_usd, usdkrw, dxy, us10y, vix, gold_krw, quant_score FROM daily_prices ORDER BY trade_date DESC LIMIT 30'),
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
      env.DB.prepare('SELECT COUNT(*) AS c, MAX(collected_at) AS last FROM news'),
      env.DB.prepare('SELECT url_hash, title, link, source, published_at, sentiment_score, sentiment_label FROM news ORDER BY published_at DESC LIMIT 4'),
      env.DB.prepare('SELECT COUNT(DISTINCT trade_date) AS n FROM forward_daily_snapshots'),
      env.DB.prepare('SELECT * FROM risk_events ORDER BY id DESC LIMIT 6'),
      env.DB.prepare('SELECT 1 AS x FROM forward_daily_snapshots WHERE trade_date = ? LIMIT 1').bind(today),
    ];
    const res = await env.DB.batch(stmts);
    const r = (i) => res[i].results || [];
    const latest = r(0)[0] || null;
    const prev = r(1)[0] || null;
    const hist = r(2).slice().reverse();
    const draft = r(3)[0] || null;
    const todayPred = r(4)[0] || null;
    const recentPreds = r(5).slice().reverse();
    const todayCheck = r(6)[0] || null;
    const predCount = r(7)[0] || { total: 0, evaluated: 0, hits: 0 };
    const accounts = r(8);
    const ruleRows = r(9);
    const tradesToday = Number((r(10)[0] || {}).n || 0);
    const latestSnaps = r(11);
    const newsAgg = r(12)[0] || { c: 0, last: null };
    const newsPreview = r(13);
    const distinctSnaps = Number((r(14)[0] || {}).n || 0);
    const riskEvents = r(15);
    const snapshotToday = r(16).length > 0;

    if (!latest) {
      return errorResponse('NO_MARKET_DATA', '시세 데이터가 아직 적재되지 않았습니다. 파이프라인을 먼저 실행하세요.', 503);
    }

    const acctBySid = {}; accounts.forEach((a) => { acctBySid[a.strategy_id] = a; });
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

    const goldKrw = Number(latest.gold_krw);
    const prevKrw = prev ? Number(prev.gold_krw) : null;
    const krxActual = latest.gold_krw_krx !== null && latest.gold_krw_krx !== undefined ? Number(latest.gold_krw_krx) : null;
    const friction = frictionPct(settings.slippage_pct, settings.slippage_enabled);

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

    // 오늘 4단계 진행 상태
    const phases = {
      premarket: todayPred ? 'done' : 'pending',
      open_check: todayCheck ? (todayCheck.status === 'overheated' ? 'overheated' : 'done') : 'pending',
      trade: tradesToday > 0 ? 'done' : (snapshotToday && todayPred ? 'no_trade' : 'pending'),
      settle: snapshotToday ? 'done' : 'pending',
    };

    // 리스크 요약
    const riskBots = MANAGED_IDS.map((sid) => {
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

    const payload = {
      ok: true, version: VERSION, kstNow: ms.kstNow, market_status: ms,
      price: {
        gold_krw: goldKrw, prev_gold_krw: prevKrw,
        change_krw: prevKrw ? goldKrw - prevKrw : null,
        change_pct: prevKrw ? round2((goldKrw / prevKrw - 1) * 100) : null,
        as_of_date: latest.trade_date,
        source: latest.price_source || 'theoretical',
        source_label: krxActual !== null ? 'KRX 공식 종가 기준' : '이론 환산가 기준',
        source_note: krxActual !== null
          ? '한국거래소 금시장 1g 공식 종가와 비교한 괴리율을 함께 표시합니다.'
          : 'KRX 공개 시세 조회가 불가해 Yahoo Finance(GC=F × USD/KRW ÷ 31.1034768) 이론 환산가를 10원 호가로 반올림해 표시합니다. 실제 KRX 체결가와 차이(괴리율)가 있을 수 있습니다.',
        usd_oz: Number(latest.gold_usd), usdkrw: Number(latest.usdkrw),
        tick: TICK, formula: '(GC=F × USD/KRW) ÷ 31.1034768 → 10원 단위 반올림',
        krx_actual: krxActual, krx_premium_pct: latest.premium_pct === null || latest.premium_pct === undefined ? null : Number(latest.premium_pct),
        mom5_pct: latest.mom5_pct === null ? null : Number(latest.mom5_pct),
        mom20_pct: latest.mom20_pct === null ? null : Number(latest.mom20_pct),
        vol20_pct: latest.vol20_pct === null ? null : Number(latest.vol20_pct),
        quant_score: latest.quant_score === null ? null : Number(latest.quant_score),
      },
      indicators,
      signal,
      fee: {
        buy_pct: FEE_PCT, sell_pct: FEE_PCT, roundtrip_pct: ROUNDTRIP_PCT, tax_pct: TAX_PCT,
        slippage_enabled: settings.slippage_enabled, slippage_pct: settings.slippage_pct,
        slippage_min_krw: settings.slippage_min_krw,
        slip_roundtrip_pct: settings.slippage_enabled ? round2(settings.slippage_pct * 2) : 0,
        friction_pct: round2(friction),
        break_even_fee_text: '최소 +0.44% 이상 상승해야 본전 (수수료만)',
        break_even_text: `최소 +${round2(friction).toFixed(2)}% 이상 상승해야 본전 (수수료 0.44% + 슬리피지 약 ${round2(friction - 0.44).toFixed(2)}%)`,
        tax_note: '매매차익 비과세(0%) · 실물 인출 시 부가세 10% 별도 안내',
        unit_note: '거래 단위 1g 정수 · 호가 단위 10원 · 장 운영 평일 09:00~15:30 KST',
      },
      forward: {
        start_date: startDate,
        trading_days_completed: tradingDays,
        day_label: `D+${tradingDays}`,
        status: tradingDays === 0 ? 'waiting' : 'running',
        snapshot_today: snapshotToday,
        first_prediction_pending: Number(predCount.total || 0) === 0,
        prediction_stats: {
          total: Number(predCount.total || 0), evaluated: Number(predCount.evaluated || 0),
          hits: Number(predCount.hits || 0),
          hit_rate_pct: Number(predCount.evaluated || 0) > 0 ? round2(Number(predCount.hits) / Number(predCount.evaluated) * 100) : null,
          pending: Number(predCount.total || 0) - Number(predCount.evaluated || 0),
        },
        today: {
          date: today, prediction: todayPred ? { signal: todayPred.signal, signal_label: todayPred.signal_label, composite_score: Number(todayPred.composite_score), generated_at: todayPred.generated_at } : null,
          open_check: todayCheck, trades_today: tradesToday,
          phases,
        },
        recent_predictions: recentPreds.slice(-4).reverse().map((p) => ({
          predict_date: p.predict_date, generated_at: p.generated_at, signal: p.signal, signal_label: p.signal_label,
          composite_score: Number(p.composite_score), actual_return_pct: p.actual_return_pct === null ? null : Number(p.actual_return_pct),
          hit: p.hit === null ? null : Number(p.hit), evaluated_at: p.evaluated_at,
        })),
        schedule: SCHEDULE,
      },
      risk_summary: {
        bots: riskBots,
        paused_count: riskBots.filter((b) => b.status === 'PAUSED').length,
        recent_events: riskEvents.map((e) => ({ id: e.id, strategy_id: e.strategy_id, event_at: e.event_at, code: e.code, message: e.message })),
      },
      news_preview: {
        count: Number(newsAgg.c || 0), collected_at: newsAgg.last || null,
        news_score: draft ? Number(draft.news_score) : null,
        items: newsPreview.map((n) => ({
          url_hash: n.url_hash, title: n.title, link: n.link, source: n.source, published_at: n.published_at,
          sentiment_score: n.sentiment_score === null ? null : Number(n.sentiment_score), sentiment_label: n.sentiment_label,
        })),
      },
    };
    return jsonResponse(payload);
  } catch (e) {
    return errorResponse('DASHBOARD_FAILED', String(e && e.message || e), 500);
  }
}
