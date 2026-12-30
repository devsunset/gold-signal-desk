#!/usr/bin/env python3
"""v2.4.0 — 매매 성향(risk profile) 백테스트 비교: 기존 v2.3.0 임계값 vs 보수적 / 균형 / 적극적.

저장소(D1 또는 로컬 SQLite)의 과거 KRX 금 1g 일별 데이터(daily_prices, 최근 1년)로
세 성향의 매수 기준을 같은 조건(1,000만 원 · 아침 급여 목표 익절 +3.0% ON · 슬리피지 0.05% ·
리스크 안전장치 기본값 · 서킷 10거래일 냉각 후 재개 · t-1 신호 → t 체결)에서 비교한다.

  python3 scripts/backtest_profiles.py                # 콘솔 표 + data/latest/profile_backtest.json 저장
  python3 scripts/backtest_profiles.py --local-db ./tmp.sqlite

주의: 백테스트의 신호는 daily_prices.quant_score(정량 스코어, 뉴스 감성 이력 없음)다.
      실전 체결은 복합 스코어(정량 65% + 뉴스 35%)를 쓰므로 같은 임계값의 의미가 조금 다를 수 있다.
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

import gold_core as gc  # noqa: E402
from db import Store  # noqa: E402

PROFILES = ["aggressive", "balanced", "conservative"]  # 적극적(기존 v2.3.0) → 균형(기본) → 보수적


def load_days(store: Store, years: int = 1) -> list[dict]:
    rows = store.query(
        "SELECT trade_date, gold_krw, quant_score, vol20_pct FROM daily_prices WHERE is_trading_day = 1 ORDER BY trade_date ASC")
    days = [{"date": r["trade_date"], "price": int(r["gold_krw"]),
             "quant_score": r["quant_score"], "vol20_pct": r["vol20_pct"]} for r in rows]
    if days:
        cutoff = (dt.date.fromisoformat(days[-1]["date"]) - dt.timedelta(days=365)).isoformat()
        days = [d for d in days if d["date"] > cutoff]
    return days


def summarize(bt: dict) -> dict:
    per_bot = {}
    buys = trades = 0
    rets, mdds = [], []
    fees = 0
    for sid in gc.RISK_MANAGED_STRATEGIES:
        r = bt["results"][sid]
        t = bt["trades"][sid]
        nb = sum(1 for x in t if x["side"] == "buy")
        ns = sum(1 for x in t if x["side"] == "sell")
        tp = sum(1 for x in t if x.get("reason") == "morning_gap_tp")
        buys += nb
        trades += len(t)
        rets.append(r["return_pct"])
        mdds.append(r["mdd_pct"])
        fees += r["total_fees_krw"]
        per_bot[sid] = {
            "return_pct": r["return_pct"], "mdd_pct": r["mdd_pct"], "trade_count": r["trade_count"],
            "buy_count": nb, "sell_count": ns, "morning_gap_tp_count": tp,
            "win_rate_pct": r["win_rate_pct"], "total_fees_krw": r["total_fees_krw"],
            "paused_during_test": r["paused_during_test"],
        }
    n = len(rets) or 1
    return {
        "buys": buys, "trades": trades,
        "avg_return_pct": round(sum(rets) / n, 2), "avg_mdd_pct": round(sum(mdds) / n, 2),
        "total_fees_krw": fees, "per_bot": per_bot,
    }


def run_all(days: list[dict], initial_capital: int = gc.DEFAULT_INITIAL_CAPITAL,
            morning_tp_pct: float = gc.DEFAULT_MORNING_TP_PCT, morning_tp_enabled: bool = True) -> dict:
    out = {"days": len(days), "start_date": days[0]["date"] if days else None,
           "end_date": days[-1]["date"] if days else None,
           "morning_tp_enabled": morning_tp_enabled, "morning_tp_pct": morning_tp_pct,
           "initial_capital": initial_capital, "profiles": {}}
    for prof in PROFILES:
        bt = gc.run_backtest(days, initial_capital, pause_resume_days=10,
                             morning_tp_enabled=morning_tp_enabled, morning_tp_pct=morning_tp_pct, profile=prof)
        s = summarize(bt)
        s["thresholds"] = gc.risk_profile_thresholds(prof)
        s["thresholds"]["fee_guard_move_pct"] = round(gc.FEE_ROUNDTRIP_PCT + s["thresholds"]["fee_guard_margin_pct"], 2)
        s["params"] = bt["params"]
        s["buy_hold"] = {"return_pct": bt["results"]["buy_hold"]["return_pct"], "mdd_pct": bt["results"]["buy_hold"]["mdd_pct"]}
        out["profiles"][prof] = s
    return out


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--local-db", default=None)
    ap.add_argument("--out", default=str(ROOT / "data" / "latest" / "profile_backtest.json"))
    ap.add_argument("--no-morning-tp", action="store_true", help="아침 목표 익절 OFF 변형도 함께 계산")
    args = ap.parse_args(argv)
    store = Store(local_path=args.local_db)
    try:
        days = load_days(store)
    finally:
        store.close()
    res = run_all(days)
    if args.no_morning_tp:
        res["without_morning_tp"] = run_all(days, morning_tp_enabled=False)
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(res, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"[profiles] {res['start_date']} ~ {res['end_date']} · {res['days']}거래일 · 아침 목표 익절 "
          f"{'ON +%.1f%%' % res['morning_tp_pct'] if res['morning_tp_enabled'] else 'OFF'}")
    print(f"{'성향':8s} {'매수':>4s} {'거래':>4s} {'평균수익률':>10s} {'평균MDD':>8s} {'수수료합':>12s} | 봇별 수익률(AI/수수료/분할)")
    for prof in ["conservative", "balanced", "aggressive"]:
        p = res["profiles"][prof]
        per = p["per_bot"]
        print(f"{prof:12s} {p['buys']:4d} {p['trades']:4d} {p['avg_return_pct']:9.2f}% {p['avg_mdd_pct']:7.2f}% "
              f"{p['total_fees_krw']:12,d} | "
              + " / ".join(f"{per[s]['return_pct']:.2f}%({per[s]['trade_count']}건)" for s in gc.RISK_MANAGED_STRATEGIES))
    bh = res["profiles"]["balanced"]["buy_hold"]
    print(f"단순 보유 기준선: {bh['return_pct']:.2f}% · MDD {bh['mdd_pct']:.2f}%")
    print(f"[profiles] 저장: {out_path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
