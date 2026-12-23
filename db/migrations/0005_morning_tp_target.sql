-- gold-signal-desk v2.1.0 — 아침 급등 목표가 익절(오버나이트 갭 목표 익절) 사용자별 설정 (0005)
--   컨셉: 전날 매수해 둔 1g을 다음날 아침 시세가 급등해 목표가(평단 대비 +N%)에 닿으면 익절 매도.
-- 1) user_bot_states: 로그인 사용자별 아침 급등 목표가 설정 (토글 · 목표 수익률 %)
--    - morning_tp_enabled : 1 = 활성(기본), 0 = 비활성
--    - morning_tp_pct     : 평단 대비 목표 상승률 % (0.5 ~ 20.0, 기본 +3.0% — 왕복 마찰 약 0.55%를 넘겨 수익 남기는 실전 기본값)
-- 2) forward_morning_tp_signals: 09:40 개장 체크에서 포착한 '아침 급등 목표 도달' 익절 매도 신호 기록
--    (15:10 최종 판단에서 이 신호가 있으면 morning_gap_tp 사유로 전량 익절 매도한다)
-- 적용은 scripts/apply_d1_migration.py 가 PRAGMA table_info 로 기존 컬럼·테이블을 확인한 뒤 1회만 실행한다(멱등).

ALTER TABLE user_bot_states ADD COLUMN morning_tp_enabled INTEGER NOT NULL DEFAULT 1;
ALTER TABLE user_bot_states ADD COLUMN morning_tp_pct REAL NOT NULL DEFAULT 3.0;

CREATE TABLE IF NOT EXISTS forward_morning_tp_signals (
  trade_date TEXT NOT NULL,
  strategy_id TEXT NOT NULL,
  checked_at TEXT NOT NULL,
  check_price INTEGER NOT NULL,
  avg_cost REAL NOT NULL,
  target_pct REAL NOT NULL,
  target_price INTEGER,
  rise_pct REAL NOT NULL,
  status TEXT NOT NULL DEFAULT 'triggered',
  note TEXT,
  PRIMARY KEY (trade_date, strategy_id)
);
CREATE INDEX IF NOT EXISTS idx_fmts_date ON forward_morning_tp_signals(trade_date DESC);
