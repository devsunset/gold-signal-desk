-- gold-signal-desk v2.4.0 — 로그인 사용자별 '진짜' 자동매매 계좌 (공용 ×배율 환산 탈피) (0008)
--  - 기존 공용 벤치마크(forward_accounts · forward_trades · forward_daily_snapshots, 1,000만 원) 는 읽기 전용 그대로 보존한다.
--  - 사용자별 수동매매(user_manual_accounts · user_manual_trades) 와 봇 상태(user_bot_states: paused · 아침 목표 익절) 도 그대로 재사용한다.
--  - user_auto_settings.risk_profile : conservative(보수적) | balanced(균형, 기본) | aggressive(적극적)
--  - user_auto_runs : (user_id, job, trade_date) 단계 완료 기록 — 파이프라인(Python)과 접속 시 소급 보정(JS)이 같은 기록을 보고 멱등하게 한 번만 처리한다.
-- 적용: scripts/apply_d1_migration.py 가 테이블 존재를 확인한 뒤 1회만 실행한다(멱등).

-- 1) 사용자별 자동매매 설정 (매매 성향 · 첫 운용 거래일)
CREATE TABLE IF NOT EXISTS user_auto_settings (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  risk_profile TEXT NOT NULL DEFAULT 'balanced',
  start_date TEXT NOT NULL,
  activated_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 2) 사용자별 자동매매 봇 계좌 (봇 4종 × 사용자 — 사용자 본인 시드로 실제 운용)
CREATE TABLE IF NOT EXISTS user_auto_accounts (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL,
  start_date TEXT NOT NULL,
  initial_capital INTEGER NOT NULL,
  cash_krw INTEGER NOT NULL,
  grams INTEGER NOT NULL DEFAULT 0,
  avg_cost REAL NOT NULL DEFAULT 0,
  realized_pnl_krw INTEGER NOT NULL DEFAULT 0,
  total_fees_krw INTEGER NOT NULL DEFAULT 0,
  trade_count INTEGER NOT NULL DEFAULT 0,
  last_trade_date TEXT,
  last_buy_price REAL,
  tranche_count INTEGER NOT NULL DEFAULT 0,
  consecutive_stops INTEGER NOT NULL DEFAULT 0,
  cooldown_days_left INTEGER NOT NULL DEFAULT 0,
  defensive INTEGER NOT NULL DEFAULT 0,
  fee_brake INTEGER NOT NULL DEFAULT 0,
  paused INTEGER NOT NULL DEFAULT 0,
  pause_code TEXT,
  pause_reason TEXT,
  paused_at TEXT,
  peak_equity REAL,
  risk_baseline_equity REAL,
  resumed_at TEXT,
  status TEXT NOT NULL DEFAULT 'NORMAL',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, bot_id)
);

-- 3) 사용자별 자동매매 체결 이력 (하루 최대 1회 · 봇별 · 기준가/슬리피지/체결가 분리 저장)
CREATE TABLE IF NOT EXISTS user_auto_trades (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL,
  trade_date TEXT NOT NULL,
  executed_at TEXT NOT NULL,
  timing TEXT NOT NULL DEFAULT 'intraday',
  timing_note TEXT,
  side TEXT NOT NULL,
  grams INTEGER NOT NULL,
  ref_price INTEGER NOT NULL,
  fill_price INTEGER NOT NULL,
  slippage_krw INTEGER NOT NULL DEFAULT 0,
  gross_krw INTEGER NOT NULL,
  fee_krw INTEGER NOT NULL,
  net_krw INTEGER NOT NULL,
  realized_pnl_krw INTEGER,
  cash_after INTEGER NOT NULL,
  grams_after INTEGER NOT NULL,
  reason TEXT,
  note TEXT,
  signal TEXT,
  composite_score REAL,
  price_source TEXT,
  risk_profile TEXT
);
CREATE INDEX IF NOT EXISTS idx_user_auto_trades_user_date ON user_auto_trades(user_id, trade_date DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_user_auto_trades_user_bot ON user_auto_trades(user_id, bot_id, trade_date);

-- 4) 사용자별 자동매매 일별 자산 스냅샷 (15:45 종가 정산)
CREATE TABLE IF NOT EXISTS user_auto_snapshots (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL,
  trade_date TEXT NOT NULL,
  equity_krw INTEGER NOT NULL,
  cash_krw INTEGER NOT NULL,
  grams INTEGER NOT NULL,
  price_krw INTEGER NOT NULL,
  daily_return_pct REAL,
  cum_return_pct REAL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, bot_id, trade_date)
);
CREATE INDEX IF NOT EXISTS idx_user_auto_snapshots_date ON user_auto_snapshots(user_id, trade_date);

-- 5) 사용자별 단계 실행 기록 (trade · settle — 같은 거래일 두 번 체결·정산 방지)
CREATE TABLE IF NOT EXISTS user_auto_runs (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  job TEXT NOT NULL,
  trade_date TEXT NOT NULL,
  status TEXT NOT NULL,
  trigger TEXT NOT NULL,
  run_at TEXT NOT NULL,
  summary_json TEXT,
  PRIMARY KEY (user_id, job, trade_date)
);
CREATE INDEX IF NOT EXISTS idx_user_auto_runs_user_date ON user_auto_runs(user_id, trade_date);
