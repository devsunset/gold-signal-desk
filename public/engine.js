// gold-signal-desk — 규칙 엔진 (브라우저 즉시 백테스트 재계산용, scripts/gold_core.py 와 동일 규칙)
// 1g 정수 · 10원 호가 · 수수료 0.22%/0.22% · 슬리피지 0.05%(최소 10원) · 하루 최대 1회 · 리스크 안전장치

export const TICK = 10;
export const FEE_RATE = 0.0022;
export const FEE_PCT = 0.22;
export const ROUNDTRIP_PCT = 0.44;
export const EXPECTED_MOVE_MULT = 0.8;
export const EXPECTED_HORIZON_DAYS = 5;
// 단순 AI 신호 봇: 관망 구간(±15) 안의 미세 신호로는 거래하지 않는다(횡보장 수수료 촐사 방지).
export const AI_SIGNAL_BAND = 15.0;
// v2.4.0 — 사용자별 매매 성향(risk profile): 오버나이트 갭 컨셉(전날 매수 → 다음 아침 목표가 익절)에 맞춘 매수 기준선.
//   scripts/gold_core.py 와 같은 값. balanced = 기본값(30 / 30·마진 0.9 / DCA 5·35), conservative 더 엄격, aggressive = 기존 v2.3.0.
export const RISK_PROFILES = ['conservative', 'balanced', 'aggressive'];
export const DEFAULT_RISK_PROFILE = 'balanced';
export const RISK_PROFILE_LABELS = { conservative: '보수적', balanced: '균형', aggressive: '적극적' };
export const RISK_PROFILE_THRESHOLDS = {
  conservative: { ai_buy_score: 35, ai_sell_score: 15, fee_guard_score: 35, fee_guard_margin_pct: 1.0, dca_min_score: 10, dca_strong_score: 35 },
  balanced: { ai_buy_score: 30, ai_sell_score: 15, fee_guard_score: 30, fee_guard_margin_pct: 0.9, dca_min_score: 5, dca_strong_score: 35 },
  aggressive: { ai_buy_score: 15, ai_sell_score: 15, fee_guard_score: 25, fee_guard_margin_pct: 1.0, dca_min_score: 0, dca_strong_score: 25 },
};
export function normalizeRiskProfile(v) {
  const s = String(v === null || v === undefined ? '' : v).trim().toLowerCase();
  return RISK_PROFILES.includes(s) ? s : DEFAULT_RISK_PROFILE;
}
export function riskProfileThresholds(profile) {
  return { ...RISK_PROFILE_THRESHOLDS[normalizeRiskProfile(profile)] };
}
export function riskProfileParams(profile) {
  const p = riskProfileThresholds(profile);
  return { ...p, take_profit_pct: DEFAULT_TAKE_PROFIT_PCT, stop_loss_pct: DEFAULT_STOP_LOSS_PCT, profile: normalizeRiskProfile(profile) };
}
export const DEFAULT_INITIAL_CAPITAL = 10000000;
export const DEFAULT_FEE_GUARD_MARGIN_PCT = 1.0;
export const DEFAULT_TAKE_PROFIT_PCT = 5.0;
export const DEFAULT_STOP_LOSS_PCT = 3.0;
// v2.1.3 — 백테스트 파라미터 범위(UI 슬라이더·Functions domain.js·Python gold_core.py 공통)
export const TAKE_PROFIT_MIN_PCT = 0.5;
export const TAKE_PROFIT_MAX_PCT = 30.0;
export const STOP_LOSS_MIN_PCT = 0.5;
export const STOP_LOSS_MAX_PCT = 20.0;
export function clampNumOr(v, lo, hi, dflt) {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(hi, Math.max(lo, n));
}
export function clampTakeProfitPct(v) { return clampNumOr(v, TAKE_PROFIT_MIN_PCT, TAKE_PROFIT_MAX_PCT, DEFAULT_TAKE_PROFIT_PCT); }
export function clampStopLossPct(v) { return clampNumOr(v, STOP_LOSS_MIN_PCT, STOP_LOSS_MAX_PCT, DEFAULT_STOP_LOSS_PCT); }
// v2.1.0 — 아침 급등 목표가 익절 (보유 중 관리 봇이 평단 대비 +N%에 닿으면 전량 익절)
export const DEFAULT_MORNING_TP_ENABLED = true;
export const DEFAULT_MORNING_TP_PCT = 3.0;
export const DEFAULT_SLIPPAGE_ENABLED = true;
export const DEFAULT_SLIPPAGE_PCT = 0.05;
export const DEFAULT_SLIPPAGE_MIN_KRW = 10;

export const STRATEGIES = [
  { id: 'buy_hold', name: '단순 보유 · 기준선', badge: '기준선', riskManaged: false },
  { id: 'ai_signal', name: '단순 AI 신호 봇', badge: '공격형', riskManaged: true },
  { id: 'fee_guard', name: '수수료 방어형 봇', badge: '핵심 추천', riskManaged: true },
  { id: 'momentum_dca', name: '분할·모멘텀 봇', badge: '분할형', riskManaged: true },
];
export const STRATEGY_IDS = STRATEGIES.map((s) => s.id);
const STRATEGY_BY_ID = Object.fromEntries(STRATEGIES.map((s) => [s.id, s]));

export const DEFAULT_RISK_RULES = {
  enabled: 1,
  max_consecutive_stops: 2,
  cooldown_days: 3,
  defensive_loss_pct: 3.0,
  defensive_size_cut_pct: 50.0,
  circuit_loss_pct: 5.0,
  circuit_mdd_pct: 7.0,
  fee_window_days: 20,
  fee_brake_pct: 1.5,
  fee_brake_score_boost: 10.0,
  liquidate_on_pause: 0,
};

export function mergeRiskRules(base) {
  const r = { ...DEFAULT_RISK_RULES };
  if (base) for (const k of Object.keys(r)) if (base[k] !== undefined && base[k] !== null) r[k] = base[k];
  return r;
}

export function roundTick(x) { return Math.round(Number(x) / TICK) * TICK; }
export function ceilTick(x) { return Math.ceil(Number(x) / TICK - 1e-9) * TICK; }
export function floorTick(x) { return Math.floor(Number(x) / TICK + 1e-9) * TICK; }
export function calcFee(gross) { return Math.floor((Math.trunc(gross) * 22 + 5000) / 10000); }

export function slippageAdjust(refPrice, side, enabled = true, pct = DEFAULT_SLIPPAGE_PCT, minKrw = DEFAULT_SLIPPAGE_MIN_KRW) {
  const ref = Math.trunc(refPrice);
  if (!enabled) return { fill: ref, slip: 0 };
  const p = Math.max(0, Number(pct) || 0);
  const mn = Math.max(0, Number(minKrw) || 0);
  const adj = Math.max(ref * p / 100, mn);
  let fill;
  if (side === 'buy') {
    fill = ceilTick(ref + adj);
    if (fill <= ref) fill = ref + TICK;
  } else {
    fill = floorTick(ref - adj);
    if (fill >= ref) fill = Math.max(TICK, ref - TICK);
    if (fill <= 0) fill = TICK;
  }
  return { fill, slip: Math.abs(fill - ref) };
}

export function maxBuyGrams(cash, fillPrice) {
  if (fillPrice <= 0 || cash <= 0) return 0;
  return Math.floor((Math.trunc(cash) * 10000) / (Math.trunc(fillPrice) * 10022));
}
export function buyCost(grams, fillPrice) {
  const gross = Math.trunc(grams) * Math.trunc(fillPrice);
  const fee = calcFee(gross);
  return { gross, fee, total: gross + fee };
}
export function sellProceeds(grams, fillPrice) {
  const gross = Math.trunc(grams) * Math.trunc(fillPrice);
  const fee = calcFee(gross);
  return { gross, fee, proceeds: gross - fee };
}

// ---------------------------------------------------------------------------
// 손익분기 (실제 호가·수수료 반올림 반영) — functions/_lib/domain.js · scripts/gold_core.py 와 동일 규칙
// ---------------------------------------------------------------------------
function beSettings(settings) {
  const s = settings || {};
  return {
    enabled: s.slippage_enabled !== undefined ? !!s.slippage_enabled : DEFAULT_SLIPPAGE_ENABLED,
    pct: s.slippage_pct !== undefined ? Number(s.slippage_pct) : DEFAULT_SLIPPAGE_PCT,
    minKrw: s.slippage_min_krw !== undefined ? Number(s.slippage_min_krw) : DEFAULT_SLIPPAGE_MIN_KRW,
  };
}

/** 평단(1g당, 수수료·매수 슬리피지 포함) 이상이 되는 최소 매도 기준가(10원 호가). */
export function breakEvenSellRef(avgCostPerGram, settings = {}) {
  const avg = Number(avgCostPerGram) || 0;
  if (avg <= 0) return null;
  const { enabled, pct, minKrw } = beSettings(settings);
  let ref = ceilTick(avg);
  for (let i = 0; i < 400; i += 1) {
    const { fill } = slippageAdjust(ref, 'sell', enabled, pct, minKrw);
    const { proceeds } = sellProceeds(1, fill);
    if (proceeds >= avg) return ref;
    ref += TICK;
  }
  return null;
}

/** 현재 기준가에서 1g 매수 직후 본전이 되는 실제 매도 기준가와 상승률(%) */
export function roundTripBreakEven(refPrice, settings = {}) {
  const ref = Math.trunc(Number(refPrice) || 0);
  if (ref <= 0) return null;
  const { enabled, pct, minKrw } = beSettings(settings);
  const { fill: buyFill } = slippageAdjust(ref, 'buy', enabled, pct, minKrw);
  const { total } = buyCost(1, buyFill);
  const beRef = breakEvenSellRef(total, { slippage_enabled: enabled, slippage_pct: pct, slippage_min_krw: minKrw });
  if (!beRef) return null;
  return {
    ref, buy_fill: buyFill, cost_1g: total,
    break_even_ref: beRef,
    rise_pct: Math.round((beRef / ref - 1) * 10000) / 100,
  };
}

/** 손익분기 안내 문구 — 데스크·수동매매·계좌 설정 공통 */
export function breakEvenText(be, settings = {}) {
  const { enabled, pct } = beSettings(settings);
  const total = ROUNDTRIP_PCT + (enabled ? pct * 2 : 0);
  const feeTxt = enabled ? `수수료 0.44% + 슬리피지 약 ${(total - 0.44).toFixed(2)}%` : '수수료 0.44% (슬리피지 OFF)';
  if (be && be.break_even_ref) {
    return `손익분기 매도 기준가 ${Number(be.break_even_ref).toLocaleString('ko-KR')}원 (+${Number(be.rise_pct).toFixed(2)}%) — ${feeTxt} (근사 +${total.toFixed(2)}%) · 10원 호가·수수료 반올림 반영`;
  }
  return `손익분기 약 +${total.toFixed(2)}% 상승해야 본전 (${feeTxt}) · 10원 호가·수수료 반올림 반영`;
}

export function expectedMovePct(score, vol20Pct, mult = EXPECTED_MOVE_MULT) {
  const vol = vol20Pct === null || vol20Pct === undefined ? 1.0 : Number(vol20Pct);
  return Math.round((Math.abs(score) / 100) * vol * Math.sqrt(EXPECTED_HORIZON_DAYS) * mult * 10000) / 10000;
}

export function newAccount(initialCapital) {
  return {
    initial_capital: Math.trunc(initialCapital),
    cash_krw: Math.trunc(initialCapital),
    grams: 0, avg_cost: 0.0, realized_pnl_krw: 0, total_fees_krw: 0, trade_count: 0,
    last_buy_price: null, tranche_count: 0, consecutive_stops: 0, cooldown_days_left: 0,
    fee_brake: 0, defensive: 0, peak_equity: Number(initialCapital),
  };
}

export function marketValue(acct, price) { return Math.trunc(acct.cash_krw) + Math.trunc(acct.grams) * Math.trunc(price); }

export function applyBuy(acct, grams, fillPrice) {
  const { gross, fee, total } = buyCost(grams, fillPrice);
  const oldG = acct.grams;
  const oldCost = (acct.avg_cost || 0) * oldG;
  const newG = oldG + grams;
  acct.cash_krw -= total;
  acct.grams = newG;
  acct.avg_cost = newG ? (oldCost + total) / newG : 0;
  acct.total_fees_krw += fee;
  acct.trade_count += 1;
  return {
    side: 'buy', grams, fill_price: fillPrice, gross_krw: gross, fee_krw: fee, net_krw: total,
    realized_pnl_krw: null, cash_after: acct.cash_krw, grams_after: newG,
    avg_cost_after: Math.round(acct.avg_cost * 10000) / 10000,
  };
}

export function applySell(acct, grams, fillPrice) {
  const { gross, fee, proceeds } = sellProceeds(grams, fillPrice);
  const costBasis = (acct.avg_cost || 0) * grams;
  const realized = Math.round(proceeds - costBasis);
  acct.cash_krw += proceeds;
  acct.grams -= grams;
  acct.total_fees_krw += fee;
  acct.realized_pnl_krw += realized;
  acct.trade_count += 1;
  if (acct.grams <= 0) { acct.grams = 0; acct.avg_cost = 0; }
  return {
    side: 'sell', grams, fill_price: fillPrice, gross_krw: gross, fee_krw: fee, net_krw: proceeds,
    realized_pnl_krw: realized, cash_after: acct.cash_krw, grams_after: acct.grams,
    avg_cost_after: Math.round(acct.avg_cost * 10000) / 10000,
  };
}

export function mddPct(series) {
  if (!series || !series.length) return 0;
  let peak = series[0], worst = 0;
  for (const e of series) {
    if (e > peak) peak = e;
    if (peak > 0) { const dd = (e - peak) / peak * 100; if (dd < worst) worst = dd; }
  }
  return Math.max(0, Math.round(-worst * 100) / 100);
}

/** 최근 window 거래일 구간의 누적 수수료 (tradingDates: 오늘까지의 거래일 배열) */
export function feeWindowSum(feeHistory, tradingDates, window) {
  if (!feeHistory || !feeHistory.length) return 0;
  const w = Math.max(1, Math.trunc(window));
  const cutoff = tradingDates.length >= w ? tradingDates[tradingDates.length - w] : (tradingDates[0] || null);
  if (cutoff === null) return 0;
  let sum = 0;
  for (const [d, f] of feeHistory) if (d >= cutoff) sum += f;
  return sum;
}

export function feeLastWindow(feeHistory, window) {
  if (!feeHistory || !feeHistory.length) return 0;
  const recentDates = [];
  for (let i = feeHistory.length - 1; i >= 0; i -= 1) {
    const d = feeHistory[i][0];
    if (!recentDates.includes(d)) recentDates.push(d);
    if (recentDates.length >= window) break;
  }
  const cutoff = recentDates.length ? recentDates[recentDates.length - 1] : null;
  if (cutoff === null) return 0;
  let sum = 0;
  for (const [d, f] of feeHistory) if (d >= cutoff) sum += f;
  return sum;
}

export function evaluateRisk(acct, rules, equity, peakEquity, feesLastWindowKrw, wasFeeBrake, wasDefensive, baselineEquity) {
  const initial = Number(acct.initial_capital) || 1;
  const baseline = Number(baselineEquity || acct.risk_baseline_equity || initial) || 1;
  const cumReturnPct = Math.round((equity / baseline - 1) * 100 * 10000) / 10000;
  const peak = Math.max(Number(peakEquity || initial), Number(equity));
  const drawdownPct = peak ? Math.round((equity / peak - 1) * 100 * 10000) / 10000 : 0;
  const events = [];
  const res = {
    paused: false, pause_code: null, pause_reason: null,
    circuit_triggered: false, liquidate: false,
    cooldown_active: acct.cooldown_days_left > 0,
    blocked_buy: acct.cooldown_days_left > 0,
    defensive: false, fee_brake: false,
    events, cum_return_pct: cumReturnPct, drawdown_pct: drawdownPct, peak_equity: peak,
  };
  if (Number(rules.enabled === undefined ? 1 : rules.enabled) === 0) {
    res.paused = true; res.pause_code = 'MANUAL';
    res.pause_reason = '사용자 수동 일시정지 상태입니다.';
    return res;
  }
  const lossLimit = -Math.abs(Number(rules.circuit_loss_pct));
  const mddLimit = -Math.abs(Number(rules.circuit_mdd_pct));
  const hitLoss = cumReturnPct <= lossLimit;
  const hitMdd = drawdownPct <= mddLimit;
  if (hitLoss || hitMdd) {
    res.paused = true; res.circuit_triggered = true;
    res.pause_code = (hitLoss && hitMdd) ? 'CIRCUIT_BOTH' : (hitLoss ? 'CIRCUIT_LOSS' : 'CIRCUIT_MDD');
    const bits = [];
    if (hitLoss) bits.push(`손익 기준선 대비 누적 손실 ${cumReturnPct >= 0 ? '+' : ''}${cumReturnPct.toFixed(2)}% ≤ -${Math.abs(Number(rules.circuit_loss_pct)).toFixed(1)}%`);
    if (hitMdd) bits.push(`고점 대비 낙폭 ${drawdownPct >= 0 ? '+' : ''}${drawdownPct.toFixed(2)}% ≤ -${Math.abs(Number(rules.circuit_mdd_pct)).toFixed(1)}%`);
    res.pause_reason = bits.join(' · ') + ' 기준 도달 — 자동매매를 즉시 정지했습니다.';
    res.liquidate = Boolean(Number(rules.liquidate_on_pause || 0)) && acct.grams > 0;
    events.push({ type: 'PAUSE', code: res.pause_code, message: res.pause_reason });
    return res;
  }
  const defensiveNow = cumReturnPct <= -Math.abs(Number(rules.defensive_loss_pct));
  res.defensive = defensiveNow;
  if (defensiveNow && !wasDefensive) {
    events.push({ type: 'MODE', code: 'DEFENSIVE_ON', message: `누적 손실 ${cumReturnPct.toFixed(2)}% → 방어 모드 진입 (1회 매수 비중 ${Number(rules.defensive_size_cut_pct)}% 축소)` });
  } else if (!defensiveNow && wasDefensive) {
    events.push({ type: 'MODE', code: 'DEFENSIVE_OFF', message: '누적 손실 회복 → 방어 모드 해제' });
  }
  const feeThreshold = initial * Math.abs(Number(rules.fee_brake_pct)) / 100;
  const feeBrakeNow = feesLastWindowKrw > feeThreshold;
  res.fee_brake = feeBrakeNow;
  if (feeBrakeNow && !wasFeeBrake) {
    events.push({ type: 'MODE', code: 'FEE_BRAKE_ON', message: `최근 ${Number(rules.fee_window_days)}거래일 수수료 초과 → 보수 모드 (+${Number(rules.fee_brake_score_boost)}점)` });
  } else if (!feeBrakeNow && wasFeeBrake) {
    events.push({ type: 'MODE', code: 'FEE_BRAKE_OFF', message: '보수 모드 해제' });
  }
  return res;
}

export function registerSellOutcome(acct, rules, realizedPnlKrw, isStopLoss = false) {
  const events = [];
  if (realizedPnlKrw < 0) acct.consecutive_stops = (acct.consecutive_stops || 0) + 1;
  else acct.consecutive_stops = 0;
  const cd = Number(rules.cooldown_days || 3);
  if (isStopLoss && cd > 0) {
    acct.cooldown_days_left = Math.max(acct.cooldown_days_left || 0, cd);
    events.push({ type: 'COOLDOWN', code: 'COOLDOWN_START', message: `손절 발생 → ${cd}거래일 신규 매수 금지(쿨다운) 시작` });
  }
  const maxStops = Number(rules.max_consecutive_stops || 2);
  if ((acct.consecutive_stops || 0) >= maxStops && maxStops > 0) {
    acct.consecutive_stops = 0;
    acct.cooldown_days_left = Math.max(acct.cooldown_days_left || 0, cd);
    events.push({ type: 'COOLDOWN', code: 'CONSECUTIVE_STOPS', message: `손실 실현 ${maxStops}회 연속 → ${cd}거래일 신규 매수 금지(쿨다운) 시작` });
  }
  return events;
}

export function cooldownStartedToday(events) {
  return (events || []).some((e) => e && e.type === 'COOLDOWN');
}

export function endOfDayCooldown(acct, cooldownBlockedToday, cooldownStartedTodayFlag = false) {
  // 오늘 매도로 새 쿨다운이 시작·갱신됐으면 오늘은 차감하지 않는다(이미 쿨다운 중 재손절 시 1거래일 부족 off-by-one 수정)
  if (cooldownStartedTodayFlag) return;
  if (cooldownBlockedToday && (acct.cooldown_days_left || 0) > 0) acct.cooldown_days_left -= 1;
}

export function currentStatus(acct, paused) {
  if (paused) return 'PAUSED';
  if ((acct.cooldown_days_left || 0) > 0) return 'COOLDOWN';
  if (acct.defensive) return 'DEFENSIVE';
  return 'NORMAL';
}

export function decideAction(strategyId, acct, ctx, params, rules, risk) {
  const score = Number(ctx.score || 0);
  const price = Math.trunc(ctx.price || 0);
  const eMove = Number(ctx.expected_move_pct || 0);
  const sma20 = ctx.sma20 === undefined ? null : ctx.sma20;
  const dayRet = Number(ctx.day_ret_pct || 0);
  const openOverheat = Boolean(ctx.open_overheat);
  const grams = Math.trunc(acct.grams || 0);
  const cash = Math.trunc(acct.cash_krw || 0);
  const initial = Math.trunc(acct.initial_capital || 0);
  const avgCost = Number(acct.avg_cost || 0);

  if (risk.paused) {
    if (risk.liquidate && grams > 0) {
      return { side: 'sell', grams, reason: 'circuit_liquidate', note: '서킷브레이커 발동 · 전량 현금화 설정', is_stop_loss: false };
    }
    return null;
  }

  // v2.1.0 — 아침 급등 목표 익절: 보유 중인 관리 봇(기준선 buy_hold 제외)이 평단 대비 +목표%에 닿으면 전량 익절
  if (ctx.morning_tp_enabled && strategyId !== 'buy_hold' && grams > 0 && avgCost > 0) {
    const mtp = Number(ctx.morning_tp_pct === undefined || ctx.morning_tp_pct === null ? DEFAULT_MORNING_TP_PCT : ctx.morning_tp_pct) || DEFAULT_MORNING_TP_PCT;
    const mtpTarget = avgCost * (1 + mtp / 100);
    if (price >= mtpTarget || Boolean(ctx.morning_tp_signal)) {
      return { side: 'sell', grams, reason: 'morning_gap_tp', note: `아침 급등 목표 익절: 현재가 ${price.toLocaleString('en-US')}원 ≥ 평단 ${avgCost.toLocaleString('en-US')}원 +${mtp.toFixed(1)}% → 전량 매도`, is_stop_loss: false };
    }
  }
  const blockedBuy = Boolean(risk.blocked_buy) || openOverheat;
  const defensive = Boolean(risk.defensive);
  const cutPct = Number(rules.defensive_size_cut_pct === undefined ? 50 : rules.defensive_size_cut_pct);
  const sizeMult = defensive ? (1 - cutPct / 100) : 1;
  const boost = risk.fee_brake ? Number(rules.fee_brake_score_boost === undefined ? 10 : rules.fee_brake_score_boost) : 0;

  if (strategyId === 'buy_hold') {
    if (grams === 0 && cash > 0) return { side: 'buy', budget_krw: cash, reason: 'initial_buy', note: '첫 거래일 전량 매수 후 단순 보유', is_stop_loss: false };
    return null;
  }
  if (strategyId === 'ai_signal') {
    const aiBuyBase = params.ai_buy_score === undefined ? AI_SIGNAL_BAND : Number(params.ai_buy_score);
    const aiSellBase = params.ai_sell_score === undefined ? AI_SIGNAL_BAND : Number(params.ai_sell_score);
    const buyThr = aiBuyBase + boost;
    if (grams === 0) {
      if (!blockedBuy && score > buyThr && cash > 0) {
        return { side: 'buy', budget_krw: Math.trunc(cash * sizeMult), reason: 'signal_buy', note: `복합 스코어 ${score.toFixed(1)} → 매수`, is_stop_loss: false };
      }
    } else if (score < -aiSellBase) {
      return { side: 'sell', grams, reason: 'signal_sell', note: `복합 스코어 ${score.toFixed(1)} < -${aiSellBase.toFixed(0)} → 매도`, is_stop_loss: false };
    }
    return null;
  }
  if (strategyId === 'fee_guard') {
    const margin = Number(params.fee_guard_margin_pct === undefined ? DEFAULT_FEE_GUARD_MARGIN_PCT : params.fee_guard_margin_pct);
    const threshold = ROUNDTRIP_PCT + margin;
    const scoreThr = (params.fee_guard_score === undefined ? 25 : Number(params.fee_guard_score)) + boost;
    if (grams === 0) {
      if (!blockedBuy && score >= scoreThr && eMove >= threshold && cash > 0) {
        return { side: 'buy', budget_krw: Math.trunc(cash * sizeMult), reason: 'fee_guard_buy', note: `기대 변동폭 ${eMove.toFixed(2)}% ≥ ${threshold.toFixed(2)}% (스코어 ${score.toFixed(1)})`, is_stop_loss: false };
      }
    } else if (score <= -scoreThr && eMove >= threshold) {
      return { side: 'sell', grams, reason: 'fee_guard_sell', note: `하락 확신(스코어 ${score.toFixed(1)}) → 청산`, is_stop_loss: false };
    }
    return null;
  }
  if (strategyId === 'momentum_dca') {
    const tp = Number(params.take_profit_pct === undefined ? DEFAULT_TAKE_PROFIT_PCT : params.take_profit_pct);
    const sl = Number(params.stop_loss_pct === undefined ? DEFAULT_STOP_LOSS_PCT : params.stop_loss_pct);
    const avgCost = Number(acct.avg_cost || 0);
    const tranches = grams === 0 ? 0 : Number(acct.tranche_count || 0);
    if (grams > 0 && avgCost > 0) {
      if (price >= avgCost * (1 + tp / 100)) {
        return { side: 'sell', grams, reason: 'take_profit', note: `익절: 평균단가+${tp.toFixed(1)}% 도달 → 전량 매도`, is_stop_loss: false };
      }
      if (price <= avgCost * (1 - sl / 100)) {
        return { side: 'sell', grams, reason: 'stop_loss', note: `손절: 평균단가-${sl.toFixed(1)}% 이탈 → 전량 매도 · 쿨다운`, is_stop_loss: true };
      }
    }
    const trancheBudget = Math.trunc(initial / 4 * sizeMult);
    if (grams === 0) {
      const dcaMinBase = params.dca_min_score === undefined ? 0 : Number(params.dca_min_score);
      const dcaStrong = params.dca_strong_score === undefined ? 25 : Number(params.dca_strong_score);
      const scoreMin = dcaMinBase + (boost > 0 ? 10 : 0);
      const pullback = (sma20 !== null && price <= sma20 * 0.995) || dayRet <= -1.0;
      if (!blockedBuy && score >= scoreMin && (pullback || score >= dcaStrong) && cash > 0) {
        return { side: 'buy', budget_krw: Math.min(trancheBudget, cash), reason: 'dca_initial', note: `분할 매수 1/4 · 스코어 ${score.toFixed(1)}`, is_stop_loss: false };
      }
    } else if (tranches < 4 && acct.last_buy_price && price <= Number(acct.last_buy_price) * 0.98 && score > -25 && !blockedBuy && cash > 0) {
      return { side: 'buy', budget_krw: Math.min(trancheBudget, cash), reason: 'dca_add', note: `분할 매수 ${tranches + 1}/4 · 직전 매수가 대비 -2%`, is_stop_loss: false };
    }
    return null;
  }
  return null;
}

export function executeAction(acct, action, refPrice, slippageEnabled = true, slippagePct = DEFAULT_SLIPPAGE_PCT, slippageMinKrw = DEFAULT_SLIPPAGE_MIN_KRW) {
  if (!action) return null;
  const side = action.side;
  const { fill, slip } = slippageAdjust(refPrice, side, slippageEnabled, slippagePct, slippageMinKrw);
  let rec;
  if (side === 'buy') {
    let budget = Math.trunc(action.budget_krw === undefined ? acct.cash_krw : action.budget_krw);
    budget = Math.min(budget, Math.trunc(acct.cash_krw));
    const grams = maxBuyGrams(budget, fill);
    if (grams < 1) return null;
    rec = applyBuy(acct, grams, fill);
    acct.last_buy_price = fill;
    acct.tranche_count = (acct.tranche_count || 0) + 1;
  } else {
    let grams = Math.trunc(action.grams === undefined ? acct.grams : action.grams);
    grams = Math.min(grams, Math.trunc(acct.grams));
    if (grams < 1) return null;
    rec = applySell(acct, grams, fill);
    if (acct.grams === 0) { acct.tranche_count = 0; acct.last_buy_price = null; }
  }
  rec.ref_price = Math.trunc(refPrice);
  rec.slippage_krw = Math.trunc(slip);
  rec.reason = action.reason || null;
  rec.note = action.note || null;
  rec.is_stop_loss = Boolean(action.is_stop_loss);
  return rec;
}

function sma(values, idx, window = 20) {
  if (idx + 1 < window) return null;
  let s = 0;
  for (let i = idx - window + 1; i <= idx; i += 1) s += values[i];
  return s / window;
}

/** 과거 1년 참고 백테스트 (Python run_backtest 와 동일 규칙 — t-1 신호로 t일 체결, 룩어헤드 없음) */
export function runBacktest(days, opts = {}) {
  const initialCapital = Math.trunc(opts.initial_capital === undefined ? DEFAULT_INITIAL_CAPITAL : opts.initial_capital);
  const profId = normalizeRiskProfile(opts.profile);
  const prof = riskProfileThresholds(profId);
  const params = {
    fee_guard_margin_pct: opts.fee_guard_margin_pct === undefined ? Number(prof.fee_guard_margin_pct) : Number(opts.fee_guard_margin_pct),
    take_profit_pct: clampTakeProfitPct(opts.take_profit_pct === undefined ? DEFAULT_TAKE_PROFIT_PCT : opts.take_profit_pct),
    stop_loss_pct: clampStopLossPct(opts.stop_loss_pct === undefined ? DEFAULT_STOP_LOSS_PCT : opts.stop_loss_pct),
    ai_buy_score: prof.ai_buy_score, ai_sell_score: prof.ai_sell_score,
    fee_guard_score: prof.fee_guard_score, dca_min_score: prof.dca_min_score, dca_strong_score: prof.dca_strong_score,
    profile: profId,
  };
  if (opts.profile_params && typeof opts.profile_params === 'object') {
    for (const k of ['ai_buy_score', 'ai_sell_score', 'fee_guard_score', 'fee_guard_margin_pct', 'dca_min_score', 'dca_strong_score']) {
      if (opts.profile_params[k] !== undefined && opts.profile_params[k] !== null) params[k] = Number(opts.profile_params[k]);
    }
  }
  const slippageEnabled = opts.slippage_enabled === undefined ? DEFAULT_SLIPPAGE_ENABLED : Boolean(opts.slippage_enabled);
  const slippagePct = opts.slippage_pct === undefined ? DEFAULT_SLIPPAGE_PCT : Number(opts.slippage_pct);
  const slippageMinKrw = opts.slippage_min_krw === undefined ? DEFAULT_SLIPPAGE_MIN_KRW : Math.trunc(opts.slippage_min_krw);
  const rules = mergeRiskRules(opts.rules);
  const resumeDays = Math.max(0, Math.trunc(opts.pause_resume_days === undefined ? 10 : Number(opts.pause_resume_days)));
  const morningTpEnabled = opts.morning_tp_enabled === undefined ? false : Boolean(opts.morning_tp_enabled);
  const morningTpPct = opts.morning_tp_pct === undefined ? DEFAULT_MORNING_TP_PCT : Number(opts.morning_tp_pct);
  const dates = days.map((d) => String(d.date));
  const prices = days.map((d) => Number(d.price));
  const results = {}, equityCurves = {}, tradesByStrategy = {};

  for (const sid of STRATEGY_IDS) {
    const acct = newAccount(initialCapital);
    const trades = [];
    const curve = [];
    const feeHistory = [];
    const isManaged = STRATEGY_BY_ID[sid].riskManaged;
    let pausedAtI = null;
    let pausedCode = null;
    let hadPause = false;
    let pauseMeta = { code: null, reason: null, at: null, resumed_at: null, resume_count: 0 };

    for (let i = 0; i < days.length; i += 1) {
      const d = days[i];
      const price = Math.trunc(d.price);
      // look-ahead 제거: t일 판단에는 t-1일까지의 정보만 사용 (i === 0 은 신호 없음)
      let score = 0, eMove = 0, dayRet = 0, sma20 = null;
      if (i >= 1) {
        const prevDay = days[i - 1];
        score = Number(prevDay.quant_score || 0);
        eMove = expectedMovePct(score, prevDay.vol20_pct);
        dayRet = i >= 2 ? (prices[i - 1] / prices[i - 2] - 1) * 100 : 0;
        sma20 = sma(prices, i - 1, 20);
      }
      const ctx = { score, expected_move_pct: eMove, price, day_ret_pct: dayRet, sma20, open_overheat: false, morning_tp_enabled: morningTpEnabled, morning_tp_pct: morningTpPct };
      let risk, cooldownBlockedToday = false;
      if (isManaged) {
        if (pausedAtI !== null && String(pausedCode || '').startsWith('CIRCUIT') && resumeDays > 0 && (i - pausedAtI) >= resumeDays) {
          const eqResume = marketValue(acct, price);
          acct.risk_baseline_equity = Number(eqResume);
          acct.peak_equity = Number(eqResume);
          acct.defensive = 0; acct.fee_brake = 0; acct.cooldown_days_left = 0; acct.consecutive_stops = 0;
          pausedAtI = null; pausedCode = null;
          pauseMeta.resumed_at = dates[i];
          pauseMeta.resume_count = (pauseMeta.resume_count || 0) + 1;
        }
        if (pausedAtI !== null) {
          risk = { paused: true, blocked_buy: true, defensive: false, fee_brake: false, liquidate: false, cooldown_active: false };
        } else {
          const equityNow = marketValue(acct, price);
          const feesWin = feeWindowSum(feeHistory, dates.slice(0, i + 1), Number(rules.fee_window_days));
          risk = evaluateRisk(acct, rules, equityNow, acct.peak_equity || initialCapital, feesWin, Boolean(acct.fee_brake), Boolean(acct.defensive), acct.risk_baseline_equity);
          cooldownBlockedToday = Boolean(risk.cooldown_active);
          if (risk.circuit_triggered || risk.pause_code === 'MANUAL') {
            pausedAtI = i; pausedCode = risk.pause_code; hadPause = true;
            pauseMeta = { code: risk.pause_code, reason: risk.pause_reason, at: dates[i], resumed_at: null, resume_count: pauseMeta.resume_count || 0 };
          }
          acct.fee_brake = risk.fee_brake ? 1 : 0;
          acct.defensive = risk.defensive ? 1 : 0;
        }
      } else {
        risk = { paused: false, blocked_buy: false, defensive: false, fee_brake: false, liquidate: false, cooldown_active: false };
      }
      const action = decideAction(sid, acct, ctx, params, rules, risk);
      const trade = executeAction(acct, action, price, slippageEnabled, slippagePct, slippageMinKrw);
      let cooldownStartedFlag = false;
      if (trade) {
        trade.date = d.date;
        trades.push(trade);
        feeHistory.push([d.date, trade.fee_krw]);
        if (trade.side === 'sell' && isManaged) {
          const evs = registerSellOutcome(acct, rules, trade.realized_pnl_krw, Boolean(trade.is_stop_loss));
          cooldownStartedFlag = cooldownStartedToday(evs);
        }
      }
      if (isManaged) endOfDayCooldown(acct, cooldownBlockedToday, cooldownStartedFlag);
      const equity = marketValue(acct, price);
      acct.peak_equity = Math.max(Number(acct.peak_equity || initialCapital), Number(equity));
      curve.push({ date: d.date, equity });
    }

    const finalValue = curve.length ? curve[curve.length - 1].equity : initialCapital;
    const netProfit = finalValue - initialCapital;
    const retPct = Math.round((netProfit / initialCapital * 100) * 100) / 100;
    const sells = trades.filter((t) => t.side === 'sell');
    const wins = sells.filter((t) => (t.realized_pnl_krw || 0) > 0);
    const winRate = sells.length ? Math.round((wins.length / sells.length * 100) * 10) / 10 : null;
    const eq = curve.map((c) => c.equity);
    results[sid] = {
      strategy_id: sid, name: STRATEGY_BY_ID[sid].name, badge: STRATEGY_BY_ID[sid].badge,
      risk_managed: isManaged, initial_capital: initialCapital, final_value: finalValue,
      net_profit_krw: netProfit, return_pct: retPct, total_fees_krw: acct.total_fees_krw,
      trade_count: acct.trade_count, win_rate_pct: winRate, mdd_pct: mddPct(eq),
      final_grams: acct.grams, final_cash_krw: acct.cash_krw,
      paused_during_test: hadPause, pause_meta: hadPause ? pauseMeta : null,
    };
    equityCurves[sid] = curve;
    tradesByStrategy[sid] = trades;
  }
  const bhRet = results.buy_hold.return_pct;
  for (const sid of STRATEGY_IDS) {
    results[sid].alpha_pct = Math.round((results[sid].return_pct - bhRet) * 100) / 100;
    results[sid].excess_vs_hold_krw = results[sid].final_value - results.buy_hold.final_value;
  }
  return {
    params: { initial_capital: initialCapital, ...params, slippage_enabled: slippageEnabled, slippage_pct: slippagePct, slippage_min_krw: slippageMinKrw, pause_resume_days: resumeDays, morning_tp_enabled: morningTpEnabled, morning_tp_pct: morningTpPct },
    start_date: days.length ? days[0].date : null,
    end_date: days.length ? days[days.length - 1].date : null,
    trading_days: days.length,
    results, equity_curves: equityCurves, trades: tradesByStrategy,
  };
}
