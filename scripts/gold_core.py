"""gold-signal-desk 핵심 도메인 모듈 (순수 파이썬 표준 라이브러리).

케이뱅크(NH투자증권 제휴) KRX 금시장 1g 현물 투자 규칙을 코드로 옮긴 모듈.
- 거래 단위: 1g 정수
- 호가 단위: 10원
- 수수료: 매수 0.22% / 매도 0.22% (VAT 포함, 왕복 0.44%)
- 슬리피지: 기본 0.05% (최소 10원/g, 10원 호가 정렬) — 매수 불리(ceil) / 매도 불리(floor)
- 매매차익 세금: 0% (비과세)
- 하루 최대 1회 매매

같은 규칙을 프런트엔드 `public/engine.js` 에도 포팅하며, `tests/test_engine_parity.mjs` 로
두 구현의 백테스트 결과가 일치하는지 검증한다.
"""
from __future__ import annotations

import math
import re
import statistics
from decimal import Decimal, ROUND_CEILING, ROUND_FLOOR, ROUND_HALF_UP

VERSION = "1.0.0"

# ---------------------------------------------------------------------------
# 실거래 도메인 상수
# ---------------------------------------------------------------------------
TROY_OUNCE_GRAMS = Decimal("31.1034768")
TICK_KRW = 10

FEE_RATE = Decimal("0.0022")          # 매수/매도 각 0.22% (VAT 포함)
FEE_BUY_PCT = 0.22
FEE_SELL_PCT = 0.22
FEE_ROUNDTRIP_PCT = 0.44
TAX_PCT = 0.0                         # 매매차익 비과세
VAT_EXTRACTION_NOTE = "실물 인출 시 부가세 10% 별도"

DEFAULT_SLIPPAGE_ENABLED = True
DEFAULT_SLIPPAGE_PCT = 0.05           # 0.05%
DEFAULT_SLIPPAGE_MIN_KRW = 10         # 최소 10원/g

DEFAULT_OPEN_GAP_GUARD_PCT = 1.5      # 09:40 개장 40분 후 진정 체크 ±1.5%
# v2.1.0 — 아침 급등 목표가 익절(오버나이트 갭 목표 익절): 보유 1g이 평단 대비 +N%에 닿으면 익절
DEFAULT_MORNING_TP_ENABLED = True
DEFAULT_MORNING_TP_PCT = 3.0
MORNING_TP_MIN_PCT = 0.5
MORNING_TP_MAX_PCT = 20.0
DEFAULT_INITIAL_CAPITAL = 10_000_000
DEFAULT_FEE_GUARD_MARGIN_PCT = 1.0
DEFAULT_TAKE_PROFIT_PCT = 5.0
DEFAULT_STOP_LOSS_PCT = 3.0
# v2.1.3 — 백테스트 익절·손절 범위(UI 슬라이더·Functions domain.js·public/engine.js 공통)
TAKE_PROFIT_MIN_PCT = 0.5
TAKE_PROFIT_MAX_PCT = 30.0
STOP_LOSS_MIN_PCT = 0.5
STOP_LOSS_MAX_PCT = 20.0

# 복합 스코어: 정량 65% + 뉴스 감성 35%
QUANT_WEIGHT = 0.65
NEWS_WEIGHT = 0.35

# 정량 스코어(0~100%) 구성 요소 가중치 합 = 1.0
QUANT_WEIGHTS = {
    "mom5": 0.15,    # 금 5일 모멘텀
    "mom20": 0.20,   # 금 20일 모멘텀
    "fx": 0.15,      # USD/KRW 10일 추세 (원화 약세 → 금 원화가 상승)
    "dxy": 0.15,     # 달러인덱스 10일 역상관
    "us10y": 0.15,   # 미 10년물 금리 10일 역상관 (bp)
    "vix": 0.10,     # VIX 안전자산 선호
    "premium": 0.10, # KRX 괴리율 과열 보정 (실제 KRX 종가 있을 때만; 없으면 0)
}

EXPECTED_MOVE_MULT = 0.8              # |score|/100 * vol20 * sqrt(5) * mult (%)
EXPECTED_HORIZON_DAYS = 5             # 향후 5거래일 기준 기대 변동폭
# 단순 AI 신호 봇(v2): 관망 구간(±15) 안의 미세 신호로는 거래하지 않는다(횡보장 수수료 촐사 방지).
#   매수: score > +15 (+ 보수 모드 상향) / 청산: score < -15
AI_SIGNAL_BAND = 15.0

# v2.4.0 — 사용자별 매매 성향(risk profile): 오버나이트 갭 컨셉(전날 매수 → 다음 아침 목표가 익절)에 맞춘 매수 기준선.
#   balanced = 기존 v2.3.0 임계값 그대로(15 / 25·마진 1.0 / DCA 0·25). conservative 는 더 엄격, aggressive 는 더 적극적.
#   값은 과거 KRX 금 1g 일별 데이터 백테스트(2025-12-30~2026-12-29, 238거래일 · scripts/backtest_profiles.py)로 비교해 정했다.
RISK_PROFILES = ("conservative", "balanced", "aggressive")
DEFAULT_RISK_PROFILE = "balanced"
RISK_PROFILE_LABELS = {"conservative": "보수적", "balanced": "균형", "aggressive": "적극적"}
RISK_PROFILE_THRESHOLDS = {
    # 보수적 — 가장 강한 신호에만 진입(1년 매수 21회 · 백테스트 평균 +4.26% · MDD 8.75%)
    "conservative": {"ai_buy_score": 35.0, "ai_sell_score": 15.0, "fee_guard_score": 35.0,
                     "fee_guard_margin_pct": 1.0, "dca_min_score": 10.0, "dca_strong_score": 35.0},
    # 균형(기본) — 강한 신호에만 진입(1년 매수 25회 · 평균 -0.53% · MDD 13.44%)
    "balanced": {"ai_buy_score": 30.0, "ai_sell_score": 15.0, "fee_guard_score": 30.0,
                 "fee_guard_margin_pct": 0.9, "dca_min_score": 5.0, "dca_strong_score": 35.0},
    # 적극적 — 기존 v2.3.0 임계값 그대로(1년 매수 32회 · 평균 -8.86% · MDD 17.23%).
    #   더 느슨한 후보(스코어 +10/+15 · 마진 0.7~0.8 · DCA +20)는 백테스트에서 더 나빴져 채택하지 않았다.
    "aggressive": {"ai_buy_score": 15.0, "ai_sell_score": 15.0, "fee_guard_score": 25.0,
                   "fee_guard_margin_pct": 1.0, "dca_min_score": 0.0, "dca_strong_score": 25.0},
}


def normalize_risk_profile(v) -> str:
    s = str(v or "").strip().lower()
    return s if s in RISK_PROFILES else DEFAULT_RISK_PROFILE


def risk_profile_thresholds(profile: str | None = None) -> dict:
    """성향별 매수·매도 기준선 사본 (알 수 없는 값은 balanced)."""
    return dict(RISK_PROFILE_THRESHOLDS[normalize_risk_profile(profile)])


def risk_profile_params(profile: str | None = None) -> dict:
    """decide_action 에 넘기는 params — 성향 기준선 + 기본 익절/손절."""
    p = risk_profile_thresholds(profile)
    p.update({"take_profit_pct": DEFAULT_TAKE_PROFIT_PCT, "stop_loss_pct": DEFAULT_STOP_LOSS_PCT,
              "profile": normalize_risk_profile(profile)})
    return p

SIGNAL_BANDS = [
    ("strong_buy", "강력 매수", 35.0),
    ("buy", "매수", 15.0),
    ("hold", "관망", -15.0),
    ("sell", "매도", -35.0),
    ("strong_sell", "강력 매도", -1e9),
]
SIGNAL_LABELS = {
    "strong_buy": "강력 매수",
    "buy": "매수",
    "hold": "관망",
    "sell": "매도",
    "strong_sell": "강력 매도",
}
UP_SIGNALS = {"buy", "strong_buy"}
DOWN_SIGNALS = {"sell", "strong_sell"}

# 4대 전략 정의
STRATEGIES = [
    {
        "id": "buy_hold",
        "name": "단순 보유 · 기준선",
        "short": "단순 보유",
        "tagline": "첫 거래일에 전량 매수 후 그대로 보유",
        "badge": "기준선",
        "risk_managed": False,
    },
    {
        "id": "ai_signal",
        "name": "단순 AI 신호 봇",
        "short": "AI 신호",
        "tagline": "복합 스코어 ±15점 밖(매수·매도 신호)일 때만 매수·청산",
        "badge": "공격형",
        "risk_managed": True,
    },
    {
        "id": "fee_guard",
        "name": "수수료 방어형 봇",
        "short": "수수료 방어",
        "tagline": "왕복 수수료+안전마진 이상 기대될 때만 진입·청산",
        "badge": "핵심 추천",
        "risk_managed": True,
    },
    {
        "id": "momentum_dca",
        "name": "분할·모멘텀 봇",
        "short": "분할·모멘텀",
        "tagline": "하락 구간 4분할 매수 + 익절/손절/쿨다운",
        "badge": "분할형",
        "risk_managed": True,
    },
]
STRATEGY_IDS = [s["id"] for s in STRATEGIES]
RISK_MANAGED_STRATEGIES = [s["id"] for s in STRATEGIES if s["risk_managed"]]
STRATEGY_BY_ID = {s["id"]: s for s in STRATEGIES}

# 리스크 안전장치 기본 기준 (자동매매 봇 3종에 적용, 기준선 buy_hold 제외)
DEFAULT_RISK_RULES = {
    "enabled": 1,                  # 1=자동매매 허용, 0=수동 일시정지
    "max_consecutive_stops": 2,    # 2회 연속 손절 → 쿨다운
    "cooldown_days": 3,            # 3거래일 신규 매수 금지
    "defensive_loss_pct": 3.0,     # 초기 시드 대비 -3.0% → 방어 모드 (1회 매수 50% 축소)
    "defensive_size_cut_pct": 50.0,  # 방어 모드에서 매수 비중 축소 %
    "circuit_loss_pct": 5.0,       # 초기 시드 대비 -5.0% → 서킷브레이커 정지
    "circuit_mdd_pct": 7.0,        # 고점 대비 낙폭 -7.0% → 서킷브레이커 정지
    "fee_window_days": 20,         # 최근 20거래일
    "fee_brake_pct": 1.5,          # 누적 지불 수수료 > 시드의 1.5% → 보수 모드
    "fee_brake_score_boost": 10.0, # 보수 모드에서 확신도 임계값 상향 (점)
    "liquidate_on_pause": 0,       # 1=정지 시 전량 현금화, 0=신규 매매 중단 + 보유 유지 (기본)
}

STATUS_NORMAL = "NORMAL"
STATUS_COOLDOWN = "COOLDOWN"
STATUS_DEFENSIVE = "DEFENSIVE"
STATUS_PAUSED = "PAUSED"

STATUS_LABELS = {
    STATUS_NORMAL: "정상 가동",
    STATUS_COOLDOWN: "쿨다운",
    STATUS_DEFENSIVE: "방어 모드",
    STATUS_PAUSED: "자동매매 정지",
}


# ---------------------------------------------------------------------------
# 호가·수수료·슬리피지
# ---------------------------------------------------------------------------
def _dec(x) -> Decimal:
    return x if isinstance(x, Decimal) else Decimal(str(x))


def round_tick(x) -> int:
    """10원 호가 단위로 반올림 (ROUND_HALF_UP)."""
    d = _dec(x) / Decimal(TICK_KRW)
    return int(d.quantize(Decimal("1"), rounding=ROUND_HALF_UP)) * TICK_KRW


def ceil_tick(x) -> int:
    d = _dec(x) / Decimal(TICK_KRW)
    return int(d.quantize(Decimal("1"), rounding=ROUND_CEILING)) * TICK_KRW


def floor_tick(x) -> int:
    d = _dec(x) / Decimal(TICK_KRW)
    return int(d.quantize(Decimal("1"), rounding=ROUND_FLOOR)) * TICK_KRW


def calc_fee(gross_krw: int) -> int:
    """수수료 0.22% (원 단위 반올림). gross * 22 / 10000."""
    gross = int(gross_krw)
    return (gross * 22 + 5000) // 10000


def slippage_adjust(ref_price: int, side: str, enabled: bool = True,
                    pct: float = DEFAULT_SLIPPAGE_PCT,
                    min_krw: int = DEFAULT_SLIPPAGE_MIN_KRW):
    """주문 시점 기준가에 슬리피지를 반영한 체결가.

    매수: 기준가 + max(기준가*pct%, min_krw) → 10원 단위 ceil
    매도: 기준가 - max(기준가*pct%, min_krw) → 10원 단위 floor
    반환: (fill_price, slippage_krw)
    """
    ref = int(ref_price)
    if not enabled:
        return ref, 0
    pct = max(0.0, float(pct))
    min_krw = max(0, int(min_krw))
    adj = max(_dec(ref) * _dec(pct) / Decimal(100), Decimal(min_krw))
    if side == "buy":
        fill = ceil_tick(_dec(ref) + adj)
        if fill <= ref:
            fill = ref + TICK_KRW
    else:
        fill = floor_tick(_dec(ref) - adj)
        if fill >= ref:
            fill = max(TICK_KRW, ref - TICK_KRW)
        if fill <= 0:
            fill = TICK_KRW
    return fill, abs(fill - ref)


def theory_price_krw(gold_usd_oz: float, usd_krw: float) -> int:
    """1g 원화 이론가 = (GC=F USD/oz × USD/KRW) ÷ 31.1034768 → 10원 단위 반올림."""
    raw = _dec(gold_usd_oz) * _dec(usd_krw) / TROY_OUNCE_GRAMS
    return round_tick(raw)


def premium_pct(actual_krx: int, theory_krw: int) -> float:
    """괴리율(김치프리미엄, %) = (실제 KRX 종가 - 이론 환산가) / 이론 환산가 × 100."""
    if not theory_krw:
        return 0.0
    return (float(actual_krx) - float(theory_krw)) / float(theory_krw) * 100.0


def friction_pct(slippage_pct: float = DEFAULT_SLIPPAGE_PCT,
                 slippage_enabled: bool = True) -> float:
    """수수료 왕복(0.44%) + 슬리피지 왕복(%) 근사치."""
    slip = (slippage_pct * 2.0) if slippage_enabled else 0.0
    return FEE_ROUNDTRIP_PCT + slip


def break_even_rise_text(slippage_pct: float = DEFAULT_SLIPPAGE_PCT,
                         slippage_enabled: bool = True,
                         ref_price: int | None = None,
                         min_krw: int = DEFAULT_SLIPPAGE_MIN_KRW) -> str:
    """손익분기 안내 문구 — 반올림을 반영한 실제 매도 기준가·상승률을 기준으로 통일한다.

    ref_price 를 주면 round_trip_break_even(ref_price) 의 실제 손익분기 매도 기준가와
    상승률(+0.55% 등)을 앞세우고, 근사 마찰비용(수수료 0.44% + 슬리피지)은 괄호로 병기한다.
    """
    total = friction_pct(slippage_pct, slippage_enabled)
    fee_txt = (f"수수료 0.44% + 슬리피지 약 {total - 0.44:.2f}%" if slippage_enabled
               else "수수료 0.44% (슬리피지 OFF)")
    if ref_price:
        be = round_trip_break_even(int(ref_price), slippage_pct, slippage_enabled, min_krw)
        if be and be.get("break_even_ref"):
            return (f"손익분기 매도 기준가 {be['break_even_ref']:,}원 (+{be['rise_pct']:.2f}%) — {fee_txt} "
                    f"(근사 +{total:.2f}%) · 10원 호가·수수료 반올림 반영")
    return f"손익분기 약 +{total:.2f}% 상승해야 본전 ({fee_txt}) · 10원 호가·수수료 반올림 반영"


def break_even_sell_ref(avg_cost_per_gram, slippage_pct: float = DEFAULT_SLIPPAGE_PCT,
                        slippage_enabled: bool = True, min_krw: int = DEFAULT_SLIPPAGE_MIN_KRW):
    """1g당 평단(수수료·매수 슬리피지 포함) 이상이 되는 최소 매도 기준가(10원 호가)."""
    avg = float(avg_cost_per_gram or 0)
    if avg <= 0:
        return None
    ref = ceil_tick(avg)
    for _ in range(400):
        fill, _ = slippage_adjust(ref, "sell", slippage_enabled, slippage_pct, min_krw)
        _, _, proceeds = sell_proceeds(1, fill)
        if proceeds >= avg:
            return ref
        ref += TICK_KRW
    return None


def round_trip_break_even(ref_price: int, slippage_pct: float = DEFAULT_SLIPPAGE_PCT,
                          slippage_enabled: bool = True, min_krw: int = DEFAULT_SLIPPAGE_MIN_KRW):
    """현재 기준가에서 1g 매수 직후 본전이 되는 실제 매도 기준가·상승률(%)"""
    ref = int(ref_price)
    buy_fill, _ = slippage_adjust(ref, "buy", slippage_enabled, slippage_pct, min_krw)
    _, _, total = buy_cost(1, buy_fill)
    be = break_even_sell_ref(total, slippage_pct, slippage_enabled, min_krw)
    return {
        "ref": ref, "buy_fill": buy_fill, "cost_1g": total, "break_even_ref": be,
        "rise_pct": round((be / ref - 1) * 100, 2) if be else None,
    }


def fee_pass_flags(expected_move: float, friction: float):
    """표시 반올림(소수 둘째 자리) 기준으로 수수료/마찰비용 초과 여부를 판정 → (fee_edge_pct, passes_fee, passes_friction)."""
    e_r = round(float(expected_move), 2)
    fee_edge = round(e_r - FEE_ROUNDTRIP_PCT, 2)
    return fee_edge, (1 if fee_edge > 0 else 0), (1 if round(e_r - round(float(friction), 2), 2) > 0 else 0)


# ---------------------------------------------------------------------------
# 정량 지표·스코어
# ---------------------------------------------------------------------------
def clamp(v: float, lo: float = -100.0, hi: float = 100.0) -> float:
    return max(lo, min(hi, v))


def _clamp_or(v, lo: float, hi: float, dflt: float) -> float:
    """v2.1.3 — 숫자가 아니면 dflt, 숫자면 [lo, hi] 로 클램핑(JS engine.js clampNumOr 와 동일)."""
    try:
        n = float(v)
    except (TypeError, ValueError):
        return float(dflt)
    if not math.isfinite(n):
        return float(dflt)
    return max(lo, min(hi, n))


def compute_quant_score(ind: dict):
    """지표 dict → (score -100..100, parts dict). 필수 지표가 없으면 (None, {})."""
    required = ("mom5_pct", "mom20_pct", "fx10_pct", "dxy10_pct", "us10y_bp", "vol20_pct")
    for k in required:
        if ind.get(k) is None:
            return None, {}
    premium = ind.get("premium_pct")
    parts = {
        "mom5": clamp(ind["mom5_pct"] / 3.0 * 100),
        "mom20": clamp(ind["mom20_pct"] / 8.0 * 100),
        "fx": clamp(ind["fx10_pct"] / 2.5 * 100),
        "dxy": -clamp(ind["dxy10_pct"] / 2.0 * 100),
        "us10y": -clamp(ind["us10y_bp"] / 25.0 * 100),
        "vix": clamp((ind["vix"] - 18.0) / 8.0 * 100) if ind.get("vix") is not None else 0.0,
        "premium": 0.0,
    }
    if premium is not None:
        # 괴리율 1% 초과분을 과열로 보고 최대 ±100 보정
        parts["premium"] = clamp(-(premium - 1.0) / 2.0 * 100)
    total = sum(parts[k] * QUANT_WEIGHTS[k] for k in QUANT_WEIGHTS)
    return round(clamp(total), 4), {k: round(v, 4) for k, v in parts.items()}


def composite_score(quant: float, news: float) -> float:
    """복합 스코어 = 정량 65% + 뉴스 35% (-100 ~ +100)."""
    return round(clamp(QUANT_WEIGHT * quant + NEWS_WEIGHT * news), 4)


def classify_signal(score: float):
    """복합 스코어 → (signal code, 한글 라벨)."""
    for code, label, threshold in SIGNAL_BANDS:
        if score >= threshold:
            return code, label
    return "strong_sell", "강력 매도"


def expected_move_pct(score: float, vol20_pct: float,
                      mult: float | None = None) -> float:
    """기대 변동폭(절댓값, %). 향후 5거래일 기준.

    E = |score| / 100 × 20일 일간 변동성(%) × √5 × mult
    """
    if vol20_pct is None:
        vol20_pct = 1.0
    if mult is None:
        mult = EXPECTED_MOVE_MULT
    return round(abs(score) / 100.0 * float(vol20_pct) * math.sqrt(EXPECTED_HORIZON_DAYS) * mult, 4)


def expected_range_pct(score: float, vol20_pct: float,
                       mult: float | None = None):
    """향후 5거래일 예상 등락 범위 (중심, 하단, 상단) %."""
    vol20_pct = 1.0 if vol20_pct is None else float(vol20_pct)
    e = expected_move_pct(score, vol20_pct, mult)
    signed = math.copysign(e, score) if score != 0 else 0.0
    band = vol20_pct * math.sqrt(EXPECTED_HORIZON_DAYS)
    low = round(signed - band, 2)
    high = round(signed + band, 2)
    return round(signed, 2), low, high


def build_reasons(score: float, quant: float, news: float, parts: dict, ind: dict,
                  signal_code: str, expected_move: float,
                  slippage_pct: float = DEFAULT_SLIPPAGE_PCT,
                  slippage_enabled: bool = True,
                  news_count: int = 0) -> list[str]:
    """근거 3줄 요약."""
    p = parts or {}
    mom5 = ind.get("mom5_pct")
    mom20 = ind.get("mom20_pct")
    dxy10 = ind.get("dxy10_pct")
    us10y = ind.get("us10y_bp")
    fx10 = ind.get("fx10_pct")
    vix = ind.get("vix")
    r1 = (f"금 1g 원화가 5일 {mom5:+.2f}% · 20일 {mom20:+.2f}% 모멘텀에 "
          f"달러인덱스 10일 {dxy10:+.2f}% 움직임이 "
          f"{'우호적' if p.get('dxy', 0) >= 0 else '부담'}(정량 점수 {p.get('dxy', 0):+.0f})입니다.")
    r2 = (f"원달러 10일 {fx10:+.2f}% · 미 10년물 {us10y:+.1f}bp · VIX {vix:.1f} "
          f"→ 정량 {quant:+.1f}점, 뉴스 감성 {news:+.1f}점({news_count}건) → 복합 {score:+.1f}점으로 "
          f"'{SIGNAL_LABELS.get(signal_code, signal_code)}' 신호입니다.")
    total_friction = friction_pct(slippage_pct, slippage_enabled)
    # 표시(q2)와 같은 반올림 기준으로 비교해 "0.54%를 넘지만 0.54%에는 못 미친다" 같은 모순을 제거
    e = round(float(expected_move), 2)
    total_r = round(total_friction, 2)
    fee_r = round(float(FEE_ROUNDTRIP_PCT), 2)
    slip_r = round(max(0.0, total_friction - FEE_ROUNDTRIP_PCT), 2)
    if e > total_r:
        r3 = (f"기대 변동폭 {e:.2f}%가 왕복 마찰비용 {total_r:.2f}%"
              f"(수수료 0.44% + 슬리피지 {slip_r:.2f}%)를 "
              f"{e - total_r:+.2f}%p 상회합니다.")
    elif slippage_enabled and e > fee_r:
        r3 = (f"기대 변동폭 {e:.2f}%는 수수료 왕복 0.44%는 넘지만, 슬리피지 {slip_r:.2f}%를 포함한 "
              f"왕복 마찰비용 {total_r:.2f}%에는 {e - total_r:+.2f}%p 못 미칩니다 — 신중 진입 구간입니다.")
    elif not slippage_enabled:
        r3 = (f"기대 변동폭 {e:.2f}%가 왕복 수수료 {fee_r:.2f}%를 "
              f"{'넘습니다' if e > fee_r else '넘지 못해 관망이 유리합니다'}.")
    else:
        r3 = (f"기대 변동폭 {e:.2f}%가 왕복 수수료 0.44%를 "
              f"{'넘지만 슬리피지를 포함한 왕복 마찰비용보다 작아 신중 진입 구간입니다' if e > fee_r else '넘지 못해 관망이 유리합니다'}.")
    return [r1, r2, r3]


# ---------------------------------------------------------------------------
# 백테스트·포워드 공용 규칙 (계좌 수학)
# ---------------------------------------------------------------------------
def max_buy_grams(cash_krw: int, fill_price: int) -> int:
    """가용 현금으로 수수료까지 감안해 매수 가능한 1g 정수 단위 최대 수량.

    fill*(1+0.0022) = fill*10022/10000 이므로 (cash*10000)//(fill*10022) 와 같다.
    """
    if fill_price <= 0 or cash_krw <= 0:
        return 0
    return (int(cash_krw) * 10000) // (int(fill_price) * 10022)


def buy_cost(grams: int, fill_price: int):
    """매수 체결: (총 매입금액 gross, 수수료 fee, 총 결제액 total)."""
    gross = int(grams) * int(fill_price)
    fee = calc_fee(gross)
    return gross, fee, gross + fee


def sell_proceeds(grams: int, fill_price: int):
    """매도 체결: (총 매도금액 gross, 수수료 fee, 실수령액 proceeds)."""
    gross = int(grams) * int(fill_price)
    fee = calc_fee(gross)
    return gross, fee, gross - fee


def apply_buy(acct: dict, grams: int, fill_price: int):
    """계좌 dict 를 매수 체결로 갱신하고 trade 기록을 반환."""
    gross, fee, total = buy_cost(grams, fill_price)
    old_g = acct["grams"]
    old_cost = acct.get("avg_cost", 0.0) * old_g
    new_g = old_g + grams
    acct["cash_krw"] -= total
    acct["grams"] = new_g
    acct["avg_cost"] = (old_cost + total) / new_g if new_g else 0.0
    acct["total_fees_krw"] += fee
    acct["trade_count"] += 1
    return {
        "side": "buy", "grams": grams, "fill_price": fill_price,
        "gross_krw": gross, "fee_krw": fee, "net_krw": total,
        "realized_pnl_krw": None,
        "cash_after": acct["cash_krw"], "grams_after": new_g,
        "avg_cost_after": round(acct["avg_cost"], 4),
    }


def apply_sell(acct: dict, grams: int, fill_price: int):
    """계좌 dict 를 매도 체결로 갱신하고 trade 기록 반환 (realized_pnl 포함)."""
    gross, fee, proceeds = sell_proceeds(grams, fill_price)
    cost_basis = acct.get("avg_cost", 0.0) * grams
    realized = int(Decimal(str(proceeds - cost_basis)).quantize(Decimal("1"), rounding=ROUND_HALF_UP))
    acct["cash_krw"] += proceeds
    acct["grams"] -= grams
    acct["total_fees_krw"] += fee
    acct["realized_pnl_krw"] += realized
    acct["trade_count"] += 1
    if acct["grams"] <= 0:
        acct["grams"] = 0
        acct["avg_cost"] = 0.0
    return {
        "side": "sell", "grams": grams, "fill_price": fill_price,
        "gross_krw": gross, "fee_krw": fee, "net_krw": proceeds,
        "realized_pnl_krw": realized,
        "cash_after": acct["cash_krw"], "grams_after": acct["grams"],
        "avg_cost_after": round(acct["avg_cost"], 4),
    }


def new_account(initial_capital: int) -> dict:
    return {
        "initial_capital": int(initial_capital),
        "cash_krw": int(initial_capital),
        "grams": 0,
        "avg_cost": 0.0,
        "realized_pnl_krw": 0,
        "total_fees_krw": 0,
        "trade_count": 0,
        "last_buy_price": None,
        "tranche_count": 0,
        "consecutive_stops": 0,
        "cooldown_days_left": 0,
        "fee_brake": 0,
        "defensive": 0,
        "peak_equity": float(initial_capital),
    }


def market_value(acct: dict, price: int) -> int:
    return int(acct["cash_krw"]) + int(acct["grams"]) * int(price)


def mdd_pct(equity_series: list[float]) -> float:
    """최대낙폭(고점 대비 최저, 양수 %). 0이면 -0.0 이 아닌 0.0."""
    if not equity_series:
        return 0.0
    peak = equity_series[0]
    worst = 0.0
    for e in equity_series:
        peak = max(peak, e)
        if peak > 0:
            dd = (e - peak) / peak * 100.0
            worst = min(worst, dd)
    return round(max(0.0, -worst), 2)


# ---------------------------------------------------------------------------
# 리스크 안전장치 (서킷 브레이커 / 방어 모드 / 쿨다운 / 수수료 브레이크)
# ---------------------------------------------------------------------------
def merge_risk_rules(base: dict | None = None) -> dict:
    rules = dict(DEFAULT_RISK_RULES)
    if base:
        for k, v in base.items():
            if k in rules and v is not None:
                rules[k] = v
    return rules


def fee_last_window(fee_history: list[tuple[str, int]], window: int) -> int:
    """최근 window '체결일' 구간의 누적 수수료(구 함수·테스트 호환). fee_history: [(date, fee)] 날짜 오름차순."""
    if not fee_history:
        return 0
    recent_dates = []
    for d, _ in reversed(fee_history):
        if d not in recent_dates:
            recent_dates.append(d)
        if len(recent_dates) >= window:
            break
    cutoff = recent_dates[-1] if recent_dates else None
    return sum(f for d, f in fee_history if cutoff is not None and d >= cutoff)


def fee_window_sum(fee_history: list[tuple[str, int]], trading_dates: list[str], window: int) -> int:
    """최근 window '거래일' 구간의 누적 수수료 (수수료 브레이크 창 — 파이프라인·UI와 동일 기준).

    fee_history: [(date, fee)] 오늘까지 누적, trading_dates: 오늘까지의 거래일(날짜 오름차순).
    """
    if not fee_history:
        return 0
    w = max(1, int(window))
    cutoff = trading_dates[-w] if len(trading_dates) >= w else (trading_dates[0] if trading_dates else None)
    if cutoff is None:
        return 0
    return sum(f for d, f in fee_history if d >= cutoff)


def evaluate_risk(acct: dict, rules: dict, equity: int, peak_equity: float,
                  fees_last_window_krw: int, was_fee_brake: bool, was_defensive: bool,
                  baseline_equity: float | None = None):
    """거래일 시작 시점의 리스크 평가.

    baseline_equity: 손익 기준선 (기본: initial_capital). '재개하기' 시 현재 자산으로 새 기준선 설정.
    반환: {
      paused: bool, pause_code: str|None, pause_reason: str|None,
      circuit_triggered: bool, liquidate: bool,
      cooldown_active: bool, blocked_buy: bool,
      defensive: bool, fee_brake: bool,
      events: [{type, code, message}],
      cum_return_pct, drawdown_pct, peak_equity
    }
    """
    initial = float(acct["initial_capital"]) or 1.0
    baseline = float(baseline_equity or acct.get("risk_baseline_equity") or initial) or 1.0
    cum_return_pct = round((equity / baseline - 1.0) * 100.0, 4)
    peak = max(float(peak_equity or initial), float(equity))
    drawdown_pct = round((equity / peak - 1.0) * 100.0, 4) if peak else 0.0
    events = []

    res = {
        "paused": False, "pause_code": None, "pause_reason": None,
        "circuit_triggered": False, "liquidate": False,
        "cooldown_active": acct.get("cooldown_days_left", 0) > 0,
        "blocked_buy": acct.get("cooldown_days_left", 0) > 0,
        "defensive": False, "fee_brake": False,
        "events": events,
        "cum_return_pct": cum_return_pct, "drawdown_pct": drawdown_pct,
        "peak_equity": peak,
    }

    if int(rules.get("enabled", 1)) == 0:
        res["paused"] = True
        res["pause_code"] = "MANUAL"
        res["pause_reason"] = "사용자 수동 일시정지 상태입니다."
        return res

    # 3) 서킷 브레이커: 총 손실 -5% 또는 고점 대비 MDD -7%
    loss_limit = -abs(float(rules["circuit_loss_pct"]))
    mdd_limit = -abs(float(rules["circuit_mdd_pct"]))
    hit_loss = cum_return_pct <= loss_limit
    hit_mdd = drawdown_pct <= mdd_limit
    if hit_loss or hit_mdd:
        res["paused"] = True
        res["circuit_triggered"] = True
        code = "CIRCUIT_BOTH" if (hit_loss and hit_mdd) else ("CIRCUIT_LOSS" if hit_loss else "CIRCUIT_MDD")
        res["pause_code"] = code
        bits = []
        if hit_loss:
            bits.append(f"손익 기준선 대비 누적 손실 {cum_return_pct:+.2f}% ≤ -{abs(float(rules['circuit_loss_pct'])):.1f}%")
        if hit_mdd:
            bits.append(f"고점 대비 낙폭 {drawdown_pct:+.2f}% ≤ -{abs(float(rules['circuit_mdd_pct'])):.1f}%")
        res["pause_reason"] = " · ".join(bits) + " 기준 도달 — 자동매매를 즉시 정지했습니다."
        res["liquidate"] = bool(int(rules.get("liquidate_on_pause", 0))) and acct.get("grams", 0) > 0
        events.append({"type": "PAUSE", "code": code, "message": res["pause_reason"]})
        return res

    # 2) 방어 모드: 누적 손실 -3% 도달 시 매수 비중 50% 축소
    defensive_now = cum_return_pct <= -abs(float(rules["defensive_loss_pct"]))
    res["defensive"] = defensive_now
    if defensive_now and not was_defensive:
        events.append({
            "type": "MODE", "code": "DEFENSIVE_ON",
            "message": f"누적 손실 {cum_return_pct:+.2f}% ≤ -{abs(float(rules['defensive_loss_pct'])):.1f}% → 방어 모드 진입 (1회 매수 비중 {float(rules['defensive_size_cut_pct']):.0f}% 축소)",
        })
    elif (not defensive_now) and was_defensive:
        events.append({
            "type": "MODE", "code": "DEFENSIVE_OFF",
            "message": f"누적 손실 {cum_return_pct:+.2f}% 회복 → 방어 모드 해제",
        })

    # 4) 수수료 과매매 브레이크: 최근 20거래일 수수료 > 시드의 1.5%
    fee_threshold = initial * abs(float(rules["fee_brake_pct"])) / 100.0
    fee_brake_now = fees_last_window_krw > fee_threshold
    res["fee_brake"] = fee_brake_now
    if fee_brake_now and not was_fee_brake:
        events.append({
            "type": "MODE", "code": "FEE_BRAKE_ON",
            "message": f"최근 {int(rules['fee_window_days'])}거래일 수수료 {fees_last_window_krw:,}원이 시드의 {float(rules['fee_brake_pct']):.1f}%({fee_threshold:,.0f}원)를 초과 → 보수 모드 (확신도 임계 +{float(rules['fee_brake_score_boost']):.0f}점)",
        })
    elif (not fee_brake_now) and was_fee_brake:
        events.append({
            "type": "MODE", "code": "FEE_BRAKE_OFF",
            "message": f"최근 수수료 {fees_last_window_krw:,}원이 기준 이하로 내려와 보수 모드 해제",
        })

    return res


def register_sell_outcome(acct: dict, rules: dict, realized_pnl_krw: int, is_stop_loss: bool = False):
    """매도 체결 후 연속 손절 카운트·쿨다운 갱신. 이벤트 목록 반환."""
    events = []
    if realized_pnl_krw < 0:
        acct["consecutive_stops"] = int(acct.get("consecutive_stops", 0)) + 1
    else:
        acct["consecutive_stops"] = 0
    cd = int(rules.get("cooldown_days", 3))
    # 분할·모멘텀 봇: 손절 1회만으로도 3거래일 쿨다운 (원 브리프 규칙)
    if is_stop_loss and cd > 0:
        acct["cooldown_days_left"] = max(int(acct.get("cooldown_days_left", 0)), cd)
        events.append({
            "type": "COOLDOWN", "code": "COOLDOWN_START",
            "message": f"손절 발생 → {cd}거래일 신규 매수 금지(쿨다운) 시작",
        })
    # 전체 봇 공통: 2회 연속 손절 → 3거래일 쿨다운
    max_stops = int(rules.get("max_consecutive_stops", 2))
    if int(acct.get("consecutive_stops", 0)) >= max_stops and max_stops > 0:
        acct["consecutive_stops"] = 0
        acct["cooldown_days_left"] = max(int(acct.get("cooldown_days_left", 0)), cd)
        events.append({
            "type": "COOLDOWN", "code": "CONSECUTIVE_STOPS",
            "message": f"손실 실현 {max_stops}회 연속 → {cd}거래일 신규 매수 금지(쿨다운) 시작",
        })
    return events


def cooldown_started_today(events) -> bool:
    """register_sell_outcome 이벤트 목록에 새 쿨다운 시작(COOLDOWN)이 있는지."""
    return any(e.get("type") == "COOLDOWN" for e in (events or []))


def end_of_day_cooldown(acct: dict, cooldown_blocked_today: bool, cooldown_started_today: bool = False):
    """쿨다운 중이던 거래일이 끝나면 잔여 일수 1일 차감.

    오늘 매도(손절·연속 손절)로 새 쿨다운이 시작·갱신된 경우에는 오늘을 쿨다운 1일차로 세지 않는다.
    이미 쿨다운 중이던 날에 손절이 또 나면 새 쿨다운에서 1거래일이 모자라던 off-by-one 수정:
    쿨다운 시작일(오늘) 다음 거래일부터 정확히 cooldown_days 거래일을 막는다.
    """
    if cooldown_started_today:
        return
    if cooldown_blocked_today and int(acct.get("cooldown_days_left", 0)) > 0:
        acct["cooldown_days_left"] = int(acct["cooldown_days_left"]) - 1


def current_status(acct: dict, paused: bool) -> str:
    if paused:
        return STATUS_PAUSED
    if int(acct.get("cooldown_days_left", 0)) > 0:
        return STATUS_COOLDOWN
    if int(acct.get("defensive", 0)):
        return STATUS_DEFENSIVE
    return STATUS_NORMAL


def risk_headroom(equity: int, initial_capital: int, peak_equity: float, rules: dict,
                  baseline_equity: float | None = None):
    """정지선까지 남은 여유(%p). 양수 = 아직 여유, 0 이하 = 기준 도달."""
    initial = float(initial_capital) or 1.0
    baseline = float(baseline_equity or initial) or 1.0
    cum_return_pct = (equity / baseline - 1.0) * 100.0
    peak = max(float(peak_equity or equity), float(equity))
    drawdown_pct = (equity / peak - 1.0) * 100.0 if peak else 0.0
    return {
        "cum_return_pct": round(cum_return_pct, 2),
        "drawdown_pct": round(drawdown_pct, 2),
        "to_circuit_loss_pp": round(cum_return_pct + abs(float(rules["circuit_loss_pct"])), 2),
        "to_circuit_mdd_pp": round(drawdown_pct + abs(float(rules["circuit_mdd_pct"])), 2),
        "to_defensive_pp": round(cum_return_pct + abs(float(rules["defensive_loss_pct"])), 2),
    }


# ---------------------------------------------------------------------------
# 전략별 매매 판단 (포워드 당일 판단 + 백테스트 일별 판단 공용)
# ---------------------------------------------------------------------------
def decide_action(strategy_id: str, acct: dict, ctx: dict, params: dict, rules: dict,
                  risk: dict):
    """오늘의 매매 판단 (최대 1회).

    ctx: score, expected_move_pct, price(기준가), day_ret_pct, sma20, open_overheat(bool)
    반환: None 또는 {"side": "buy"|"sell", "budget_krw"|"grams", "reason", "note", "is_stop_loss"}
    """
    score = float(ctx.get("score") or 0.0)
    price = int(ctx.get("price") or 0)
    e_move = float(ctx.get("expected_move_pct") or 0.0)
    sma20 = ctx.get("sma20")
    day_ret = ctx.get("day_ret_pct") or 0.0
    open_overheat = bool(ctx.get("open_overheat"))
    grams = int(acct.get("grams", 0))
    cash = int(acct.get("cash_krw", 0))
    initial = int(acct.get("initial_capital", 0))
    avg_cost = float(acct.get("avg_cost", 0.0) or 0.0)

    if risk.get("paused"):
        if risk.get("liquidate") and grams > 0:
            return {"side": "sell", "grams": grams, "reason": "circuit_liquidate",
                    "note": "서킷브레이커 발동 · 전량 현금화 설정", "is_stop_loss": False}
        return None

    # v2.1.0 — 아침 급등 목표 익절: 보유 중인 관리 봇(기준선 buy_hold 제외)이 평단 대비 +목표%에 닿으면 전량 익절
    # (09:40 개장 체크에서 포착한 morning_tp_signal 이 있으면 15:10 시세가 목표 밑으로 내려와도 익절한다)
    if (bool(ctx.get("morning_tp_enabled")) and strategy_id in RISK_MANAGED_STRATEGIES
            and grams > 0 and avg_cost > 0):
        mtp = float(ctx.get("morning_tp_pct") or DEFAULT_MORNING_TP_PCT)
        mtp_target = avg_cost * (1.0 + mtp / 100.0)
        if price >= mtp_target or bool(ctx.get("morning_tp_signal")):
            return {"side": "sell", "grams": grams, "reason": "morning_gap_tp",
                    "note": f"아침 급등 목표 익절: 현재가 {price:,}원 ≥ 평단 {avg_cost:,.0f}원 +{mtp:.1f}% → 전량 매도",
                    "is_stop_loss": False}

    blocked_buy = bool(risk.get("blocked_buy")) or open_overheat
    defensive = bool(risk.get("defensive"))
    cut_pct = float(rules.get("defensive_size_cut_pct", 50.0))
    size_mult = (1.0 - cut_pct / 100.0) if defensive else 1.0
    boost = float(rules.get("fee_brake_score_boost", 10.0)) if risk.get("fee_brake") else 0.0

    if strategy_id == "buy_hold":
        if grams == 0 and cash > 0:
            return {"side": "buy", "budget_krw": cash, "reason": "initial_buy",
                    "note": "첫 거래일 전량 매수 후 단순 보유", "is_stop_loss": False}
        return None

    if strategy_id == "ai_signal":
        ai_buy_base = float(params.get("ai_buy_score", AI_SIGNAL_BAND))
        ai_sell_base = float(params.get("ai_sell_score", AI_SIGNAL_BAND))
        buy_thr = ai_buy_base + boost
        if grams == 0:
            if (not blocked_buy) and score > buy_thr and cash > 0:
                budget = int(cash * size_mult)
                return {"side": "buy", "budget_krw": budget, "reason": "signal_buy",
                        "note": f"복합 스코어 {score:+.1f} > +{buy_thr:.0f} → 매수"
                                + (" (방어 모드 50% 축소)" if defensive else ""),
                        "is_stop_loss": False}
        else:
            if score < -ai_sell_base:
                return {"side": "sell", "grams": grams, "reason": "signal_sell",
                        "note": f"복합 스코어 {score:+.1f} < -{ai_sell_base:.0f} → 매도", "is_stop_loss": False}
        return None

    if strategy_id == "fee_guard":
        margin = float(params.get("fee_guard_margin_pct", DEFAULT_FEE_GUARD_MARGIN_PCT))
        threshold = FEE_ROUNDTRIP_PCT + margin          # 0.44% + 안전마진
        score_thr = float(params.get("fee_guard_score", 25.0)) + boost
        if grams == 0:
            if (not blocked_buy) and score >= score_thr and e_move >= threshold and cash > 0:
                budget = int(cash * size_mult)
                return {"side": "buy", "budget_krw": budget, "reason": "fee_guard_buy",
                        "note": f"기대 변동폭 {e_move:.2f}% ≥ 왕복 수수료 0.44%+안전마진 {margin:.1f}% (스코어 {score:+.1f})",
                        "is_stop_loss": False}
        else:
            if score <= -score_thr and e_move >= threshold:
                return {"side": "sell", "grams": grams, "reason": "fee_guard_sell",
                        "note": f"하락 확신(스코어 {score:+.1f}) · 기대 변동폭 {e_move:.2f}% ≥ {threshold:.2f}% → 청산",
                        "is_stop_loss": False}
        return None

    if strategy_id == "momentum_dca":
        tp = float(params.get("take_profit_pct", DEFAULT_TAKE_PROFIT_PCT))
        sl = float(params.get("stop_loss_pct", DEFAULT_STOP_LOSS_PCT))
        avg_cost = float(acct.get("avg_cost", 0.0) or 0.0)
        if grams == 0:
            tranches = 0
        else:
            tranches = int(acct.get("tranche_count", 0))
        if grams > 0 and avg_cost > 0:
            if price >= avg_cost * (1.0 + tp / 100.0):
                return {"side": "sell", "grams": grams, "reason": "take_profit",
                        "note": f"익절: 현재가 {price:,}원 ≥ 평균단가+{tp:.1f}% → 전량 매도",
                        "is_stop_loss": False}
            if price <= avg_cost * (1.0 - sl / 100.0):
                return {"side": "sell", "grams": grams, "reason": "stop_loss",
                        "note": f"손절: 현재가 {price:,}원 ≤ 평균단가-{sl:.1f}% → 전량 매도 · 쿨다운",
                        "is_stop_loss": True}
        tranche_budget = int(initial / 4.0 * size_mult)
        if grams == 0:
            # 하락 구간 분할 매수 시작: 20일선 아래 또는 -1% 급락, 또는 강한 상승 모멘텀(≥strong)
            dca_min_base = float(params.get("dca_min_score", 0.0))
            dca_strong = float(params.get("dca_strong_score", 25.0))
            score_min = dca_min_base + (10.0 if boost > 0 else 0.0)
            pullback = (sma20 is not None and price <= sma20 * 0.995) or day_ret <= -1.0
            if (not blocked_buy) and score >= score_min and (pullback or score >= dca_strong) and cash > 0:
                budget = min(tranche_budget, cash)
                return {"side": "buy", "budget_krw": budget, "reason": "dca_initial",
                        "note": f"분할 매수 1/4: {'20일선 -0.5% 이하' if pullback else f'모멘텀 ≥{dca_strong:.0f}'} · 스코어 {score:+.1f}",
                        "is_stop_loss": False}
        else:
            last_buy = acct.get("last_buy_price")
            if (tranches < 4 and last_buy and price <= float(last_buy) * 0.98 and score > -25
                    and not blocked_buy and cash > 0):
                budget = min(tranche_budget, cash)
                return {"side": "buy", "budget_krw": budget, "reason": "dca_add",
                        "note": f"분할 매수 {tranches + 1}/4: 직전 매수가 대비 -2% 하락 · 스코어 {score:+.1f}",
                        "is_stop_loss": False}
        return None

    return None


def execute_action(acct: dict, action: dict, ref_price: int, slippage_enabled: bool = True,
                   slippage_pct: float = DEFAULT_SLIPPAGE_PCT,
                   slippage_min_krw: int = DEFAULT_SLIPPAGE_MIN_KRW):
    """판단(action)을 슬리피지 반영 체결가로 실행. trade dict 반환 또는 None."""
    if not action:
        return None
    side = action["side"]
    fill_price, slip = slippage_adjust(ref_price, side, slippage_enabled, slippage_pct, slippage_min_krw)
    if side == "buy":
        budget = int(action.get("budget_krw", acct["cash_krw"]))
        budget = min(budget, int(acct["cash_krw"]))
        grams = max_buy_grams(budget, fill_price)
        if grams < 1:
            return None
        rec = apply_buy(acct, grams, fill_price)
        acct["last_buy_price"] = fill_price
        acct["tranche_count"] = int(acct.get("tranche_count", 0)) + 1
    else:
        grams = int(action.get("grams", acct["grams"]))
        grams = min(grams, int(acct["grams"]))
        if grams < 1:
            return None
        rec = apply_sell(acct, grams, fill_price)
        if acct["grams"] == 0:
            acct["tranche_count"] = 0
            acct["last_buy_price"] = None
    rec.update({
        "ref_price": int(ref_price),
        "slippage_krw": int(slip),
        "reason": action.get("reason"),
        "note": action.get("note"),
        "is_stop_loss": bool(action.get("is_stop_loss")),
    })
    return rec


# ---------------------------------------------------------------------------
# 뉴스 감성 휴리스틱 v2.1 (무키 환경·기존 뉴스 재점수화용)
#
# 금 가격 기준 호재(+)/악재(-) 규칙
#  - 달러 강세 · 금리 상승/긴축/매파 → 금 악재 (−)   /  달러 약세 · 금리 인하/완화 → 금 호재 (+)
#  - 단어 경계(\b) 매칭으로 부분문자열 오탐(예: below 안의 low) 방지
#  - 부정어 반전(not/no/won't/안 … 않) 처리
#  - 문맥 주어(달러·금리·환율·금)별 방향 판정 후 해당 구간을 '소비'해 이중 가산 방지
#  v2.1: 금 가격의 직접 동사(fall/drop/dip/slide/surge/rally …)에 라벨(±15)을 넘는 가중치,
#        'strong/weak dollar' 처럼 주어 앞에 오는 수식어 반영, 'steadies/steady' 같은 약한 중립어는
#        방향으로 읽지 않음(중립어가 금 하락·상승을 상쇄하지 않음), 일반 악재 단어는 음수로 반영.
# ---------------------------------------------------------------------------
_NEG_EN_TAIL = re.compile(
    r"(?:\bnot|\bno|\bnever|\bwon'?t|\bwill\s+not|\bdoesn'?t|\bdidn'?t|\bisn'?t|\baren'?t|\bwithout|\bfails?\s+to|\bunlikely\s+to)\b[\s\w'-]{0,18}$"
)
_SENT_SPLIT = re.compile(r"[.!?…\n]|·{2,}")
_KOR_NEG_BEFORE = re.compile(r"(?:안|못)\s*$")
_KOR_NEG_AFTER = re.compile(r"^[\s\w]{0,6}?(?:지\s?)?(?:않|못하|못\s|없)")

_DOLLAR_SUBJ = re.compile(r"(?:달러인덱스|달러화|(?<![0-9])달러|미\s?달러|dxy|\bdollar(?:\s+index)?\b|greenback)")
_RATE_SUBJ = re.compile(r"(?:기준금리|국채\s?수익률|국채금리|채권\s?금리|금리|수익률|\byields?\b|\btreasury\b|\bfed\b|연준|연방준비제도|\brates?\b)")
_FX_SUBJ = re.compile(r"(?:원/달러\s?환율|원달러\s?환율|환율|\busd/?krw\b)")
_GOLD_SUBJ = re.compile(r"(?:금값|금\s?가격|금\s?시세|금\s?현물|금\s?선물|국제\s?금|\bgold(?:\s+prices?)?\b|\bxau(?:/usd)?\b)")
_OTHER_SUBJ_CUT = re.compile(r"(?:금값|금\s?가격|금\s?시세|금\s?현물|금\s?선물|국제\s?금|\bgold\b|비트코인|유가|주가|코스피|코스닥|나스닥|다우|환율|\busd/?krw\b)")

_DOLLAR_RISE = re.compile(r"(?:강세|강해|상승세?|오름|오른|급등|랠리|최고치?|신고가|고점|반등|솟|\bstrong(?:er)?\b|\bstrengthens?\b|\bfirms?\b|\bfirmer\b|\bris(?:e|es|ing)\b|\bclimb(?:s|ed|ing)?\b|\brall(?:y|ies|ied)\b|\bgain(?:s|ed)?\b|\bsurg(?:e|es|ed)\b|\bjump(?:s|ed)?\b|\bhighest\b|\bhigh\b)")
_DOLLAR_FALL = re.compile(r"(?:약세|약해|하락세?|하락|내림|내려|밀림|후퇴|\bweak(?:er)?\b|\bweakens?\b|\bsoftens?\b|\beas(?:e|es|ing)\b|\bfall(?:s|ing)?\b|\bfell\b|\bslip(?:s|ped)?\b|\bdip(?:s|ped)?\b|\bdrop(?:s|ped)?\b|\bslid(?:e|es)\b|\bdeclin(?:e|es|ed)\b|\blos(?:e|es)\b|\blower\b|\blow\b|\blowest\b)")
_HIGH_THEN_FALL = re.compile(r"(?:최고치?|신고가|고점|정점|\bhigh\b|\brecord\b)[^.!?…\n]{0,10}?(?:서|에서|후|이후|\bfrom\b|\bafter\b)[^.!?…\n]{0,10}?(?:하락|약세|내림|후퇴|밀림|내려|\bweak|\bfall|\bfell|\bslip|\bdip|\bdrop|\bslid|\bdeclin|\blower|\bdown)")

_RATE_HIKE = re.compile(r"(?:인상|상승세?|오름|급등|긴축|매파|\bhikes?\b|\braise[sd]?\b|\bhigher\b|\bhawkish\b|\btighten(?:s|ing)?\b|\bjump(?:s|ed)?\b|\bsurg(?:e|es|ed)\b|\bris(?:e|es|ing)\b)")
_RATE_EASE = re.compile(r"(?:인하|동결|완화|비둘기|\bcuts?\b|\blower\b|\bdovish\b|\bpause\b|\beas(?:e|es|ing)\b|\bfall(?:s|ing)?\b|\bfell\b|\bslip(?:s|ped)?\b|\bdrop(?:s|ped)?\b|\bdeclin(?:e|es|ed)\b|하락)")
# v2.1: 'rate cut bets rise' / 'hike bets fall' — 방향 동사가 금리 자체가 아니라 '배팅·기대'를 수식하는 패턴
_RATE_BET = re.compile(
    r"\b(cuts?|hikes?|raises?|pauses?|tighten(?:s|ing)?|eas(?:e|es|ing))\b[^.;!?]{0,26}?"
    r"\b(?:bets?|hopes?|expectations?|odds|probabilit(?:y|ies)|chances?)\b[^.;!?]{0,14}?"
    r"\b(rise|rises|rising|higher|grow|grows|growing|fall|falls|falling|ease|eases|easing|slip|slips|lower|drop|drops|decline|declines|fade|fades|fading|wane|wanes|cut|cuts)\b"
)
_RATE_BET_RISE = re.compile(r"\b(?:rise|rises|rising|higher|grow|grows|growing)\b")
_CAUSE_CUT = re.compile(r"(?:힘입어|덕분|덕택|영향(?:으로|에)|여파(?:로|에)|기대(?:에|감에|로)|때문)")
# 절 경계(쉼표·세미콜론·대시) — 뒤 절의 다른 주어 동사(예: 'Wall Street surges')가 달러·금리 방향으로 오인되지 않게
_CLAUSE_CUT = re.compile(r"[,;—–]|\s-\s")

# v2.1 직접 동사 가중치: 금(price) 주어 + 하락/상승 동사 한 번이면 라벨 경계(±15)를 넘는다.
_GOLD_RISE_WORDS = [
    ("급등", 16), ("상승세", 12), ("상승", 10), ("강세", 14), ("사상\\s?최고", 20), ("최고치", 16), ("신고가", 18),
    ("반등", 10), ("회복", 8), ("랠리", 16), ("오름세", 10), ("치솟", 16), ("고공행진", 16), ("상향", 8), ("돌파", 12),
    (r"\bsurges?\b", 18), (r"\bsurged\b", 18), (r"\brall(?:y|ies|ied)\b", 16), (r"\ball[- ]time\s+high\b", 20),
    (r"\b(?:hits?|hit|reaches?|reached|sets?|set|posts?|notches?|touches?|surges?\s+to|rises?\s+to|climbs?\s+to)\s+(?:a\s+|new\s+|fresh\s+)?record(?:\s+high)?\b", 20),
    (r"\brecord\s+high\b", 10),  # 수준 언급(예: 'near record high')은 약하게만
    (r"\bgains?\b", 14), (r"\bgained\b", 14), (r"\bjumps?\b", 16), (r"\bjumped\b", 16), (r"\bjumping\b", 16),
    (r"\bclimbs?\b", 16), (r"\bclimbed\b", 16), (r"\bclimbing\b", 16),
    (r"\brebounds?\b", 12), (r"\brebounded\b", 12), (r"\bsoars?\b", 18), (r"\bsoared\b", 18), (r"\bsoaring\b", 18),
    (r"\brises?\b", 16), (r"\brising\b", 16), (r"\brose\b", 16), (r"\badvances?\b", 16), (r"\badvanced\b", 16),
    (r"\blifts?\b", 12), (r"\bupside\b", 10),
    (r"\bedges?\s+(?:higher|up)\b", 12),
    (r"\boptimistic\b", 15), (r"\bbullish\b", 14), (r"\bup\b", 6),
]
_GOLD_FALL_WORDS = [
    ("급락", 20), ("폭락", 24), ("하락", 10), ("약세", 14), ("신저가", 20), ("최저", 12), ("추락", 20), ("급감", 14),
    ("하향", 8), ("차익\\s?실현", 12), ("매도", 8), ("이탈", 10), ("조정", 8), ("약보합", 6), ("떨어", 10), ("빠지", 10), ("밀려", 8),
    (r"\bplunges?\b", 20), (r"\bplunging\b", 20), (r"\bslumps?\b", 16), (r"\bdrops?\b", 16), (r"\bdropped\b", 16),
    (r"\bdropping\b", 16), (r"\bfalls?\b", 16), (r"\bfalling\b", 16), (r"\bfell\b", 16),
    (r"\btumbles?\b", 18), (r"\btumbling\b", 18), (r"\bsell-?off\b", 16), (r"\brecord\s+lows?\b", 18), (r"\bbearish\b", 14),
    (r"\bdownside\b", 10), (r"\bslides?\b", 16), (r"\bsliding\b", 16), (r"\bdeclines?\b", 16), (r"\bdeclining\b", 16),
    (r"\bdips?\b", 16), (r"\bdipped\b", 16), (r"\bdropped\b", 16),
    (r"\bslips?\b", 12), (r"\bslipped\b", 12), (r"\bslipping\b", 12), (r"\bdowngrades?\b", 10), (r"\bdown\b", 10), (r"\blowest\b", 10),
    (r"\bedges?\s+(?:lower|down|off)\b", 16), (r"\bretreats?\b", 14), (r"\bretreating\b", 14),
    (r"\bweak(?:er|ens)?\b", 10), (r"\bpressures?\b", 8), (r"\boutflows?\b", 8), (r"\bloses\b", 8), (r"\blower\b", 12),
]
_GENERIC_POS_WORDS = [
    ("안전자산", 14), ("지정학", 12), ("위험\\s?회피", 12), ("불확실성", 6), ("전쟁", 8), ("긴장", 6), ("위기", 6),
    ("금\\s?매수", 12), ("금\\s?수요", 10), ("중앙은행\\s?매입", 14), ("인플레이션", 6), ("투자\\s?매력", 8),
    ("비둘기", 10), ("연준\\s?완화", 12),
    (r"\boptimistic\b", 15), (r"\bbullish\b", 14), (r"\bupside\b", 10),
    (r"\bsafe[- ]haven\b", 14), (r"\bgeopolitical\b", 12), (r"\btensions?\b", 8), (r"\brisk\s+aversion\b", 12),
    (r"\bhaven\s+demand\b", 12), (r"\bcentral\s+bank\s+buying\b", 14), (r"\bdemand\b", 6),
    (r"\binflows?\b", 8), (r"\boutperform\b", 8), (r"\brecovery\b", 6), (r"\beasing\b", 8), (r"\bdovish\b", 12),
    (r"\bwar\b", 8),
]
_GENERIC_NEG_WORDS = [
    ("매파", 10), ("긴축", 12), ("위험\\s?선호", 8), ("차익\\s?실현", 12), ("우려", 6), ("부담", 8),
    (r"\bprofit[- ]taking\b", 12), (r"\bselloff\b", 16), (r"\bhawkish\b", 12), (r"\brisk[- ]on\b", 8),
    (r"\bpressures?\b", 8), (r"\boutflows?\b", 8), (r"\bweighs?\b", 8), (r"\bweighed\b", 8),
]
# 주어 앞에 오는 달러 수식어(v2.1) — 'strong dollar' 처럼 방향이 주어 앞에 있는 경우를 직접 판정
_DOLLAR_PRE_STRONG = re.compile(r"\b(?:strong(?:er)?|firm(?:er)?|rising|higher|rallying)\s+(?:u\.?s\.?\s+)?(?:dollar|greenback|dxy)\b")
_DOLLAR_PRE_WEAK = re.compile(r"\b(?:weak(?:er)?|soft(?:er)?|falling|lower|slipping)\s+(?:u\.?s\.?\s+)?(?:dollar|greenback|dxy)\b")
# 금을 목적어로 취하는 직접 동사(v2.1): 'dollar lifts gold' → 금값 상승 / 'weighs on gold' → 금값 하락
_GOLD_OBJ_RISE = re.compile(r"\b(?:lifts?|boosts?|fuels?|underpins?|supports?)\s+(?:gold|bullion|gold\s+prices?|prices?)\b")
_GOLD_OBJ_FALL = re.compile(r"\b(?:weighs?\s+on|drags?|caps?|pressures?)\s+(?:gold|bullion|gold\s+prices?|prices?)\b")
# 한국어 선행 수식(v2.1): '급락한 국제 금값' · '상승세인 금값' (방향어가 금값보다 앞에 오는 문형)
_GOLD_PRE_KO_FALL = re.compile(r"(?:급락|폭락|추락|하락|약세|밀리는)\s*(?:한|하는|세|중|인)?\s*(?:국제\s*)?(?:금값|금\s?가격|금\s?시세)")
_GOLD_PRE_KO_RISE = re.compile(r"(?:급등|상승|반등|랠리|강세|오름)\s*(?:한|하는|세|중|인)?\s*(?:국제\s*)?(?:금값|금\s?가격|금\s?시세)")


def _compile_rules(words):
    out = []
    for k, w in words:
        pat = k if ("\\" in k or "(" in k) else re.escape(k)
        out.append((re.compile(pat, re.IGNORECASE), w, k))
    return out


_GENERIC_POS_RULES = _compile_rules(_GENERIC_POS_WORDS)
_GENERIC_NEG_RULES = _compile_rules(_GENERIC_NEG_WORDS)
_GOLD_RISE_RULES = _compile_rules(_GOLD_RISE_WORDS)
_GOLD_FALL_RULES = _compile_rules(_GOLD_FALL_WORDS)


def _is_negated(text: str, start: int, end: int) -> bool:
    pre = text[max(0, start - 28):start]
    cut = -1
    for sep in ".!?…\n,·—":
        idx = pre.rfind(sep)
        if idx > cut:
            cut = idx
    if cut >= 0:
        pre = pre[cut + 1:]
    if _NEG_EN_TAIL.search(pre):
        return True
    if _KOR_NEG_BEFORE.search(pre):
        return True
    post = text[end:end + 10]
    if _KOR_NEG_AFTER.search(post):
        return True
    return False


def _window(text: str, start: int, limit: int = 30, stop_at_other_subject: bool = True) -> str:
    w = text[start:start + limit]
    cut = len(w)
    mm = _SENT_SPLIT.search(w)
    if mm:
        cut = min(cut, mm.start())
    if stop_at_other_subject:
        mm = _OTHER_SUBJ_CUT.search(w)
        if mm:
            cut = min(cut, mm.start())
        mm = _CAUSE_CUT.search(w)
        if mm:
            cut = min(cut, mm.start())
        lead = len(w) - len(w.lstrip(" ,;:—–-"))
        mm = _CLAUSE_CUT.search(w, lead)
        if mm:
            cut = min(cut, mm.start())
    return w[:cut]


def _last_match(regex, w: str):
    last = None
    for mm in regex.finditer(w):
        last = mm
    return last


def _add_context(text: str, subj_re, kind: str, spans: list, hits: list):
    """달러·금리·환율 문맥 주어별 방향 판정. 반환: 점수 합."""
    total = 0.0
    for sm in subj_re.finditer(text):
        s_start, s_end = sm.span()
        if any(not (s_end <= a or s_start >= b) for a, b in spans):
            continue  # 이미 소비된 구간(다른 문맥 안)은 건너뜀
        w = _window(text, s_end, 30, True)
        if not w.strip():
            continue
        if kind == "dollar":
            if _HIGH_THEN_FALL.search(w):
                dirn = "fall"
            else:
                r, f = _last_match(_DOLLAR_RISE, w), _last_match(_DOLLAR_FALL, w)
                if r is None and f is None:
                    continue
                dirn = "rise" if (r is not None and (f is None or r.start() > f.start())) else "fall"
            if dirn == "rise":
                wt, lab = -18, "달러 강세→금 약세"
            else:
                wt, lab = 12, "달러 약세→금 호재"
        elif kind == "rate":
            bet = _RATE_BET.search(w)
            if bet:
                # 'cut bets rise' → 완화 쪽으로 해석 / 'hike bets fall' → 인하·완화 쪽으로 해석
                stance_ease = bool(re.match(r"(?:cut|ease|pause)", bet.group(1)))
                dir_rise = bool(_RATE_BET_RISE.match(bet.group(2)))
                toward_ease = stance_ease if dir_rise else (not stance_ease)
                wt, lab = (14, "금리 인하·완화→금 호재") if toward_ease else (-16, "금리 인상·긴축→금 악재")
                if _is_negated(text, s_start, s_end):
                    wt = -wt
                total += wt
                if lab not in hits:
                    hits.append(lab)
                spans.append((s_start, s_end + len(w)))
                continue
            e, h = _last_match(_RATE_EASE, w), _last_match(_RATE_HIKE, w)
            if e is None and h is None:
                continue
            if e is not None and (h is None or e.start() > h.start()):
                wt, lab = 14, "금리 인하·완화→금 호재"
            else:
                wt, lab = -16, "금리 인상·긴축→금 악재"
        else:  # fx (원/달러 환율)
            r, f = _last_match(_DOLLAR_RISE, w), _last_match(_DOLLAR_FALL, w)
            if r is None and f is None:
                continue
            if r is not None and (f is None or r.start() > f.start()):
                wt, lab = 6, "환율 상승(원화 약세)→원화 금값 우호"
            else:
                wt, lab = -6, "환율 하락(원화 강세)→원화 금값 부담"
        if _is_negated(text, s_start, s_end):
            wt = -wt
        total += wt
        if lab not in hits:
            hits.append(lab)
        spans.append((s_start, s_end + len(w)))
    return total


def _add_direct(text: str, regex, weight: int, label: str, spans: list, hits: list):
    total = 0.0
    for mm in regex.finditer(text):
        a, b = mm.span()
        if any(not (b <= x or a >= y) for x, y in spans):
            continue
        wt = -weight if _is_negated(text, a, b) else weight
        total += wt
        if label not in hits:
            hits.append(label)
        spans.append((a, b))
    return total


def _add_gold_context(text: str, spans: list, hits: list):
    total = 0.0
    for sm in _GOLD_SUBJ.finditer(text):
        s_start, s_end = sm.span()
        if any(not (s_end <= a or s_start >= b) for a, b in spans):
            continue
        w = _window(text, s_end, 36, False)
        if not w.strip():
            continue
        hi = _HIGH_THEN_FALL.search(w)
        if hi:
            g_a, g_b = s_end + hi.start(), s_end + hi.end()
            if not any(not (g_b <= a or g_a >= b) for a, b in spans):
                wt = -12
                if _is_negated(text, g_a, g_b):
                    wt = -wt
                total += wt
                if "금값 하락" not in hits:
                    hits.append("금값 하락")
                spans.append((g_a, g_b))
            continue
        val = 0.0
        for rx, wt, _kw in _GOLD_RISE_RULES:
            for mm in rx.finditer(w):
                g_a, g_b = s_end + mm.start(), s_end + mm.end()
                if any(not (g_b <= a or g_a >= b) for a, b in spans):
                    continue
                ww = -wt if _is_negated(text, g_a, g_b) else wt
                val += ww
                spans.append((g_a, g_b))
        for rx, wt, _kw in _GOLD_FALL_RULES:
            for mm in rx.finditer(w):
                g_a, g_b = s_end + mm.start(), s_end + mm.end()
                if any(not (g_b <= a or g_a >= b) for a, b in spans):
                    continue
                ww = wt if _is_negated(text, g_a, g_b) else -wt
                val += ww
                spans.append((g_a, g_b))
        if val == 0:
            continue
        # 'steadies/steady' 같은 약한 중립어는 방향 판정에 쓰지 않는다(상쇄 없음).
        val = max(-30, min(30, val))
        total += val
        hits.append("금값 상승" if val > 0 else "금값 하락")
    return total


def _clean_keyword_label(kw: str) -> str:
    """정규식 키워드 패턴 → 사람이 읽는 키워드 라벨(예: '\\bpressures?\\b' → 'pressures')."""
    s = str(kw)
    s = s.replace("\\b", "").replace("\\s?", "").replace("\\s+", " ").replace("\\s", " ")
    s = s.replace("(?:", "").replace("[- ]", " ").replace("\\", "")
    s = re.sub(r"[?*+()\[\]|]", "", s)
    s = re.sub(r"\s+", " ", s).strip()
    return s


def score_text_sentiment(text: str):
    """헤드라인/요약 텍스트 → (score -100..100, keywords list, label). 금 가격 기준 호재(+)/악재(-)."""
    t = (text or "").lower()
    score = 0.0
    hits: list[str] = []
    spans: list[tuple[int, int]] = []

    # 0) 주어 앞 달러 수식어(v2.1 — 'strong/weak dollar')·금 목적어 동사. 소비 구간을 먼저 잡아 문맥과 이중 가산 방지
    score += _add_direct(t, _DOLLAR_PRE_STRONG, -14, "달러 강세→금 약세", spans, hits)
    score += _add_direct(t, _DOLLAR_PRE_WEAK, 12, "달러 약세→금 호재", spans, hits)
    score += _add_direct(t, _GOLD_OBJ_RISE, 8, "금값 상승", spans, hits)
    score += _add_direct(t, _GOLD_OBJ_FALL, -8, "금값 하락", spans, hits)
    score += _add_direct(t, _GOLD_PRE_KO_RISE, 16, "금값 상승", spans, hits)
    score += _add_direct(t, _GOLD_PRE_KO_FALL, -16, "금값 하락", spans, hits)
    # 1) 문맥 주어(달러·금리·환율) 역상관 규칙 — 먼저 판정하고 해당 구간을 소비
    score += _add_context(t, _DOLLAR_SUBJ, "dollar", spans, hits)
    score += _add_context(t, _RATE_SUBJ, "rate", spans, hits)
    score += _add_context(t, _FX_SUBJ, "fx", spans, hits)
    # 강달러/약달러 복합어
    score += _add_direct(t, re.compile(r"강달러"), -14, "강달러→금 약세", spans, hits)
    score += _add_direct(t, re.compile(r"약달러"), 12, "약달러→금 호재", spans, hits)
    # 2) 금 주어 문맥
    score += _add_gold_context(t, spans, hits)
    # 3) 일반 방향·안전자산 키워드 (단어 경계, 부정어 반전, 소비 구간 제외)
    #    v2.1: 일반 악재(_GENERIC_NEG)는 음수로 반영(부정어가 붙으면 양수로 반전).
    for rx, wt, kw in _GENERIC_POS_RULES:
        for mm in rx.finditer(t):
            a, b = mm.span()
            if any(not (b <= x or a >= y) for x, y in spans):
                continue
            score += -wt if _is_negated(t, a, b) else wt
            label = _clean_keyword_label(kw)
            if label not in hits:
                hits.append(label)
            spans.append((a, b))
    for rx, wt, kw in _GENERIC_NEG_RULES:
        for mm in rx.finditer(t):
            a, b = mm.span()
            if any(not (b <= x or a >= y) for x, y in spans):
                continue
            score += wt if _is_negated(t, a, b) else -wt
            label = _clean_keyword_label(kw)
            if label not in hits:
                hits.append(label)
            spans.append((a, b))

    score = clamp(score)
    if score >= 15:
        label = "호재"
    elif score <= -15:
        label = "악재"
    else:
        label = "중립"
    return round(score, 1), hits[:6], label


def aggregate_news_score(scored_items: list[dict], now_iso: str | None = None,
                         half_life_hours: float = 36.0) -> float:
    """최신성 가중 평균 뉴스 감성 (-100..100). items: [{sentiment_score, published_at}]"""
    if not scored_items:
        return 0.0
    import datetime as _dt
    now = _dt.datetime.fromisoformat(now_iso) if now_iso else _dt.datetime.now(_dt.timezone.utc)
    num = 0.0
    den = 0.0
    for it in scored_items:
        w = 1.0
        pub = it.get("published_at")
        if pub:
            try:
                p = _dt.datetime.fromisoformat(pub.replace("Z", "+00:00"))
                if p.tzinfo is None:
                    p = p.replace(tzinfo=_dt.timezone.utc)
                age_h = max(0.0, (now - p).total_seconds() / 3600.0)
                w = 0.5 ** (age_h / half_life_hours)
            except Exception:
                w = 1.0
        num += float(it.get("sentiment_score") or 0.0) * w
        den += w
    if den == 0:
        return 0.0
    return round(clamp(num / den), 2)


# ---------------------------------------------------------------------------
# 과거 참고 백테스트 엔진 (4대 전략, 리스크 안전장치 동일 적용)
# ---------------------------------------------------------------------------
def _sma(values, idx, window=20):
    if idx + 1 < window:
        return None
    return sum(values[idx - window + 1: idx + 1]) / window


def run_backtest(days: list[dict], initial_capital: int = DEFAULT_INITIAL_CAPITAL,
                 fee_guard_margin_pct: float | None = None,
                 take_profit_pct: float = DEFAULT_TAKE_PROFIT_PCT,
                 stop_loss_pct: float = DEFAULT_STOP_LOSS_PCT,
                 slippage_enabled: bool = True,
                 slippage_pct: float = DEFAULT_SLIPPAGE_PCT,
                 slippage_min_krw: int = DEFAULT_SLIPPAGE_MIN_KRW,
                 rules: dict | None = None,
                 pause_resume_days: int = 10,
                 morning_tp_enabled: bool = False,
                 morning_tp_pct: float = DEFAULT_MORNING_TP_PCT,
                 trace: bool = False,
                 profile: str | None = None,
                 profile_params: dict | None = None):
    """days: 날짜 오름차순 리스트 [{date, price, quant_score, vol20_pct}, ...].

    룩어헤드 제거: t일 체결은 t-1일 마감까지의 지표(quant_score·vol20_pct·20일선·전일 수익률)로
    판단한다(신호·지표 시프트). 기준선 buy_hold 만 예외적으로 첫날 종가에 전량 매수한다.
    pause_resume_days: 서킷브레이커로 정지된 봇을 N거래일 냉각 후 현재 자산을 새 기준선으로 자동 재개
    (0 이면 기간 끝까지 정지). 수수료 브레이크 창은 '최근 N거래일' 기준으로 계산한다.
    """
    rules = merge_risk_rules(rules)
    tp = _clamp_or(take_profit_pct, TAKE_PROFIT_MIN_PCT, TAKE_PROFIT_MAX_PCT, DEFAULT_TAKE_PROFIT_PCT)
    sl = _clamp_or(stop_loss_pct, STOP_LOSS_MIN_PCT, STOP_LOSS_MAX_PCT, DEFAULT_STOP_LOSS_PCT)
    prof_id = normalize_risk_profile(profile)
    prof = risk_profile_thresholds(prof_id)
    # fee_guard 안전마진: 명시 인자 → 성향 마진(기본 성향 balanced 0.9%) (JS engine.js runBacktest 와 동일 규칙)
    if fee_guard_margin_pct is not None:
        margin = float(fee_guard_margin_pct)
    else:
        margin = float(prof["fee_guard_margin_pct"])
    params = {
        "fee_guard_margin_pct": margin,
        "take_profit_pct": tp,
        "stop_loss_pct": sl,
        "ai_buy_score": prof["ai_buy_score"], "ai_sell_score": prof["ai_sell_score"],
        "fee_guard_score": prof["fee_guard_score"],
        "dca_min_score": prof["dca_min_score"], "dca_strong_score": prof["dca_strong_score"],
        "profile": prof_id,
    }
    if profile_params:
        for _k in ("ai_buy_score", "ai_sell_score", "fee_guard_score", "fee_guard_margin_pct",
                   "dca_min_score", "dca_strong_score"):
            if profile_params.get(_k) is not None:
                params[_k] = float(profile_params[_k])
    fee_guard_margin_pct = params["fee_guard_margin_pct"]
    dates = [str(d["date"]) for d in days]
    prices = [float(d["price"]) for d in days]
    results = {}
    equity_curves = {}
    trades_by_strategy = {}
    traces: dict[str, list[dict]] = {}
    resume_days = max(0, int(pause_resume_days if pause_resume_days is not None else 0))

    for sid in STRATEGY_IDS:
        acct = new_account(initial_capital)
        trades = []
        sid_trace: list[dict] = []
        curve = []
        fee_history = []
        is_managed = STRATEGY_BY_ID[sid]["risk_managed"]
        paused_at_i = None
        paused_code = None
        had_pause = False
        pause_meta = {"code": None, "reason": None, "at": None, "resumed_at": None, "resume_count": 0}

        for i, d in enumerate(days):
            price = int(d["price"])
            # --- look-ahead 제거: t일 판단에는 t-1일까지의 정보만 사용 (i=0 은 신호 없음) ---
            if i >= 1:
                prev_day = days[i - 1]
                score = float(prev_day.get("quant_score") or 0.0)
                vol = prev_day.get("vol20_pct")
                e_move = expected_move_pct(score, vol)
                day_ret = (prices[i - 1] / prices[i - 2] - 1.0) * 100.0 if i >= 2 else 0.0
                sma20 = _sma(prices, i - 1, 20)
            else:
                score = 0.0
                e_move = 0.0
                day_ret = 0.0
                sma20 = None
            ctx = {
                "score": score, "expected_move_pct": e_move, "price": price,
                "day_ret_pct": day_ret, "sma20": sma20, "open_overheat": False,
                "morning_tp_enabled": bool(morning_tp_enabled), "morning_tp_pct": float(morning_tp_pct),
            }

            day_events: list[dict] = []
            risk_for_trace: dict = {}
            # 1) 리스크 평가 (자동매매 봇만)
            cooldown_blocked_today = False
            if is_managed:
                # 서킷 정지 후 N거래일 냉각 → 현재 자산을 새 기준선으로 자동 재개
                if (paused_at_i is not None and (paused_code or "").startswith("CIRCUIT")
                        and resume_days > 0 and (i - paused_at_i) >= resume_days):
                    eq_resume = market_value(acct, price)
                    acct["risk_baseline_equity"] = float(eq_resume)
                    acct["peak_equity"] = float(eq_resume)
                    acct["defensive"] = 0
                    acct["fee_brake"] = 0
                    acct["cooldown_days_left"] = 0
                    acct["consecutive_stops"] = 0
                    paused_at_i = None
                    paused_code = None
                    pause_meta["resumed_at"] = dates[i]
                    pause_meta["resume_count"] = int(pause_meta.get("resume_count", 0)) + 1
                    day_events.append({"type": "RESUME", "code": "AUTO_RESUME",
                                       "message": f"{resume_days}거래일 냉각 후 현재 자산 {int(eq_resume):,}원을 새 기준선으로 자동 재개"})

                if paused_at_i is not None:
                    risk = {"paused": True, "blocked_buy": True, "defensive": False,
                            "fee_brake": False, "liquidate": False, "cooldown_active": False}
                else:
                    equity_now = market_value(acct, price)
                    fees_win = fee_window_sum(fee_history, dates[:i + 1], int(rules["fee_window_days"]))
                    risk = evaluate_risk(acct, rules, equity_now, acct.get("peak_equity", initial_capital),
                                         fees_win, bool(acct.get("fee_brake")), bool(acct.get("defensive")),
                                         baseline_equity=acct.get("risk_baseline_equity"))
                    cooldown_blocked_today = risk["cooldown_active"]
                    day_events.extend(risk.get("events") or [])
                    if risk["circuit_triggered"] or risk.get("pause_code") == "MANUAL":
                        paused_at_i = i
                        paused_code = risk["pause_code"]
                        had_pause = True
                        pause_meta = {"code": risk["pause_code"], "reason": risk["pause_reason"], "at": dates[i],
                                      "resumed_at": None, "resume_count": int(pause_meta.get("resume_count", 0))}
                    acct["fee_brake"] = int(risk["fee_brake"])
                    acct["defensive"] = int(risk["defensive"])
                risk_for_trace = risk
            else:
                risk = {"paused": False, "blocked_buy": False, "defensive": False,
                        "fee_brake": False, "liquidate": False, "cooldown_active": False}
                risk_for_trace = risk

            # 2) 판단·체결 (하루 최대 1회)
            action = decide_action(sid, acct, ctx, params, rules, risk)
            trade = execute_action(acct, action, price, slippage_enabled, slippage_pct, slippage_min_krw)
            cooldown_started_flag = False
            if trade:
                trade.update({"date": d["date"]})
                trades.append(trade)
                fee_history.append((d["date"], trade["fee_krw"]))
                if trade["side"] == "sell" and is_managed:
                    evs = register_sell_outcome(acct, rules, trade["realized_pnl_krw"],
                                                bool(trade.get("is_stop_loss")))
                    cooldown_started_flag = cooldown_started_today(evs)
                    day_events.extend(evs)

            # 3) 쿨다운 일수 차감 (쿨다운 중이던 거래일 종료 — 오늘 새로 시작한 쿨다운은 차감하지 않음)
            if is_managed:
                end_of_day_cooldown(acct, cooldown_blocked_today, cooldown_started_flag)

            equity = market_value(acct, price)
            acct["peak_equity"] = max(float(acct.get("peak_equity", initial_capital)), float(equity))
            curve.append({"date": d["date"], "equity": equity})
            if trace:
                sid_trace.append({
                    "date": d["date"], "price": int(price), "equity": int(equity),
                    "cash_krw": int(acct["cash_krw"]), "grams": int(acct["grams"]),
                    "avg_cost": float(acct.get("avg_cost", 0.0) or 0.0),
                    "paused": paused_at_i is not None, "pause_code": paused_code,
                    "defensive": int(acct.get("defensive", 0)), "fee_brake": int(acct.get("fee_brake", 0)),
                    "cooldown_days_left": int(acct.get("cooldown_days_left", 0)),
                    "consecutive_stops": int(acct.get("consecutive_stops", 0)),
                    "cooldown_blocked": bool(cooldown_blocked_today),
                    "blocked_buy": bool(risk_for_trace.get("blocked_buy")),
                    "action": action.get("side") if action else None,
                    "action_reason": action.get("reason") if action else None,
                    "trade": ({"side": trade["side"], "grams": trade["grams"], "fill_price": trade["fill_price"],
                               "fee_krw": trade["fee_krw"], "net_krw": trade["net_krw"],
                               "realized_pnl_krw": trade.get("realized_pnl_krw"),
                               "reason": trade.get("reason")} if trade else None),
                    "events": day_events,
                })

        # 성과 지표
        final_value = curve[-1]["equity"] if curve else initial_capital
        net_profit = final_value - initial_capital
        ret_pct = round(net_profit / initial_capital * 100.0, 2)
        sells = [t for t in trades if t["side"] == "sell"]
        wins = [t for t in sells if (t["realized_pnl_krw"] or 0) > 0]
        win_rate = round(len(wins) / len(sells) * 100.0, 1) if sells else None
        eq = [c["equity"] for c in curve]
        results[sid] = {
            "strategy_id": sid,
            "name": STRATEGY_BY_ID[sid]["name"],
            "badge": STRATEGY_BY_ID[sid]["badge"],
            "risk_managed": STRATEGY_BY_ID[sid]["risk_managed"],
            "initial_capital": initial_capital,
            "final_value": final_value,
            "net_profit_krw": net_profit,
            "return_pct": ret_pct,
            "total_fees_krw": acct["total_fees_krw"],
            "trade_count": acct["trade_count"],
            "win_rate_pct": win_rate,
            "mdd_pct": mdd_pct(eq),
            "final_grams": acct["grams"],
            "final_cash_krw": acct["cash_krw"],
            "paused_during_test": had_pause,
            "pause_meta": pause_meta if had_pause else None,
        }
        equity_curves[sid] = curve
        trades_by_strategy[sid] = trades
        if trace:
            traces[sid] = sid_trace

    # 초과수익 Alpha vs buy_hold
    bh_ret = results["buy_hold"]["return_pct"]
    for sid in STRATEGY_IDS:
        results[sid]["alpha_pct"] = round(results[sid]["return_pct"] - bh_ret, 2)
        results[sid]["excess_vs_hold_krw"] = results[sid]["final_value"] - results["buy_hold"]["final_value"]

    out = {
        "params": {
            "initial_capital": int(initial_capital),
            "fee_guard_margin_pct": float(fee_guard_margin_pct),
            "take_profit_pct": tp,
            "stop_loss_pct": sl,
            "slippage_enabled": bool(slippage_enabled),
            "slippage_pct": float(slippage_pct),
            "slippage_min_krw": int(slippage_min_krw),
            "pause_resume_days": resume_days,
            "morning_tp_enabled": bool(morning_tp_enabled),
            "morning_tp_pct": float(morning_tp_pct),
            "profile": prof_id,
            "ai_buy_score": params["ai_buy_score"], "ai_sell_score": params["ai_sell_score"],
            "fee_guard_score": params["fee_guard_score"],
            "dca_min_score": params["dca_min_score"], "dca_strong_score": params["dca_strong_score"],
        },
        "start_date": days[0]["date"] if days else None,
        "end_date": days[-1]["date"] if days else None,
        "trading_days": len(days),
        "results": results,
        "equity_curves": equity_curves,
        "trades": trades_by_strategy,
    }
    if trace:
        out["trace"] = traces
    return out
