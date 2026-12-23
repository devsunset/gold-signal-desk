#!/usr/bin/env python3
"""기존 D1 뉴스(news 테이블) 감성 점수를 v2.1 휴리스틱으로 재계산한다.

- 각 기사의 제목(title)으로 score_text_sentiment 재평가 → sentiment_score/label/keywords/summary 갱신
- 최신 거래일 종가·새 뉴스 감성으로 market_signal(오늘의 참고 신호)을 다시 계산
- --dry-run: 변경 내역만 출력(저장 안 함)
- --local-db: D1 대신 로컬 SQLite 파일 사용
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

import gold_core as gc  # noqa: E402
import collect_and_predict as cp  # noqa: E402
from db import Store  # noqa: E402


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="rescore news sentiment (v2.1 heuristic)")
    ap.add_argument("--local-db", default=None)
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--no-signal", action="store_true", help="market_signal 재계산 생략")
    args = ap.parse_args(argv)
    store = Store(local_path=args.local_db)
    try:
        rows = store.query(
            "SELECT url_hash, title, link, source, published_at, query, lang, summary, sentiment_score, "
            "sentiment_label, keywords, collected_at FROM news ORDER BY published_at DESC")
        out = []
        for r in rows:
            score, kws, label = gc.score_text_sentiment(r["title"])
            summary = cp._heuristic_summary(label, kws)
            changed = (round(float(r["sentiment_score"] or 0), 1), r["sentiment_label"]) != (score, label)
            out.append({"r": r, "score": score, "kws": kws, "label": label, "summary": summary, "changed": changed})
        print(json.dumps({
            "count": len(out),
            "changed": sum(1 for x in out if x["changed"]),
            "before": {
                "pos": sum(1 for x in out if (x["r"]["sentiment_label"] or "") == "호재"),
                "neg": sum(1 for x in out if (x["r"]["sentiment_label"] or "") == "악재"),
                "neu": sum(1 for x in out if (x["r"]["sentiment_label"] or "") == "중립"),
            },
            "after": {
                "pos": sum(1 for x in out if x["label"] == "호재"),
                "neg": sum(1 for x in out if x["label"] == "악재"),
                "neu": sum(1 for x in out if x["label"] == "중립"),
            },
        }, ensure_ascii=False))
        for x in out:
            if x["changed"]:
                print(f"{float(x['r']['sentiment_score'] or 0):>6.1f} -> {x['score']:>6.1f}  [{x['r']['sentiment_label']} -> {x['label']}]  {x['r']['title'][:90]}")
        if args.dry_run:
            return 0
        for x in out:
            r = x["r"]
            store.execute(
                "UPDATE news SET sentiment_score=?, sentiment_label=?, keywords=?, summary=? WHERE url_hash=?",
                (x["score"], x["label"], json.dumps(x["kws"], ensure_ascii=False), x["summary"], r["url_hash"]))
        if not args.no_signal and out:
            ts = cp.now_iso()
            items = [{"sentiment_score": x["score"], "published_at": x["r"]["published_at"]} for x in out]
            news_score = gc.aggregate_news_score(items, ts)
            latest_rows = store.query(
                "SELECT * FROM daily_prices WHERE is_trading_day = 1 ORDER BY trade_date DESC LIMIT 1")
            if latest_rows:
                latest = latest_rows[0]
                settings = cp.get_settings(store)
                sig = cp.build_signal(latest, news_score, len(out), items, ts, settings)
                cp.upsert_market_signal(store, sig)
                print(json.dumps({
                    "news_score": news_score, "signal": sig["signal"], "signal_label": sig["signal_label"],
                    "composite": sig["composite_score"], "quant": sig["quant_score"],
                    "reason3": sig["reason3"], "passes_fee": sig["passes_fee"], "fee_edge_pct": sig["fee_edge_pct"],
                }, ensure_ascii=False))
        return 0
    finally:
        store.close()


if __name__ == "__main__":
    sys.exit(main())
