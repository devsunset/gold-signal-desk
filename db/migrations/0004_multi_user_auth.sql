-- gold-signal-desk v2.0.0 — 자체 로그인(회원가입·세션) + 사용자별 수동매매·봇 상태 분리 (0004)
-- 멱등(CREATE IF NOT EXISTS) 설계. 기존 manual_account / manual_trades(공용 레거시)와
-- 공용 공식 자동매매 기록(forward_accounts · forward_trades · forward_daily_snapshots)은 그대로 보존한다.

-- 1) 사용자 계정 (아이디는 소문자 정규화 저장 · 비밀번호는 PBKDF2-SHA256 100,000회 + 별도 솔트)
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username ON users(username);

-- 2) 로그인 세션 (원문 세션 토큰은 저장하지 않고 SHA-256 해시만 token_hash 에 보관)
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

-- 3) 사용자별 수동매매 모의계좌 (가입 시 기본 시드 10,000,000원)
CREATE TABLE IF NOT EXISTS user_manual_accounts (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  initial_seed INTEGER NOT NULL DEFAULT 10000000,
  cash INTEGER NOT NULL DEFAULT 10000000,
  gold_grams INTEGER NOT NULL DEFAULT 0,
  avg_cost REAL NOT NULL DEFAULT 0,
  realized_pnl INTEGER NOT NULL DEFAULT 0,
  total_fees INTEGER NOT NULL DEFAULT 0,
  trade_count INTEGER NOT NULL DEFAULT 0,
  last_trade_date TEXT,
  free_fill INTEGER NOT NULL DEFAULT 1,
  version INTEGER NOT NULL DEFAULT 0,
  last_op_id TEXT,
  updated_at TEXT NOT NULL
);

-- 4) 사용자별 수동매매 체결 이력
CREATE TABLE IF NOT EXISTS user_manual_trades (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  trade_date TEXT NOT NULL,
  created_at TEXT NOT NULL,
  side TEXT NOT NULL,
  grams INTEGER NOT NULL,
  market_price INTEGER NOT NULL,
  slippage_krw INTEGER NOT NULL DEFAULT 0,
  exec_price INTEGER NOT NULL,
  gross_amount INTEGER NOT NULL,
  fee INTEGER NOT NULL,
  net_amount INTEGER NOT NULL,
  realized_pnl INTEGER,
  cash_after INTEGER NOT NULL,
  gold_after INTEGER NOT NULL,
  mode TEXT,
  note TEXT
);
CREATE INDEX IF NOT EXISTS idx_user_manual_trades_user ON user_manual_trades(user_id, id DESC);

-- 5) 사용자별 자동매매 봇 상태 (일시정지/재개는 계정별로만 저장 — 공용 벤치마크는 누구도 직접 바꾸지 않는다)
CREATE TABLE IF NOT EXISTS user_bot_states (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL,
  paused INTEGER NOT NULL DEFAULT 0,
  custom_note TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, bot_id)
);
