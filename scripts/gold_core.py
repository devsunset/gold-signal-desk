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
DEFAULT_INITIAL_CAPITAL = 10_000_000
DEFAULT_FEE_GUARD_MARGIN_PCT = 1.0
DEFAULT_TAKE_PROFIT_PCT = 5.0
DEFAULT_STOP_LOSS_PCT = 3.0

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
        "tagline": "복합 스코어 양수면 매수, 음수면 매도",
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
                         slippage_enabled: bool = True) -> str:
    total = friction_pct(slippage_pct, slippage_enabled)
    return f"최소 +{total:.2f}% 이상 상승해야 본전 (수수료 0.44% + 슬리피지 약 {total - 0.44:.2f}%)"


# ---------------------------------------------------------------------------
# 정량 지표·스코어
# ---------------------------------------------------------------------------
def clamp(v: float, lo: float = -100.0, hi: float = 100.0) -> float:
    return max(lo, min(hi, v))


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
    e = expected_move
    if e > total_friction:
        r3 = (f"기대 변동폭 {e:.2f}%가 왕복 마찰비용 {total_friction:.2f}%"
              f"(수수료 0.44% + 슬리피지 {total_friction - 0.44:.2f}%)를 "
              f"{e - total_friction:+.2f}%p 상회합니다.")
    elif e > FEE_ROUNDTRIP_PCT:
        slip_txt = f" + 슬리피지 {total_friction - 0.44:.2f}%" if slippage_enabled else ""
        r3 = (f"기대 변동폭 {e:.2f}%가 수수료 0.44%{slip_txt}는 넘지만 왕복 마찰비용 "
              f"{total_friction:.2f}%에는 못 미칩니다 — 신중 진입 구간입니다.")
    else:
        slip_txt = f" + 슬리피지 {total_friction - 0.44:.2f}% = {total_friction:.2f}%" if slippage_enabled else ""
        r3 = (f"기대 변동폭 {e:.2f}%가 왕복 마찰비용(수수료 0.44%{slip_txt})을 "
              f"넘지 못해 관망이 유리합니다.")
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
    """최대낙폭(고점 대비 최저, 양수 %)."""
    if not equity_series:
        return 0.0
    peak = equity_series[0]
    worst = 0.0
    for e in equity_series:
        peak = max(peak, e)
        if peak > 0:
            dd = (e - peak) / peak * 100.0
            worst = min(worst, dd)
    return round(-worst, 2)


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
    """최근 window 거래일 구간의 누적 수수료. fee_history: [(date, fee)] 날짜 오름차순."""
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


def end_of_day_cooldown(acct: dict, cooldown_blocked_today: bool):
    """쿨다운 중이던 거래일이 끝나면 잔여 일수 1일 차감."""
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

    if risk.get("paused"):
        if risk.get("liquidate") and grams > 0:
            return {"side": "sell", "grams": grams, "reason": "circuit_liquidate",
                    "note": "서킷브레이커 발동 · 전량 현금화 설정", "is_stop_loss": False}
        return None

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
        if grams == 0:
            if (not blocked_buy) and score > boost and cash > 0:
                budget = int(cash * size_mult)
                return {"side": "buy", "budget_krw": budget, "reason": "signal_buy",
                        "note": f"복합 스코어 {score:+.1f} > +{boost:.0f} → 매수"
                                + (" (방어 모드 50% 축소)" if defensive else ""),
                        "is_stop_loss": False}
        else:
            if score < 0:
                return {"side": "sell", "grams": grams, "reason": "signal_sell",
                        "note": f"복합 스코어 {score:+.1f} < 0 → 매도", "is_stop_loss": False}
        return None

    if strategy_id == "fee_guard":
        margin = float(params.get("fee_guard_margin_pct", DEFAULT_FEE_GUARD_MARGIN_PCT))
        threshold = FEE_ROUNDTRIP_PCT + margin          # 0.44% + 안전마진
        score_thr = 25.0 + boost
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
            # 하락 구간 분할 매수 시작: 20일선 아래 또는 -1% 급락, 또는 강한 상승 모멘텀(≥25)
            score_min = 10.0 if boost > 0 else 0.0
            pullback = (sma20 is not None and price <= sma20 * 0.995) or day_ret <= -1.0
            if (not blocked_buy) and score >= max(score_min, 0.0) and (pullback or score >= 25.0) and cash > 0:
                budget = min(tranche_budget, cash)
                return {"side": "buy", "budget_krw": budget, "reason": "dca_initial",
                        "note": f"분할 매수 1/4: {'20일선 -0.5% 이하' if pullback else '모멘텀 ≥25'} · 스코어 {score:+.1f}",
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
# 뉴스 감성 휴리스틱 (무키 환경 폴백) — 한/영 금·거시 금융 키워드 사전
# ---------------------------------------------------------------------------
POSITIVE_KEYWORDS = {
    # 상승·강세
    "급등": 18, "상승": 10, "강세": 14, "사상 최고": 22, "최고치": 18, "신고가": 20, "반등": 10, "회복": 8,
    "랠리": 14, "오름세": 10, "치솟": 16, "고공행진": 16, "상향": 8, "돌파": 14,
    # 안전자산·금 우호
    "안전자산": 14, "금 매수": 12, "금값 상승": 16, "금 수요": 10, "중앙은행 매입": 14, "달러 약세": 12,
    "금리 인하": 16, "기준금리 인하": 18, "금리 동결": 6, "연준 완화": 14, "비둘기": 10, "인플레이션 헤지": 12,
    "지정학": 10, "불확실성": 6, "위험 회피": 12, "경기 침체 우려": 8,
    # English
    "surge": 16, "rally": 14, "record high": 20, "all-time high": 20, "gain": 8, "jumps": 14, "climbs": 10,
    "rebound": 10, "safe haven": 14, "safe-haven": 14, "rate cut": 16, "rate cuts": 16, "dovish": 12,
    "dollar weak": 12, "weaker dollar": 12, "weak dollar": 12, "central bank buying": 14, "bullish": 14,
    "outperform": 8, "soars": 18, "rises": 8, "upside": 10, "eases": 8, "easing": 8,
    "recovers": 10, "recovery": 6, "advance": 8, "advances": 8, "strengthens": 8, "firm": 6,
    "demand": 6, "inflow": 8, "inflows": 8,
}
NEGATIVE_KEYWORDS = {
    # 하락·약세
    "급락": 20, "하락": 10, "약세": 14, "폭락": 24, "최저": 14, "신저가": 20, "추락": 20, "급감": 14,
    "하향": 8, "우려": 6, "부담": 8, "차익 실현": 12, "매도": 8, "이탈": 10, "조정": 8, "약보합": 6,
    # 금 악재
    "달러 강세": 12, "강달러": 14, "금리 인상": 16, "기준금리 인상": 18, "매파": 12, "긴축": 12,
    "위험 선호": 10, "위험자산 선호": 12, "금값 하락": 16, "금 수요 감소": 12,
    # English
    "plunge": 20, "slump": 14, "drop": 10, "falls": 10, "tumbles": 18, "selloff": 16, "sell-off": 16,
    "record low": 18, "bearish": 14, "rate hike": 16, "hawkish": 12, "strong dollar": 12, "stronger dollar": 12,
    "profit taking": 12, "profit-taking": 12, "downside": 10, "slides": 12, "declines": 10,
    "fall": 8, "falls": 8, "fell": 8, "dip": 8, "dips": 10, "slip": 8, "slips": 10, "slipped": 10,
    "low": 4, "weaker": 8, "weakens": 10, "pressure": 8, "pressures": 8, "rate-hike": 14, "rate-hikes": 14,
    "outflow": 8, "outflows": 8, "loses": 8, "drops": 10, "lower": 6, "cuts forecast": 8, "downgrade": 10,
}


def score_text_sentiment(text: str):
    """헤드라인/요약 텍스트 → (score -100..100, keywords list, label)."""
    t = (text or "").lower()
    score = 0.0
    hits = []
    for kw, w in POSITIVE_KEYWORDS.items():
        if kw.lower() in t:
            score += w
            hits.append("+" + kw)
    for kw, w in NEGATIVE_KEYWORDS.items():
        if kw.lower() in t:
            score -= w
            hits.append("-" + kw)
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
                 fee_guard_margin_pct: float = DEFAULT_FEE_GUARD_MARGIN_PCT,
                 take_profit_pct: float = DEFAULT_TAKE_PROFIT_PCT,
                 stop_loss_pct: float = DEFAULT_STOP_LOSS_PCT,
                 slippage_enabled: bool = True,
                 slippage_pct: float = DEFAULT_SLIPPAGE_PCT,
                 slippage_min_krw: int = DEFAULT_SLIPPAGE_MIN_KRW,
                 rules: dict | None = None):
    """days: 날짜 오름차순 리스트 [{date, price, quant_score, vol20_pct}, ...].

    각 날: 종가(price) 기준으로 판단·체결·평가 (과거 참고용, 룩어헤드 없음).
    """
    rules = merge_risk_rules(rules)
    params = {
        "fee_guard_margin_pct": float(fee_guard_margin_pct),
        "take_profit_pct": float(take_profit_pct),
        "stop_loss_pct": float(stop_loss_pct),
    }
    prices = [float(d["price"]) for d in days]
    results = {}
    equity_curves = {}
    trades_by_strategy = {}

    for sid in STRATEGY_IDS:
        acct = new_account(initial_capital)
        trades = []
        curve = []
        fee_history = []
        is_managed = STRATEGY_BY_ID[sid]["risk_managed"]
        # 서킷브레이커에 걸린 봇은 사용자 재개 전까지 계속 PAUSED 상태 (백테스트에서는 기간 끝까지 정지)
        pause_meta = {"code": None, "reason": None, "at": None}
        permanently_paused = False

        for i, d in enumerate(days):
            price = int(d["price"])
            score = float(d.get("quant_score") or 0.0)
            vol = d.get("vol20_pct")
            e_move = expected_move_pct(score, vol)
            day_ret = (prices[i] / prices[i - 1] - 1.0) * 100.0 if i > 0 else 0.0
            sma20 = _sma(prices, i, 20)
            ctx = {
                "score": score, "expected_move_pct": e_move, "price": price,
                "day_ret_pct": day_ret, "sma20": sma20, "open_overheat": False,
            }

            # 1) 리스크 평가 (자동매매 봇만)
            if is_managed:
                if permanently_paused:
                    risk = {"paused": True, "blocked_buy": True, "defensive": False,
                            "fee_brake": False, "liquidate": False, "cooldown_active": False}
                    cooldown_blocked_today = False
                else:
                    equity_now = market_value(acct, price)
                    fees_win = fee_last_window(fee_history, int(rules["fee_window_days"]))
                    was_fb = bool(acct.get("fee_brake"))
                    was_def = bool(acct.get("defensive"))
                    risk = evaluate_risk(acct, rules, equity_now, acct.get("peak_equity", initial_capital),
                                         fees_win, was_fb, was_def)
                    cooldown_blocked_today = risk["cooldown_active"]
                    if risk["circuit_triggered"] or risk.get("pause_code") == "MANUAL":
                        permanently_paused = True
                        pause_meta = {"code": risk["pause_code"], "reason": risk["pause_reason"], "at": d["date"]}
                        acct["fee_brake"] = int(risk["fee_brake"])
                        acct["defensive"] = int(risk["defensive"])
                    else:
                        acct["fee_brake"] = int(risk["fee_brake"])
                        acct["defensive"] = int(risk["defensive"])
            else:
                risk = {"paused": False, "blocked_buy": False, "defensive": False,
                        "fee_brake": False, "liquidate": False, "cooldown_active": False}
                cooldown_blocked_today = False

            # 2) 판단·체결 (하루 최대 1회)
            action = decide_action(sid, acct, ctx, params, rules, risk)
            trade = execute_action(acct, action, price, slippage_enabled, slippage_pct, slippage_min_krw)
            if trade:
                trade.update({"date": d["date"]})
                trades.append(trade)
                fee_history.append((d["date"], trade["fee_krw"]))
                if trade["side"] == "sell" and is_managed:
                    register_sell_outcome(acct, rules, trade["realized_pnl_krw"],
                                          bool(trade.get("is_stop_loss")))

            # 3) 쿨다운 일수 차감 (쿨다운 중이던 거래일 종료)
            if is_managed:
                end_of_day_cooldown(acct, cooldown_blocked_today)

            equity = market_value(acct, price)
            acct["peak_equity"] = max(float(acct.get("peak_equity", initial_capital)), float(equity))
            curve.append({"date": d["date"], "equity": equity})

        # 성과 지표
        final_value = curve[-1]["equity"] if curve else initial_capital
        net_profit = final_value - initial_capital
        ret_pct = round(net_profit / initial_capital * 100.0, 2)
        sells = [t for t in trades if t["side"] == "sell"]
        wins = [t for t in sells if (t["realized_pnl_krw"] or 0) > 0]
        win_rate = round(len(wins) / len(sells) * 100.0, 1) if sells else None
        eq = [c["equity"] for c in curve]
        # 일별 수익률 기반 변동성 / MDD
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
            "paused_during_test": permanently_paused,
            "pause_meta": pause_meta if pause_meta["code"] else None,
        }
        equity_curves[sid] = curve
        trades_by_strategy[sid] = trades

    # 초과수익 Alpha vs buy_hold
    bh_ret = results["buy_hold"]["return_pct"]
    for sid in STRATEGY_IDS:
        results[sid]["alpha_pct"] = round(results[sid]["return_pct"] - bh_ret, 2)
        results[sid]["excess_vs_hold_krw"] = results[sid]["final_value"] - results["buy_hold"]["final_value"]

    return {
        "params": {
            "initial_capital": int(initial_capital),
            "fee_guard_margin_pct": float(fee_guard_margin_pct),
            "take_profit_pct": float(take_profit_pct),
            "stop_loss_pct": float(stop_loss_pct),
            "slippage_enabled": bool(slippage_enabled),
            "slippage_pct": float(slippage_pct),
            "slippage_min_krw": int(slippage_min_krw),
        },
        "start_date": days[0]["date"] if days else None,
        "end_date": days[-1]["date"] if days else None,
        "trading_days": len(days),
        "results": results,
        "equity_curves": equity_curves,
        "trades": trades_by_strategy,
    }
