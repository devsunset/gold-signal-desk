"""gold-signal-desk v2.4.0 — 로그인 사용자별 '진짜' 자동매매 계좌 운영 (Python 파이프라인용).

배경
  - v2.3.0 까지 로그인 사용자의 자동매매 화면은 공용 1,000만 원 벤치마크(forward_accounts)를
    ×배율로 환산 표시만 했다. v2.4.0 부터 사용자 본인 시드·본인 목표 익절률·본인 매매 성향으로
    실제로 운용·체결·정산하는 사용자별 계좌(user_auto_*)를 둔다.
  - 파이프라인(cmd_trade · cmd_settle)이 공용 벤치마크를 처리한 뒤, 활성 사용자(user_auto_settings 가
    있는 사용자) 전원의 계좌를 같은 거래일에 대해 멱등하게 함께 처리한다.
  - 멱등: pipeline_claims(job='utrade:{user_id}' | 'usettle:{user_id}', trade_date) 잠금 +
    user_auto_runs(user_id, job, trade_date, status='ok') 완료 기록. JS 소급 보정(functions/_lib/user_auto.js)과
    같은 잠금·완료 기록을 공유한다.
  - 가짜 매매 금지: 장전 예측(forward_predictions)이 있는 거래일만 처리하고, start_date 이전 날짜는 건드리지 않는다.
"""
from __future__ import annotations

import datetime as dt
import json
import os
import sys
from zoneinfo import ZoneInfo

import gold_core as gc  # noqa: E402
import krx_calendar as krx  # noqa: E402

KST = ZoneInfo("Asia/Seoul")
AUTO_BOTS = ["buy_hold", "ai_signal", "fee_guard", "momentum_dca"]
AUTO_MANAGED = ["ai_signal", "fee_guard", "momentum_dca"]
CLAIM_TTL_MIN = 15
# 09:40 개장 체크의 '아침 급등 목표 익절' 신호로 인정하는 체크 시각(KST 분) — 09:30 ~ 10:30
MORNING_CHECK_FROM_MIN = 9 * 60 + 30
MORNING_CHECK_TO_MIN = 10 * 60 + 30

ACCOUNT_COLS = ["cash_krw", "grams", "avg_cost", "realized_pnl_krw", "total_fees_krw",
                "trade_count", "last_trade_date", "last_buy_price", "tranche_count",
                "consecutive_stops", "cooldown_days_left", "defensive", "fee_brake",
                "paused", "pause_code", "pause_reason", "paused_at", "peak_equity",
                "risk_baseline_equity", "resumed_at", "status", "updated_at"]


def now_kst() -> dt.datetime:
    return dt.datetime.now(KST)


def now_iso() -> str:
    return now_kst().isoformat(timespec="seconds")


def _table_exists(store, name: str) -> bool:
    try:
        rows = store.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", (name,))
        return bool(rows)
    except Exception:  # noqa: BLE001
        return False


def user_auto_tables_ready(store) -> bool:
    """0008 마이그레이션 적용 여부 — 구 스키마(테이블 없음)에서는 사용자 자동매매 처리를 건너뛴다."""
    return all(_table_exists(store, t) for t in
               ("user_auto_settings", "user_auto_accounts", "user_auto_trades", "user_auto_snapshots", "user_auto_runs"))


def compute_auto_start_date(now: dt.datetime | None = None) -> str:
    """사용자 자동매매 계좌의 첫 운용 거래일 — JS computeAutoStartDate 와 동일 규칙.

    오늘이 KRX 거래일이고 15:30(KST) 이전이면 오늘부터, 아니면 다음 거래일부터 운용한다.
    (장 마감 후에 활성화한 계좌가 그날 종가로 과거 매매를 만들어 내지 않게 한다.)
    """
    t = now or now_kst()
    if t.tzinfo is None:
        t = t.replace(tzinfo=KST)
    t = t.astimezone(KST)
    ds = t.date().isoformat()
    mins = t.hour * 60 + t.minute
    if krx.is_trading_day(ds) and mins <= 15 * 60 + 30:
        return ds
    return krx.next_trading_day(ds, inclusive=False)


def is_morning_check_time(checked_at: str | None) -> bool:
    """checked_at 이 09:30~10:30 KST 인지 — 소급 보정(종가로 만든 개장 체크)을 아침 급등 신호로 오용하지 않는다."""
    if not checked_at:
        return False
    try:
        t = dt.datetime.fromisoformat(str(checked_at).replace("Z", "+00:00"))
        if t.tzinfo is None:
            t = t.replace(tzinfo=KST)
        t = t.astimezone(KST)
        mins = t.hour * 60 + t.minute
        return MORNING_CHECK_FROM_MIN <= mins <= MORNING_CHECK_TO_MIN
    except Exception:  # noqa: BLE001
        return False


# ---------------------------------------------------------------------------
# 잠금 · 완료 기록 (pipeline_claims · user_auto_runs) — JS user_auto.js 와 같은 규칙
# ---------------------------------------------------------------------------
def _claim(store, job: str, date: str, trigger: str, ttl_min: int = CLAIM_TTL_MIN) -> str | None:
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
    store.execute("INSERT OR IGNORE INTO pipeline_claims (job, trade_date, claimed_at, trigger) VALUES (?, ?, ?, ?)",
                  (job, date, tok, trigger))
    got = store.query("SELECT claimed_at FROM pipeline_claims WHERE job = ? AND trade_date = ?", (job, date))
    return tok if (got and str(got[0]["claimed_at"]) == tok) else None


def _release(store, job: str, date: str, tok: str | None) -> None:
    if tok is None or not tok or not _table_exists(store, "pipeline_claims"):
        return
    store.execute("DELETE FROM pipeline_claims WHERE job = ? AND trade_date = ? AND claimed_at = ?", (job, date, tok))


def run_done(store, user_id: str, job: str, date: str) -> bool:
    rows = store.query(
        "SELECT 1 AS x FROM user_auto_runs WHERE user_id = ? AND job = ? AND trade_date = ? AND status = 'ok' LIMIT 1",
        (user_id, job, date))
    return bool(rows)


def mark_run(store, user_id: str, job: str, date: str, status: str, trigger: str, ts: str, summary: dict) -> None:
    store.execute(
        """INSERT OR REPLACE INTO user_auto_runs (user_id, job, trade_date, status, trigger, run_at, summary_json)
           VALUES (?, ?, ?, ?, ?, ?, ?)""",
        (user_id, job, date, status, trigger, ts, json.dumps(summary, ensure_ascii=False)))


# ---------------------------------------------------------------------------
# 계좌 · 체결 · 설정 로더
# ---------------------------------------------------------------------------
def load_account(store, user_id: str, bot_id: str) -> dict | None:
    rows = store.query("SELECT * FROM user_auto_accounts WHERE user_id = ? AND bot_id = ?", (user_id, bot_id))
    if not rows:
        return None
    a = dict(rows[0])
    return {
        "user_id": user_id, "bot_id": bot_id,
        "start_date": a.get("start_date"), "initial_capital": int(a["initial_capital"]),
        "cash_krw": int(a["cash_krw"]), "grams": int(a.get("grams") or 0),
        "avg_cost": float(a.get("avg_cost") or 0.0), "realized_pnl_krw": int(a.get("realized_pnl_krw") or 0),
        "total_fees_krw": int(a.get("total_fees_krw") or 0), "trade_count": int(a.get("trade_count") or 0),
        "last_trade_date": a.get("last_trade_date"),
        "last_buy_price": None if a.get("last_buy_price") is None else float(a.get("last_buy_price")),
        "tranche_count": int(a.get("tranche_count") or 0),
        "consecutive_stops": int(a.get("consecutive_stops") or 0),
        "cooldown_days_left": int(a.get("cooldown_days_left") or 0),
        "defensive": int(a.get("defensive") or 0), "fee_brake": int(a.get("fee_brake") or 0),
        "paused": int(a.get("paused") or 0), "pause_code": a.get("pause_code"),
        "pause_reason": a.get("pause_reason"), "paused_at": a.get("paused_at"),
        "peak_equity": float(a.get("peak_equity") or a["initial_capital"]),
        "risk_baseline_equity": None if a.get("risk_baseline_equity") is None else float(a.get("risk_baseline_equity")),
        "resumed_at": a.get("resumed_at"), "status": a.get("status") or gc.STATUS_NORMAL,
        "updated_at": a.get("updated_at"),
    }


def save_account(store, user_id: str, acct: dict) -> None:
    sets = ", ".join(f'"{c}" = ?' for c in ACCOUNT_COLS)
    vals = [acct.get(c) for c in ACCOUNT_COLS]
    store.execute(f"UPDATE user_auto_accounts SET {sets} WHERE user_id = ? AND bot_id = ?",
                  vals + [user_id, acct["bot_id"]])


def load_user_bot_states(store, user_id: str) -> dict:
    """user_bot_states — 사용자별 봇 일시정지(paused) · 목표 익절률(morning_tp_enabled/pct)."""
    out: dict[str, dict] = {}
    if not _table_exists(store, "user_bot_states"):
        return out
    try:
        rows = store.query(
            "SELECT bot_id, paused, morning_tp_enabled, morning_tp_pct, updated_at FROM user_bot_states WHERE user_id = ?",
            (user_id,))
    except Exception:  # noqa: BLE001 — 0005 이전 스키마
        rows = store.query("SELECT bot_id, paused, updated_at FROM user_bot_states WHERE user_id = ?", (user_id,))
    for r in rows:
        en = r.get("morning_tp_enabled")
        en_b = True if en is None else int(en) == 1
        pct_raw = r.get("morning_tp_pct")
        try:
            pct = float(pct_raw) if pct_raw is not None else float(gc.DEFAULT_MORNING_TP_PCT)
        except Exception:  # noqa: BLE001
            pct = float(gc.DEFAULT_MORNING_TP_PCT)
        if not (gc.MORNING_TP_MIN_PCT <= pct <= gc.MORNING_TP_MAX_PCT):
            pct = float(gc.DEFAULT_MORNING_TP_PCT)
        out[r["bot_id"]] = {"paused": int(r.get("paused") or 0), "morning_tp_enabled": en_b,
                            "morning_tp_pct": round(pct, 2), "updated_at": r.get("updated_at")}
    return out


def bot_state_for(states: dict, bot_id: str) -> dict:
    s = states.get(bot_id) or {}
    return {
        "paused": int(s.get("paused") or 0) == 1,
        "morning_tp_enabled": bool(s.get("morning_tp_enabled", bool(gc.DEFAULT_MORNING_TP_ENABLED))),
        "morning_tp_pct": float(s.get("morning_tp_pct", gc.DEFAULT_MORNING_TP_PCT)),
    }


def load_rules(store) -> tuple[dict, dict]:
    try:
        rows = store.query("SELECT * FROM risk_rules")
    except Exception:  # noqa: BLE001
        rows = []
    rule_by = {r["strategy_id"]: gc.merge_risk_rules(r) for r in rows}
    common = rule_by.get("fee_guard") or (gc.merge_risk_rules(rows[0]) if rows else gc.merge_risk_rules())
    return rule_by, common


def fees_last_window(store, user_id: str, bot_id: str, date: str, window: int) -> int:
    """최근 N거래일(사용자 스냅샷 거래일 + 오늘) 창의 누적 수수료 — 공용 _fees_last_window 와 같은 방식."""
    w = max(1, int(window))
    rows = store.query(
        "SELECT DISTINCT trade_date FROM user_auto_snapshots WHERE user_id = ? AND trade_date <= ? "
        "ORDER BY trade_date DESC LIMIT ?", (user_id, date, w))
    dates = [r["trade_date"] for r in rows]
    if krx.is_trading_day(date):
        dates.append(date)
    dates = sorted(set(dates))[-w:]
    cutoff = dates[0] if dates else date
    fee_rows = store.query(
        "SELECT COALESCE(SUM(fee_krw), 0) AS s FROM user_auto_trades "
        "WHERE user_id = ? AND bot_id = ? AND trade_date >= ? AND trade_date <= ?",
        (user_id, bot_id, cutoff, date))
    return int(fee_rows[0]["s"] or 0)


def insert_trade(store, user_id: str, bot_id: str, date: str, ts: str, timing: str, timing_note: str,
                 trade: dict, signal: str | None, score: float | None, price_source: str | None,
                 risk_profile: str) -> None:
    store.execute(
        """INSERT INTO user_auto_trades
             (user_id, bot_id, trade_date, executed_at, timing, timing_note, side, grams, ref_price, fill_price,
              slippage_krw, gross_krw, fee_krw, net_krw, realized_pnl_krw, cash_after, grams_after,
              reason, note, signal, composite_score, price_source, risk_profile)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        (user_id, bot_id, date, ts, timing, timing_note, trade["side"], int(trade["grams"]),
         int(trade["ref_price"]), int(trade["fill_price"]), int(trade.get("slippage_krw") or 0),
         int(trade["gross_krw"]), int(trade["fee_krw"]), int(trade["net_krw"]),
         None if trade.get("realized_pnl_krw") is None else int(trade["realized_pnl_krw"]),
         int(trade["cash_after"]), int(trade["grams_after"]), trade.get("reason"), trade.get("note"),
         signal, None if score is None else float(score), price_source, risk_profile))


def _morning_tp_signal(acct: dict, oc: dict | None, mtp_pct: float) -> bool:
    """09:40 개장 체크에서 평단 대비 +목표% 도달 → 15:10 전량 익절 신호 (공용 evaluate_morning_tp 와 같은 조건)."""
    grams = int(acct.get("grams") or 0)
    avg_cost = float(acct.get("avg_cost") or 0.0)
    if grams <= 0 or avg_cost <= 0 or not oc:
        return False
    if not is_morning_check_time(oc.get("checked_at")):
        return False
    try:
        px = int(oc.get("check_price") or 0)
    except Exception:  # noqa: BLE001
        return False
    return px > 0 and px >= avg_cost * (1.0 + float(mtp_pct) / 100.0)


# ---------------------------------------------------------------------------
# 사용자 1명 · 거래일 1일 — trade / settle
# ---------------------------------------------------------------------------
def process_trade_for_user(store, user_row: dict, date: str, ref_price: int, price_source: str,
                           timing: str, timing_note: str, pred: dict, settings: dict, oc: dict | None,
                           open_overheat: bool, sma20: float | None, day_ret: float,
                           ts: str, trigger: str, rule_by: dict, common_rules: dict) -> dict | None:
    user_id = user_row["user_id"]
    start_date = str(user_row.get("start_date") or date)
    if date < start_date:
        return None
    if run_done(store, user_id, "trade", date):
        return None
    tok = _claim(store, f"utrade:{user_id}", date, trigger)
    if tok is None:
        return None
    try:
        if run_done(store, user_id, "trade", date):
            return None
        profile = gc.normalize_risk_profile(user_row.get("risk_profile"))
        params = gc.risk_profile_params(profile)
        bot_states = load_user_bot_states(store, user_id)
        actions: list[dict] = []
        for bot_id in AUTO_BOTS:
            acct = load_account(store, user_id, bot_id)
            if not acct:
                continue
            managed = bot_id in AUTO_MANAGED
            rules = rule_by.get(bot_id, common_rules) if managed else gc.merge_risk_rules()
            done_today = bool(store.query(
                "SELECT 1 AS x FROM user_auto_trades WHERE user_id = ? AND bot_id = ? AND trade_date = ? LIMIT 1",
                (user_id, bot_id, date)))
            st = bot_state_for(bot_states, bot_id)
            cooldown_blocked_today = False
            cooldown_started_flag = False
            events_emitted: list[dict] = []
            if managed:
                if st["paused"] or int(acct.get("paused") or 0):
                    # 사용자 수동 일시정지(user_bot_states.paused) 또는 서킷 정지 상태 — 신규 매매 없음
                    risk = {"paused": True, "blocked_buy": True, "defensive": False, "fee_brake": False,
                            "liquidate": False, "cooldown_active": False}
                else:
                    equity_now = gc.market_value(acct, ref_price)
                    fees_win = fees_last_window(store, user_id, bot_id, date, int(rules["fee_window_days"]))
                    risk = gc.evaluate_risk(acct, rules, equity_now, acct.get("peak_equity") or acct["initial_capital"],
                                            fees_win, bool(acct.get("fee_brake")), bool(acct.get("defensive")),
                                            baseline_equity=acct.get("risk_baseline_equity"))
                    cooldown_blocked_today = bool(risk["cooldown_active"])
                    events_emitted.extend(risk.get("events") or [])
                    acct["fee_brake"] = int(risk["fee_brake"])
                    acct["defensive"] = int(risk["defensive"])
                    if risk["circuit_triggered"] or risk.get("pause_code") == "MANUAL":
                        acct["paused"] = 1
                        acct["pause_code"] = risk["pause_code"]
                        acct["pause_reason"] = risk["pause_reason"]
                        acct["paused_at"] = ts
            else:
                risk = {"paused": False, "blocked_buy": False, "defensive": False, "fee_brake": False,
                        "liquidate": False, "cooldown_active": False}
            ctx = {
                "score": float(pred["composite_score"]), "expected_move_pct": float(pred.get("expected_move_pct") or 0),
                "price": int(ref_price), "day_ret_pct": day_ret, "sma20": sma20, "open_overheat": bool(open_overheat),
                "morning_tp_enabled": bool(st["morning_tp_enabled"]), "morning_tp_pct": float(st["morning_tp_pct"]),
                "morning_tp_signal": bool(managed and _morning_tp_signal(acct, oc, st["morning_tp_pct"])),
            }
            action = None if done_today else gc.decide_action(bot_id, acct, ctx, params, rules, risk)
            trade = gc.execute_action(acct, action, ref_price, settings["slippage_enabled"],
                                      settings["slippage_pct"], settings["slippage_min_krw"]) if action else None
            if trade:
                acct["last_trade_date"] = date
                insert_trade(store, user_id, bot_id, date, ts, timing, timing_note, trade,
                             pred.get("signal"), pred.get("composite_score"), price_source, profile)
                if trade["side"] == "sell" and managed:
                    evs = gc.register_sell_outcome(acct, rules, trade["realized_pnl_krw"], bool(trade.get("is_stop_loss")))
                    cooldown_started_flag = gc.cooldown_started_today(evs)
                    events_emitted.extend(evs)
                actions.append({
                    "bot": bot_id, "side": trade["side"], "grams": trade["grams"], "ref": trade["ref_price"],
                    "fill": trade["fill_price"], "slip": trade["slippage_krw"], "fee": trade["fee_krw"],
                    "reason": trade.get("reason"), "realized": trade.get("realized_pnl_krw"),
                })
            if managed:
                if not int(acct.get("paused") or 0) and not st["paused"]:
                    gc.end_of_day_cooldown(acct, cooldown_blocked_today, cooldown_started_flag)
                acct["status"] = gc.current_status(acct, bool(int(acct.get("paused") or 0) or st["paused"]))
            else:
                acct["status"] = gc.STATUS_NORMAL
            equity_now = gc.market_value(acct, ref_price)
            acct["peak_equity"] = max(float(acct.get("peak_equity") or acct["initial_capital"]), float(equity_now))
            acct["updated_at"] = ts
            save_account(store, user_id, acct)
        summary = {"date": date, "user_id": user_id, "risk_profile": profile, "ref_price": int(ref_price),
                   "price_source": price_source, "timing": timing, "actions": actions}
        mark_run(store, user_id, "trade", date, "ok", trigger, ts, summary)
        return summary
    finally:
        _release(store, f"utrade:{user_id}", date, tok)


def process_settle_for_user(store, user_row: dict, date: str, close_price: int, close_source: str,
                            ts: str, trigger: str) -> dict | None:
    user_id = user_row["user_id"]
    start_date = str(user_row.get("start_date") or date)
    if date < start_date:
        return None
    if run_done(store, user_id, "settle", date):
        return None
    tok = _claim(store, f"usettle:{user_id}", date, trigger)
    if tok is None:
        return None
    try:
        if run_done(store, user_id, "settle", date):
            return None
        snaps = []
        for bot_id in AUTO_BOTS:
            acct = load_account(store, user_id, bot_id)
            if not acct:
                continue
            equity = gc.market_value(acct, close_price)
            prev = store.query(
                "SELECT equity_krw FROM user_auto_snapshots WHERE user_id = ? AND bot_id = ? AND trade_date < ? "
                "ORDER BY trade_date DESC LIMIT 1", (user_id, bot_id, date))
            daily_ret = 0.0
            if prev and int(prev[0]["equity_krw"]) > 0:
                daily_ret = round((equity / int(prev[0]["equity_krw"]) - 1) * 100, 4)
            cum_ret = round((equity / float(acct["initial_capital"]) - 1) * 100, 4)
            store.execute(
                """INSERT OR REPLACE INTO user_auto_snapshots
                     (user_id, bot_id, trade_date, equity_krw, cash_krw, grams, price_krw,
                      daily_return_pct, cum_return_pct, created_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (user_id, bot_id, date, int(equity), int(acct["cash_krw"]), int(acct["grams"]),
                 int(close_price), daily_ret, cum_ret, ts))
            acct["peak_equity"] = max(float(acct.get("peak_equity") or acct["initial_capital"]), float(equity))
            acct["updated_at"] = ts
            save_account(store, user_id, acct)
            snaps.append({"bot": bot_id, "equity": int(equity), "cum_return_pct": cum_ret})
        summary = {"date": date, "user_id": user_id, "close_price": int(close_price),
                   "close_source": close_source, "snapshots": snaps}
        mark_run(store, user_id, "settle", date, "ok", trigger, ts, summary)
        return summary
    finally:
        _release(store, f"usettle:{user_id}", date, tok)


# ---------------------------------------------------------------------------
# 파이프라인 진입점 — 활성 사용자 전원
# ---------------------------------------------------------------------------
def active_users(store) -> list[dict]:
    if not _table_exists(store, "user_auto_settings"):
        return []
    try:
        return store.query(
            "SELECT s.user_id, s.risk_profile, s.start_date FROM user_auto_settings s "
            "JOIN users u ON u.id = s.user_id ORDER BY s.activated_at ASC")
    except Exception:  # noqa: BLE001
        return []


def process_all_active_trade(store, date: str, ref_price: int, price_source: str, timing: str, timing_note: str,
                             pred: dict, settings: dict, sma20: float | None, day_ret: float,
                             ts: str, trigger: str) -> list[dict]:
    if not user_auto_tables_ready(store):
        return []
    users = active_users(store)
    if not users:
        return []
    rule_by, common = load_rules(store)
    oc_rows = store.query("SELECT status, check_price, checked_at FROM forward_open_checks WHERE trade_date = ?", (date,))
    oc = oc_rows[0] if oc_rows else None
    gap_threshold = float(settings.get("open_check_gap_pct") or gc.DEFAULT_OPEN_GAP_GUARD_PCT)
    basis = int(pred["price_basis"]) or 0
    gap_now = round((ref_price - basis) / basis * 100, 4) if basis else 0.0
    open_overheat = abs(gap_now) >= gap_threshold
    out: list[dict] = []
    for u in users:
        try:
            s = process_trade_for_user(store, u, date, ref_price, price_source, timing, timing_note, pred,
                                       settings, oc, open_overheat, sma20, day_ret, ts, trigger, rule_by, common)
            if s:
                out.append(s)
        except Exception as e:  # noqa: BLE001 — 한 사용자 오류가 다른 사용자·공용 처리에 번지지 않게
            print(f"[user_auto] trade {u.get('user_id')} {date} 실패: {type(e).__name__}: {e}", file=sys.stderr)
    return out


def process_all_active_settle(store, date: str, close_price: int, close_source: str,
                              ts: str, trigger: str) -> list[dict]:
    if not user_auto_tables_ready(store):
        return []
    out: list[dict] = []
    for u in active_users(store):
        try:
            s = process_settle_for_user(store, u, date, close_price, close_source, ts, trigger)
            if s:
                out.append(s)
        except Exception as e:  # noqa: BLE001
            print(f"[user_auto] settle {u.get('user_id')} {date} 실패: {type(e).__name__}: {e}", file=sys.stderr)
    return out
