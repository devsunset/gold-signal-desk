#!/usr/bin/env python3
"""기존 영문 뉴스 행의 한글 제목(title_ko)을 백필한다 (v2.2.0).

- 대상: news.title_ko 가 NULL/빈 값이고 제목이 한글이 아닌 행(영문 제목).
- 번역: collect_and_predict.translate_title_to_ko (Google gtx → MyMemory 무료 엔드포인트, 실패 시 NULL 유지).
- 이미 있는 행은 건드리지 않으며, 실패해도 예외로 멈추지 않고 건수만 보고한다.
- 토큰은 환경변수에서만 읽고 출력하지 않는다(scripts/apply_d1_migration.py 와 동일한 Store 사용).

사용:
  python3 scripts/backfill_title_ko.py --dry-run
  python3 scripts/backfill_title_ko.py --apply
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

import collect_and_predict as cp  # noqa: E402
from db import Store  # noqa: E402


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--apply", action="store_true", help="D1/SQLite 에 실제 UPDATE")
    ap.add_argument("--dry-run", action="store_true", help="변경 없이 번역 결과만 확인")
    ap.add_argument("--limit", type=int, default=200)
    ap.add_argument("--local-db", default=None)
    args = ap.parse_args(argv)
    apply = bool(args.apply and not args.dry_run)

    store = Store(local_path=args.local_db)
    try:
        rows = store.query(
            "SELECT url_hash, title, lang FROM news "
            "WHERE (title_ko IS NULL OR TRIM(title_ko) = '') AND title IS NOT NULL "
            "ORDER BY published_at DESC LIMIT ?", (int(args.limit),))
        result = {"candidates": len(rows), "backfilled": 0, "skipped_korean": 0, "failed": 0, "applied": apply, "items": []}
        for r in rows:
            title = str(r.get("title") or "")
            if cp.is_korean_title(title):
                result["skipped_korean"] += 1
                continue
            ko = cp.translate_title_to_ko(title)
            if ko:
                result["backfilled"] += 1
                result["items"].append({"url_hash": r["url_hash"], "title": title[:120], "title_ko": ko})
                if apply:
                    store.execute("UPDATE news SET title_ko = ? WHERE url_hash = ?", (ko, r["url_hash"]))
            else:
                result["failed"] += 1
        result["items"] = result["items"][:40]
        print(json.dumps(result, ensure_ascii=False, indent=1))
        return 0
    finally:
        store.close()


if __name__ == "__main__":
    sys.exit(main())
