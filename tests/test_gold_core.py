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

    def test_break_even_text_unified_with_actual_roundtrip(self):
        """R4: 손익분기 안내 문구는 근사 0.54%가 아니라 실제 기준가·상승률(155,480원·+0.55%)을 앞세운다."""
        t = gc.break_even_rise_text(0.05, True, ref_price=154630)
        self.assertIn("155,480원", t)
        self.assertIn("+0.55%", t)
        self.assertIn("수수료 0.44%", t)
        self.assertIn("슬리피지 약 0.10%", t)
        self.assertIn("근사 +0.54%", t)
        # 슬리피지 OFF: 수수료만 반영한 실제 손익분기 기준가·상승률
        be_off = gc.round_trip_break_even(154630, 0.05, False, 10)
        t_off = gc.break_even_rise_text(0.05, False, ref_price=154630)
        self.assertIn(f"{be_off['break_even_ref']:,}원", t_off)
        self.assertIn(f"+{be_off['rise_pct']:.2f}%", t_off)
        self.assertIn("슬리피지 OFF", t_off)

    def test_round_trip_break_even_rise_pct_consistent_across_prices(self):
        """여러 기준가·설정에서 상승률(%)·원화가 같은 round_trip_break_even 결과로 정합하다."""
        for ref in (10000, 154630, 154820, 200010, 350000):
            for enabled in (True, False):
                for pct in (0.0, 0.05, 0.1):
                    be = gc.round_trip_break_even(ref, pct, enabled, 10)
                    self.assertEqual(be["ref"], ref)
                    self.assertEqual(be["break_even_ref"] % 10, 0)
                    self.assertEqual(be["rise_pct"], round((be["break_even_ref"] / ref - 1) * 100, 2))
                    # 실제 본전: break_even_ref 의 매도 체결 순수령 >= 1g 매수 총비용
                    fill, _ = gc.slippage_adjust(be["break_even_ref"], "sell", enabled, pct, 10)
                    _, _, proceeds = gc.sell_proceeds(1, fill)
                    self.assertGreaterEqual(proceeds, be["cost_1g"])
                    # 한 틱 아래 기준가에서는 아직 본전이 아니다(최소 기준가 조건)
                    below = be["break_even_ref"] - gc.TICK_KRW
                    if below > ref:
                        f2, _ = gc.slippage_adjust(below, "sell", enabled, pct, 10)
                        _, _, p2 = gc.sell_proceeds(1, f2)
                        self.assertLess(p2, be["cost_1g"])

    def test_break_even_sell_ref_uses_avg_cost_incl_fees(self):
        """보유 평단 기준: 평단(수수료·슬리피지 포함) 이상이 되는 최소 매도 기준가."""
        be = gc.round_trip_break_even(154630, 0.05, True, 10)
        be_ref = gc.break_even_sell_ref(be["cost_1g"], 0.05, True, 10)
        self.assertEqual(be_ref, be["break_even_ref"])
        self.assertIsNone(gc.break_even_sell_ref(0))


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
        # t-1 신호 → t 체결(룩어헤드 제거). d0 신호 30 → d1(150,000) 매수, d2 -8% 급락 → 서킷 정지, d3 반등해도 거래 없음
        days = [
            {"date": "2026-01-01", "price": 150000, "quant_score": 30, "vol20_pct": 2.0},
            {"date": "2026-01-02", "price": 150000, "quant_score": 30, "vol20_pct": 2.0},
            {"date": "2026-01-03", "price": 138000, "quant_score": 40, "vol20_pct": 2.0},
            {"date": "2026-01-04", "price": 145000, "quant_score": 40, "vol20_pct": 2.0},
        ]
        bt = gc.run_backtest(days, initial_capital=10_000_000, slippage_enabled=False, pause_resume_days=0, profile="aggressive")  # v2.4.0: 레거시 v2.3.0 임계값으로 리스크 기제 검증
        ai = bt["results"]["ai_signal"]
        self.assertTrue(ai["paused_during_test"])
        self.assertIn(ai["pause_meta"]["code"], ("CIRCUIT_LOSS", "CIRCUIT_BOTH"))
        self.assertEqual(ai["pause_meta"]["at"], "2026-01-03")
        self.assertIsNone(ai["pause_meta"]["resumed_at"])
        self.assertEqual(ai["trade_count"], 1)   # 정지 후 추가 매매 없음
        # t-1(d0) 신호로 t(d1) 체결
        self.assertEqual(bt["trades"]["ai_signal"][0]["date"], "2026-01-02")
        self.assertIsNone(ai["pause_meta"]["resume_count"] or None)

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


class TestKrxCalendar(unittest.TestCase):
    def test_known_holidays_and_trading_days(self):
        import krx_calendar as krx
        self.assertFalse(krx.is_trading_day("2026-05-05"))
        self.assertEqual(krx.holiday_name("2026-05-05"), "어린이날")
        self.assertEqual(krx.holiday_name("2026-06-03"), "전국동시지방선거일")
        self.assertEqual(krx.holiday_name("2026-02-16"), "설날 연휴")
        self.assertEqual(krx.holiday_name("2026-07-17"), "제헌절")
        self.assertEqual(krx.holiday_name("2026-12-31"), "연말 휴장일")
        self.assertEqual(krx.holiday_name("2025-01-27"), "임시공휴일 (설 연휴)")
        self.assertEqual(krx.holiday_name("2027-02-09"), "설날 대체휴일")
        self.assertEqual(krx.holiday_name("2027-12-31"), "연말 휴장일")
        # 현충일 2026-06-06(토)은 대체공휴일 없음 · 6/8 은 정상 거래일
        self.assertIsNone(krx.holiday_name("2026-06-08"))
        self.assertTrue(krx.is_trading_day("2026-06-08"))
        self.assertIsNone(krx.holiday_name("2026-12-23"))
        self.assertTrue(krx.is_trading_day("2026-12-23"))
        self.assertFalse(krx.is_trading_day("2026-12-25"))
        self.assertFalse(krx.is_trading_day("2026-12-26"))  # 토요일
        self.assertEqual(krx.next_trading_day("2026-12-22"), "2026-12-23")
        self.assertEqual(krx.next_trading_day("2026-12-24"), "2026-12-28")
        self.assertEqual(krx.next_trading_day("2026-05-04"), "2026-05-06")


class TestLookAheadAndResume(unittest.TestCase):
    def test_signal_shifted_no_lookahead(self):
        days = [
            {"date": "2026-01-01", "price": 100000, "quant_score": 60, "vol20_pct": 2.0},
            {"date": "2026-01-02", "price": 120000, "quant_score": -60, "vol20_pct": 2.0},
            {"date": "2026-01-03", "price": 110000, "quant_score": 0, "vol20_pct": 2.0},
        ]
        bt = gc.run_backtest(days, slippage_enabled=False, pause_resume_days=0)
        ai = bt["trades"]["ai_signal"]
        # d0 신호(+60)는 d1에 체결 → 120,000원 매수 (d0 종가 100,000원에 사지 않음)
        self.assertEqual(ai[0]["date"], "2026-01-02")
        self.assertEqual(ai[0]["fill_price"], 120000)
        # 기준선 buy_hold 는 신호 없이 첫날 매수
        self.assertEqual(bt["trades"]["buy_hold"][0]["date"], "2026-01-01")

    def test_pause_resume_option(self):
        days = [
            {"date": "2026-01-01", "price": 150000, "quant_score": 40, "vol20_pct": 2.0},
            {"date": "2026-01-02", "price": 150000, "quant_score": 40, "vol20_pct": 2.0},
            {"date": "2026-01-03", "price": 138000, "quant_score": 40, "vol20_pct": 2.0},
            {"date": "2026-01-04", "price": 140000, "quant_score": 40, "vol20_pct": 2.0},
            {"date": "2026-01-05", "price": 141000, "quant_score": 40, "vol20_pct": 2.0},
        ]
        rules = {"liquidate_on_pause": 1}
        bt0 = gc.run_backtest(days, slippage_enabled=False, rules=rules, pause_resume_days=0)
        ai0 = bt0["results"]["ai_signal"]
        self.assertTrue(ai0["paused_during_test"])
        self.assertIsNone(ai0["pause_meta"]["resumed_at"])
        self.assertEqual([t["side"] for t in bt0["trades"]["ai_signal"]], ["buy", "sell"])
        bt2 = gc.run_backtest(days, slippage_enabled=False, rules=rules, pause_resume_days=2)
        ai2 = bt2["results"]["ai_signal"]
        self.assertEqual(ai2["pause_meta"]["at"], "2026-01-03")
        self.assertEqual(ai2["pause_meta"]["resumed_at"], "2026-01-05")
        self.assertEqual(ai2["pause_meta"]["resume_count"], 1)
        self.assertEqual([t["side"] for t in bt2["trades"]["ai_signal"]], ["buy", "sell", "buy"])
        self.assertEqual(bt2["params"]["pause_resume_days"], 2)


class TestFeeWindowAndCopy(unittest.TestCase):
    def test_fee_window_uses_trading_days(self):
        hist = [("2026-01-01", 100), ("2026-01-02", 200), ("2026-01-05", 300)]
        dates = ["2026-01-01", "2026-01-02", "2026-01-05"]
        self.assertEqual(gc.fee_window_sum(hist, dates, 2), 500)
        self.assertEqual(gc.fee_window_sum(hist, dates, 3), 600)
        long_dates = ["2026-01-01"] + [f"2026-02-{i:02d}" for i in range(1, 20)]
        hist2 = [("2026-01-01", 999)]
        self.assertEqual(gc.fee_window_sum(hist2, long_dates, 20), 999)
        self.assertEqual(gc.fee_window_sum(hist2, long_dates, 5), 0)

    def test_reason3_no_contradiction(self):
        ind = {"mom5_pct": 1.0, "mom20_pct": 2.0, "dxy10_pct": -0.5, "us10y_bp": 3.0, "fx10_pct": 0.4, "vix": 16.0}
        parts = {"dxy": 10.0}
        # 0.4419 → 표시 0.44% (수수료 0.44%와 같음) → '넘지 못해'로 일관되게 표시 (모순 없음)
        r3_eq = gc.build_reasons(12.0, 12.0, 12.0, parts, ind, "hold", 0.4419, 0.05, True, 10)[2]
        self.assertIn("왕복 수수료 0.44%를 넘지 못해", r3_eq)
        self.assertNotIn("는 넘지만", r3_eq)
        # 0.45% → 수수료 0.44%는 넘지만 슬리피지 포함 0.54%에는 못 미침
        r3 = gc.build_reasons(12.0, 12.0, 12.0, parts, ind, "hold", 0.45, 0.05, True, 10)[2]
        self.assertIn("수수료 왕복 0.44%는 넘지만", r3)
        self.assertIn("0.54%", r3)
        self.assertNotIn("0.10%는 넘지만", r3)
        r3_over = gc.build_reasons(12.0, 12.0, 12.0, parts, ind, "buy", 0.6, 0.05, True, 10)[2]
        self.assertIn("상회", r3_over)
        r3_low = gc.build_reasons(12.0, 12.0, 12.0, parts, ind, "hold", 0.3, 0.05, True, 10)[2]
        self.assertIn("넘지 못해", r3_low)

    def test_fee_pass_flags_rounding(self):
        self.assertEqual(gc.fee_pass_flags(0.4419, 0.54), (0.0, 0, 0))  # "0.00%p · 수수료 초과" 모순 방지
        self.assertEqual(gc.fee_pass_flags(0.45, 0.54), (0.01, 1, 0))
        self.assertEqual(gc.fee_pass_flags(0.60, 0.54), (0.16, 1, 1))
        self.assertEqual(gc.fee_pass_flags(0.30, 0.54), (-0.14, 0, 0))

    def test_actual_break_even_price_155480(self):
        be = gc.round_trip_break_even(154630, 0.05, True, 10)
        self.assertEqual(be["buy_fill"], 154710)
        self.assertEqual(be["cost_1g"], 155050)
        self.assertEqual(be["break_even_ref"], 155480)
        self.assertEqual(be["rise_pct"], 0.55)
        # +0.54%(155,470)에서는 2원 부족 → 본전 아님
        self.assertEqual(gc.round_tick(154630 * 1.0054), 155470)
        fill, _ = gc.slippage_adjust(155470, "sell", True, 0.05, 10)
        _, _, proceeds = gc.sell_proceeds(1, fill)
        self.assertLess(proceeds, be["cost_1g"])

    def test_mdd_zero_not_negative_zero(self):
        self.assertEqual(str(gc.mdd_pct([100, 101, 102])), "0.0")


class TestSentimentV2(unittest.TestCase):
    def _s(self, t):
        return gc.score_text_sentiment(t)

    def test_dollar_rally_is_bearish_for_gold(self):
        s, kw, lab = self._s("달러화 8주째 상승 랠리…'해방의 날' 이후 최고")
        self.assertLess(s, -15)
        self.assertEqual(lab, "악재")

    def test_fed_hike_and_down_is_bearish(self):
        s, kw, lab = self._s("Gold Price Today: $3,658 Close, Down 2% on Fed Hike Bets")
        self.assertLess(s, -15)
        self.assertEqual(lab, "악재")

    def test_negation_not_optimistic(self):
        s, kw, lab = self._s("Experts are Not Optimistic About Gold Price in 2027")
        self.assertLessEqual(s, -15)
        self.assertEqual(lab, "악재")

    def test_fed_hike_outlook(self):
        s, kw, lab = self._s("Gold Price Outlook December 2026 After the Fed Hike")
        self.assertLess(s, -15)
        self.assertEqual(lab, "악재")

    def test_below_does_not_trigger_low(self):
        s, kw, lab = self._s("Gold Dips Below $3600 On Rate-hike Bets")
        self.assertNotIn("low", [k.lower() for k in kw])
        self.assertLess(s, -15)
        s1, _, lab1 = self._s("Gold stays below support")
        self.assertEqual(s1, 0.0)
        self.assertEqual(lab1, "중립")

    def test_dollar_weakness_is_bullish(self):
        s, kw, lab = self._s("Dollar weakens as Fed signals rate cut; gold rallies")
        self.assertGreater(s, 15)
        self.assertEqual(lab, "호재")
        s2, kw2, lab2 = self._s("금리 인하 기대에 달러 약세…금값 사상 최고")
        self.assertGreater(s2, 15)
        self.assertEqual(lab2, "호재")

    def test_dollar_falls_from_high_is_bullish_for_gold(self):
        s, kw, lab = self._s("달러인덱스, 21개월래 최고치서 소폭 하락…美 물가지표 발표 주목")
        self.assertGreater(s, 0)

    def test_geopolitical_is_bullish(self):
        s, kw, lab = self._s("Middle East tensions lift safe-haven demand for gold")
        self.assertGreater(s, 15)

    def test_wont_drop_negation(self):
        s, kw, lab = self._s("Gold won't drop this year as central bank buying continues")
        self.assertGreater(s, 0)

    def test_keywords_have_no_sign_prefix(self):
        s, kw, lab = self._s("Gold surges to record high as Fed signals rate cut")
        self.assertTrue(kw)
        for k in kw:
            self.assertFalse(k.startswith(("+", "-")))


class TestSentimentV21(unittest.TestCase):
    """v2.1: 금 직접 동사 가중치 · 주어 앞 달러 수식어 · 금리 배팅 방향 · 약한 중립어(steadies) · 일반 악재 부호."""

    def _s(self, t):
        return gc.score_text_sentiment(t)

    def test_direct_gold_fall_not_neutral(self):
        # 화면에서 '중립'으로 오분류된 실제 헤드라인
        s, kw, lab = self._s("Gold prices fall as dollar steadies ahead of U.S. inflation data")
        self.assertLessEqual(s, -15)
        self.assertEqual(lab, "악재")
        self.assertIn("금값 하락", kw)

    def test_direct_gold_drop_with_strong_dollar_and_rate_pressures(self):
        s, kw, lab = self._s("Gold prices drop below $3,600 amid strong dollar and Fed rate pressures")
        self.assertLessEqual(s, -15)
        self.assertEqual(lab, "악재")
        self.assertIn("달러 강세→금 약세", kw)

    def test_direct_gold_dips_bearish(self):
        s, _, lab = self._s("Gold prices dip as dollar steadies")
        self.assertLessEqual(s, -15)
        self.assertEqual(lab, "악재")

    def test_direct_gold_surges_against_steady_dollar(self):
        s, kw, lab = self._s("Gold prices surge as dollar steadies")
        self.assertGreaterEqual(s, 15)
        self.assertEqual(lab, "호재")
        self.assertIn("금값 상승", kw)

    def test_direct_gold_rallies_bullish(self):
        s, _, lab = self._s("Gold prices rally as dollar steadies")
        self.assertGreaterEqual(s, 15)
        self.assertEqual(lab, "호재")

    def test_gold_hits_record_high(self):
        for t in ("Gold hits record high", "Gold prices hit record"):
            s, _, lab = self._s(t)
            self.assertGreaterEqual(s, 15, t)
            self.assertEqual(lab, "호재", t)

    def test_steady_is_neutral_not_offset(self):
        for t in ("Gold prices steady ahead of inflation data",
                  "Gold prices unchanged as dollar steadies",
                  "Gold prices are steady ahead of inflation data"):
            s, _, lab = self._s(t)
            self.assertEqual(s, 0.0, t)
            self.assertEqual(lab, "중립", t)

    def test_steady_does_not_cancel_gold_fall(self):
        s_fall, _, _ = self._s("Gold prices fall")
        s_with_steady, _, _ = self._s("Gold prices fall as dollar steadies")
        self.assertEqual(s_with_steady, s_fall)

    def test_edge_lower_bearish(self):
        s, _, lab = self._s("Gold edges lower as dollar steadies")
        self.assertLessEqual(s, -15)
        self.assertEqual(lab, "악재")

    def test_stronger_dollar_premodifier(self):
        s, kw, lab = self._s("Stronger dollar weighs on gold prices")
        self.assertLessEqual(s, -15)
        self.assertEqual(lab, "악재")
        self.assertIn("달러 강세→금 약세", kw)

    def test_weaker_dollar_lifts_gold(self):
        s, _, lab = self._s("Weaker dollar lifts gold prices")
        self.assertGreaterEqual(s, 15)
        self.assertEqual(lab, "호재")

    def test_hawkish_fed_bearish(self):
        s, _, lab = self._s("Gold prices decline amid hawkish Fed")
        self.assertLessEqual(s, -15)
        self.assertEqual(lab, "악재")

    def test_rate_cut_bets_rise_is_bullish(self):
        s, kw, lab = self._s("Gold prices climb as rate cut bets rise")
        self.assertGreaterEqual(s, 15)
        self.assertEqual(lab, "호재")
        self.assertIn("금리 인하·완화→금 호재", kw)

    def test_rate_hike_bets_fade_is_bullish(self):
        s, kw, lab = self._s("Gold prices jump as rate hike bets fade")
        self.assertGreaterEqual(s, 15)
        self.assertEqual(lab, "호재")
        self.assertIn("금리 인하·완화→금 호재", kw)

    def test_rate_hike_bets_rise_is_bearish(self):
        s, _, lab = self._s("Gold price drops 2% as rate hike bets grow")
        self.assertLessEqual(s, -15)
        self.assertEqual(lab, "악재")

    def test_mixed_gold_fall_weak_dollar_stays_neutral(self):
        s, _, lab = self._s("Gold prices fall as dollar weakens")
        self.assertLess(abs(s), 15)
        self.assertEqual(lab, "중립")

    def test_not_falling_negation_flips(self):
        s, _, _ = self._s("Gold prices are not falling")
        self.assertGreater(s, 0)
        s2, _, _ = self._s("Gold prices are falling")
        self.assertLessEqual(s2, -15)

    def test_hold_steady_near_record_not_bullish(self):
        s, _, lab = self._s("Gold prices hold steady near record high")
        self.assertLess(s, 15)
        self.assertEqual(lab, "중립")

    def test_korean_weak_dollar_record_high_bullish(self):
        s, _, lab = self._s("금값 상승세, 달러 약세에 힘입어 사상 최고")
        self.assertGreaterEqual(s, 15)
        self.assertEqual(lab, "호재")

    def test_korean_gold_fall_strong_dollar_bearish(self):
        s, kw, lab = self._s("금 가격 하락, 달러 강세에 부담")
        self.assertLessEqual(s, -15)
        self.assertEqual(lab, "악재")
        self.assertIn("금값 하락", kw)

    def test_generic_negative_words_are_negative(self):
        s, kw, lab = self._s("Traders face hawkish pressures")
        self.assertLess(s, 0)
        self.assertEqual(lab, "악재")
        self.assertIn("hawkish", kw)
        self.assertIn("pressures", kw)

    def test_keyword_labels_are_clean(self):
        s, kw, lab = self._s("Gold prices drop below $3,600 amid strong dollar and Fed rate pressures")
        for k in kw:
            self.assertNotIn("\\", k)
            self.assertNotIn("?", k)
            self.assertNotIn("(", k)

    def test_xau_usd_is_gold_subject(self):
        s, kw, lab = self._s("Gold Price Forecast: XAU/USD looks vulnerable to further fall below $3,600")
        self.assertLessEqual(s, -15)
        self.assertEqual(lab, "악재")

    def test_price_in_won_dollars_is_not_dollar_index(self):
        # '70달러 이상 반등'의 '달러'는 달러인덱스가 아니다 → 달러 강세로 오인하면 안 된다
        s, kw, lab = self._s("국제 금값 온스당 70달러 이상 반등 소식")
        self.assertGreater(s, 0)
        self.assertNotIn("달러 강세→금 약세", kw)

    def test_clause_after_comma_does_not_contaminate_dollar(self):
        # 'dollar eases, Wall Street surges' — 뒤 절의 다른 주어 상승이 달러 강세로 오인되면 안 된다
        s, kw, lab = self._s("Gold price rises from two-week low as dollar eases, Fed outlook caps gains")
        self.assertGreaterEqual(s, 15)
        self.assertEqual(lab, "호재")

    def test_korean_prefixed_gold_fall(self):
        s, _, lab = self._s("급락한 국제 금값…국내 금시세는?")
        self.assertLessEqual(s, -15)
        self.assertEqual(lab, "악재")


class TestTradingEdgeCases(unittest.TestCase):
    """매매 로직 엣지 케이스: 올인 초과 방지 · 1g 미만 매수 불가 · 과매도 클램프 · AI 홀드 밴드 · 쿨다운 거래일 차감."""

    def test_all_in_buy_never_overspends(self):
        import random
        rnd = random.Random(20261223)
        for _ in range(20000):
            cash = rnd.randint(1, 20_000_000)
            fill = rnd.randint(10, 500_000)
            g = gc.max_buy_grams(cash, fill)
            if g <= 0:
                continue
            _, _, total = gc.buy_cost(g, fill)
            self.assertLessEqual(total, cash, f"{cash=} {fill=} {g=}")
        # 1,000만 원 전액 - 154,710원: 64g, 잔여현금 ≥ 0
        acct = gc.new_account(10_000_000)
        tr = gc.execute_action(acct, {"side": "buy", "budget_krw": 10_000_000, "reason": "x", "note": ""},
                               154_630, True, 0.05, 10)
        self.assertEqual(tr["grams"], 64)
        self.assertEqual(tr["fill_price"], 154_710)
        self.assertGreaterEqual(acct["cash_krw"], 0)
        self.assertEqual(acct["cash_krw"] + tr["net_krw"], 10_000_000)

    def test_buy_below_one_gram_returns_none(self):
        acct = gc.new_account(10_000_000)
        before = dict(acct)
        tr = gc.execute_action(acct, {"side": "buy", "budget_krw": 100_000, "reason": "x", "note": ""},
                               154_630, True, 0.05, 10)
        self.assertIsNone(tr)
        self.assertEqual(acct["grams"], before["grams"])
        self.assertEqual(acct["cash_krw"], before["cash_krw"])
        self.assertEqual(acct["trade_count"], 0)
        # 0g 매도도 None
        self.assertIsNone(gc.execute_action(acct, {"side": "sell", "grams": 5, "reason": "x", "note": ""}, 154_630))

    def test_sell_grams_clamped_to_holdings(self):
        acct = gc.new_account(10_000_000)
        gc.execute_action(acct, {"side": "buy", "budget_krw": 1_000_000, "reason": "x", "note": ""},
                          154_630, True, 0.05, 10)
        held = acct["grams"]
        self.assertGreaterEqual(held, 1)
        tr = gc.execute_action(acct, {"side": "sell", "grams": 999, "reason": "x", "note": ""}, 154_630)
        self.assertEqual(tr["grams"], held)
        self.assertEqual(acct["grams"], 0)
        self.assertEqual(acct["avg_cost"], 0.0)
        self.assertIsNone(acct["last_buy_price"])
        self.assertEqual(acct["tranche_count"], 0)

    def test_backtest_tp_sl_bounds_clamp_v213(self):
        # v2.1.3 — 익절 0.5~30% · 손절 0.5~20% 경계 유지, 범위 밖은 클램핑
        self.assertEqual((gc.TAKE_PROFIT_MIN_PCT, gc.TAKE_PROFIT_MAX_PCT), (0.5, 30.0))
        self.assertEqual((gc.STOP_LOSS_MIN_PCT, gc.STOP_LOSS_MAX_PCT), (0.5, 20.0))
        days = [{"date": f"2026-01-0{i + 1}", "price": p, "quant_score": 30, "vol20_pct": 1.0}
                for i, p in enumerate([150000, 150000, 145000, 145000, 145000])]
        kw = dict(slippage_enabled=False, pause_resume_days=0)
        bt = gc.run_backtest(days, take_profit_pct=30.0, stop_loss_pct=20.0, **kw)
        self.assertEqual((bt["params"]["take_profit_pct"], bt["params"]["stop_loss_pct"]), (30.0, 20.0))
        bt = gc.run_backtest(days, take_profit_pct=99.0, stop_loss_pct=99.0, **kw)
        self.assertEqual((bt["params"]["take_profit_pct"], bt["params"]["stop_loss_pct"]), (30.0, 20.0))
        bt = gc.run_backtest(days, take_profit_pct=0.1, stop_loss_pct=0.1, **kw)
        self.assertEqual((bt["params"]["take_profit_pct"], bt["params"]["stop_loss_pct"]), (0.5, 0.5))
        bt = gc.run_backtest(days, take_profit_pct=float("nan"), stop_loss_pct="bad", **kw)
        self.assertEqual((bt["params"]["take_profit_pct"], bt["params"]["stop_loss_pct"]), (5.0, 3.0))

    def test_ai_signal_trades_only_outside_hold_band(self):
        rules = gc.merge_risk_rules()
        risk = {"paused": False, "blocked_buy": False, "defensive": False, "fee_brake": False, "liquidate": False}
        acct = gc.new_account(10_000_000)
        # 관망 구간(±15 안)에서는 매수·매도 모두 안 함
        self.assertIsNone(gc.decide_action("ai_signal", acct, {"score": 10, "expected_move_pct": 1.0, "price": 150000}, {}, rules, risk))
        self.assertIsNone(gc.decide_action("ai_signal", acct, {"score": 14.9, "expected_move_pct": 1.0, "price": 150000}, {}, rules, risk))
        act = gc.decide_action("ai_signal", acct, {"score": 15.1, "expected_move_pct": 1.0, "price": 150000}, {}, rules, risk)
        self.assertEqual(act["side"], "buy")
        acct["grams"] = 10
        self.assertIsNone(gc.decide_action("ai_signal", acct, {"score": -10, "expected_move_pct": 1.0, "price": 150000}, {}, rules, risk))
        act2 = gc.decide_action("ai_signal", acct, {"score": -15.1, "expected_move_pct": 1.0, "price": 150000}, {}, rules, risk)
        self.assertEqual(act2["side"], "sell")
        # 보수 모드(수수료 브레이크)면 진입 임계 +10 → 25 초과 필요
        risk_fb = {**risk, "fee_brake": True}
        acct0 = gc.new_account(10_000_000)
        self.assertIsNone(gc.decide_action("ai_signal", acct0, {"score": 20, "expected_move_pct": 1.0, "price": 150000}, {}, rules, risk_fb))
        self.assertEqual(gc.decide_action("ai_signal", acct0, {"score": 26, "expected_move_pct": 1.0, "price": 150000}, {}, rules, risk_fb)["side"], "buy")

    def test_cooldown_counts_down_by_trading_days_in_backtest(self):
        # D+0 손절(쿨다운 3거래일) → 이후 3거래일 신규 매수 차단, 4번째 거래일에 해제
        days = []
        # 1) 첫날: score 30 → 다음날 매수. 2) 다음날 급락으로 손절 유도.
        prices = [150000, 150000, 145000, 145000, 145000, 145000, 145000]
        scores = [30, 30, 30, 30, 30, 30, 30]
        for i, (p, q) in enumerate(zip(prices, scores)):
            days.append({"date": f"2026-01-0{i + 1}", "price": p, "quant_score": q, "vol20_pct": 1.0})
        bt = gc.run_backtest(days, slippage_enabled=False, pause_resume_days=0, stop_loss_pct=1.0, take_profit_pct=50.0, profile="aggressive")  # v2.4.0: 레거시 v2.3.0 임계값
        dca = bt["trades"]["momentum_dca"]
        sells = [t for t in dca if t["side"] == "sell"]
        self.assertTrue(sells, "손절 매도가 있어야 테스트가 성립")
        self.assertTrue(sells[0]["is_stop_loss"])
        first_sell_date = sells[0]["date"]
        sell_idx = [d["date"] for d in days].index(first_sell_date)
        # 쿨다운 3거래일 동안은 매수 체결이 없어야 한다
        for j in range(sell_idx + 1, min(sell_idx + 4, len(days))):
            self.assertFalse([t for t in dca if t["side"] == "buy" and t["date"] == days[j]["date"]],
                             f"{days[j]['date']} 쿨다운 중 매수 발생")

    def test_open_gap_overheat_backtest_flag_blocks_buy_ai(self):
        rules = gc.merge_risk_rules()
        risk = {"paused": False, "blocked_buy": False, "defensive": False, "fee_brake": False, "liquidate": False}
        acct = gc.new_account(10_000_000)
        self.assertIsNone(gc.decide_action("ai_signal", acct,
                                           {"score": 40, "expected_move_pct": 2.0, "price": 150000, "open_overheat": True}, {}, rules, risk))


class TestManualOrderAtomicity(unittest.TestCase):
    """portfolio.js 낙관적 락과 같은 SQL 조건(version + last_trade_date + last_op_id)으로 동시 주문 검증."""

    def setUp(self):
        import sqlite3
        self.conn = sqlite3.connect(":memory:")
        self.conn.executescript("""
          CREATE TABLE manual_account (id INTEGER PRIMARY KEY, seed_krw INTEGER, cash_krw INTEGER, grams INTEGER, avg_cost REAL,
            realized_pnl_krw INTEGER, total_fees_krw INTEGER, trade_count INTEGER, last_trade_date TEXT, free_fill INTEGER,
            updated_at TEXT, version INTEGER NOT NULL DEFAULT 0, last_op_id TEXT);
          CREATE TABLE manual_trades (id INTEGER PRIMARY KEY AUTOINCREMENT, trade_date TEXT, executed_at TEXT, side TEXT, grams INTEGER,
            ref_price INTEGER, fill_price INTEGER, slippage_krw INTEGER, gross_krw INTEGER, fee_krw INTEGER, net_krw INTEGER,
            realized_pnl_krw INTEGER, cash_after INTEGER, grams_after INTEGER, mode TEXT, note TEXT);
          INSERT INTO manual_account (id, seed_krw, cash_krw, grams, avg_cost, realized_pnl_krw, total_fees_krw, trade_count, free_fill, updated_at)
            VALUES (1, 10000000, 9000000, 5, 150000, 0, 0, 0, 1, '2026-12-22T00:00:00+09:00');
        """)

    def _order(self, op_id, version, cash, held, new_cash, new_grams, side="sell"):
        cur = self.conn.cursor()
        cur.execute("""UPDATE manual_account SET cash_krw=?, grams=?, avg_cost=?, realized_pnl_krw=?, total_fees_krw=?,
             trade_count=?, last_trade_date=?, updated_at=?, version=COALESCE(version,0)+1, last_op_id=?
           WHERE id=1 AND version=? AND (last_trade_date IS NULL OR last_trade_date<>?) AND cash_krw=? AND grams=?""",
                    (new_cash, new_grams, 0.0, 0, 0, 1, "2026-12-23", "2026-12-23T10:00:00+09:00", op_id, version, "2026-12-23", cash, held))
        up = cur.rowcount
        cur.execute("""INSERT INTO manual_trades (trade_date, executed_at, side, grams, ref_price, fill_price, slippage_krw,
             gross_krw, fee_krw, net_krw, realized_pnl_krw, cash_after, grams_after, mode, note)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
           WHERE EXISTS (SELECT 1 FROM manual_account WHERE id=1 AND last_op_id=? AND version=?)""",
                    ("2026-12-23", "2026-12-23T10:00:00+09:00", side, 5, 154630, 154540, 80, 772700, 1700, 771000, 21000,
                     new_cash, new_grams, "자유", "x", op_id, version + 1))
        ins = cur.rowcount
        self.conn.commit()
        return up, ins

    def test_concurrent_sell_all_only_one_succeeds(self):
        # 두 요청이 같은 스냅샷(version=0 · cash 9,000,000 · grams 5)에서 동시에 sell_all 을 계산한 상황
        self.assertEqual(self._order("op-A", 0, 9_000_000, 5, 9_771_000, 0), (1, 1))
        self.assertEqual(self._order("op-B", 0, 9_000_000, 5, 9_771_000, 0), (0, 0))
        cash, grams, ver = self.conn.execute("SELECT cash_krw, grams, version FROM manual_account WHERE id=1").fetchone()
        self.assertEqual(cash, 9_771_000)   # 실수령이 두 번 더해지지 않음
        self.assertEqual(grams, 0)
        self.assertEqual(ver, 1)
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM manual_trades").fetchone()[0], 1)

    def test_same_day_second_order_blocked(self):
        self.assertEqual(self._order("op-A", 0, 9_000_000, 5, 9_771_000, 0), (1, 1))
        # 같은 날 두 번째 주문(version 이 같더라도)은 last_trade_date 조건으로 차단
        self.assertEqual(self._order("op-C", 0, 9_771_000, 0, 9_771_000, 0), (0, 0))


class TestCooldownOffByOneAndResume(unittest.TestCase):
    """R3: 이미 쿨다운 중 재손절 시 새 쿨다운이 1거래일 짧아지던 off-by-one + pause→resume 상호작용."""

    def _risk(self, acct, rules, equity=10_000_000, peak=10_000_000):
        return gc.evaluate_risk(acct, rules, equity=equity, peak_equity=peak,
                                fees_last_window_krw=0, was_fee_brake=False, was_defensive=False)

    def test_cooldown_refresh_while_active_keeps_full_days(self):
        # 재현: 쿨다운 1일 남은 날(이미 쿨다운 중) 손절이 또 나면 새 쿨다운 3거래일이 시작돼야 한다.
        # 수정 전에는 오늘 하루가 차감돼 잔여 2일만 남았다(off-by-one).
        rules = gc.merge_risk_rules()
        acct = gc.new_account(10_000_000)
        acct["grams"] = 10
        acct["cooldown_days_left"] = 1
        r = self._risk(acct, rules)
        self.assertTrue(r["cooldown_active"])
        self.assertTrue(r["blocked_buy"])          # 오늘은 쿨다운 중(매수 금지)

        evs = gc.register_sell_outcome(acct, rules, realized_pnl_krw=-10_000, is_stop_loss=True)
        started = gc.cooldown_started_today(evs)
        self.assertTrue(started, "손절 쿨다운 시작 이벤트가 있어야 한다")
        self.assertIn("COOLDOWN_START", [e["code"] for e in evs])
        self.assertEqual(acct["cooldown_days_left"], 3)

        gc.end_of_day_cooldown(acct, r["cooldown_active"], started)
        self.assertEqual(acct["cooldown_days_left"], 3, "오늘 새로 시작한 쿨다운은 오늘 차감되지 않아야 한다")

        # 이후 정확히 3거래일이 막히고 4번째 거래일에 해제된다.
        for day in range(3):
            rr = self._risk(acct, rules)
            self.assertTrue(rr["blocked_buy"], f"쿨다운 {day + 1}일차 매수 차단")
            self.assertIsNone(gc.decide_action("ai_signal", acct,
                                               {"score": 40, "expected_move_pct": 2.0, "price": 150000},
                                               {}, rules, rr))
            gc.end_of_day_cooldown(acct, rr["cooldown_active"], False)
        self.assertEqual(acct["cooldown_days_left"], 0)
        acct["grams"] = 0
        free = self._risk(acct, rules)
        self.assertFalse(free["blocked_buy"])
        act = gc.decide_action("ai_signal", acct, {"score": 40, "expected_move_pct": 2.0, "price": 150000},
                               {}, rules, free)
        self.assertEqual(act["side"], "buy")

    def test_consecutive_stops_triggered_while_active_cooldown_keeps_full_days(self):
        rules = gc.merge_risk_rules()
        acct = gc.new_account(10_000_000)
        acct["grams"] = 5
        acct["cooldown_days_left"] = 2
        acct["consecutive_stops"] = 1
        r = self._risk(acct, rules)
        self.assertTrue(r["cooldown_active"])
        # 손절 플래그가 아닌 일반 손실 매도 → 연속 손절 2회로 쿨다운 발동
        evs = gc.register_sell_outcome(acct, rules, realized_pnl_krw=-1_000, is_stop_loss=False)
        self.assertEqual([e["code"] for e in evs], ["CONSECUTIVE_STOPS"])
        self.assertTrue(gc.cooldown_started_today(evs))
        self.assertEqual(acct["cooldown_days_left"], 3)
        gc.end_of_day_cooldown(acct, r["cooldown_active"], True)
        self.assertEqual(acct["cooldown_days_left"], 3)

    def test_fresh_cooldown_counts_three_full_trading_days(self):
        rules = gc.merge_risk_rules()
        acct = gc.new_account(10_000_000)
        # 쿨다운 밖에서 손절 → 오늘은 차감 대상 아님(기존과 동일하게 3거래일 차단)
        r = self._risk(acct, rules)
        self.assertFalse(r["cooldown_active"])
        evs = gc.register_sell_outcome(acct, rules, realized_pnl_krw=-5_000, is_stop_loss=True)
        started = gc.cooldown_started_today(evs)
        gc.end_of_day_cooldown(acct, r["cooldown_active"], started)
        self.assertEqual(acct["cooldown_days_left"], 3)
        blocked = 0
        for _ in range(5):
            rr = self._risk(acct, rules)
            if rr["blocked_buy"]:
                blocked += 1
            gc.end_of_day_cooldown(acct, rr["cooldown_active"], False)
        self.assertEqual(blocked, 3)

    def test_fee_window_20_trading_days_across_holiday(self):
        # 2026-12-25(크리스마스) 휴장을 건너뛰고 거래일만 세어야 최근 20거래일 경계가 정확하다.
        import krx_calendar as krx
        import datetime as dt
        # 2026-12-28(재개 거래일) 직전 21거래일을 모은다 — 12-25(크리스마스)는 빠진다.
        d = dt.date(2026, 12, 28)
        back = []
        while len(back) < 21:
            if krx.is_trading_day(d.isoformat()):
                back.append(d.isoformat())
            d -= dt.timedelta(days=1)
        back = list(reversed(back))
        self.assertNotIn("2026-12-25", back)   # 휴장일은 목록에 없음
        self.assertEqual(back[-1], "2026-12-28")
        hist = [(x, 1000) for x in back]
        self.assertEqual(gc.fee_window_sum(hist, back, 20), 20_000)
        # 휴장일을 잘못 끼워 넣으면 창이 19거래일로 줄어드는 것을 보여준다(회귀 방지 근거)
        wrong = sorted(back + ["2026-12-25"])[-20:]
        self.assertEqual(gc.fee_window_sum(hist, wrong, 20), 19_000)
        # 20거래일보다 오래된 체결 수수료는 창 밖으로 빠져야 한다
        hist2 = [(back[0], 5000)] + [(x, 1000) for x in back[1:]]
        self.assertEqual(gc.fee_window_sum(hist2, back, 20), 20_000)

    def test_pause_resume_resets_defensive_and_buys_full_size(self):
        # d0: 신호 +40 → d1 매수(150,000) / d2 급락(-7.3%) → 서킷 정지·전량 현금화 / d3 정지 / d4 자동 재개
        # 재개 시 방어모드·쿨다운·연속손절을 초기화하고 현재 자산을 새 기준선으로 삼아야 한다.
        days = [
            {"date": "2026-01-01", "price": 150000, "quant_score": 40, "vol20_pct": 2.0},
            {"date": "2026-01-02", "price": 150000, "quant_score": 40, "vol20_pct": 2.0},
            {"date": "2026-01-03", "price": 139000, "quant_score": 40, "vol20_pct": 2.0},
            {"date": "2026-01-04", "price": 139000, "quant_score": 40, "vol20_pct": 2.0},
            {"date": "2026-01-05", "price": 139000, "quant_score": 40, "vol20_pct": 2.0},
        ]
        bt = gc.run_backtest(days, slippage_enabled=False, pause_resume_days=2,
                             rules={"liquidate_on_pause": 1})
        ai = bt["results"]["ai_signal"]
        self.assertTrue(ai["paused_during_test"])
        self.assertEqual(ai["pause_meta"]["at"], "2026-01-03")
        self.assertEqual(ai["pause_meta"]["resumed_at"], "2026-01-05")
        trades = bt["trades"]["ai_signal"]
        self.assertEqual([t["date"] for t in trades], ["2026-01-02", "2026-01-03", "2026-01-05"])
        self.assertEqual([t["side"] for t in trades], ["buy", "sell", "buy"])
        # 매도 후 현금으로 재개일 전량 매수(방어 모드 50% 축소가 초기화돼야 66g, 방어모드가 남으면 33g)
        cash_after_sell = trades[1]["cash_after"]
        expected_g = gc.max_buy_grams(cash_after_sell, 139000)
        self.assertEqual(expected_g, 66)
        self.assertEqual(trades[2]["grams"], expected_g)
        self.assertGreater(trades[2]["grams"], expected_g // 2)

    def test_evaluate_risk_after_resume_baseline_has_no_old_loss(self):
        # 재개 직후: 현재 자산을 새 기준선·고점으로 삼으면 누적 0%·방어/서킷 미발동이어야 한다.
        rules = gc.merge_risk_rules()
        acct = gc.new_account(10_000_000)
        eq = 9_300_000
        acct["risk_baseline_equity"] = float(eq)
        acct["peak_equity"] = float(eq)
        acct["cooldown_days_left"] = 0
        acct["consecutive_stops"] = 0
        acct["defensive"] = 0
        r = gc.evaluate_risk(acct, rules, equity=eq, peak_equity=eq, fees_last_window_krw=0,
                             was_fee_brake=False, was_defensive=False)
        self.assertFalse(r["paused"])
        self.assertFalse(r["defensive"])
        self.assertFalse(r["cooldown_active"])
        self.assertEqual(r["cum_return_pct"], 0.0)
        self.assertEqual(r["drawdown_pct"], 0.0)
        # 같은 날 조금만 더 하락해도 새 기준선 기준 -3%/−5%에 이미 닿지 않는다
        r2 = gc.evaluate_risk(acct, rules, equity=int(eq * 0.975), peak_equity=eq, fees_last_window_krw=0,
                              was_fee_brake=False, was_defensive=False)
        self.assertFalse(r2["paused"])
        self.assertFalse(r2["defensive"])


class TestMorningGapTakeProfit(unittest.TestCase):
    """v2.1.0 — 아침 급등 목표가 익절(오버나이트 갭 목표 익절) 규칙."""

    def _acct(self, grams=10, avg_cost=150000.0):
        acct = gc.new_account(10_000_000)
        acct["grams"] = grams
        acct["avg_cost"] = avg_cost
        return acct

    def _risk(self):
        return {"paused": False, "blocked_buy": False, "defensive": False, "fee_brake": False, "liquidate": False}

    def test_defaults_and_constants(self):
        self.assertEqual(gc.DEFAULT_MORNING_TP_PCT, 3.0)
        self.assertEqual(gc.DEFAULT_MORNING_TP_ENABLED, True)
        self.assertEqual((gc.MORNING_TP_MIN_PCT, gc.MORNING_TP_MAX_PCT), (0.5, 20.0))

    def test_morning_gap_tp_sells_managed_bot_at_target_or_above(self):
        rules = gc.merge_risk_rules()
        for sid in gc.RISK_MANAGED_STRATEGIES:
            # 평단 150,000 × 1.03 = 154,500 → 154,500원 이상이면 익절
            act = gc.decide_action(sid, self._acct(), {"score": 0, "expected_move_pct": 0, "price": 154500,
                                                       "morning_tp_enabled": True, "morning_tp_pct": 3.0}, {}, rules, self._risk())
            self.assertIsNotNone(act, sid)
            self.assertEqual(act["side"], "sell")
            self.assertEqual(act["grams"], 10)
            self.assertEqual(act["reason"], "morning_gap_tp")
            self.assertFalse(act["is_stop_loss"])
            self.assertIn("아침 급등 목표 익절", act["note"])
            # 목표 미만(+2.99%)이면 아침 익절이 아니다
            self.assertIsNone(gc.decide_action(sid, self._acct(), {"score": 0, "expected_move_pct": 0, "price": 154480,
                                                                   "morning_tp_enabled": True, "morning_tp_pct": 3.0}, {}, rules, self._risk()))

    def test_buy_hold_benchmark_is_excluded(self):
        rules = gc.merge_risk_rules()
        self.assertIsNone(gc.decide_action("buy_hold", self._acct(), {"score": 0, "expected_move_pct": 0, "price": 200000,
                                                                       "morning_tp_enabled": True, "morning_tp_pct": 3.0}, {}, rules, self._risk()))

    def test_disabled_toggle_does_not_sell(self):
        rules = gc.merge_risk_rules()
        self.assertIsNone(gc.decide_action("fee_guard", self._acct(), {"score": 0, "expected_move_pct": 0, "price": 200000,
                                                                       "morning_tp_enabled": False, "morning_tp_pct": 3.0}, {}, rules, self._risk()))
        # ctx 에 morning_tp_enabled 자체가 없으면(기존 백테스트 기본) 아침 익절 없음
        self.assertIsNone(gc.decide_action("fee_guard", self._acct(), {"score": 0, "price": 200000}, {}, rules, self._risk()))

    def test_morning_signal_sells_even_if_price_fell_back(self):
        rules = gc.merge_risk_rules()
        act = gc.decide_action("ai_signal", self._acct(), {"score": 5, "expected_move_pct": 0, "price": 151000,
                                                           "morning_tp_enabled": True, "morning_tp_pct": 3.0,
                                                           "morning_tp_signal": True}, {}, rules, self._risk())
        self.assertIsNotNone(act)
        self.assertEqual(act["reason"], "morning_gap_tp")

    def test_user_pct_applies(self):
        rules = gc.merge_risk_rules()
        act = gc.decide_action("momentum_dca", self._acct(), {"score": 0, "price": 153000,
                                                              "morning_tp_enabled": True, "morning_tp_pct": 2.0}, {}, rules, self._risk())
        self.assertEqual(act["reason"], "morning_gap_tp")   # +2.0% = 153,000 도달

    def test_paused_bot_not_sold_unless_liquidate(self):
        rules = gc.merge_risk_rules()
        risk = {**self._risk(), "paused": True, "blocked_buy": True}
        self.assertIsNone(gc.decide_action("fee_guard", self._acct(), {"score": 0, "price": 200000,
                                                                       "morning_tp_enabled": True, "morning_tp_pct": 3.0}, {}, rules, risk))

    def test_zeros_never_trigger(self):
        rules = gc.merge_risk_rules()
        self.assertIsNone(gc.decide_action("fee_guard", self._acct(grams=0, avg_cost=150000),
                                           {"score": 0, "price": 200000, "morning_tp_enabled": True, "morning_tp_pct": 3.0}, {}, rules, self._risk()))
        self.assertIsNone(gc.decide_action("fee_guard", self._acct(grams=10, avg_cost=0),
                                           {"score": 0, "price": 200000, "morning_tp_enabled": True, "morning_tp_pct": 3.0}, {}, rules, self._risk()))

    def test_backtest_morning_tp_flag(self):
        days = [{"date": f"2026-01-{i + 1:02d}", "price": p, "quant_score": 30, "vol20_pct": 3.0}
                for i, p in enumerate([150000, 150000, 150000, 156000, 156000])]
        bt0 = gc.run_backtest(days, slippage_enabled=False, pause_resume_days=0, take_profit_pct=50.0, stop_loss_pct=10.0)
        self.assertFalse([t for s in bt0["trades"].values() for t in s if t["reason"] == "morning_gap_tp"])
        bt1 = gc.run_backtest(days, slippage_enabled=False, pause_resume_days=0, take_profit_pct=50.0, stop_loss_pct=10.0,
                              morning_tp_enabled=True, morning_tp_pct=3.0)
        hits = [t for s in bt1["trades"].values() for t in s if t["reason"] == "morning_gap_tp"]
        self.assertTrue(hits)
        self.assertTrue(all(t["side"] == "sell" for t in hits))
        self.assertTrue(bt1["params"]["morning_tp_enabled"] is True and bt1["params"]["morning_tp_pct"] == 3.0)



class TestRiskProfiles(unittest.TestCase):
    """v2.4.0 — 매매 성향(conservative / balanced / aggressive) 임계값 · 기본값 · 백테스트 프로필 병합."""

    def test_profile_constants_and_thresholds(self):
        self.assertEqual(gc.RISK_PROFILES, ("conservative", "balanced", "aggressive"))
        self.assertEqual(gc.DEFAULT_RISK_PROFILE, "balanced")
        c, b, a = (gc.risk_profile_thresholds(p) for p in gc.RISK_PROFILES)
        self.assertEqual((c["ai_buy_score"], c["fee_guard_score"], c["fee_guard_margin_pct"], c["dca_min_score"], c["dca_strong_score"]), (35, 35, 1.0, 10, 35))
        self.assertEqual((b["ai_buy_score"], b["fee_guard_score"], b["fee_guard_margin_pct"], b["dca_min_score"], b["dca_strong_score"]), (30, 30, 0.9, 5, 35))
        self.assertEqual((a["ai_buy_score"], a["fee_guard_score"], a["fee_guard_margin_pct"], a["dca_min_score"], a["dca_strong_score"]), (15, 25, 1.0, 0, 25))
        for p in gc.RISK_PROFILES:
            self.assertEqual(gc.risk_profile_thresholds(p)["ai_sell_score"], 15)
        self.assertEqual(gc.normalize_risk_profile("nope"), "balanced")
        self.assertEqual(gc.normalize_risk_profile(" Conservative "), "conservative")
        self.assertEqual(gc.normalize_risk_profile(None), "balanced")

    def test_decide_action_profile_boundaries(self):
        def acct():
            return gc.new_account(10_000_000)
        risk = {"paused": False, "blocked_buy": False, "defensive": False, "fee_brake": False, "liquidate": False, "cooldown_active": False}
        rules = gc.merge_risk_rules()
        def ai(profile, score):
            return gc.decide_action("ai_signal", acct(), {"score": score, "expected_move_pct": 1, "price": 150000},
                                    gc.risk_profile_params(profile), rules, risk)
        self.assertIsNotNone(ai("balanced", 30.1))
        self.assertIsNone(ai("balanced", 30.0))
        self.assertIsNotNone(ai("conservative", 35.1))
        self.assertIsNone(ai("conservative", 35.0))
        self.assertIsNotNone(ai("aggressive", 15.1))
        self.assertIsNone(ai("aggressive", 15.0))
        def fg(profile, score, em):
            return gc.decide_action("fee_guard", acct(), {"score": score, "expected_move_pct": em, "price": 150000},
                                    gc.risk_profile_params(profile), rules, risk)
        self.assertIsNotNone(fg("balanced", 30, 1.34))
        self.assertIsNone(fg("balanced", 30, 1.33))
        self.assertIsNotNone(fg("conservative", 35, 1.44))
        self.assertIsNone(fg("conservative", 35, 1.43))
        self.assertIsNotNone(fg("aggressive", 25, 1.44))
        self.assertIsNone(fg("aggressive", 25, 1.43))
        def dca(profile, score, day_ret):
            return gc.decide_action("momentum_dca", acct(), {"score": score, "expected_move_pct": 1, "price": 150000,
                                                             "day_ret_pct": day_ret, "sma20": None},
                                    gc.risk_profile_params(profile), rules, risk)
        self.assertIsNotNone(dca("balanced", 5, -1.2))
        self.assertIsNone(dca("balanced", 5, 0))
        self.assertIsNotNone(dca("balanced", 35, 0))
        self.assertIsNone(dca("balanced", 34.9, 0))
        self.assertIsNotNone(dca("conservative", 10, -1.2))
        self.assertIsNone(dca("conservative", 9.9, -1.2))
        self.assertIsNotNone(dca("conservative", 35, 0))
        self.assertIsNone(dca("conservative", 34.9, 0))
        self.assertIsNotNone(dca("aggressive", 0, -1.2))
        self.assertIsNotNone(dca("aggressive", 25, 0))
        self.assertIsNone(dca("aggressive", 24.9, 0))

    def test_legacy_params_still_use_v230_thresholds(self):
        # params={} 는 레거시 v2.3.0 임계값(>+15 / +25·마진 1.0 / 0·25) — 공용 벤치마크 실전 체결이 그대로 유지된다
        risk = {"paused": False, "blocked_buy": False, "defensive": False, "fee_brake": False, "liquidate": False, "cooldown_active": False}
        rules = gc.merge_risk_rules()
        act = gc.decide_action("ai_signal", gc.new_account(10_000_000), {"score": 15.1, "expected_move_pct": 1, "price": 150000}, {}, rules, risk)
        self.assertIsNotNone(act)
        act2 = gc.decide_action("fee_guard", gc.new_account(10_000_000), {"score": 25, "expected_move_pct": 1.44, "price": 150000}, {}, rules, risk)
        self.assertIsNotNone(act2)
        act3 = gc.decide_action("fee_guard", gc.new_account(10_000_000), {"score": 25, "expected_move_pct": 1.43, "price": 150000}, {}, rules, risk)
        self.assertIsNone(act3)

    def test_run_backtest_profile_merge_and_default(self):
        import json
        fx = json.loads((ROOT / "tests/fixtures/backtest_days.json").read_text(encoding="utf-8"))
        o = fx["opts"]
        kw = dict(take_profit_pct=o["take_profit_pct"], stop_loss_pct=o["stop_loss_pct"],
                  slippage_enabled=o["slippage_enabled"], slippage_pct=o["slippage_pct"],
                  slippage_min_krw=o["slippage_min_krw"], rules=o.get("rules"), pause_resume_days=o["pause_resume_days"])
        default = gc.run_backtest(fx["days"], o["initial_capital"], **kw)
        bal = gc.run_backtest(fx["days"], o["initial_capital"], fee_guard_margin_pct=None, profile="balanced", **kw)
        self.assertEqual(default["params"]["profile"], "balanced")
        self.assertEqual(default["params"]["fee_guard_margin_pct"], 0.9)
        self.assertEqual(default["params"]["ai_buy_score"], 30)
        for sid in gc.STRATEGY_IDS:
            self.assertEqual(default["results"][sid]["final_value"], bal["results"][sid]["final_value"])
        cons = gc.run_backtest(fx["days"], o["initial_capital"], fee_guard_margin_pct=None, profile="conservative", **kw)
        self.assertEqual((cons["params"]["ai_buy_score"], cons["params"]["fee_guard_margin_pct"]), (35, 1.0))
        agg = gc.run_backtest(fx["days"], o["initial_capital"], fee_guard_margin_pct=None, profile="aggressive", **kw)
        self.assertEqual((agg["params"]["ai_buy_score"], agg["params"]["fee_guard_margin_pct"]), (15, 1.0))
        # 명시적 margin 은 성향 마진보다 우선한다 (기존 백테스트 슬라이더 동작 보존)
        explicit = gc.run_backtest(fx["days"], o["initial_capital"], fee_guard_margin_pct=1.0, profile="balanced", **kw)
        self.assertEqual(explicit["params"]["fee_guard_margin_pct"], 1.0)
        # params_json 에 프로필·임계값 메타가 포함된다
        self.assertEqual(agg["params"]["profile"], "aggressive")


if __name__ == "__main__":
    unittest.main()
