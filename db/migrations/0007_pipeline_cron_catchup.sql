-- gold-signal-desk v2.3.0 — 파이프라인 실행 트리거 구분 + 소급 보정(Catch-up) 멱등성 잠금 (0007)
-- 배경: GitHub Actions schedule 이 4~10시간 지연 실행되면서 단계가 장외·자정 이후에 돌았고,
--       지연 실행을 막을 장치(단계별 1회 실행 잠금)와 실행 경로 표시(cron/dispatch/worker/catchup)가 없었다.
-- 1) pipeline_runs.trigger : 'cron'(GitHub schedule) | 'worker'(Cloudflare Worker cron → workflow_dispatch)
--                            | 'dispatch'(수동 workflow_dispatch) | 'catchup'(접속 시 소급 보정) | 'manual'
-- 2) pipeline_claims       : (job, trade_date) 단위 실행 잠금 — Python(GitHub Actions)과 JS(Pages Functions 소급 보정)가
--                            같은 잠금을 공유해 같은 날 단계가 두 번 체결·정산되지 않게 한다(멱등).
-- 적용: scripts/apply_d1_migration.py 가 컬럼·테이블 존재를 확인한 뒤 1회만 실행한다(멱등).

ALTER TABLE pipeline_runs ADD COLUMN trigger TEXT NOT NULL DEFAULT 'cron';

CREATE TABLE IF NOT EXISTS pipeline_claims (
  job TEXT NOT NULL,
  trade_date TEXT NOT NULL,
  claimed_at TEXT NOT NULL,
  trigger TEXT NOT NULL,
  PRIMARY KEY (job, trade_date)
);

CREATE INDEX IF NOT EXISTS idx_pipeline_runs_job_date ON pipeline_runs(job, trade_date, status);
