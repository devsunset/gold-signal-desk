#!/usr/bin/env python3
"""gold-signal-desk 일일 파이프라인 (실제 무료 시세 + 뉴스 RSS → 신호 → 포워드 테스트).

실행 모드 (--job):
  init       : 배포 개시 — 1년 일봉·뉴스 수집, 기준 시드, 개시일 기준 스냅샷(D+0)
  premarket  : 08:30 KST 장전 예측 — 뉴스·지표 수집 → 오늘의 신호 미리 확정 저장 (look-ahead 차단)
  open_check : 09:40 KST 개장 40분 후 진정 체크 — ±1.5% 이상 급변 시 추격매수 보류
  trade      : 15:10 KST 장중 체결 — 08:30 예측대로 4대 봇 하루 최대 1회 가상 체결 (슬리피지 반영)
  settle     : 15:45 KST 장마감 정산 — 종가 스냅샷 + 08:30 예측 적중 여부 정산
  auto       : 현재 KST 시각으로 모드 자동 선택

시크릿은 환경변수에서만 읽고 절대 출력하지 않는다.
  CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, D1_DATABASE_ID
  (선택) GEMINI_API_KEY / GROQ_API_KEY — 있으면 뉴스 요약·감성을 LLM으로 보강, 없으면 키워드 휴리스틱
  GSD_LOCAL_SQLITE=경로 — D1 대신 로컬 SQLite 파일에 기록 (테스트용)
"""
from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import html
import json
import os
import re
import subprocess
import sys
import time
import unicodedata
import urllib.parse
import urllib.request
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

import gold_core as gc  # noqa: E402
import krx_calendar as krx  # noqa: E402
import user_auto  # noqa: E402 — v2.4.0 사용자별 자동매매 계좌
from db import Store  # noqa: E402

KST = ZoneInfo("Asia/Seoul")
DATA_DIR = ROOT / "data" / "latest"
YAHOO_SYMBOLS = {
    "gold_usd": "GC=F",
    "usdkrw": "KRW=X",
    "dxy": "DX-Y.NYB",
    "us10y": "^TNX",
    "vix": "^VIX",
}

# KRX 금현물 실거래가 — 네이버 증권 marketindex '국내 금'(KRX 금 99.99% 1kg, 원/g) 공개 JSON.
#   현재가/전일 종가: https://api.stock.naver.com/marketindex/metals/M04020000
#   일별 종가 이력 : https://api.stock.naver.com/marketindex/metals/M04020000/prices?page=1&pageSize=60
# 실제 라이브 응답으로 검증한 공개 엔드포인트(무료·인증키 없음). 실패 시 Yahoo 이론가로 폴백한다.
NAVER_KRX_GOLD_URL = "https://api.stock.naver.com/marketindex/metals/M04020000"
NAVER_KRX_GOLD_PRICES_URL = "https://api.stock.naver.com/marketindex/metals/M04020000/prices"
KRX_HISTORY_PAGE_SIZE = 60
KRX_HISTORY_MAX_PAGES = 14   # 최대 840거래일(약 3.3년) — 최근 2년 지표 계산에 충분

NEWS_QUERIES = [
    ("ko", "금값 전망 when:7d"),
    ("ko", "KRX 금시장 when:7d"),
    ("ko", "국제 금 가격 when:7d"),
    ("ko", "FOMC 금리 달러 when:7d"),
    ("ko", "원달러 환율 전망 when:7d"),
    ("en", "gold price forecast when:7d"),
    ("en", "gold price Federal Reserve when:7d"),
    ("en", "dollar index gold price when:7d"),
]

MAX_NEWS_ITEMS = 80
MAX_NEWS_PER_QUERY = 12


# ---------------------------------------------------------------------------
# 시간·HTTP 유틸
# ---------------------------------------------------------------------------
def now_kst() -> dt.datetime:
    return dt.datetime.now(KST)


def now_iso() -> str:
    return now_kst().isoformat(timespec="seconds")


def kst_today_str() -> str:
    return now_kst().strftime("%Y-%m-%d")


# v2.3.0 — GitHub Actions schedule 이 수 시간 지연돼도(실측 4~10시간) 실행 시점이 아니라
# '예정된 크론 슬롯 시각'을 기준으로 KST 거래일을 되돌려 계산한다(자정을 넘겨 실행돼도 원래 거래일에 기록).
CRON_SLOTS = {
    "23 23 * * 0-4": (23, 23, {6, 0, 1, 2, 3}),   # UTC 일~목 23:23 → KST 월~금 08:23 (premarket) — weekday(): 일=6, 월=0
    "40 0 * * 1-5": (0, 40, {0, 1, 2, 3, 4}),     # UTC 월~금 00:40 → KST 09:40 (open_check)
    "8 6 * * 1-5": (6, 8, {0, 1, 2, 3, 4}),       # UTC 월~금 06:08 → KST 15:08 (trade)
    "43 6 * * 1-5": (6, 43, {0, 1, 2, 3, 4}),     # UTC 월~금 06:43 → KST 15:43 (settle)
}


def resolve_scheduled_target(schedule: str, now_utc: dt.datetime | None = None) -> str:
    """github.event.schedule(크론 문자열)이 지금까지 마지막으로 '예정돼 있던' 슬롯의 KST 날짜(YYYY-MM-DD).

    예: '43 6 * * 1-5'(KST 15:43) 슬롯이 다음날 00:28 KST(전날 15:28 UTC)에 지연 실행돼도
        거래일은 슬롯 예정일(전날)이다 — 실행 시점 날짜(KST)로 기록해 하루 밀리던 버그를 막는다.
    """
    now = (now_utc or dt.datetime.now(dt.timezone.utc)).astimezone(dt.timezone.utc)
    key = " ".join(str(schedule or "").split())
    slot = CRON_SLOTS.get(key)
    if not slot:
        return (now + dt.timedelta(hours=9)).strftime("%Y-%m-%d")
    hh, mm, dows = slot
    for back in range(0, 8):
        day = (now - dt.timedelta(days=back)).date()
        if day.weekday() not in dows:
            continue
        cand = dt.datetime(day.year, day.month, day.day, hh, mm, tzinfo=dt.timezone.utc)
        if cand <= now + dt.timedelta(minutes=1):
            return (cand + dt.timedelta(hours=9)).strftime("%Y-%m-%d")
    return (now + dt.timedelta(hours=9)).strftime("%Y-%m-%d")


def curl_json(url: str, retries: int = 3, timeout: int = 25, sleep_s: float = 2.0) -> dict:
    """Yahoo Finance 는 UA 'Mozilla/5.0' 인 curl 요청만 통과시키는 경우가 있어 curl 우선."""
    last_err = None
    cmd = ["curl", "-s", "-m", str(timeout), "-A", "Mozilla/5.0", "-H", "Accept: application/json", url]
    for attempt in range(retries):
        try:
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout + 10)
            if proc.returncode == 0 and proc.stdout.strip():
                return json.loads(proc.stdout)
            last_err = f"curl rc={proc.returncode} body={proc.stdout[:120]!r}"
        except Exception as e:  # noqa: BLE001
            last_err = str(e)
        time.sleep(sleep_s * (attempt + 1))
    raise RuntimeError(f"curl_json failed: {last_err}")


def http_get_bytes(url: str, retries: int = 3, timeout: int = 25, sleep_s: float = 2.0) -> bytes:
    last_err = None
    for attempt in range(retries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.read()
        except Exception as e:  # noqa: BLE001
            last_err = str(e)
            time.sleep(sleep_s * (attempt + 1))
    # curl 폴백
    try:
        proc = subprocess.run(["curl", "-s", "-m", str(timeout), "-A", "Mozilla/5.0", url],
                              capture_output=True, timeout=timeout + 10)
        if proc.returncode == 0 and proc.stdout:
            return proc.stdout
    except Exception as e:  # noqa: BLE001
        last_err = f"{last_err} / curl: {e}"
    raise RuntimeError(f"http_get failed: {last_err}")


# ---------------------------------------------------------------------------
# 시세 수집 (Yahoo Finance 공개 chart API)
# ---------------------------------------------------------------------------
def fetch_yahoo_daily(symbol: str, range_: str = "2y") -> dict:
    """일봉 종가 dict {date(date): close(float)}. 거래소 시간대 기준 날짜로 정규화."""
    url = (f"https://query1.finance.yahoo.com/v8/finance/chart/{urllib.parse.quote(symbol, safe='')}"
           f"?range={range_}&interval=1d")
    j = curl_json(url)
    res = (j.get("chart") or {}).get("result") or []
    if not res:
        raise RuntimeError(f"Yahoo chart empty: {symbol}")
    r0 = res[0]
    meta = r0.get("meta") or {}
    tz_name = meta.get("exchangeTimezoneName") or "UTC"
    try:
        tz = ZoneInfo(tz_name)
    except Exception:  # noqa: BLE001
        tz = ZoneInfo("UTC")
    ts = r0.get("timestamp") or []
    q = ((r0.get("indicators") or {}).get("quote") or [{}])[0]
    closes = q.get("close") or []
    out: dict[dt.date, float] = {}
    for i, t in enumerate(ts):
        if i >= len(closes):
            break
        c = closes[i]
        if c is None:
            continue
        d = dt.datetime.fromtimestamp(t, tz).date()
        if d.weekday() >= 5:      # 주말 바 제외
            continue
        out[d] = float(c)
    return out


def fetch_intraday_last(symbol: str) -> dict | None:
    """장중 최신 체결가 (5분봉 마지막 종가 / regularMarketPrice)."""
    url = (f"https://query1.finance.yahoo.com/v8/finance/chart/{urllib.parse.quote(symbol, safe='')}"
           f"?range=1d&interval=5m")
    try:
        j = curl_json(url, retries=2, timeout=20)
    except Exception:  # noqa: BLE001
        return None
    res = (j.get("chart") or {}).get("result") or []
    if not res:
        return None
    r0 = res[0]
    meta = r0.get("meta") or {}
    price = meta.get("regularMarketPrice")
    ts = meta.get("regularMarketTime")
    if price is None:
        q = ((r0.get("indicators") or {}).get("quote") or [{}])[0]
        closes = q.get("close") or []
        stamps = r0.get("timestamp") or []
        for i in range(len(closes) - 1, -1, -1):
            if closes[i] is not None:
                price = closes[i]
                ts = stamps[i] if i < len(stamps) else None
                break
    if price is None:
        return None
    return {"symbol": symbol, "price": float(price), "ts": int(ts) if ts else int(time.time())}


def _parse_krw_int(v) -> int | None:
    """'155,900' / 155900 같은 원화 정수 문자열·숫자를 int 로 정규화."""
    if v is None:
        return None
    if isinstance(v, bool):
        return None
    if isinstance(v, (int, float)):
        return int(round(v))
    s = str(v).replace(",", "").strip()
    if not s:
        return None
    try:
        return int(round(float(s)))
    except ValueError:
        return None


def fetch_krx_gold_quote() -> dict | None:
    """KRX 금시장(금 99.99% 1g) 현재가/전일 종가 — 네이버 증권 marketindex JSON.

    장전(PREOPEN)에는 직전 거래일 종가, 장중(OPEN)에는 실시간 체결가, 장후에는 당일 종가가 온다.
    응답이 없거나 값이 비정상이면 None (호출부에서 Yahoo 이론가로 폴백).
    """
    try:
        j = curl_json(NAVER_KRX_GOLD_URL, retries=2, timeout=15)
    except Exception as e:  # noqa: BLE001
        print(f"[krx] 현재가 조회 실패 — 이론가 폴백: {e}", file=sys.stderr)
        return None
    if not isinstance(j, dict):
        return None
    price = _parse_krw_int(j.get("closePrice"))
    if not price or price <= 0:
        return None
    prev_close = None
    for it in (j.get("marketIndexTotalInfos") or []):
        if isinstance(it, dict) and it.get("code") == "lastClosePrice":
            prev_close = _parse_krw_int(it.get("value"))
            break
    ratio = j.get("fluctuationsRatio")
    try:
        ratio_f = float(str(ratio).replace(",", "")) if ratio is not None else None
    except ValueError:
        ratio_f = None
    return {
        "price": price,
        "prev_close": prev_close,
        "fluctuations": _parse_krw_int(j.get("fluctuations")),
        "fluctuations_ratio": ratio_f,
        "market_status": str(j.get("marketStatus") or ""),
        "traded_at": j.get("localTradedAt"),
        "unit": j.get("unit") or "원/g",
        "name": j.get("name") or "국내 금",
        "source": "naver_marketindex",
    }


def fetch_krx_gold_daily(max_pages: int = KRX_HISTORY_MAX_PAGES) -> dict[str, int]:
    """KRX 금시장 일별 종가 {'YYYY-MM-DD': 원/g} — 네이버 증권 marketindex 일별 시세(최신순).

    시가/고가/저가는 0 으로 오고 종가(closePrice)만 제공된다. 실패하면 그때까지 모은 값만 반환.
    """
    out: dict[str, int] = {}
    for page in range(1, max(1, int(max_pages)) + 1):
        url = f"{NAVER_KRX_GOLD_PRICES_URL}?page={page}&pageSize={KRX_HISTORY_PAGE_SIZE}"
        try:
            items = curl_json(url, retries=2, timeout=20)
        except Exception as e:  # noqa: BLE001
            print(f"[krx] 일별 시세 {page}페이지 조회 실패: {e}", file=sys.stderr)
            break
        if not isinstance(items, list) or not items:
            break
        for it in items:
            if not isinstance(it, dict):
                continue
            d = str(it.get("localTradedAt") or "")[:10]
            px = _parse_krw_int(it.get("closePrice"))
            if re.fullmatch(r"\d{4}-\d{2}-\d{2}", d) and px and px > 0 and d not in out:
                out[d] = px
        if len(items) < KRX_HISTORY_PAGE_SIZE:
            break
    return out


def _krx_status_label(status: str) -> str:
    s = (status or "").upper()
    if s == "PREOPEN":
        return "KRX 전일 종가 (실제 체결가)"
    if s == "OPEN":
        return "KRX 금시장 실시간 체결가"
    if s in ("CLOSE", "POSTCLOSE"):
        return "KRX 장마감 종가 (실제 체결가)"
    return "KRX 금시장 실제 체결가"


def fetch_live_quote(store: Store | None = None) -> dict:
    """실시간 기준가 — KRX 실제 체결가(네이버 증권) 우선, 실패 시 Yahoo 이론가 대체 표시.

    반환 dict: price(메인 기준가) · krx_price(실제) · theory_price(이론 환산) · premium_pct · premium_krw ·
              source · source_label · is_fallback.
    """
    now = now_iso()
    g = fetch_intraday_last("GC=F")
    k = fetch_intraday_last("KRW=X")
    theory = gc.theory_price_krw(g["price"], k["price"]) if (g and k) else None
    gold_usd = g["price"] if g else None
    usdkrw = k["price"] if k else None
    ts = max(g["ts"], k["ts"]) if (g and k) else int(time.time())
    krx = fetch_krx_gold_quote()

    if krx and krx.get("price"):
        price = int(krx["price"])
        prem_pct = round(gc.premium_pct(price, theory), 4) if theory else None
        prem_krw = int(price - theory) if theory else None
        status = krx.get("market_status") or ""
        return {
            "price": price, "krx_price": price, "theory_price": theory,
            "premium_pct": prem_pct, "premium_krw": prem_krw,
            "gold_usd": gold_usd, "usdkrw": usdkrw,
            "quote_time": now, "quote_hm": now_kst().strftime("%H:%M"),
            "krx_traded_at": krx.get("traded_at"), "krx_market_status": status,
            "source": "krx_live", "source_label": _krx_status_label(status),
            "is_fallback": False, "fetched_at": now,
        }

    if g and k and theory:
        t_kst = dt.datetime.fromtimestamp(ts, KST)
        return {
            "price": theory, "krx_price": None, "theory_price": theory,
            "premium_pct": None, "premium_krw": None,
            "gold_usd": gold_usd, "usdkrw": usdkrw,
            "quote_time": t_kst.isoformat(timespec="seconds"), "quote_hm": t_kst.strftime("%H:%M"),
            "source": "theoretical_live", "source_label": "이론가 대체 표시 (KRX 시세 조회 불가 · Yahoo 이론 환산)",
            "is_fallback": True, "fetched_at": now,
        }

    if store is not None:
        try:
            row = store.query("SELECT trade_date, gold_krw, gold_krw_krx, gold_krw_theory, gold_usd, usdkrw FROM daily_prices WHERE is_trading_day = 1 ORDER BY trade_date DESC LIMIT 1")
        except Exception:  # noqa: BLE001 — 0003 이전 스키마
            row = store.query("SELECT trade_date, gold_krw, gold_usd, usdkrw FROM daily_prices ORDER BY trade_date DESC LIMIT 1")
        if row:
            r = row[0]
            krx_px = r.get("gold_krw_krx") if hasattr(r, "get") else None
            th = r.get("gold_krw_theory") if hasattr(r, "get") else None
            main_px = int(r["gold_krw"])
            prem = round(gc.premium_pct(krx_px, th), 4) if (krx_px and th) else None
            if krx_px:
                label = f"KRX 종가 ({r['trade_date']}) 폴백"
                return {
                    "price": main_px, "krx_price": int(krx_px), "theory_price": int(th) if th else None,
                    "premium_pct": prem, "premium_krw": (main_px - int(th)) if th else None,
                    "gold_usd": r.get("gold_usd"), "usdkrw": r.get("usdkrw"),
                    "quote_time": now, "quote_hm": now_kst().strftime("%H:%M"),
                    "source": "krx_close_fallback", "source_label": label,
                    "is_fallback": False, "fetched_at": now,
                }
            return {
                "price": main_px, "krx_price": None, "theory_price": main_px,
                "premium_pct": None, "premium_krw": None,
                "gold_usd": r.get("gold_usd"), "usdkrw": r.get("usdkrw"),
                "quote_time": now, "quote_hm": now_kst().strftime("%H:%M"),
                "source": "daily_close_fallback",
                "source_label": f"이론가 대체 표시 (직전 일봉 종가 {r['trade_date']} 폴백)",
                "is_fallback": True, "fetched_at": now,
            }
    raise RuntimeError("실시간 시세를 가져오지 못했고 폴백 데이터도 없습니다.")


# ---------------------------------------------------------------------------
# 일봉 병합 + 지표 + 정량 스코어
# ---------------------------------------------------------------------------
def build_daily_rows() -> list[dict]:
    """최근 2년 일봉 수집 → 지표 계산 → 최근 1년(약 251거래일) 반환. KRX 휴장일은 제외.

    메인 기준가(gold_krw)는 KRX 금시장 실제 종가(gold_krw_krx)를 쓴다.
    Yahoo 이론기(gold_krw_theory)는 괴리율(premium_pct) 계산과 KRX 실패일 폴백용으로 함께 저장한다.
    """
    raw = {k: fetch_yahoo_daily(sym, "2y") for k, sym in YAHOO_SYMBOLS.items()}
    krx_daily = fetch_krx_gold_daily()   # {'YYYY-MM-DD': 원/g} — 실패 시 비어 있을 수 있음
    base_dates = sorted(d for d in raw["gold_usd"] if krx.is_trading_day(d))
    aligned = []
    for d in base_dates:
        if d not in raw["usdkrw"]:
            continue
        row = {
            "trade_date": d.isoformat(),
            "gold_usd": round(float(raw["gold_usd"][d]), 4),
            "usdkrw": round(float(raw["usdkrw"][d]), 4),
        }
        for k in ("dxy", "us10y", "vix"):
            prior = [x for x in raw[k] if x <= d]
            row[k] = round(float(raw[k][max(prior)]), 4) if prior else None
        theory = gc.theory_price_krw(row["gold_usd"], row["usdkrw"])
        krx_px = krx_daily.get(d.isoformat())
        row["gold_krw_theory"] = theory
        if krx_px and krx_px > 0:
            row["gold_krw"] = int(krx_px)
            row["gold_krw_krx"] = int(krx_px)
            row["premium_pct"] = round(gc.premium_pct(int(krx_px), theory), 4)
            row["price_source"] = "krx"
        else:
            row["gold_krw"] = theory
            row["gold_krw_krx"] = None
            row["premium_pct"] = None
            row["price_source"] = "theoretical"
        row["is_trading_day"] = 1
        aligned.append(row)

    # 지표 (룩어헤드 없음: 각 행은 그날까지의 데이터만 사용)
    for i, r in enumerate(aligned):
        r["mom5_pct"] = round((r["gold_krw"] / aligned[i - 5]["gold_krw"] - 1) * 100, 4) if i >= 5 else None
        r["mom20_pct"] = round((r["gold_krw"] / aligned[i - 20]["gold_krw"] - 1) * 100, 4) if i >= 20 else None
        r["fx10_pct"] = round((r["usdkrw"] / aligned[i - 10]["usdkrw"] - 1) * 100, 4) if i >= 10 else None
        r["dxy10_pct"] = (round((r["dxy"] / aligned[i - 10]["dxy"] - 1) * 100, 4)
                          if i >= 10 and r["dxy"] is not None and aligned[i - 10]["dxy"] else None)
        r["us10y_bp"] = (round((r["us10y"] - aligned[i - 10]["us10y"]) * 100, 4)
                         if i >= 10 and r["us10y"] is not None and aligned[i - 10]["us10y"] is not None else None)
        rets = []
        for k in range(max(1, i - 19), i + 1):
            prev = aligned[k - 1]["gold_krw"]
            if prev:
                rets.append((aligned[k]["gold_krw"] / prev - 1) * 100)
        r["vol20_pct"] = round(_pstdev(rets), 4) if len(rets) >= 10 else None
        q, _parts = gc.compute_quant_score({**r, "premium_pct": None})
        r["quant_score"] = q

    last_date = dt.date.fromisoformat(aligned[-1]["trade_date"])
    cutoff = (last_date - dt.timedelta(days=365)).isoformat()
    return [r for r in aligned if r["trade_date"] > cutoff]


def _pstdev(vals: list[float]) -> float:
    if not vals:
        return 0.0
    m = sum(vals) / len(vals)
    return (sum((v - m) ** 2 for v in vals) / len(vals)) ** 0.5


def upsert_daily_prices(store: Store, rows: list[dict], now: str, protect_existing: bool = False) -> int:
    """일봉 적재. protect_existing=True(09:00 이후 지연 premarket)면 이미 저장된 과거 확정 종가 행은
    덮어쓰지 않고(INSERT OR IGNORE) 누락 행만 채운다 — 불필요한 전체 일봉 재기록 방지(v2.2.0)."""
    cols = ["trade_date", "gold_usd", "usdkrw", "dxy", "us10y", "vix", "gold_krw", "gold_krw_krx",
            "gold_krw_theory", "premium_pct", "price_source", "mom5_pct", "mom20_pct", "fx10_pct", "dxy10_pct",
            "us10y_bp", "vol20_pct", "quant_score", "is_trading_day", "updated_at"]
    data = [[r.get(c, 1 if c == "is_trading_day" else None) for c in cols[:-1]] + [now] for r in rows]
    return store.multi_insert("daily_prices", cols, data, chunk=40, ignore=protect_existing)


# ---------------------------------------------------------------------------
# 뉴스 수집 (Google News RSS) + 감성
# ---------------------------------------------------------------------------
def _strip_html(s: str) -> str:
    s = re.sub(r"<[^>]+>", " ", s or "")
    s = html.unescape(s)
    return re.sub(r"\s+", " ", s).strip()


# ---------------------------------------------------------------------------
# 뉴스 후처리 — 중복 제거(정규화 제목·출처·±24시간) + 한글 제목(title_ko) 배치 번역
#   v2.2.3: 영문 제목을 청크(최대 20건·2,000자) 단위로 '\n' 줄바꿈 묶음으로 1~2회 배치 호출해
#           한 번에 번역한다(1건당 1회 호출 금지). 실패·파싱 불일치 시에만 분할 재시도 →
#           MyMemory 폴백 → 그래도 실패한 항목만 title_ko=None(원제 표시)으로 두고 수집은 계속.
# ---------------------------------------------------------------------------
_KOREAN_RE = re.compile(r"[가-힣]")
_LATIN_RE = re.compile(r"[A-Za-z]")

# 무료 번역 엔드포인트(키 불필요) — 배치(청크) 호출 설정
TRANSLATE_TIMEOUT = 10
TRANSLATE_CHUNK_MAX_CHARS = 2000   # 청크당 최대 글자 수 (1,500~2,500 범위)
TRANSLATE_CHUNK_MAX_ITEMS = 20     # 청크당 최대 제목 수 (15~25 범위)
TRANSLATE_MAX_ITEMS_PER_RUN = 80   # 1회 실행에서 번역 시도할 최대 항목 수
MYMEMORY_CHUNK_MAX_CHARS = 420     # MyMemory q 한도(500자) 안전 여유
GTX_URL = "https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=ko&dt=t&q="
MYMEMORY_URL = "https://api.mymemory.translated.net/get?"

_translation_cache: dict[str, str] = {}


def _new_translate_state() -> dict:
    return {"api_calls": 0, "chunks": 0, "items": 0, "translated": 0, "failed": 0,
            "existing": 0, "cache_hits": 0, "gtx_ok": True, "mymemory_ok": True}


_translate_state: dict = _new_translate_state()


def reset_translate_state(clear_cache: bool = False) -> None:
    """번역 호출 횟수·가용 플래그 초기화(캐시는 clear_cache=True 일 때만 비움)."""
    _translate_state.clear()
    _translate_state.update(_new_translate_state())
    if clear_cache:
        _translation_cache.clear()


def get_translate_stats() -> dict:
    """이번 실행의 번역 호출 요약 — translate_api_calls 로 실제 호출 횟수를 남긴다."""
    s = _translate_state
    return {
        "translate_api_calls": s["api_calls"],
        "translate_chunks": s["chunks"],
        "translate_items": s["items"],
        "translate_translated": s["translated"],
        "translate_failed": s["failed"],
        "translate_existing": s["existing"],
        "translate_cache_hits": s["cache_hits"],
    }


def korean_ratio(text: str) -> float:
    """제목의 한글 비중(한글 글자 / 한글+라틴 글자). 0.3 이상이면 이미 한글 제목으로 본다."""
    t = str(text or "")
    ko = len(_KOREAN_RE.findall(t))
    la = len(_LATIN_RE.findall(t))
    if ko + la == 0:
        return 0.0
    return ko / float(ko + la)


def is_korean_title(text: str) -> bool:
    return korean_ratio(text) >= 0.3


def normalize_news_title(title: str) -> str:
    """중복 비교용 정규화 제목 — NFKC·소문자·공백/구두점/말줄임 제거."""
    t = unicodedata.normalize("NFKC", _strip_html(title or "")).lower()
    return re.sub(r"[^0-9a-z가-힣]+", "", t)


def _parse_published(ts) -> dt.datetime | None:
    if not ts:
        return None
    try:
        d = dt.datetime.fromisoformat(str(ts).replace("Z", "+00:00"))
        if d.tzinfo is None:
            d = d.replace(tzinfo=KST)
        return d
    except Exception:  # noqa: BLE001
        return None


def is_duplicate_news(a: dict, b: dict) -> bool:
    """정규화 제목 일치 + 출처 일치 + 발행 시각 ±24시간 이내면 같은 기사 중복으로 본다."""
    ta, tb = normalize_news_title(a.get("title")), normalize_news_title(b.get("title"))
    if not ta or not tb or ta != tb:
        return False
    sa = str(a.get("source") or "").strip().lower()
    sb = str(b.get("source") or "").strip().lower()
    if sa and sb and sa != sb:
        return False
    pa, pb = _parse_published(a.get("published_at")), _parse_published(b.get("published_at"))
    if pa and pb and abs((pa - pb).total_seconds()) > 24 * 3600:
        return False
    return True


def dedupe_news_items(items: list[dict]) -> list[dict]:
    """최신 발행 순으로 정렬한 뒤 중복 기사(제목 정규화·출처·±24시간)를 제거한다."""
    ordered = sorted(items, key=lambda x: x.get("published_at") or "", reverse=True)
    kept: list[dict] = []
    for it in ordered:
        if any(is_duplicate_news(it, k) for k in kept):
            continue
        kept.append(it)
    return kept


class _TranslateError(Exception):
    """번역 실패 공통 예외 — 수집 파이프라인 밖으로는 전파하지 않는다."""


class _TranslateHttpError(_TranslateError):
    """HTTP 429·타임아웃·네트워크·사용 불가 응답."""


class _TranslateParseError(_TranslateError):
    """응답 줄 수/형식이 입력 제목과 맞지 않음."""


def _clean_title_line(text: str) -> str:
    return re.sub(r"\s+", " ", _strip_html(str(text or ""))).strip()


def _split_translated_lines(raw: str, expected: int) -> list[str]:
    """번역 응답 텍스트를 '\n' 줄 단위로 나눠 입력 제목 수(expected)와 정확히 일치하는지 검증."""
    text = str(raw or "").replace("\r\n", "\n").replace("\r", "\n")
    lines = [_clean_title_line(x) for x in text.split("\n")]
    while lines and not lines[0]:
        lines.pop(0)
    while lines and not lines[-1]:
        lines.pop()
    if len(lines) != expected or any(not x for x in lines):
        raise _TranslateParseError(f"줄 수 불일치: 기대 {expected} · 응답 {len(lines)}")
    return [x[:300] for x in lines]


def _chunk_english_titles(titles: list[str], max_chars: int = TRANSLATE_CHUNK_MAX_CHARS,
                          max_items: int = TRANSLATE_CHUNK_MAX_ITEMS) -> list[list[str]]:
    """제목을 순서대로 묶어 글자 수·건수 한도(청크당 최대 2,000자·20건) 이내 청크로 나눈다."""
    chunks: list[list[str]] = []
    cur: list[str] = []
    cur_len = 0
    for t in titles:
        add = len(t) + (1 if cur else 0)
        if cur and (len(cur) >= max_items or cur_len + add > max_chars):
            chunks.append(cur)
            cur, cur_len = [], 0
        cur.append(t)
        cur_len += add
    if cur:
        chunks.append(cur)
    return chunks


def _translate_http_json(url: str):
    """번역 엔드포인트 1회 HTTP 호출 — 호출 횟수를 누적하고 실패는 _TranslateHttpError 로 올린다."""
    _translate_state["api_calls"] += 1
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0", "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=TRANSLATE_TIMEOUT) as r:
            return json.loads(r.read().decode("utf-8", "replace"))
    except Exception as e:  # noqa: BLE001 — HTTP 429·타임아웃·JSON 오류 모두 폴백 대상
        raise _TranslateHttpError(f"{type(e).__name__}: {e}") from e


def _gtx_translate_batch(titles: list[str]) -> list[str]:
    """Google gtx 1회 호출로 제목 묶음 전체를 번역한다('\n' 줄바꿈으로 묶음)."""
    q = "\n".join(titles)
    data = _translate_http_json(GTX_URL + urllib.parse.quote(q))
    parts = data[0] if isinstance(data, list) and data else None
    if not isinstance(parts, list) or not parts:
        raise _TranslateParseError("gtx 응답 형식 불일치")
    joined = "".join(str(p[0]) for p in parts if isinstance(p, list) and p and p[0])
    return _split_translated_lines(joined, len(titles))


def _mymemory_translate_batch(titles: list[str]) -> list[str]:
    """MyMemory 폴백 1회 호출(청크 글자 수 ≤ 420자)."""
    q = "\n".join(titles)
    if len(q) > 450:  # 비정상적으로 긴 단건 제목도 MyMemory 쿼리 한도(500자) 안으로
        q = q[:450]
    data = _translate_http_json(MYMEMORY_URL + urllib.parse.urlencode({"q": q, "langpair": "en|ko"}))
    if not isinstance(data, dict):
        raise _TranslateParseError("MyMemory 응답 형식 불일치")
    if data.get("quotaFinished"):
        raise _TranslateHttpError("MyMemory quotaFinished")
    txt = str((data.get("responseData") or {}).get("translatedText") or "")
    up = txt.upper()
    if not txt or "MYMEMORY WARNING" in up or "QUERY LENGTH LIMIT" in up or "INVALID" in up[:20]:
        raise _TranslateHttpError("MyMemory 사용 불가 응답")
    return _split_translated_lines(txt, len(titles))


def _translate_batch_resilient(titles: list[str], allow_split: bool = True) -> list[str | None]:
    """청크 하나를 번역: Google gtx 1회 → 파싱 불일치 시 절반 분할 1회 재시도 → MyMemory 폴백 → 실패 None."""
    if not titles:
        return []
    if _translate_state["gtx_ok"]:
        try:
            return _gtx_translate_batch(titles)
        except _TranslateParseError as e:
            if allow_split and len(titles) > 1:
                mid = len(titles) // 2
                return (_translate_batch_resilient(titles[:mid], allow_split=False)
                        + _translate_batch_resilient(titles[mid:], allow_split=False))
            print(f"[news] gtx 줄 수 불일치({e}) — MyMemory 폴백", file=sys.stderr)
        except _TranslateHttpError as e:
            _translate_state["gtx_ok"] = False
            print(f"[news] Google gtx 실패 — 이번 실행은 MyMemory 폴백: {e}", file=sys.stderr)
    # 2차: MyMemory 폴백
    return _mymemory_resilient(titles)


def _mymemory_resilient(titles: list[str]) -> list[str | None]:
    """MyMemory 폴백 — 420자 한도로 배치 청크 분할(줄 수 불일치 시 절반 분할). 실패 항목만 None."""
    if not titles:
        return []
    if not _translate_state["mymemory_ok"]:
        return [None] * len(titles)
    total = sum(len(t) for t in titles) + max(0, len(titles) - 1)
    if total > MYMEMORY_CHUNK_MAX_CHARS and len(titles) > 1:
        out: list[str | None] = []
        for group in _chunk_english_titles(titles, max_chars=MYMEMORY_CHUNK_MAX_CHARS, max_items=len(titles)):
            out.extend(_mymemory_resilient(group))
        return out
    try:
        return _mymemory_translate_batch(titles)
    except _TranslateParseError:
        if len(titles) > 1:
            mid = len(titles) // 2
            return _mymemory_resilient(titles[:mid]) + _mymemory_resilient(titles[mid:])
        return [None]
    except _TranslateHttpError as e:
        _translate_state["mymemory_ok"] = False
        print(f"[news] MyMemory 폴백 실패 — 남은 항목은 title_ko=None: {e}", file=sys.stderr)
        return [None] * len(titles)


def fill_title_ko_batch(items: list[dict], max_n: int = TRANSLATE_MAX_ITEMS_PER_RUN) -> int:
    """영문 제목을 모아 배치(청크) 번역으로 title_ko 를 채운다(list 항목을 제자리 수정).

    - 이미 title_ko 가 있는 항목은 보존(재번역 안 함), 한국어 제목은 호출 대상에서 제외(None 유지).
    - 영문 제목은 순서대로 청크(최대 20건·2,000자)로 묶어 청크당 1회 호출한다.
    - 실패·파싱 불일치 항목만 title_ko=None 폴백. 반환값은 title_ko 가 있는 항목 수.
    """
    reset_translate_state()
    filled = 0
    pending: list[tuple[dict, str]] = []
    for it in items:
        existing = it.get("title_ko")
        if existing and str(existing).strip():
            it["title_ko"] = str(existing).strip()
            _translate_state["existing"] += 1
            filled += 1
            continue
        title = _clean_title_line(str(it.get("title") or ""))
        if not title or is_korean_title(title):
            it["title_ko"] = None
            continue
        if len(pending) >= max_n:
            it["title_ko"] = None
            continue
        pending.append((it, title))
    if not pending:
        return filled
    _translate_state["items"] = len(pending)
    results: list[str | None] = [None] * len(pending)
    todo: list[tuple[int, str]] = []
    for i, (_it, title) in enumerate(pending):
        if title in _translation_cache:
            results[i] = _translation_cache[title]
            _translate_state["cache_hits"] += 1
        else:
            todo.append((i, title))
    chunks = _chunk_english_titles([t for _, t in todo])
    pos = 0
    for chunk in chunks:
        idxs = [i for i, _t in todo[pos:pos + len(chunk)]]
        pos += len(chunk)
        _translate_state["chunks"] += 1
        outs = _translate_batch_resilient(chunk)
        for i, ko in zip(idxs, outs):
            results[i] = ko
            if ko:
                _translation_cache[pending[i][1]] = ko
    for (it, _title), ko in zip(pending, results):
        it["title_ko"] = ko
        if ko:
            _translate_state["translated"] += 1
            filled += 1
        else:
            _translate_state["failed"] += 1
    return filled


def collect_news() -> list[dict]:
    import feedparser  # 지연 임포트
    items_by_hash: dict[str, dict] = {}
    reset_translate_state()
    collected_at = now_iso()
    for lang, q in NEWS_QUERIES:
        if lang == "ko":
            url = ("https://news.google.com/rss/search?q=" + urllib.parse.quote(q)
                   + "&hl=ko&gl=KR&ceid=KR:ko")
        else:
            url = ("https://news.google.com/rss/search?q=" + urllib.parse.quote(q)
                   + "&hl=en-US&gl=US&ceid=US:en")
        try:
            raw = http_get_bytes(url, retries=2, timeout=25)
            feed = feedparser.parse(raw)
        except Exception as e:  # noqa: BLE001
            print(f"[news] query 실패: {q} ({e})", file=sys.stderr)
            continue
        count = 0
        for e in feed.entries:
            link = (e.get("link") or "").strip()
            title = _strip_html(e.get("title") or "")
            if not link or not title:
                continue
            src = ""
            src_obj = e.get("source")
            if isinstance(src_obj, dict):
                src = src_obj.get("title") or ""
            if src and title.endswith(" - " + src):
                title = title[: -(len(src) + 3)].strip()
            pp = e.get("published_parsed") or e.get("updated_parsed")
            if pp:
                pub = dt.datetime(*pp[:6], tzinfo=dt.timezone.utc).astimezone(KST)
                published_at = pub.isoformat(timespec="seconds")
            else:
                pub = None
                published_at = None
            # 14일보다 오래된 기사는 제외
            if pub and (now_kst() - pub).days > 14:
                continue
            url_hash = hashlib.sha256(link.encode("utf-8")).hexdigest()[:16]
            if url_hash in items_by_hash:
                continue
            score, kws, label = gc.score_text_sentiment(title)
            items_by_hash[url_hash] = {
                "url_hash": url_hash, "title": title, "link": link, "source": src,
                "published_at": published_at, "query": q, "lang": lang,
                "summary": _heuristic_summary(label, kws),
                "sentiment_score": score, "sentiment_label": label,
                "keywords": json.dumps(kws, ensure_ascii=False),
                "collected_at": collected_at,
            }
            count += 1
            if count >= MAX_NEWS_PER_QUERY:
                break
        time.sleep(0.4)

    items = list(items_by_hash.values())
    items.sort(key=lambda x: x.get("published_at") or "", reverse=True)
    # v2.2.0 — 링크(url_hash)가 달라도 제목(정규화)·출처·±24시간이 같으면 같은 기사로 묶어 중복 제거
    items = dedupe_news_items(items)
    items = items[:MAX_NEWS_ITEMS]

    # v2.2.3 — 영문 제목 배치 번역(title_ko): 청크당 1회 호출, 실패 건만 NULL 폴백 — 수집은 계속.
    try:
        fill_title_ko_batch(items)
    except Exception as e:  # noqa: BLE001
        print(f"[news] title_ko 배치 번역 건너뜀: {e}", file=sys.stderr)
    for it in items:
        it.setdefault("title_ko", None)
    st = get_translate_stats()
    print(f"[news] title_ko 배치 번역: 영문 {st['translate_items']}건 → 청크 {st['translate_chunks']}개 · "
          f"API 호출 {st['translate_api_calls']}회 (성공 {st['translate_translated']} · 실패 {st['translate_failed']})",
          file=sys.stderr)

    # 선택: LLM(Gemini/Groq)으로 상위 20건 요약·감성 보강 (실패해도 휴리스틱 유지)
    try:
        enrich_with_llm(items[:20])
    except Exception as e:  # noqa: BLE001
        print(f"[news] LLM 보강 건너뜀: {e}", file=sys.stderr)
    return items


def _heuristic_summary(label: str, kws: list[str]) -> str:
    if kws:
        cleaned = [k[1:] if k[0] in "+-" else k for k in kws[:4]]
        tone = {"호재": "긍정 신호", "악재": "부정 신호", "중립": "혼조 신호"}[label]
        return f"헤드라인 키워드({', '.join(cleaned)}) 기준 {tone}"
    return "뚜렷한 방향성 키워드 없음 · 중립"


def enrich_with_llm(items: list[dict]) -> None:
    """GEMINI_API_KEY 또는 GROQ_API_KEY 가 있을 때만 동작. JSON 배열로 요약·점수 보강."""
    gemini = os.environ.get("GEMINI_API_KEY", "").strip()
    groq = os.environ.get("GROQ_API_KEY", "").strip()
    if not items or (not gemini and not groq):
        return
    import httpx
    headlines = [{"i": i, "t": it["title"][:180]} for i, it in enumerate(items)]
    prompt = (
        "You are a gold & macro market news analyst. For each headline return a JSON array of objects "
        "{\"i\": index, \"score\": number -100..100 (positive = bullish for gold price, negative = bearish), "
        "\"label\": \"호재\"|\"악재\"|\"중립\", \"summary\": one short Korean sentence (<=60 chars)}. "
        "Return ONLY JSON.\nHEADLINES=" + json.dumps(headlines, ensure_ascii=False)
    )
    text = ""
    if gemini:
        r = httpx.post(
            f"https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key={gemini}",
            json={"contents": [{"parts": [{"text": prompt}]}],
                  "generationConfig": {"responseMimeType": "application/json", "temperature": 0.1}},
            timeout=30)
        r.raise_for_status()
        text = r.json()["candidates"][0]["content"]["parts"][0]["text"]
    else:
        r = httpx.post(
            "https://api.groq.com/openai/v1/chat/completions",
            headers={"Authorization": f"Bearer {groq}"},
            json={"model": "openai/gpt-oss-120b", "temperature": 0.1,
                  "response_format": {"type": "json_object"},
                  "messages": [{"role": "user", "content": prompt}]},
            timeout=30)
        r.raise_for_status()
        text = r.json()["choices"][0]["message"]["content"]
    m = re.search(r"\[.*\]", text, re.S)
    arr = json.loads(m.group(0) if m else text)
    if isinstance(arr, dict):
        arr = arr.get("items") or arr.get("results") or []
    for row in arr:
        try:
            idx = int(row.get("i"))
            if 0 <= idx < len(items):
                sc = float(row.get("score"))
                items[idx]["sentiment_score"] = round(gc.clamp(sc), 1)
                lab = row.get("label")
                items[idx]["sentiment_label"] = lab if lab in ("호재", "악재", "중립") else (
                    "호재" if sc >= 15 else "악재" if sc <= -15 else "중립")
                if row.get("summary"):
                    items[idx]["summary"] = str(row["summary"])[:140]
        except Exception:  # noqa: BLE001
            continue


def upsert_news(store: Store, items: list[dict]) -> int:
    """뉴스 저장(v2.2.3: 생성된 title_ko 저장·기존 title_ko 보존 + 정규화 제목·출처·±24시간 중복 기사는 저장하지 않음)."""
    if not items:
        return 0
    try:
        existing = store.query("SELECT url_hash, title, source, published_at, title_ko FROM news")
    except Exception:  # noqa: BLE001 — 0006 이전 스키마(title_ko 컬럼 없음) 호환
        try:
            existing = store.query("SELECT url_hash, title, source, published_at FROM news")
        except Exception:  # noqa: BLE001
            existing = []
    existing_by_hash = {r.get("url_hash"): r for r in existing}
    known = [r for r in existing if r.get("url_hash")]
    kept: list[dict] = []
    seen_urls: set[str] = set()
    for it in dedupe_news_items(items):
        uh = it.get("url_hash")
        if uh in seen_urls:
            continue
        seen_urls.add(uh)
        # 같은 url_hash  이미 있는 행은 갱신(REPLACE) 허용, 다른 링크의 동일 기사 중복만 건너뜀
        others = [r for r in known if r.get("url_hash") != uh]
        if any(is_duplicate_news(it, r) for r in others):
            continue
        if any(is_duplicate_news(it, k) for k in kept):
            continue
        kept.append(it)
    if not kept:
        return 0
    cols = ["url_hash", "title", "title_ko", "link", "source", "published_at", "query", "lang", "summary",
            "sentiment_score", "sentiment_label", "keywords", "collected_at"]
    # v2.2.3 — 생성된 title_ko 를 저장하되, 기존 행의 title_ko 가 있으면 보존(NULL 덮어쓰기 금지).
    rows: list[list] = []
    for it in kept:
        prev = existing_by_hash.get(it.get("url_hash")) or {}
        new_ko = it.get("title_ko")
        new_ko = str(new_ko).strip() if new_ko is not None and str(new_ko).strip() else None
        prev_ko = prev.get("title_ko")
        prev_ko = str(prev_ko).strip() if prev_ko is not None and str(prev_ko).strip() else ""
        ko = prev_ko or new_ko
        it["title_ko"] = ko
        rows.append([ko if c == "title_ko" else it.get(c) for c in cols])
    return store.multi_insert("news", cols, rows, chunk=20)


# ---------------------------------------------------------------------------
# 신호 생성
# ---------------------------------------------------------------------------
def build_signal(latest: dict, news_score: float, news_count: int, news_items: list[dict],
                 now: str, settings: dict) -> dict:
    quant = float(latest["quant_score"])
    comp = gc.composite_score(quant, news_score)
    code, label = gc.classify_signal(comp)
    vol = latest.get("vol20_pct")
    e = gc.expected_move_pct(comp, vol)
    signed, low, high = gc.expected_range_pct(comp, vol)
    ind = {**latest, "premium_pct": latest.get("premium_pct")}
    _q, parts = gc.compute_quant_score(ind)
    slip_on = settings["slippage_enabled"]
    slip_pct = settings["slippage_pct"]
    friction = round(gc.friction_pct(slip_pct, slip_on), 2)
    # 표시(소수 둘째 자리)와 같은 반올림 기준으로 초과/미달을 판정("0.00%p · 수수료 초과" 모순 제거)
    e_r = round(e, 2)
    fee_edge, passes_fee, passes_friction = gc.fee_pass_flags(e, friction)
    reasons = gc.build_reasons(comp, quant, news_score, parts, ind, code, e,
                               slip_pct, slip_on, news_count)
    return {
        "as_of_date": latest["trade_date"],
        "generated_at": now,
        "price_basis": int(latest["gold_krw"]),
        "price_source": latest.get("price_source") or "theoretical",
        "composite_score": comp,
        "quant_score": round(quant, 2),
        "news_score": round(news_score, 2),
        "signal": code,
        "signal_label": label,
        "expected_move_pct": round(e, 2),
        "expected_signed_pct": signed,
        "expected_low_pct": low,
        "expected_high_pct": high,
        "fee_roundtrip_pct": gc.FEE_ROUNDTRIP_PCT,
        "fee_edge_pct": fee_edge,
        "friction_pct": friction,
        "passes_fee": passes_fee,
        "passes_friction": passes_friction,
        "confidence": round(min(100.0, abs(comp)), 1),
        "vol20_pct": vol,
        "reason1": reasons[0], "reason2": reasons[1], "reason3": reasons[2],
        "quant_json": json.dumps(parts, ensure_ascii=False),
        "news_meta_json": json.dumps({
            "count": news_count,
            "score": round(news_score, 2),
            "pos": sum(1 for x in news_items if (x.get("sentiment_score") or 0) >= 15),
            "neg": sum(1 for x in news_items if (x.get("sentiment_score") or 0) <= -15),
            "neu": sum(1 for x in news_items if -15 < (x.get("sentiment_score") or 0) < 15),
        }, ensure_ascii=False),
    }


def upsert_market_signal(store: Store, sig: dict) -> None:
    cols = ["id", "as_of_date", "generated_at", "price_basis", "price_source", "composite_score",
            "quant_score", "news_score", "signal", "signal_label", "expected_move_pct",
            "expected_signed_pct", "expected_low_pct", "expected_high_pct", "fee_roundtrip_pct",
            "fee_edge_pct", "friction_pct", "passes_fee", "passes_friction", "confidence",
            "vol20_pct", "reason1", "reason2", "reason3", "quant_json", "news_meta_json"]
    row = [1] + [sig.get(c) for c in cols[1:]]
    store.execute(
        f"INSERT OR REPLACE INTO market_signal ({', '.join(cols)}) VALUES ({', '.join(['?'] * len(cols))})",
        row)


# ---------------------------------------------------------------------------
# 설정·계좌·기준
# ---------------------------------------------------------------------------
DEFAULT_SETTINGS = {
    "slippage_enabled": True,
    "slippage_pct": gc.DEFAULT_SLIPPAGE_PCT,
    "slippage_min_krw": gc.DEFAULT_SLIPPAGE_MIN_KRW,
    "open_check_gap_pct": gc.DEFAULT_OPEN_GAP_GUARD_PCT,
}


def get_settings(store: Store) -> dict:
    s = dict(DEFAULT_SETTINGS)
    try:
        rows = store.query("SELECT key, value FROM app_settings")
    except Exception:  # noqa: BLE001
        rows = []
    for r in rows:
        k, v = r["key"], r["value"]
        if k in ("slippage_enabled",):
            s[k] = str(v) not in ("0", "false", "False", "")
        elif k in ("slippage_pct", "open_check_gap_pct"):
            try:
                s[k] = float(v)
            except Exception:  # noqa: BLE001
                pass
        elif k == "slippage_min_krw":
            try:
                s[k] = int(float(v))
            except Exception:  # noqa: BLE001
                pass
    return s


def ensure_forward_accounts(store: Store, start_date: str, initial: int = gc.DEFAULT_INITIAL_CAPITAL,
                            now: str | None = None) -> None:
    now = now or now_iso()
    for st in gc.STRATEGIES:
        store.execute(
            """INSERT OR IGNORE INTO forward_accounts
               (strategy_id, name, start_date, initial_capital, cash_krw, peak_equity, status, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, 'NORMAL', ?)""",
            (st["id"], st["name"], start_date, initial, initial, initial, now))


def ensure_risk_rules(store: Store, now: str | None = None) -> None:
    now = now or now_iso()
    for sid in gc.RISK_MANAGED_STRATEGIES:
        store.execute("INSERT OR IGNORE INTO risk_rules (strategy_id, updated_at) VALUES (?, ?)", (sid, now))


def _table_exists(store: Store, name: str) -> bool:
    try:
        rows = store.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", (name,))
        return bool(rows)
    except Exception:  # noqa: BLE001
        return False


def effective_morning_tp(store: Store) -> dict:
    """공용 자동매매 봇에 적용되는 아침 급등 목표가 (v2.1.0).

    로그인 사용자 설정(user_bot_states.morning_tp_enabled · morning_tp_pct) 중 가장 최근에 저장된 값을 쓰고,
    설정이 없으면 기본 +3.0%(활성)를 쓴다. 공용 벤치마크 계좌는 하나의 규칙으로 운용되므로 '가장 최근 저장된 목표가'가 적용된다.
    """
    default = {"enabled": bool(gc.DEFAULT_MORNING_TP_ENABLED), "pct": float(gc.DEFAULT_MORNING_TP_PCT), "source": "default"}
    if not _table_exists(store, "user_bot_states"):
        return default
    try:
        rows = store.query(
            "SELECT morning_tp_enabled, morning_tp_pct, updated_at FROM user_bot_states "
            "WHERE morning_tp_pct IS NOT NULL ORDER BY updated_at DESC, bot_id ASC LIMIT 1")
    except Exception:  # noqa: BLE001 — 0005 마이그레이션 전(컬럼 없음)
        return default
    if not rows:
        return default
    r = rows[0]
    try:
        pct = float(r["morning_tp_pct"])
    except Exception:  # noqa: BLE001
        return default
    if not (gc.MORNING_TP_MIN_PCT <= pct <= gc.MORNING_TP_MAX_PCT):
        return default
    en = r.get("morning_tp_enabled")
    return {"enabled": True if en is None else bool(int(en)), "pct": round(pct, 2), "source": "user"}


def evaluate_morning_tp(store: Store, date: str, price: int, ts: str, mtp: dict) -> list[dict]:
    """09:40 개장 체크 — 보유 중인 관리 봇(기준선 buy_hold 제외)이 평단 대비 +목표% 이상이면
    '아침 급등 목표 익절(morning_gap_tp)' 신호를 forward_morning_tp_signals 에 기록한다."""
    if not mtp.get("enabled") or not _table_exists(store, "forward_morning_tp_signals"):
        return []
    hits: list[dict] = []
    pct = float(mtp.get("pct") or gc.DEFAULT_MORNING_TP_PCT)
    for st in gc.STRATEGIES:
        if st["id"] not in gc.RISK_MANAGED_STRATEGIES:
            continue
        acct = load_account(store, st["id"])
        grams = int(acct.get("grams") or 0)
        avg_cost = float(acct.get("avg_cost") or 0.0)
        if grams <= 0 or avg_cost <= 0 or not price:
            continue
        target = avg_cost * (1.0 + pct / 100.0)
        if price < target:
            continue
        rise = round((price / avg_cost - 1.0) * 100.0, 4)
        target_price = int(round(target))
        note = (f"아침 급등 목표 익절 신호: {st['name']} 보유 {grams}g 평단 {avg_cost:,.0f}원 대비 "
                f"{rise:+.2f}% (목표 +{pct:.1f}% · {target_price:,}원) 도달 → 15:10 익절 매도")
        store.execute(
            """INSERT OR REPLACE INTO forward_morning_tp_signals
               (trade_date, strategy_id, checked_at, check_price, avg_cost, target_pct, target_price, rise_pct, status, note)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'triggered', ?)""",
            (date, st["id"], ts, int(price), round(avg_cost, 2), pct, target_price, rise, note))
        hits.append({"strategy_id": st["id"], "rise_pct": rise, "target_pct": pct, "target_price": target_price, "note": note})
    return hits


def ensure_manual_account(store: Store, now: str | None = None) -> None:
    now = now or now_iso()
    store.execute(
        """INSERT OR IGNORE INTO manual_account (id, seed_krw, cash_krw, free_fill, updated_at)
           VALUES (1, ?, ?, 1, ?)""", (gc.DEFAULT_INITIAL_CAPITAL, gc.DEFAULT_INITIAL_CAPITAL, now))


def ensure_app_settings(store: Store, now: str | None = None) -> None:
    now = now or now_iso()
    rows = [("slippage_enabled", "1"), ("slippage_pct", "0.05"),
            ("slippage_min_krw", "10"), ("open_check_gap_pct", "1.5")]
    for k, v in rows:
        store.execute("INSERT OR IGNORE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)", (k, v, now))


def get_rules(store: Store, strategy_id: str) -> dict:
    rows = store.query("SELECT * FROM risk_rules WHERE strategy_id = ?", (strategy_id,))
    return gc.merge_risk_rules(rows[0] if rows else None)


def load_account(store: Store, strategy_id: str) -> dict:
    rows = store.query("SELECT * FROM forward_accounts WHERE strategy_id = ?", (strategy_id,))
    if not rows:
        ensure_forward_accounts(store, kst_today_str())
        rows = store.query("SELECT * FROM forward_accounts WHERE strategy_id = ?", (strategy_id,))
    return dict(rows[0])


ACCOUNT_UPDATE_COLS = ["cash_krw", "grams", "avg_cost", "realized_pnl_krw", "total_fees_krw",
                       "trade_count", "last_trade_date", "last_buy_price", "tranche_count",
                       "consecutive_stops", "cooldown_days_left", "defensive", "fee_brake",
                       "paused", "pause_code", "pause_reason", "paused_at", "peak_equity",
                       "risk_baseline_equity", "resumed_at", "status", "updated_at"]


def save_account(store: Store, acct: dict) -> None:
    sets = ", ".join(f'"{c}" = ?' for c in ACCOUNT_UPDATE_COLS)
    vals = [acct.get(c) for c in ACCOUNT_UPDATE_COLS]
    store.execute(f"UPDATE forward_accounts SET {sets} WHERE strategy_id = ?", vals + [acct["strategy_id"]])


def log_risk_event(store: Store, strategy_id: str, event_type: str, code: str, message: str,
                   trade_date: str | None, details: dict | None = None) -> None:
    store.execute(
        """INSERT INTO risk_events (strategy_id, event_at, trade_date, event_type, code, message, details_json)
           VALUES (?, ?, ?, ?, ?, ?, ?)""",
        (strategy_id, now_iso(), trade_date, event_type, code, message,
         json.dumps(details or {}, ensure_ascii=False)))


def log_pipeline_run(store: Store, job: str, trade_date: str, status: str, summary: dict,
                     trigger: str = "cron") -> None:
    if _has_column(store, "pipeline_runs", "trigger"):
        store.execute(
            "INSERT INTO pipeline_runs (job, trade_date, run_at, status, summary, trigger) VALUES (?, ?, ?, ?, ?, ?)",
            (job, trade_date, now_iso(), status, json.dumps(summary, ensure_ascii=False), trigger))
    else:
        store.execute(
            "INSERT INTO pipeline_runs (job, trade_date, run_at, status, summary) VALUES (?, ?, ?, ?, ?)",
            (job, trade_date, now_iso(), status, json.dumps(summary, ensure_ascii=False)))


def _has_column(store: Store, table: str, column: str) -> bool:
    try:
        return any(r.get("name") == column for r in store.query(f"PRAGMA table_info({table})"))
    except Exception:  # noqa: BLE001
        return False


def claim_job(store: Store, job: str, date: str, trigger: str = "cron", ttl_min: int = 15) -> str | None:
    """(job, date) 실행 잠금 — Python(GitHub Actions)과 JS(Pages Functions 소급 보정)가 같은 테이블을 공유한다.

    반환: 이 실행이 소유한 잠금 토큰(""). 0007 이전 DB(테이블 없음)는 잠금 없이 통과("").
    이미 다른 실행이 잡고 있으면 None. 15분 넘은 잠금은 크래시로 보고 회수한다.
    """
    if not _table_exists(store, "pipeline_claims"):
        return ""
    rows = store.query("SELECT claimed_at FROM pipeline_claims WHERE job = ? AND trade_date = ?", (job, date))
    if rows:
        try:
            claimed = dt.datetime.fromisoformat(str(rows[0]["claimed_at"]).split("|")[0])
            if (now_kst() - claimed) <= dt.timedelta(minutes=ttl_min):
                return None
        except Exception:  # noqa: BLE001
            pass
        store.execute("DELETE FROM pipeline_claims WHERE job = ? AND trade_date = ?", (job, date))
    tok = f"{now_iso()}|{trigger}|{os.urandom(6).hex()}"
    store.execute(
        "INSERT OR IGNORE INTO pipeline_claims (job, trade_date, claimed_at, trigger) VALUES (?, ?, ?, ?)",
        (job, date, tok, trigger))
    got = store.query("SELECT claimed_at FROM pipeline_claims WHERE job = ? AND trade_date = ?", (job, date))
    return tok if (got and str(got[0]["claimed_at"]) == tok) else None


def release_job(store: Store, job: str, date: str, tok: str | None) -> None:
    if tok is None or not tok or not _table_exists(store, "pipeline_claims"):
        return
    store.execute("DELETE FROM pipeline_claims WHERE job = ? AND trade_date = ? AND claimed_at = ?", (job, date, tok))


def job_completed(store: Store, job: str, date: str) -> bool:
    """해당 거래일·단계가 이미 정상 완료(ok)됐는지 — 중복 체결·정산 방지 멱등 가드."""
    rows = store.query(
        "SELECT 1 AS x FROM pipeline_runs WHERE job = ? AND trade_date = ? AND status = 'ok' LIMIT 1", (job, date))
    return bool(rows)


def get_close_price_for_date(store: Store, date: str) -> tuple[int | None, str | None]:
    """해당 거래일 KRX 종가(실제 체결가) — ① 저장된 daily_prices → ② 네이버 증권 금현물 일별 종가 이력.

    소급 보정(catch-up)이 '지금 시세'가 아니라 그 거래일의 확정 종가로 체결·정산하도록 쓴다.
    """
    try:
        rows = store.query(
            "SELECT gold_krw, gold_krw_krx FROM daily_prices WHERE trade_date = ? AND is_trading_day = 1", (date,))
    except Exception:  # noqa: BLE001 — 0003 이전 스키마
        rows = store.query("SELECT gold_krw FROM daily_prices WHERE trade_date = ?", (date,))
    if rows:
        v = rows[0].get("gold_krw_krx") or rows[0].get("gold_krw")
        if v:
            return int(v), "daily_prices"
    try:
        hist = fetch_krx_gold_daily(max_pages=3)
        if hist.get(date):
            return int(hist[date]), "naver_krx_history"
    except Exception as e:  # noqa: BLE001
        print(f"[close] {date} 종가 이력 조회 실패: {e}", file=sys.stderr)
    return None, None


def holiday_skip_summary(store: Store, job: str, date: str, trigger: str = "cron") -> dict | None:
    """KRX 휴장일(주말·공휴일)이면 holiday 로그만 남기고 건너뛴다. 거래일이면 None."""
    reason = krx.closure_reason(date)
    if reason is None:
        return None
    summary = {"date": date, "status": "holiday", "holiday": reason, "skipped": True}
    log_pipeline_run(store, job, date, "holiday", summary, trigger)
    return summary


def prune_news(store: Store, keep_days: int = 90) -> int:
    """뉴스 보존 정책: 최근 keep_days(기본 90일)를 넘긴 기사 정리."""
    cutoff = (now_kst() - dt.timedelta(days=keep_days)).isoformat(timespec="seconds")
    rows = store.query("SELECT COUNT(*) AS n FROM news WHERE COALESCE(published_at, collected_at) < ?", (cutoff,))
    n = int((rows[0]["n"] if rows else 0) or 0)
    if n > 0:
        store.execute("DELETE FROM news WHERE COALESCE(published_at, collected_at) < ?", (cutoff,))
    return n


def save_latest_quote(store: Store, price: int, gold_usd, usdkrw, quote_time: str,
                      source: str, source_label: str,
                      krx_price=None, theory_price=None, premium_pct=None, krx_traded_at=None) -> None:
    """기준가 단일 소스(latest_quote, id=1) — 데스크·모의투자·자동매매 현황·리스크가 함께 읽는다.

    price_krw 는 메인 기준가(KRX 실제가, 실패 시 이론가), krx_price 가 NULL 이면 이론가 대체 표시 상태.
    """
    ts = now_iso()
    try:
        store.execute(
            """INSERT OR REPLACE INTO latest_quote
               (id, price_krw, gold_usd, usdkrw, quote_time, source, source_label,
                krx_price, theory_price, premium_pct, krx_traded_at, fetched_at, updated_at)
               VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (int(price), gold_usd, usdkrw, quote_time, source, source_label,
             int(krx_price) if krx_price else None,
             int(theory_price) if theory_price else None,
             round(float(premium_pct), 4) if premium_pct is not None else None,
             krx_traded_at, ts, ts))
    except Exception as e:  # noqa: BLE001 — 0003 이전 스키마면 기존 컬럼만 저장
        try:
            store.execute(
                """INSERT OR REPLACE INTO latest_quote
                   (id, price_krw, gold_usd, usdkrw, quote_time, source, source_label, fetched_at, updated_at)
                   VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (int(price), gold_usd, usdkrw, quote_time, source, source_label, ts, ts))
        except Exception as e2:  # noqa: BLE001
            print(f"[quote] latest_quote 저장 건너뜀: {e2 or e}", file=sys.stderr)


def save_live_quote_for_step(store: Store, live: dict, step: str) -> None:
    """fetch_live_quote 결과를 단계별 소스 라벨로 latest_quote 에 저장(폴백 종가면 저장하지 않음)."""
    if not live or live.get("source") not in ("theoretical_live", "krx_live"):
        return
    labels = {
        "open_check": ("intraday", "KRX 장중 실시간 (개장 체크)" if live.get("krx_price") else "이론가 대체 표시 (개장 체크)"),
        "trade": ("intraday", "KRX 장중 실시간 (체결 기준)" if live.get("krx_price") else "이론가 대체 표시 (체결 기준)"),
        "settle": ("close_snapshot", "KRX 장마감 종가 스냅샷" if live.get("krx_price") else "이론가 대체 표시 (장마감)"),
    }
    src, label = labels.get(step, ("intraday", live.get("source_label") or "장중 실시간"))
    save_latest_quote(store, int(live["price"]), live.get("gold_usd"), live.get("usdkrw"),
                      live.get("quote_time") or now_iso(), src, label,
                      krx_price=live.get("krx_price"), theory_price=live.get("theory_price"),
                      premium_pct=live.get("premium_pct"), krx_traded_at=live.get("krx_traded_at"))


def store_trade(store: Store, strategy_id: str, trade_date: str, executed_at: str, timing: str,
                timing_note: str, trade: dict, signal: str | None, composite: float | None,
                price_source: str | None) -> None:
    store.execute(
        """INSERT INTO forward_trades
           (strategy_id, trade_date, executed_at, timing, timing_note, side, grams, ref_price, fill_price,
            slippage_krw, gross_krw, fee_krw, net_krw, realized_pnl_krw, cash_after, grams_after,
            reason, note, signal, composite_score, price_source)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        (strategy_id, trade_date, executed_at, timing, timing_note, trade["side"], trade["grams"],
         trade["ref_price"], trade["fill_price"], trade["slippage_krw"], trade["gross_krw"],
         trade["fee_krw"], trade["net_krw"], trade.get("realized_pnl_krw"), trade["cash_after"],
         trade["grams_after"], trade.get("reason"), trade.get("note"), signal, composite, price_source))


# ---------------------------------------------------------------------------
# 공통 수집 단계
# ---------------------------------------------------------------------------
def collect_and_store(store: Store, protect_daily: bool = False) -> dict:
    ts = now_iso()
    rows = build_daily_rows()
    upsert_daily_prices(store, rows, ts, protect_existing=protect_daily)
    reset_translate_state()
    try:
        items = collect_news()
    except Exception as e:  # noqa: BLE001 — 뉴스 소스 일부 실패해도 시세·신호 파이프라인은 계속
        print(f"[news] 수집 실패 — 이번 주기는 뉴스 없이 진행: {e}", file=sys.stderr)
        items = []
    upsert_news(store, items)
    tstats = get_translate_stats()
    news_score = gc.aggregate_news_score(items, ts)
    latest = rows[-1]
    settings = get_settings(store)
    sig = build_signal(latest, news_score, len(items), items, ts, settings)
    upsert_market_signal(store, sig)
    # 산출물 저장 (backtest.py / 감사용)
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    report = {
        "generated_at": ts,
        "latest_date": latest["trade_date"],
        "daily_count": len(rows),
        "news_count": len(items),
        "news_score": news_score,
        "translate": tstats,
        "signal": sig,
        "latest": {k: latest.get(k) for k in
                   ("trade_date", "gold_usd", "usdkrw", "dxy", "us10y", "vix", "gold_krw",
                    "mom5_pct", "mom20_pct", "fx10_pct", "dxy10_pct", "us10y_bp", "vol20_pct",
                    "quant_score")},
        "history": [{"trade_date": r["trade_date"], "gold_krw": r["gold_krw"],
                     "quant_score": r["quant_score"], "vol20_pct": r["vol20_pct"]} for r in rows],
        "news": items[:30],
    }
    (DATA_DIR / "collect_report.json").write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
    return {"rows": rows, "items": items, "news_score": news_score, "latest": latest, "signal": sig,
            "settings": settings, "translate": tstats}


def get_prediction(store: Store, date: str) -> dict | None:
    rows = store.query("SELECT * FROM forward_predictions WHERE predict_date = ?", (date,))
    return dict(rows[0]) if rows else None


# ---------------------------------------------------------------------------
# JOB: init (배포 개시)
# ---------------------------------------------------------------------------
def cmd_init(store: Store, date: str) -> dict:
    ts = now_iso()
    ensure_forward_accounts(store, date, now=ts)
    ensure_risk_rules(store, now=ts)
    ensure_manual_account(store, now=ts)
    ensure_app_settings(store, now=ts)
    res = collect_and_store(store)
    # 개시일 기준 스냅샷 (아직 없으면 초기 시드 그대로) — D+0 출발선
    try:
        live = fetch_live_quote(store)
        save_live_quote_for_step(store, live, "settle")
        price = int(live["price"])
    except Exception:  # noqa: BLE001
        price = int(res["latest"]["gold_krw"])
        save_latest_quote(store, price, res["latest"].get("gold_usd"), res["latest"].get("usdkrw"),
                          ts, "premarket", "이론가 대체 표시 (장전)", theory_price=price)
    for st in gc.STRATEGIES:
        sid = st["id"]
        has = store.query("SELECT 1 AS x FROM forward_daily_snapshots WHERE trade_date = ? AND strategy_id = ?", (date, sid))
        if not has:
            acct = load_account(store, sid)
            equity = int(acct["cash_krw"]) + int(acct["grams"]) * price
            cum = round((equity / float(acct["initial_capital"]) - 1) * 100, 4)
            store.execute(
                """INSERT OR REPLACE INTO forward_daily_snapshots
                   (strategy_id, trade_date, equity_krw, cash_krw, grams, price_krw, daily_return_pct, cum_return_pct, created_at)
                   VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)""",
                (sid, date, equity, int(acct["cash_krw"]), int(acct["grams"]), price, cum, ts))
    summary = {"date": date, "daily_count": len(res["rows"]), "news_count": len(res["items"]),
               "latest_date": res["latest"]["trade_date"], "price": int(res["latest"]["gold_krw"]),
               "signal": res["signal"]["signal"], "composite": res["signal"]["composite_score"],
               "translate_api_calls": int((res.get("translate") or {}).get("translate_api_calls", 0))}
    log_pipeline_run(store, "init", date, "ok", summary)
    return summary


# ---------------------------------------------------------------------------
# JOB: premarket (08:30 KST 장전 예측 확정)
# ---------------------------------------------------------------------------
def cmd_premarket(store: Store, date: str, trigger: str = "cron") -> dict:
    skip = holiday_skip_summary(store, "premarket", date, trigger)
    if skip is not None:
        return skip
    ts = now_iso()
    now = now_kst()
    today = now.strftime("%Y-%m-%d")
    mins = now.hour * 60 + now.minute
    is_late = (date == today) and mins >= 9 * 60  # 09:00 KST 이후 = 장전 확정 시각 경과
    if date > today:
        summary = {"date": date, "status": "skip", "reason": "미래 날짜 — 실행하지 않음"}
        log_pipeline_run(store, "premarket", date, "skip", summary, trigger)
        return summary
    existing = get_prediction(store, date)
    # v2.2.0 — GitHub Actions cron 이 09:00 KST 이후로 지연 실행돼도 이미 확정된 당일 예측·일봉을 덮어쓰지 않는다.
    # v2.3.0 — 자정을 넘겨 다음 날 실행된 지연 전제(premarket)는 어느 날짜로도 새로 만들지 않는다(룩어헤드 차단).
    if (existing and is_late) or (existing and date < today):
        summary = {
            "date": date, "status": "late_skipped", "late": True,
            "reason": "09:00 KST 이후 지연 실행 — 이미 확정된 당일 장전 예측을 덮어쓰지 않고 스킵",
            "kst_now": now.isoformat(timespec="seconds"),
            "existing_generated_at": existing.get("generated_at"),
            "existing_signal": existing.get("signal"),
            "existing_composite": existing.get("composite_score"),
        }
        log_pipeline_run(store, "premarket", date, "late_skipped", summary, trigger)
        print(f"[premarket] {date} late_skipped — 09:00 KST 이후 지연 실행({now.strftime('%H:%M')}), 기존 예측 유지", file=sys.stderr)
        return summary
    if date < today and not existing:
        summary = {"date": date, "status": "stale_skipped", "late": True,
                   "reason": "지난 거래일의 장전 예측은 사후 생성하지 않음(룩어헤드 차단)"}
        log_pipeline_run(store, "premarket", date, "late_skipped", summary, trigger)
        return summary
    if existing and existing.get("evaluated_at"):
        summary = {"date": date, "status": "already_evaluated_skip"}
        log_pipeline_run(store, "premarket", date, "skip", summary, trigger)
        return summary
    tok = claim_job(store, "premarket", date, trigger)
    if tok is None:
        return {"date": date, "status": "in_progress_skipped", "note": "다른 실행이 이 단계를 처리 중입니다"}
    try:
        ensure_forward_accounts(store, date, now=ts)
        ensure_risk_rules(store, now=ts)
        # 09:00 KST 이후 지연 실행(기존 예측 없음)이면 과거 확정 일봉을 덮어쓰지 않고 누락 행만 채운다.
        res = collect_and_store(store, protect_daily=is_late)
        sig = res["signal"]
        # 장전 기준가 저장: KRX 전일 종가(실제 체결가) 우선, 실패 시 이론가 대체 표시.
        try:
            live = fetch_live_quote(store)
            save_latest_quote(store, int(live["price"]), live.get("gold_usd"), live.get("usdkrw"),
                              ts, "premarket", live.get("source_label") or "KRX 전일 종가 (실제 체결가)",
                              krx_price=live.get("krx_price"), theory_price=live.get("theory_price"),
                              premium_pct=live.get("premium_pct"), krx_traded_at=live.get("krx_traded_at"))
        except Exception as e:  # noqa: BLE001
            print(f"[quote] 장전 실시간 시세 실패 — 예측 기준가로 저장: {e}", file=sys.stderr)
            save_latest_quote(store, int(sig["price_basis"]), res["latest"].get("gold_usd"),
                              res["latest"].get("usdkrw"), ts, "premarket",
                              "이론가 대체 표시 (장전)", theory_price=int(sig["price_basis"]))
        prune_news(store)
        store.execute(
            """INSERT INTO forward_predictions
               (predict_date, generated_at, price_basis, price_basis_source, composite_score, quant_score,
                news_score, signal, signal_label, expected_move_pct, expected_signed_pct, expected_low_pct,
                expected_high_pct, fee_edge_pct, friction_pct, passes_fee, passes_friction, confidence,
                vol20_pct, reason1, reason2, reason3)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(predict_date) DO UPDATE SET
                 generated_at=excluded.generated_at, price_basis=excluded.price_basis,
                 price_basis_source=excluded.price_basis_source, composite_score=excluded.composite_score,
                 quant_score=excluded.quant_score, news_score=excluded.news_score, signal=excluded.signal,
                 signal_label=excluded.signal_label, expected_move_pct=excluded.expected_move_pct,
                 expected_signed_pct=excluded.expected_signed_pct, expected_low_pct=excluded.expected_low_pct,
                 expected_high_pct=excluded.expected_high_pct, fee_edge_pct=excluded.fee_edge_pct,
                 friction_pct=excluded.friction_pct, passes_fee=excluded.passes_fee,
                 passes_friction=excluded.passes_friction, confidence=excluded.confidence,
                 vol20_pct=excluded.vol20_pct, reason1=excluded.reason1, reason2=excluded.reason2,
                 reason3=excluded.reason3
               WHERE forward_predictions.evaluated_at IS NULL""",
            (date, ts, sig["price_basis"], sig["price_source"], sig["composite_score"], sig["quant_score"],
             sig["news_score"], sig["signal"], sig["signal_label"], sig["expected_move_pct"],
             sig["expected_signed_pct"], sig["expected_low_pct"], sig["expected_high_pct"],
             sig["fee_edge_pct"], sig["friction_pct"], sig["passes_fee"], sig["passes_friction"],
             sig["confidence"], sig["vol20_pct"], sig["reason1"], sig["reason2"], sig["reason3"]))
        tstats = res.get("translate") or get_translate_stats()
        summary = {"date": date, "signal": sig["signal"], "signal_label": sig["signal_label"],
                   "composite": sig["composite_score"], "quant": sig["quant_score"], "news": sig["news_score"],
                   "price_basis": sig["price_basis"], "expected_move_pct": sig["expected_move_pct"],
                   "generated_at": ts, "news_count": len(res["items"]),
                   "translate_api_calls": int(tstats.get("translate_api_calls", 0)),
                   "translate_items": int(tstats.get("translate_items", 0)),
                   "translate_chunks": int(tstats.get("translate_chunks", 0)),
                   "translate_failed": int(tstats.get("translate_failed", 0))}
        if is_late:
            summary["late"] = True
            summary["late_mode"] = "created_without_existing_prediction"
            summary["note"] = "09:00 KST 이후 지연 실행 — 기존 일봉 보호(누락 행만 적재), 기존 예측 없어 지연 생성"
        log_pipeline_run(store, "premarket", date, "ok", summary, trigger)
        return summary
    finally:
        release_job(store, "premarket", date, tok)


# ---------------------------------------------------------------------------
# JOB: open_check (09:40 KST 개장 40분 후 진정 체크)
# ---------------------------------------------------------------------------
def cmd_open_check(store: Store, date: str, trigger: str = "cron") -> dict:
    skip = holiday_skip_summary(store, "open_check", date, trigger)
    if skip is not None:
        return skip
    ts = now_iso()
    now = now_kst()
    today = now.strftime("%Y-%m-%d")
    mins = now.hour * 60 + now.minute
    # 당일 첫 체크만 인정(09:40 결과를 뒤늦은 수동 실행이 덮어쓰지 않음). no_prediction 은 예측 생성 후 재실행 허용.
    prev_oc = store.query("SELECT status, checked_at FROM forward_open_checks WHERE trade_date = ?", (date,))
    if prev_oc and prev_oc[0]["status"] in ("normal", "overheated"):
        summary = {"date": date, "status": "already_checked", "existing_status": prev_oc[0]["status"],
                   "checked_at": prev_oc[0]["checked_at"]}
        log_pipeline_run(store, "open_check", date, "skip", summary, trigger)
        return summary
    # v2.3.0 — 09:40 개장 체크 시간대(장중)를 벗어난 지연 실행은 기록하지 않는다(장마감 후 종가로 09:40 체크를 오기하지 않도록).
    #           15:10 체결 가드가 현재가로 재평가하므로 거래 안전에는 영향이 없다.
    pred = get_prediction(store, date)
    if date != today or mins > 15 * 60 + 30:
        if pred:
            summary = {"date": date, "status": "late_skipped", "late": True,
                       "reason": "개장 체크(09:40) 시간대를 벗어난 지연 실행 — 15:10 재평가 가드가 대신합니다",
                       "kst_now": now.isoformat(timespec="seconds")}
            log_pipeline_run(store, "open_check", date, "late_skipped", summary, trigger)
            return summary
        if date != today:
            summary = {"date": date, "status": "no_prediction", "late": True,
                       "reason": "지난 거래일에 장전 예측이 없어 개장 체크를 사후 기록하지 않음"}
            log_pipeline_run(store, "open_check", date, "skip", summary, trigger)
            return summary
    tok = claim_job(store, "open_check", date, trigger)
    if tok is None:
        return {"date": date, "status": "in_progress_skipped"}
    try:
        live = None
        try:
            live = fetch_live_quote(store)
        except Exception as e:  # noqa: BLE001 — 시세 소스 실패 시 상태 기록 후 실패 종료(계좌·체크 테이블 무변경)
            summary = {"date": date, "status": "error", "error": f"시세 조회 실패: {e}"}
            log_pipeline_run(store, "open_check", date, "error", summary, trigger)
            return summary
        price = int(live["price"])
        save_live_quote_for_step(store, live, "open_check")
        settings = get_settings(store)
        threshold = float(settings["open_check_gap_pct"])
        pred = get_prediction(store, date)
        # v2.1.0 — 아침 급등 목표 익절: ±1.5% 과열 가드와 별개로, 보유 중인 관리 봇이 평단 대비 +목표%에 닿으면 익절 신호 기록
        mtp = effective_morning_tp(store)
        mtp_hits = evaluate_morning_tp(store, date, price, ts, mtp)
        mtp_note = f" · 아침 급등 목표 익절 {len(mtp_hits)}건" if mtp_hits else ""
        mtp_summary = {"enabled": bool(mtp["enabled"]), "pct": mtp["pct"], "source": mtp["source"],
                       "hits": [{"strategy_id": h["strategy_id"], "rise_pct": h["rise_pct"]} for h in mtp_hits]}
        if pred:
            basis = int(pred["price_basis"])
            gap = round((price - basis) / basis * 100, 4) if basis else 0.0
            if abs(gap) >= threshold:
                status = "overheated"
                side = "급등" if gap > 0 else "급락"
                note = (f"개장 40분 경과 시세 {price:,}원이 08:30 기준가 {basis:,}원 대비 {gap:+.2f}% {side} "
                        f"(기준 ±{threshold:.1f}%) → 변동성 과열로 오늘 추격매수 보류(관망)")
            else:
                status = "normal"
                note = (f"개장 40분 경과 시세 {price:,}원 · 08:30 기준가 대비 {gap:+.2f}% "
                        f"(기준 ±{threshold:.1f}% 이내) → 변동성 진정 확인")
            store.execute(
                """INSERT OR REPLACE INTO forward_open_checks
                   (trade_date, checked_at, price_basis, check_price, gap_pct, threshold_pct, status, note)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
                (date, ts, basis, price, gap, threshold, status, note + mtp_note))
            summary = {"date": date, "status": status, "gap_pct": gap, "check_price": price, "basis": basis,
                       "morning_tp": mtp_summary}
        else:
            store.execute(
                """INSERT OR REPLACE INTO forward_open_checks
                   (trade_date, checked_at, price_basis, check_price, gap_pct, threshold_pct, status, note)
                   VALUES (?, ?, NULL, ?, NULL, ?, 'no_prediction', ?)""",
                (date, ts, price, threshold, "08:30 장전 예측이 없어 개장 진정 체크를 건너뜁니다." + mtp_note))
            summary = {"date": date, "status": "no_prediction", "check_price": price, "morning_tp": mtp_summary}
        log_pipeline_run(store, "open_check", date, "ok", summary, trigger)
        return summary
    finally:
        release_job(store, "open_check", date, tok)


# ---------------------------------------------------------------------------
# JOB: trade (15:10 KST 장중 체결 — 마감 15:30 전)
# ---------------------------------------------------------------------------
def _fees_last_window(store: Store, strategy_id: str, date: str, window: int) -> int:
    """최근 N거래일(완료 스냅샷 거래일 + 오늘) 창의 누적 수수료 — UI(functions/_lib/forward.js)와 동일 기준.

    휴장일(주말·공휴일)인 date 는 거래일 창에 넣지 않는다(휴장일이 창에 끼면 가장 오래된 거래일이
    하루 일찍 밀려나는 경계 버그 방지).
    """
    w = max(1, int(window))
    rows = store.query(
        "SELECT DISTINCT trade_date FROM forward_daily_snapshots WHERE trade_date <= ? ORDER BY trade_date DESC LIMIT ?",
        (date, w))
    dates = [r["trade_date"] for r in rows]
    if krx.is_trading_day(date):
        dates.append(date)
    dates = sorted(set(dates))[-w:]
    cutoff = dates[0] if dates else date
    fee_rows = store.query(
        "SELECT COALESCE(SUM(fee_krw), 0) AS s FROM forward_trades WHERE strategy_id = ? AND trade_date >= ? AND trade_date <= ?",
        (strategy_id, cutoff, date))
    return int(fee_rows[0]["s"] or 0)


def _sma_context(store: Store, ref_price: int) -> tuple[float | None, float]:
    rows = store.query("SELECT trade_date, gold_krw FROM daily_prices WHERE is_trading_day = 1 ORDER BY trade_date DESC LIMIT 20")
    closes = [int(r["gold_krw"]) for r in reversed(rows)]
    prev_close = closes[-1] if closes else ref_price
    series = (closes[-19:] + [int(ref_price)]) if closes else [int(ref_price)]
    sma20 = sum(series) / len(series) if len(series) >= 10 else None
    day_ret = (ref_price / prev_close - 1) * 100 if prev_close else 0.0
    return sma20, round(day_ret, 4)


def cmd_trade(store: Store, date: str, trigger: str = "cron") -> dict:
    skip = holiday_skip_summary(store, "trade", date, trigger)
    if skip is not None:
        return skip
    ts = now_iso()
    settings = get_settings(store)
    kst_now = now_kst()
    today = kst_now.strftime("%Y-%m-%d")
    mins = kst_now.hour * 60 + kst_now.minute
    if date > today:
        summary = {"date": date, "status": "skip", "reason": "미래 날짜 — 실행하지 않음"}
        log_pipeline_run(store, "trade", date, "skip", summary, trigger)
        return summary
    pred = get_prediction(store, date)
    if not pred:
        # 예측이 없으면 체결 단계는 건너뛴다(기존 동작 유지 — 참고용 현재가만 기록).
        ref_now = None
        try:
            ref_now = int(fetch_live_quote(store)["price"])
        except Exception:  # noqa: BLE001
            ref_now = None
        summary = {"date": date, "status": "skipped_no_prediction", "ref_price": ref_now}
        log_pipeline_run(store, "trade", date, "skip", summary, trigger)
        return summary
    # v2.3.0 — 같은 거래일 trade 단계가 이미 정상 완료됐으면 다시 체결하지 않는다(멱등 — GitHub 지연 실행·소급 보정 경합 방지).
    if job_completed(store, "trade", date):
        summary = {"date": date, "status": "already_ran", "actions": [],
                   "note": "이 거래일 체결 단계는 이미 완료됐습니다"}
        log_pipeline_run(store, "trade", date, "skip", summary, trigger)
        return summary
    # v2.3.0 — 장중(09:00~15:30 KST, 당일)일 때만 실시간 시세로 체결한다.
    #           장외·지연 실행은 그 거래일의 확정 종가로 소급 보정(catchup) 하거나, 종가가 없으면 체결하지 않는다.
    in_session = (date == today) and (kst_now.weekday() < 5) and (dt.time(9, 0) <= kst_now.time() <= dt.time(15, 30))
    if in_session:
        try:
            live = fetch_live_quote(store)
        except Exception as e:  # noqa: BLE001
            summary = {"date": date, "status": "error", "error": f"시세 조회 실패: {e}"}
            log_pipeline_run(store, "trade", date, "error", summary, trigger)
            return summary
        ref_price = int(live["price"])
        price_source = live["source"]
        save_live_quote_for_step(store, live, "trade")
        timing = "intraday"
        timing_note = f"장중 체결 ({kst_now.strftime('%H:%M')} KST · 기준가 {ref_price:,}원)"
    elif date == today and mins < 9 * 60:
        summary = {"date": date, "status": "skip", "reason": "장 시작 전 — 체결 단계는 15:10 이후에 실행"}
        log_pipeline_run(store, "trade", date, "skip", summary, trigger)
        return summary
    else:
        close_px, close_src = get_close_price_for_date(store, date)
        if not close_px:
            summary = {"date": date, "status": "no_reference_price",
                       "reason": f"{date} 거일 종가를 찾지 못해 지연 체결을 보류했습니다"}
            log_pipeline_run(store, "trade", date, "skip", summary, trigger)
            return summary
        ref_price = int(close_px)
        price_source = close_src or "daily_close"
        timing = "catchup"
        timing_note = (f"소급 보정 — {date} KRX 종가 {ref_price:,}원 기준 "
                       f"(실행 {kst_now.strftime('%m-%d %H:%M')} KST, 소스 {price_source})")
        live = {"source": price_source}
    tok = claim_job(store, "trade", date, trigger)
    if tok is None:
        return {"date": date, "status": "in_progress_skipped", "note": "다른 실행이 이 거래일 체결을 처리 중입니다"}
    already_ran_today = False
    # 09:40 open_check 상태를 맹신하지 않고, 15:10 현재 시세와 08:30 기준가를 다시 비교한다.
    # (오전 정상 → 오후 급변 시 보류 / 오전 과열 → 오후 진정 시 허용 / open_check 가 없거나 no_prediction 이어도 가드 동작)
    oc = store.query("SELECT status FROM forward_open_checks WHERE trade_date = ?", (date,))
    oc_status = oc[0]["status"] if oc else None
    gap_threshold = float(settings.get("open_check_gap_pct") or gc.DEFAULT_OPEN_GAP_GUARD_PCT)
    basis = int(pred["price_basis"]) or 0
    gap_now = round((ref_price - basis) / basis * 100, 4) if basis else 0.0
    if abs(gap_now) >= gap_threshold:
        open_overheat = True
        guard_action = "blocked_overheat"
        guard_side = "급등" if gap_now > 0 else "급락"
        guard_note = (f"15:10 재평가: 현재 기준가 {ref_price:,}원이 08:30 기준가 {basis:,}원 대비 {gap_now:+.2f}% {guard_side} "
                      f"(±{gap_threshold:.1f}% 초과) → 오늘 신규 매수 보류")
    else:
        open_overheat = False
        if oc_status == "overheated":
            guard_action = "allowed_recovered"
            guard_note = f"15:10 재평가: 오전 과열({oc_status})이었으나 현재 {gap_now:+.2f}%(±{gap_threshold:.1f}% 이내)로 진정 → 매수 허용"
        elif oc_status in (None, "no_prediction"):
            guard_action = "allowed_no_open_check"
            guard_note = f"15:10 재평가: 09:40 체크 기록 없음({oc_status}) — 현재 기준가 대비 {gap_now:+.2f}% (±{gap_threshold:.1f}% 이내)로 매수 허용"
            if oc_status is None:
                print(f"[guard] {date} 09:40 open_check 미집계 — 15:10 현재가({gap_now:+.2f}%) 재평가로 안전 진행", file=sys.stderr)
        else:
            guard_action = "allowed"
            guard_note = f"15:10 재평가: 08:30 기준가 대비 {gap_now:+.2f}% (±{gap_threshold:.1f}% 이내) → 매수 허용"
    guard = {"threshold_pct": gap_threshold, "gap_vs_basis_pct": gap_now, "open_check_status": oc_status,
             "open_check_missing": oc_status is None, "action": guard_action, "note": guard_note}
    # v2.1.0 — 09:40 아침 급등 목표 익절 신호(forward_morning_tp_signals) + 사용자별 목표가 설정
    mtp = effective_morning_tp(store)
    mtp_signal_sids: set[str] = set()
    if _table_exists(store, "forward_morning_tp_signals"):
        try:
            mtp_signal_sids = {r["strategy_id"] for r in
                               store.query("SELECT strategy_id FROM forward_morning_tp_signals WHERE trade_date = ?", (date,))}
        except Exception:  # noqa: BLE001
            mtp_signal_sids = set()
    sma20, day_ret = _sma_context(store, ref_price)

    actions_summary = []
    for st in gc.STRATEGIES:
        sid = st["id"]
        acct = load_account(store, sid)
        rules = get_rules(store, sid) if st["risk_managed"] else gc.merge_risk_rules()
        # 같은 날 이미 체결한 봇은 하루 최대 1회 제한으로 건너뜀
        done_today = store.query(
            "SELECT 1 AS x FROM forward_trades WHERE strategy_id = ? AND trade_date = ?", (sid, date))
        ctx = {
            "score": float(pred["composite_score"]), "expected_move_pct": float(pred["expected_move_pct"] or 0),
            "price": ref_price, "day_ret_pct": day_ret, "sma20": sma20, "open_overheat": open_overheat,
            "morning_tp_enabled": bool(mtp["enabled"]), "morning_tp_pct": mtp["pct"],
            "morning_tp_signal": sid in mtp_signal_sids,
        }
        cooldown_blocked_today = False
        cooldown_started_flag = False
        if st["risk_managed"]:
            if int(acct.get("paused") or 0):
                risk = {"paused": True, "blocked_buy": True, "defensive": False, "fee_brake": False,
                        "liquidate": False, "cooldown_active": False}
            else:
                equity_now = gc.market_value(acct, ref_price)
                fees_win = _fees_last_window(store, sid, date, int(rules["fee_window_days"]))
                risk = gc.evaluate_risk(acct, rules, equity_now, acct.get("peak_equity") or acct["initial_capital"],
                                        fees_win, bool(acct.get("fee_brake")), bool(acct.get("defensive")))
                cooldown_blocked_today = risk["cooldown_active"]
                pause_event_logged = False
                for ev in risk["events"]:
                    log_risk_event(store, sid, ev["type"], ev["code"], ev["message"], date,
                                   {"cum_return_pct": risk["cum_return_pct"], "drawdown_pct": risk["drawdown_pct"]})
                    if ev.get("type") == "PAUSE":
                        pause_event_logged = True
                acct["fee_brake"] = int(risk["fee_brake"])
                acct["defensive"] = int(risk["defensive"])
                if risk["circuit_triggered"] or risk.get("pause_code") == "MANUAL":
                    # 상태 전이(정상→정지) 시에만 1건 기록 — evaluate_risk 이벤트와 중복 기록하지 않음
                    acct["paused"] = 1
                    acct["pause_code"] = risk["pause_code"]
                    acct["pause_reason"] = risk["pause_reason"]
                    acct["paused_at"] = ts
                    if not pause_event_logged:
                        log_risk_event(store, sid, "PAUSE", risk["pause_code"],
                                       risk["pause_reason"] or "자동매매 일시정지", date,
                                       {"cum_return_pct": risk["cum_return_pct"], "drawdown_pct": risk["drawdown_pct"]})
        else:
            risk = {"paused": False, "blocked_buy": False, "defensive": False, "fee_brake": False,
                    "liquidate": False, "cooldown_active": False}

        action = None if done_today else gc.decide_action(sid, acct, ctx, {
            "fee_guard_margin_pct": gc.DEFAULT_FEE_GUARD_MARGIN_PCT,
            "take_profit_pct": gc.DEFAULT_TAKE_PROFIT_PCT,
            "stop_loss_pct": gc.DEFAULT_STOP_LOSS_PCT,
        }, rules, risk)
        trade = gc.execute_action(acct, action, ref_price, settings["slippage_enabled"],
                                  settings["slippage_pct"], settings["slippage_min_krw"]) if action else None
        if trade:
            acct["last_trade_date"] = date
            store_trade(store, sid, date, ts, timing, timing_note, trade,
                        pred["signal"], pred["composite_score"], live["source"])
            if trade["side"] == "sell" and st["risk_managed"]:
                evs = gc.register_sell_outcome(acct, rules, trade["realized_pnl_krw"], bool(trade.get("is_stop_loss")))
                cooldown_started_flag = gc.cooldown_started_today(evs)
                for ev in evs:
                    log_risk_event(store, sid, ev["type"], ev["code"], ev["message"], date,
                                   {"realized_pnl_krw": trade["realized_pnl_krw"]})
            actions_summary.append({
                "strategy": sid, "side": trade["side"], "grams": trade["grams"],
                "ref": trade["ref_price"], "fill": trade["fill_price"], "slip": trade["slippage_krw"],
                "fee": trade["fee_krw"], "reason": trade["reason"], "realized": trade.get("realized_pnl_krw"),
            })
        if st["risk_managed"]:
            if not int(acct.get("paused") or 0) and not already_ran_today:
                gc.end_of_day_cooldown(acct, cooldown_blocked_today, cooldown_started_flag)
            acct["status"] = gc.current_status(acct, bool(int(acct.get("paused") or 0)))
        else:
            acct["status"] = gc.STATUS_NORMAL
        equity_now = gc.market_value(acct, ref_price)
        acct["peak_equity"] = max(float(acct.get("peak_equity") or acct["initial_capital"]), float(equity_now))
        acct["updated_at"] = ts
        save_account(store, acct)

    # v2.4.0 — 로그인 사용자별 자동매매 계좌(활성 사용자 전원)도 같은 거래일에 대해 멱등하게 함께 처리한다.
    user_actions_summary: list[dict] = []
    try:
        user_actions_summary = user_auto.process_all_active_trade(
            store, date, ref_price, live["source"], timing, timing_note, pred, settings, sma20, day_ret, ts, trigger)
    except Exception as e:  # noqa: BLE001 — 사용자 계좌 처리 실패가 공용 벤치마크 기록을 막지 않게
        print(f"[user_auto] trade 처리 건너뜀: {type(e).__name__}: {e}", file=sys.stderr)

    summary = {"date": date, "ref_price": ref_price, "price_source": live["source"], "timing": timing,
               "timing_note": timing_note, "signal": pred["signal"], "open_overheat": open_overheat,
               "guard": guard, "actions": actions_summary,
               "morning_tp": {"enabled": bool(mtp["enabled"]), "pct": mtp["pct"], "source": mtp["source"],
                              "signals": sorted(mtp_signal_sids)},
               "users": user_actions_summary}
    log_pipeline_run(store, "trade", date, "ok", summary, trigger)
    release_job(store, "trade", date, tok)
    return summary


# ---------------------------------------------------------------------------
# JOB: settle (15:45 KST 장마감 종가 정산)
# ---------------------------------------------------------------------------
def cmd_settle(store: Store, date: str, trigger: str = "cron") -> dict:
    skip = holiday_skip_summary(store, "settle", date, trigger)
    if skip is not None:
        return skip
    ts = now_iso()
    kst_now = now_kst()
    today = kst_now.strftime("%Y-%m-%d")
    if date > today:
        summary = {"date": date, "status": "skip", "reason": "미래 날짜 — 실행하지 않음"}
        log_pipeline_run(store, "settle", date, "skip", summary, trigger)
        return summary
    tok = claim_job(store, "settle", date, trigger)
    if tok is None:
        return {"date": date, "status": "in_progress_skipped", "note": "다른 실행이 이 거래일 정산을 처리 중입니다"}
    # v2.3.0 — 당일이면 실시간 시세(장마감 후에는 당일 종가), 지난 거래일이면 그날의 확정 종가로 소급 정산한다.
    if date == today:
        try:
            live = fetch_live_quote(store)
            close_price = int(live["price"])
            close_source = live["source"]
            save_live_quote_for_step(store, live, "settle")
        except Exception as e:  # noqa: BLE001
            summary = {"date": date, "status": "error", "error": f"종가 시세 실패: {e}"}
            log_pipeline_run(store, "settle", date, "error", summary, trigger)
            release_job(store, "settle", date, tok)
            return summary
    else:
        close_px, close_src = get_close_price_for_date(store, date)
        if not close_px:
            summary = {"date": date, "status": "no_reference_price",
                       "reason": f"{date} 거래일 종가를 찾지 못해 소급 정산을 보류했습니다"}
            log_pipeline_run(store, "settle", date, "skip", summary, trigger)
            release_job(store, "settle", date, tok)
            return summary
        close_price = int(close_px)
        close_source = close_src or "daily_close"
    prune_news(store)

    eval_summary = None
    pred = get_prediction(store, date)
    if pred and not pred.get("evaluated_at"):
        basis = int(pred["price_basis"])
        ret = round((close_price - basis) / basis * 100, 4) if basis else 0.0
        direction = "up" if ret > 0 else ("down" if ret < 0 else "flat")
        sig = pred["signal"]
        if sig in gc.UP_SIGNALS:
            hit = 1 if direction == "up" else 0
        elif sig in gc.DOWN_SIGNALS:
            hit = 1 if direction == "down" else 0
        else:  # 관망: 수수료 왕복(0.44%) 미만 변동이면 적중
            hit = 1 if abs(ret) <= gc.FEE_ROUNDTRIP_PCT else 0
        store.execute(
            """UPDATE forward_predictions SET actual_date = ?, actual_close = ?, actual_return_pct = ?,
               actual_direction = ?, hit = ?, evaluated_at = ? WHERE predict_date = ?""",
            (date, close_price, ret, direction, hit, ts, date))
        eval_summary = {"predict_date": date, "signal": sig, "basis": basis, "actual_close": close_price,
                        "actual_return_pct": ret, "direction": direction, "hit": bool(hit)}

    snap_summary = []
    for st in gc.STRATEGIES:
        sid = st["id"]
        acct = load_account(store, sid)
        equity = gc.market_value(acct, close_price)
        prev = store.query(
            "SELECT equity_krw FROM forward_daily_snapshots WHERE strategy_id = ? AND trade_date < ? ORDER BY trade_date DESC LIMIT 1",
            (sid, date))
        daily_ret = 0.0
        if prev and int(prev[0]["equity_krw"]) > 0:
            daily_ret = round((equity / int(prev[0]["equity_krw"]) - 1) * 100, 4)
        cum_ret = round((equity / float(acct["initial_capital"]) - 1) * 100, 4)
        store.execute(
            """INSERT OR REPLACE INTO forward_daily_snapshots
               (strategy_id, trade_date, equity_krw, cash_krw, grams, price_krw, daily_return_pct, cum_return_pct, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (sid, date, equity, int(acct["cash_krw"]), int(acct["grams"]), close_price, daily_ret, cum_ret, ts))
        acct["peak_equity"] = max(float(acct.get("peak_equity") or acct["initial_capital"]), float(equity))
        acct["updated_at"] = ts
        save_account(store, acct)
        snap_summary.append({"strategy": sid, "equity": equity, "cum_return_pct": cum_ret})

    # v2.4.0 — 로그인 사용자별 자동매매 계좌도 같은 종가로 함께 정산한다(멱등).
    user_snap_summary: list[dict] = []
    try:
        user_snap_summary = user_auto.process_all_active_settle(store, date, close_price, close_source, ts, trigger)
    except Exception as e:  # noqa: BLE001
        print(f"[user_auto] settle 처리 건너뜀: {type(e).__name__}: {e}", file=sys.stderr)

    summary = {"date": date, "close_price": close_price, "close_source": close_source,
               "evaluation": eval_summary, "snapshots": snap_summary, "users": user_snap_summary}
    log_pipeline_run(store, "settle", date, "ok", summary, trigger)
    release_job(store, "settle", date, tok)
    return summary


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------
def pick_auto_job() -> str:
    t = now_kst()
    mins = t.hour * 60 + t.minute
    if mins < 9 * 60 + 30:
        return "premarket"
    if mins < 12 * 60:
        return "open_check"
    if mins < 15 * 60 + 35:
        return "trade"
    return "settle"


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="gold-signal-desk pipeline")
    ap.add_argument("--job", default="auto",
                    choices=["auto", "init", "premarket", "open_check", "trade", "settle", "ping"])
    ap.add_argument("--date", default=None, help="KST 거래일 YYYY-MM-DD (기본: 오늘)")
    ap.add_argument("--trigger", default="cron", choices=["cron", "worker", "dispatch", "catchup", "manual"],
                    help="실행 경로 — cron(GitHub schedule) / worker(Cloudflare Worker cron) / dispatch / catchup / manual")
    ap.add_argument("--dry-run", action="store_true", help="저장소에 쓰지 않고 수집·계산 결과만 출력")
    ap.add_argument("--local-db", default=None, help="로컬 SQLite 파일 경로 (D1 대신)")
    args = ap.parse_args(argv)

    date = args.date or kst_today_str()
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", str(date)):
        print(f"[pipeline] --date 형식 오류: {date!r} (YYYY-MM-DD)", file=sys.stderr)
        return 2
    trigger = args.trigger or "cron"
    job = pick_auto_job() if args.job == "auto" else args.job
    if job == "ping":
        print(json.dumps({"job": "ping", "kst_now": now_kst().isoformat(timespec="seconds"), "date": date,
                          "trigger": trigger, "ok": True}, ensure_ascii=False))
        return 0
    if args.dry_run:
        # 네트워크 수집만 검증
        rows = build_daily_rows()
        items = collect_news()
        news_score = gc.aggregate_news_score(items, now_iso())
        sig = build_signal(rows[-1], news_score, len(items), items, now_iso(), dict(DEFAULT_SETTINGS))
        print(json.dumps({"job": "dry-run", "date": date, "daily_count": len(rows),
                          "latest_date": rows[-1]["trade_date"], "gold_krw": rows[-1]["gold_krw"],
                          "news_count": len(items), "news_score": news_score,
                          "signal": sig}, ensure_ascii=False, indent=1))
        return 0

    store = None
    try:
        store = Store(local_path=args.local_db)
        if job == "init":
            out = cmd_init(store, date)
        elif job == "premarket":
            out = cmd_premarket(store, date, trigger)
        elif job == "open_check":
            out = cmd_open_check(store, date, trigger)
        elif job == "trade":
            out = cmd_trade(store, date, trigger)
        elif job == "settle":
            out = cmd_settle(store, date, trigger)
        else:
            raise SystemExit(f"unknown job {job}")
        print(json.dumps({"job": job, "date": date, "result": out}, ensure_ascii=False, indent=1))
        # 치명 오류는 GitHub Actions 실패(비-0 종료 코드)로 전파 — 조용한 초록불 금지. 휴장일/스킵은 정상(0).
        if isinstance(out, dict) and out.get("status") == "error":
            print(f"[pipeline] {job} {date} ERROR: {out.get('error')}", file=sys.stderr)
            return 1
        return 0
    except SystemExit:
        raise
    except Exception as e:  # noqa: BLE001
        print(f"[pipeline] {job} {date} FATAL: {type(e).__name__}: {e}", file=sys.stderr)
        return 1
    finally:
        if store is not None:
            store.close()


if __name__ == "__main__":
    sys.exit(main())
