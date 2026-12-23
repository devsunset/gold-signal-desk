#!/usr/bin/env python3
"""과거 1년 참고 백테스트 — 4대 전략 + 리스크 안전장치.

메인 리더보드는 실전 포워드 테스트가 기준이며, 이 스크립트의 결과는
`백테스트(과거 참고)` 탭에만 쓰인다.

사용:
  python3 scripts/backtest.py                # collect_report.json 으로 계산 → data/latest/backtest_report.json
  python3 scripts/backtest.py --push         # D1(또는 GSD_LOCAL_SQLITE)에 default run 적재
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import sys
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

import gold_core as gc  # noqa: E402
from db import Store  # noqa: E402

KST = ZoneInfo("Asia/Seoul")
DATA_DIR = ROOT / "data" / "latest"
RUN_ID = "default"


def now_iso() -> str:
    return dt.datetime.now(KST).isoformat(timespec="seconds")


def load_history() -> dict:
    p = DATA_DIR / "collect_report.json"
    if not p.exists():
        raise SystemExit("data/latest/collect_report.json 이 없습니다. 먼저 collect_and_predict.py --job init 을 실행하세요.")
    return json.loads(p.read_text(encoding="utf-8"))


def run(initial_capital=gc.DEFAULT_INITIAL_CAPITAL,
        fee_guard_margin_pct=gc.DEFAULT_FEE_GUARD_MARGIN_PCT,
        take_profit_pct=gc.DEFAULT_TAKE_PROFIT_PCT,
        stop_loss_pct=gc.DEFAULT_STOP_LOSS_PCT,
        slippage_enabled=gc.DEFAULT_SLIPPAGE_ENABLED,
        slippage_pct=gc.DEFAULT_SLIPPAGE_PCT,
        slippage_min_krw=gc.DEFAULT_SLIPPAGE_MIN_KRW,
        pause_resume_days=10,
        from_db: bool = False,
        local_db: str | None = None):
    if from_db:
        store = Store(local_path=local_db)
        try:
            rows = store.query("SELECT trade_date, gold_krw, quant_score, vol20_pct FROM daily_prices WHERE is_trading_day = 1 ORDER BY trade_date ASC")
        finally:
            store.close()
        days = [{"date": r["trade_date"], "price": int(r["gold_krw"]),
                 "quant_score": r["quant_score"], "vol20_pct": r["vol20_pct"]} for r in rows]
        # 최근 1년만 (collect_and_predict.build_daily_rows 와 동일)
        if days:
            cutoff = (dt.date.fromisoformat(days[-1]["date"]) - dt.timedelta(days=365)).isoformat()
            days = [d for d in days if d["date"] > cutoff]
    else:
        rep = load_history()
        days = [{"date": h["trade_date"], "price": int(h["gold_krw"]),
                 "quant_score": h["quant_score"], "vol20_pct": h["vol20_pct"]} for h in rep["history"]]
        # 과거 데이터에 KRX 휴장일이 섞여 있으면 제외
        import krx_calendar as krx
        days = [d for d in days if krx.is_trading_day(d["date"])]
    bt = gc.run_backtest(days, initial_capital, fee_guard_margin_pct, take_profit_pct, stop_loss_pct,
                         slippage_enabled, slippage_pct, slippage_min_krw,
                         pause_resume_days=pause_resume_days)
    bt["created_at"] = now_iso()
    bt["data_source"] = "Yahoo Finance (GC=F, KRW=X, DX-Y.NYB, ^TNX, ^VIX) 1년 일봉 · 이론 환산가 10원 호가 · KRX 거래일 기준 · t-1 신호 → t 체결"
    return bt


def save_report(bt: dict) -> Path:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    out = {
        "run_id": RUN_ID,
        "created_at": bt["created_at"],
        "data_source": bt["data_source"],
        "params": bt["params"],
        "start_date": bt["start_date"],
        "end_date": bt["end_date"],
        "trading_days": bt["trading_days"],
        "results": bt["results"],
        "equity_curves": bt["equity_curves"],
        "trades": bt["trades"],
    }
    p = DATA_DIR / "backtest_report.json"
    p.write_text(json.dumps(out, ensure_ascii=False), encoding="utf-8")
    return p


def push_to_store(store: Store, bt: dict) -> dict:
    for table in ("backtest_trades", "backtest_equity_curve", "backtest_strategy_results", "backtest_runs"):
        store.execute(f"DELETE FROM {table} WHERE run_id = ?", (RUN_ID,))
    p = bt["params"]
    store.execute(
        """INSERT INTO backtest_runs (run_id, created_at, params_json, initial_capital, fee_guard_margin_pct,
           take_profit_pct, stop_loss_pct, start_date, end_date, trading_days, data_source, is_default)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)""",
        (RUN_ID, bt["created_at"], json.dumps(p, ensure_ascii=False), p["initial_capital"],
         p["fee_guard_margin_pct"], p["take_profit_pct"], p["stop_loss_pct"],
         bt["start_date"], bt["end_date"], bt["trading_days"], bt["data_source"]))
    res_cols = ["run_id", "strategy_id", "name", "badge", "initial_capital", "final_value", "net_profit_krw",
                "return_pct", "total_fees_krw", "trade_count", "win_rate_pct", "mdd_pct", "alpha_pct",
                "final_grams", "final_cash_krw", "paused_during_test", "pause_json"]
    res_rows = []
    for sid in gc.STRATEGY_IDS:
        r = bt["results"][sid]
        res_rows.append([RUN_ID, sid, r["name"], r["badge"], r["initial_capital"], r["final_value"],
                         r["net_profit_krw"], r["return_pct"], r["total_fees_krw"], r["trade_count"],
                         r["win_rate_pct"], r["mdd_pct"], r["alpha_pct"], r["final_grams"],
                         r["final_cash_krw"], 1 if r.get("paused_during_test") else 0,
                         json.dumps(r.get("pause_meta"), ensure_ascii=False) if r.get("pause_meta") else None])
    n_res = store.multi_insert("backtest_strategy_results", res_cols, res_rows, chunk=10)

    eq_rows = []
    for sid in gc.STRATEGY_IDS:
        for pt in bt["equity_curves"][sid]:
            eq_rows.append([RUN_ID, sid, pt["date"], int(pt["equity"])])
    n_eq = store.multi_insert("backtest_equity_curve",
                              ["run_id", "strategy_id", "trade_date", "equity_krw"], eq_rows, chunk=60)

    tr_cols = ["run_id", "strategy_id", "seq", "trade_date", "side", "grams", "ref_price", "fill_price",
               "slippage_krw", "gross_krw", "fee_krw", "net_krw", "realized_pnl_krw", "cash_after",
               "grams_after", "reason", "note", "is_stop_loss"]
    tr_rows = []
    for sid in gc.STRATEGY_IDS:
        for i, t in enumerate(bt["trades"][sid], start=1):
            tr_rows.append([RUN_ID, sid, i, t["date"], t["side"], t["grams"], t.get("ref_price"),
                            t["fill_price"], t.get("slippage_krw"), t["gross_krw"], t["fee_krw"],
                            t["net_krw"], t.get("realized_pnl_krw"), t["cash_after"], t["grams_after"],
                            t.get("reason"), t.get("note"), 1 if t.get("is_stop_loss") else 0])
    n_tr = store.multi_insert("backtest_trades", tr_cols, tr_rows, chunk=40) if tr_rows else 0
    return {"results": n_res, "equity_rows": n_eq, "trade_rows": n_tr}


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--push", action="store_true", help="D1(또는 GSD_LOCAL_SQLITE)에 default run 적재")
    ap.add_argument("--local-db", default=None)
    ap.add_argument("--initial-capital", type=int, default=gc.DEFAULT_INITIAL_CAPITAL)
    ap.add_argument("--margin", type=float, default=gc.DEFAULT_FEE_GUARD_MARGIN_PCT)
    ap.add_argument("--take-profit", type=float, default=gc.DEFAULT_TAKE_PROFIT_PCT)
    ap.add_argument("--stop-loss", type=float, default=gc.DEFAULT_STOP_LOSS_PCT)
    ap.add_argument("--no-slippage", action="store_true")
    ap.add_argument("--pause-resume-days", type=int, default=10,
                    help="서킷 발동 후 자동 재개까지 냉각 거래일 수 (기본 10, 0=기간 끝까지 정지)")
    ap.add_argument("--from-db", action="store_true",
                    help="collect_report.json 대신 D1/daily_prices(is_trading_day=1) 에서 거래일을 읽음")
    args = ap.parse_args(argv)

    bt = run(args.initial_capital, args.margin, args.take_profit, args.stop_loss,
             slippage_enabled=not args.no_slippage, pause_resume_days=args.pause_resume_days,
             from_db=args.from_db, local_db=args.local_db)
    p = save_report(bt)
    out = {"report": str(p), "start_date": bt["start_date"], "end_date": bt["end_date"],
           "trading_days": bt["trading_days"], "results": {}}
    for sid in gc.STRATEGY_IDS:
        r = bt["results"][sid]
        out["results"][sid] = {k: r[k] for k in ("name", "final_value", "net_profit_krw", "return_pct",
                                                  "total_fees_krw", "trade_count", "win_rate_pct", "mdd_pct",
                                                  "alpha_pct", "paused_during_test")}
        out["results"][sid]["pause_meta"] = r.get("pause_meta")
    if args.push:
        store = Store(local_path=args.local_db)
        try:
            out["pushed"] = push_to_store(store, bt)
        finally:
            store.close()
    print(json.dumps(out, ensure_ascii=False, indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main())
