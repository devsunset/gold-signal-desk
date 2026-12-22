# GOLD SIGNAL DESK

케이뱅크(NH투자증권 제휴) **KRX 금시장 1g 현물 투자**를 위한 가상 모의투자 · **실전 포워드 테스트** · 거시/뉴스 리서치 데스크.
Cloudflare Pages + Pages Functions + D1 + GitHub Actions 만으로 동작하는 무료 스택입니다. **화면 표기 버전 v1.0.0**

> ⚠️ 실제 케이뱅크·NH투자증권 계좌 자동 주문 기능은 없습니다. 가상 모의투자·전략 검증용이며 투자 조언이 아닙니다.

- 라이브: <https://gold-signal-desk.pages.dev>
- 저장소: <https://github.com/devsunset/gold-signal-desk>

---

## 1. 무엇을 하는 서비스인가

| 구분 | 내용 |
| --- | --- |
| **메인 리더보드** | 2026-12-22 개시 · **실전 포워드 테스트(Forward Test)** — 오늘부터 앞으로 매일 쌓이는 4대 봇(단순 보유 / 단순 AI 신호 / 수수료 방어 / 분할·모멘텀)의 실제 가상 체결 기록 |
| **데스크** | 현재 금 1g 추정가 · 등락률 · 오늘의 예측 신호(복합 스코어 −100~+100) · 근거 3줄 · 핵심 거시 지표 5종 · 왕복 마찰비용/손익분기 |
| **모의투자** | 내 수동 모의계좌 — 1g 정수 매수/매도/전량 매도, 슬리피지·수수료 실시간 미리보기, 하루 최대 1회 제한, 계좌 초기화/시드 변경 |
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
  - 손익분기 표시: `최소 +0.54% 이상 상승해야 본전 (수수료만 계산 시 +0.44%)`
- 장 운영 시간: 평일 **09:00 ~ 15:30 KST** (종가 동시호가 15:20~15:30). 수동 모의투자는 **시뮬레이션 자유 체결** 토글(기본 ON)로 장외에도 현재 기준가로 체험이 가능하며, 끄면 장중에만 체결됩니다.
- **하루 최대 1회 매매** (수동 계좌·자동매매 봇 동일 · **애매하면 관망·매매 없음**). 같은 날짜 2회째는 사유와 함께 차단되며, 수동 계좌에는 '오늘 매매 한도 리셋(시뮬레이션)'이 있습니다.
- 1g 원화 이론가: `(GC=F USD/oz × USD/KRW) ÷ 31.1034768 → 10원 단위 반올림`. KRX 공식 종가 조회가 안 되면 화면에 **"이론 환산가 기준"** 배지로 투명하게 표시합니다(추정값을 실제 KRX 체결가로 속이지 않음).

---

## 2. 실전 포워드 테스트 — 4단계 타임라인

2026-12-22(D+0) 개시 · 4대 봇 모두 **초기 시드 10,000,000원 · 0g · 체결 0건**에서 출발합니다.
첫 장전 예측은 **2026-12-23(수) 08:30**(cron 08:23 KST)에 저장됩니다.

| 단계 | 규칙 시각 (KST) | GitHub cron (UTC) | 하는 일 |
| --- | --- | --- | --- |
| 1. 장전 리서치·예측 | **08:30** | `23 23 * * 0-4` (08:23 KST) | 밤사이 뉴스·국제 금·환율 수집 → 오늘의 복합 스코어·신호를 `forward_predictions` 에 **미리 확정 저장** (룩어헤드 차단) |
| 2. 개장 40분 진정 체크 | **09:40** | `40 0 * * 1-5` | 08:30 기준가 대비 **±1.5% 이상 급등락**이면 "변동성 과열 → 추격매수 보류(관망)"로 자동 방어, `forward_open_checks` 에 기록 |
| 3. 최종 판단·체결 | **15:10** (마감 20분 전) | `8 6 * * 1-5` (15:08 KST) | 하루 최대 1회 · 애매하면 매매 없음. **슬리피지 반영 체결가**로 4대 봇 가상 체결 (`forward_trades`). cron 지연으로 15:30 이후 실행되면 `timing='delayed'` + **"지연 체결(장외)"** 배지 |
| 4. 장마감 종가 정산 | **15:45** | `43 6 * * 1-5` (15:43 KST) | 종가 기준 일별 자산 스냅샷(`forward_daily_snapshots`), 08:30 예측의 적중 여부 정산(`actual_close`, `actual_return_pct`, `hit`) |

- GitHub Actions cron 은 Best-effort 로 수 분 지연될 수 있어 각 단계를 몇 분 앞당겨 실행합니다. 실행 시각은 `executed_at` 에 그대로 기록됩니다.
- 적중 기준: 매수(강력 매수) 신호 = 실제 종가 상승 · 매도(강력 매도) 신호 = 하락 · 관망 = |수익률| ≤ 0.44%(수수료 왕복 미만 변동).
- 과거 1년 시세는 **데스크 지표(5/20일 모멘텀, 변동성 등) 계산**과 **과거 참고 백테스트 탭**에만 쓰입니다.

### 4대 봇 규칙

1. `buy_hold` **단순 보유 · 기준선** — 첫 포워드 거래일(예측이 있는 첫 날)에 전량 매수 후 보유. 리스크 규칙 제외.
2. `ai_signal` **단순 AI 신호 봇** — 복합 스코어 > 0 이면 매수, < 0 이면 매도 (방어 모드·수수료 브레이크 시 임계 상향).
3. `fee_guard` **수수료 방어형 봇 (핵심 추천)** — 기대 변동폭이 `왕복 수수료 0.44% + 안전마진(기본 1.0%)` 이상이고 스코어 ≥ 25 일 때만 진입, 반대 확신(≤ −25)일 때만 청산. 애매하면 무조건 관망.
4. `momentum_dca` **분할·모멘텀 봇** — 하락 구간 4분할 매수(20일선 -0.5% 이하 또는 -1% 급락), 익절 +5% / 손절 -3% / 손절 후 3거래일 쿨다운.

기대 변동폭 `E = |score|/100 × 20일 일간 변동성(%) × √5 × 0.8` (향후 5거래일 기준).

---

## 3. 리스크 안전장치 (자동매매 봇 3종 · 기준선 제외)

기준은 D1 `risk_rules` 에 저장되고 리더보드의 **리스크 패널**에서 수정·일시정지·재개할 수 있습니다. 발동 이력은 `risk_events` 와 API(`/api/risk`, `/api/forward`, `/api/dashboard`)에 반영됩니다.

1. **연속 손절 쿨다운** — 손실 실현 매도 **2회 연속** 시 **3거래일 신규 매수 금지** (`COOLDOWN`). 매도는 허용.
2. **방어 모드 (Caution)** — 손익 기준선 대비 누적 **−3.0%** 도달 시 1회 매수 비중 **50% 축소** (`DEFENSIVE`).
3. **서킷 브레이커 (킬 스위치)** — 누적 **−5.0%** 또는 고점 대비 낙폭(MDD) **−7.0%** 도달 시 자동매매 즉시 **일시 정지(`PAUSED`)**. 기본은 *신규 매매 중단 + 보유 유지 + 사용자 확인 대기*, 옵션(`liquidate_on_pause`)을 켜면 정지 시 전량 현금화. 화면에 발동 사유·시각·**재개하기** 버튼이 표시되며, 재개 시 현재 자산을 새 손익·고점 기준선으로 다시 설정합니다.
4. **수수료 과매매 브레이크** — 최근 **20거래일** 누적 수수료가 시드의 **1.5%(150,000원)** 초과 시 보수 모드: 진입 확신도 임계 **+10점** 자동 상향.

봇 카드 상태 배지: `정상 가동` / `쿨다운 N일` / `방어 모드` / `자동매매 정지` (+ `보수 모드`).
리스크 패널에는 봇별 **정지선까지 남은 여유**(예: `-5% 정지선까지 +4.2%p`)와 최근 20거래일 수수료/기준이 표시됩니다.

---

## 4. 데이터 수집·신호 파이프라인

### 시세 (Yahoo Finance 공개 chart API, 더미 데이터 없음)

- `GC=F` 국제 금 선물(USD/oz) · `KRW=X` USD/KRW · `DX-Y.NYB` 달러인덱스 · `^TNX` 미 10년물 · `^VIX` VIX
- 최근 2년 일봉을 받아 지표 계산 후 **최근 1년(약 251거래일)** 을 `daily_prices` 에 적재
- 거래소 시간대(`exchangeTimezoneName`)로 날짜를 정규화하고 주말 바는 제외, 결측은 직전 값으로 전진 채움
- 장중 체결·정산 기준가는 5분봉 최신 체결가(`GC=F`, `KRW=X`)로 계산한 이론 환산가(10원 호가)

### 뉴스 (Google News RSS)

- 한국어·영문 8개 쿼리 (`금값 전망`, `KRX 금시장`, `FOMC 금리 달러`, `gold price forecast`, `gold price Federal Reserve` 등, `when:7d`) → 최대 80건, `url_hash`(SHA-256 앞 16자)로 중복 제거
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
  POST /api/risk        update_rules | reset_rules | update_settings | pause | resume
  GET  /api/portfolio   내 수동 모의계좌 상태
  POST /api/portfolio   buy | sell | sell_all | reset | set_seed | reset_daily | set_free_fill
  GET  /api/backtest    과거 참고 백테스트(기본 run + 일봉 + 체결)
  GET  /api/news        뉴스·리서치
  GET  /api/health
```

- 프런트엔드는 의존성 없는 정적 `public/` (HTML/CSS/ES 모듈). 백테스트 슬라이더 재계산은 `public/engine.js` 가 브라우저에서 즉시 수행하며, `scripts/gold_core.py` 와 동일 규칙입니다(`tests/test_engine_parity.mjs` 로 일치 검증).
- 차트는 외부 라이브러리 없이 경량 SVG 로 그립니다.

### D1 테이블

- **포워드 테스트**: `forward_accounts` · `forward_trades` · `forward_daily_snapshots` · `forward_predictions` · `forward_open_checks`
- **리스크**: `risk_rules` · `risk_events`
- **수동 모의계좌**: `manual_account` · `manual_trades`
- **시세/뉴스/신호**: `daily_prices` · `news` · `market_signal`
- **과거 참고 백테스트**: `backtest_runs` · `backtest_strategy_results` · `backtest_equity_curve` · `backtest_trades`
- **기타**: `app_settings`(슬리피지·개장 급변 가드) · `pipeline_runs`

`forward_trades` · `manual_trades` 는 `ref_price`(주문 시점 기준가) · `slippage_krw` · `fill_price`(실제 체결가)를 분리 저장합니다.

---

## 6. 로컬 실행 · 테스트

```bash
pip install -r requirements.txt

# 1) 도메인 단위 테스트 (수수료 0.22% · 10원 호가 · 1g 정수 · 슬리피지 · KRX 환산 공식 · 백테스트 · 리스크 4종)
python3 -m unittest discover -s tests -v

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

# 3) Python ↔ JS 백테스트 엔진 일치 검증 (node 22+)
node tests/test_engine_parity.mjs
```

### 운영(D1) 최초 적재

```bash
CLOUDFLARE_API_TOKEN=... python3 scripts/collect_and_predict.py --job init --date 2026-12-22
CLOUDFLARE_API_TOKEN=... python3 scripts/backtest.py --push
```

### Cloudflare 배포

```bash
wrangler d1 execute gold-signal-desk-db --remote --file db/migrations/0001_init.sql
wrangler pages deploy public --project-name gold-signal-desk --branch main
```

`wrangler.toml` 에 `DB` → `gold-signal-desk-db` 바인딩이 들어 있습니다.

---

## 7. GitHub Actions 자동 배치 설정 (선택 Secrets)

워크플로 `.github/workflows/daily-gold-pipeline.yml` 이 매 평일 4회 실행됩니다. 저장소 **Settings → Secrets and variables → Actions** 에 아래를 등록하면 매일 자동으로 예측→체결→정산이 누적됩니다.

| Secret | 필수 | 설명 |
| --- | --- | --- |
| `CLOUDFLARE_API_TOKEN` | 필수 | D1 쓰기 권한이 있는 Cloudflare API 토큰 |
| `CLOUDFLARE_ACCOUNT_ID` | 선택(기본값 내장) | `a7cd439be88426f1740276d189c61b0c` |
| `D1_DATABASE_ID` | 선택(기본값 내장) | `1ef97744-1797-4f8e-b032-f264d6eb0a91` (`gold-signal-desk-db`) |
| `GEMINI_API_KEY` | 선택 | 있으면 뉴스 요약·감성을 Gemini 로 보강 |
| `GROQ_API_KEY` | 선택 | Gemini 없을 때 Groq 으로 보강 |

수동 실행: 저장소 **Actions → gold-signal-desk daily pipeline → Run workflow** 에서 `premarket` / `open_check` / `trade` / `settle` / `auto` 선택.

---

## 8. 화면 구성 (v1.0.0)

- 퓨어 화이트 캔버스(`#FFFFFF`) + 쿨그레이 섹션(`#F5F6F8`), 1px 헤어라인(`#E5E8EB`), 플랫 에디토리얼(그림자·중첩 카드 없음)
- 텍스트: 차콜/블랙(`#191F28`) · 보조 `#4E5968` / `#8B95A1` · 브랜드 모던 블랙/네이비(`#191F28`) · 절제된 골드 포인트(`#C99A2E`)
- 한국 증시 표준 시세 컬러: 상승 레드(`#E12343`) · 하락 블루(`#1261C4`) · 보합 `#6B7684`
- 다크 모드: 딥 차콜/네이비(`#0D1117` 배경 · `#161B22` 표면 · `#262C36` 보더)
- 타이포: Pretendard(CDN, 시스템 고딕 폴백) + 숫자 전체 `tabular-nums`, 56px 슬림 헤더(좌 워드마크 · 중앙 밑줄 탭 · 우 장 상태 점 + 다크 토글)
- 데스크: 히어로 시세 바 → 거시 지표 5종 스트립 → 2단 본문(65/35, 좌: 오늘의 신호·일정 스텝 라인·사전 예측·뉴스 / 우: 스티키 요약 패널)
- 5개 탭: `데스크` · `포워드 리더보드` · `모의투자` · `백테스트` · `뉴스`
- 모바일 360×800 / 390×844 · 데스크톱 1280×800 반응형, 탭 1줄 가로 스크롤, `word-break: keep-all`, 버튼·탭 `white-space: nowrap`, 가로 오버플로 0
- 정적 자산 캐시 버스팅: `styles.css?v=1.0.0-redesign`, `app.js?v=1.0.0-redesign`

---

## 9. 면책

- 본 서비스는 실제 케이뱅크·NH투자증권 계좌 자동 주문 기능이 없는 **가상 모의투자·전략 검증용** 데스크입니다. **투자 조언이 아닙니다.**
- 시세는 Yahoo Finance 공개 API 기반 이론 환산가(10원 호가 반올림)로, 실제 KRX 체결가와 차이(괴리율)가 있을 수 있습니다.
- 과거 참고 백테스트는 미래 성과를 보장하지 않습니다. 투자 판단과 손익의 책임은 투자자 본인에게 있습니다.
