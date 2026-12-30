#!/usr/bin/env python3
"""D1(또는 GSD_LOCAL_SQLITE)에 SQL 마이그레이션 파일을 적용한다 (이미 적용된 0002 는 건너뜀).

사용:
  python3 scripts/apply_d1_migration.py db/migrations/0002_qa_hardening.sql
  python3 scripts/apply_d1_migration.py db/migrations/0002_qa_hardening.sql --local-db ./tmp.sqlite

토큰(CLOUDFLARE_API_TOKEN)은 환경변수에서만 읽고 출력하지 않는다.
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

from db import Store  # noqa: E402


def split_statements(sql: str) -> list[str]:
    """`--` 주석 줄을 제거하고 세미콜론 단위로 분리한다(작은따옴표 문자열 안의 세미콜론은 무시)."""
    cleaned_lines = []
    for line in sql.splitlines():
        if line.strip().startswith("--"):
            continue
        cleaned_lines.append(line)
    text = "\n".join(cleaned_lines)
    out: list[str] = []
    buf: list[str] = []
    in_str = False
    i = 0
    while i < len(text):
        ch = text[i]
        if ch == "'":
            # SQL 이스케이프 ''
            if in_str and i + 1 < len(text) and text[i + 1] == "'":
                buf.append("''")
                i += 2
                continue
            in_str = not in_str
            buf.append(ch)
        elif ch == ";" and not in_str:
            stmt = "".join(buf).strip()
            if stmt:
                out.append(stmt)
            buf = []
        else:
            buf.append(ch)
        i += 1
    tail = "".join(buf).strip()
    if tail:
        out.append(tail)
    return out


def is_hardening_applied(store: Store) -> bool:
    rows = store.query("PRAGMA table_info(manual_account)")
    return any(r.get("name") == "version" for r in rows)


def is_krx_price_applied(store: Store) -> bool:
    rows = store.query("PRAGMA table_info(daily_prices)")
    cols = {r.get("name") for r in rows}
    qcols = {r.get("name") for r in store.query("PRAGMA table_info(latest_quote)")}
    return "gold_krw_theory" in cols and {"krx_price", "theory_price", "premium_pct", "krx_traded_at"} <= qcols


def is_multi_user_auth_applied(store: Store) -> bool:
    tables = {r.get("name") for r in store.query("SELECT name FROM sqlite_master WHERE type = 'table'")}
    return {"users", "sessions", "user_manual_accounts", "user_manual_trades", "user_bot_states"} <= tables


def is_morning_tp_applied(store: Store) -> bool:
    cols = {r.get("name") for r in store.query("PRAGMA table_info(user_bot_states)")}
    tables = {r.get("name") for r in store.query("SELECT name FROM sqlite_master WHERE type = 'table'")}
    return {"morning_tp_enabled", "morning_tp_pct"} <= cols and "forward_morning_tp_signals" in tables


def is_news_title_ko_applied(store: Store) -> bool:
    cols = {r.get("name") for r in store.query("PRAGMA table_info(news)")}
    return "title_ko" in cols


def is_pipeline_cron_catchup_applied(store: Store) -> bool:
    cols = {r.get("name") for r in store.query("PRAGMA table_info(pipeline_runs)")}
    tables = {r.get("name") for r in store.query("SELECT name FROM sqlite_master WHERE type = 'table'")}
    return "trigger" in cols and "pipeline_claims" in tables


def is_user_auto_trading_applied(store: Store) -> bool:
    tables = {r.get("name") for r in store.query("SELECT name FROM sqlite_master WHERE type = 'table'")}
    return {"user_auto_settings", "user_auto_accounts", "user_auto_trades", "user_auto_snapshots", "user_auto_runs"} <= tables


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("sql_file", nargs="?", default=str(ROOT / "db" / "migrations" / "0002_qa_hardening.sql"))
    ap.add_argument("--local-db", default=None)
    args = ap.parse_args(argv)
    path = Path(args.sql_file)
    if not path.exists():
        print(f"[migrate] 파일 없음: {path}", file=sys.stderr)
        return 1
    sql = path.read_text(encoding="utf-8")
    store = Store(local_path=args.local_db)
    try:
        if path.name.startswith("0002") and is_hardening_applied(store):
            print("[migrate] 0002_qa_hardening 은 이미 적용되어 있습니다 — 건너뜀")
            return 0
        if path.name.startswith("0003") and is_krx_price_applied(store):
            print("[migrate] 0003_krx_price 는 이미 적용되어 있습니다 — 건너뜀")
            return 0
        if path.name.startswith("0004") and is_multi_user_auth_applied(store):
            print("[migrate] 0004_multi_user_auth 는 이미 적용되어 있습니다 — 건너뜀")
            return 0
        if path.name.startswith("0005") and is_morning_tp_applied(store):
            print("[migrate] 0005_morning_tp_target 은 이미 적용되어 있습니다 — 건너뜀")
            return 0
        if path.name.startswith("0006") and is_news_title_ko_applied(store):
            print("[migrate] 0006_news_title_ko 는 이미 적용되어 있습니다 — 건너뜀")
            return 0
        if path.name.startswith("0007") and is_pipeline_cron_catchup_applied(store):
            print("[migrate] 0007_pipeline_cron_catchup 은 이미 적용되어 있습니다 — 건너뜀")
            return 0
        if path.name.startswith("0008") and is_user_auto_trading_applied(store):
            print("[migrate] 0008_user_auto_trading 은 이미 적용되어 있습니다 — 건너뜀")
            return 0
        stmts = split_statements(sql)
        print(f"[migrate] {path.name}: {len(stmts)}개 문장 적용 시작")
        for n, stmt in enumerate(stmts, 1):
            head = " ".join(stmt.split())[:60]
            store.execute(stmt)
            print(f"[migrate] {n:02d}/{len(stmts):02d} OK  {head}")
        print("[migrate] 완료")
        return 0
    except Exception as e:  # noqa: BLE001
        print(f"[migrate] 실패: {type(e).__name__}: {str(e)[:400]}", file=sys.stderr)
        return 2
    finally:
        store.close()


if __name__ == "__main__":
    sys.exit(main())
