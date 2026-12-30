"""v2.4.0 로그인 사용자별 '진짜' 자동매매 계좌 — Python 파이프라인(scripts/user_auto.py) 단위·통합 테스트.

검증 범위:
  - compute_auto_start_date (장중/장후/휴장일/주말) · is_morning_check_time
  - 사용자별 계좌 4봇 생성 · 본인 시드 · 성향별 매수 임계값(보수/균형/적극) · 사용자 간 격리
  - 멱등(같은 거래일 두 번 체결·정산 0) · pipeline_claims 잠금 · user_auto_runs 완료 기록
  - 본인 목표 익절률(morning_tp_pct · enabled) 적용 · 09:40 아침 급등 신호(시간대 확인) · 일시정지
  - start_date 이전 날짜 미처리(과거 매매 날조 금지) · 손절 쿨다운
  - cmd_trade · cmd_settle 파이프라인 통합(활성 사용자 전원 처리)
실행: python3 -m unittest tests.test_user_auto -v  (또는 discover)
"""
from __future__ import annotations

import datetime as dt
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

import collect_and_predict as cp  # noqa: E402
import gold_core as gc  # noqa: E402
import user_auto as ua  # noqa: E402
from db import Store  # noqa: E402

KST = cp.KST
MIGRATIONS = ["0001_init.sql", "0002_qa_hardening.sql", "0003_krx_price.sql", "0004_multi_user_auth.sql",
              "0005_morning_tp_target.sql", "0006_news_title_ko.sql", "0007_pipeline_cron_catchup.sql",
              "0008_user_auto_trading.sql"]
SETTINGS = {"slippage_enabled": True, "slippage_pct": 0.05, "slippage_min_krw": 10, "open_check_gap_pct": 1.5}


def kst_at(date_str: str, hh: int, mm: int) -> dt.datetime:
    y, m, d = (int(x) for x in date_str.split("-"))
    return dt.datetime(y, m, d, hh, mm, 0, tzinfo=KST)


def make_store() -> Store:
    store = Store(local_path=":memory:")
    for m in MIGRATIONS:
        store.conn.executescript((ROOT / "db/migrations" / m).read_text(encoding="utf-8"))
    for t in ("forward_accounts", "risk_rules", "manual_account", "app_settings"):
        store.conn.execute(f"DELETE FROM {t}")
    store.conn.commit()
    cp.ensure_forward_accounts(store, "2026-12-22", now="2026-12-22T08:00:00+09:00")
    cp.ensure_risk_rules(store, now="2026-12-22T08:00:00+09:00")
    cp.ensure_app_settings(store, now="2026-12-22T08:00:00+09:00")
    return store


def add_user(store: Store, uid: str, username: str, seed: int = 10_000_000,
             profile: str = "balanced", start_date: str = "2026-12-14") -> None:
    store.execute(
        "INSERT INTO users (id, username, display_name, password_hash, password_salt, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        (uid, username, username, "hash", "salt", "2026-12-01T00:00:00+09:00"))
    store.execute(
        """INSERT INTO user_manual_accounts (user_id, initial_seed, cash, gold_grams, avg_cost, realized_pnl,
             total_fees, trade_count, free_fill, version, updated_at) VALUES (?, ?, ?, 0, 0, 0, 0, 0, 1, 0, ?)""",
        (uid, seed, seed, "2026-12-01T00:00:00+09:00"))
    store.execute(
        "INSERT INTO user_auto_settings (user_id, risk_profile, start_date, activated_at, updated_at) VALUES (?, ?, ?, ?, ?)",
        (uid, profile, start_date, "2026-12-01T00:00:00+09:00", "2026-12-01T00:00:00+09:00"))
    for bot in ua.AUTO_BOTS:
        store.execute(
            """INSERT INTO user_auto_accounts (user_id, bot_id, start_date, initial_capital, cash_krw, peak_equity, status, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, 'NORMAL', ?)""",
            (uid, bot, start_date, seed, seed, seed, "2026-12-01T00:00:00+09:00"))


def pred(score: float, e_move: float = 2.0, basis: int = 150000, signal: str = "buy") -> dict:
    return {"composite_score": score, "expected_move_pct": e_move, "price_basis": basis, "signal": signal}


def run_trade(store: Store, date: str, price: int, p: dict, ts: str | None = None, day_ret: float = 0.0,
              sma20: float | None = None, trigger: str = "cron") -> list[dict]:
    return ua.process_all_active_trade(store, date, price, "test", "intraday", "테스트 체결", p, SETTINGS,
                                       sma20, day_ret, ts or f"{date}T15:10:00+09:00", trigger)


def run_settle(store: Store, date: str, price: int) -> list[dict]:
    return ua.process_all_active_settle(store, date, price, "test", f"{date}T15:45:00+09:00", "cron")


def acct(store: Store, uid: str, bot: str) -> dict:
    return store.query("SELECT * FROM user_auto_accounts WHERE user_id = ? AND bot_id = ?", (uid, bot))[0]


def user_trades(store: Store, uid: str, date: str | None = None) -> list[dict]:
    if date:
        return store.query("SELECT * FROM user_auto_trades WHERE user_id = ? AND trade_date = ? ORDER BY id", (uid, date))
    return store.query("SELECT * FROM user_auto_trades WHERE user_id = ? ORDER BY id", (uid,))


class TestAutoStartDateAndTime(unittest.TestCase):
    def test_start_date_trading_day_before_and_after_close(self):
        self.assertEqual(ua.compute_auto_start_date(kst_at("2026-12-30", 10, 0)), "2026-12-30")   # 장중 → 오늘
        self.assertEqual(ua.compute_auto_start_date(kst_at("2026-12-30", 15, 30)), "2026-12-30")  # 15:30 종가까지 오늘
        self.assertEqual(ua.compute_auto_start_date(kst_at("2026-12-30", 15, 31)), "2027-01-04")  # 장후 → 12/31 연말휴장·1/1 신정·주말 건너뜀
        self.assertEqual(ua.compute_auto_start_date(kst_at("2026-12-30", 23, 0)), "2027-01-04")
        self.assertEqual(ua.compute_auto_start_date(kst_at("2026-12-25", 10, 0)), "2026-12-28")   # 크리스마스 휴장
        self.assertEqual(ua.compute_auto_start_date(kst_at("2026-12-26", 10, 0)), "2026-12-28")   # 토요일

    def test_morning_check_time(self):
        self.assertTrue(ua.is_morning_check_time("2026-12-30T09:40:12+09:00"))
        self.assertTrue(ua.is_morning_check_time("2026-12-30T10:30:00+09:00"))
        self.assertFalse(ua.is_morning_check_time("2026-12-30T09:29:59+09:00"))
        self.assertFalse(ua.is_morning_check_time("2026-12-30T15:10:00+09:00"))   # 15:10 체결 시각 체크는 아침 신호 아님
        self.assertFalse(ua.is_morning_check_time("2026-12-30T22:40:00+09:00"))   # 소급 보정 종가 체크
        self.assertFalse(ua.is_morning_check_time(None))
        self.assertFalse(ua.is_morning_check_time("garbage"))


class TestUserAutoTrade(unittest.TestCase):
    def setUp(self):
        self.store = make_store()

    def tearDown(self):
        self.store.close()

    # ---------------------------------------------------------------- 1) 성향별 매수 기준(같은 신호 · 다른 계좌)
    def test_profile_thresholds_decide_buys(self):
        add_user(self.store, "u-cons", "cons", profile="conservative")
        add_user(self.store, "u-bal", "bal", profile="balanced")
        add_user(self.store, "u-agg", "agg", profile="aggressive")
        # 복합 스코어 +32 · 기대 변동폭 2.0% (눌림 없음)
        out = run_trade(self.store, "2026-12-14", 150000, pred(32.0, 2.0), sma20=None, day_ret=0.0)
        self.assertEqual(len(out), 3)
        bought = {u["user_id"]: {a["bot"] for a in u["actions"] if a["bot"] in ua.AUTO_MANAGED} for u in out}
        # 보수적(매수 > +35): 관리 봇 3종 아무도 매수 안 함 (기준선 buy_hold 는 첫날 전량 매수)
        self.assertEqual(bought["u-cons"], set())
        # 균형(> +30): ai_signal(>30) · fee_guard(>=30 & 기대변동 >= 1.34%) 매수, DCA(>=+5 & (눌림 또는 >=35)) 아직 아님
        self.assertEqual(bought["u-bal"], {"ai_signal", "fee_guard"})
        # 적극적(기존 v2.3.0, > +15): 3봇 모두 매수 (+ buy_hold 첫날 전량 매수)
        self.assertEqual(bought["u-agg"], {"ai_signal", "fee_guard", "momentum_dca"})
        self.assertEqual(int(acct(self.store, "u-agg", "buy_hold")["grams"]), int(acct(self.store, "u-cons", "buy_hold")["grams"]))
        self.assertGreater(int(acct(self.store, "u-agg", "buy_hold")["grams"]), 0)
        # 매수 금액은 엔진 규칙 그대로 (ai_signal 전량 · DCA 1/4)
        ai_agg = user_trades(self.store, "u-agg", "2026-12-14")
        self.assertEqual({t["bot_id"] for t in ai_agg}, {"buy_hold", "ai_signal", "fee_guard", "momentum_dca"})
        self.assertTrue(all(t["side"] == "buy" and t["risk_profile"] == "aggressive" for t in ai_agg))
        # u-bal 의 ai_signal 체결 = 엔진 execute_action 과 완전 일치 (10,000,000 · 150,000 · 슬리피지 0.05%)
        ref_acct = gc.new_account(10_000_000)
        eng = gc.execute_action(ref_acct, {"side": "buy", "budget_krw": 10_000_000, "reason": "signal_buy"},
                                150000, True, 0.05, 10)
        bal_ai = [t for t in user_trades(self.store, "u-bal", "2026-12-14") if t["bot_id"] == "ai_signal"][0]
        self.assertEqual(bal_ai["grams"], eng["grams"])
        self.assertEqual(bal_ai["fill_price"], eng["fill_price"])
        self.assertEqual(bal_ai["fee_krw"], eng["fee_krw"])
        self.assertEqual(bal_ai["cash_after"], eng["cash_after"])
        self.assertEqual(int(acct(self.store, "u-bal", "ai_signal")["cash_krw"]), eng["cash_after"])
        self.assertEqual(int(acct(self.store, "u-bal", "ai_signal")["grams"]), eng["grams"])
        self.assertAlmostEqual(float(acct(self.store, "u-bal", "ai_signal")["avg_cost"]), float(eng["avg_cost_after"]), places=4)
        # 공용 벤치마크 계좌·체결은 전혀 건드리지 않는다
        self.assertEqual(len(self.store.query("SELECT 1 AS x FROM forward_trades")), 0)
        self.assertEqual(int(self.store.query("SELECT cash_krw FROM forward_accounts WHERE strategy_id='ai_signal'")[0]["cash_krw"]), 10_000_000)
        self.assertEqual(len(self.store.query("SELECT 1 AS x FROM user_auto_runs WHERE status='ok'")), 3)

    # ---------------------------------------------------------------- 2) 멱등 · 잠금
    def test_idempotent_trade_and_settle(self):
        add_user(self.store, "u-1", "one", profile="balanced")
        first = run_trade(self.store, "2026-12-14", 150000, pred(32.0, 2.0))
        self.assertEqual(len(first), 1)
        n_trades = len(user_trades(self.store, "u-1"))
        self.assertGreater(n_trades, 0)
        # 같은 거래일 다시 실행 → 완료 기록(user_auto_runs)으로 건너뜀
        again = run_trade(self.store, "2026-12-14", 150000, pred(32.0, 2.0), trigger="catchup")
        self.assertEqual(again, [])
        self.assertEqual(len(user_trades(self.store, "u-1")), n_trades)
        # 잠금(pipeline_claims) 이 살아 있으면 다른 실행은 건너뛴다 (완료 기록 없이도)
        self.store.execute("DELETE FROM user_auto_runs WHERE user_id = 'u-1' AND job = 'trade'")
        self.store.execute("INSERT INTO pipeline_claims (job, trade_date, claimed_at, trigger) VALUES (?, ?, ?, 'cron')",
                           ("utrade:u-1", "2026-12-14", f"{ua.now_iso()}|cron|abc"))
        self.assertEqual(run_trade(self.store, "2026-12-14", 150000, pred(32.0, 2.0)), [])
        # 오래된 잠금(15분 초과)은 회수하고 처리한다
        self.store.execute("UPDATE pipeline_claims SET claimed_at = ? WHERE job = 'utrade:u-1'",
                           ("2026-12-14T00:00:00+09:00|cron|abc",))
        recovered = run_trade(self.store, "2026-12-14", 150000, pred(32.0, 2.0))
        self.assertEqual(len(recovered), 1)
        self.assertEqual(len(user_trades(self.store, "u-1")), n_trades)  # 이미 오늘 체결한 봇은 다시 체결하지 않는다
        # 정산 — 4봇 스냅샷 · 멱등
        s1 = run_settle(self.store, "2026-12-14", 151000)
        self.assertEqual(len(s1), 1)
        snaps = self.store.query("SELECT * FROM user_auto_snapshots WHERE user_id = 'u-1' AND trade_date = '2026-12-14' ORDER BY bot_id")
        self.assertEqual(len(snaps), 4)
        self.assertTrue(all(int(s["price_krw"]) == 151000 for s in snaps))
        ai = [s for s in snaps if s["bot_id"] == "ai_signal"][0]
        a = acct(self.store, "u-1", "ai_signal")
        self.assertEqual(int(ai["equity_krw"]), gc.market_value(a, 151000))
        self.assertEqual(round(float(ai["cum_return_pct"]), 4), round((int(ai["equity_krw"]) / 10_000_000 - 1) * 100, 4))
        s2 = run_settle(self.store, "2026-12-14", 151000)
        self.assertEqual(s2, [])
        self.assertEqual(len(self.store.query("SELECT 1 AS x FROM user_auto_snapshots WHERE user_id='u-1'")), 4)

    # ---------------------------------------------------------------- 3) 사용자 간 격리
    def test_user_isolation(self):
        add_user(self.store, "u-a", "aaa", seed=50_000_000, profile="balanced")
        add_user(self.store, "u-b", "bbb", seed=20_000_000, profile="conservative")
        out = run_trade(self.store, "2026-12-14", 150000, pred(32.0, 2.0))
        self.assertEqual({u["user_id"] for u in out}, {"u-a", "u-b"})
        # A 만 매수(균형) · B 는 변화 없음(보수적, 스코어 32 < 35)
        self.assertEqual(int(acct(self.store, "u-b", "ai_signal")["cash_krw"]), 20_000_000)
        self.assertEqual(int(acct(self.store, "u-b", "ai_signal")["grams"]), 0)
        # B 는 기준선 buy_hold 첫 매수만 있고 관리 봇 체결은 없다
        self.assertEqual({t["bot_id"] for t in user_trades(self.store, "u-b")}, {"buy_hold"})
        self.assertGreater(int(acct(self.store, "u-a", "ai_signal")["grams"]), 0)
        self.assertEqual(acct(self.store, "u-a", "buy_hold")["initial_capital"], 50_000_000)
        self.assertEqual(acct(self.store, "u-b", "buy_hold")["initial_capital"], 20_000_000)
        self.assertTrue(all(t["user_id"] == "u-a" for t in user_trades(self.store, "u-a")))

    # ---------------------------------------------------------------- 4) start_date 이전 날짜는 처리하지 않는다(날조 금지)
    def test_start_date_guard(self):
        add_user(self.store, "u-late", "late", start_date="2026-12-16")
        self.assertEqual(run_trade(self.store, "2026-12-14", 150000, pred(40.0, 2.5)), [])
        self.assertEqual(run_trade(self.store, "2026-12-15", 150000, pred(40.0, 2.5)), [])
        self.assertEqual(run_settle(self.store, "2026-12-15", 150000), [])
        self.assertEqual(user_trades(self.store, "u-late"), [])
        self.assertEqual(self.store.query("SELECT 1 AS x FROM user_auto_runs"), [])
        out = run_trade(self.store, "2026-12-16", 150000, pred(40.0, 2.5))
        self.assertEqual(len(out), 1)

    # ---------------------------------------------------------------- 5) 본인 목표 익절률 · 09:40 아침 급등 신호
    def test_morning_tp_uses_own_target(self):
        add_user(self.store, "u-fast", "fast", profile="balanced")   # 목표 +2.0%
        add_user(self.store, "u-slow", "slow", profile="balanced")   # 기본 +3.0%
        self.store.execute("INSERT INTO user_bot_states (user_id, bot_id, paused, morning_tp_enabled, morning_tp_pct, updated_at) VALUES ('u-fast','ai_signal',0,1,2.0,'2026-12-14T09:00:00+09:00')")
        run_trade(self.store, "2026-12-14", 150000, pred(32.0, 2.0))  # 둘 다 ai_signal 매수(같은 평단)
        a_fast = acct(self.store, "u-fast", "ai_signal")
        a_slow = acct(self.store, "u-slow", "ai_signal")
        self.assertGreater(int(a_fast["grams"]), 0)
        self.assertEqual(a_fast["avg_cost"], a_slow["avg_cost"])
        avg = float(a_fast["avg_cost"])
        price = gc.round_tick(avg * 1.025)   # +2.5% — fast(목표 +2%)는 익절, slow(목표 +3%)는 보유
        self.assertGreaterEqual(price, avg * 1.02)
        self.assertLess(price, avg * 1.03)
        out = run_trade(self.store, "2026-12-15", price, pred(10.0, 0.8))
        sides = {u["user_id"]: {a["bot"]: a for a in u["actions"]} for u in out}
        self.assertIn("ai_signal", sides["u-fast"])
        self.assertEqual(sides["u-fast"]["ai_signal"]["side"], "sell")
        self.assertEqual(sides["u-fast"]["ai_signal"]["reason"], "morning_gap_tp")
        self.assertNotIn("ai_signal", sides.get("u-slow", {}))
        fast_t = [t for t in user_trades(self.store, "u-fast", "2026-12-15") if t["bot_id"] == "ai_signal"][0]
        self.assertEqual(fast_t["reason"], "morning_gap_tp")
        self.assertEqual(int(fast_t["grams_after"]), 0)
        self.assertGreater(int(fast_t["realized_pnl_krw"]), 0)
        # OFF(morning_tp_enabled=0) 이면 목표 도달에도 팔지 않는다
        add_user(self.store, "u-off", "off", profile="balanced")
        self.store.execute("INSERT INTO user_bot_states (user_id, bot_id, paused, morning_tp_enabled, morning_tp_pct, updated_at) VALUES ('u-off','ai_signal',0,0,2.0,'2026-12-14T09:00:00+09:00')")
        run_trade(self.store, "2026-12-14", 150000, pred(32.0, 2.0))
        out2 = run_trade(self.store, "2026-12-15", price, pred(10.0, 0.8))
        off_actions = [u for u in out2 if u["user_id"] == "u-off"][0]["actions"]
        self.assertFalse([a for a in off_actions if a["bot"] == "ai_signal" and a["side"] == "sell"])

    def test_morning_gap_signal_only_from_real_open_check_time(self):
        add_user(self.store, "u-1", "one", profile="balanced")
        run_trade(self.store, "2026-12-14", 150000, pred(32.0, 2.0))
        avg = float(acct(self.store, "u-1", "ai_signal")["avg_cost"])
        # 09:40 개장 체크에서 목표(+3%) 도달 → 15:10 시세가 목표 아래로 내려와도 익절(morning_tp_signal)
        check_price = gc.round_tick(avg * 1.031)
        self.store.execute(
            "INSERT OR REPLACE INTO forward_open_checks (trade_date, checked_at, price_basis, check_price, gap_pct, threshold_pct, status, note) VALUES ('2026-12-15', ?, 150000, ?, 0.0, 1.5, 'normal', 'test')",
            ("2026-12-15T09:40:05+09:00", check_price))
        out = run_trade(self.store, "2026-12-15", gc.round_tick(avg * 1.001), pred(5.0, 0.5))
        acts = {a["bot"]: a for a in out[0]["actions"]}
        self.assertEqual(acts["ai_signal"]["reason"], "morning_gap_tp")
        # 반대로 15:10 체크 시각(09:30~10:30 밖)의 개장 체크는 아침 급등 신호로 쓰지 않는다
        add_user(self.store, "u-2", "two", profile="balanced")
        run_trade(self.store, "2026-12-14", 150000, pred(32.0, 2.0))
        self.store.execute(
            "INSERT OR REPLACE INTO forward_open_checks (trade_date, checked_at, price_basis, check_price, gap_pct, threshold_pct, status, note) VALUES ('2026-12-15', ?, 150000, ?, 0.0, 1.5, 'normal', 'test')",
            ("2026-12-15T15:10:05+09:00", check_price))
        out2 = run_trade(self.store, "2026-12-15", gc.round_tick(avg * 1.001), pred(5.0, 0.5))
        acts2 = {a["bot"]: a for a in [u for u in out2 if u["user_id"] == "u-2"][0]["actions"]}
        self.assertNotIn("ai_signal", acts2)

    # ---------------------------------------------------------------- 6) 일시정지(user_bot_states.paused) · 재개
    def test_pause_blocks_only_that_bot(self):
        add_user(self.store, "u-1", "one", profile="balanced")
        self.store.execute("INSERT INTO user_bot_states (user_id, bot_id, paused, morning_tp_enabled, morning_tp_pct, updated_at) VALUES ('u-1','ai_signal',1,1,3.0,'2026-12-14T09:00:00+09:00')")
        out = run_trade(self.store, "2026-12-14", 150000, pred(32.0, 2.0))
        acts = {a["bot"] for a in out[0]["actions"]}
        self.assertNotIn("ai_signal", acts)
        self.assertIn("fee_guard", acts)
        self.assertEqual(acct(self.store, "u-1", "ai_signal")["status"], "PAUSED")
        self.assertEqual(int(acct(self.store, "u-1", "ai_signal")["grams"]), 0)
        # 재개(paused=0) 후 다음 거래일에는 매수한다
        self.store.execute("UPDATE user_bot_states SET paused = 0 WHERE user_id = 'u-1' AND bot_id = 'ai_signal'")
        out2 = run_trade(self.store, "2026-12-15", 150000, pred(32.0, 2.0))
        acts2 = {a["bot"] for a in out2[0]["actions"]}
        self.assertIn("ai_signal", acts2)

    # ---------------------------------------------------------------- 7) 손절 → 쿨다운(사용자 계좌 자체 리스크 상태)
    def test_stop_loss_starts_cooldown(self):
        add_user(self.store, "u-1", "one", profile="aggressive")
        # momentum_dca 보유 상태를 직접 만든다: 평단 160,000 · 10g · 현금 8,500,000 (평가액 1,000만 원 → 서킷 아님)
        self.store.execute(
            """UPDATE user_auto_accounts SET grams = 10, avg_cost = 160000, cash_krw = 8500000, tranche_count = 1,
                 last_buy_price = 160000, peak_equity = 10000000 WHERE user_id = 'u-1' AND bot_id = 'momentum_dca'""")
        out = run_trade(self.store, "2026-12-14", 150000, pred(-30.0, 1.0, signal="sell"))
        acts = {a["bot"]: a for a in out[0]["actions"]}
        self.assertEqual(acts["momentum_dca"]["side"], "sell")
        self.assertEqual(acts["momentum_dca"]["reason"], "stop_loss")
        a = acct(self.store, "u-1", "momentum_dca")
        self.assertEqual(int(a["grams"]), 0)
        self.assertEqual(int(a["cooldown_days_left"]), 3)   # 3거래일 쿨다운
        self.assertEqual(a["status"], "COOLDOWN")
        # 쿨다운 중에는 매수 신호가 와도 매수하지 않는다 (다음 거래일: 쿨다운 3→2)
        out2 = run_trade(self.store, "2026-12-15", 150000, pred(45.0, 2.5))
        acts2 = {a["bot"]: a for a in out2[0]["actions"]}
        self.assertNotEqual(acts2.get("momentum_dca", {}).get("side"), "buy")
        self.assertIn(int(acct(self.store, "u-1", "momentum_dca")["cooldown_days_left"]), (2, 3))

    # ---------------------------------------------------------------- 8) fee_guard 기대변동폭 임계값(성향 마진)
    def _fresh_fee_guard_buy(self, uid: str, profile: str, score: float, e_move: float, date: str) -> bool:
        add_user(self.store, uid, uid.replace("-", ""), profile=profile)
        out = run_trade(self.store, date, 150000, pred(score, e_move))
        u = [x for x in out if x["user_id"] == uid][0]
        return "fee_guard" in {a["bot"] for a in u["actions"]}

    def test_fee_guard_expected_move_threshold_by_profile(self):
        # 1) 스코어 +32 · 기대변동 1.40% → 균형(>=+30 & >=1.34%)만 매수 · 보수적(<35 & <1.44%) 안 삼
        self.assertTrue(self._fresh_fee_guard_buy("u-bal-1", "balanced", 32.0, 1.40, "2026-12-14"))
        self.assertFalse(self._fresh_fee_guard_buy("u-cons-1", "conservative", 32.0, 1.40, "2026-12-14"))
        # 2) 스코어 +36 · 기대변동 1.40% → 보수적은 기대변동(1.44%) 미달로 여전히 안 산다
        self.assertFalse(self._fresh_fee_guard_buy("u-cons-2", "conservative", 36.0, 1.40, "2026-12-15"))
        self.assertTrue(self._fresh_fee_guard_buy("u-bal-2", "balanced", 36.0, 1.40, "2026-12-15"))
        # 3) 스코어 +36 · 기대변동 1.50% → 보수적도 산다
        self.assertTrue(self._fresh_fee_guard_buy("u-cons-3", "conservative", 36.0, 1.50, "2026-12-16"))
        # 4) 적극적(기존 +25 & >=1.44%) — 스코어 +26 · 1.50% 에서 매수, 1.40% 에서는 안 삼
        self.assertTrue(self._fresh_fee_guard_buy("u-agg-1", "aggressive", 26.0, 1.50, "2026-12-17"))
        self.assertFalse(self._fresh_fee_guard_buy("u-agg-2", "aggressive", 26.0, 1.40, "2026-12-17"))


class TestPipelineIntegration(unittest.TestCase):
    """cmd_trade · cmd_settle 이 활성 사용자 계좌를 같은 거래일에 멱등하게 함께 처리하는지."""

    def setUp(self):
        self.store = make_store()
        self._orig = {"now_kst": cp.now_kst, "fetch_live_quote": cp.fetch_live_quote}
        self.now = [kst_at("2026-12-15", 15, 10)]
        self.live = {"price": 150000}
        cp.now_kst = lambda: self.now[0]
        cp.fetch_live_quote = lambda store=None: {
            "price": int(self.live["price"]), "gold_usd": 3600.0, "usdkrw": 1338.0,
            "quote_time": self.now[0].isoformat(timespec="seconds"),
            "source": "krx_live", "source_label": "KRX 금시장 실시간", "krx_price": int(self.live["price"]),
            "theory_price": int(self.live["price"]), "premium_pct": 0.0,
            "krx_traded_at": self.now[0].isoformat(timespec="seconds"),
        }

    def tearDown(self):
        for k, v in self._orig.items():
            setattr(cp, k, v)
        self.store.close()

    def _seed_prediction(self, date: str, score: float, e_move: float, basis: int, signal: str = "buy"):
        self.store.execute(
            """INSERT OR REPLACE INTO forward_predictions (predict_date, generated_at, price_basis, price_basis_source,
                 composite_score, quant_score, news_score, signal, signal_label, expected_move_pct, expected_signed_pct,
                 expected_low_pct, expected_high_pct, fee_edge_pct, friction_pct, passes_fee, passes_friction,
                 confidence, vol20_pct, reason1, reason2, reason3)
               VALUES (?, ?, ?, 'krx', ?, 0, 0, ?, '매수', ?, 0, 0, 0, 0, 0.55, 1, 1, 50, 2.0, 'r1', 'r2', 'r3')""",
            (date, f"{date}T08:30:00+09:00", basis, score, signal, e_move))

    def test_cmd_trade_and_settle_process_active_users_idempotently(self):
        add_user(self.store, "u-1", "one", seed=10_000_000, profile="balanced", start_date="2026-12-15")
        add_user(self.store, "u-2", "two", seed=50_000_000, profile="balanced", start_date="2026-12-15")
        self._seed_prediction("2026-12-15", 32.0, 2.0, 150000)
        out = cp.cmd_trade(self.store, "2026-12-15", trigger="worker")
        self.assertEqual(out["status"] if "status" in out else "ok", "ok")
        self.assertEqual(out["timing"], "intraday")
        self.assertEqual(len(out["users"]), 2)
        u1 = [u for u in out["users"] if u["user_id"] == "u-1"][0]
        self.assertEqual({a["bot"] for a in u1["actions"]}, {"buy_hold", "ai_signal", "fee_guard"})
        self.assertEqual(int(acct(self.store, "u-1", "ai_signal")["grams"]) > 0, True)
        fill = [t for t in user_trades(self.store, "u-1", "2026-12-15") if t["bot_id"] == "ai_signal"][0]["fill_price"]
        self.assertEqual(int(acct(self.store, "u-1", "ai_signal")["grams"]), gc.max_buy_grams(10_000_000, int(fill)))
        self.assertEqual(int(acct(self.store, "u-2", "ai_signal")["grams"]), gc.max_buy_grams(50_000_000, int(fill)))
        # 공용 벤치마크는 기존 v2.3.0 임계값 그대로(적극적 성향) — 같은 실행에서 4봇 모두 체결(기존 동작 보존)
        self.assertEqual({a["strategy"] for a in out["actions"]}, {"buy_hold", "ai_signal", "fee_guard", "momentum_dca"})
        self.assertEqual(len(self.store.query("SELECT 1 AS x FROM forward_trades")), 4)
        # 같은 날 다시 실행 → already_ran: 사용자 계좌 추가 체결 0
        n_user_trades = len(self.store.query("SELECT 1 AS x FROM user_auto_trades"))
        again = cp.cmd_trade(self.store, "2026-12-15", trigger="cron")
        self.assertEqual(again["status"], "already_ran")
        self.assertEqual(len(self.store.query("SELECT 1 AS x FROM user_auto_trades")), n_user_trades)
        # 정산 — 사용자 스냅샷 4봇 × 2명
        self.now[0] = kst_at("2026-12-15", 15, 45)
        self.live["price"] = 151000
        st = cp.cmd_settle(self.store, "2026-12-15", trigger="worker")
        self.assertEqual(len(st["users"]), 2)
        snaps = self.store.query("SELECT user_id, COUNT(*) AS n FROM user_auto_snapshots WHERE trade_date = '2026-12-15' GROUP BY user_id ORDER BY user_id")
        self.assertEqual([(s["user_id"], int(s["n"])) for s in snaps], [("u-1", 4), ("u-2", 4)])
        st2 = cp.cmd_settle(self.store, "2026-12-15", trigger="cron")
        self.assertEqual(st2["users"], [])  # 멱등

    def test_users_without_auto_accounts_are_untouched(self):
        # user_auto_settings 가 없는 사용자(수동매매만 쓰는 계정)는 처리 대상이 아니다
        self.store.execute(
            "INSERT INTO users (id, username, display_name, password_hash, password_salt, created_at) VALUES ('u-manual','manual','manual','h','s','2026-12-01T00:00:00+09:00')")
        self._seed_prediction("2026-12-15", 40.0, 2.5, 150000)
        out = cp.cmd_trade(self.store, "2026-12-15", trigger="cron")
        self.assertEqual(out["users"], [])
        self.assertEqual(self.store.query("SELECT 1 AS x FROM user_auto_trades"), [])

    def test_trade_without_user_auto_tables_still_works(self):
        # 0008 마이그레이션 전 DB(테이블 없음)에서도 공용 벤치마크는 정상 처리된다
        store = Store(local_path=":memory:")
        for m in ("0001_init.sql", "0002_qa_hardening.sql", "0003_krx_price.sql", "0007_pipeline_cron_catchup.sql"):
            store.conn.executescript((ROOT / "db/migrations" / m).read_text(encoding="utf-8"))
        store.conn.execute("DELETE FROM forward_accounts")
        store.conn.execute("DELETE FROM risk_rules")
        store.conn.commit()
        cp.ensure_forward_accounts(store, "2026-12-22", now="2026-12-22T08:00:00+09:00")
        cp.ensure_risk_rules(store, now="2026-12-22T08:00:00+09:00")
        cp.ensure_app_settings(store, now="2026-12-22T08:00:00+09:00")
        self.assertFalse(ua.user_auto_tables_ready(store))
        self.assertEqual(ua.process_all_active_trade(store, "2026-12-15", 150000, "test", "intraday", "", pred(40.0, 2.5), SETTINGS, None, 0.0, "2026-12-15T15:10:00+09:00", "cron"), [])
        self.assertEqual(ua.process_all_active_settle(store, "2026-12-15", 150000, "test", "2026-12-15T15:45:00+09:00", "cron"), [])
        store.close()


if __name__ == "__main__":
    unittest.main()
