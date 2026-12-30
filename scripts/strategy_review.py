#!/usr/bin/env python3
"""전략 개선 후보 정량 비교 (R2 리뷰 재현용, 표준 라이브러리만 사용).

기준: tests/fixtures/backtest_days.json + 합성 시나리오 4종(강세·하락·횡보·급등락 휩쏘).
비교: 현재 적용된 규칙(gold_core.py) vs 후보 변형(decide_action 래퍼로만 주입 — 기본값은 건드리지 않음).

실행:
  python3 scripts/strategy_review.py            # 요약 표 출력
  python3 scripts/strategy_review.py --json     # JSON 결과 출력
"""
from __future__ import annotations

import argparse
import json
import math
import random
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
import gold_core as gc  # noqa: E402

ORIG_DECIDE = gc.decide_action
FRICTION = gc.friction_pct()
SIDS = ["ai_signal", "fee_guard", "momentum_dca"]


# ---------------------------------------------------------------------------
# 시나리오 생성 (결정적 — 시드 고정)
# ---------------------------------------------------------------------------
def gen_days(kind: str, n: int = 120, seed: int = 7) -> list[dict]:
    rnd = random.Random(seed)
    days: list[dict] = []
    p = 150000.0
    base = 153000.0
    for i in range(n):
        d = f"2026-{1 + (i // 28):02d}-{1 + (i % 28):02d}"
        if kind == "bull":
            p *= 1 + 0.0035 + rnd.uniform(-0.006, 0.006)
            q = 22 + 10 * math.sin(i / 5) + rnd.uniform(-5, 8)
            v = 1.2 + 0.15 * math.sin(i / 7)
        elif kind == "bear":
            p *= 1 - 0.0030 + rnd.uniform(-0.008, 0.008)
            q = -22 + 10 * math.sin(i / 5) + rnd.uniform(-6, 4)
            v = 1.8 + 0.3 * math.sin(i / 6)
        elif kind == "side":
            p = base * (1 + 0.018 * math.sin(i / 4.5) + 0.006 * math.sin(i / 1.9))
            q = 12 * math.sin(i / 3.0) + rnd.uniform(-9, 9)
            v = 1.1 + 0.2 * abs(math.sin(i / 5))
        elif kind == "whip":
            sign = 1 if (i // 2) % 2 == 0 else -1
            p *= 1 + sign * 0.033 + rnd.uniform(-0.010, 0.010)
            q = sign * (34 + rnd.uniform(-6, 8))
            v = 2.8 + 0.6 * abs(math.sin(i / 3))
        else:
            raise ValueError(kind)
        p = round(p / 10) * 10
        days.append({"date": d, "price": int(p), "quant_score": round(q, 1), "vol20_pct": round(v, 2)})
    return days


def gen_slow_bear(n: int = 140, seed: int = 11) -> list[dict]:
    rnd = random.Random(seed)
    days, p = [], 150000.0
    for i in range(n):
        d = f"2026-{1 + (i // 28):02d}-{1 + (i % 28):02d}"
        if i < 25:
            p *= 1 + 0.003 + rnd.uniform(-0.004, 0.004)
            q = 20 + 8 * math.sin(i / 3)
        else:
            p *= 1 - 0.0018 + rnd.uniform(-0.003, 0.003)
            q = -18 + 6 * math.sin(i / 4) + rnd.uniform(-3, 3)
        p = round(p / 10) * 10
        days.append({"date": d, "price": int(p), "quant_score": round(q, 1), "vol20_pct": round(0.95 + 0.1 * math.sin(i / 5), 2)})
    return days


def gen_crash_side(n: int = 120, seed: int = 13) -> list[dict]:
    rnd = random.Random(seed)
    days, p = [], 150000.0
    for i in range(n):
        d = f"2026-{1 + (i // 28):02d}-{1 + (i % 28):02d}"
        if i < 15:
            p *= 1 + 0.003
        elif i < 25:
            p *= 0.982
        else:
            p = 150000 * 0.84 * (1 + 0.015 * math.sin(i / 4.5))
        q = 30 if i < 15 else (-35 if i < 25 else 10 * math.sin(i / 3) + rnd.uniform(-8, 8))
        p = round(p / 10) * 10
        days.append({"date": d, "price": int(p), "quant_score": round(q, 1), "vol20_pct": round(1.2 + 0.5 * abs(math.sin(i / 4)), 2)})
    return days


def scenarios() -> dict[str, list[dict]]:
    fx = json.loads((ROOT / "tests" / "fixtures" / "backtest_days.json").read_text(encoding="utf-8"))["days"]
    return {
        "fixture": fx,
        "bull": gen_days("bull"),
        "bear": gen_days("bear"),
        "side": gen_days("side"),
        "whip": gen_days("whip"),
        "slow_bear": gen_slow_bear(),
        "crash_side": gen_crash_side(),
    }


# ---------------------------------------------------------------------------
# R4 스트레스 시나리오 4종 + 리스크 기제별 검증용 시나리오 3종 (결정적)
# ---------------------------------------------------------------------------
def _day(i: int, price: float, q: float, v: float) -> dict:
    p = max(10, int(round(price / 10.0) * 10))
    return {"date": f"2026-{1 + (i // 28):02d}-{1 + (i % 28):02d}", "price": p,
            "quant_score": round(float(q), 1), "vol20_pct": round(float(v), 2)}


def stress_scenarios() -> dict[str, list[dict]]:
    """극단 시나리오 — ① -20% 급락 ② +30% 급등 ③ ±2% 초고변동 횡보 ④ 5일 연속 상한 급등 후 -10% 급락."""
    out: dict[str, list[dict]] = {}

    # ① -20% 급락: 강세 신호로 보유 중 → 단하루 -20% → 완만한 회복 → 횡보 휩쏘
    days = []
    for i in range(90):
        if i < 10:
            days.append(_day(i, 150000, 30, 4.0))
        elif i == 10:
            days.append(_day(i, 120000, -40, 6.0))
        elif i < 30:
            days.append(_day(i, 120000 + (i - 10) * 500, 0 if i > 13 else -40, 5.0))
        elif i < 60:
            days.append(_day(i, 129500 + (i - 30) * 700, 5, 3.0))
        else:
            days.append(_day(i, 150000 * (1 + (0.03 if i % 2 == 0 else -0.03)), 35 if i % 2 == 0 else -35, 4.0))
    out["crash_20"] = days

    # ② +30% 급등: 강세 신호로 보유 → 단하루 +30% → 추가 상승 → 급번진 -9% 조정 → 회복
    days = []
    for i in range(120):
        if i < 10:
            days.append(_day(i, 150000, 30, 4.0))
        elif i == 10:
            days.append(_day(i, 195000, 40, 5.0))
        elif i < 20:
            days.append(_day(i, 195000 + (i - 10) * 500, 30, 4.0))
        elif i < 40:
            days.append(_day(i, 200000 + (i - 20) * 750, 20, 3.0))
        elif i == 40:
            days.append(_day(i, 196000, -30, 3.0))   # 고점 215,000 → -8.8% 하루 조정(MDD 서킷)
        elif i < 60:
            days.append(_day(i, 196000 + (i - 40) * 400, -20 if i < 55 else 10, 3.0))
        else:
            days.append(_day(i, 204000 * (1 + (0.02 if i % 2 == 0 else -0.02)), 30 if i % 2 == 0 else -30, 4.0))
    out["surge_30"] = days

    # ③ ±2% 초고변동 횡보장: 30일 매일 ±2% 등락 반복(신호 번복) → 40일 조용 → 50일 다시 반복
    days = []
    for i in range(120):
        if i < 30 or i >= 70:
            p = 150000 * (1.02 if i % 2 == 0 else 1.00)   # 150,000 ↔ 153,000 (일 +2% / -1.96%)
            q = 40 if i % 2 == 0 else -40
            v = 4.0
        else:
            p, q, v = 150000, 0, 1.0
        days.append(_day(i, p, q, v))
    out["chop_2"] = days

    # ④ 5일 연속 상한 급등(+10%×5) 후 -10% 급락 → 완만 하락 → 횡보
    days = []
    p = 150000.0
    for i in range(60):
        if i < 5:
            days.append(_day(i, 150000, 30, 4.0)); continue
        if i < 10:
            p *= 1.10
            days.append(_day(i, p, 60, 5.0)); continue
        if i == 10:
            p *= 0.90
            days.append(_day(i, p, -50, 6.0)); continue
        if i < 20:
            p *= 0.99
            days.append(_day(i, p, -30, 4.0)); continue
        days.append(_day(i, 197000 * (1 + (0.02 if i % 2 == 0 else -0.02)), 20 if i % 2 == 0 else -20, 3.0))
    out["limit5_crash10"] = days
    return out


def mechanism_scenarios() -> dict[str, list[dict]]:
    """리스크 기제 발동/해제 전용 검증 시나리오."""
    out: dict[str, list[dict]] = {}

    # 방어 모드: -4% 하루 하락(서킷 -5% 미만) → 방어 ON → 손절·재매수(비중 50%) → 회복 → OFF
    days = []
    for i in range(30):
        if i == 0:
            days.append(_day(i, 150000, 30, 4.0))
        elif i == 1:
            days.append(_day(i, 150000, 20, 4.0))
        elif i == 2:
            days.append(_day(i, 144000, -30, 4.0))
        elif i == 3:
            days.append(_day(i, 144000, 30, 4.0))
        elif i == 4:
            days.append(_day(i, 144000, 40, 4.0))
        elif i < 12:
            days.append(_day(i, 144000 + (i - 4) * 2000, 20, 4.0))
        else:
            days.append(_day(i, 160000 + (i - 12) * 500, 20, 3.0))
    out["defensive_cycle"] = days

    # 쿨다운: 분할·모멘텀 봇 매수 → -4% 손절(1회로 쿨다운 3거래일) → 3일 차단 → 해제 후 재진입
    days = []
    for i in range(30):
        if i == 0:
            days.append(_day(i, 150000, 30, 4.0))
        elif i == 1:
            days.append(_day(i, 150000, 0, 4.0))
        elif i == 2:
            days.append(_day(i, 144000, 0, 4.0))
        elif i < 6:
            days.append(_day(i, 144000, 30, 4.0))
        else:
            days.append(_day(i, 144000 + (i - 5) * 1500, 20, 3.0))
    out["cooldown_cycle"] = days
    return out


def validate_backtest(bt: dict, label: str = "") -> list[str]:
    """음수 잔고·NaN/Infinity·1g 미만 체결·하루 2회 체결·비정수 수량·10원 호가 위반 검사."""
    issues: list[str] = []
    for sid in gc.STRATEGY_IDS:
        r = bt["results"][sid]
        for k, v in r.items():
            if isinstance(v, (int, float)) and not isinstance(v, bool) and not math.isfinite(float(v)):
                issues.append(f"{label}/{sid}: non-finite result {k}={v!r}")
        curve = bt["equity_curves"][sid]
        if not curve:
            issues.append(f"{label}/{sid}: empty equity curve")
            continue
        for pt in curve:
            if not isinstance(pt["equity"], (int, float)) or not math.isfinite(float(pt["equity"])):
                issues.append(f"{label}/{sid}: non-finite equity at {pt['date']}={pt['equity']!r}")
            elif pt["equity"] < 0:
                issues.append(f"{label}/{sid}: negative equity at {pt['date']}={pt['equity']}")
        trades = bt["trades"][sid]
        seen_dates = set()
        grams = 0
        for t in trades:
            d = t["date"]
            if d in seen_dates:
                issues.append(f"{label}/{sid}: multiple trades same day {d}")
            seen_dates.add(d)
            g = t["grams"]
            if not isinstance(g, int) or isinstance(g, bool) or g < 1:
                issues.append(f"{label}/{sid}: invalid grams {g!r} at {d}")
            for k in ("fill_price", "ref_price", "fee_krw", "net_krw", "gross_krw", "cash_after", "grams_after"):
                v = t.get(k)
                if v is None:
                    continue
                if not isinstance(v, (int, float)) or not math.isfinite(float(v)):
                    issues.append(f"{label}/{sid}: non-finite {k}={v!r} at {d}")
            if t.get("fill_price") is not None and (int(t["fill_price"]) % 10 != 0 or t["fill_price"] <= 0):
                issues.append(f"{label}/{sid}: fill_price not on 10원 tick at {d}: {t['fill_price']}")
            if t["side"] == "buy":
                grams += g
            elif t["side"] == "sell":
                grams -= g
                if grams < 0:
                    issues.append(f"{label}/{sid}: oversell at {d} (grams {grams})")
            else:
                issues.append(f"{label}/{sid}: unknown side {t['side']!r} at {d}")
            if t.get("cash_after") is not None and t["cash_after"] < 0:
                issues.append(f"{label}/{sid}: negative cash_after at {d}={t['cash_after']}")
            if t.get("grams_after") is not None and (not isinstance(t["grams_after"], int) or t["grams_after"] < 0):
                issues.append(f"{label}/{sid}: invalid grams_after at {d}={t['grams_after']!r}")
            if t.get("grams_after") is not None and int(t["grams_after"]) != grams:
                issues.append(f"{label}/{sid}: grams_after mismatch at {d}: trade says {t['grams_after']} replay says {grams}")
        if int(r["final_grams"]) != grams:
            issues.append(f"{label}/{sid}: final_grams {r['final_grams']} != replay {grams}")
        if int(r["final_cash_krw"]) < 0:
            issues.append(f"{label}/{sid}: negative final_cash {r['final_cash_krw']}")
        tr = bt.get("trace", {}).get(sid)
        if tr:
            if len(tr) != len(curve):
                issues.append(f"{label}/{sid}: trace length {len(tr)} != equity curve {len(curve)}")
            for row in tr:
                eq = row["cash_krw"] + row["grams"] * row["price"]
                if eq != row["equity"]:
                    issues.append(f"{label}/{sid}: equity != cash+grams*price at {row['date']}: {row['equity']} vs {eq}")
                if row["cash_krw"] < 0 or row["grams"] < 0 or row["equity"] < 0:
                    issues.append(f"{label}/{sid}: negative balance at {row['date']}")
        if int(r["initial_capital"]) != int(bt["params"]["initial_capital"]):
            issues.append(f"{label}/{sid}: initial capital mismatch")
    return issues


def event_codes(trace_row: dict) -> list[str]:
    return [str(e.get("code")) for e in (trace_row.get("events") or [])]


def check_mechanisms(mech_bts: dict[str, dict], stress_bts: dict[str, dict]) -> dict:
    """서킷브레이커·방어모드·쿨다운·수수료 브레이크 발동/해제 검증(트레이스 근거)."""
    out: dict = {}

    # 1) 서킷브레이커 발동 + 자동 재개(10거래일 냉각, 새 기준선) — crash_20
    bt = stress_bts["crash_20"]
    tr = bt["trace"]["ai_signal"]
    pause_idx = next((i for i, r in enumerate(tr) if r["paused"]), None)
    codes = [c for r in tr for c in event_codes(r) if c.startswith("CIRCUIT") or c == "AUTO_RESUME"]
    resumed_idx = next((i for i, r in enumerate(tr) if "AUTO_RESUME" in event_codes(r)), None)
    paused_trade_count = sum(1 for r in tr if r["paused"] and r["trade"] is not None)
    resume_day_trade = tr[resumed_idx]["trade"] if resumed_idx is not None else None
    out["circuit_breaker"] = {
        "passed": bool(pause_idx is not None and codes and resumed_idx is not None
                       and resumed_idx - pause_idx == 10 and paused_trade_count == 0),
        "evidence": {
            "sim": "crash_20/ai_signal", "paused_at": tr[pause_idx]["date"] if pause_idx is not None else None,
            "pause_code": tr[pause_idx]["pause_code"] if pause_idx is not None else None,
            "codes": codes, "auto_resumed_at": tr[resumed_idx]["date"] if resumed_idx is not None else None,
            "cooldown_days_between": (resumed_idx - pause_idx) if (pause_idx is not None and resumed_idx is not None) else None,
            "trades_while_paused": paused_trade_count,
            "resume_baseline_equity": tr[resumed_idx]["equity"] if resumed_idx is not None else None,
            "trade_on_resume_day": resume_day_trade,
            "pause_meta": bt["results"]["ai_signal"]["pause_meta"],
        },
    }

    # 2) 방어 모드 발동/해제 + 매수 비중 50% 축소 — defensive_cycle
    bt = mech_bts["defensive_cycle"]
    tr = bt["trace"]["ai_signal"]
    on_idx = next((i for i, r in enumerate(tr) if "DEFENSIVE_ON" in event_codes(r)), None)
    off_idx = next((i for i, r in enumerate(tr) if "DEFENSIVE_OFF" in event_codes(r)), None)
    buys = [(i, r["trade"]["grams"]) for i, r in enumerate(tr) if r["trade"] and r["trade"]["side"] == "buy"]
    defensive_buy = next(((i, g) for i, g in buys if i > (on_idx or 0) and i <= (off_idx or 999) and tr[i]["defensive"]), None)
    base_buy = next(((i, g) for i, g in buys if i < (on_idx or 999)), None)
    cut_ok = bool(base_buy and defensive_buy and 0.4 <= (defensive_buy[1] / base_buy[1]) <= 0.6)
    out["defensive_mode"] = {
        "passed": bool(on_idx is not None and off_idx is not None and off_idx > on_idx and cut_ok),
        "evidence": {
            "sim": "defensive_cycle/ai_signal", "defensive_on": tr[on_idx]["date"] if on_idx is not None else None,
            "defensive_off": tr[off_idx]["date"] if off_idx is not None else None,
            "normal_buy_grams": base_buy[1] if base_buy else None,
            "defensive_buy_grams": defensive_buy[1] if defensive_buy else None,
            "size_ratio": round(defensive_buy[1] / base_buy[1], 3) if (base_buy and defensive_buy) else None,
        },
    }

    # 3) 쿨다운(손절 1회 → 3거래일 신규 매수 금지 → 해제 후 재진입) — cooldown_cycle/momentum_dca
    bt = mech_bts["cooldown_cycle"]
    tr = bt["trace"]["momentum_dca"]
    stop_idx = next((i for i, r in enumerate(tr) if r["trade"] and r["trade"]["reason"] == "stop_loss"), None)
    cd_start = next((i for i, r in enumerate(tr) if "COOLDOWN_START" in event_codes(r)), None)
    after = tr[(stop_idx or 0):(stop_idx or 0) + 7] if stop_idx is not None else []
    cd_vals = [(r["date"], r["cooldown_days_left"], r["blocked_buy"], bool(r["trade"])) for r in after]
    blocked_days = [x for x in cd_vals[1:4] if x[2] and not x[3]]
    reentry = next((i for i, r in enumerate(tr) if stop_idx is not None and i > stop_idx and r["trade"] and r["trade"]["side"] == "buy"), None)
    cd_ok = bool(stop_idx is not None and cd_start == stop_idx and len(blocked_days) == 3
                 and len(cd_vals) >= 5 and cd_vals[1][1] == 2 and cd_vals[3][1] == 0
                 and reentry == stop_idx + 4)
    out["cooldown"] = {
        "passed": cd_ok,
        "evidence": {
            "sim": "cooldown_cycle/momentum_dca", "stop_loss_at": tr[stop_idx]["date"] if stop_idx is not None else None,
            "cooldown_timeline (date, days_left, blocked_buy, traded)": cd_vals,
            "reentry_at": tr[reentry]["date"] if reentry is not None else None,
        },
    }

    # 4) 수수료 브레이크 발동 → 창 비운 뒤 해제 — chop_2/ai_signal
    bt = stress_bts["chop_2"]
    tr = bt["trace"]["ai_signal"]
    on_idx = next((i for i, r in enumerate(tr) if "FEE_BRAKE_ON" in event_codes(r)), None)
    off_idx = next((i for i, r in enumerate(tr) if "FEE_BRAKE_OFF" in event_codes(r)), None)
    out["fee_brake"] = {
        "passed": bool(on_idx is not None and off_idx is not None and off_idx > on_idx and on_idx < 70 and 45 <= off_idx < 70),
        "evidence": {
            "sim": "chop_2/ai_signal", "fee_brake_on": tr[on_idx]["date"] if on_idx is not None else None,
            "fee_brake_off": tr[off_idx]["date"] if off_idx is not None else None,
            "trade_count": bt["results"]["ai_signal"]["trade_count"],
            "total_fees_krw": bt["results"]["ai_signal"]["total_fees_krw"],
        },
    }
    return out


def stress_report() -> dict:
    """4대 전략 × 극단 시나리오 4종 무손상 검증 + 리스크 기제 발동/해제 리포트."""
    sets = stress_scenarios()
    bts = {}
    rows = []
    all_issues: list[str] = []
    for name, days in sets.items():
        bt = gc.run_backtest(days, trace=True, profile="aggressive")  # v2.4.0: 리스크 기제 시나리오는 레거시 v2.3.0 임계값 기준
        bts[name] = bt
        issues = validate_backtest(bt, name)
        all_issues.extend(issues)
        for sid in gc.STRATEGY_IDS:
            r = bt["results"][sid]
            tr = bt["trace"][sid]
            rows.append({
                "scenario": name, "strategy": sid,
                "return_pct": r["return_pct"], "mdd_pct": r["mdd_pct"],
                "trade_count": r["trade_count"], "total_fees_krw": r["total_fees_krw"],
                "final_value": r["final_value"],
                "min_equity": min(x["equity"] for x in tr),
                "min_cash": min(x["cash_krw"] for x in tr),
                "max_grams": max(x["grams"] for x in tr),
                "paused_during_test": r["paused_during_test"],
                "issues": [x for x in issues if x.startswith(f"{name}/{sid}")],
            })
    mech_sets = mechanism_scenarios()
    mech_bts = {name: gc.run_backtest(days, trace=True, profile="aggressive") for name, days in mech_sets.items()}
    for name, bt in mech_bts.items():
        all_issues.extend(validate_backtest(bt, name))
    mech = check_mechanisms(mech_bts, bts)
    return {"rows": rows, "violations": all_issues, "mechanisms": mech, "mech_rows": {
        name: {sid: {k: bt["results"][sid][k] for k in ("return_pct", "trade_count", "mdd_pct")} for sid in gc.STRATEGY_IDS}
        for name, bt in mech_bts.items()
    }}


# ---------------------------------------------------------------------------
# 후보 변형 래퍼 (기본값 미변경)
# ---------------------------------------------------------------------------
def _decide_ai(acct, ctx, rules, risk, *, band=gc.AI_SIGNAL_BAND, buy_fric=False):
    if risk.get("paused"):
        if risk.get("liquidate") and int(acct.get("grams", 0)) > 0:
            return {"side": "sell", "grams": int(acct["grams"]), "reason": "circuit_liquidate", "note": "", "is_stop_loss": False}
        return None
    score = float(ctx.get("score") or 0.0)
    e = float(ctx.get("expected_move_pct") or 0.0)
    grams = int(acct.get("grams", 0))
    cash = int(acct.get("cash_krw", 0))
    blocked = bool(risk.get("blocked_buy")) or bool(ctx.get("open_overheat"))
    boost = float(rules.get("fee_brake_score_boost", 10.0)) if risk.get("fee_brake") else 0.0
    mult = (1 - float(rules.get("defensive_size_cut_pct", 50.0)) / 100) if risk.get("defensive") else 1.0
    if grams == 0:
        ok = score > (band + boost) and cash > 0
        if buy_fric and e < FRICTION:
            ok = False
        if (not blocked) and ok:
            return {"side": "buy", "budget_krw": int(cash * mult), "reason": "signal_buy", "note": "", "is_stop_loss": False}
    elif score < -band:
        return {"side": "sell", "grams": grams, "reason": "signal_sell", "note": "", "is_stop_loss": False}
    return None


def _decide_fee(acct, ctx, rules, risk, *, margin=None, score_thr=25.0):
    if risk.get("paused"):
        if risk.get("liquidate") and int(acct.get("grams", 0)) > 0:
            return {"side": "sell", "grams": int(acct["grams"]), "reason": "circuit_liquidate", "note": "", "is_stop_loss": False}
        return None
    score = float(ctx.get("score") or 0.0)
    e = float(ctx.get("expected_move_pct") or 0.0)
    grams = int(acct.get("grams", 0))
    cash = int(acct.get("cash_krw", 0))
    blocked = bool(risk.get("blocked_buy")) or bool(ctx.get("open_overheat"))
    boost = float(rules.get("fee_brake_score_boost", 10.0)) if risk.get("fee_brake") else 0.0
    mult = (1 - float(rules.get("defensive_size_cut_pct", 50.0)) / 100) if risk.get("defensive") else 1.0
    m = gc.DEFAULT_FEE_GUARD_MARGIN_PCT if margin is None else margin
    thr = gc.FEE_ROUNDTRIP_PCT + m
    st = score_thr + boost
    if grams == 0:
        if (not blocked) and score >= st and e >= thr and cash > 0:
            return {"side": "buy", "budget_krw": int(cash * mult), "reason": "fee_guard_buy", "note": "", "is_stop_loss": False}
    elif score <= -st and e >= thr:
        return {"side": "sell", "grams": grams, "reason": "fee_guard_sell", "note": "", "is_stop_loss": False}
    return None


def _decide_dca(acct, ctx, rules, risk, *, tp=5.0, sl=3.0, add_gap=0.02, min_hold=0, sl_confirm=0, add_score_min=-25.0):
    if risk.get("paused"):
        if risk.get("liquidate") and int(acct.get("grams", 0)) > 0:
            return {"side": "sell", "grams": int(acct["grams"]), "reason": "circuit_liquidate", "note": "", "is_stop_loss": False}
        return None
    score = float(ctx.get("score") or 0.0)
    price = int(ctx.get("price") or 0)
    sma20 = ctx.get("sma20")
    day_ret = ctx.get("day_ret_pct") or 0.0
    grams = int(acct.get("grams", 0))
    cash = int(acct.get("cash_krw", 0))
    initial = int(acct.get("initial_capital", 0))
    if grams > 0:
        acct["_hold_days"] = int(acct.get("_hold_days", 0)) + 1
    else:
        acct["_hold_days"] = 0
        acct["_below_stop"] = 0
    blocked = bool(risk.get("blocked_buy")) or bool(ctx.get("open_overheat"))
    boost = float(rules.get("fee_brake_score_boost", 10.0)) if risk.get("fee_brake") else 0.0
    mult = (1 - float(rules.get("defensive_size_cut_pct", 50.0)) / 100) if risk.get("defensive") else 1.0
    avg = float(acct.get("avg_cost", 0.0) or 0.0)
    tranches = 0 if grams == 0 else int(acct.get("tranche_count", 0))
    hold = int(acct.get("_hold_days", 0))
    if grams > 0 and avg > 0:
        if price >= avg * (1 + tp / 100):
            acct["_below_stop"] = 0
            return {"side": "sell", "grams": grams, "reason": "take_profit", "note": "", "is_stop_loss": False}
        if price <= avg * (1 - sl / 100):
            if hold > min_hold:
                if sl_confirm > 0:
                    acct["_below_stop"] = int(acct.get("_below_stop", 0)) + 1
                    if acct["_below_stop"] >= sl_confirm:
                        return {"side": "sell", "grams": grams, "reason": "stop_loss", "note": "", "is_stop_loss": True}
                else:
                    return {"side": "sell", "grams": grams, "reason": "stop_loss", "note": "", "is_stop_loss": True}
        else:
            acct["_below_stop"] = 0
    tb = int(initial / 4.0 * mult)
    if grams == 0:
        smin = 10.0 if boost > 0 else 0.0
        pullback = (sma20 is not None and price <= sma20 * 0.995) or day_ret <= -1.0
        if (not blocked) and score >= max(smin, 0.0) and (pullback or score >= 25.0) and cash > 0:
            return {"side": "buy", "budget_krw": min(tb, cash), "reason": "dca_initial", "note": "", "is_stop_loss": False}
    else:
        lb = acct.get("last_buy_price")
        if tranches < 4 and lb and price <= float(lb) * (1 - add_gap) and score > add_score_min and not blocked and cash > 0:
            return {"side": "buy", "budget_krw": min(tb, cash), "reason": "dca_add", "note": "", "is_stop_loss": False}
    return None


def run_variant(days: list[dict], variant: dict) -> dict:
    def wrapped(sid, acct, ctx, params, rules, risk):
        if sid == "ai_signal" and "ai" in variant:
            return _decide_ai(acct, ctx, rules, risk, **variant["ai"])
        if sid == "fee_guard" and "fee" in variant:
            return _decide_fee(acct, ctx, rules, risk, **variant["fee"])
        if sid == "momentum_dca" and "dca" in variant:
            return _decide_dca(acct, ctx, rules, risk, **variant["dca"])
        return ORIG_DECIDE(sid, acct, ctx, params, rules, risk)

    gc.decide_action = wrapped
    try:
        return gc.run_backtest(days, rules=variant.get("rules"), pause_resume_days=variant.get("pause_resume_days", 10), profile="aggressive")
    finally:
        gc.decide_action = ORIG_DECIDE


VARIANT_LABELS = {
    "ai_signal": [
        ("현재(±15 신호밴드)", {}),
        ("이전(0 밴드)", {"ai": {"band": 0.0}}),
        ("밴드 ±10", {"ai": {"band": 10.0}}),
        ("밴드 ±15 + 매수 기대변동폭<0.54% 차단", {"ai": {"band": 15.0, "buy_fric": True}}),
    ],
    "fee_guard": [
        ("현재(안전마진 1.0%)", {}),
        ("안전마진 0.5%", {"fee": {"margin": 0.5}}),
        ("안전마진 1.5%", {"fee": {"margin": 1.5}}),
        ("안전마진 2.0%", {"fee": {"margin": 2.0}}),
        ("스코어 임계 30", {"fee": {"score_thr": 30.0}}),
        ("수수료 브레이크 1.0%", {"rules": {"fee_brake_pct": 1.0}}),
    ],
    "momentum_dca": [
        ("현재(익절 5%·손절 3%·간격 -2%)", {}),
        ("익절 6%", {"dca": {"tp": 6.0}}),
        ("익절 8%", {"dca": {"tp": 8.0}}),
        ("익절 10%", {"dca": {"tp": 10.0}}),
        ("손절 4%", {"dca": {"sl": 4.0}}),
        ("손절 5%", {"dca": {"sl": 5.0}}),
        ("분할 간격 -3%", {"dca": {"add_gap": 0.03}}),
        ("손절 최소 보유 2거래일", {"dca": {"min_hold": 2}}),
        ("손절 2일 확인", {"dca": {"sl_confirm": 2}}),
        ("추가매수 score>0", {"dca": {"add_score_min": 0.0}}),
    ],
}


def summarize(bt: dict, sid: str) -> dict:
    r = bt["results"][sid]
    return {k: r[k] for k in ("return_pct", "total_fees_krw", "trade_count", "mdd_pct")}


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--stress", action="store_true", help="R4 극단 시나리오 스트레스 검증만 실행")
    args = ap.parse_args(argv)
    if args.stress:
        rep = stress_report()
        if args.json:
            print(json.dumps(rep, ensure_ascii=False, indent=1))
            return 0
        print("\n### R4 스트레스 테스트 (극단 시나리오 4종 × 4전략)")
        print("| 시나리오 | 전략 | 수익률 | MDD | 거래 | 수수료 | 최소 자산 | 최소 현금 | 최대 보유g | 위반 |")
        print("|---|---|---|---|---|---|---|---|---|---|")
        for r in rep["rows"]:
            print(f"| {r['scenario']} | {r['strategy']} | {r['return_pct']:+.2f}% | {r['mdd_pct']:.2f}% | "
                  f"{r['trade_count']} | {r['total_fees_krw']:,} | {r['min_equity']:,} | {r['min_cash']:,} | "
                  f"{r['max_grams']}g | {len(r['issues'])} |")
        print(f"\n총 위반: {len(rep['violations'])}")
        for v in rep["violations"][:20]:
            print("  -", v)
        print("\n### 리스크 기제 발동/해제")
        for k, m in rep["mechanisms"].items():
            print(f"- {k}: {'PASS' if m['passed'] else 'FAIL'} — {json.dumps(m['evidence'], ensure_ascii=False)}")
        return 0
    sets = scenarios()
    out = {}
    vkey = {"ai_signal": "ai", "fee_guard": "fee", "momentum_dca": "dca"}
    for sid, variants in VARIANT_LABELS.items():
        out[sid] = {}
        for label, v in variants:
            vv = dict(v)
            if vv and vkey[sid] in vv:
                vv = {vkey[sid]: vv[vkey[sid]]}
            out[sid][label] = {sn: summarize(run_variant(days, vv), sid) for sn, days in sets.items()}
    # v2.1 적용 전후(ai_signal 밴드 0 vs 15) 다중 시드
    seeds = {}
    for label, variant in (("band0", {"ai": {"band": 0.0}}), ("band15", {"ai": {"band": 15.0}})):
        seeds[label] = {}
        for kind in ("bull", "whip", "side", "bear"):
            rows = [run_variant(gen_days(kind, seed=sd), variant)["results"]["ai_signal"] for sd in range(1, 11)]
            seeds[label][kind] = {
                "avg_return_pct": round(sum(r["return_pct"] for r in rows) / len(rows), 2),
                "avg_trades": round(sum(r["trade_count"] for r in rows) / len(rows), 1),
                "avg_fees_krw": int(sum(r["total_fees_krw"] for r in rows) / len(rows)),
            }
    out["ai_band_multiseed"] = seeds
    if args.json:
        print(json.dumps(out, ensure_ascii=False, indent=1))
        return 0
    cols = ["fixture", "bull", "bear", "side", "whip", "slow_bear", "crash_side"]
    for sid, variants in VARIANT_LABELS.items():
        print(f"\n### {sid}")
        print("| 변형 | " + " | ".join(cols) + " |")
        print("|---|" + "---|" * len(cols))
        for label, _ in variants:
            cells = []
            for sn in cols:
                r = out[sid][label][sn]
                cells.append(f"{r['return_pct']:+.2f}% · 수수료 {r['total_fees_krw']:,} · {r['trade_count']}건")
            print(f"| {label} | " + " | ".join(cells) + " |")
    print("\n### ai_signal 밴드 0 vs 15 (10 seeds 평균)")
    for label, d in seeds.items():
        print(label, json.dumps(d, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
