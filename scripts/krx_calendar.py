"""KRX(한국거래소) 거래일 캘린더 — 평일 휴장일(2025~2027) 공유 목록.

- 원본: `shared/krx_holidays.json` (함수 `functions/_lib/krx-calendar.js` 와 같은 파일을 읽는다)
- 주말(토·일)은 휴장일 목록과 별개로 항상 휴장.
- 2025~2026 은 KRX 휴장일 조회 결과(설·추석 연휴, 대체공휴일, 근로자의 날, 선거일, 제헌절, 연말휴장일 포함).
- 2027 은 우주항공청 월력요항·공휴일 기준(확정 전 임시공휴일·KRX 추가 휴장 가능).
"""
from __future__ import annotations

import datetime as dt
import json
from functools import lru_cache
from pathlib import Path

_ROOT = Path(__file__).resolve().parent.parent
_DATA_PATH = _ROOT / "shared" / "krx_holidays.json"


@lru_cache(maxsize=1)
def _holidays() -> dict[str, str]:
    try:
        raw = json.loads(_DATA_PATH.read_text(encoding="utf-8"))
        return {str(k): str(v) for k, v in (raw.get("holidays") or {}).items()}
    except Exception:  # noqa: BLE001
        return {}


def _as_date(d) -> dt.date:
    if isinstance(d, dt.datetime):
        return d.date()
    if isinstance(d, dt.date):
        return d
    return dt.date.fromisoformat(str(d)[:10])


def holiday_name(d) -> str | None:
    """평일 KRX 휴장일이면 사유(문자열), 아니면 None."""
    return _holidays().get(_as_date(d).isoformat())


def is_weekend(d) -> bool:
    return _as_date(d).weekday() >= 5


def is_holiday(d) -> bool:
    """KRX 휴장일 여부 (주말 포함)."""
    return is_weekend(d) or holiday_name(d) is not None


def closure_reason(d) -> str | None:
    """휴장 사유: 공휴일명 또는 '주말'. 거래일이면 None."""
    day = _as_date(d)
    if day.weekday() >= 5:
        return "주말"
    return holiday_name(day)


def is_trading_day(d) -> bool:
    return not is_holiday(d)


def next_trading_day(d, inclusive: bool = False) -> str:
    """d 이후(기본: d 다음 날부터) 첫 KRX 거래일 YYYY-MM-DD."""
    day = _as_date(d)
    if not inclusive:
        day = day + dt.timedelta(days=1)
    for _ in range(60):
        if is_trading_day(day):
            return day.isoformat()
        day = day + dt.timedelta(days=1)
    return day.isoformat()


def holidays_map() -> dict[str, str]:
    return dict(_holidays())
