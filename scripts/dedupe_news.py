#!/usr/bin/env python3
"""D1 뉴스 중복 기사 정리 (v2.2.0) — 정규화 제목 + 출처 + 발행 시각 ±24시간 기준.

- 최신 발행 순으로 훑으며 앞서 남긴 기사와 중복되는 행(다른 링크·같은 제목/출처)을 삭제 후보로 잡는다.
- 기본은 dry-run 이며 --apply 로 실제 DELETE 한다.
- 토큰은 환경변수에서만 읽고 출력하지 않는다.

사용:
  python3 scripts/dedupe_news.py
  python3 scripts/dedupe_news.py --apply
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
    ap.add_argument("--apply", action="store_true", help="D1/SQLite 에서 중복 행 DELETE")
    ap.add_argument("--local-db", default=None)
    args = ap.parse_args(argv)

    store = Store(local_path=args.local_db)
    try:
        rows = store.query(
            "SELECT url_hash, title, source, published_at, collected_at FROM news "
            "ORDER BY published_at DESC, collected_at DESC, url_hash ASC")
        kept: list[dict] = []
        removed: list[dict] = []
        groups: list[dict] = []
        for r in rows:
            dup_of = None
            for k in kept:
                if cp.is_duplicate_news(r, k):
                    dup_of = k
                    break
            if dup_of is None:
                kept.append(r)
                continue
            removed.append(r)
            groups.append({
                "title": r.get("title"), "source": r.get("source"),
                "deleted_hash": r.get("url_hash"), "deleted_published_at": r.get("published_at"),
                "kept_hash": dup_of.get("url_hash"), "kept_published_at": dup_of.get("published_at"),
            })
        if args.apply and removed:
            for r in removed:
                store.execute("DELETE FROM news WHERE url_hash = ?", (r["url_hash"],))
        print(json.dumps({
            "total_before": len(rows), "kept": len(kept), "removed": len(removed),
            "applied": bool(args.apply), "groups": groups,
        }, ensure_ascii=False, indent=1))
        return 0
    finally:
        store.close()


if __name__ == "__main__":
    sys.exit(main())
