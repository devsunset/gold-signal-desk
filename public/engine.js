// gold-signal-desk — 규칙 엔진 (브라우저 즉시 백테스트 재계산용, scripts/gold_core.py 와 동일 규칙)
// 1g 정수 · 10원 호가 · 수수료 0.22%/0.22% · 슬리피지 0.05%(최소 10원) · 하루 최대 1회 · 리스크 안전장치

export const TICK = 10;
export const FEE_RATE = 0.0022;
export const FEE_PCT = 0.22;
export const ROUNDTRIP_PCT = 0.44;
export const EXPECTED_MOVE_MULT = 0.8;
export const EXPECTED_HORIZON_DAYS = 5;
export const DEFAULT_INITIAL_CAPITAL = 10000000;
export const DEFAULT_FEE_GUARD_MARGIN_PCT = 1.0;
export const DEFAULT_TAKE_PROFIT_PCT = 5.0;
export const DEFAULT_STOP_LOSS_PCT = 3.0;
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
  return Math.round(-worst * 100) / 100;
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

export function endOfDayCooldown(acct, cooldownBlockedToday) {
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

  if (risk.paused) {
    if (risk.liquidate && grams > 0) {
      return { side: 'sell', grams, reason: 'circuit_liquidate', note: '서킷브레이커 발동 · 전량 현금화 설정', is_stop_loss: false };
    }
    return null;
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
    if (grams === 0) {
      if (!blockedBuy && score > boost && cash > 0) {
        return { side: 'buy', budget_krw: Math.trunc(cash * sizeMult), reason: 'signal_buy', note: `복합 스코어 ${score.toFixed(1)} → 매수`, is_stop_loss: false };
      }
    } else if (score < 0) {
      return { side: 'sell', grams, reason: 'signal_sell', note: `복합 스코어 ${score.toFixed(1)} < 0 → 매도`, is_stop_loss: false };
    }
    return null;
  }
  if (strategyId === 'fee_guard') {
    const margin = Number(params.fee_guard_margin_pct === undefined ? DEFAULT_FEE_GUARD_MARGIN_PCT : params.fee_guard_margin_pct);
    const threshold = ROUNDTRIP_PCT + margin;
    const scoreThr = 25 + boost;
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
      const scoreMin = boost > 0 ? 10 : 0;
      const pullback = (sma20 !== null && price <= sma20 * 0.995) || dayRet <= -1.0;
      if (!blockedBuy && score >= Math.max(scoreMin, 0) && (pullback || score >= 25) && cash > 0) {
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

/** 과거 1년 참고 백테스트 (Python run_backtest 와 동일 규칙) */
export function runBacktest(days, opts = {}) {
  const initialCapital = Math.trunc(opts.initial_capital === undefined ? DEFAULT_INITIAL_CAPITAL : opts.initial_capital);
  const params = {
    fee_guard_margin_pct: opts.fee_guard_margin_pct === undefined ? DEFAULT_FEE_GUARD_MARGIN_PCT : Number(opts.fee_guard_margin_pct),
    take_profit_pct: opts.take_profit_pct === undefined ? DEFAULT_TAKE_PROFIT_PCT : Number(opts.take_profit_pct),
    stop_loss_pct: opts.stop_loss_pct === undefined ? DEFAULT_STOP_LOSS_PCT : Number(opts.stop_loss_pct),
  };
  const slippageEnabled = opts.slippage_enabled === undefined ? DEFAULT_SLIPPAGE_ENABLED : Boolean(opts.slippage_enabled);
  const slippagePct = opts.slippage_pct === undefined ? DEFAULT_SLIPPAGE_PCT : Number(opts.slippage_pct);
  const slippageMinKrw = opts.slippage_min_krw === undefined ? DEFAULT_SLIPPAGE_MIN_KRW : Math.trunc(opts.slippage_min_krw);
  const rules = mergeRiskRules(opts.rules);
  const prices = days.map((d) => Number(d.price));
  const results = {}, equityCurves = {}, tradesByStrategy = {};

  for (const sid of STRATEGY_IDS) {
    const acct = newAccount(initialCapital);
    const trades = [];
    const curve = [];
    const feeHistory = [];
    const isManaged = STRATEGY_BY_ID[sid].riskManaged;
    let pauseMeta = { code: null, reason: null, at: null };
    let permanentlyPaused = false;

    for (let i = 0; i < days.length; i += 1) {
      const d = days[i];
      const price = Math.trunc(d.price);
      const score = Number(d.quant_score || 0);
      const vol = d.vol20_pct;
      const eMove = expectedMovePct(score, vol);
      const dayRet = i > 0 ? (prices[i] / prices[i - 1] - 1) * 100 : 0;
      const sma20 = sma(prices, i, 20);
      const ctx = { score, expected_move_pct: eMove, price, day_ret_pct: dayRet, sma20, open_overheat: false };
      let risk, cooldownBlockedToday = false;
      if (isManaged) {
        if (permanentlyPaused) {
          risk = { paused: true, blocked_buy: true, defensive: false, fee_brake: false, liquidate: false, cooldown_active: false };
        } else {
          const equityNow = marketValue(acct, price);
          const feesWin = feeLastWindow(feeHistory, Number(rules.fee_window_days));
          risk = evaluateRisk(acct, rules, equityNow, acct.peak_equity || initialCapital, feesWin, Boolean(acct.fee_brake), Boolean(acct.defensive));
          cooldownBlockedToday = Boolean(risk.cooldown_active);
          if (risk.circuit_triggered || risk.pause_code === 'MANUAL') {
            permanentlyPaused = true;
            pauseMeta = { code: risk.pause_code, reason: risk.pause_reason, at: d.date };
            acct.fee_brake = risk.fee_brake ? 1 : 0;
            acct.defensive = risk.defensive ? 1 : 0;
          } else {
            acct.fee_brake = risk.fee_brake ? 1 : 0;
            acct.defensive = risk.defensive ? 1 : 0;
          }
        }
      } else {
        risk = { paused: false, blocked_buy: false, defensive: false, fee_brake: false, liquidate: false, cooldown_active: false };
      }
      const action = decideAction(sid, acct, ctx, params, rules, risk);
      const trade = executeAction(acct, action, price, slippageEnabled, slippagePct, slippageMinKrw);
      if (trade) {
        trade.date = d.date;
        trades.push(trade);
        feeHistory.push([d.date, trade.fee_krw]);
        if (trade.side === 'sell' && isManaged) registerSellOutcome(acct, rules, trade.realized_pnl_krw, Boolean(trade.is_stop_loss));
      }
      if (isManaged) endOfDayCooldown(acct, cooldownBlockedToday);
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
      paused_during_test: permanentlyPaused, pause_meta: pauseMeta.code ? pauseMeta : null,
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
    params: { initial_capital: initialCapital, ...params, slippage_enabled: slippageEnabled, slippage_pct: slippagePct, slippage_min_krw: slippageMinKrw },
    start_date: days.length ? days[0].date : null,
    end_date: days.length ? days[days.length - 1].date : null,
    trading_days: days.length,
    results, equity_curves: equityCurves, trades: tradesByStrategy,
  };
}
