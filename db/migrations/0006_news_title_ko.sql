-- gold-signal-desk v2.2.0 — 뉴스 한글 제목(title_ko) 컬럼 (0006)
--   - 뉴스 수집 시 영문 제목을 한글 제목으로 생성해 저장한다(실패 시 NULL 폴백 → 원제 표시).
--   - 기존 행은 scripts/backfill_title_ko.py 로 백필한다.
-- 적용은 scripts/apply_d1_migration.py 가 PRAGMA table_info(news) 로 컬럼 존재를 확인한 뒤 1회만 실행한다(멱등).
-- (SQLite 는 ADD COLUMN IF NOT EXISTS 를 지원하지 않으므로 스크립트의 사전 검사로 멱등성을 보장한다.)

ALTER TABLE news ADD COLUMN title_ko TEXT;
