# GOLD SIGNAL DESK

케이뱅크(NH투자증권 제휴) **KRX 금시장 1g 현물 투자**를 위한 가상 모의투자 · **실전 포워드 테스트** · 거시/뉴스 리서치 데스크.
Cloudflare Pages + Pages Functions + D1 + Cloudflare Worker Cron Trigger + GitHub Actions 만으로 동작하는 무료 스택입니다. **화면 표기 버전 v2.4.0** (로그인 사용자별 실제 자동매매 계좌(user_auto_*) + 매매 성향 conservative/balanced/aggressive + 오늘 매수 기준 표시 — 공용 ×배율 환산 제거, 공용 1,000만 원 벤치마크는 비교용으로 보존)

> ⚠️ 실제 케이뱅크·NH투자증권 계좌 자동 주문 기능은 없습니다. 가상 모의투자·전략 검증용이며 투자 조언이 아닙니다.

- 라이브: <https://gold-signal-desk.pages.dev>
- 저장소: <https://github.com/devsunset/gold-signal-desk>

---

## 1. 무엇을 하는 서비스인가

| 구분 | 내용 |
| --- | --- |
| **자동매매 현황** | 2026-12-22 개시 · **매일 자동 운용** — 4대 봇(단순 보유 / 단순 AI 신호 / 수수료 방어 / 분할·모멘텀)이 매일 예측·체크·체결·정산한 기록 + **자동매매 이력 카드**(봇·구분 필터, 관망·보류·정지·쿨다운 포함) |
| **데스크** | 시세 히어로 카드(KRX 금 99.99% 1g 실제 체결가 + 국제 이론가·국내 괴리율·본전 기준가 3수치 + 30거래일 추이 스파크라인) · 자동매매 판단(복합 스코어 -100~+100 수평 게이지) · 4단계 하루 타임라인 스텝퍼 · 전략 봇 4대·안전장치 보드 · 최근 자동매매·금 뉴스 2단 · 핵심 지표/판단 근거/수수료 아코디언 |
| **수동매매** | 로그인한 내 모의계좌 — 가입 시 초기 시드 직접 설정(선택, 미입력 시 1,000만 원 · 1,000,000~1,000,000,000원) · 1g 정수 매수/매도/전량 매도, KRX 실거래가·손익분기 실시간 미리보기, 하루 최대 1회 제한, 계좌 초기화/시드 변경. 비로그인 시에는 참고 시세·수수료 프리뷰와 로그인/회원가입 버튼만 표시 |
| **백테스트(과거 참고)** | 과거 1년 일봉으로 같은 규칙을 검증하는 **참고용** 화면 (파라미터 슬라이더로 브라우저 즉시 재계산). 실전 리더보드와 분리 표기 |
| **뉴스·리서치** | Google News RSS(한/영)로 수집한 금·거시 뉴스, 감성 태그·점수·원문 링크 |
| **리스크 안전장치** | 자동매매 봇 3종(기준선 제외)에 쿨다운 · 방어 모드 · 서킷브레이커 · 수수료 브레이크 + 화면에서 기준 변경·일시정지·재개 |

### 실거래 도메인 규칙 (코드로 강제)

- 거래 단위: **1g 정수**
- 호가 단위: **10원** (모든 환산가·체결가 10원 단위 정렬)
- 수수료: **매수 0.22% / 매도 0.22%** (VAT 포함, 왕복 **0.44%**) · 매매차익 **비과세(0%)** · 실물 인출 시 부가세 10%는 안내 문구만
- 슬리피지(기본 ON, UI 조정 가능): **0.05% (최소 10원/g)**, 수수료와 별도
  - 매수 체결가 = 기준가 + max(기준가×0.05%, 10원) → 10원 **올림**
  - 매도 체결가 = 기준가 − max(기준가×0.05%, 10원) → 10원 **내림**
  - 실질 왕복 마찰비용 ≈ 수수료 0.44% + 슬리피지 0.10% = **약 0.54%**
  - 손익분기 표시(통일): 데스크 `본전 기준가` · 수동매매 주문 미리보기 · 계좌 설정이 모두 **실제 KRX 기준가에서 10원 호가·수수료 반올림을 반영한 본전 매도 기준가·상승률**(예: KRX 155,900원 → **156,750원 / +0.55%**)을 같은 값으로 표시하고, 근사 마찰비용(수수료 0.44% + 슬리피지 0.10% = 0.54%)은 참고 문구로 병기
- 장 운영 시간: 평일 **09:00 ~ 15:30 KST** (종가 동시호가 15:20~15:30). 수동매매는 **자유 체결** 토글(기본 ON)로 장외에도 현재 기준가로 모의 주문이 가능하며, 끄면 장중에만 체결됩니다.
- **하루 최대 1회 매매** (수동 계좌·자동매매 봇 동일 · **애매하면 관망·매매 없음**). 같은 날짜 2회째는 사유와 함께 차단되며, 수동 계좌에는 '오늘 매매 한도 리셋(시뮬레이션)'이 있습니다.
- **메인 기준가 = KRX 금시장 실제 체결가(원/g)** — 네이버 증권 공개 JSON `marketindex/metals/M04020000`(국내 금, KRX 금 99.99% 1kg 상품의 g당 가격). 장전에는 직전 거래일 종가, 장중에는 실시간 체결가, 장후에는 당일 종가를 씁니다.
- **국제 이론가** = `(GC=F USD/oz × USD/KRW) ÷ 31.1034768 → 10원 호가 반올림`. 화면에는 KRX 실제 체결가와 이론가의 **괴리율 `(KRX − 이론) / 이론 × 100`(원·%)** 을 보조 지표로 함께 표시합니다.
- KRX 시세를 불러오지 못하면 Yahoo 이론가로 **안전 폴백**하고 화면에 **"이론가 대체 표시"** 배지로 명확히 구분합니다(추정값을 실제 KRX 체결가로 속이지 않음).

---

## 2. 실전 포워드 테스트 — 4단계 타임라인

2026-12-22(D+0) 개시 · 4대 봇 모두 **초기 시드 10,000,000원 · 0g · 체결 0건**에서 출발합니다.
첫 장전 예측은 **2026-12-23(수) 08:30**(cron 08:23 KST)에 저장됩니다.

| 단계 | 규칙 시각 (KST) | GitHub cron (UTC) | 하는 일 |
| --- | --- | --- | --- |
| 1. 장전 리서치·예측 | **08:30** | `23 23 * * 0-4` (08:23 KST) | 밤사이 뉴스·국제 금·환율 수집 → 오늘의 복합 스코어·신호를 `forward_predictions` 에 **미리 확정 저장** (룩어헤드 차단) |
| 2. 개장 40분 진정 체크 | **09:40** | `40 0 * * 1-5` | 08:30 기준가 대비 **±1.5% 이상 급등락**이면 "변동성 과열 → 추격매수 보류(관망)"로 자동 방어, `forward_open_checks` 에 기록 · **아침 급등 목표가 익절**: 보유 중인 관리 봇이 평단 대비 목표(`+N%`, 기본 +3.0%)에 닿으면 `forward_morning_tp_signals` 에 신호 기록 → 15:10 최종 판단에서 `morning_gap_tp`(아침 급등 익절) 로 전량 매도 |
| 3. 최종 판단·체결 | **15:10** (마감 20분 전) | `8 6 * * 1-5` (15:08 KST) | 하루 최대 1회 · 애매하면 매매 없음. **슬리피지 반영 체결가**로 4대 봇 가상 체결 (`forward_trades`). cron 지연으로 15:30 이후 실행되면 `timing='delayed'` + **"지연 체결(장외)"** 배지 |
| 4. 장마감 종가 정산 | **15:45** | `43 6 * * 1-5` (15:43 KST) | 종가 기준 일별 자산 스냅샷(`forward_daily_snapshots`), 08:30 예측의 적중 여부 정산(`actual_close`, `actual_return_pct`, `hit`) |

- **내 자동매매 계좌(v2.4.0)**: 로그인 사용자의 `자동매매` 화면은 공용 벤치마크를 ×배율로 환산 표시하지 않고, **사용자 본인 시드(`user_manual_accounts.initial_seed`)로 실제로 운용·체결·정산하는 계좌**를 보여 줍니다 — D1 `0008_user_auto_trading.sql` 의 `user_auto_settings` · `user_auto_accounts`(봇 4종) · `user_auto_trades` · `user_auto_snapshots` · `user_auto_runs`. 첫 운용 거래일은 활성화 시점 기준(오늘이 KRX 거래일이고 15:30 KST 이전이면 오늘, 아니면 다음 거래일)이며 **과거 매매를 날조하지 않습니다**. 활성 사용자 전원은 파이프라인(`cmd_trade` · `cmd_settle`, `scripts/user_auto.py`)이 같은 거래일에 대해 처리하고, 로그인 접속 시에는 `functions/_lib/user_auto.js` 가 그 사용자의 미처리 거래일만 소급 보정합니다(`pipeline_claims` job `utrade:{user_id}` / `usettle:{user_id}` + `user_auto_runs` 완료 기록으로 멱등). 목표 익절률은 사용자별 `user_bot_states.morning_tp_*` 를 그대로 쓰고(UI 별칭 `target_gain_pct` · `target_gain_enabled`), 시드 변경(`set_seed` · 초기화) 시 내 자동매매 계좌도 새 시드·새 시작 거래일로 초기화됩니다. 비로그인 방문자는 기존 공용 1,000만 원 벤치마크를 그대로 봅니다.
- **매매 성향 · 매수 기준(v2.4.0)**: 오버나이트 갭 컨셉("전날 장을 예상해 사 두고 다음 날 아침 급등 시 목표가에 익절")에 맞춰 과거 1년 KRX 금 1g 일별 데이터 백테스트(`scripts/backtest_profiles.py`, 2025-12-30~2026-12-29 238거래일 · 아침 목표 익절 +3.0% ON)로 고른 3가지 성향 — **보수적(conservative)** AI > +35 · 수수료방어 ≥ +35 & 기대변동 ≥ 1.44% · 분할 ≥ +10 & (눌림 또는 ≥ +35) / **균형(balanced, 기본)** AI > +30 · 수수료방어 ≥ +30 & ≥ 1.34% · 분할 ≥ +5 & (눌림 또는 ≥ +35) / **적극적(aggressive, 기존 v2.3.0)** AI > +15 · 수수료방어 ≥ +25 & ≥ 1.44% · 분할 ≥ 0 & (눌림 또는 ≥ +25). 백테스트 요약(평균 수익률 · MDD): 보수적 +4.26% · 8.75% (매수 21회) / 균형 −0.53% · 13.44% (25회) / 적극적 −8.86% · 17.23% (32회), 단순 보유 −24.66% · 43.34%. 공용 벤치마크 실전 체결은 기존 v2.3.0 임계값 그대로이며, 4중 안전장치(수수료 브레이크 · 방어 모드 · 쿨다운 · 서킷브레이커)와 개장 급변 보호(±1.5%)는 모든 성향에 그대로 적용됩니다. 자동매매 화면의 **매매 성향 · 오늘 매수 기준** 카드는 현재 성향과 봇별 조건 숫자(충족/미충족·보유 중·보류)를 서버(`buy_criteria`, 엔진 `decideAction` 판정)에서 계산해 "왜 오늘은 안 샀는지"를 한눈에 보여 주고, 성향은 `POST /api/risk {action:'set_risk_profile', risk_profile}` 로 본인 계좌만 바꿉니다. 백테스트 탭도 내 성향 기준으로 계산합니다.
- **스케줄러 이중화(v2.3.0)**: 1차는 **Cloudflare Worker Cron Trigger**(`workers/cron`)로 KST 08:23 · 09:40 · 15:08 · 15:43 정각에 깨어나 GitHub Actions `workflow_dispatch`(job · date · trigger=`worker`)를 호출합니다(dispatch 는 즉시 시작). GitHub `schedule` 은 백업으로 남기며, 실측 4~10시간 지연 실행돼도 **실행 시점이 아니라 크론 슬롯 예정 시각으로 KST 거래일을 역산**합니다(`resolve_scheduled_target` — 자정을 넘겨 실행돼도 원래 거래일에 기록).
- **접속 시 소급 보정(Catch-up, v2.3.0)**: 데스크/자동매매 API(GET `/api/dashboard` · `/api/forward`)를 열 때 미처리 거래일 단계(개장 체크 · 체결 · 정산)를 감지해 `functions/_lib/catchup.js` 가 즉시 보정합니다. 지금 시세가 아니라 **그 거래일의 확정 가격**(장중 접속은 실시간 KRX 체결가, 장외·지난 거래일은 `daily_prices` → 네이버 증권 금현물 일별 종가)을 쓰고, `pipeline_claims(job, trade_date)` 잠금 + `pipeline_runs.ok` 확인으로 **같은 날 두 번 체결·정산하지 않습니다**(Python 파이프라인과 같은 잠금 공유). 보정한 단계는 `pipeline_runs.trigger='catchup'` · `forward_trades.timing='catchup'`(UI **소급 보정** 표시)으로 남습니다. 장전 예측이 없던 거래일은 사후에 예측을 만들지 않으며(거래 없음), 휴장일·주말·미래 날짜는 건너뜁니다.
- **장외 체결 방지(v2.3.0)**: `trade` 는 당일 09:00~15:30 KST 장중에만 실시간 시세로 체결(`intraday`)하고, 시간대를 벗어나면 그 거래일 확정 종가로 소급 보정(`catchup`)하거나 종가가 없으면 체결하지 않습니다. 09:40 시간대를 벗어난 `open_check` 는 종가로 오기하지 않고 `late_skipped` 로 기록합니다(15:10 재평가 가드가 대신).
- **cron 지연 시 안전 가드(v2.2.0)**: 09:00 KST 이후에 실행된 `premarket` 은 이미 확정된 당일 `forward_predictions` 를 덮어쓰지 않고 `pipeline_runs` 에 `late_skipped` 로 기록합니다. 기존 예측이 없는 지연 실행도 과거 확정 `daily_prices` 행은 보존(누락 행만 적재)합니다. 09:40 `open_check` 가 미집계여도 15:10 `trade` 는 현재가와 08:30 기준가를 다시 비교(±1.5%)해 안전 진행하며 `guard.open_check_missing=true` 로 남깁니다.
- 적중 기준: 매수(강력 매수) 신호 = 실제 종가 상승 · 매도(강력 매도) 신호 = 하락 · 관망 = |수익률| ≤ 0.44%(수수료 왕복 미만 변동).
- 과거 1년 시세는 **데스크 지표(5/20일 모멘텀, 변동성 등) 계산**과 **과거 참고 백테스트 탭**에만 쓰입니다.

### 4대 봇 규칙

1. `buy_hold` **단순 보유 · 기준선** — 첫 포워드 거래일(예측이 있는 첫 날)에 전량 매수 후 보유. 리스크 규칙 제외.
2. `ai_signal` **단순 AI 신호 봇** — 복합 스코어가 **+15 초과면 매수, −15 미만이면 매도**(관망 구간 ±15 안의 미세 신호로는 거래하지 않아 횡보장 수수료 촐사를 막습니다; 방어 모드·수수료 브레이크 시 매수 임계 추가 상향).
3. `fee_guard` **수수료 방어형 봇 (핵심 추천)** — 기대 변동폭이 `왕복 수수료 0.44% + 안전마진(기본 1.0%)` 이상이고 스코어 ≥ 25 일 때만 진입, 반대 확신(≤ −25)일 때만 청산. 애매하면 무조건 관망.
4. `momentum_dca` **분할·모멘텀 봇** — 하락 구간 4분할 매수(20일선 -0.5% 이하 또는 -1% 급락), 익절 +5% / 손절 -3% / 손절 후 3거래일 쿨다운.

기대 변동폭 `E = |score|/100 × 20일 일간 변동성(%) × √5 × 0.8` (향후 5거래일 기준).

---

## 3. 리스크 안전장치 (자동매매 봇 3종 · 기준선 제외)

기준은 D1 `risk_rules` 에 저장되고 리더보드의 **리스크 패널**에서 수정·일시정지·재개할 수 있습니다. 발동 이력은 `risk_events` 와 API(`/api/risk`, `/api/forward`, `/api/dashboard`)에 반영됩니다.

1. **연속 손절 쿨다운** — 손실 실현 매도 **2회 연속** 시 **3거래일 신규 매수 금지** (`COOLDOWN`). 매도는 허용. 쿨다운 시작일(손절일)은 1일차로 세지 않고 다음 거래일부터 정확히 `cooldown_days` 거래일을 막습니다(이미 쿨다운 중 재손절로 새 쿨다운이 시작·갱신돼도 오늘을 차감하지 않아 1거래일 짧아지지 않음). 같은 날 `trade` 단계가 중복 실행돼도 쿨다운 일수를 두 번 차감하지 않습니다.
2. **방어 모드 (Caution)** — 손익 기준선 대비 누적 **−3.0%** 도달 시 1회 매수 비중 **50% 축소** (`DEFENSIVE`).
3. **서킷 브레이커 (킬 스위치)** — 누적 **−5.0%** 또는 고점 대비 낙폭(MDD) **−7.0%** 도달 시 자동매매 즉시 **일시 정지(`PAUSED`)**. 기본은 *신규 매매 중단 + 보유 유지 + 사용자 확인 대기*, 옵션(`liquidate_on_pause`)을 켜면 정지 시 전량 현금화. 화면에 발동 사유·시각·**재개하기** 버튼이 표시되며, 재개 시 현재 자산을 새 손익·고점 기준선으로 다시 설정합니다.
4. **수수료 과매매 브레이크** — 최근 **20거래일** 누적 수수료가 시드의 **1.5%(150,000원)** 초과 시 보수 모드: 진입 확신도 임계 **+10점** 자동 상향.

봇 카드 상태 배지: `정상 가동` / `쿨다운 N일` / `방어 모드` / `자동매매 정지` (+ `보수 모드`).
리스크 패널에는 봇별 **정지선까지 남은 여유**(예: `-5% 정지선까지 +4.2%p`)와 최근 20거래일 수수료/기준이 표시됩니다.

---

## 4. 데이터 수집·신호 파이프라인

### 시세 (KRX 금현물 실거래가 + Yahoo Finance 공개 chart API, 더미 데이터 없음)

- **KRX 금현물 실거래가(메인)**: 네이버 증권 marketindex — 현재가 `https://api.stock.naver.com/marketindex/metals/M04020000`, 일별 종가 `https://api.stock.naver.com/marketindex/metals/M04020000/prices?page=N&pageSize=60` (KRX 금 99.99% 1g, 원/g · 무료·인증키 없음)
- **Yahoo Finance(지표·이론가)**: `GC=F` 국제 금 선물(USD/oz) · `KRW=X` USD/KRW · `DX-Y.NYB` 달러인덱스 · `^TNX` 미 10년물 · `^VIX` VIX
- 최근 2년 일봉을 받아 지표 계산 후 **최근 1년(약 251거래일)** 을 `daily_prices` 에 적재. `gold_krw` = KRX 실제 종가(실패일은 이론가), `gold_krw_theory` = 이론 환산가, `premium_pct` = 괴리율
- 거래소 시간대(`exchangeTimezoneName`)로 날짜를 정규화하고 주말 바는 제외, 결측은 직전 값으로 전진 채움
- 장중 체결·정산 기준가는 KRX 실시간 체결가(`api.stock.naver.com`)를 우선 사용하고, 실패 시 5분봉 최신 체결가(`GC=F`, `KRW=X`)로 계산한 이론 환산가로 폴백
- 프런트엔드는 `/api/quote`(GET, D1 쓰기 없음)로 장중 30초마다 KRX 실제 체결가·이론가·괴리율을 히어로 카드에 덧씌웁니다

### 뉴스 (Google News RSS)

- 한국어·영문 8개 쿼리 (`금값 전망`, `KRX 금시장`, `FOMC 금리 달러`, `gold price forecast`, `gold price Federal Reserve` 등, `when:7d`) → 최대 80건, `url_hash`(SHA-256 앞 16자)로 중복 제거
- **영문 제목 배치 번역(v2.2.3)**: 영문 뉴스 제목을 청크(최대 20건·2,000자) 단위로 `\n`(줄바꿈) 묶음으로 모아 **청크당 1회 호출(1~2회)**로 한글 제목(`title_ko`)을 번역합니다. 1차 Google gtx, 실패·줄 수 불일치 시에만 청크 절반 분할 재시도 → MyMemory 폴백 → 그래도 실패한 항목만 `title_ko=NULL`(원제 표시)로 두고 수집은 계속합니다. 한국어 제목은 호출 대상에서 제외하고, 호출 횟수는 `translate_api_calls`로 요약·로그에 남깁니다.
- 감성: `GEMINI_API_KEY` 또는 `GROQ_API_KEY` 가 있으면 LLM JSON 요약·점수로 보강, 없으면 한/영 금융 키워드 사전 휴리스틱으로 100% 동작
- 최신성 가중(반감기 36시간) 평균 → 뉴스 감성 −100~+100

### 복합 스코어 (−100 ~ +100)

- **정량 65%**: 금 5일 모멘텀(15%) · 20일 모멘텀(20%) · 원달러 10일 추세(15%) · 달러인덱스 10일 역상관(15%) · 미 10년물 10일 역상관(15%) · VIX 안전자산 선호(10%) · KRX 괴리율 과열 보정(10%, 실제 KRX 종가 있을 때만)
- **뉴스 감성 35%**
- 신호: `≥ +35 강력 매수 / ≥ +15 매수 / −15 초과 ~ +15 미만 관망 / ≤ −15 매도 / ≤ −35 강력 매도`
- 산출물: 신호 라벨 · 근거 3줄 · 향후 5거래일 예상 등락 범위(1σ) · 왕복 수수료(0.44%)/슬리피지 포함(약 0.54%) 대비 기대 순이익 여부

---

## 5. 아키텍처

```
GitHub Actions (daily-gold-pipeline.yml, 평일 4회)
  └─ scripts/collect_and_predict.py --job premarket|open_check|trade|settle
       ├─ 시세(Yahoo) + 뉴스(Google News RSS) 수집 → D1 daily_prices / news / market_signal
       ├─ forward_predictions  (08:30 예측 확정) / forward_open_checks (09:40)
       ├─ 4대 봇 판단·체결 (15:10) → forward_trades / forward_accounts / risk_events
       └─ 종가 스냅샷·적중 정산 (15:45) → forward_daily_snapshots / predictions 정산

Cloudflare Pages (public/)  +  Pages Functions (functions/api/*)  +  D1 (gold-signal-desk-db)
  GET  /api/dashboard   데스크 데이터
  GET  /api/forward     포워드 리더보드 (계좌·스냅샷·예측 적중·체결·리스크 상태)
  GET  /api/risk        리스크 기준·상태·이력
  POST /api/risk        update_rules | reset_rules | update_settings | pause | resume | set_morning_tp (아침 급등 목표가 설정 · 로그인 필수)
  GET  /api/portfolio   내 수동 모의계좌 상태
  POST /api/portfolio   buy | sell | sell_all | reset | set_seed | reset_daily | set_free_fill
  GET  /api/backtest    과거 참고 백테스트(기본 run + 일봉 + 체결)
  GET  /api/news        뉴스·리서치
  GET  /api/health
  GET  /api/auth/me     현재 로그인 사용자 { user: { id, username, display_name } | null }
  POST /api/auth/register  회원가입(가입 즉시 자동 로그인 쿠키 + 초기 시드 계좌 생성 · initial_seed 선택: 미입력 시 10,000,000원, 1,000,000~1,000,000,000원 정수 검증, 범위 밖 400 · v2.1.1 password_confirm 이 있으면 password 와 일치해야 하며 불일치·비문자열 400 PASSWORD_MISMATCH)
  POST /api/auth/login     아이디·비밀번호 로그인 (실패 시 같은 일반 메시지 · 상수시간 비교)
  POST /api/auth/logout    서버 세션 삭제 + 쿠키 만료
  (호환 별칭: GET/POST /api/auth)
```

### 접근 보호 · 쓰기 API 규칙 (QA 보강)

- **읽기(GET)는 공개**, **쓰기(POST)는 동일 오리진(Origin/Referer) + `Content-Type: application/json` 필수** — JSON `null`·배열·빈 본문은 `400`, 교차 출처 `403`, 잘못된 Content-Type `415`, `Access-Control-Allow-Origin: *` 제거.
- **자체 회원가입·로그인(v2.0.0)**: Cloudflare 환경변수 설정 0개 — 기존 D1 + Pages Functions + Web Crypto API 만으로 동작합니다. 비밀번호는 **PBKDF2-SHA256 100,000회 · 사용자별 랜덤 솔트**, 세션은 256비트 랜덤 토큰을 쿠키(`gsd_session`, `HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000`)로만 나가고 DB 에는 **SHA-256 해시(`sessions.token_hash`)만** 저장합니다(30일 만료). v2.1.1 회원가입 모달에는 `비밀번호` 바로 아래 `비밀번호 확인` 칸이 있어 비어 있으면 `비밀번호 확인을 입력해 주세요.`, 다르면 `비밀번호가 일치하지 않습니다.` 안내 후 제출을 막고, 항상 `password_confirm` 을 함께 보냅니다(서버는 `password_confirm` 이 있으면 문자열 일치를 다시 검증해 불일치·비문자열 시 `400 PASSWORD_MISMATCH`). 로그인↔회원가입 탭 전환·모달 닫기 시 확인 칸 값과 오류 문구를 초기화합니다.
- **쓰기 API 는 로그인 세션 필수(미로그인 `401 UNAUTHENTICATED`)**: `/api/portfolio` POST(주문·초기화·시드·자유체결·한도리셋)와 `/api/risk` POST(일시정지·재개·리스크 기준·슬리피지 설정)가 모두 본인 세션 기준으로 동작하며, 각 사용자의 `user_manual_accounts`·`user_manual_trades`·`user_bot_states` 행만 변경합니다. 읽기(GET)는 `/api/dashboard`·`/api/quote`·`/api/forward`·`/api/backtest`·`/api/news`·`/api/health` 모두 공개이며, `/api/portfolio` GET 은 비로그인 시 `{ auth_required: true }` 프리뷰만 반환합니다.
- 모의투자 주문은 `DB.batch()` + 낙관적 락(`user_manual_accounts.version`·`last_op_id`·조건부 UPDATE/INSERT…WHERE EXISTS)으로 동시 매수/동시 `sell_all` 경합 시 한 건만 성공하고 나머지는 `409 CONCURRENT_ORDER` 를 돌려줍니다(현금 복제·잔고 유실 차단).
- **일시정지·재개는 사용자별 상태(`user_bot_states`)**: 로그인한 사용자가 누르면 본인 계정 행만 바뀌고 공용 공식 자동매매 기록(`forward_accounts`·`forward_trades`·`forward_daily_snapshots`)은 누구도 직접 바꾸지 않습니다. `/api/forward`·`/api/risk` GET 은 로그인 상태일 때 본인 `my_bot_states`·`my_paused` 를 병합해 돌려줍니다. `resume` 은 본인 상태가 `paused=1` 인 봇에만 적용됩니다(`409 NOT_PAUSED`).
- 기준가는 `latest_quote` 테이블을 단일 소스로 데스크·자동매매·수동매매·리스크가 함께 사용하며, 화면에 `price_as_of`(기준 시각/날짜)와 소스(`장전 이론가` / `장중 실시간` / `장마감 스냅샷`)를 표시합니다.
- **수동매매 체결 기준가 통일(v2.2.0)**: 주문 POST `/api/portfolio` 는 `/api/quote` 와 같은 실시간 KRX 금현물 시세(`buildQuote`)로 체결 기준가를 잡습니다(실패 시에만 `latest_quote`·`daily_prices` 폴백). 응답에 `ref_price`·`ref_source`·`ref_time`·`price_changed` 를 돌려주고, 미리보기 기준가(`preview_ref_price`)와 체결 시점 호가가 다를 때만 메시지·토스트로 차이를 안내합니다. 주문 응답의 가격·손익분기·평가액도 같은 기준가를 사용합니다.
- **수동매매 주문 기준가 등락(v2.2.4)**: `GET /api/portfolio`(비로그인 프리뷰 포함)·상태 변경 POST 응답의 `price` 객체와 `/api/quote` 응답에 `prev_close`·`change_krw`·`change_pct` 를 포함합니다. 등락은 데스크(`/api/dashboard`)와 같은 공용 헬퍼(`functions/_lib/price.js` `prevCloseFor`·`changeFromPrevClose`)로 계산합니다 — 장중·장마감 실시간 시세는 최신 일봉 종가, 장전 스냅샷·일봉 기준은 직전 일봉 종가가 전일 종가입니다. `price` 에는 `last_close_krw`·`last_close_date` 도 함께 내려 프론트가 실시간 시세(`/api/quote`)를 병합할 때 데스크와 같은 규칙으로 등락을 다시 계산합니다(`mergeLiveQuoteIntoPortfolio`). `/api/quote` `buildQuote()` 는 네이버 금현물 시세의 전일 대비(`fluctuations`)로 `prev_close = price − fluctuations` 를 구하며, 이론가 폴백이면 세 필드 모두 `null` 입니다. 화면의 `수동매매` 주문 기준가 스트립(`155,750원/g` 아래)에 `▼ 150원 -0.10% 전일 종가 대비` 형식으로 표시하고, 상승 레드·하락 블루·보합 중립(라이트는 `--up-ink`/`--down-ink`, 다크는 `--up`/`--down` — 명암비 ≥4.5:1)을 씁니다.
- **뉴스 한글 제목·중복 제거·집계 기준(v2.2.0 → v2.2.3)**: `news.title_ko` 컬럼(`0006_news_title_ko.sql`)에 영문 기사의 한글 제목을 저장합니다. v2.2.3 부터 영문 제목을 청크(최대 20건·2,000자) 단위로 묶어 **배치 1~2회 호출**로 번역하고(1건당 1회 호출 금지), 실패 건만 NULL 폴백합니다. `upsert_news` 는 생성된 `title_ko` 를 저장하되 기존 행의 `title_ko` 가 있으면 보존합니다(NULL 덮어쓰기 금지 — v2.2.0 백필 38건 유지). 정규화 제목(공백·구두점·말줄임 정리)+출처+발행 시각 ±24시간 기준으로 중복 기사를 제거합니다(`scripts/dedupe_news.py`). 뉴스 탭의 감성 분포·점수는 복합 스코어 반영 대상인 채점 수집분 80건(`scored_window`) 기준으로 통일하고 전체 누적 건수는 보조 표기로 분리했습니다.
- **백테스트 API/UI 정합(v2.2.0)**: `GET /api/backtest` 가 저장 결과 대신 UI 와 같은 엔진(`public/engine.js`)으로 재계산해 `results`·`equity`·`trades`를 돌려줍니다(로그인 사용자 `display_seed` 도 반영, 실패 시에만 시드 배율 폴백). `d1` saved run 은 `backtest.py --push` 재적재로 최신 `daily_prices` 기준입니다.
- **/api/quote 보안 헤더(v2.2.0)**: `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, `Cache-Control: no-store`.
- **KRX 거래일 캘린더**(`shared/krx_holidays.json` · `scripts/krx_calendar.py` · `functions/_lib/krx-calendar.js`): 2025~2027 휴장일(설·추석·대체공휴일·근로자의날·연말휴장일 등). 휴장일에는 파이프라인이 예측·체결·정산을 건너뛰고 `holiday` 로그만 남긴 뒤 정상 종료(exit 0)합니다. 치명 오류는 exit 1 로 워크플로를 실패 표시합니다. `daily_prices` 는 삭제 대신 `is_trading_day` 플래그로 구분합니다.
- **15:10 체결 가드**: 09:40 결과만 믿지 않고 15:10 현재가와 08:30 기준가의 괴리를 재평가해(`±1.5%`) 오전 과열이 진정됐으면 허용, 오후 급변 시 보류합니다.
- **뉴스 감성 v2.1**: 달러 강세·금리 인상은 금 악재, 달러 약세·금리 인하·지정학 위기는 금 호재로 역상관 채점 · 단어 경계 정규식 · 부정어 반전(`not optimistic`, `won't drop`, `…지 않는다`) · `#-fall` 같은 깨진 해시태그 제거.
  - v2.1: 금 가격 직접 동사(`gold prices fall/drop/dip/slide/surge/rally/hit record` 등)에 라벨(±15)을 넘는 가중치, `strong/weak(er) dollar` 처럼 주어 **앞**에 오는 달러 수식어 반영, `rate cut bets rise`·`rate hike bets fade` 같은 '금리 배팅 방향' 문형 처리, `steadies/steady` 같은 약한 중립어는 방향으로 읽지 않아 금 하락·상승을 상쇄하지 않음, 일반 악재 단어(`hawkish`, `pressures`, `profit-taking` 등)가 양수로 더해지던 부호 버그 수정, 키워드 라벨 정리(`pressures?` → `pressures`).
- **백테스트 look-ahead 제거**: t일 판단은 t−1일 마감까지의 신호(quant_score·변동성·20일선·전일 수익률)로 체결합니다(기준선 `buy_hold` 만 첫날 매수). 서킷 발동 후 **N거래일 냉각 자동 재개**(기본 10거래일, 0=재개 안 함) 옵션을 제공합니다.
- 뉴스 보존: 최근 90일 초과 기사 자동 정리(`prune_news`).

- 프런트엔드는 의존성 없는 정적 `public/` (HTML/CSS/ES 모듈). 백테스트 슬라이더 재계산은 `public/engine.js` 가 브라우저에서 즉시 수행하며, `scripts/gold_core.py` 와 동일 규칙입니다(`tests/test_engine_parity.mjs` 로 일치 검증).
- 차트는 외부 라이브러리 없이 경량 SVG 로 그립니다.

### D1 테이블

- **포워드 테스트(공용 공식 벤치마크)**: `forward_accounts` · `forward_trades` · `forward_daily_snapshots` · `forward_predictions` · `forward_open_checks`
- **리스크**: `risk_rules` · `risk_events`
- **사용자·인증**: `users` · `sessions`
- **사용자별 수동 모의계좌**: `user_manual_accounts` · `user_manual_trades` (레거시 공용 `manual_account` · `manual_trades` 는 보존만 하고 신규 로그인 사용자는 사용하지 않음)
- **사용자별 봇 상태**: `user_bot_states` (`paused` · `custom_note` + v2.1.0 `morning_tp_enabled` · `morning_tp_pct`)
- **아침 급등 목표가 익절 신호**: `forward_morning_tp_signals` (09:40 개장 체크에서 목표가 도달한 보유 봇 · 평단 · 목표가 · 상승률)
- **시세/뉴스/신호**: `daily_prices` · `news` · `market_signal`
- **과거 참고 백테스트**: `backtest_runs` · `backtest_strategy_results` · `backtest_equity_curve` · `backtest_trades`
- **기타**: `app_settings`(슬리피지·개장 급변 가드) · `pipeline_runs`

`forward_trades` 의 `ref_price`·`fill_price` 와 `user_manual_trades` 의 `market_price`·`exec_price` 는 기준가·실제 체결가를 분리 저장합니다.

---

## 6. 로컬 실행 · 테스트

```bash
pip install -r requirements.txt

# 1) 도메인 단위 테스트 (수수료 0.22% · 10원 호가 · 1g 정수 · 슬리피지 · KRX 환산 공식 · 백테스트 · 리스크 4종
#    · KRX 휴장일 · look-ahead 제거 · 자동 재개 · 수수료 창 · 뉴스 감성 v2.1 · 모순 문구 · 동시 주문 원자성 · 엣지 케이스
#    · 쿨다운 off-by-one 재손절 refresh · pause→resume 상호작용 · 손익분기 통일 · 보안 감사 · 스트레스 · 아침 급등 목표가 익절 · 백테스트 익절/손절 범위 클램핑 · v2.2.0 지연 premarket 가드/뉴스 중복 · v2.2.3 title_ko 배치 번역(15건 1회 호출·순서 매핑·분할 재시도·한국어 제외·기존 보존)) — 156개
python3 -m unittest discover -s tests -v

# 1-a) 파이프라인 4단계 E2E 시뮬레이션 (인메모리 SQLite · 12거래일 + 12/25 휴장일 + 과열 보류/진정 허용
#      + 서킷 정지→재개 + 연속 손절 쿨다운 + 중복 실행/순서 역전/시세·뉴스 소스 실패)
python3 -m unittest tests.test_pipeline_e2e -v

# 1-b) Pages Functions 통합 테스트 (node 22+: node:sqlite 로 D1 모의, 인증/Origin/CSRF·resume 가드·동시 주문 409·
#      title_ko 패스스루 · 수수료 창 휴장일 경계 · 재개 직후 초기화 · 손익분기 통일 · 가입 초기 시드 · 아침 급등 목표가 설정 격리(유저 A 2.5% ↔ B 5.0%) · 회원가입 비밀번호 확인(password_confirm) · 백테스트 시드 연동·익절/손절 범위 · v2.2.0 실시간 체결 기준가·quote 보안헤더·scored_window·백테스트 엔진 재계산 · v2.2.1 뉴스 라벨·POST 응답 실시간 기준가 · v2.2.3 버전 2.2.3·index 푸터/?v=2.2.3 · v2.2.4 수동매매 기준가 전일 종가 대비 등락(prev_close·change_krw·change_pct·quote 등락·UI 정적 검사) · v2.2.5 목표가 익절 카드 2단 리디자인(스위치 role=switch·aria-checked·실시간 순수익·OFF opacity·≤768 1단 정적 검사) · v2.2.6 백테스트 재개 커스텀 드롭다운(네이티브 select 0건·aria-haspopup=listbox/role=listbox/option/aria-selected·문서 리스너 1회 등록·키보드·기본값 동기화·CSS 정적 검사) — 323 assertions)
node tests/test_functions.mjs

# 1-c) R4 스트레스 테스트 (극단 시나리오 4종 × 4전략 + 리스크 기제 발동/해제)
python3 scripts/strategy_review.py --stress

# 2) 로컬 SQLite 로 파이프라인 전체 연습 (D1 대신)
python3 - <<'EOF'
import sqlite3; c=sqlite3.connect('local.sqlite'); c.executescript(open('db/migrations/0001_init.sql').read()); c.commit()
EOF
python3 scripts/collect_and_predict.py --job init --date 2026-12-22 --local-db local.sqlite
python3 scripts/backtest.py --push --local-db local.sqlite
python3 scripts/collect_and_predict.py --job premarket  --local-db local.sqlite --date 2026-12-23
python3 scripts/collect_and_predict.py --job open_check --local-db local.sqlite --date 2026-12-23
python3 scripts/collect_and_predict.py --job trade      --local-db local.sqlite --date 2026-12-23
python3 scripts/collect_and_predict.py --job settle     --local-db local.sqlite --date 2026-12-23

# 3) Python ↔ JS 백테스트 엔진 일치 검증 (node 22+, 픽스처 기반 — data/ 불필요)
node tests/test_engine_parity.mjs

# 3-b) 거래 사유·리스크 코드 한글 매핑 커버리지 (v2.0.2 · morning_gap_tp → 아침 급등 익절 — 59 assertions)
node tests/test_reason_mapping.mjs

# 4) D1 뉴스 감성 재점수화 (v2.1 휴리스틱, --dry-run 으로 변경 내역만 확인)
python3 scripts/rescore_news.py --dry-run
```

### 운영(D1) 최초 적재

```bash
CLOUDFLARE_API_TOKEN=... python3 scripts/collect_and_predict.py --job init --date 2026-12-22
CLOUDFLARE_API_TOKEN=... python3 scripts/backtest.py --push
```

### Cloudflare 배포

```bash
# 원클릭(토큰 복구 후 1회): 토큰 확인 → 테스트 → GitHub main 푸시 → 0002 마이그레이션 → 뉴스 재점수화 → 백테스트 적재 → Pages 배포
bash scripts/deploy_pending.sh
```

토큰이 비어 있으면 아무 것도 바꾸지 않고 안내 후 종료(exit 1)합니다. 단계별 수동 실행:

```bash
wrangler d1 execute gold-signal-desk-db --remote --file db/migrations/0001_init.sql
wrangler d1 execute gold-signal-desk-db --remote --file db/migrations/0002_qa_hardening.sql   # 기존 DB 업그레이드
wrangler d1 execute gold-signal-desk-db --remote --file db/migrations/0004_multi_user_auth.sql  # v2.0.0 자체 로그인·사용자별 분리
wrangler d1 execute gold-signal-desk-db --remote --file db/migrations/0005_morning_tp_target.sql  # v2.1.0 아침 급등 목표가 익절
wrangler d1 execute gold-signal-desk-db --remote --file db/migrations/0006_news_title_ko.sql  # v2.2.0 뉴스 한글 제목
wrangler d1 execute gold-signal-desk-db --remote --file db/migrations/0007_pipeline_cron_catchup.sql  # v2.3.0 트리거 구분·소급 보정 잠금
wrangler d1 execute gold-signal-desk-db --remote --file db/migrations/0008_user_auto_trading.sql  # v2.4.0 사용자별 실제 자동매매 계좌(user_auto_*)
wrangler pages deploy public --project-name gold-signal-desk --branch main
```

`0002_qa_hardening.sql` 은 `manual_account.version/last_op_id`, `daily_prices.is_trading_day`(+휴장일 0 표시), `latest_quote`, `admin_audit` 테이블·인덱스를 추가하며 기존 포워드·수동 계좌 데이터는 보존합니다.
`0004_multi_user_auth.sql` 은 `users`·`sessions`·`user_manual_accounts`·`user_manual_trades`·`user_bot_states` 를 멱등(`CREATE TABLE IF NOT EXISTS`)으로 추가하며 기존 `manual_account`·`manual_trades` 와 공용 `forward_*` 기록은 건드리지 않습니다.
`0005_morning_tp_target.sql` 은 `user_bot_states` 에 `morning_tp_enabled`(기본 1)·`morning_tp_pct`(기본 3.0) 컬럼과 `forward_morning_tp_signals` 테이블을 추가합니다(이미 적용된 DB 는 `apply_d1_migration.py` 가 PRAGMA 로 확인해 건너뜁니다).
`0006_news_title_ko.sql` 은 `news` 에 `title_ko TEXT` 컬럼을 추가합니다(`apply_d1_migration.py` 가 PRAGMA table_info(news) 로 존재를 확인해 1회만 적용). v2.2.3 부터 영문 제목은 배치 번역으로 이 컬럼에 저장하고(기존 값 보존), 번역 실패 항목만 NULL(원제 표시)입니다.
`0007_pipeline_cron_catchup.sql` 은 `pipeline_runs.trigger` · `pipeline_claims` 잠금 테이블을 추가합니다.
`0008_user_auto_trading.sql` 은 `user_auto_settings`(매매 성향 · 시작 거래일) · `user_auto_accounts`(사용자 × 봇 4종) · `user_auto_trades` · `user_auto_snapshots` · `user_auto_runs`(단계 완료 기록)을 멱등으로 추가하며, 공용 `forward_*` 벤치마크와 `user_manual_*` 수동매매 계좌는 건드리지 않습니다(`apply_d1_migration.py` 가 테이블 존재를 확인해 1회만 적용).

`wrangler.toml` 에 `DB` → `gold-signal-desk-db` 바인딩이 들어 있습니다.

---

## 7. 자동 배치 설정 — Cloudflare Worker Cron(1차) + GitHub Actions(백업)

**1차 스케줄러**: `workers/cron` (Cloudflare Worker `gold-signal-desk-cron`)이 평일 KST 08:23 · 09:40 · 15:08 · 15:43 에 깨어나 GitHub REST API 로 `daily-gold-pipeline.yml` 을 `workflow_dispatch` 합니다. Worker Secret `GITHUB_TOKEN`(fine-grained: Actions Read and write) 이 필요하고, 실행 결과는 같은 D1 의 `pipeline_runs(job='dispatch', trigger='worker')` 에 남습니다.
```bash
npx wrangler@4 deploy --config workers/cron/wrangler.toml
printf '%s' "$GITHUB_PAT" | npx wrangler@4 secret put GITHUB_TOKEN --config workers/cron/wrangler.toml
```
**백업**: `.github/workflows/daily-gold-pipeline.yml` 의 GitHub `schedule` 4종(지연 실행돼도 거래일 역산 + 멱등 가드로 안전). 저장소 **Settings → Secrets and variables → Actions** 에 아래를 등록하면 매일 자동으로 예측→체결→정산이 누적됩니다.

| Secret | 필수 | 설명 |
| --- | --- | --- |
| `CLOUDFLARE_API_TOKEN` | 필수 | D1 쓰기 권한이 있는 Cloudflare API 토큰 |
| `CLOUDFLARE_ACCOUNT_ID` | 선택(기본값 내장) | `a7cd439be88426f1740276d189c61b0c` |
| `D1_DATABASE_ID` | 선택(기본값 내장) | `1ef97744-1797-4f8e-b032-f264d6eb0a91` (`gold-signal-desk-db`) |
| `GEMINI_API_KEY` | 선택 | 있으면 뉴스 요약·감성을 Gemini 로 보강 |
| `GROQ_API_KEY` | 선택 | Gemini 없을 때 Groq 으로 보강 |

수동 실행: 저장소 **Actions → gold-signal-desk daily pipeline → Run workflow** 에서 `premarket` / `open_check` / `trade` / `settle` / `ping` / `auto` + `date`(YYYY-MM-DD, 비우면 KST 오늘) 선택. Worker 연결 확인: `GET https://gold-signal-desk-cron.devsunset.workers.dev/?job=ping`.

---

## 8. 화면 구성 (v1.2.0 · GOLD SIGNAL DESK 오리지널 데스크 전면 개편)

- **톤**: 밝고 큰 글씨 — 배경 `#F6F7F9`(다크 `#0C1016`) · 순백 카드(`#FFFFFF` / `#141A22`, radius 14~16px) · 차콜 텍스트 `#191F28` · 한국 증시 레드 `#E13B3E` / 블루 `#2563EB` · 골드 액센트 `#B98A2E` · 컨테이너 최대 **1140px**
- **케이뱅크 카피 요소 제거**: 1줄 행 카드+솔리드 라운드 필 버튼 ✕ · 2×2 파스텔 칩/아이콘 카드 ✕ · `D+N일째 자동매매 중` 골드바 원형 배지 바 ✕ · 파스텔 칩/필 스타일 ✕
- **데스크(데스크톱 2단 · 모바일 1단)**:
  1. **히어로 시세 카드** — `KRX 금 99.99% 1g` 대형 현재가(34~46px) + 전일 대비 등락(원·%) + `실제 체결가 · KRX` 배지(폴백 시 `이론가 대체 표시`) / 우측 세로 구분선 지표 스트립 3수치(국제 이론가 · 국내 괴리율 · 본전 기준가) / 하단 30거래일 추이 스파크라인
  2. **자동매매 판단 & 오늘 일정 패널** — 복합 스코어 수평 게이지 바(−100~+100, 악재↔관망↔호재 존 + 마커) · 판단 한 줄 요약 · **핵심 지표 5종 컴팩트 그리드(국제 금 · 원/달러 · 달러인덱스 · 미 10년물 · VIX)** · **오늘의 판단 근거 요약** · 4단계 타임라인 스텝퍼(08:30 장전 예측 → 09:40 개장 체크 → 15:10 최종 체결 → 15:45 종가 정산) · 다음 실행 카운트다운(스텝퍼의 `다음 실행`과 같은 `nextStep()` 판정을 공유)
  3. **전략 봇 & 안전장치 보드** — 4대 봇 요약 행(현재 자산·수익률·상태, 부제 `핵심 · 0g · 0건` 형식) · 3중 안전장치 상태(서킷브레이커·방어 모드·손절 쿨다운·수수료 브레이크) 여유/발동 한눈 표
  4. **최근 자동매매 · 금 뉴스 2단**(모바일 1단) — 최근 체결/관망 로그(이력 2건 이하면 오늘의 판단 요약: 복합 점수 · 기대 변동폭 vs 왕복 마찰비용 · 다음 체결 예정 시각 병기) · 최신 뉴스 3건(한글 제목/원제 + 감성 아이콘 필 배지)
  5. 하단 아코디언 — 수수료/본전 안내 · 시세 안내(지표·판단 근거는 카드로 이동해 중복 제거)
- **백테스트 재개 커스텀 드롭다운(v2.2.6)**: `백테스트` 탭 파라미터 카드의 `서킷 발동 후 자동 재개` 컨트롤을 OS 기본 `<select>` 팝업 대신 앱 테마(라이트·다크)에 맞춘 커스텀 드롭다운으로 교체했습니다. 트리거 버튼(`#bt-resume`)은 현재 선택된 라벨 + 우측 화살표(열리면 180° 회전)로 44px 높이·기존 폼 필드 테두리·골드 포커스 링을 따르고, 메뉴(`#bt-resume-menu`, `role="listbox"`)는 트리거 바로 아래에 붙는 카드형 리스트로 선택 항목을 골드 톤 배경·굵은 글씨·체크 표시로 강조합니다. 옵션 4종의 값·라벨(`BT_RESUME_OPTS` — 기존 `resumeOpts` 재사용)은 그대로이며, 옵션을 고르면 즉시 `state.btParams.pause_resume_days`에 반영하고 트리거 라벨·`aria-selected`를 갱신한 뒤 메뉴를 닫고 `recompute()`로 백테스트 결과를 다시 계산합니다. `기본값으로`를 누르면 `10거래일 냉각 후 재개 (기본)`으로 표시 라벨·선택 상태도 함께 돌아갑니다. 바깥 클릭(pointerdown·click)과 `Escape`로 닫히며, 문서 리스너는 `bindBtSelectGlobal()`에서 한 번만 등록해 탭 전환·재렌더 때 중복되지 않습니다. 키보드는 `aria-haspopup="listbox"`·`aria-expanded`·`role="option"`·`aria-selected`와 함께 ArrowUp/ArrowDown(+Home/End)·Enter/Space·Escape·Tab을 지원합니다.
- **아침 급등 목표가 익절 카드 리디자인(v2.2.5)**: `자동매매` 탭의 목표가 설정 카드를 데스크톱 2단 균형 레이아웃(`grid-template-columns: minmax(0, 1.35fr) minmax(280px, 1fr)`, gap 20px)으로 다시 만들었습니다. 헤더는 한 줄에 좌측 제목 `아침 급등 목표가 익절` + 보조 `내 목표가 설정`, 우측에 `적용 봇 3종 · 기본값/내 설정` 뱃지와 `role="switch"`·`aria-checked` 를 유지한 ON/OFF 토글 스위치를 둡니다(기존 `#mtp-enabled`·폼 제출·저장 로직 그대로). 좌측 설정 영역은 `목표 상승률` 라벨 + 콤팩트 입력칸(`3.0 %`) + 4등분 세그먼트 칩(`+1.5% / +2% / +3% / +5%`), 우측은 골드 톤 요약 박스에 `예상 실질 순수익` 큰 숫자(예 `+2.45%`, 실시간 계산) + `왕복 마찰 0.55% 차감 · 09:40 감지 → 15:10 익절` 한 줄 + 전폭 `저장` 버튼(44px)을 배치합니다. OFF 상태에서는 입력·요약 영역만 `opacity: 0.5` 로 톤다운되고 토글·저장은 그대로 조작할 수 있습니다. 모바일 ≤768px(390/360px)에서는 1단 세로 스택(입력 → 4등분 칩 → 요약 박스 → 전폭 저장)으로 전환되어 가로 오버플로가 없습니다.
- **수동매매 주문 기준가 등락 표시(v2.2.4)**: `수동매매` 탭 주문 기준가 스트립(비로그인·로그인 공통)의 `155,750원/g` 바로 아래에 데스크 히어로와 같은 형식의 전일 종가 대비 등락(`▲ 320원 +0.21%` · `▼ 150원 -0.10%` · 보합 `– 0원 0.00%` + `전일 종가 대비`)을 표시합니다. 상승은 레드, 하락은 블루, 보합은 중립 색이며 라이트 모드에서는 명암비를 위해 진한 잉크 색(`--up-ink` `#c22b2e` 5.71:1 · `--down-ink` `#1d4ed8` 6.70:1)을, 다크 모드에서는 `--up` `#f45c68` 5.48:1 · `--down` `#4c8dff` 5.46:1 을 씁니다. 390px 모바일에서는 `flex-wrap` 으로 자연스럽게 줄바꿈되며 가로 오버플로가 없습니다.
- **뉴스 제목 배치 최소 호출 번역(v2.2.3)**: 뉴스 수집 파이프라인(`scripts/collect_and_predict.py`)이 영문 기사 중 `title_ko` 가 없는 제목을 청크(최대 20건·2,000자) 단위로 모아 `\n` 줄바꿈으로 묶은 뒤 **청크당 1회 호출**로 번역합니다(영문 20건 → 1~2회 호출). 1차 Google gtx 호출이 실패(HTTP 429·타임아웃)하면 이번 실행은 MyMemory 폴백으로 전환하고, 응답 줄 수가 입력 제목 수와 다르면 해당 청크를 절반 분할해 1회 재시도한 뒤 MyMemory 폴백 → 그래도 실패한 항목만 `title_ko=NULL` 로 두고 수집은 계속합니다. 한국어 제목은 번역 대상에서 제외하며, 호출 횟수는 `translate_api_calls`(·`translate_chunks`·`translate_items`·`translate_failed`)로 `collect_report.json`·`pipeline_runs.summary`·stderr 로그에 남습니다. `upsert_news` 는 생성된 `title_ko` 를 저장하고 기존 행의 `title_ko` 가 있으면 NULL 로 덮어쓰지 않고 보존합니다(v2.2.0 백필 38건 유지). v2.2.2 에서 잠시 제거했던 외부 번역 호출을 이 방식으로 복원했습니다.
- **P3 관찰 2건 마감(v2.2.1)**: (1) 뉴스 탭의 집계 기준 문구 `최신 80건 기준`을 실제 집계(마지막 채점 수집분 80건, `scored_window.label`)에 맞게 `채점 수집분 80건 기준`(짧은 자리 `채점 80건 기준`)으로 정리했습니다. (2) 수동매매 상태 변경 POST 응답(`reset_daily`·`reset`·`set_seed`·`set_free_fill`, 주문 포함)도 `buildQuote()` 실시간 KRX 시세(실패 시에만 `latest_quote` 폴백)를 `price.ref`로 사용하고 `ref_price`·`ref_source`·`ref_time`·`ref_live`를 반환합니다. 프론트는 POST 응답의 실시간 기준가를 유지하고(`adoptPortfolioPost`), 폴백 응답일 때만 `/api/quote`를 다시 병합해 한도 리셋 직후 미리보기가 스냅샷으로 튀지 않습니다.
- **QA P1~P3 마감(v2.2.0)**: (1) 수동매매 주문 체결 기준가를 `/api/quote` 와 같은 실시간 KRX 시세로 통일하고 응답에 `ref_price`·`ref_source`·`ref_time`·`price_changed` 를 반환(호가 변동 시에만 차이 안내) (2) GitHub Actions cron 지연 시 `premarket` 이 09:00 KST 이후면 기존 예측을 덮어쓰지 않고 `late_skipped` 기록·일봉 보존 (3) `GET /api/backtest` 엔진 재계산으로 API/UI 100% 정합 + `backtest.py --push` 재적재 (4) 뉴스 `title_ko` 한글 제목 생성·백필 + 중복 기사 2쌍 정리(정규화 제목·출처·±24h) (5) 자동매매 진행 카드 `오늘 예측 확정 · 다음 장전 신호` 문구 수정 (6) 다크 모드 수동매매 보조문구 명암 5.79:1 (7) 뉴스 감성 분포·점수를 채점 수집분 80건(`scored_window`) 기준으로 통일, 전체 누적은 보조 표기 (8) `/api/quote` 보안 헤더 보강.
- **백테스트 시드·익절·손절 범위 개선(v2.1.3)**: 백테스트 탭 `초기 시드`(`#bt-cap`)가 로그인 사용자의 `user_manual_accounts.initial_seed`를 기본값으로 자동 적용합니다(미로그인 10,000,000원). 슬라이더 범위는 1,000,000 ~ `max(100,000,000, 내 시드)`원(step 1,000,000)으로 확장되어 시드가 1억을 넘으면 자동으로 늘어나고, `기본값으로` 버튼도 로그인 시 내 시드로 되돌립니다. `GET /api/backtest`가 `display_seed`·`seed_scale`·`base_seed`·`user_seed`와 `defaults.initial_capital`(내 시드) 및 `initial_capital_min/max`·`take_profit_min/max_pct`·`stop_loss_min/max_pct`를 내려주며, 로그인·회원가입·로그아웃·수동매매 초기 시드 변경 직후 새로고침 없이 `btParams.initial_capital`이 새 시드로 맞춰져 결과 자산·수익금·차트·체결 이력이 즉시 재계산됩니다(나머지 슬라이더 조정값은 유지). 익절(`#bt-tp`)은 `+0.5~+30.0%`, 손절(`#bt-sl`)은 `-0.5~-20.0%`(둘 다 step 0.5)로 확장하고 `public/engine.js`·`scripts/gold_core.py`의 `runBacktest`/`run_backtest`도 같은 범위로 클램핑해 UI·API·엔진이 일치합니다.
- **시드 기준 환산 표시(v2.1.2)**: 로그인한 사용자의 `user_manual_accounts.initial_seed`(회원가입·수동매매 `초기 시드` 설정값)를 기준으로 `데스크`와 `자동매매` 탭의 4대 전략 봇 시드·자산·금액 지표를 환산해 표시합니다(`scale = initial_seed / 10,000,000`). 공용 벤치마크 DB(`forward_accounts`·`forward_daily_snapshots`·`forward_trades`)는 10,000,000원 읽기 전용 기준으로 그대로 두고, 응답을 만들 때만 금액(원)·보유 g·금액 지표(`initial_capital`·`cash_krw`·`equity`·`market_value`·`net_profit_krw`·`realized_pnl_krw`·`total_fees_krw`·`peak_equity`·`risk_baseline_equity`·`fees_last_window`·`fee_threshold`·`equity_curve`·체결 이력 금액)를 환산합니다. 수익률 %·MDD %·Alpha %p·승률·거래 건수·단가(원/g)·리스크 임계치·시각은 환산하지 않습니다. 미로그인 시에는 10,000,000원을 그대로 보여 주며, `GET /api/dashboard`·`GET /api/forward`·`GET /api/risk` 가 `seed_scale`·`display_seed`·`base_seed`·`user_seed` 를 함께 내려줍니다. 프론트는 로그인·회원가입·로그아웃 직후와 수동매매 초기 시드 변경 직후 데스크·자동매매 캐시를 비워 새로고침 없이 새 시드 기준으로 다시 그립니다.
- **회원가입 비밀번호 확인(v2.1.1)**: 회원가입 모달의 `비밀번호` 입력 칸 바로 아래에 `비밀번호 확인`(`type=password`, `autocomplete=new-password`, placeholder `비밀번호 다시 입력`) 칸을 같은 `.field` 스타일로 추가했습니다. 회원가입 모드에서만 보이며, 확인 칸이 비어 있으면 `비밀번호 확인을 입력해 주세요.`, 비밀번호와 다르면 `비밀번호가 일치하지 않습니다.` 를 기존 오류 영역에 표시하고 제출을 막습니다. 탭을 바꾸거나 모달을 닫으면 확인 칸 값과 오류 문구가 초기화됩니다. 제출 본문에는 항상 `password_confirm` 이 포함되고, `POST /api/auth/register` 는 `password_confirm` 이 있으면 문자열이면서 `password` 와 같은지 다시 검증해 다르거나 문자열이 아니면 `400 PASSWORD_MISMATCH`(`비밀번호가 일치하지 않습니다.`)를 반환합니다(`password_confirm` 을 생략한 기존 클라이언트는 통과). PBKDF2-SHA256 100,000회·16바이트 랜덤 솔트·상수시간 비교 로직은 그대로입니다.
- **아침 급등 목표가 익절(v2.1.0): 전날 매수해 둔 1g이 다음날 아침 급등해 목표가에 닿으면 익절하는 오버나이트 갭 전략입니다. 자동매매 탭에 `아침 급등 목표가 익절 · 내 목표가 설정` 컴팩트 카드를 두었습니다 — 로그인 시 토글(ON/OFF) + 숫자 입력(+0.5~20%, 기본 +3.0%) + 빠른 선택(`+1.5% / +2% / +3% / +5%`) + `저장`(44px 균형), 예상 순수익 미리보기(`+3.0% → 실질 순수익 약 +2.45%`, 왕복 마찰 0.55% 차감 = 10원 호가 반올림 반영 손익분기 상승률 기준). 비로그인 시에는 기본 `+3.0%` 와 `로그인 후 변경` 버튼만 표시합니다. 저장은 `POST /api/risk { action:'set_morning_tp', bot_id:'all'|strategy_id, morning_tp_enabled, morning_tp_pct }` — 로그인 필수(미로그인 401), 범위 밖 400, **본인 `user_bot_states` 행만** 변경해 다른 사용자와 섞이지 않습니다(일시정지 상태는 유지). 09:40 개장 체크는 기존 ±1.5% 과열 가드와 함께 보유 중인 관리 봇(기준선 `buy_hold` 제외)의 평단 대비 상승률을 평가해 목표가 도달 시 `forward_morning_tp_signals` 에 `triggered` 신호를 남기고, 15:10 최종 판단에서 `morning_gap_tp`(사유 라벨 `아침 급등 익절`)로 전량 매도합니다(아침에 신호가 났으면 15:10 시세가 목표 밑으로 되돌려도 익절). 공용 벤치마크 봇에는 로그인 사용자 설정 중 가장 최근 저장값이 적용되고, 설정이 없으면 기본 +3.0% 입니다. 타임라인 09:40 보조 문구는 `±1.5% 급변 가드 · 목표가 익절`, 신호가 있은 날은 `기준가 대비 +x.xx% · 아침 급등 익절 N건` 으로 표시됩니다.
- **오늘의 자동매매 타임라인 개편(v2.0.5)**: 자동매매 현황 `오늘의 자동매매` 카드의 4단계 카드와 카운트다운 바를 핀테크 타임라인으로 다시 만들었습니다. 카드 상단의 굵은 색상 보더(`border-top`)를 없애고, 카드 위를 가로로 잇는 연결 진행선과 단계별 원형 노드(완료 = 그린 체크 원, 미집계 = 점선 회색 원, 다음 실행 = 골드 이중 링 펄스, 대기 = 연한 회색 원)를 두었습니다. 완료 구간까지 연결선을 컬러로 채워 하루의 흐름이 한눈에 보입니다. 카드는 화이트(다크 `#1A202C`) + 옅은 보더 + 은은한 그림자로 정리하고, 현재/다음 실행 단계만 은은한 골드 틴트와 또렷한 골드 보더로 시선을 모읍니다. 상태(`완료`·`미집계`·`다음 실행`·`대기`)는 작은 필 배지, 시각은 `tabular-nums` 17px Bold, 제목 15.5px Bold, 보조 문구 13px로 정리했습니다. 하단 카운트다운은 좌측 `다음 자동 실행 · 최종 체결 15:10(12/23)` / 우측 30px `tabular-nums` 타이머로 통합하고, 아래에 `08:30`~`15:45` 기준 경과율을 보여 주는 얇은 골드 진행률 바를 붙였습니다(1초마다 타이머·진행률만 갱신해 펄스 애니메이션이 끊기지 않음). 모바일(720px 이하)은 좌측 세로 연결선 + 노드 / 우측 카드의 세로 타임라인으로 바뀝니다.
- **이력 필터 정렬 · `단순 보유` 버그 수정 · 수동매매 로그인 카드 · 자동매매 현황 상단(v2.0.4)**: `과거 참고 체결 이력`·`자동매매 이력` 필터 바를 데스크톱에서 한 줄 좌(전략)·우(구분) 양끝 정렬하고 아래 얇은 구분선으로 표와 분리했습니다(모바일 2줄 스택). 카드 제목은 좌측, 건수 메타는 우측 끝 정렬(`hist-head`). 백테스트 `기본값으로` 초기화가 필터 상태 키를 `side`로 잘못 넣어 `단순 보유 1` 선택 시 이력이 비어 보이던 버그를 `kind: 'all'`로 고치고, 필터 상태를 항상 `all` 기본값으로 정규화했습니다. 건수 뱃지는 반대쪽 축의 현재 필터와의 교집합 기준이라 선택한 조합에 실제로 보이는 건수와 일치합니다. 수동매매 비로그인 `내 모의 계좌` 카드는 중앙 정렬·골드 계좌 아이콘·스펙 한 줄(`기본 1,000만 원 · 시드 직접 설정`)·44px 로그인/회원가입 버튼으로 채우고, 좌측 시세 카드에 `실시간 · KRX` 미니 배지와 골드 톤 손익분기 강조를 넣었습니다. 자동매매 현황 상단은 뉴스 탭과 같은 전폭 4열 `stat-card`(진행 · KRX 기준가 · 봇 시드 · 운용 상태)로 바꾸고 중복 배너를 제거해 다음 실행 카운트다운을 `오늘의 자동매매` 카드 안에 통합했으며, 완료 단계는 그린 체크·연한 그린 톤, 다음 단계는 골드 보더·하이라이트로 위계를 강화했습니다.
- **뉴스 감성 아이콘 필 배지 · 뉴스 탭 상단 개선(v2.0.3)**: 뉴스 탭 전체 기사 리스트와 데스크 `금 뉴스` 카드(3건)의 감성 라벨을 같은 `sentBadgeHTML()` 컴포넌트로 통일했습니다. 호재는 레드 톤 배경·텍스트 + 상승 삼각형 SVG(`▲ 호재 +20`), 악재는 블루 톤 + 하락 삼각형 SVG(`▼ 악재 -38`), 중립은 쿨그레이 톤 + 수평 바 SVG(`— 중립 -10`). `border-radius: 999px` 필 배지, 데스크 카드는 컴팩트 패딩(`2px 8px`), 다크 모드 고대비 색상(`#FF7B7D` · `#6EA8FE` · `#CBD5E1`)을 따로 둡니다. 뉴스 탭 상단은 수동매매 `stat-card` 4열 그리드(수집 시각 · 총 수집 · 뉴스 감성 · 감성 분포), 필터는 데스크톱 한 줄 좌우 정렬(좌: 감성 · 우: 언어) + 하단 `복합 스코어 35% 반영` 안내와 호재·중립·악재 감성 분포 바로 재구성했습니다(모바일 2×2 카드 · 필터 2줄 스택).
- **거래 사유 한글화(v2.0.2)**: 백테스트·자동매매 이력·리스크 발동 이력의 내부 코드(`initial_buy` · `signal_buy` · `dca_initial` · `stop_loss` · `take_profit` · `CIRCUIT_LOSS` 등)는 DB/API 값 그대로 두고, 화면에서만 `formatReasonKo()` 로 한국어 라벨(`최초 매수` · `신호 매수` · `분할 1차 매수` · `손절 매도` · `익절 매도` `서킷 정지 · 총손실` 등)로 표시합니다. 미등록 영문 스네이크 코드는 원문을 노출하지 않고 안전한 한글 기본값으로 대체합니다(`tests/test_reason_mapping.mjs`).
- 나머지 탭도 같은 오리지널 톤(파스텔 칩 없이 큰 글씨·선명한 위계·고대비 라인): `자동매매`(타임라인·봇 카드·리스크 패널·자산 곡선·예측 적중·자동매매 이력), `수동매매`(1g 모의 주문·계좌 설정·거래 내역), `백테스트`, `뉴스`
- 탭 5개(`데스크` · `자동매매` · `수동매매` · `백테스트` · `뉴스`) 한 줄 · 모바일 좌우 스와이프 탭 이동 유지
- 반응형: 모바일 390×844 / 360×800 · 데스크톱 1280×800 · 다크 모드 — 가로 오버플로 0, 콘솔/CSP 에러 0
- 정적 자산 캐시 버스팅: `styles.css?v=1.2.0`, `app.js?v=1.2.0`
- **오류·빈상태·접근성**: API 500·빈 JSON·잘못된 JSON·오프라인·15초 시간 초과 시 흰 화면 없이 `role="alert"` 오류 카드 + `다시 시도` 버튼을 표시합니다. 모달(일시정지/재개 확인 · 관리자 로그인 · 수동매매 주문 확인)은 Escape 닫기, Tab 포커스 트랩, 닫을 때 원래 버튼으로 포커스 복귀, `aria-modal`/`aria-labelledby`/`aria-describedby` 를 갖추고, 폼 입력은 모두 `<label for>` 로 연결됩니다. 라이트/다크 본문 텍스트 명암비 ≥ 4.5:1(큰 글씨 ≥ 3:1)을 QA 로 전수 측정합니다.

---

## 9. 면책

- 본 서비스는 실제 케이뱅크·NH투자증권 계좌 자동 주문 기능이 없는 **가상 모의투자·전략 검증용** 데스크입니다. **투자 조언이 아닙니다.**
- 메인 시세는 네이버 증권 공개 API의 KRX 금시장 실거래가(원/g)이며, 국제 이론 환산가(Yahoo Finance)와의 차이를 괴리율로 함께 표시합니다. KRX 시세 조회가 불가하면 이론가 대체 표시로 폴백합니다.
- 과거 참고 백테스트는 미래 성과를 보장하지 않습니다. 투자 판단과 손익의 책임은 투자자 본인에게 있습니다.
