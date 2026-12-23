-- gold-signal-desk D1 스키마 v1.0.0 QA 보강 마이그레이션 (0002)
-- 1) 쓰기 보호: 낙관적 락(version·last_op_id) + 관리자 쓰기 감사 로그
-- 2) KRX 거래일 플래그(is_trading_day) — 휴장일은 과거 데이터에 남겨 두되 거래일 계산·조회에서 제외
-- 3) 최신 기준가 단일 소스(latest_quote) — 데스크·모의투자·자동매매 현황·리스크 공용

ALTER TABLE manual_account ADD COLUMN version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE manual_account ADD COLUMN last_op_id TEXT;

ALTER TABLE daily_prices ADD COLUMN is_trading_day INTEGER NOT NULL DEFAULT 1;

-- KRX 휴장일(2025~2027) 표시: daily_prices 에 있는 휴장일 행은 거래일 아님으로 표시
UPDATE daily_prices SET is_trading_day = 0 WHERE trade_date IN ('2025-01-01','2025-01-27','2025-01-28','2025-01-29','2025-01-30','2025-03-03','2025-05-01','2025-05-05','2025-05-06','2025-06-03','2025-06-06','2025-08-15','2025-10-03','2025-10-06','2025-10-07','2025-10-08','2025-10-09','2025-12-25','2025-12-31','2026-01-01','2026-02-16','2026-02-17','2026-02-18','2026-03-02','2026-05-01','2026-05-05','2026-05-25','2026-06-03','2026-07-17','2026-08-17','2026-09-24','2026-09-25','2026-10-05','2026-10-09','2026-12-25','2026-12-31','2027-01-01','2027-02-08','2027-02-09','2027-03-01','2027-05-03','2027-05-05','2027-05-13','2027-07-19','2027-08-16','2027-09-14','2027-09-15','2027-09-16','2027-10-04','2027-10-11','2027-12-27','2027-12-31');
UPDATE daily_prices SET is_trading_day = 1 WHERE trade_date NOT IN ('2025-01-01','2025-01-27','2025-01-28','2025-01-29','2025-01-30','2025-03-03','2025-05-01','2025-05-05','2025-05-06','2025-06-03','2025-06-06','2025-08-15','2025-10-03','2025-10-06','2025-10-07','2025-10-08','2025-10-09','2025-12-25','2025-12-31','2026-01-01','2026-02-16','2026-02-17','2026-02-18','2026-03-02','2026-05-01','2026-05-05','2026-05-25','2026-06-03','2026-07-17','2026-08-17','2026-09-24','2026-09-25','2026-10-05','2026-10-09','2026-12-25','2026-12-31','2027-01-01','2027-02-08','2027-02-09','2027-03-01','2027-05-03','2027-05-05','2027-05-13','2027-07-19','2027-08-16','2027-09-14','2027-09-15','2027-09-16','2027-10-04','2027-10-11','2027-12-27','2027-12-31');

CREATE TABLE IF NOT EXISTS latest_quote (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  price_krw INTEGER NOT NULL,
  gold_usd REAL,
  usdkrw REAL,
  quote_time TEXT NOT NULL,
  source TEXT NOT NULL,
  source_label TEXT,
  fetched_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS admin_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT,
  ua TEXT
);
CREATE INDEX IF NOT EXISTS idx_admin_audit_at ON admin_audit(at DESC);

CREATE INDEX IF NOT EXISTS idx_ftrades_date_strategy ON forward_trades(trade_date, strategy_id);
