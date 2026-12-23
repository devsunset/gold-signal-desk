#!/usr/bin/env python3
"""패리티 테스트용: tests/fixtures/backtest_days.json → gold_core.run_backtest 결과를 JSON 으로 출력."""
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
import gold_core as gc  # noqa: E402


def main() -> int:
    fx = json.loads((ROOT / "tests" / "fixtures" / "backtest_days.json").read_text(encoding="utf-8"))
    o = fx["opts"]
    bt = gc.run_backtest(
        fx["days"], o["initial_capital"], o["fee_guard_margin_pct"], o["take_profit_pct"], o["stop_loss_pct"],
        o["slippage_enabled"], o["slippage_pct"], o["slippage_min_krw"],
        rules=o.get("rules"), pause_resume_days=o.get("pause_resume_days", 10))
    print(json.dumps(bt, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
