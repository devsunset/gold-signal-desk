// gold-signal-desk — Pages Functions 공용 도메인 규칙 (Cloudflare Pages Functions)
// 1g 정수 · 10원 호가 · 수수료 0.22%/0.22% · 슬리피지 0.05%(최소 10원) · 하루 최대 1회
import { KRX_HOLIDAYS, krxHolidayName, nextKrxTradingDay, isKrxTradingDay } from './krx-calendar.js';

export const VERSION = '2.4.0';
export { KRX_HOLIDAYS, krxHolidayName, nextKrxTradingDay, isKrxTradingDay };

export const TICK = 10;
export const FEE_RATE = 0.0022;
export const FEE_PCT = 0.22;
export const ROUNDTRIP_PCT = 0.44;
export const TAX_PCT = 0.0;
export const DEFAULT_SLIPPAGE_ENABLED = true;
export const DEFAULT_SLIPPAGE_PCT = 0.05;
export const DEFAULT_SLIPPAGE_MIN_KRW = 10;
export const DEFAULT_OPEN_GAP_GUARD_PCT = 1.5;
// v2.1.0 — 아침 급등 목표가 익절 (평단 대비 +N% 도달 시 익절 · 사용자별 설정 · 기본 +3.0%)
export const DEFAULT_MORNING_TP_ENABLED = true;
export const DEFAULT_MORNING_TP_PCT = 3.0;
export const MORNING_TP_MIN_PCT = 0.5;
export const MORNING_TP_MAX_PCT = 20.0;
export const MORNING_TP_QUICK_PCTS = [1.5, 2, 3, 5];
export const DEFAULT_INITIAL_CAPITAL = 10000000;
export const MIN_SEED = 1000000;
export const MAX_SEED = 1000000000;
// v2.1.3 — 백테스트 파라미터 범위(UI 슬라이더·엔진 클램핑·API 기본값 공통)
export const BT_INITIAL_CAPITAL_MIN = 1000000;
export const BT_INITIAL_CAPITAL_DEFAULT_MAX = 100000000;
export const BT_TAKE_PROFIT_MIN_PCT = 0.5;
export const BT_TAKE_PROFIT_MAX_PCT = 30.0;
export const BT_STOP_LOSS_MIN_PCT = 0.5;
export const BT_STOP_LOSS_MAX_PCT = 20.0;

// ---------------------------------------------------------------------------
// v2.4.0 — 사용자별 매매 성향(risk profile): 오버나이트 갭 컨셉에 맞춘 매수 기준선
//   public/engine.js · scripts/gold_core.py 와 같은 값(엔진 패리티 테스트). 기본값 balanced.
// ---------------------------------------------------------------------------
export const RISK_PROFILES = ['conservative', 'balanced', 'aggressive'];
export const DEFAULT_RISK_PROFILE = 'balanced';
export const RISK_PROFILE_LABELS = { conservative: '보수적', balanced: '균형', aggressive: '적극적' };
export const RISK_PROFILE_THRESHOLDS = {
  conservative: { ai_buy_score: 35, ai_sell_score: 15, fee_guard_score: 35, fee_guard_margin_pct: 1.0, dca_min_score: 10, dca_strong_score: 35 },
  balanced: { ai_buy_score: 30, ai_sell_score: 15, fee_guard_score: 30, fee_guard_margin_pct: 0.9, dca_min_score: 5, dca_strong_score: 35 },
  aggressive: { ai_buy_score: 15, ai_sell_score: 15, fee_guard_score: 25, fee_guard_margin_pct: 1.0, dca_min_score: 0, dca_strong_score: 25 },
};
// 과거 1년 KRX 금 1g 일별 데이터(2025-12-30~2026-12-29, 238거래일 · 1,000만 원 · 아침 목표 익절 +3.0% · 슬리피지 0.05%) 백테스트 요약
//  — UI 성향 선택 카드에 표시. scripts/backtest_profiles.py 가 같은 값으로 재현한다. (단순 보유 기준선 -24.66% · MDD 43.34%)
export const RISK_PROFILE_BACKTEST = {
  conservative: { buys: 21, trades: 39, avg_return_pct: 4.26, avg_mdd_pct: 8.75, total_fees_krw: 488366 },
  balanced: { buys: 25, trades: 47, avg_return_pct: -0.53, avg_mdd_pct: 13.44, total_fees_krw: 677779 },
  aggressive: { buys: 32, trades: 57, avg_return_pct: -8.86, avg_mdd_pct: 17.23, total_fees_krw: 595981 },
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
  return { ...p, take_profit_pct: 5.0, stop_loss_pct: 3.0, profile: normalizeRiskProfile(profile) };
}

// v2.4.0 — 사용자 자동매매 계좌의 첫 운용 거래일(JS computeAutoStartDate ↔ Python compute_auto_start_date)
//   오늘이 KRX 거래일이고 15:30 KST 이전이면 오늘부터, 아니면 다음 거래일부터 운용한다.
export function computeAutoStartDate(now = new Date()) {
  const p = kstParts(now);
  const ds = kstDateStr(now);
  const mins = p.hh * 60 + p.mm;
  if (isKrxTradingDay(ds) && mins <= 15 * 60 + 30) return ds;
  return nextKrxTradingDay(ds, false);
}
export const AUTO_BOTS = ['buy_hold', 'ai_signal', 'fee_guard', 'momentum_dca'];
export const AUTO_MANAGED = ['ai_signal', 'fee_guard', 'momentum_dca'];

// ---------------------------------------------------------------------------
// v2.1.2 — 로그인 사용자 초기 시드 기준 환산 표시
//   공용 벤치마크(forward_accounts · forward_daily_snapshots · forward_trades)는 읽기 전용 10,000,000원 기준을 유지하고,
//   응답을 만들 때만 scale = 사용자 initial_seed / 각 계좌 initial_capital 로 금액(원)·보유 g 을 환산한다.
//   수익률 % · MDD % · Alpha %p · 승률 · 거래 건수 · 단가(원/g)는 환산하지 않는다.
// ---------------------------------------------------------------------------
export function computeSeedScale(userSeed, baseSeed = DEFAULT_INITIAL_CAPITAL) {
  const base = Number(baseSeed) > 0 ? Number(baseSeed) : DEFAULT_INITIAL_CAPITAL;
  const us = Number(userSeed);
  const hasUser = userSeed !== null && userSeed !== undefined && Number.isFinite(us) && us > 0;
  return {
    userSeed: hasUser ? us : null,
    baseSeed: base,
    scale: hasUser ? us / base : 1,
    displaySeed: hasUser ? us : base,
  };
}

/** 원 금액 환산 — null/undefined 는 그대로, 숫자는 반올림 정수 */
export function scaleKrw(value, scale) {
  if (value === null || value === undefined) return value;
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * (Number(scale) || 1));
}

/** 보유 g 환산 — 0g 은 0g, 아주 작은 보유량이 0으로 뭉개지면 최소 1g 유지 */
export function scaleGrams(value, scale) {
  const g = Number(value) || 0;
  if (g === 0) return 0;
  const out = Math.round(g * (Number(scale) || 1));
  return out === 0 ? 1 : out;
}

/** 로그인 사용자의 user_manual_accounts.initial_seed (없으면 null → 기본 벤치마크 시드) */
export async function loadUserInitialSeed(env, user) {
  if (!user || !user.id) return null;
  try {
    const row = await env.DB.prepare('SELECT initial_seed FROM user_manual_accounts WHERE user_id = ?').bind(user.id).first();
    const n = Number(row && row.initial_seed);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch (e) { return null; }
}

/** 체결 이력(forward_trades 행) 금액·수량 환산 — 단가(ref_price·fill_price·slippage_krw)는 원/g 이므로 그대로 둔다. */
export function scaleTradeRow(t, scale) {
  const sc = Number(scale) || 1;
  if (sc === 1) return { ...t };
  return {
    ...t,
    grams: scaleGrams(t.grams, sc),
    gross_krw: scaleKrw(t.gross_krw, sc),
    fee_krw: scaleKrw(t.fee_krw, sc),
    net_krw: scaleKrw(t.net_krw, sc),
    realized_pnl_krw: t.realized_pnl_krw === null || t.realized_pnl_krw === undefined ? t.realized_pnl_krw : scaleKrw(t.realized_pnl_krw, sc),
    cash_after: scaleKrw(t.cash_after, sc),
    grams_after: scaleGrams(t.grams_after, sc),
  };
}

export function roundTick(x) {
  return Math.round(Number(x) / TICK) * TICK;
}
export function ceilTick(x) {
  return Math.ceil(Number(x) / TICK - 1e-9) * TICK;
}
export function floorTick(x) {
  return Math.floor(Number(x) / TICK + 1e-9) * TICK;
}

/** 수수료 0.22% (원 단위 반올림, 정수 연산) */
export function calcFee(gross) {
  const g = Math.trunc(Number(gross) || 0);
  return Math.floor((g * 22 + 5000) / 10000);
}

/** 슬리피지 반영 체결가: 매수 ceil(ref+max(ref*pct%, min)), 매도 floor(ref-max(...)) */
export function slippageAdjust(refPrice, side, enabled = true, pct = DEFAULT_SLIPPAGE_PCT, minKrw = DEFAULT_SLIPPAGE_MIN_KRW) {
  const ref = Math.trunc(Number(refPrice) || 0);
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

/** 가용 현금으로 수수료까지 감안해 매수 가능한 최대 1g 정수 수량 (Python 과 동일 정수식) */
export function maxBuyGrams(cash, fillPrice) {
  const c = Math.trunc(Number(cash) || 0);
  const p = Math.trunc(Number(fillPrice) || 0);
  if (c <= 0 || p <= 0) return 0;
  return Math.floor((c * 10000) / (p * 10022));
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

/** 수수료 왕복 + 슬리피지 왕복(%) 근사 */
export function frictionPct(slippagePct = DEFAULT_SLIPPAGE_PCT, slippageEnabled = true) {
  return ROUNDTRIP_PCT + (slippageEnabled ? Number(slippagePct) * 2 : 0);
}

// ---------------------------------------------------------------------------
// KST 시간 · 장 상태 (KST = UTC+9, DST 없음)
// ---------------------------------------------------------------------------
export function kstParts(date = new Date()) {
  const d = new Date(date.getTime() + 9 * 3600 * 1000);
  return {
    y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(),
    hh: d.getUTCHours(), mm: d.getUTCMinutes(), ss: d.getUTCSeconds(), dow: d.getUTCDay(),
  };
}
const pad = (n) => String(n).padStart(2, '0');
export function kstDateStr(date = new Date()) {
  const p = kstParts(date);
  return `${p.y}-${pad(p.m)}-${pad(p.d)}`;
}
export function kstHm(date = new Date()) {
  const p = kstParts(date);
  return `${pad(p.hh)}:${pad(p.mm)}`;
}
export function kstIso(date = new Date()) {
  const p = kstParts(date);
  return `${p.y}-${pad(p.m)}-${pad(p.d)}T${pad(p.hh)}:${pad(p.mm)}:${pad(p.ss)}+09:00`;
}

export function marketStatus(date = new Date()) {
  const p = kstParts(date);
  const mins = p.hh * 60 + p.mm;
  const dateStr = kstDateStr(date);
  const weekend = p.dow === 0 || p.dow === 6;
  const holiday = krxHolidayName(dateStr);
  let open = false, phase, label;
  if (weekend) {
    phase = 'weekend'; label = '주말 휴장';
  } else if (holiday) {
    phase = 'holiday'; label = `휴장 — ${holiday}`;
  } else if (mins < 9 * 60) {
    phase = 'preopen'; label = '장 개장 전 (09:00 개장)';
  } else if (mins <= 15 * 60 + 30) {
    open = true; phase = 'open';
    label = mins >= 15 * 60 + 20 ? '장중 · 종가 동시호가 (15:20~15:30)' : '장중 (09:00~15:30)';
  } else {
    phase = 'closed'; label = '장 마감 (15:30)';
  }
  return {
    open, phase, label,
    is_holiday: !!holiday, holiday: holiday || null,
    closure_reason: weekend ? '주말' : (holiday || null),
    next_trading_day: nextKrxTradingDay(dateStr, false),
    kstNow: kstIso(date), kstDate: dateStr, kstTime: kstHm(date), weekday: p.dow,
  };
}

/** 다음 장전 예측이 확정될 KRX 거래일(오늘 09:30 이전의 거래일이면 오늘, 아니면 다음 거래일) */
export function nextPredictionDate(date = new Date()) {
  const p = kstParts(date);
  const mins = p.hh * 60 + p.mm;
  const ds = kstDateStr(date);
  const weekend = p.dow === 0 || p.dow === 6;
  const holiday = krxHolidayName(ds);
  if (!weekend && !holiday && mins < 9 * 60 + 30) return ds;
  return nextKrxTradingDay(ds, false);
}

// ---------------------------------------------------------------------------
// HTTP 응답 헬퍼 — 동일 오리진 전용 (CORS 와일드카드 제거)
// ---------------------------------------------------------------------------
export const SECURITY_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
};

export function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...SECURITY_HEADERS, ...(extraHeaders || {}) },
  });
}

export function errorResponse(code, message, status = 400, extra = {}) {
  return jsonResponse({ ok: false, code, message, ...extra }, status);
}

/** 500 내부 오류 — 상세 예외 메시지(테이블·SQL 정보 등)는 서버 로그에만 남기고 응답에는 노출하지 않는다. */
export function serverError(code, e) {
  try { console.error(`[${code}]`, e && e.stack ? e.stack : e); } catch (_) { /* ignore */ }
  return jsonResponse({ ok: false, code, message: '서버 내부 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.' }, 500);
}

// ---------------------------------------------------------------------------
// 설정 (app_settings)
// ---------------------------------------------------------------------------
export const DEFAULT_SETTINGS = {
  slippage_enabled: true,
  slippage_pct: DEFAULT_SLIPPAGE_PCT,
  slippage_min_krw: DEFAULT_SLIPPAGE_MIN_KRW,
  open_check_gap_pct: DEFAULT_OPEN_GAP_GUARD_PCT,
};

export async function readSettings(env) {
  const s = { ...DEFAULT_SETTINGS };
  try {
    const { results } = await env.DB.prepare('SELECT key, value FROM app_settings').all();
    for (const r of results || []) {
      const k = r.key, v = r.value;
      if (k === 'slippage_enabled') s[k] = !(v === '0' || v === 'false' || v === '');
      else if (k === 'slippage_pct' || k === 'open_check_gap_pct') s[k] = Number(v) || 0;
      else if (k === 'slippage_min_krw') s[k] = Math.trunc(Number(v) || 0);
    }
  } catch (e) { /* 테이블이 없으면 기본값 */ }
  return s;
}

// 포워드 스케줄 (규칙 시각 / GitHub cron 실행 시각 — cron 은 지연 대비 오프셋)
export const SCHEDULE = [
  { key: 'premarket', label: '장전 리서치·예측 확정', ruleTime: '08:30', cronTime: '08:23', desc: '밤사이 뉴스·지표 수집 → 오늘의 신호를 미리 저장 (룩어헤드 차단 · KRX 휴장일은 건너뜀)' },
  { key: 'open_check', label: '개장 진정 체크', ruleTime: '09:40', cronTime: '09:40', desc: '08:30 기준가 대비 ±1.5% 이상 급등락이면 추격매수 보류(관망) · 보유 봇이 평단 대비 아침 목표가(+N%)에 닿으면 급등 익절 신호 — 15:10에도 당일 시세로 재평가' },
  { key: 'trade', label: '최종 판단·체결', ruleTime: '15:10', cronTime: '15:08', desc: '마감 15:30 전 · 하루 최대 1회 · 09:40 가드 재평가(당일 급변 시 보류) · 슬리피지 반영' },
  { key: 'settle', label: '장마감 종가 정산', ruleTime: '15:45', cronTime: '15:43', desc: '종가 기준 자산 스냅샷 · 08:30 예측 적중 여부 정산' },
];

export const STRATEGY_META = {
  buy_hold: { name: '단순 보유 · 기준선', badge: '기준선', tagline: '첫 거래일에 전량 매수 후 그대로 보유', riskManaged: false },
  ai_signal: { name: '단순 AI 신호 봇', badge: '공격형', tagline: '복합 스코어 ±15점 밖(매수·매도 신호)일 때만 매수·청산', riskManaged: true },
  fee_guard: { name: '수수료 방어형 봇', badge: '핵심 추천', tagline: '왕복 수수료+안전마진 이상 기대될 때만 진입·청산', riskManaged: true },
  momentum_dca: { name: '분할·모멘텀 봇', badge: '분할형', tagline: '하락 구간 4분할 매수 + 익절/손절/쿨다운', riskManaged: true },
};
export const STRATEGY_IDS = ['buy_hold', 'ai_signal', 'fee_guard', 'momentum_dca'];
export const MANAGED_IDS = ['ai_signal', 'fee_guard', 'momentum_dca'];

export const STATUS_LABELS = {
  NORMAL: '정상 가동', COOLDOWN: '쿨다운', DEFENSIVE: '방어 모드', PAUSED: '자동매매 정지',
};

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

export function mddPct(series) {
  if (!series || !series.length) return 0;
  let peak = series[0], worst = 0;
  for (const e of series) {
    if (e > peak) peak = e;
    if (peak > 0) {
      const dd = (e - peak) / peak * 100;
      if (dd < worst) worst = dd;
    }
  }
  return Math.max(0, Math.round((-worst) * 100) / 100);
}

// ---------------------------------------------------------------------------
// 손익분기 (실제 호가·수수료 반올림 반영)
// ---------------------------------------------------------------------------
/** 평단(1g당, 수수료·매수 슬리피지 포함) 이상이 되는 최소 매도 기준가(10원 호가). */
export function breakEvenSellRef(avgCostPerGram, settings = {}) {
  const avg = Number(avgCostPerGram) || 0;
  if (avg <= 0) return null;
  const enabled = settings.slippage_enabled !== undefined ? !!settings.slippage_enabled : DEFAULT_SLIPPAGE_ENABLED;
  const pct = settings.slippage_pct !== undefined ? Number(settings.slippage_pct) : DEFAULT_SLIPPAGE_PCT;
  const minKrw = settings.slippage_min_krw !== undefined ? Number(settings.slippage_min_krw) : DEFAULT_SLIPPAGE_MIN_KRW;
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
  const enabled = settings.slippage_enabled !== undefined ? !!settings.slippage_enabled : DEFAULT_SLIPPAGE_ENABLED;
  const pct = settings.slippage_pct !== undefined ? Number(settings.slippage_pct) : DEFAULT_SLIPPAGE_PCT;
  const minKrw = settings.slippage_min_krw !== undefined ? Number(settings.slippage_min_krw) : DEFAULT_SLIPPAGE_MIN_KRW;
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

/** 손익분기 안내 문구 — 데스크·수동매매·계좌 설정이 같은 실제 기준가·상승률을 표시하도록 통일 */
export function breakEvenText(be, settings = {}) {
  const enabled = settings.slippage_enabled !== undefined ? !!settings.slippage_enabled : DEFAULT_SLIPPAGE_ENABLED;
  const pct = settings.slippage_pct !== undefined ? Number(settings.slippage_pct) : DEFAULT_SLIPPAGE_PCT;
  const total = frictionPct(pct, enabled);
  const feeTxt = enabled ? `수수료 0.44% + 슬리피지 약 ${(total - 0.44).toFixed(2)}%` : '수수료 0.44% (슬리피지 OFF)';
  if (be && be.break_even_ref) {
    return `손익분기 매도 기준가 ${Number(be.break_even_ref).toLocaleString('ko-KR')}원 (+${Number(be.rise_pct).toFixed(2)}%) — ${feeTxt} (근사 +${total.toFixed(2)}%) · 10원 호가·수수료 반올림 반영`;
  }
  return `손익분기 약 +${total.toFixed(2)}% 상승해야 본전 (${feeTxt}) · 10원 호가·수수료 반올림 반영`;
}

/** 리스크 기준 한 줄 요약 (기본값과 다르면 표시용) */
export function normalizeRules(row) {
  const r = row || {};
  return {
    enabled: r.enabled === undefined ? 1 : Number(r.enabled),
    max_consecutive_stops: numOr(r.max_consecutive_stops, 2),
    cooldown_days: numOr(r.cooldown_days, 3),
    defensive_loss_pct: numOr(r.defensive_loss_pct, 3.0),
    defensive_size_cut_pct: numOr(r.defensive_size_cut_pct, 50.0),
    circuit_loss_pct: numOr(r.circuit_loss_pct, 5.0),
    circuit_mdd_pct: numOr(r.circuit_mdd_pct, 7.0),
    fee_window_days: numOr(r.fee_window_days, 20),
    fee_brake_pct: numOr(r.fee_brake_pct, 1.5),
    fee_brake_score_boost: numOr(r.fee_brake_score_boost, 10.0),
    liquidate_on_pause: r.liquidate_on_pause === undefined ? 0 : Number(r.liquidate_on_pause),
  };
}
function numOr(v, d) {
  if (v === null || v === undefined || v === '') return d;
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}
