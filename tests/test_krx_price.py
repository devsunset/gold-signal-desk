"""KRX 금현물 실거래가 연동 테스트 — 네이버 증권 marketindex 파싱 · 괴리율 · 이론가 폴백 · 손익분기 패리티.

실행: python3 -m unittest tests.test_krx_price -v
"""
from __future__ import annotations

import datetime as dt
import sys
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

import collect_and_predict as cp  # noqa: E402
import gold_core as gc  # noqa: E402
from db import Store  # noqa: E402

# 실제 라이브 응답(2026-12-23 08:47 KST) 구조를 그대로 옮긴 샘플
NAVER_QUOTE_SAMPLE = {
    "categoryType": "metals",
    "reutersCode": "M04020000",
    "symbolCode": "M04020000",
    "name": "국내 금",
    "unit": "원/g",
    "localTradedAt": "2026-12-23T00:00:00+09:00",
    "closePrice": "155,900",
    "fluctuations": "0",
    "fluctuationsRatio": "0.00",
    "marketStatus": "PREOPEN",
    "marketIndexTotalInfos": [
        {"code": "lastClosePrice", "key": "전일", "value": "155,900"},
        {"code": "openPrice", "key": "시가", "value": "155,900"},
    ],
}

NAVER_PRICES_SAMPLE = [
    {"localTradedAt": "2026-12-23T00:00:00+09:00", "closePrice": "155,900", "openPrice": "0"},
    {"localTradedAt": "2026-12-22T00:00:00+09:00", "closePrice": "155,900", "openPrice": "0"},
    {"localTradedAt": "2026-12-21T00:00:00+09:00", "closePrice": "157,520", "openPrice": "0"},
]


def make_store() -> Store:
    store = Store(local_path=":memory:")
    for name in ("0001_init.sql", "0002_qa_hardening.sql", "0003_krx_price.sql"):
        store.conn.executescript((ROOT / "db/migrations" / name).read_text(encoding="utf-8"))
    store.conn.commit()
    return store


class TestKrxParsing(unittest.TestCase):
    def test_parse_krw_int(self):
        self.assertEqual(cp._parse_krw_int("155,900"), 155900)
        self.assertEqual(cp._parse_krw_int(" 157,520 "), 157520)
        self.assertEqual(cp._parse_krw_int(155900), 155900)
        self.assertEqual(cp._parse_krw_int("0"), 0)
        self.assertIsNone(cp._parse_krw_int(""))
        self.assertIsNone(cp._parse_krw_int(None))
        self.assertIsNone(cp._parse_krw_int("abc"))
        self.assertIsNone(cp._parse_krw_int(True))

    def test_fetch_krx_gold_quote_parses_live_shape(self):
        with mock.patch.object(cp, "curl_json", return_value=NAVER_QUOTE_SAMPLE) as m:
            q = cp.fetch_krx_gold_quote()
        self.assertEqual(q["price"], 155900)
        self.assertEqual(q["prev_close"], 155900)
        self.assertEqual(q["market_status"], "PREOPEN")
        self.assertEqual(q["traded_at"], "2026-12-23T00:00:00+09:00")
        self.assertEqual(q["unit"], "원/g")
        self.assertIn("api.stock.naver.com/marketindex/metals/M04020000", m.call_args[0][0])

    def test_fetch_krx_gold_quote_bad_payload_returns_none(self):
        with mock.patch.object(cp, "curl_json", return_value={"closePrice": "", "marketStatus": "OPEN"}):
            self.assertIsNone(cp.fetch_krx_gold_quote())
        with mock.patch.object(cp, "curl_json", side_effect=RuntimeError("down")):
            self.assertIsNone(cp.fetch_krx_gold_quote())

    def test_fetch_krx_gold_daily_paginates_and_dedupes(self):
        pages = {
            1: [{"localTradedAt": "2026-12-23T00:00:00+09:00", "closePrice": "155,900"},
                {"localTradedAt": "2026-12-22T00:00:00+09:00", "closePrice": "155,900"},
                {"localTradedAt": "2026-12-21T00:00:00+09:00", "closePrice": "157,520"},
                {"localTradedAt": "bad-date", "closePrice": "1"},
                {"localTradedAt": "2026-12-18T00:00:00+09:00", "closePrice": "0"}],
        }
        with mock.patch.object(cp, "curl_json", side_effect=lambda url, **kw: pages.get(1, [])) as m:
            out = cp.fetch_krx_gold_daily(max_pages=1)
        self.assertEqual(out, {"2026-12-23": 155900, "2026-12-22": 155900, "2026-12-21": 157520})
        self.assertIn("page=1&pageSize=60", m.call_args[0][0])

    def test_fetch_krx_gold_daily_handles_failure(self):
        with mock.patch.object(cp, "curl_json", side_effect=RuntimeError("down")):
            self.assertEqual(cp.fetch_krx_gold_daily(max_pages=3), {})


class TestBuildDailyRowsKrx(unittest.TestCase):
    def _yahoo(self, dates):
        def series(v):
            return {dt.date.fromisoformat(d): v for d in dates}
        data = {"gold_usd": series(3600.0), "usdkrw": series(1338.0), "dxy": series(104.0),
                "us10y": series(4.2), "vix": series(16.0)}
        # fetch_yahoo_daily 는 심볼명(GC=F 등)으로 호출된다 — 심볼 키로 반환
        return {cp.YAHOO_SYMBOLS[k]: data[k] for k in cp.YAHOO_SYMBOLS}

    def test_krx_is_main_price_with_theory_and_premium(self):
        dates = ["2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18", "2026-12-21", "2026-12-22"]
        krx_daily = {"2026-12-15": 160090, "2026-12-16": 160300, "2026-12-17": 160000,
                     "2026-12-18": 159270, "2026-12-21": 157520, "2026-12-22": 155900}
        yahoo = self._yahoo(dates)
        with mock.patch.object(cp, "fetch_yahoo_daily", side_effect=lambda sym, rng="2y": yahoo[sym]), \
             mock.patch.object(cp, "fetch_krx_gold_daily", return_value=krx_daily):
            rows = cp.build_daily_rows()
        self.assertEqual(len(rows), 6)
        last = rows[-1]
        theory = gc.theory_price_krw(3600.0, 1338.0)
        self.assertEqual(last["trade_date"], "2026-12-22")
        self.assertEqual(last["gold_krw"], 155900)            # 메인 = KRX 실제 체결가
        self.assertEqual(last["gold_krw_krx"], 155900)
        self.assertEqual(last["gold_krw_theory"], theory)     # 이론 환산가 보존
        self.assertEqual(last["price_source"], "krx")
        self.assertAlmostEqual(last["premium_pct"], round(gc.premium_pct(155900, theory), 4), places=6)
        # 지표는 KRX 메인 시리즈로 계산된다 (momo5 = 155900 / 160000 - 1)
        self.assertAlmostEqual(last["mom5_pct"], round((155900 / rows[0]["gold_krw"] - 1) * 100, 4), places=4)

    def test_missing_krx_day_falls_back_to_theory(self):
        dates = ["2026-12-21", "2026-12-22"]
        yahoo = self._yahoo(dates)
        with mock.patch.object(cp, "fetch_yahoo_daily", side_effect=lambda sym, rng="2y": yahoo[sym]), \
             mock.patch.object(cp, "fetch_krx_gold_daily", return_value={"2026-12-21": 157520}):
            rows = cp.build_daily_rows()
        theory = gc.theory_price_krw(3600.0, 1338.0)
        self.assertEqual(rows[0]["gold_krw"], 157520)
        self.assertEqual(rows[0]["price_source"], "krx")
        self.assertEqual(rows[1]["gold_krw"], theory)
        self.assertEqual(rows[1]["gold_krw_theory"], theory)
        self.assertIsNone(rows[1]["gold_krw_krx"])
        self.assertIsNone(rows[1]["premium_pct"])
        self.assertEqual(rows[1]["price_source"], "theoretical")

    def test_krx_total_failure_falls_back_to_theory_for_every_row(self):
        dates = ["2026-12-21", "2026-12-22"]
        yahoo = self._yahoo(dates)
        with mock.patch.object(cp, "fetch_yahoo_daily", side_effect=lambda sym, rng="2y": yahoo[sym]), \
             mock.patch.object(cp, "fetch_krx_gold_daily", return_value={}):
            rows = cp.build_daily_rows()
        theory = gc.theory_price_krw(3600.0, 1338.0)
        self.assertTrue(all(r["gold_krw"] == theory and r["price_source"] == "theoretical" for r in rows))


class TestLiveQuote(unittest.TestCase):
    def _yahoo_intraday(self, sym):
        return {"GC=F": {"symbol": "GC=F", "price": 3618.1, "ts": 1797982590},
                "KRW=X": {"symbol": "KRW=X", "price": 1336.83, "ts": 1797982590}}[sym]

    def test_krx_live_takes_priority_with_premium(self):
        with mock.patch.object(cp, "fetch_intraday_last", side_effect=self._yahoo_intraday), \
             mock.patch.object(cp, "fetch_krx_gold_quote", return_value={
                 "price": 155900, "market_status": "OPEN", "traded_at": "2026-12-23T09:30:00+09:00"}):
            live = cp.fetch_live_quote()
        theory = gc.theory_price_krw(3618.1, 1336.83)
        self.assertEqual(live["price"], 155900)
        self.assertEqual(live["krx_price"], 155900)
        self.assertEqual(live["theory_price"], theory)
        self.assertEqual(live["premium_krw"], 155900 - theory)
        self.assertAlmostEqual(live["premium_pct"], round(gc.premium_pct(155900, theory), 4), places=6)
        self.assertEqual(live["source"], "krx_live")
        self.assertFalse(live["is_fallback"])
        self.assertEqual(live["source_label"], "KRX 금시장 실시간 체결가")

    def test_preopen_label_is_previous_close(self):
        with mock.patch.object(cp, "fetch_intraday_last", side_effect=self._yahoo_intraday), \
             mock.patch.object(cp, "fetch_krx_gold_quote", return_value={
                 "price": 155900, "market_status": "PREOPEN", "traded_at": "2026-12-23T00:00:00+09:00"}):
            live = cp.fetch_live_quote()
        self.assertEqual(live["source_label"], "KRX 전일 종가 (실제 체결가)")

    def test_krx_failure_falls_back_to_yahoo_theory_live(self):
        with mock.patch.object(cp, "fetch_intraday_last", side_effect=self._yahoo_intraday), \
             mock.patch.object(cp, "fetch_krx_gold_quote", return_value=None):
            live = cp.fetch_live_quote()
        theory = gc.theory_price_krw(3618.1, 1336.83)
        self.assertEqual(live["price"], theory)
        self.assertIsNone(live["krx_price"])
        self.assertEqual(live["source"], "theoretical_live")
        self.assertTrue(live["is_fallback"])
        self.assertIn("이론가 대체 표시", live["source_label"])

    def test_both_live_sources_down_falls_back_to_daily_row(self):
        store = make_store()
        store.execute(
            "INSERT INTO daily_prices (trade_date, gold_usd, usdkrw, gold_krw, gold_krw_krx, gold_krw_theory, premium_pct, price_source, is_trading_day, updated_at) "
            "VALUES ('2026-12-22', 3618.1, 1336.83, 155900, 155900, 155510, 0.2508, 'krx', 1, '2026-12-22T16:00:00+09:00')")
        try:
            with mock.patch.object(cp, "fetch_intraday_last", return_value=None), \
                 mock.patch.object(cp, "fetch_krx_gold_quote", return_value=None):
                live = cp.fetch_live_quote(store)
            self.assertEqual(live["price"], 155900)
            self.assertEqual(live["krx_price"], 155900)
            self.assertEqual(live["theory_price"], 155510)
            self.assertEqual(live["source"], "krx_close_fallback")
            self.assertFalse(live["is_fallback"])
            self.assertIn("KRX 종가", live["source_label"])
            # KRX 데이터가 전혀 없는 마지막 일봉이면 이론가 대체 표시
            store.execute("UPDATE daily_prices SET gold_krw=155510, gold_krw_krx=NULL, premium_pct=NULL, price_source='theoretical' WHERE trade_date='2026-12-22'")
            with mock.patch.object(cp, "fetch_intraday_last", return_value=None), \
                 mock.patch.object(cp, "fetch_krx_gold_quote", return_value=None):
                live2 = cp.fetch_live_quote(store)
            self.assertEqual(live2["price"], 155510)
            self.assertTrue(live2["is_fallback"])
            self.assertIn("이론가 대체 표시", live2["source_label"])
        finally:
            store.close()

    def test_save_latest_quote_persists_krx_columns(self):
        store = make_store()
        try:
            cp.save_latest_quote(store, 155900, 3618.1, 1336.83, "2026-12-23T08:30:00+09:00",
                                 "premarket", "KRX 전일 종가 (실제 체결가)",
                                 krx_price=155900, theory_price=155510, premium_pct=0.2508,
                                 krx_traded_at="2026-12-23T00:00:00+09:00")
            row = store.query("SELECT * FROM latest_quote WHERE id = 1")[0]
            self.assertEqual(row["price_krw"], 155900)
            self.assertEqual(row["krx_price"], 155900)
            self.assertEqual(row["theory_price"], 155510)
            self.assertAlmostEqual(row["premium_pct"], 0.2508, places=6)
            self.assertEqual(row["krx_traded_at"], "2026-12-23T00:00:00+09:00")
            self.assertEqual(row["source"], "premarket")
        finally:
            store.close()


class TestBreakEvenOnKrxPrice(unittest.TestCase):
    def test_break_even_on_155900(self):
        # 데스크·수동 체험·계좌 설정·engine.js 공통 정답
        be = gc.round_trip_break_even(155900, 0.05, True, 10)
        self.assertEqual(be["buy_fill"], 155980)
        self.assertEqual(be["cost_1g"], 156323)
        self.assertEqual(be["break_even_ref"], 156750)
        self.assertEqual(be["rise_pct"], 0.55)

    def test_premium_pct_rounding(self):
        theory = gc.theory_price_krw(3618.1, 1336.83)
        self.assertEqual(theory, 155510)
        self.assertAlmostEqual(round(gc.premium_pct(155900, theory), 4), 0.2508, places=4)


if __name__ == "__main__":
    unittest.main()
