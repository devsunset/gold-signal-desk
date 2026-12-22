"""gold-signal-desk 도메인 단위 테스트 (표준 라이브러리 unittest).

실행: python3 -m unittest discover -s tests -v
"""
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

import gold_core as gc  # noqa: E402


class TestTickFeeSlippage(unittest.TestCase):
    def test_tick_rounding_10won(self):
        self.assertEqual(gc.round_tick(154934.9), 154930)
        self.assertEqual(gc.round_tick(154935.0), 154940)   # HALF_UP
        self.assertEqual(gc.ceil_tick(154930.1), 154940)
        self.assertEqual(gc.ceil_tick(154930.0), 154930)
        self.assertEqual(gc.floor_tick(154939.9), 154930)
        self.assertEqual(gc.floor_tick(154930.0), 154930)

    def test_fee_022_percent_each_side(self):
        self.assertEqual(gc.calc_fee(100000), 220)
        self.assertEqual(gc.calc_fee(154900), 341)          # 34,078,900 → 0.22% = 34,078.9? 단위 test: 154,900×0.0022=340.78 → 341
        self.assertEqual(gc.calc_fee(0), 0)
        self.assertEqual(gc.FEE_ROUNDTRIP_PCT, 0.44)
        self.assertEqual(gc.TAX_PCT, 0.0)
        # 매수+매도 왕복 수수료는 대략 0.44%
        gross, fee_b, total = gc.buy_cost(10, 150000)
        _, fee_s, proceeds = gc.sell_proceeds(10, 150000)
        self.assertEqual(gross, 1500000)
        self.assertEqual(fee_b, 3300)
        self.assertEqual(fee_s, 3300)
        self.assertEqual(total, 1503300)
        self.assertEqual(proceeds, 1496700)
        self.assertAlmostEqual((fee_b + fee_s) / gross * 100, 0.44, places=4)

    def test_slippage_buy_favorable_for_market_sell(self):
        # 기준가 154,820원 · 0.05% = 77.41원 → 매수 +80원(ceil10) / 매도 -80원(floor10)
        fill_b, slip_b = gc.slippage_adjust(154820, "buy", True, 0.05, 10)
        self.assertEqual(fill_b, 154900)
        self.assertEqual(slip_b, 80)
        self.assertEqual(fill_b % 10, 0)
        fill_s, slip_s = gc.slippage_adjust(154820, "sell", True, 0.05, 10)
        self.assertEqual(fill_s, 154740)
        self.assertEqual(slip_s, 80)
        self.assertEqual(fill_s % 10, 0)
        # 최소 10원/g 보장: 저가·미세 pct 에서도 최소 10원 불리
        fill_b2, slip_b2 = gc.slippage_adjust(10000, "buy", True, 0.05, 10)
        self.assertEqual((fill_b2, slip_b2), (10010, 10))
        fill_s2, slip_s2 = gc.slippage_adjust(10000, "sell", True, 0.05, 10)
        self.assertEqual((fill_s2, slip_s2), (9990, 10))
        # 슬리피지 끄면 기준가 그대로
        self.assertEqual(gc.slippage_adjust(154820, "buy", False), (154820, 0))

    def test_friction_roundtrip_with_slippage(self):
        self.assertAlmostEqual(gc.friction_pct(0.05, True), 0.54, places=6)
        self.assertAlmostEqual(gc.friction_pct(0.05, False), 0.44, places=6)
        self.assertIn("+0.54%", gc.break_even_rise_text(0.05, True))
        self.assertIn("수수료 0.44%", gc.break_even_rise_text(0.05, True))
        self.assertIn("+0.44%", gc.break_even_rise_text(0.05, False))


class TestPriceFormula(unittest.TestCase):
    def test_theory_price_formula(self):
        # (2,000 USD/oz × 1,300 KRW/USD) ÷ 31.1034768 = 83,591.67... → 83,590원
        p = gc.theory_price_krw(2000, 1300)
        self.assertEqual(p, 83590)
        self.assertEqual(p % 10, 0)
        # 3,593.6 × 1,338.18 ÷ 31.1034768 = 154,608.1... → 154,610원
        self.assertEqual(gc.theory_price_krw(3593.6, 1338.18), 154610)

    def test_premium_pct(self):
        # KRX 실제 156,000 vs 이론 150,000 → +4.0%
        self.assertAlmostEqual(gc.premium_pct(156000, 150000), 4.0, places=6)
        self.assertAlmostEqual(gc.premium_pct(147000, 150000), -2.0, places=6)


class TestGramsAndBacktestMath(unittest.TestCase):
    def test_integer_gram_buy_max(self):
        cash = 10_000_000
        fill = 154_900
        g = gc.max_buy_grams(cash, fill)
        self.assertIsInstance(g, int)
        self.assertGreaterEqual(g, 1)
        # g 그램은 현금으로 결제 가능, g+1 그램은 불가
        self.assertLessEqual(gc.buy_cost(g, fill)[2], cash)
        self.assertGreater(gc.buy_cost(g + 1, fill)[2], cash)

    def test_buy_hold_math_hand_calculated(self):
        days = [
            {"date": "2026-01-01", "price": 100000, "quant_score": 0, "vol20_pct": 1.0},
            {"date": "2026-01-02", "price": 110000, "quant_score": 0, "vol20_pct": 1.0},
        ]
        bt = gc.run_backtest(days, initial_capital=10_000_000, slippage_enabled=False)
        r = bt["results"]["buy_hold"]
        # 10,000,000원으로 100,000원/g 매수: 수수료 감안 최대 99g
        g = gc.max_buy_grams(10_000_000, 100000)
        self.assertEqual(g, 99)
        gross, fee, total = gc.buy_cost(g, 100000)
        self.assertEqual((gross, fee, total), (9_900_000, 21_780, 9_921_780))
        cash_left = 10_000_000 - total
        final_value = cash_left + g * 110000
        self.assertEqual(r["final_value"], final_value)
        self.assertEqual(r["net_profit_krw"], final_value - 10_000_000)
        self.assertEqual(r["trade_count"], 1)
        self.assertIsNone(r["win_rate_pct"])
        self.assertEqual(bt["trades"]["buy_hold"][0]["fill_price"], 100000)

    def test_slippage_applied_in_backtest_fills(self):
        days = [{"date": "2026-01-01", "price": 100000, "quant_score": 0, "vol20_pct": 1.0}]
        bt = gc.run_backtest(days, slippage_enabled=True, slippage_pct=0.05, slippage_min_krw=10)
        t = bt["trades"]["buy_hold"][0]
        self.assertGreater(t["fill_price"], t["ref_price"])
        self.assertEqual(t["fill_price"] % 10, 0)
        self.assertEqual(t["slippage_krw"], t["fill_price"] - t["ref_price"])

    def test_at_most_one_trade_per_day(self):
        days = []
        price = 100000
        for i in range(60):
            # 톱니 모양 가격 → 신호가 자주 바뀜
            price = int(price * (1.03 if i % 2 == 0 else 0.97))
            days.append({"date": f"2026-02-{(i % 28) + 1:02d}", "price": price,
                         "quant_score": 40 if i % 2 == 0 else -40, "vol20_pct": 2.5})
        # 날짜 중복이 없도록 고유 날짜로 보정
        import datetime as dt
        d0 = dt.date(2026, 1, 1)
        for i, d in enumerate(days):
            d["date"] = (d0 + dt.timedelta(days=i)).isoformat()
        bt = gc.run_backtest(days, slippage_enabled=False)
        for sid in gc.STRATEGY_IDS:
            dates = [t["date"] for t in bt["trades"][sid]]
            self.assertEqual(len(dates), len(set(dates)), f"{sid} 하루 1회 제한 위반: {dates}")

    def test_mdd(self):
        self.assertEqual(gc.mdd_pct([100, 110, 99, 121, 90.75]), 25.0)


class TestRiskGuard(unittest.TestCase):
    def _acct(self, grams=0, cash=10_000_000, initial=10_000_000):
        a = gc.new_account(initial)
        a["cash_krw"] = cash
        a["grams"] = grams
        return a

    def test_circuit_breaker_loss_5pct(self):
        rules = gc.merge_risk_rules()
        acct = self._acct()
        r = gc.evaluate_risk(acct, rules, equity=9_490_000, peak_equity=10_000_000,
                             fees_last_window_krw=0, was_fee_brake=False, was_defensive=False)
        self.assertTrue(r["paused"])
        self.assertTrue(r["circuit_triggered"])
        self.assertEqual(r["pause_code"], "CIRCUIT_LOSS")
        self.assertIn("-5.0%", r["pause_reason"])
        # 정확히 경계(-5.0%)에서도 발동
        r2 = gc.evaluate_risk(acct, rules, equity=9_500_000, peak_equity=10_000_000,
                              fees_last_window_krw=0, was_fee_brake=False, was_defensive=False)
        self.assertTrue(r2["circuit_triggered"])
        # -4.99% 는 아직 정지 아님 (방어 모드)
        r3 = gc.evaluate_risk(acct, rules, equity=9_501_000, peak_equity=10_000_000,
                              fees_last_window_krw=0, was_fee_brake=False, was_defensive=False)
        self.assertFalse(r3["paused"])
        self.assertTrue(r3["defensive"])

    def test_circuit_breaker_mdd_7pct(self):
        rules = gc.merge_risk_rules()
        acct = self._acct()
        # 고점 11,000,000 대비 10,200,000 → 낙폭 -7.27% (누적 손익은 +2.0%라 손실 기준 미달)
        r = gc.evaluate_risk(acct, rules, equity=10_200_000, peak_equity=11_000_000,
                             fees_last_window_krw=0, was_fee_brake=False, was_defensive=False)
        self.assertTrue(r["paused"])
        self.assertEqual(r["pause_code"], "CIRCUIT_MDD")
        self.assertAlmostEqual(r["drawdown_pct"], -7.2727, places=3)

    def test_liquidate_option_on_pause(self):
        rules = gc.merge_risk_rules({"liquidate_on_pause": 1})
        acct = self._acct(grams=30, cash=5_000_000)
        r = gc.evaluate_risk(acct, rules, equity=9_400_000, peak_equity=10_000_000,
                             fees_last_window_krw=0, was_fee_brake=False, was_defensive=False)
        self.assertTrue(r["liquidate"])
        act = gc.decide_action("fee_guard", acct, {"score": 0, "expected_move_pct": 0, "price": 150000},
                               {}, rules, r)
        self.assertEqual(act["side"], "sell")
        self.assertEqual(act["grams"], 30)
        self.assertEqual(act["reason"], "circuit_liquidate")
        # 기본값(liquidate_on_pause=0)은 보유 유지 + 신규 매매 중단
        r0 = gc.evaluate_risk(acct, gc.merge_risk_rules(), equity=9_400_000, peak_equity=10_000_000,
                              fees_last_window_krw=0, was_fee_brake=False, was_defensive=False)
        self.assertFalse(r0["liquidate"])
        self.assertIsNone(gc.decide_action("fee_guard", acct, {"score": 40, "expected_move_pct": 2.0, "price": 150000},
                                           {}, gc.merge_risk_rules(), r0))

    def test_defensive_mode_cuts_buy_size_50pct(self):
        rules = gc.merge_risk_rules()
        acct = self._acct(cash=10_000_000)
        r = gc.evaluate_risk(acct, rules, equity=9_650_000, peak_equity=10_000_000,
                             fees_last_window_krw=0, was_fee_brake=False, was_defensive=False)
        self.assertTrue(r["defensive"])
        self.assertFalse(r["paused"])
        self.assertEqual([e["code"] for e in r["events"]], ["DEFENSIVE_ON"])
        act = gc.decide_action("ai_signal", acct, {"score": 20, "expected_move_pct": 1.0, "price": 150000},
                               {}, rules, r)
        self.assertEqual(act["side"], "buy")
        self.assertEqual(act["budget_krw"], 5_000_000)   # 50% 축소
        # 방어 모드 아닐 때는 전액
        r_ok = gc.evaluate_risk(acct, rules, equity=10_000_000, peak_equity=10_000_000,
                                fees_last_window_krw=0, was_fee_brake=False, was_defensive=True)
        self.assertFalse(r_ok["defensive"])
        self.assertEqual([e["code"] for e in r_ok["events"]], ["DEFENSIVE_OFF"])
        act2 = gc.decide_action("ai_signal", acct, {"score": 20, "expected_move_pct": 1.0, "price": 150000},
                                {}, rules, r_ok)
        self.assertEqual(act2["budget_krw"], 10_000_000)

    def test_consecutive_stop_losses_trigger_3day_cooldown(self):
        rules = gc.merge_risk_rules()
        acct = self._acct()
        # 1회차 손실 실현 → 연속 1, 쿨다운 없음
        ev1 = gc.register_sell_outcome(acct, rules, realized_pnl_krw=-50_000, is_stop_loss=False)
        self.assertEqual(acct["consecutive_stops"], 1)
        self.assertEqual(acct["cooldown_days_left"], 0)
        self.assertEqual(ev1, [])
        # 2회 연속 손실 실현 → 3거래일 쿨다운
        ev2 = gc.register_sell_outcome(acct, rules, realized_pnl_krw=-30_000, is_stop_loss=False)
        self.assertEqual(acct["consecutive_stops"], 0)
        self.assertEqual(acct["cooldown_days_left"], 3)
        self.assertEqual([e["code"] for e in ev2], ["CONSECUTIVE_STOPS"])
        # 쿨다운 중 신규 매수 차단 (매도는 허용)
        for _ in range(3):
            r = gc.evaluate_risk(acct, rules, equity=10_000_000, peak_equity=10_000_000,
                                 fees_last_window_krw=0, was_fee_brake=False, was_defensive=False)
            self.assertTrue(r["blocked_buy"])
            self.assertTrue(r["cooldown_active"])
            self.assertIsNone(gc.decide_action("ai_signal", acct, {"score": 30, "expected_move_pct": 2.0, "price": 150000},
                                               {}, rules, r))
            gc.end_of_day_cooldown(acct, r["cooldown_active"])
        self.assertEqual(acct["cooldown_days_left"], 0)
        r_free = gc.evaluate_risk(acct, rules, equity=10_000_000, peak_equity=10_000_000,
                                  fees_last_window_krw=0, was_fee_brake=False, was_defensive=False)
        self.assertFalse(r_free["blocked_buy"])
        act = gc.decide_action("ai_signal", acct, {"score": 30, "expected_move_pct": 2.0, "price": 150000},
                               {}, rules, r_free)
        self.assertEqual(act["side"], "buy")

    def test_win_resets_consecutive_stops(self):
        rules = gc.merge_risk_rules()
        acct = self._acct()
        gc.register_sell_outcome(acct, rules, realized_pnl_krw=-1000)
        gc.register_sell_outcome(acct, rules, realized_pnl_krw=5000)
        self.assertEqual(acct["consecutive_stops"], 0)
        self.assertEqual(acct["cooldown_days_left"], 0)

    def test_stop_loss_single_triggers_cooldown_for_dca(self):
        rules = gc.merge_risk_rules()
        acct = self._acct()
        ev = gc.register_sell_outcome(acct, rules, realized_pnl_krw=-10_000, is_stop_loss=True)
        self.assertEqual(acct["cooldown_days_left"], 3)
        self.assertIn("COOLDOWN_START", [e["code"] for e in ev])

    def test_fee_overtrading_brake(self):
        rules = gc.merge_risk_rules()
        acct = self._acct(cash=10_000_000)
        # 시드 1,000만 원의 1.5% = 150,000원 초과 → 보수 모드
        r = gc.evaluate_risk(acct, rules, equity=10_000_000, peak_equity=10_000_000,
                             fees_last_window_krw=150_001, was_fee_brake=False, was_defensive=False)
        self.assertTrue(r["fee_brake"])
        self.assertIn("FEE_BRAKE_ON", [e["code"] for e in r["events"]])
        # 보수 모드: fee_guard 진입 임계 25 → 35 (+10)
        ctx = {"score": 30, "expected_move_pct": 2.5, "price": 150000}
        self.assertIsNone(gc.decide_action("fee_guard", acct, ctx, {"fee_guard_margin_pct": 1.0}, rules, r))
        act = gc.decide_action("fee_guard", acct, {**ctx, "score": 36}, {"fee_guard_margin_pct": 1.0}, rules, r)
        self.assertEqual(act["side"], "buy")
        # 보수 모드 아닐 때는 30점도 진입
        r_off = gc.evaluate_risk(acct, rules, equity=10_000_000, peak_equity=10_000_000,
                                 fees_last_window_krw=150_000, was_fee_brake=True, was_defensive=False)
        self.assertFalse(r_off["fee_brake"])
        act_off = gc.decide_action("fee_guard", acct, ctx, {"fee_guard_margin_pct": 1.0}, rules, r_off)
        self.assertEqual(act_off["side"], "buy")

    def test_fee_window_sum(self):
        hist = [("2026-01-01", 100), ("2026-01-02", 200), ("2026-01-05", 300)]
        self.assertEqual(gc.fee_last_window(hist, 2), 500)
        self.assertEqual(gc.fee_last_window(hist, 3), 600)
        self.assertEqual(gc.fee_last_window([], 20), 0)

    def test_resume_with_new_baseline(self):
        rules = gc.merge_risk_rules()
        acct = self._acct()
        acct["risk_baseline_equity"] = 9_300_000.0   # 재개 시 현재 자산으로 기준선 리셋
        r = gc.evaluate_risk(acct, rules, equity=9_300_000, peak_equity=9_300_000,
                             fees_last_window_krw=0, was_fee_brake=False, was_defensive=False)
        self.assertFalse(r["paused"])
        self.assertEqual(r["cum_return_pct"], 0.0)
        # 새 기준선에서 추가 -5% 면 다시 정지
        r2 = gc.evaluate_risk(acct, rules, equity=8_830_000, peak_equity=9_300_000,
                              fees_last_window_krw=0, was_fee_brake=False, was_defensive=False)
        self.assertTrue(r2["paused"])

    def test_risk_headroom(self):
        rules = gc.merge_risk_rules()
        h = gc.risk_headroom(equity=9_800_000, initial_capital=10_000_000, peak_equity=10_000_000, rules=rules)
        self.assertAlmostEqual(h["to_circuit_loss_pp"], 3.0, places=2)   # -2% → -5%까지 3%p
        self.assertAlmostEqual(h["to_circuit_mdd_pp"], 5.0, places=2)
        self.assertAlmostEqual(h["to_defensive_pp"], 1.0, places=2)

    def test_risk_rules_in_backtest(self):
        # 급락 시나리오: 첫날 매수 후 -8% 하루에 → 다음날 서킷브레이커로 정지 → 이후 거래 없음
        days = [
            {"date": "2026-01-01", "price": 150000, "quant_score": 30, "vol20_pct": 2.0},
            {"date": "2026-01-02", "price": 138000, "quant_score": 30, "vol20_pct": 2.0},
            {"date": "2026-01-03", "price": 145000, "quant_score": 40, "vol20_pct": 2.0},
        ]
        bt = gc.run_backtest(days, initial_capital=10_000_000, slippage_enabled=False)
        ai = bt["results"]["ai_signal"]
        self.assertTrue(ai["paused_during_test"])
        self.assertIn(ai["pause_meta"]["code"], ("CIRCUIT_LOSS", "CIRCUIT_BOTH"))
        self.assertEqual(ai["trade_count"], 1)   # 정지 후 추가 매매 없음
        # 매수는 1일차(첫날) → ai_signal 은 그날 매수
        self.assertEqual(bt["trades"]["ai_signal"][0]["date"], "2026-01-01")

    def test_open_gap_overheat_blocks_buys(self):
        rules = gc.merge_risk_rules()
        acct = self._acct(cash=10_000_000)
        risk = {"paused": False, "blocked_buy": False, "defensive": False, "fee_brake": False, "liquidate": False}
        ctx = {"score": 30, "expected_move_pct": 2.5, "price": 150000, "open_overheat": True}
        self.assertIsNone(gc.decide_action("ai_signal", acct, ctx, {}, rules, risk))
        self.assertIsNone(gc.decide_action("fee_guard", acct, ctx, {"fee_guard_margin_pct": 1.0}, rules, risk))
        # 보유 중이면 매도는 급변 보류와 무관하게 허용
        acct2 = self._acct(grams=20, cash=1_000_000)
        acct2["avg_cost"] = 150000
        act = gc.decide_action("ai_signal", acct2, {**ctx, "score": -20}, {}, rules, risk)
        self.assertEqual(act["side"], "sell")


class TestScoringAndSentiment(unittest.TestCase):
    def test_signal_bands(self):
        self.assertEqual(gc.classify_signal(40), ("strong_buy", "강력 매수"))
        self.assertEqual(gc.classify_signal(20), ("buy", "매수"))
        self.assertEqual(gc.classify_signal(0), ("hold", "관망"))
        self.assertEqual(gc.classify_signal(-20), ("sell", "매도"))
        self.assertEqual(gc.classify_signal(-50), ("strong_sell", "강력 매도"))

    def test_expected_move_and_fee_edge(self):
        # score 50, vol20 1.8% → 0.5 × 1.8 × √5 × 0.8 = 1.61%
        e = gc.expected_move_pct(50, 1.8)
        self.assertAlmostEqual(e, 0.5 * 1.8 * (5 ** 0.5) * 0.8, places=3)
        self.assertGreater(e, 0.44)
        e_small = gc.expected_move_pct(10, 1.0)
        self.assertLess(e_small, 0.44)

    def test_composite_score_weights(self):
        self.assertEqual(gc.composite_score(50, 50), 50.0)
        self.assertAlmostEqual(gc.composite_score(100, 0), 65.0)
        self.assertAlmostEqual(gc.composite_score(0, 100), 35.0)
        self.assertEqual(gc.composite_score(100, 100), 100.0)
        self.assertEqual(gc.composite_score(-100, -100), -100.0)

    def test_quant_score_bounds(self):
        ind = {"mom5_pct": 10, "mom20_pct": 30, "fx10_pct": 10, "dxy10_pct": -10,
               "us10y_bp": -100, "vix": 40, "vol20_pct": 1.5, "premium_pct": None}
        q, parts = gc.compute_quant_score(ind)
        self.assertLessEqual(q, 100)
        self.assertGreaterEqual(q, -100)
        self.assertEqual(set(parts.keys()), set(gc.QUANT_WEIGHTS.keys()))
        # 괴리율 과열(프리미엄 +5%)은 점수를 낮춘다
        q2, _ = gc.compute_quant_score({**ind, "premium_pct": 5.0})
        self.assertLess(q2, q)

    def test_news_sentiment_heuristic(self):
        s_pos, kw, lab = gc.score_text_sentiment("Gold surges to record high as Fed signals rate cut")
        self.assertGreater(s_pos, 15)
        self.assertEqual(lab, "호재")
        s_neg, kw2, lab2 = gc.score_text_sentiment("금값 폭락... 달러 강세에 4거래일 연속 급락")
        self.assertLess(s_neg, -15)
        self.assertEqual(lab2, "악재")
        s_neu, _, lab3 = gc.score_text_sentiment("오늘의 날씨")
        self.assertEqual(lab3, "중립")


if __name__ == "__main__":
    unittest.main()
