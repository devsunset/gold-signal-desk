-- gold-signal-desk v1.2.0 — KRX 금현물 실거래가 연동 (0003)
-- 1) daily_prices: 메인 기준가(gold_krw)를 KRX 실제 종가로 저장하고, Yahoo 이론 환산가는 gold_krw_theory 에 보존
--    - gold_krw_krx    : KRX 금시장 실제 종가 (원/g, 조회 실패 시 NULL)
--    - gold_krw_theory : (GC=F × USD/KRW) ÷ 31.1034768 → 10원 호가 이론 환산가
--    - premium_pct     : (KRX − 이론) / 이론 × 100
--    - price_source    : 'krx' | 'theoretical'
-- 2) latest_quote: 실시간 기준가 단일 소스에 KRX 실제가·이론가·괴리율·KRX 체결 시각 추가
--    - krx_price 가 NULL 이면 이론가 대체 표시(폴백) 상태로 해석한다.

ALTER TABLE daily_prices ADD COLUMN gold_krw_theory INTEGER;

ALTER TABLE latest_quote ADD COLUMN krx_price INTEGER;
ALTER TABLE latest_quote ADD COLUMN theory_price INTEGER;
ALTER TABLE latest_quote ADD COLUMN premium_pct REAL;
ALTER TABLE latest_quote ADD COLUMN krx_traded_at TEXT;

-- 기존 행 백필: 기존 gold_krw 는 이론 환산가였다 → gold_krw_theory 에 보존.
UPDATE daily_prices SET gold_krw_theory = gold_krw WHERE gold_krw_theory IS NULL AND gold_krw_krx IS NULL;
-- KRX 종가가 이미 있던 행은 gold_krw 를 실제 KRX 종가로 맞춘다.
UPDATE daily_prices SET gold_krw = gold_krw_krx, price_source = 'krx' WHERE gold_krw_krx IS NOT NULL AND gold_krw_krx > 0;
