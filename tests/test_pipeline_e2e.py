"""gold-signal-desk 파이프라인 4단계 엔드투엔드 시뮬레이션 (인메모리 SQLite).

실제 D1 대신 :memory: SQLite 에 마이그레이션(0001+0002)을 적용하고,
`scripts/collect_and_predict.py` 의 cmd_premarket → cmd_open_check → cmd_trade → cmd_settle 을
2026-12-14 ~ 2026-12-30 의 실제 KRX 달력(주말 + 12/25 크리스마스 휴장 포함)으로 연속 실행한다.

시나리오에 포함된 것:
  - 12/25(금) KRX 휴장일 + 주말 → 4단계 모두 holiday 스킵
  - 09:40 과열(±2.0%) → 15:10 진정(+0.13%) → 체결 허용 (allowed_recovered)
  - 09:40 정상 → 15:10 급변(+1.53%, -1.62%, -2.0%) → 신규 매수 보류 (blocked_overheat)
  - 급락으로 서킷브레이커 정지(CIRCUIT) → 수동 재개(새 기준선) → 정상 재개
  - momentum_dca 손절 → 3거래일 쿨다운 → 해제 후 재진입
  - ai_signal · fee_guard 손실 매도 2회 연속 → 쿨다운(3거래일) 발동
  - 같은 날 중복 실행(idempotency) / 순서 역전 / 일부 소스(시세·뉴스) 실패 안전 처리

실행: python3 -m unittest tests.test_pipeline_e2e -v  (또는 discover)
"""
from __future__ import annotations

import datetime as dt
import json
import sys
import tempfile
import unittest
import urllib.error
import urllib.parse
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

import collect_and_predict as cp  # noqa: E402
import krx_calendar as krx  # noqa: E402
from db import Store  # noqa: E402

KST = cp.KST
FIRST = "2026-12-14"
LAST = "2026-12-30"

# 날짜별 (15:45 종가, 09:40 시세, 15:10 시세, 그날 일봉의 quant_score — 다음 거래일 신호의 근거)
#  quant_score +60 → 복합 +39(강력 매수) / -50 → 복합 -32.5(매도) / 0 → 관망
SERIES = {
    "2026-12-14": (150000, 150000, 150000, 60),   # T1 (전일 T0 신호 0 → 관망, buy_hold만 매수)
    "2026-12-15": (150200, 153000, 150200, 60),   # T2 09:40 과열(+2.0%) → 15:10 진정(+0.13%) → 매수
    "2026-12-16": (152500, 150400, 152500, -50),  # T3 09:40 정상 → 15:10 +1.53% 급변 → 보류
    "2026-12-17": (141800, 152300, 141800, 60),   # T4 급락 -7.0% → 서킷 정지(ai·fee) + DCA 손절·쿨다운
    "2026-12-18": (142300, 141900, 142300, -50),  # T5 재개(전날 종가 기준) · DCA 쿨다운 3→2 (중복 실행 검증)
    "2026-12-21": (140000, 142200, 140000, 60),   # T6 매도신호 → ai·fee 첫 손실 매도(연속 1) · DCA 2→1
    "2026-12-22": (140300, 140100, 140300, -50),  # T7 매수신호 → ai·fee 재매수(65g) · DCA 1→0
    "2026-12-23": (137500, 140200, 137500, 60),   # T8 매도신호 → ai·fee 두번째 손실 매도 → 연속손절 쿨다운 3
    "2026-12-24": (137900, 137600, 137900, 60),   # T9 ai·fee 쿨다운(3→2) · DCA 재진입 매수
    "2026-12-28": (138100, 138100, 138100, 0),    # T10(휴장 다음 거래일) 09:40 시세 소스 실패 → trade 는 재평가로 허용
    "2026-12-29": (139500, 138300, 139500, 60),   # T11 뉴스 소스 실패 → 뉴스 없이 정상 진행 · ai·fee 쿨다운(1→0)
    "2026-12-30": (139800, 139600, 139800, 0),    # T12 ai·fee 재진입 매수 · DCA 보유 유지
}


def kst_at(date_str: str, hh: int, mm: int) -> dt.datetime:
    y, m, d = (int(x) for x in date_str.split("-"))
    return dt.datetime(y, m, d, hh, mm, 0, tzinfo=KST)


def make_store(tmpdir: str) -> Store:
    store = Store(local_path=":memory:")
    store.conn.executescript((ROOT / "db/migrations/0001_init.sql").read_text(encoding="utf-8"))
    store.conn.executescript((ROOT / "db/migrations/0002_qa_hardening.sql").read_text(encoding="utf-8"))
    store.conn.executescript((ROOT / "db/migrations/0003_krx_price.sql").read_text(encoding="utf-8"))
    store.conn.executescript((ROOT / "db/migrations/0006_news_title_ko.sql").read_text(encoding="utf-8"))
    store.conn.executescript((ROOT / "db/migrations/0007_pipeline_cron_catchup.sql").read_text(encoding="utf-8"))
    store.conn.execute("DELETE FROM forward_accounts")
    store.conn.execute("DELETE FROM risk_rules")
    store.conn.commit()
    cp.ensure_forward_accounts(store, FIRST, now="2026-12-14T08:00:00+09:00")
    cp.ensure_risk_rules(store, now="2026-12-14T08:00:00+09:00")
    return store


class _FakeUrlopenResponse:
    """urlopen 모의 응답 — read()·컨텍스트 매니저 지원."""

    def __init__(self, payload):
        self._raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")

    def read(self):
        return self._raw

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def _query_value(url: str, name: str = "q") -> str:
    """요청 URL 의 쿼리 파라미터 값을 디코딩해 돌려준다(gtx·MyMemory 모의 응답용)."""
    return urllib.parse.parse_qs(urllib.parse.urlparse(url).query)[name][0]


def _gtx_translated_payload(q: str) -> list:
    """gtx 응답 형식([[[번역문, 원문, ...]]]) — 입력 줄 수와 같은 줄 수로 번역해 돌려준다."""
    lines = q.split("\n")
    translated = "\n".join(f"번역 {i + 1}: {line}" for i, line in enumerate(lines))
    return [[[translated, q, None, None, 10]], None, "en"]


def _news_item(i, title: str, **over) -> dict:
    item = {
        "url_hash": f"en-{i}", "title": title, "link": f"https://example.com/news/en-{i}",
        "source": "TestWire", "published_at": "2026-12-14T00:00:00+00:00", "query": "gold price forecast",
        "lang": "en", "summary": "", "sentiment_score": 0.0, "sentiment_label": "중립",
        "keywords": "[]", "collected_at": "2026-12-14T08:30:00+09:00",
    }
    item.update(over)
    return item


# 영문 3건 + 한국어 2건이 섞인 Google News RSS 모의 응답 (2026-12-14 발행)
_MIXED_RSS = (
    "<rss version='2.0'><channel><title>t</title>"
    "<item><title>Gold prices rise on weaker dollar - TestWire</title>"
    "<link>https://example.com/news/en-1</link><source>TestWire</source>"
    "<pubDate>Mon, 14 Dec 2026 00:00:00 GMT</pubDate></item>"
    "<item><title>금값 소폭 상승하며 횡보</title>"
    "<link>https://example.com/news/ko-1</link><source>연합</source>"
    "<pubDate>Mon, 14 Dec 2026 01:00:00 GMT</pubDate></item>"
    "<item><title>Fed holds rates steady as inflation cools - TestWire</title>"
    "<link>https://example.com/news/en-2</link><source>TestWire</source>"
    "<pubDate>Mon, 14 Dec 2026 02:00:00 GMT</pubDate></item>"
    "<item><title>국제 금 가격 전망과 달러 흐름</title>"
    "<link>https://example.com/news/ko-2</link><source>연합</source>"
    "<pubDate>Mon, 14 Dec 2026 03:00:00 GMT</pubDate></item>"
    "<item><title>Dollar index slips after jobs report - TestWire</title>"
    "<link>https://example.com/news/en-3</link><source>TestWire</source>"
    "<pubDate>Mon, 14 Dec 2026 04:00:00 GMT</pubDate></item>"
    "</channel></rss>"
).encode("utf-8")


class TestPipelineE2E(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self._orig = {
            "build_daily_rows": cp.build_daily_rows,
            "collect_news": cp.collect_news,
            "fetch_live_quote": cp.fetch_live_quote,
            "now_kst": cp.now_kst,
            "DATA_DIR": cp.DATA_DIR,
        }
        self.store = make_store(self.tmp.name)
        self.now = [kst_at(FIRST, 8, 30)]
        self.live = {"price": 0, "fail": False}
        self.news_fail = [False]

        cp.DATA_DIR = Path(self.tmp.name) / "data"
        cp.now_kst = lambda: self.now[0]
        cp.build_daily_rows = self._fake_build_daily_rows
        cp.collect_news = self._fake_collect_news
        cp.fetch_live_quote = self._fake_live_quote

    def tearDown(self):
        for k, v in self._orig.items():
            setattr(cp, k, v)
        self.store.close()
        self.tmp.cleanup()

    # ------------------------------------------------------------------ fake sources
    def _all_dates(self) -> list[str]:
        out = []
        d = dt.date(2026, 10, 1)
        while d <= dt.date.fromisoformat(LAST):
            ds = d.isoformat()
            if krx.is_trading_day(ds):
                out.append(ds)
            d += dt.timedelta(days=1)
        return out

    def _row(self, ds: str) -> dict:
        close = SERIES[ds][0] if ds in SERIES else 150000
        score = SERIES[ds][3] if ds in SERIES else 0
        return {
            "trade_date": ds, "gold_usd": 3600.0, "usdkrw": 1338.0, "dxy": 104.0,
            "us10y": 4.2, "vix": 16.0, "gold_krw": close, "gold_krw_krx": None, "gold_krw_theory": close,
            "premium_pct": None, "price_source": "theoretical",
            "mom5_pct": 0.5, "mom20_pct": 1.0, "fx10_pct": 0.1, "dxy10_pct": -0.1,
            "us10y_bp": -1.0, "vol20_pct": 3.0, "quant_score": score, "is_trading_day": 1,
        }

    def _fake_build_daily_rows(self):
        today = self.now[0].date().isoformat()
        return [self._row(ds) for ds in self._all_dates() if ds < today]

    def _fake_collect_news(self):
        if self.news_fail[0]:
            raise RuntimeError("뉴스 RSS 소스 응답 없음 (테스트)")
        return [{
            "url_hash": "e2e-news-1", "title": "Gold holds steady ahead of data",
            "link": "https://example.com/news/1", "source": "TestWire",
            "published_at": self.now[0].astimezone(dt.timezone.utc).isoformat(timespec="seconds"),
            "query": "gold", "lang": "en", "summary": "테스트",
            "sentiment_score": 0.0, "sentiment_label": "중립", "keywords": "[]",
            "collected_at": cp.now_iso(),
        }]

    def _fake_live_quote(self, store=None):
        if self.live["fail"]:
            raise RuntimeError("실시간 시세 소스 응답 없음 (테스트)")
        return {
            "price": int(self.live["price"]), "gold_usd": 3600.0, "usdkrw": 1338.0,
            "quote_time": self.now[0].isoformat(timespec="seconds"),
            "quote_hm": self.now[0].strftime("%H:%M"),
            "source": "theoretical_live", "source_label": "이론 환산가 (테스트)",
            "fetched_at": self.now[0].isoformat(timespec="seconds"),
        }

    def _resume(self, sid: str, price: int, when: dt.datetime) -> None:
        """risk.js 의 resume 과 동일한 SQL (정지 봇에만 적용, 새 기준선 = 현재 자산)."""
        row = self.store.query("SELECT * FROM forward_accounts WHERE strategy_id = ?", (sid,))[0]
        self.assertEqual(int(row["paused"]), 1, f"{sid} 는 정지 상태여야 재개할 수 있다")
        equity = float(row["cash_krw"]) + float(row["grams"]) * price
        ts = when.isoformat(timespec="seconds")
        self.store.execute(
            """UPDATE forward_accounts SET paused=0, pause_code=NULL, pause_reason=NULL, paused_at=NULL,
                 cooldown_days_left=0, consecutive_stops=0, defensive=0, status='NORMAL',
                 risk_baseline_equity=?, peak_equity=?, resumed_at=?, updated_at=?
               WHERE strategy_id=? AND paused=1""",
            (equity, equity, ts, ts, sid),
        )
        self.store.execute(
            """INSERT INTO risk_events (strategy_id, event_at, trade_date, event_type, code, message, details_json)
               VALUES (?, ?, NULL, 'RESUME', 'RESUME', ?, ?)""",
            (sid, ts, f"자동매매 재개 — 현재 자산 {round(equity):,}원을 새 기준선으로 설정", "{}"),
        )

    def _acct(self, sid: str) -> dict:
        return self.store.query("SELECT * FROM forward_accounts WHERE strategy_id = ?", (sid,))[0]

    def _trades(self, sid: str | None = None) -> list[dict]:
        if sid:
            return self.store.query("SELECT * FROM forward_trades WHERE strategy_id = ? ORDER BY id", (sid,))
        return self.store.query("SELECT * FROM forward_trades ORDER BY id")

    def _run_premarket(self, date: str) -> dict:
        self.now[0] = kst_at(date, 8, 30)
        self.live["price"] = SERIES[date][0]
        return cp.cmd_premarket(self.store, date)

    def _run_open_check(self, date: str, price: int | None = None) -> dict:
        self.now[0] = kst_at(date, 9, 40)
        self.live["price"] = SERIES[date][1] if price is None else price
        return cp.cmd_open_check(self.store, date)

    def _run_trade(self, date: str, price: int | None = None) -> dict:
        self.now[0] = kst_at(date, 15, 10)
        self.live["price"] = SERIES[date][2] if price is None else price
        return cp.cmd_trade(self.store, date)

    def _run_settle(self, date: str) -> dict:
        self.now[0] = kst_at(date, 15, 45)
        self.live["price"] = SERIES[date][0]
        return cp.cmd_settle(self.store, date)

    # ------------------------------------------------------------------ main scenario
    def test_full_pipeline_12_trading_days_with_holiday_and_failures(self):
        order = [d for d in self._all_dates() if d >= FIRST]
        self.assertEqual(order, [d for d in order if krx.is_trading_day(d)])
        self.assertIn("2026-12-25", [
            (dt.date(2026, 12, 24) + dt.timedelta(days=k)).isoformat() for k in range(2)
        ])
        self.assertNotIn("2026-12-25", order)          # 휴장일은 거래일 목록에서 빠짐
        self.assertEqual(len(order), 12)

        trade_summaries: dict[str, dict] = {}
        open_summaries: dict[str, dict] = {}
        holiday_seen: set[str] = set()

        d = dt.date(2026, 12, 14)
        while d <= dt.date.fromisoformat(LAST):
            ds = d.isoformat()
            if krx.closure_reason(ds) is not None:
                # 주말·휴장일: 4단계 모두 holiday 스킵, 계좌·체결 변동 없음
                for job, fn in (("premarket", cp.cmd_premarket), ("open_check", cp.cmd_open_check),
                                ("trade", cp.cmd_trade), ("settle", cp.cmd_settle)):
                    self.now[0] = kst_at(FIRST, 8, 30)
                    out = fn(self.store, ds)
                    self.assertEqual(out.get("status"), "holiday", f"{ds} {job}: {out}")
                holiday_seen.add(ds)
                d += dt.timedelta(days=1)
                continue

            if ds == "2026-12-14":
                # --- 순서 역전: 예측·체크·체결이 없을 때 settle/open_check/trade 를 먼저 호출해도 안전 ---
                self.now[0] = kst_at(ds, 15, 45); self.live["price"] = SERIES[ds][0]
                s0 = cp.cmd_settle(self.store, ds)
                self.assertNotIn("error", s0)
                self.assertIsNone(s0["evaluation"])            # 예측 없음 → 평가 스킵
                oc0 = cp.cmd_open_check(self.store, ds)         # 시세는 있으나 예측 전 → no_prediction 기록
                self.assertEqual(oc0["status"], "no_prediction")
                t0 = cp.cmd_trade(self.store, ds)
                self.assertEqual(t0["status"], "skipped_no_prediction")
                self.assertEqual(self._trades(), [])
                # 이제 정상 순서: premarket → open_check(재실행 허용) → trade → settle
                pm = self._run_premarket(ds)
                self.assertIn("signal", pm)
                pred = self.store.query("SELECT * FROM forward_predictions WHERE predict_date = ?", (ds,))[0]
                self.assertEqual(pred["signal"], "hold")       # T0 quant_score 0 → 관망
                oc = self._run_open_check(ds)
                self.assertEqual(oc["status"], "normal")        # no_prediction → 재실행으로 normal 덮어씀
                oc_row = self.store.query("SELECT status FROM forward_open_checks WHERE trade_date = ?", (ds,))[0]
                self.assertEqual(oc_row["status"], "normal")
                tr = self._run_trade(ds)
                self.assertNotIn("error", tr)
                self.assertEqual([a["strategy"] for a in tr["actions"]], ["buy_hold"])  # 기준선만 첫날 매수
                st = self._run_settle(ds)
                self.assertIn("snapshots", st)
                self.assertEqual(st["evaluation"]["hit"], True)  # 관망 + 0.00% 변동 → 적중
                open_summaries[ds] = oc
                trade_summaries[ds] = tr

            elif ds == "2026-12-15":
                pm = self._run_premarket(ds)
                self.assertIn("signal", pm)
                # 중복 실행(idempotency): premarket 재실행 — 예측 1건 유지
                pm2 = self._run_premarket(ds)
                self.assertIn("signal", pm2)
                self.assertEqual(self.store.query("SELECT COUNT(*) AS n FROM forward_predictions WHERE predict_date = ?", (ds,))[0]["n"], 1)
                oc = self._run_open_check(ds)                  # 09:40 +2.0% → overheated
                self.assertEqual(oc["status"], "overheated")
                oc2 = self._run_open_check(ds)                 # 중복: already_checked
                self.assertEqual(oc2["status"], "already_checked")
                tr = self._run_trade(ds)                       # 15:10 +0.13% → 진정 → 허용
                self.assertEqual(tr["guard"]["action"], "allowed_recovered")
                self.assertEqual(tr["guard"]["open_check_status"], "overheated")
                actions = {a["strategy"]: a for a in tr["actions"]}
                self.assertEqual(set(actions), {"ai_signal", "fee_guard", "momentum_dca"})
                self.assertTrue(all(a["side"] == "buy" for a in actions.values()))
                st = self._run_settle(ds)
                self.assertIn("snapshots", st)
                # 중복 settle: 동일 스냅샷·평가 1회 유지
                snap_before = self.store.query("SELECT strategy_id, equity_krw, grams, price_krw FROM forward_daily_snapshots WHERE trade_date = ? ORDER BY strategy_id", (ds,))
                eval_before = self.store.query("SELECT evaluated_at, hit FROM forward_predictions WHERE predict_date = ?", (ds,))[0]
                st2 = self._run_settle(ds)
                self.assertIn("snapshots", st2)
                self.assertIsNone(st2["evaluation"])           # 이미 평가됨 → 재평가 안 함
                snap_after = self.store.query("SELECT strategy_id, equity_krw, grams, price_krw FROM forward_daily_snapshots WHERE trade_date = ? ORDER BY strategy_id", (ds,))
                self.assertEqual([dict(x) for x in snap_before], [dict(x) for x in snap_after])
                self.assertEqual(dict(eval_before), dict(self.store.query("SELECT evaluated_at, hit FROM forward_predictions WHERE predict_date = ?", (ds,))[0]))
                open_summaries[ds] = oc
                trade_summaries[ds] = tr

            elif ds == "2026-12-16":
                self._run_premarket(ds)
                oc = self._run_open_check(ds)                  # 09:40 정상(+0.13%)
                self.assertEqual(oc["status"], "normal")
                tr = self._run_trade(ds)                       # 15:10 +1.53% 급변 → blocked_overheat
                self.assertEqual(tr["guard"]["action"], "blocked_overheat")
                self.assertEqual(tr["actions"], [])
                self._run_settle(ds)
                open_summaries[ds] = oc
                trade_summaries[ds] = tr

            elif ds == "2026-12-17":
                self._run_premarket(ds)
                oc = self._run_open_check(ds)
                self.assertEqual(oc["status"], "normal")
                tr = self._run_trade(ds)                       # -7% 급락
                self.assertEqual(tr["guard"]["action"], "blocked_overheat")
                actions = {a["strategy"]: a for a in tr["actions"]}
                self.assertEqual(set(actions), {"momentum_dca"})   # ai·fee 는 서킷 정지로 매매 없음
                self.assertEqual(actions["momentum_dca"]["side"], "sell")
                self.assertLess(actions["momentum_dca"]["realized"], 0)
                ai, fg, dca = self._acct("ai_signal"), self._acct("fee_guard"), self._acct("momentum_dca")
                self.assertEqual(int(ai["paused"]), 1)
                self.assertEqual(int(fg["paused"]), 1)
                self.assertTrue(str(ai["pause_code"]).startswith("CIRCUIT"))
                self.assertEqual(int(ai["cooldown_days_left"]), 0)
                self.assertEqual(int(dca["paused"]), 0)
                self.assertEqual(int(dca["cooldown_days_left"]), 3)   # 손절 → 새 쿨다운 3거래일(오늘 차감 없음)
                self.assertEqual(int(dca["consecutive_stops"]), 1)
                self.assertEqual(dca["status"], "COOLDOWN")
                self._run_settle(ds)
                trade_summaries[ds] = tr

            elif ds == "2026-12-18":
                # 정지된 ai_signal · fee_guard 를 장전 전에 재개(새 기준선 = 전날 종가 141,800 기준 현재 자산)
                self._resume("ai_signal", SERIES["2026-12-17"][0], kst_at(ds, 8, 0))
                self._resume("fee_guard", SERIES["2026-12-17"][0], kst_at(ds, 8, 0))
                for sid in ("ai_signal", "fee_guard"):
                    a = self._acct(sid)
                    self.assertEqual(int(a["paused"]), 0)
                    self.assertEqual(a["status"], "NORMAL")
                    self.assertGreater(float(a["risk_baseline_equity"]), 0)
                    self.assertEqual(float(a["risk_baseline_equity"]), float(a["peak_equity"]))
                self._run_premarket(ds)
                oc = self._run_open_check(ds)
                self.assertEqual(oc["status"], "normal")
                tr = self._run_trade(ds)
                self.assertEqual(tr["guard"]["action"], "allowed")
                self.assertEqual(tr["actions"], [])            # 재개 직후 매수신호지만 이미 보유 중 → 관망
                # 재개 첫날 새 기준선 대비 손익이 0 근처라 방어·서킷 재발동 없음
                self.assertEqual(int(self._acct("ai_signal")["paused"]), 0)
                dca_cd_before = int(self._acct("momentum_dca")["cooldown_days_left"])
                self.assertEqual(dca_cd_before, 2)             # 3 → 2 (하루 차감)
                n_trades = len(self._trades())
                # 중복 실행(idempotency): 같은 날 trade 재실행 → 체결·쿨다운 차감 없음
                tr2 = self._run_trade(ds)
                self.assertNotIn("error", tr2)
                self.assertEqual(tr2["actions"], [])
                self.assertEqual(len(self._trades()), n_trades)
                self.assertEqual(int(self._acct("momentum_dca")["cooldown_days_left"]), dca_cd_before)
                self.assertEqual(int(self._acct("ai_signal")["cooldown_days_left"]), 0)
                st = self._run_settle(ds)
                self.assertIn("snapshots", st)
                ai_after = self._acct("ai_signal")
                fg_after = self._acct("fee_guard")
                for a in (ai_after, fg_after):
                    eq_now = float(a["cash_krw"]) + float(a["grams"]) * SERIES[ds][0]
                    self.assertGreater(eq_now / float(a["risk_baseline_equity"]) - 1, -0.03)  # 새 기준선 대비 방어모드 미진입
                self.assertEqual(int(ai_after["defensive"]), 0)
                self.assertEqual(int(fg_after["defensive"]), 0)
                open_summaries[ds] = oc
                trade_summaries[ds] = tr

            elif ds == "2026-12-21":
                self._run_premarket(ds)
                oc = self._run_open_check(ds)
                self.assertEqual(oc["status"], "normal")
                tr = self._run_trade(ds)                       # 15:10 -1.62% (급변 보류) · 매도신호
                self.assertEqual(tr["guard"]["action"], "blocked_overheat")
                actions = {a["strategy"]: a for a in tr["actions"]}
                self.assertEqual(set(actions), {"ai_signal", "fee_guard"})   # 보유 중 + 매도신호 → 매도 허용
                self.assertTrue(all(a["side"] == "sell" and a["realized"] < 0 for a in actions.values()))
                for sid in ("ai_signal", "fee_guard"):
                    a = self._acct(sid)
                    self.assertEqual(int(a["consecutive_stops"]), 1)      # 첫 손실 매도 → 연속 1, 쿨다운 없음
                    self.assertEqual(int(a["cooldown_days_left"]), 0)
                self.assertEqual(int(self._acct("momentum_dca")["cooldown_days_left"]), 1)
                self._run_settle(ds)
                trade_summaries[ds] = tr

            elif ds == "2026-12-22":
                self._run_premarket(ds)
                oc = self._run_open_check(ds)
                self.assertEqual(oc["status"], "normal")
                tr = self._run_trade(ds)                       # 매수신호 → ai·fee 재매수
                self.assertEqual(tr["guard"]["action"], "allowed")
                actions = {a["strategy"]: a for a in tr["actions"]}
                self.assertEqual(set(actions), {"ai_signal", "fee_guard"})
                self.assertTrue(all(a["side"] == "buy" and a["grams"] > 0 for a in actions.values()))
                self.assertEqual(int(self._acct("momentum_dca")["cooldown_days_left"]), 0)  # 쿨다운 해제
                self.assertEqual(self.store.query("SELECT 1 AS x FROM forward_trades WHERE strategy_id='momentum_dca' AND trade_date=?", (ds,)), [])
                self._run_settle(ds)
                trade_summaries[ds] = tr

            elif ds == "2026-12-23":
                self._run_premarket(ds)
                oc = self._run_open_check(ds)
                self.assertEqual(oc["status"], "normal")
                tr = self._run_trade(ds)                       # -2.0% 급변 보류 · 두번째 손실 매도
                self.assertEqual(tr["guard"]["action"], "blocked_overheat")
                actions = {a["strategy"]: a for a in tr["actions"]}
                self.assertEqual(set(actions), {"ai_signal", "fee_guard"})
                self.assertTrue(all(a["side"] == "sell" and a["realized"] < 0 for a in actions.values()))
                for sid in ("ai_signal", "fee_guard"):
                    a = self._acct(sid)
                    self.assertEqual(int(a["cooldown_days_left"]), 3)      # 연속 2회 손절 → 새 쿨다운 3거래일
                    self.assertEqual(int(a["consecutive_stops"]), 0)       # 카운터 리셋
                    self.assertEqual(a["status"], "COOLDOWN")
                dca = self._acct("momentum_dca")
                self.assertEqual(int(dca["cooldown_days_left"]), 0)        # DCA 는 쿨다운 해제 상태(매도신호 → 매수 없음)
                self._run_settle(ds)
                self.assertIn("CONSECUTIVE_STOPS", [e["code"] for e in self.store.query("SELECT code FROM risk_events WHERE strategy_id='ai_signal' AND trade_date=?", (ds,))])
                trade_summaries[ds] = tr

            elif ds == "2026-12-24":
                self._run_premarket(ds)
                oc = self._run_open_check(ds)
                self.assertEqual(oc["status"], "normal")
                tr = self._run_trade(ds)
                self.assertEqual(tr["guard"]["action"], "allowed")
                actions = {a["strategy"]: a for a in tr["actions"]}
                self.assertEqual(set(actions), {"momentum_dca"})           # ai·fee 는 쿨다운 중(매수 차단)
                self.assertEqual(actions["momentum_dca"]["side"], "buy")
                for sid in ("ai_signal", "fee_guard"):
                    a = self._acct(sid)
                    self.assertEqual(int(a["cooldown_days_left"]), 2)      # 3 → 2
                self._run_settle(ds)
                trade_summaries[ds] = tr

            elif ds == "2026-12-28":
                self._run_premarket(ds)
                # 일부 소스 실패: 09:40 시세 조회 실패 → 상태 error 로그, open_checks 무변경
                self.live["fail"] = True
                oc = self._run_open_check(ds)
                self.live["fail"] = False
                self.assertEqual(oc["status"], "error")
                self.assertIn("시세 조회 실패", oc["error"])
                self.assertEqual(self.store.query("SELECT 1 AS x FROM forward_open_checks WHERE trade_date = ?", (ds,)), [])
                tr = self._run_trade(ds)                       # 가드: open_check 없음 → 15:10 ±1.5% 이내 재평가로 허용
                self.assertNotIn("error", tr)
                self.assertEqual(tr["guard"]["action"], "allowed_no_open_check")
                self.assertEqual(tr["actions"], [])            # ai·fee 쿨다운 2→1, DCA 보유 유지
                for sid in ("ai_signal", "fee_guard"):
                    self.assertEqual(int(self._acct(sid)["cooldown_days_left"]), 1)
                self._run_settle(ds)
                trade_summaries[ds] = tr

            elif ds == "2026-12-29":
                # 일부 소스 실패: 뉴스 RSS 실패 → 뉴스 없이(premarket 정상) 신호 0.0
                self.news_fail[0] = True
                pm = self._run_premarket(ds)
                self.news_fail[0] = False
                self.assertIn("signal", pm)
                pred = self.store.query("SELECT composite_score, news_score FROM forward_predictions WHERE predict_date = ?", (ds,))[0]
                self.assertEqual(float(pred["news_score"]), 0.0)
                self.assertEqual(float(pred["composite_score"]), 0.0)       # quant 0 → 관망
                oc = self._run_open_check(ds)
                self.assertEqual(oc["status"], "normal")
                tr = self._run_trade(ds)
                self.assertEqual(tr["guard"]["action"], "allowed")
                self.assertEqual(tr["actions"], [])
                for sid in ("ai_signal", "fee_guard"):
                    self.assertEqual(int(self._acct(sid)["cooldown_days_left"]), 0)  # 1 → 0 (쿨다운 종료)
                self._run_settle(ds)
                trade_summaries[ds] = tr

            elif ds == "2026-12-30":
                self._run_premarket(ds)
                oc = self._run_open_check(ds)
                self.assertEqual(oc["status"], "normal")
                # 일부 소스 실패: 15:10 시세 실패 → 계좌·체결 무변경, error 기록
                before_accounts = {sid: dict(self._acct(sid)) for sid in ("buy_hold", "ai_signal", "fee_guard", "momentum_dca")}
                self.live["fail"] = True
                tr_err = self._run_trade(ds)
                self.live["fail"] = False
                self.assertEqual(tr_err["status"], "error")
                self.assertIn("시세 조회 실패", tr_err["error"])
                self.assertEqual(self.store.query("SELECT 1 AS x FROM forward_trades WHERE trade_date = ?", (ds,)), [])
                self.assertEqual(self._trades(sid=None)[-1]["trade_date"] != ds, True)
                self.assertEqual(before_accounts["ai_signal"]["cash_krw"], self._acct("ai_signal")["cash_krw"])
                tr = self._run_trade(ds)                       # 재시도 성공 → ai·fee 쿨다운 끝, 매수신호 재진입
                self.assertNotIn("error", tr)
                self.assertEqual(tr["guard"]["action"], "allowed")
                actions = {a["strategy"]: a for a in tr["actions"]}
                self.assertEqual(set(actions), {"ai_signal", "fee_guard"})
                self.assertTrue(all(a["side"] == "buy" for a in actions.values()))
                # 일부 소스 실패: 15:45 정산 시세 실패 → error, 스냅샷 없음 → 재시도 성공
                self.live["fail"] = True
                st_err = self._run_settle(ds)
                self.live["fail"] = False
                self.assertEqual(st_err["status"], "error")
                self.assertEqual(self.store.query("SELECT 1 AS x FROM forward_daily_snapshots WHERE trade_date = ?", (ds,)), [])
                st = self._run_settle(ds)
                self.assertIn("snapshots", st)
                self.assertEqual(len(st["snapshots"]), 4)
                trade_summaries[ds] = tr

            d += dt.timedelta(days=1)

        # ---------------- 최종 상태 검증 ----------------
        # 휴장일(12/25) + 주말 4일은 holiday 로그만 남고 거래일 수/스냅샷에서 빠짐
        for hd in ("2026-12-19", "2026-12-20", "2026-12-25", "2026-12-26", "2026-12-27"):
            self.assertIn(hd, holiday_seen)
            self.assertEqual(self.store.query("SELECT 1 AS x FROM forward_daily_snapshots WHERE trade_date = ?", (hd,)), [])
        h_runs = self.store.query("SELECT job, COUNT(*) AS n FROM pipeline_runs WHERE trade_date = '2026-12-25' AND status = 'holiday' GROUP BY job")
        self.assertEqual({r["job"] for r in h_runs}, {"premarket", "open_check", "trade", "settle"})

        # 거래일 스냅샷: 12거래일 × 4전략
        snap_days = [r["trade_date"] for r in self.store.query("SELECT DISTINCT trade_date FROM forward_daily_snapshots ORDER BY trade_date")]
        self.assertEqual(snap_days, order)
        self.assertEqual(self.store.query("SELECT COUNT(*) AS n FROM forward_daily_snapshots")[0]["n"], len(order) * 4)

        # 체결 이력: 설계한 그대로
        tr_cnt = {r["strategy_id"]: r["n"] for r in self.store.query("SELECT strategy_id, COUNT(*) AS n FROM forward_trades GROUP BY strategy_id")}
        self.assertEqual(tr_cnt, {"ai_signal": 5, "buy_hold": 1, "fee_guard": 5, "momentum_dca": 3})
        self.assertEqual([(t["trade_date"], t["side"]) for t in self._trades("momentum_dca")],
                         [("2026-12-15", "buy"), ("2026-12-17", "sell"), ("2026-12-24", "buy")])
        self.assertTrue(self._trades("momentum_dca")[1]["reason"] == "stop_loss")
        self.assertEqual([(t["trade_date"], t["side"]) for t in self._trades("ai_signal")],
                         [("2026-12-15", "buy"), ("2026-12-21", "sell"), ("2026-12-22", "buy"),
                          ("2026-12-23", "sell"), ("2026-12-30", "buy")])
        self.assertEqual([(t["trade_date"], t["side"]) for t in self._trades("fee_guard")],
                         [("2026-12-15", "buy"), ("2026-12-21", "sell"), ("2026-12-22", "buy"),
                          ("2026-12-23", "sell"), ("2026-12-30", "buy")])
        # 하루 최대 1회 체결(같은 날 같은 봇 체결 2건 없음)
        dup = self.store.query("SELECT strategy_id, trade_date, COUNT(*) AS n FROM forward_trades GROUP BY strategy_id, trade_date HAVING n > 1")
        self.assertEqual(dup, [])

        # 서킷 정지·재개·연속 손절 이벤트가 기록됐는지
        codes = {r["code"] for r in self.store.query("SELECT code FROM risk_events")}
        for need in ("COOLDOWN_START", "CONSECUTIVE_STOPS", "RESUME"):
            self.assertIn(need, codes)
        self.assertTrue(any(str(c).startswith("CIRCUIT") for c in codes), codes)
        # 마지막 거래일 종료 시점: ai·fee 정상(쿨다운 0·방어 모드), DCA 보유
        for sid in ("ai_signal", "fee_guard"):
            a = self._acct(sid)
            self.assertEqual(int(a["paused"]), 0)
            self.assertEqual(int(a["cooldown_days_left"]), 0)
            self.assertGreater(int(a["grams"]), 0)
        self.assertGreater(int(self._acct("momentum_dca")["grams"]), 0)
        # 방어 모드·보수 모드 이벤트도 상호작용 확인(손실 누적으로 방어 모드 진입)
        self.assertIn("DEFENSIVE_ON", codes)
        # 파이프라인 로그: 각 거래일 정상 ok, 12/25 holiday, 소스 실패 error
        err_jobs = {(r["job"]) for r in self.store.query("SELECT job FROM pipeline_runs WHERE status = 'error'")}
        self.assertIn("open_check", err_jobs)
        self.assertIn("trade", err_jobs)
        self.assertIn("settle", err_jobs)
        # 가드 재평가 결과(요약)
        self.assertEqual(open_summaries["2026-12-15"]["status"], "overheated")
        self.assertEqual(trade_summaries["2026-12-15"]["guard"]["action"], "allowed_recovered")
        self.assertEqual(trade_summaries["2026-12-16"]["guard"]["action"], "blocked_overheat")
        self.assertEqual(trade_summaries["2026-12-21"]["guard"]["action"], "blocked_overheat")
        self.assertEqual(trade_summaries["2026-12-28"]["guard"]["action"], "allowed_no_open_check")

        # 수수료 브레이크 창(20거래일)은 12거래일뿐이라 미발동이어야 한다
        self.assertTrue(all(int(self._acct(s)["fee_brake"]) == 0 for s in ("ai_signal", "fee_guard", "momentum_dca")))

    # ------------------------------------------------------------------ fee window holiday boundary
    def test_fees_last_window_excludes_holiday_today(self):
        store = make_store(self.tmp.name)
        # 20거래일(2026-12-24 까지) 스냅샷 + 체결 수수료: 가장 오래된 날만 5,000원, 나머지 1,000원
        dates = []
        d = dt.date(2026, 12, 24)
        while len(dates) < 20:
            if krx.is_trading_day(d.isoformat()):
                dates.append(d.isoformat())
            d -= dt.timedelta(days=1)
        dates = list(reversed(dates))
        for i, ds in enumerate(dates):
            store.execute("INSERT INTO forward_daily_snapshots (strategy_id, trade_date, equity_krw, cash_krw, grams, price_krw, created_at) VALUES ('ai_signal', ?, 10000000, 10000000, 0, 150000, ?)",
                          (ds, ds + "T15:45:00+09:00"))
            store.execute("INSERT INTO forward_trades (strategy_id, trade_date, executed_at, timing, side, grams, ref_price, fill_price, slippage_krw, gross_krw, fee_krw, net_krw, cash_after, grams_after) VALUES ('ai_signal', ?, ?, 'intraday', 'buy', 1, 150000, 150000, 0, 150000, ?, 150000, 9850000, 1)",
                          (ds, ds + "T15:10:00+09:00", 5000 if i == 0 else 1000))
        # 휴장일(12-25)을 오늘로 하면 20거래일 창 그대로(가장 오래된 5,000원 포함) = 24,000원
        self.assertEqual(cp._fees_last_window(store, "ai_signal", "2026-12-25", 20), 24000)
        # 다음 거래일(12-28)은 거래일이므로 창이 한 거래일 밀려 가장 오래된 5,000원 제외 = 19,000원
        self.assertEqual(cp._fees_last_window(store, "ai_signal", "2026-12-28", 20), 19000)
        store.close()


class TestMorningTpPipeline(unittest.TestCase):
    """v2.1.0 — 09:40 아침 급등 목표 익절 신호 → 15:10 morning_gap_tp 매도 + 사용자 설정 반영."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self._orig = {
            "build_daily_rows": cp.build_daily_rows,
            "collect_news": cp.collect_news,
            "fetch_live_quote": cp.fetch_live_quote,
            "now_kst": cp.now_kst,
            "DATA_DIR": cp.DATA_DIR,
        }
        self.store = make_store(self.tmp.name)
        for name in ("0004_multi_user_auth.sql", "0005_morning_tp_target.sql"):
            self.store.conn.executescript((ROOT / "db/migrations" / name).read_text(encoding="utf-8"))
        self.store.conn.commit()
        self.now = [kst_at(FIRST, 8, 30)]
        self.live = {"price": 0}
        cp.DATA_DIR = Path(self.tmp.name) / "data"
        cp.now_kst = lambda: self.now[0]
        cp.build_daily_rows = self._fake_rows
        cp.collect_news = lambda: []
        cp.fetch_live_quote = self._fake_quote

    def tearDown(self):
        for k, v in self._orig.items():
            setattr(cp, k, v)
        self.store.close()
        self.tmp.cleanup()

    def _row(self, ds: str) -> dict:
        close, _, _, score = SERIES.get(ds, (150000, 0, 0, 0))
        return {
            "trade_date": ds, "gold_usd": 3600.0, "usdkrw": 1338.0, "dxy": 104.0,
            "us10y": 4.2, "vix": 16.0, "gold_krw": close, "gold_krw_krx": None, "gold_krw_theory": close,
            "premium_pct": None, "price_source": "theoretical",
            "mom5_pct": 0.5, "mom20_pct": 1.0, "fx10_pct": 0.1, "dxy10_pct": -0.1,
            "us10y_bp": -1.0, "vol20_pct": 3.0, "quant_score": score, "is_trading_day": 1,
        }

    def _fake_rows(self):
        today = self.now[0].date().isoformat()
        out, d = [], dt.date(2026, 12, 1)
        while d < dt.date.fromisoformat(today):
            ds = d.isoformat()
            if krx.is_trading_day(ds):
                out.append(self._row(ds))
            d += dt.timedelta(days=1)
        if not out:
            out.append(self._row(today))
        return out

    def _fake_quote(self, store=None):
        return {
            "price": int(self.live["price"]), "gold_usd": 3600.0, "usdkrw": 1338.0,
            "quote_time": self.now[0].isoformat(timespec="seconds"),
            "quote_hm": self.now[0].strftime("%H:%M"),
            "source": "theoretical_live", "source_label": "이론 환산가 (테스트)",
            "fetched_at": self.now[0].isoformat(timespec="seconds"),
        }

    def _step(self, job: str, date: str, hh: int, mm: int, price: int) -> dict:
        self.now[0] = kst_at(date, hh, mm)
        self.live["price"] = price
        return getattr(cp, f"cmd_{job}")(self.store, date)

    def _prepare_holdings(self):
        """d1(12-14) 4단계를 돌리고 관리 봇 2종에 전날 매수해 둔 10g · 평단 150,000원을 주입한다."""
        d1 = "2026-12-14"
        self._step("premarket", d1, 8, 30, SERIES[d1][0])
        self._step("open_check", d1, 9, 40, SERIES[d1][1])
        self._step("trade", d1, 15, 10, SERIES[d1][2])
        self._step("settle", d1, 15, 45, SERIES[d1][0])
        for sid in ("ai_signal", "fee_guard"):
            self.store.execute(
                "UPDATE forward_accounts SET grams=10, avg_cost=150000.0, cash_krw=8500000 WHERE strategy_id=?", (sid,))

    def _add_user(self, bot_id: str, enabled: int, pct: float, updated_at: str):
        self.store.execute(
            "INSERT OR IGNORE INTO users (id, username, display_name, password_hash, password_salt, created_at) "
            "VALUES ('u1', 'qa_tp', '목표', 'h', 's', '2026-12-15T08:00:00+09:00')")
        self.store.execute(
            "INSERT INTO user_bot_states (user_id, bot_id, paused, morning_tp_enabled, morning_tp_pct, updated_at) "
            "VALUES ('u1', ?, 0, ?, ?, ?)", (bot_id, enabled, pct, updated_at))

    def test_morning_gap_tp_signal_then_sell(self):
        d2 = "2026-12-15"
        self._prepare_holdings()
        # 로그인 사용자가 목표를 +2.0% 로 설정 (가장 최근 저장값이 공용 봇 목표가로 적용)
        self._add_user("ai_signal", 1, 2.0, "2026-12-15T08:05:00+09:00")
        self._step("premarket", d2, 8, 30, SERIES[d2][0])
        oc = self._step("open_check", d2, 9, 40, SERIES[d2][1])   # 09:40 153,000 = 150,000 × 1.02
        self.assertEqual(oc["status"], "overheated")             # 08:30 기준가 150,200 대비 +1.86% → 과열 가드 동시 동작
        self.assertEqual(oc["morning_tp"]["pct"], 2.0)
        self.assertEqual(oc["morning_tp"]["source"], "user")
        self.assertTrue(oc["morning_tp"]["enabled"])
        self.assertEqual({h["strategy_id"] for h in oc["morning_tp"]["hits"]}, {"ai_signal", "fee_guard"})
        sigs = self.store.query(
            "SELECT strategy_id, target_price, check_price, target_pct, rise_pct FROM forward_morning_tp_signals WHERE trade_date=? ORDER BY strategy_id", (d2,))
        self.assertEqual([r["strategy_id"] for r in sigs], ["ai_signal", "fee_guard"])
        self.assertTrue(all(r["target_price"] == 153000 and r["check_price"] == 153000 and r["target_pct"] == 2.0 for r in sigs))
        self.assertAlmostEqual(sigs[0]["rise_pct"], 2.0, places=4)
        oc_note = self.store.query("SELECT note FROM forward_open_checks WHERE trade_date=?", (d2,))[0]["note"]
        self.assertIn("아침 급등 목표 익절 2건", oc_note)
        # 15:10 150,200원 — 목표 밑으로 되돌려도 09:40 아침 신호가 있으면 morning_gap_tp 로 전량 익절
        tr = self._step("trade", d2, 15, 10, SERIES[d2][2])
        sells = [a for a in tr["actions"] if a["reason"] == "morning_gap_tp"]
        self.assertEqual({a["strategy"] for a in sells}, {"ai_signal", "fee_guard"})
        self.assertTrue(all(a["side"] == "sell" and a["grams"] == 10 for a in sells))
        self.assertEqual(tr["morning_tp"]["signals"], ["ai_signal", "fee_guard"])
        rows = self.store.query(
            "SELECT strategy_id, side, grams, reason FROM forward_trades WHERE trade_date=? AND reason='morning_gap_tp' ORDER BY strategy_id", (d2,))
        self.assertEqual([(r["strategy_id"], r["side"], r["grams"]) for r in rows],
                         [("ai_signal", "sell", 10), ("fee_guard", "sell", 10)])
        # buy_hold(기준선)는 아침 익절 대상이 아니다
        self.assertFalse(self.store.query(
            "SELECT 1 AS x FROM forward_morning_tp_signals WHERE trade_date=? AND strategy_id='buy_hold'", (d2,)))
        for sid in ("ai_signal", "fee_guard"):
            self.assertEqual(int(self.store.query("SELECT grams FROM forward_accounts WHERE strategy_id=?", (sid,))[0]["grams"]), 0)

    def test_default_3pct_not_hit_at_2pct(self):
        d2 = "2026-12-15"
        self._prepare_holdings()
        self._step("premarket", d2, 8, 30, SERIES[d2][0])
        oc = self._step("open_check", d2, 9, 40, SERIES[d2][1])   # +2.0% < 기본 +3.0%
        self.assertEqual(oc["morning_tp"]["pct"], 3.0)
        self.assertEqual(oc["morning_tp"]["source"], "default")
        self.assertEqual(oc["morning_tp"]["hits"], [])
        self.assertEqual(self.store.query("SELECT 1 AS x FROM forward_morning_tp_signals WHERE trade_date=?", (d2,)), [])
        tr = self._step("trade", d2, 15, 10, SERIES[d2][2])
        self.assertFalse([a for a in tr["actions"] if a["reason"] == "morning_gap_tp"])

    def test_morning_tp_disabled_toggle_blocks_signal_and_sell(self):
        d2 = "2026-12-15"
        self._prepare_holdings()
        self._add_user("ai_signal", 0, 2.0, "2026-12-15T08:05:00+09:00")   # 토글 OFF
        self._step("premarket", d2, 8, 30, SERIES[d2][0])
        oc = self._step("open_check", d2, 9, 40, SERIES[d2][1])   # +2.0% 도달이지만 꺼져 있음
        self.assertFalse(oc["morning_tp"]["enabled"])
        self.assertEqual(oc["morning_tp"]["hits"], [])
        self.assertEqual(self.store.query("SELECT 1 AS x FROM forward_morning_tp_signals WHERE trade_date=?", (d2,)), [])
        tr = self._step("trade", d2, 15, 10, SERIES[d2][2])
        self.assertFalse([a for a in tr["actions"] if a["reason"] == "morning_gap_tp"])

    def test_effective_morning_tp_resolution(self):
        self.assertEqual(cp.effective_morning_tp(self.store), {"enabled": True, "pct": 3.0, "source": "default"})
        self._add_user("ai_signal", 1, 2.0, "2026-12-15T08:05:00+09:00")
        r = cp.effective_morning_tp(self.store)
        self.assertEqual((r["enabled"], r["pct"], r["source"]), (True, 2.0, "user"))
        # 더 최근에 끈 설정이 있으면 꺼짐
        self._add_user("fee_guard", 0, 2.5, "2026-12-15T08:10:00+09:00")
        r = cp.effective_morning_tp(self.store)
        self.assertEqual((r["enabled"], r["pct"], r["source"]), (False, 2.5, "user"))
        # 범위 밖 값은 무시하고 기본값으로 폴백
        self._add_user("momentum_dca", 1, 99.0, "2026-12-15T08:20:00+09:00")
        r = cp.effective_morning_tp(self.store)
        self.assertEqual((r["enabled"], r["pct"], r["source"]), (True, 3.0, "default"))



class TestV220LateGuardAndNews(unittest.TestCase):
    """v2.2.0 — 지연 premarket 안전 가드(late_skipped·일봉 보호) + 뉴스 title_ko·중복 제거."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self._orig = {
            "build_daily_rows": cp.build_daily_rows,
            "collect_news": cp.collect_news,
            "fetch_live_quote": cp.fetch_live_quote,
            "now_kst": cp.now_kst,
            "DATA_DIR": cp.DATA_DIR,
        }
        self.store = make_store(self.tmp.name)
        self.now = [kst_at(FIRST, 8, 30)]
        self.live = {"price": 150000}
        self.mult = [1.0]
        self.news = [{
            "url_hash": "v220-news-1", "title": "Gold holds steady ahead of data", "link": "https://example.com/n/1",
            "source": "TestWire", "published_at": "2026-12-14T00:00:00+00:00", "query": "gold", "lang": "en",
            "summary": "테스트", "sentiment_score": 0.0, "sentiment_label": "중립", "keywords": "[]",
            "collected_at": "2026-12-14T08:30:00+09:00",
        }]
        cp.DATA_DIR = Path(self.tmp.name) / "data"
        cp.now_kst = lambda: self.now[0]
        cp.build_daily_rows = self._fake_rows
        cp.collect_news = lambda: [dict(x) for x in self.news]
        cp.fetch_live_quote = self._fake_quote

    def tearDown(self):
        for k, v in self._orig.items():
            setattr(cp, k, v)
        self.store.close()
        self.tmp.cleanup()

    def _fake_rows(self):
        today = self.now[0].date().isoformat()
        out, d = [], dt.date(2026, 10, 1)
        while d < dt.date.fromisoformat(today):
            ds = d.isoformat()
            if krx.is_trading_day(ds):
                out.append({
                    "trade_date": ds, "gold_usd": 3600.0, "usdkrw": 1338.0, "dxy": 104.0,
                    "us10y": 4.2, "vix": 16.0, "gold_krw": int(150000 * self.mult[0]), "gold_krw_krx": None,
                    "gold_krw_theory": int(150000 * self.mult[0]), "premium_pct": None, "price_source": "theoretical",
                    "mom5_pct": 0.5, "mom20_pct": 1.0, "fx10_pct": 0.1, "dxy10_pct": -0.1,
                    "us10y_bp": -1.0, "vol20_pct": 3.0, "quant_score": 0, "is_trading_day": 1,
                })
            d += dt.timedelta(days=1)
        return out

    def _fake_quote(self, store=None):
        return {
            "price": int(self.live["price"]), "gold_usd": 3600.0, "usdkrw": 1338.0,
            "quote_time": self.now[0].isoformat(timespec="seconds"), "quote_hm": self.now[0].strftime("%H:%M"),
            "source": "theoretical_live", "source_label": "이론 환산가 (테스트)",
            "fetched_at": self.now[0].isoformat(timespec="seconds"),
        }

    def test_late_premarket_skips_and_preserves_prediction_and_daily_prices(self):
        d1 = FIRST
        self.now[0] = kst_at(d1, 8, 30)
        pm = cp.cmd_premarket(self.store, d1)
        self.assertEqual(pm["signal"], "hold")
        pred_before = dict(self.store.query("SELECT * FROM forward_predictions WHERE predict_date = ?", (d1,))[0])
        self.store.execute("UPDATE daily_prices SET updated_at = 'CONFIRMED'")
        runs_before = self.store.query("SELECT COUNT(*) AS n FROM pipeline_runs WHERE job='premarket'")[0]["n"]

        # 12:26 KST 지연 실행 — 시세가 달라도 기존 예측·일봉을 덮어쓰지 않고 late_skipped 로 기록
        self.now[0] = kst_at(d1, 12, 26)
        self.mult[0] = 1.7
        late = cp.cmd_premarket(self.store, d1)
        self.assertEqual(late["status"], "late_skipped")
        self.assertTrue(late["late"])
        self.assertEqual(late["existing_generated_at"], pred_before["generated_at"])
        self.assertEqual(late["existing_composite"], pred_before["composite_score"])
        pred_after = dict(self.store.query("SELECT * FROM forward_predictions WHERE predict_date = ?", (d1,))[0])
        self.assertEqual(pred_after, pred_before)
        rows = self.store.query("SELECT updated_at, COUNT(*) AS n FROM daily_prices GROUP BY updated_at")
        self.assertEqual([(r["updated_at"], r["n"]) for r in rows if r["updated_at"] != "CONFIRMED"], [])
        last_run = self.store.query("SELECT job, trade_date, status, summary FROM pipeline_runs ORDER BY id DESC LIMIT 1")[0]
        self.assertEqual((last_run["job"], last_run["trade_date"], last_run["status"]), ("premarket", d1, "late_skipped"))
        self.assertIn("late_skipped", last_run["summary"])
        runs_after = self.store.query("SELECT COUNT(*) AS n FROM pipeline_runs WHERE job='premarket'")[0]["n"]
        self.assertEqual(runs_after, runs_before + 1)

        # 08:59 KST(09:00 이전) 재실행은 기존처럼 정상 갱신 허용
        self.now[0] = kst_at(d1, 8, 59)
        pm2 = cp.cmd_premarket(self.store, d1)
        self.assertEqual(pm2["signal"], "hold")
        self.assertNotIn("late", pm2)

    def test_late_premarket_without_existing_prediction_protects_confirmed_rows(self):
        d1, d2 = "2026-12-14", "2026-12-15"
        self.now[0] = kst_at(d1, 8, 30)
        cp.cmd_premarket(self.store, d1)
        self.store.execute("UPDATE daily_prices SET updated_at = 'CONFIRMED'")
        before_rows = self.store.query("SELECT trade_date, updated_at FROM daily_prices ORDER BY trade_date")
        before_map = {r["trade_date"]: r["updated_at"] for r in before_rows}

        # 다음 날 기존 예측 없이 10:00 KST 지연 실행 → 예측은 지연 생성하되 기존 일봉은 보존, 누락 행만 추가
        self.now[0] = kst_at(d2, 10, 0)
        self.mult[0] = 1.4
        out = cp.cmd_premarket(self.store, d2)
        self.assertEqual(out["signal"], "hold")
        self.assertTrue(out.get("late"))
        self.assertEqual(out.get("late_mode"), "created_without_existing_prediction")
        self.assertIsNotNone(cp.get_prediction(self.store, d2))
        after = self.store.query("SELECT trade_date, updated_at FROM daily_prices ORDER BY trade_date")
        after_map = {r["trade_date"]: r["updated_at"] for r in after}
        for ds, ua in before_map.items():
            self.assertEqual(after_map[ds], ua, f"확정 일봉 {ds} 덮어쓰기 방지")
        new_dates = sorted(set(after_map) - set(before_map))
        self.assertIn(d1, new_dates)
        self.assertTrue(all(after_map[d] != "CONFIRMED" for d in new_dates))

    def test_trade_allows_when_open_check_missing_and_flags_it(self):
        d1 = FIRST
        self.now[0] = kst_at(d1, 8, 30)
        cp.cmd_premarket(self.store, d1)
        self.now[0] = kst_at(d1, 15, 10)
        self.live["price"] = 150500
        tr = cp.cmd_trade(self.store, d1)
        self.assertEqual(tr["guard"]["action"], "allowed_no_open_check")
        self.assertTrue(tr["guard"]["open_check_missing"])
        self.assertIsNone(tr["guard"]["open_check_status"])

    def test_news_normalize_dedupe_rules(self):
        self.assertEqual(cp.normalize_news_title("Gold prices fall 15%… 13-year low!"), "goldpricesfall1513yearlow")
        a = {"title": "금값 올들어 15% 이상 하락…13년 만에 최대 하락폭 기록할 듯", "source": "더구루", "published_at": "2026-12-23T09:00:00+09:00"}
        b = {"title": "금값 올들어 15% 이상 하락… 13년 만에 최대 하락폭 기록할 듯!", "source": " 더구루 ", "published_at": "2026-12-23T13:00:00+09:00"}
        c = {"title": a["title"], "source": "다른언론", "published_at": "2026-12-23T09:00:00+09:00"}
        d = {"title": a["title"], "source": "더구루", "published_at": "2026-12-24T10:00:01+09:00"}
        self.assertTrue(cp.is_duplicate_news(a, b))
        self.assertFalse(cp.is_duplicate_news(a, c))
        self.assertFalse(cp.is_duplicate_news(a, d))
        items = [dict(a, url_hash="h1"), dict(b, url_hash="h2"), dict(c, url_hash="h3"), dict(d, url_hash="h4")]
        kept = cp.dedupe_news_items(items)
        self.assertEqual(sorted(x["url_hash"] for x in kept), ["h1", "h3", "h4"])

    def test_news_title_ko_batch_15_in_one_call_and_order_preserved(self):
        """v2.2.3 — 영문 15건을 입력하면 HTTP 호출 1회(배치)로 묶어 순서대로 title_ko 매핑."""
        cp.reset_translate_state(clear_cache=True)
        titles = [f"Gold market briefing {i + 1}: prices, dollar and Treasury yields move" for i in range(15)]
        items = [_news_item(i, t) for i, t in enumerate(titles)]
        orig_urlopen = cp.urllib.request.urlopen
        calls: list[str] = []

        def _fake_urlopen(req, timeout=0):
            url = req.full_url
            calls.append(url)
            if "translate.googleapis.com" not in url:
                raise AssertionError(f"예상치 못한 HTTP 호출: {url}")
            return _FakeUrlopenResponse(_gtx_translated_payload(_query_value(url)))

        cp.urllib.request.urlopen = _fake_urlopen
        try:
            filled = cp.fill_title_ko_batch(items)
        finally:
            cp.urllib.request.urlopen = orig_urlopen
        self.assertEqual(len(calls), 1, "영문 15건은 배치 1회 호출로 번역해야 함")
        self.assertEqual(filled, 15)
        self.assertEqual([it["title_ko"] for it in items],
                         [f"번역 {i + 1}: {t}" for i, t in enumerate(titles)])
        st = cp.get_translate_stats()
        self.assertEqual((st["translate_api_calls"], st["translate_chunks"], st["translate_items"],
                          st["translate_translated"], st["translate_failed"]), (1, 1, 15, 15, 0))
        # 같은 제목이 다시 들어오면 캐시로 추가 HTTP 호출 0회
        again = [_news_item(f"again-{i}", t) for i, t in enumerate(titles)]
        cp.urllib.request.urlopen = _fake_urlopen
        try:
            self.assertEqual(cp.fill_title_ko_batch(again), 15)
        finally:
            cp.urllib.request.urlopen = orig_urlopen
        self.assertEqual(len(calls), 1)
        self.assertEqual(cp.get_translate_stats()["translate_cache_hits"], 15)

    def test_news_title_ko_chunking_splits_above_20_items(self):
        """v2.2.3 — 영문 25건은 청크(최대 20건) 2개로 나눠 호출 2회 · 순서 매핑 유지."""
        cp.reset_translate_state(clear_cache=True)
        titles = [f"Gold headline number {i + 1}" for i in range(25)]
        items = [_news_item(i, t) for i, t in enumerate(titles)]
        orig_urlopen = cp.urllib.request.urlopen
        calls: list[str] = []
        batch_sizes: list[int] = []

        def _fake_urlopen(req, timeout=0):
            url = req.full_url
            calls.append(url)
            q = _query_value(url)
            batch_sizes.append(len(q.split("\n")))
            return _FakeUrlopenResponse(_gtx_translated_payload(q))

        cp.urllib.request.urlopen = _fake_urlopen
        try:
            filled = cp.fill_title_ko_batch(items)
        finally:
            cp.urllib.request.urlopen = orig_urlopen
        self.assertEqual(len(calls), 2)
        self.assertEqual(batch_sizes, [20, 5])
        self.assertEqual(filled, 25)
        self.assertEqual([it["title_ko"] for it in items[:2]], ["번역 1: Gold headline number 1", "번역 2: Gold headline number 2"])
        self.assertEqual(items[20]["title_ko"], "번역 1: Gold headline number 21")
        self.assertEqual(cp.get_translate_stats()["translate_api_calls"], 2)

    def test_news_title_ko_korean_titles_excluded_from_translate(self):
        """v2.2.3 — 한국어 제목은 번역 API 호출 대상에서 제외하고 title_ko=None 유지."""
        cp.reset_translate_state(clear_cache=True)
        items = [
            _news_item("k1", "금값 소폭 상승하며 횡보", lang="ko", query="금값 전망"),
            _news_item("k2", "Gold prices rise on weaker dollar"),
            _news_item("k3", "국제 금 가격 전망과 달러 흐름", lang="ko", query="국제 금 가격"),
            _news_item("k4", "Fed holds rates steady as inflation cools"),
        ]
        orig_urlopen = cp.urllib.request.urlopen
        calls: list[str] = []

        def _fake_urlopen(req, timeout=0):
            calls.append(req.full_url)
            return _FakeUrlopenResponse(_gtx_translated_payload(_query_value(req.full_url)))

        cp.urllib.request.urlopen = _fake_urlopen
        try:
            filled = cp.fill_title_ko_batch(items)
        finally:
            cp.urllib.request.urlopen = orig_urlopen
        self.assertEqual(len(calls), 1)
        self.assertEqual(_query_value(calls[0]).split("\n"),
                         ["Gold prices rise on weaker dollar", "Fed holds rates steady as inflation cools"])
        self.assertEqual(filled, 2)
        self.assertIsNone(items[0]["title_ko"])
        self.assertEqual(items[1]["title_ko"], "번역 1: Gold prices rise on weaker dollar")
        self.assertIsNone(items[2]["title_ko"])
        self.assertEqual(items[3]["title_ko"], "번역 2: Fed holds rates steady as inflation cools")
        self.assertEqual(cp.get_translate_stats()["translate_items"], 2)

    def test_news_title_ko_line_mismatch_splits_and_only_failed_items_none(self):
        """v2.2.3 — 줄 수 불일치 → 청크 절반 분할 재시도 → MyMemory 실패 시 실패 건만 None, 파이프라인 계속."""
        cp.reset_translate_state(clear_cache=True)
        titles = [f"Gold headline {i + 1} on rate path" for i in range(4)]
        items = [_news_item(i, t) for i, t in enumerate(titles)]
        orig_urlopen = cp.urllib.request.urlopen
        calls: list[str] = []

        def _one_line_payload(lines):
            q = "\n".join(lines)
            return [[[f"줄 하나만 {lines[0]}", q, None, None, 10]], None, "en"]

        def _fake_urlopen(req, timeout=0):
            url = req.full_url
            calls.append(url)
            lines = _query_value(url).split("\n")
            if "translate.googleapis.com" in url:
                if len(lines) == 2 and lines[0].startswith("Gold headline 1"):
                    return _FakeUrlopenResponse(_gtx_translated_payload("\n".join(lines)))
                return _FakeUrlopenResponse(_one_line_payload(lines))  # 줄 수 불일치
            # MyMemory 폴백은 오늘 한도 소진(429) 시뮬레이션
            raise urllib.error.HTTPError(url, 429, "Too Many Requests", {}, None)

        cp.urllib.request.urlopen = _fake_urlopen
        try:
            filled = cp.fill_title_ko_batch(items)
            n = cp.upsert_news(self.store, items)  # 파이프라인이 예외 없이 계속
        finally:
            cp.urllib.request.urlopen = orig_urlopen
        self.assertEqual(filled, 2)
        self.assertEqual(n, 4)
        rows = {r["url_hash"]: r for r in self.store.query("SELECT url_hash, title_ko FROM news")}
        self.assertEqual(rows["en-0"]["title_ko"], "번역 1: Gold headline 1 on rate path")
        self.assertEqual(rows["en-1"]["title_ko"], "번역 2: Gold headline 2 on rate path")
        self.assertIsNone(rows["en-2"]["title_ko"])
        self.assertIsNone(rows["en-3"]["title_ko"])
        st = cp.get_translate_stats()
        self.assertEqual((st["translate_items"], st["translate_translated"], st["translate_failed"]), (4, 2, 2))
        # 호출: gtx 1(4건 불일치) + gtx 2(절반 분할) + MyMemory 1(429) = 4회 (1건당 1회 호출 아님)
        self.assertEqual(len([u for u in calls if "translate.googleapis.com" in u]), 3)
        self.assertEqual(len([u for u in calls if "api.mymemory.translated.net" in u]), 1)
        self.assertEqual(st["translate_api_calls"], 4)

    def test_news_title_ko_google_429_falls_back_to_mymemory_batch(self):
        """v2.2.3 — Google gtx 429 실패 시 MyMemory 폴백도 배치 1회 호출로 번역."""
        cp.reset_translate_state(clear_cache=True)
        titles = [f"Gold headline {i + 1}" for i in range(5)]
        items = [_news_item(i, t) for i, t in enumerate(titles)]
        orig_urlopen = cp.urllib.request.urlopen
        calls: list[str] = []

        def _fake_urlopen(req, timeout=0):
            url = req.full_url
            calls.append(url)
            if "translate.googleapis.com" in url:
                raise urllib.error.HTTPError(url, 429, "Too Many Requests", {}, None)
            lines = _query_value(url).split("\n")
            txt = "\n".join(f"메모리 번역 {i + 1}: {ln}" for i, ln in enumerate(lines))
            return _FakeUrlopenResponse({"responseData": {"translatedText": txt}, "quotaFinished": None})

        cp.urllib.request.urlopen = _fake_urlopen
        try:
            filled = cp.fill_title_ko_batch(items)
        finally:
            cp.urllib.request.urlopen = orig_urlopen
        self.assertEqual(filled, 5)
        self.assertEqual([it["title_ko"] for it in items],
                         [f"메모리 번역 {i + 1}: {t}" for i, t in enumerate(titles)])
        self.assertEqual(len([u for u in calls if "translate.googleapis.com" in u]), 1)
        self.assertEqual(len([u for u in calls if "api.mymemory.translated.net" in u]), 1)
        st = cp.get_translate_stats()
        self.assertEqual((st["translate_api_calls"], st["translate_translated"], st["translate_failed"]), (2, 5, 0))

    def test_news_title_ko_upsert_saves_generated_and_preserves_existing(self):
        """v2.2.3 — upsert_news 는 생성된 title_ko 를 저장하고 기존 title_ko 를 NULL로 덮어쓰지 않는다."""
        self.store.execute(
            "INSERT INTO news (url_hash, title, title_ko, link, source, published_at, collected_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
            ("n-existing", "Gold prices rise on weaker dollar", "기존 번역", "https://e.com/1", "Wire",
             "2026-12-14T00:00:00+00:00", "2026-12-14T08:30:00+09:00"))
        items = [
            _news_item("n-existing", "Gold prices rise on weaker dollar", url_hash="n-existing", link="https://e.com/1", source="Wire", title_ko=None),
            _news_item("n-new", "Fed holds rates steady as inflation cools", url_hash="n-new", link="https://e.com/2", source="Wire", title_ko="새 번역"),
            _news_item("n-ko", "금값 소폭 상승하며 횡보", url_hash="n-ko", link="https://e.com/3", source="연합", lang="ko", title_ko=None),
        ]
        n = cp.upsert_news(self.store, items)
        self.assertEqual(n, 3)
        rows = {r["url_hash"]: r for r in self.store.query("SELECT url_hash, title, title_ko FROM news")}
        self.assertEqual(rows["n-existing"]["title_ko"], "기존 번역")   # NULL 덮어쓰기 금지 · 기존 보존
        self.assertEqual(rows["n-new"]["title_ko"], "새 번역")          # 생성된 title_ko 저장
        self.assertIsNone(rows["n-ko"]["title_ko"])
        # 같은 기사가 다른 링크(url_hash)·표기 변형으로 다시 들어오면 중복 저장하지 않는다
        dup = dict(items[1], url_hash="n-new-dup", title="Fed holds rates steady as inflation cools!",
                   published_at="2026-12-14T05:00:00+00:00")
        self.assertEqual(cp.upsert_news(self.store, [dup]), 0)
        self.assertEqual(self.store.query("SELECT COUNT(*) AS n FROM news")[0]["n"], 3)

    def test_collect_news_batch_translates_english_and_skips_korean(self):
        """v2.2.3 — 실제 collect_news 경로: 영문 3건 배치 1회 호출 · 한국어 2건 제외 · upsert 저장."""
        orig_collect = self._orig["collect_news"]
        orig_http = cp.http_get_bytes
        orig_enrich = cp.enrich_with_llm
        orig_urlopen = cp.urllib.request.urlopen
        orig_sleep = cp.time.sleep
        calls: list[str] = []

        def _fake_urlopen(req, timeout=0):
            calls.append(req.full_url)
            return _FakeUrlopenResponse(_gtx_translated_payload(_query_value(req.full_url)))

        cp.http_get_bytes = lambda url, retries=2, timeout=25: _MIXED_RSS
        cp.enrich_with_llm = lambda items: None
        cp.urllib.request.urlopen = _fake_urlopen
        cp.time.sleep = lambda s: None
        cp.reset_translate_state(clear_cache=True)
        try:
            items = orig_collect()
        finally:
            cp.http_get_bytes = orig_http
            cp.enrich_with_llm = orig_enrich
            cp.urllib.request.urlopen = orig_urlopen
            cp.time.sleep = orig_sleep
        self.assertEqual(len(calls), 1)
        self.assertEqual(_query_value(calls[0]).split("\n"),
                         ["Dollar index slips after jobs report", "Fed holds rates steady as inflation cools",
                          "Gold prices rise on weaker dollar"])
        by_title = {it["title"]: it for it in items}
        self.assertEqual(by_title["Gold prices rise on weaker dollar"]["title_ko"], "번역 3: Gold prices rise on weaker dollar")
        self.assertEqual(by_title["Fed holds rates steady as inflation cools"]["title_ko"], "번역 2: Fed holds rates steady as inflation cools")
        self.assertEqual(by_title["Dollar index slips after jobs report"]["title_ko"], "번역 1: Dollar index slips after jobs report")
        self.assertIsNone(by_title["금값 소폭 상승하며 횡보"]["title_ko"])
        self.assertIsNone(by_title["국제 금 가격 전망과 달러 흐름"]["title_ko"])
        st = cp.get_translate_stats()
        self.assertEqual((st["translate_api_calls"], st["translate_chunks"], st["translate_items"],
                          st["translate_translated"]), (1, 1, 3, 3))
        self.assertEqual(cp.upsert_news(self.store, items), 5)
        rows = {r["title"]: r["title_ko"] for r in self.store.query("SELECT title, title_ko FROM news")}
        self.assertEqual(rows["Gold prices rise on weaker dollar"], "번역 3: Gold prices rise on weaker dollar")
        self.assertIsNone(rows["금값 소폭 상승하며 횡보"])

    def _run_premarket_with_mixed_rss(self, urlopen_fn):
        orig_collect = self._orig["collect_news"]
        orig_http = cp.http_get_bytes
        orig_enrich = cp.enrich_with_llm
        orig_urlopen = cp.urllib.request.urlopen
        orig_sleep = cp.time.sleep
        self.now[0] = kst_at(FIRST, 8, 30)
        cp.collect_news = orig_collect
        cp.http_get_bytes = lambda url, retries=2, timeout=25: _MIXED_RSS
        cp.enrich_with_llm = lambda items: None
        cp.urllib.request.urlopen = urlopen_fn
        cp.time.sleep = lambda s: None
        cp.reset_translate_state(clear_cache=True)
        try:
            return cp.cmd_premarket(self.store, FIRST)
        finally:
            cp.collect_news = lambda: [dict(x) for x in self.news]
            cp.http_get_bytes = orig_http
            cp.enrich_with_llm = orig_enrich
            cp.urllib.request.urlopen = orig_urlopen
            cp.time.sleep = orig_sleep

    def test_premarket_pipeline_batches_translation_and_logs_call_count(self):
        """v2.2.3 — premarket 파이프라인: 영문 3건 배치 1회 호출 · summary.translate_api_calls=1 · DB 저장."""
        calls: list[str] = []

        def _fake_urlopen(req, timeout=0):
            calls.append(req.full_url)
            return _FakeUrlopenResponse(_gtx_translated_payload(_query_value(req.full_url)))

        out = self._run_premarket_with_mixed_rss(_fake_urlopen)
        self.assertEqual(out["signal"], "hold")
        self.assertEqual(out["translate_api_calls"], 1)
        self.assertEqual(out["translate_items"], 3)
        self.assertEqual(out["translate_chunks"], 1)
        self.assertEqual(len(calls), 1, "영문 3건 → 배치 1회 호출 (1건당 1회 아님)")
        row = self.store.query("SELECT summary FROM pipeline_runs WHERE job='premarket' ORDER BY id DESC LIMIT 1")[0]
        self.assertEqual(json.loads(row["summary"])["translate_api_calls"], 1)
        rows = {r["title"]: r["title_ko"] for r in self.store.query("SELECT title, title_ko FROM news")}
        self.assertEqual(rows["Dollar index slips after jobs report"], "번역 1: Dollar index slips after jobs report")
        self.assertIsNone(rows["국제 금 가격 전망과 달러 흐름"])

    def test_premarket_pipeline_survives_translate_outage(self):
        """v2.2.3 — gtx·MyMemory 모두 실패해도 파이프라인 계속 · 실패 건 title_ko=None · 호출은 2회에서 멈춤."""
        calls: list[str] = []

        def _failing_urlopen(req, timeout=0):
            calls.append(req.full_url)
            raise urllib.error.HTTPError(req.full_url, 429, "Too Many Requests", {}, None)

        out = self._run_premarket_with_mixed_rss(_failing_urlopen)
        self.assertEqual(out["signal"], "hold")
        self.assertEqual(out["translate_api_calls"], 2)   # gtx 1회 실패 → MyMemory 1회 실패 → 이후 호출 생략
        self.assertEqual(out["translate_failed"], 3)
        self.assertEqual(len(calls), 2)
        rows = self.store.query("SELECT title, title_ko FROM news")
        self.assertEqual(len(rows), 5)
        self.assertTrue(all(r["title_ko"] is None for r in rows))



class TestV230CronTargetDateAndCatchup(unittest.TestCase):
    """v2.3.0 — 지연 cron 거래일 역산(resolve_scheduled_target) · 장외 소급 체결(catchup) · 멱등 잠금."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self._orig = {
            "build_daily_rows": cp.build_daily_rows,
            "collect_news": cp.collect_news,
            "fetch_live_quote": cp.fetch_live_quote,
            "fetch_krx_gold_daily": cp.fetch_krx_gold_daily,
            "now_kst": cp.now_kst,
            "DATA_DIR": cp.DATA_DIR,
        }
        self.store = make_store(self.tmp.name)
        self.now = [kst_at("2026-12-28", 8, 30)]
        self.live = {"price": 157000, "fail": False}
        self.naver_hist = {"2026-12-28": 155770, "2026-12-29": 155380}
        cp.DATA_DIR = Path(self.tmp.name) / "data"
        cp.now_kst = lambda: self.now[0]
        cp.build_daily_rows = self._fake_rows
        cp.collect_news = lambda: [{
            "url_hash": "v230-news-1", "title": "Gold holds steady", "link": "https://example.com/n/1",
            "source": "TestWire", "published_at": "2026-12-27T00:00:00+00:00", "query": "gold", "lang": "en",
            "summary": "테스트", "sentiment_score": 0.0, "sentiment_label": "중립", "keywords": "[]",
            "collected_at": "2026-12-28T08:00:00+09:00",
        }]
        cp.fetch_live_quote = self._fake_quote
        cp.fetch_krx_gold_daily = self._fake_krx_daily

    def tearDown(self):
        for k, v in self._orig.items():
            setattr(cp, k, v)
        self.store.close()
        self.tmp.cleanup()

    def _fake_rows(self):
        today = self.now[0].date().isoformat()
        out, d = [], dt.date(2026, 10, 1)
        while d < dt.date.fromisoformat(today):
            ds = d.isoformat()
            if krx.is_trading_day(ds):
                out.append({
                    "trade_date": ds, "gold_usd": 3600.0, "usdkrw": 1338.0, "dxy": 104.0,
                    "us10y": 4.2, "vix": 16.0, "gold_krw": 150000, "gold_krw_krx": 150000,
                    "gold_krw_theory": 150000, "premium_pct": None, "price_source": "krx",
                    "mom5_pct": 0.5, "mom20_pct": 1.0, "fx10_pct": 0.1, "dxy10_pct": -0.1,
                    "us10y_bp": -1.0, "vol20_pct": 3.0, "quant_score": 0, "is_trading_day": 1,
                })
            d += dt.timedelta(days=1)
        return out

    def _fake_quote(self, store=None):
        if self.live["fail"]:
            raise RuntimeError("시세 소스 응답 없음 (테스트)")
        return {
            "price": int(self.live["price"]), "gold_usd": 3600.0, "usdkrw": 1338.0,
            "quote_time": self.now[0].isoformat(timespec="seconds"), "quote_hm": self.now[0].strftime("%H:%M"),
            "source": "krx_live", "source_label": "KRX 금시장 실시간 체결가 (테스트)",
            "fetched_at": self.now[0].isoformat(timespec="seconds"),
        }

    def _fake_krx_daily(self, max_pages=3):
        return dict(self.naver_hist)

    # ------------------------------------------------------------------ resolve_scheduled_target
    def test_resolve_scheduled_target_uses_slot_time_not_run_time(self):
        utc = dt.timezone.utc
        # 12-29 15:43 KST settle 슬롯이 12-30 00:28 KST(=12-29 15:28 UTC)에 지연 실행 → 거래일은 12-29
        self.assertEqual(cp.resolve_scheduled_target("43 6 * * 1-5", dt.datetime(2026, 12, 29, 15, 28, tzinfo=utc)), "2026-12-29")
        # 12-28 15:08 KST trade 슬롯이 12-29 01:25 KST(=12-28 16:25 UTC)에 지연 실행 → 거래일은 12-28
        self.assertEqual(cp.resolve_scheduled_target("8 6 * * 1-5", dt.datetime(2026, 12, 28, 16, 25, tzinfo=utc)), "2026-12-28")
        # 12-23 08:23 KST premarket 슬롯(12-22 23:23 UTC)이 12-23 12:26 KST(=03:26 UTC)에 지연 실행 → 12-23
        self.assertEqual(cp.resolve_scheduled_target("23 23 * * 0-4", dt.datetime(2026, 12, 23, 3, 26, tzinfo=utc)), "2026-12-23")
        # 12-23 09:40 KST open_check 가 15:33 KST(=06:33 UTC)에 지연 실행 → 12-23
        self.assertEqual(cp.resolve_scheduled_target("40 0 * * 1-5", dt.datetime(2026, 12, 23, 6, 33, tzinfo=utc)), "2026-12-23")
        # 정시 실행은 그날 슬롯 → 같은 KST 날짜
        self.assertEqual(cp.resolve_scheduled_target("8 6 * * 1-5", dt.datetime(2026, 12, 30, 6, 8, tzinfo=utc)), "2026-12-30")
        self.assertEqual(cp.resolve_scheduled_target("23 23 * * 0-4", dt.datetime(2026, 12, 30, 23, 23, tzinfo=utc)), "2026-12-31")
        # 월요일 이른 UTC(일요일 슬롯: premarket 은 UTC 일~목) → 일요일 23:23 UTC → 월요일 KST
        self.assertEqual(cp.resolve_scheduled_target("23 23 * * 0-4", dt.datetime(2026, 12, 28, 1, 0, tzinfo=utc)), "2026-12-28")
        # 알 수 없는 schedule 문자열은 KST 오늘로 폴백
        self.assertEqual(cp.resolve_scheduled_target("0 0 * * *", dt.datetime(2026, 12, 30, 15, 0, tzinfo=utc)), "2026-12-31")

    # ------------------------------------------------------------------ 장외 소급 체결(catchup)
    def _seed_prediction(self, date: str, signal: str = "buy", score: float = 39.0):
        self.now[0] = kst_at(date, 8, 30)
        pm = cp.cmd_premarket(self.store, date)
        # quant_score 0 → hold 로 만들어지므로, 매수 신호 케이스는 예측 행을 직접 갱신(체결 로직 검증용)
        self.store.execute(
            "UPDATE forward_predictions SET signal = ?, signal_label = ?, composite_score = ?, expected_move_pct = 1.6, price_basis = 155700 WHERE predict_date = ?",
            (signal, {"buy": "매수", "hold": "관망", "sell": "매도"}.get(signal, signal), score, date))
        return pm

    def test_late_trade_after_close_uses_that_day_close_and_is_idempotent(self):
        d = "2026-12-28"  # prediction exists; daily_prices 에 12-28 종가(155,770) 저장
        self._seed_prediction(d, "buy", 39.0)
        self.store.execute(
            "INSERT OR REPLACE INTO daily_prices (trade_date, gold_usd, usdkrw, gold_krw, gold_krw_krx, gold_krw_theory, price_source, is_trading_day, updated_at) VALUES (?, 3600, 1338, 155770, 155770, 155770, 'krx', 1, ?)",
            (d, "2026-12-28T15:45:00+09:00"))
        # 장외(22:37 KST) 지연 실행 — 현재가(157,000)가 아니라 그 거래일 KRX 종가 155,770 으로 체결
        self.now[0] = kst_at(d, 22, 37)
        self.live["price"] = 157000
        out = cp.cmd_trade(self.store, d, trigger="dispatch")
        self.assertEqual(out["timing"], "catchup")
        self.assertEqual(out["ref_price"], 155770)
        self.assertEqual(out["price_source"], "daily_prices")
        self.assertIn("소급 보정", out["timing_note"])
        sides = {a["strategy"]: a["side"] for a in out["actions"]}
        self.assertEqual(sides.get("ai_signal"), "buy")
        self.assertEqual(sides.get("fee_guard"), "buy")
        self.assertEqual(sides.get("momentum_dca"), "buy")
        n_trades = len(self.store.query("SELECT 1 AS x FROM forward_trades"))
        # 같은 날 두 번째 실행 → already_ran, 추가 체결 0
        again = cp.cmd_trade(self.store, d, trigger="cron")
        self.assertEqual(again["status"], "already_ran")
        self.assertEqual(len(self.store.query("SELECT 1 AS x FROM forward_trades")), n_trades)
        # pipeline_runs 에 trigger 기록
        row = self.store.query("SELECT trigger FROM pipeline_runs WHERE job='trade' AND trade_date=? AND status='ok'", (d,))[0]
        self.assertEqual(row["trigger"], "dispatch")

    def test_trade_catchup_falls_back_to_naver_history_when_no_daily_row(self):
        d = "2026-12-29"
        self._seed_prediction(d, "buy", 39.0)
        self.store.execute("DELETE FROM daily_prices WHERE trade_date >= ?", (d,))
        self.now[0] = kst_at("2026-12-30", 0, 30)  # 자정 넘어 지연 실행
        out = cp.cmd_trade(self.store, d, trigger="cron")
        self.assertEqual(out["timing"], "catchup")
        self.assertEqual(out["ref_price"], 155380)   # 12-29 종가(네이버 이력)
        self.assertEqual(out["price_source"], "naver_krx_history")

    def test_trade_in_session_still_uses_live_quote(self):
        d = "2026-12-28"
        self._seed_prediction(d, "hold", -3.0)
        self.now[0] = kst_at(d, 15, 10)
        self.live["price"] = 155900
        out = cp.cmd_trade(self.store, d, trigger="worker")
        self.assertEqual(out["timing"], "intraday")
        self.assertEqual(out["ref_price"], 155900)
        self.assertEqual(out["price_source"], "krx_live")

    def test_open_check_late_after_close_is_skipped_not_recorded_with_close(self):
        d = "2026-12-28"
        self._seed_prediction(d, "hold", 0.0)
        self.now[0] = kst_at(d, 15, 33)  # 장마감 후 지연 실행
        oc = cp.cmd_open_check(self.store, d, trigger="cron")
        self.assertEqual(oc["status"], "late_skipped")
        self.assertEqual(self.store.query("SELECT 1 AS x FROM forward_open_checks WHERE trade_date = ?", (d,)), [])
        # 시간대 안(09:40)이면 정상 기록
        self.now[0] = kst_at(d, 9, 40)
        self.live["price"] = 155800
        oc2 = cp.cmd_open_check(self.store, d, trigger="worker")
        self.assertEqual(oc2["status"], "normal")
        self.assertEqual(oc2["check_price"], 155800)

    def test_settle_past_date_uses_that_day_close_not_todays_quote(self):
        d = "2026-12-28"
        self._seed_prediction(d, "sell", -30.0)
        self.store.execute("UPDATE forward_predictions SET price_basis = 157540 WHERE predict_date = ?", (d,))
        self.store.execute(
            "INSERT OR REPLACE INTO daily_prices (trade_date, gold_usd, usdkrw, gold_krw, gold_krw_krx, gold_krw_theory, price_source, is_trading_day, updated_at) VALUES (?, 3600, 1338, 155770, 155770, 155770, 'krx', 1, ?)",
            (d, "2026-12-28T15:45:00+09:00"))
        self.now[0] = kst_at("2026-12-30", 0, 28)   # 이틀 뒤 지연 정산
        self.live["price"] = 153790                  # 지금 시세 — 쓰면 안 된다
        out = cp.cmd_settle(self.store, d, trigger="cron")
        self.assertEqual(out["close_price"], 155770)
        self.assertEqual(out["close_source"], "daily_prices")
        self.assertEqual(out["evaluation"]["hit"], True)   # sell + 하락(-1.12%) → 적중
        snap = self.store.query("SELECT price_krw FROM forward_daily_snapshots WHERE trade_date = ? LIMIT 1", (d,))[0]
        self.assertEqual(snap["price_krw"], 155770)

    def test_premarket_for_past_date_is_never_fabricated(self):
        d = "2026-12-28"
        self.now[0] = kst_at("2026-12-29", 9, 0)
        out = cp.cmd_premarket(self.store, d, trigger="cron")
        self.assertEqual(out["status"], "stale_skipped")
        self.assertIsNone(cp.get_prediction(self.store, d))
        # 미래 날짜도 스킵
        fut = cp.cmd_trade(self.store, "2027-01-04", trigger="cron")
        self.assertEqual(fut["status"], "skip")

    def test_claim_blocks_concurrent_run_and_stale_claim_is_reclaimed(self):
        d = "2026-12-28"
        self._seed_prediction(d, "hold", 0.0)
        self.now[0] = kst_at(d, 15, 10)
        # 다른 실행이 잡고 있는 상황 (방금 잠금)
        self.store.execute("INSERT INTO pipeline_claims (job, trade_date, claimed_at, trigger) VALUES ('trade', ?, ?, 'catchup')",
                           (d, f"{self.now[0].isoformat(timespec='seconds')}|catchup|abcdef"))
        out = cp.cmd_trade(self.store, d, trigger="worker")
        self.assertEqual(out["status"], "in_progress_skipped")
        self.assertEqual(self.store.query("SELECT 1 AS x FROM forward_trades WHERE trade_date = ?", (d,)), [])
        # 15분 넘은 잠금은 크래시로 보고 회수 후 진행
        self.store.execute("UPDATE pipeline_claims SET claimed_at = ? WHERE job = 'trade' AND trade_date = ?",
                           (f"{kst_at(d, 14, 40).isoformat(timespec='seconds')}|catchup|abcdef", d))
        out2 = cp.cmd_trade(self.store, d, trigger="worker")
        self.assertEqual(out2["status"], "ok") if "status" in out2 else self.assertIn("actions", out2)
        self.assertEqual(self.store.query("SELECT 1 AS x FROM pipeline_claims WHERE job = 'trade' AND trade_date = ?", (d,)), [])


if __name__ == "__main__":
    unittest.main()
