-- gold-signal-desk D1 스키마 v1.0.0
-- 실전 포워드 테스트(오늘부터 앞으로 쌓이는 기록) + 수동 모의계좌 + 과거 참고 백테스트 + 뉴스

-- 1) 실제 시세 일별 데이터 (최근 1년, 데스크 지표 계산 + 과거 참고 백테스트용)
CREATE TABLE IF NOT EXISTS daily_prices (
  trade_date TEXT PRIMARY KEY,
  gold_usd REAL NOT NULL,          -- GC=F 종가 (USD/oz)
  usdkrw REAL NOT NULL,            -- USD/KRW 종가
  dxy REAL,                        -- DX-Y.NYB
  us10y REAL,                      -- ^TNX (%)
  vix REAL,                        -- ^VIX
  gold_krw INTEGER NOT NULL,       -- 1g 원화 이론 환산가 (10원 호가 반올림)
  gold_krw_krx INTEGER,            -- KRX 공식 종가 (조회 가능 시; 실패 시 NULL)
  premium_pct REAL,                -- 괴리율 (KRX - 이론)/이론 * 100
  price_source TEXT NOT NULL DEFAULT 'theoretical',
  mom5_pct REAL, mom20_pct REAL, fx10_pct REAL, dxy10_pct REAL, us10y_bp REAL,
  vol20_pct REAL, quant_score REAL,
  updated_at TEXT NOT NULL
);

-- 2) 거시·금 뉴스 (Google News RSS 수집, url_hash 중복 제거)
CREATE TABLE IF NOT EXISTS news (
  url_hash TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  link TEXT NOT NULL,
  source TEXT,
  published_at TEXT,
  query TEXT,
  lang TEXT,
  summary TEXT,
  sentiment_score REAL,
  sentiment_label TEXT,
  keywords TEXT,
  collected_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_news_published ON news(published_at DESC);

-- 3) 데스크 최신 신호 (장전 확정 전 참고 신호 포함)
CREATE TABLE IF NOT EXISTS market_signal (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  as_of_date TEXT NOT NULL,
  generated_at TEXT NOT NULL,
  price_basis INTEGER NOT NULL,
  price_source TEXT,
  composite_score REAL, quant_score REAL, news_score REAL,
  signal TEXT, signal_label TEXT,
  expected_move_pct REAL, expected_signed_pct REAL, expected_low_pct REAL, expected_high_pct REAL,
  fee_roundtrip_pct REAL, fee_edge_pct REAL, friction_pct REAL,
  passes_fee INTEGER, passes_friction INTEGER,
  confidence REAL, vol20_pct REAL,
  reason1 TEXT, reason2 TEXT, reason3 TEXT,
  quant_json TEXT, news_meta_json TEXT
);

-- 4) 포워드 테스트: 08:30 장전 예측 (미리 확정 저장 → 룩어헤드 방지)
CREATE TABLE IF NOT EXISTS forward_predictions (
  predict_date TEXT PRIMARY KEY,
  generated_at TEXT NOT NULL,
  price_basis INTEGER NOT NULL,
  price_basis_source TEXT,
  composite_score REAL NOT NULL, quant_score REAL, news_score REAL,
  signal TEXT NOT NULL, signal_label TEXT NOT NULL,
  expected_move_pct REAL, expected_signed_pct REAL, expected_low_pct REAL, expected_high_pct REAL,
  fee_edge_pct REAL, friction_pct REAL, passes_fee INTEGER, passes_friction INTEGER,
  confidence REAL, vol20_pct REAL,
  reason1 TEXT, reason2 TEXT, reason3 TEXT,
  actual_date TEXT, actual_close INTEGER, actual_return_pct REAL, actual_direction TEXT,
  hit INTEGER, evaluated_at TEXT
);

-- 5) 09:40 개장 40분 후 진정 체크 (급등락 추격매수 보류)
CREATE TABLE IF NOT EXISTS forward_open_checks (
  trade_date TEXT PRIMARY KEY,
  checked_at TEXT NOT NULL,
  price_basis INTEGER,
  check_price INTEGER,
  gap_pct REAL,
  threshold_pct REAL,
  status TEXT NOT NULL,            -- normal | overheated | no_prediction
  note TEXT
);

-- 6) 포워드 테스트 4대 봇 계좌 (초기 10,000,000원 · 0g · 0건에서 출발)
CREATE TABLE IF NOT EXISTS forward_accounts (
  strategy_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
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
  risk_baseline_equity REAL,        -- 재개 시 현재 자산으로 새 기준선 설정 (NULL 이면 초기 시드)
  resumed_at TEXT,
  status TEXT NOT NULL DEFAULT 'NORMAL',
  updated_at TEXT NOT NULL
);

-- 7) 포워드 테스트 체결 이력 (기준가/슬리피지/체결가 분리 저장)
CREATE TABLE IF NOT EXISTS forward_trades (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  strategy_id TEXT NOT NULL,
  trade_date TEXT NOT NULL,
  executed_at TEXT NOT NULL,
  timing TEXT NOT NULL DEFAULT 'intraday',   -- intraday | delayed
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
  price_source TEXT
);
CREATE INDEX IF NOT EXISTS idx_ftrades_strategy_date ON forward_trades(strategy_id, trade_date);

-- 8) 포워드 테스트 일별 자산 스냅샷 (15:45 종가 정산)
CREATE TABLE IF NOT EXISTS forward_daily_snapshots (
  strategy_id TEXT NOT NULL,
  trade_date TEXT NOT NULL,
  equity_krw INTEGER NOT NULL,
  cash_krw INTEGER NOT NULL,
  grams INTEGER NOT NULL,
  price_krw INTEGER NOT NULL,
  daily_return_pct REAL,
  cum_return_pct REAL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (strategy_id, trade_date)
);

-- 9) 리스크 안전장치 기준 (자동매매 봇 3종: ai_signal, fee_guard, momentum_dca)
CREATE TABLE IF NOT EXISTS risk_rules (
  strategy_id TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 1,
  max_consecutive_stops INTEGER NOT NULL DEFAULT 2,
  cooldown_days INTEGER NOT NULL DEFAULT 3,
  defensive_loss_pct REAL NOT NULL DEFAULT 3.0,
  defensive_size_cut_pct REAL NOT NULL DEFAULT 50.0,
  circuit_loss_pct REAL NOT NULL DEFAULT 5.0,
  circuit_mdd_pct REAL NOT NULL DEFAULT 7.0,
  fee_window_days INTEGER NOT NULL DEFAULT 20,
  fee_brake_pct REAL NOT NULL DEFAULT 1.5,
  fee_brake_score_boost REAL NOT NULL DEFAULT 10.0,
  liquidate_on_pause INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

-- 10) 리스크 발동 이력 (쿨다운/방어 모드/수수료 브레이크/정지/재개/기준 변경)
CREATE TABLE IF NOT EXISTS risk_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  strategy_id TEXT NOT NULL,
  event_at TEXT NOT NULL,
  trade_date TEXT,
  event_type TEXT,
  code TEXT,
  message TEXT,
  details_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_risk_events_at ON risk_events(event_at DESC);

-- 11) 앱 설정 (슬리피지, 개장 급변 가드 등)
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 12) 내 수동 모의투자 계좌 (단일 행 id=1)
CREATE TABLE IF NOT EXISTS manual_account (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  seed_krw INTEGER NOT NULL,
  cash_krw INTEGER NOT NULL,
  grams INTEGER NOT NULL DEFAULT 0,
  avg_cost REAL NOT NULL DEFAULT 0,
  realized_pnl_krw INTEGER NOT NULL DEFAULT 0,
  total_fees_krw INTEGER NOT NULL DEFAULT 0,
  trade_count INTEGER NOT NULL DEFAULT 0,
  last_trade_date TEXT,
  free_fill INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS manual_trades (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trade_date TEXT NOT NULL,
  executed_at TEXT NOT NULL,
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
  mode TEXT,
  note TEXT
);

-- 13) 과거 참고 백테스트 (메인 리더보드 아님 — "과거 참고용" 탭)
CREATE TABLE IF NOT EXISTS backtest_runs (
  run_id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  params_json TEXT,
  initial_capital INTEGER,
  fee_guard_margin_pct REAL,
  take_profit_pct REAL,
  stop_loss_pct REAL,
  start_date TEXT,
  end_date TEXT,
  trading_days INTEGER,
  data_source TEXT,
  is_default INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS backtest_strategy_results (
  run_id TEXT NOT NULL,
  strategy_id TEXT NOT NULL,
  name TEXT,
  badge TEXT,
  initial_capital INTEGER,
  final_value INTEGER,
  net_profit_krw INTEGER,
  return_pct REAL,
  total_fees_krw INTEGER,
  trade_count INTEGER,
  win_rate_pct REAL,
  mdd_pct REAL,
  alpha_pct REAL,
  final_grams INTEGER,
  final_cash_krw INTEGER,
  paused_during_test INTEGER,
  pause_json TEXT,
  PRIMARY KEY (run_id, strategy_id)
);

CREATE TABLE IF NOT EXISTS backtest_equity_curve (
  run_id TEXT NOT NULL,
  strategy_id TEXT NOT NULL,
  trade_date TEXT NOT NULL,
  equity_krw INTEGER NOT NULL,
  PRIMARY KEY (run_id, strategy_id, trade_date)
);

CREATE TABLE IF NOT EXISTS backtest_trades (
  run_id TEXT NOT NULL,
  strategy_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  trade_date TEXT NOT NULL,
  side TEXT NOT NULL,
  grams INTEGER NOT NULL,
  ref_price INTEGER,
  fill_price INTEGER NOT NULL,
  slippage_krw INTEGER DEFAULT 0,
  gross_krw INTEGER,
  fee_krw INTEGER,
  net_krw INTEGER,
  realized_pnl_krw INTEGER,
  cash_after INTEGER,
  grams_after INTEGER,
  reason TEXT,
  note TEXT,
  is_stop_loss INTEGER DEFAULT 0,
  PRIMARY KEY (run_id, strategy_id, seq)
);

-- 14) 파이프라인 실행 로그
CREATE TABLE IF NOT EXISTS pipeline_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job TEXT NOT NULL,
  trade_date TEXT,
  run_at TEXT NOT NULL,
  status TEXT,
  summary TEXT
);

-- ---------------------------------------------------------------------------
-- 초기 시드: 포워드 테스트 4대 봇 (2026-12-22 개시 · D+0, 10,000,000원 · 0g · 0건)
-- ---------------------------------------------------------------------------
INSERT OR IGNORE INTO forward_accounts
  (strategy_id, name, start_date, initial_capital, cash_krw, peak_equity, status, updated_at)
VALUES
  ('buy_hold', '단순 보유 · 기준선', '2026-12-22', 10000000, 10000000, 10000000, 'NORMAL', '2026-12-22T00:00:00+09:00'),
  ('ai_signal', '단순 AI 신호 봇', '2026-12-22', 10000000, 10000000, 10000000, 'NORMAL', '2026-12-22T00:00:00+09:00'),
  ('fee_guard', '수수료 방어형 봇', '2026-12-22', 10000000, 10000000, 10000000, 'NORMAL', '2026-12-22T00:00:00+09:00'),
  ('momentum_dca', '분할·모멘텀 봇', '2026-12-22', 10000000, 10000000, 10000000, 'NORMAL', '2026-12-22T00:00:00+09:00');

INSERT OR IGNORE INTO risk_rules (strategy_id, updated_at) VALUES
  ('ai_signal', '2026-12-22T00:00:00+09:00'),
  ('fee_guard', '2026-12-22T00:00:00+09:00'),
  ('momentum_dca', '2026-12-22T00:00:00+09:00');

INSERT OR IGNORE INTO manual_account (id, seed_krw, cash_krw, free_fill, updated_at)
VALUES (1, 10000000, 10000000, 1, '2026-12-22T00:00:00+09:00');

INSERT OR IGNORE INTO app_settings (key, value, updated_at) VALUES
  ('slippage_enabled', '1', '2026-12-22T00:00:00+09:00'),
  ('slippage_pct', '0.05', '2026-12-22T00:00:00+09:00'),
  ('slippage_min_krw', '10', '2026-12-22T00:00:00+09:00'),
  ('open_check_gap_pct', '1.5', '2026-12-22T00:00:00+09:00');
