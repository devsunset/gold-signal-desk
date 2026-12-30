"""R4: 전략 스트레스 테스트 — 극단 시나리오 4종 × 4전략 무손상 + 리스크 기제 발동/해제 검증."""
from __future__ import annotations

import copy
import math
import sys
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

import gold_core as gc  # noqa: E402
import strategy_review as sr  # noqa: E402


class TestStressScenarios(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.t0 = time.monotonic()
        cls.report = sr.stress_report()
        cls.elapsed = time.monotonic() - cls.t0
        cls.sets = sr.stress_scenarios()

    def test_four_extreme_scenarios_defined(self):
        self.assertEqual(set(self.sets.keys()), {"crash_20", "surge_30", "chop_2", "limit5_crash10"})
        # ① -20% 급락이 실제로 하루 -20% 인지
        c = self.sets["crash_20"]
        self.assertAlmostEqual(c[10]["price"] / c[9]["price"], 0.80, places=3)
        # ② +30% 급등이 실제로 하루 +30% 인지
        s = self.sets["surge_30"]
        self.assertAlmostEqual(s[10]["price"] / s[9]["price"], 1.30, places=3)
        # ③ ±2% 초고변동 횡보장
        ch = self.sets["chop_2"]
        self.assertEqual(ch[0]["price"], 153000)
        self.assertEqual(ch[1]["price"], 150000)
        # ④ 5일 연속 상한 급등(+10%×5) 후 -10% 급락
        lc = self.sets["limit5_crash10"]
        ups = [lc[i]["price"] / lc[i - 1]["price"] for i in range(5, 10)]
        self.assertEqual(len(ups), 5)
        for u in ups:
            self.assertAlmostEqual(u, 1.10, places=3)
        self.assertAlmostEqual(lc[10]["price"] / lc[9]["price"], 0.90, places=3)

    def test_zero_violations_across_all_strategies_and_scenarios(self):
        """음수 잔고 · NaN/Infinity · 1g 미만 체결 · 하루 2회 · 과매도 · 10원 호가 위반 0건."""
        self.assertEqual(self.report["violations"], [])
        self.assertEqual(len(self.report["rows"]), 16)
        for r in self.report["rows"]:
            self.assertEqual(r["issues"], [], f"{r['scenario']}/{r['strategy']}")
            for k in ("return_pct", "mdd_pct", "final_value", "min_equity", "min_cash"):
                self.assertTrue(math.isfinite(float(r[k])), f"{r['scenario']}/{r['strategy']} {k}={r[k]!r}")
            self.assertGreaterEqual(r["min_equity"], 0)
            self.assertGreaterEqual(r["min_cash"], 0)
            self.assertIsInstance(r["max_grams"], int)
            self.assertGreaterEqual(r["max_grams"], 0)

    def test_risk_mechanisms_trigger_and_release(self):
        mech = self.report["mechanisms"]
        for key in ("circuit_breaker", "defensive_mode", "cooldown", "fee_brake"):
            self.assertTrue(mech[key]["passed"], f"{key} FAIL: {mech[key]['evidence']}")
        cb = mech["circuit_breaker"]["evidence"]
        self.assertEqual(cb["cooldown_days_between"], 10)
        self.assertEqual(cb["trades_while_paused"], 0)
        self.assertTrue(cb["pause_code"].startswith("CIRCUIT"))
        self.assertEqual(mech["defensive_mode"]["evidence"]["size_ratio"], 0.5)
        self.assertEqual(mech["cooldown"]["evidence"]["reentry_at"] is not None, True)

    def test_runtime_bounded_no_infinite_loop(self):
        # 16개 백테스트(120일 내외) + 기제 시나리오가 수초 안에 끝난다
        self.assertLess(self.elapsed, 10.0)

    def test_trace_records_every_day(self):
        for name, days in self.sets.items():
            bt = gc.run_backtest(days, trace=True)
            for sid in gc.STRATEGY_IDS:
                self.assertEqual(len(bt["trace"][sid]), len(days))
                self.assertNotIn("trace", gc.run_backtest(days))  # 기본값은 trace 미포함(패리티 보존)

    def test_validator_detects_injected_faults(self):
        days = self.sets["crash_20"]
        bt = gc.run_backtest(days, trace=True)
        self.assertEqual(sr.validate_backtest(bt, "clean"), [])
        # 1) NaN 지분
        bad = copy.deepcopy(bt)
        bad["results"]["ai_signal"]["return_pct"] = float("nan")
        self.assertTrue(any("non-finite result" in x for x in sr.validate_backtest(bad, "nan")))
        # 2) 음수 잔고
        bad = copy.deepcopy(bt)
        bad["results"]["buy_hold"]["final_cash_krw"] = -1
        self.assertTrue(any("negative final_cash" in x for x in sr.validate_backtest(bad, "neg")))
        # 3) 1g 미만 유령 체결
        bad = copy.deepcopy(bt)
        tr = bad["trades"]["buy_hold"]
        if not tr:
            tr = [{"date": "2026-01-02", "side": "buy", "grams": 1, "ref_price": 150000, "fill_price": 150080,
                   "gross_krw": 150080, "fee_krw": 330, "net_krw": 150410, "realized_pnl_krw": None,
                   "cash_after": 9849590, "grams_after": 1}]
            bad["trades"]["buy_hold"] = tr
        tr[0]["grams"] = 0
        self.assertTrue(any("invalid grams" in x for x in sr.validate_backtest(bad, "zero-g")))
        # 4) 하루 2회 체결
        bad = copy.deepcopy(bt)
        t0 = bad["trades"]["ai_signal"][0]
        bad["trades"]["ai_signal"].append(dict(t0))
        self.assertTrue(any("multiple trades same day" in x for x in sr.validate_backtest(bad, "dup")))
        # 5) 10원 호가 위반
        bad = copy.deepcopy(bt)
        bad["trades"]["ai_signal"][0]["fill_price"] += 3
        self.assertTrue(any("10원 tick" in x for x in sr.validate_backtest(bad, "tick")))

    def test_crash_scenario_really_triggers_circuit_for_fully_invested_bots(self):
        # ai_signal·fee_guard는 전량 매수 후 보유 → -20% 급락에서 서킷 정지·10거래일 뒤 자동 재개
        for sid in ("ai_signal", "fee_guard"):
            bt = gc.run_backtest(self.sets["crash_20"], trace=True, profile="aggressive")  # v2.4.0: 레거시 v2.3.0 임계값
            self.assertTrue(bt["results"][sid]["paused_during_test"], sid)
            codes = [e["code"] for row in bt["trace"][sid] for e in row["events"]]
            self.assertTrue(any(c.startswith("CIRCUIT") for c in codes), f"{sid}: {codes}")
            self.assertIn("AUTO_RESUME", codes, sid)
        # 분할·모멘텀 봇은 1/4 비중만 보유하므로 -20% 급락에서도 전 손실은 -5% 미만(서킷 미발동 가능) — 음수 잔고 없음만 확인
        bt_dca = gc.run_backtest(self.sets["crash_20"], trace=True, profile="aggressive")
        self.assertGreater(min(x["equity"] for x in bt_dca["trace"]["momentum_dca"]), 0)


if __name__ == "__main__":
    unittest.main()
