// v2.0.2 — 거래 사유·리스크 이벤트 코드 한글 매핑 커버리지 검증
// 실행: node tests/test_reason_mapping.mjs
// DB/API 내부 값은 그대로 두고 화면(app.js formatReasonKo)만 한국어 라벨로 바꾼다는 전제를 코드로 확인한다.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const read = (p) => readFileSync(join(root, p), 'utf8');
const app = read('public/app.js');

// app.js 에서 REASON_KO · formatReasonKo 블록만 떼어내 실행한다(브라우저 전역 없이 동작하는 순수 함수).
const start = app.indexOf('const REASON_KO = {');
const fnAnchor = app.indexOf('function formatReasonKo(');
if (start < 0 || fnAnchor < 0) { console.error('FAIL: REASON_KO / formatReasonKo not found in app.js'); process.exit(1); }
const fnEnd = app.indexOf('\n}', fnAnchor) + 2;
const sandbox = { SNAKE_CODE_RE: null, UPPER_CODE_RE: null };
vm.createContext(sandbox);
vm.runInContext(app.slice(start, fnEnd) + '\nglobalThis.formatReasonKo = formatReasonKo; globalThis.__keys = Object.keys(REASON_KO);', sandbox);
const { formatReasonKo } = sandbox;
const mapKeys = new Set(sandbox.__keys);

let passed = 0, failed = 0;
function ok(name, cond, detail = '') {
  if (cond) { passed += 1; return; }
  failed += 1; console.error(`FAIL: ${name} ${detail}`);
}

// 1) 코드에서 생성될 수 있는 거래 사유(reason) 전수 수집 — gold_core.py · strategy_review.py · engine.js
const reasonSources = ['scripts/gold_core.py', 'scripts/strategy_review.py', 'public/engine.js'];
const reasons = new Set();
for (const f of reasonSources) {
  const src = read(f);
  for (const m of src.matchAll(/reason["']?\s*:\s*["']([a-z][a-z0-9_]+)["']/g)) reasons.add(m[1]);
}
ok('거래 사유 후보 10종 이상 수집', reasons.size >= 10, `got ${reasons.size}: ${[...reasons].join(',')}`);
for (const r of reasons) ok(`거래 사유 매핑: ${r}`, mapKeys.has(r), formatReasonKo(r));

// 2) 리스크 이벤트 코드(event_type·code·pause_code) — gold_core.py · engine.js · functions/api/risk.js
const codes = new Set();
for (const f of ['scripts/gold_core.py', 'public/engine.js', 'functions/api/risk.js']) {
  const src = read(f);
  for (const m of src.matchAll(/code["']?\s*:\s*["']([A-Z][A-Z0-9_]+)["']/g)) codes.add(m[1]);
  for (const m of src.matchAll(/pause_code["']?\s*=\s*["']([A-Z][A-Z0-9_]+)["']/g)) codes.add(m[1]);
}
// risk.js 가 직접 INSERT 하는 리스크 이벤트 코드·구분
for (const c of ['RULE_UPDATE', 'RULE_RESET', 'SETTING_UPDATE', 'PAUSE', 'MODE', 'COOLDOWN', 'RESUME', 'RULE', 'SETTING']) codes.add(c);
// 자주 쓰이는 상태·신호·전략 ID
for (const c of ['NORMAL', 'PAUSED', 'COOLDOWN', 'DEFENSIVE', 'hold', 'buy', 'sell', 'strong_buy', 'strong_sell', 'buy_hold', 'ai_signal', 'fee_guard', 'momentum_dca', 'overheated', 'normal']) codes.add(c);
ok('리스크/상태 코드 후보 20종 이상 수집', codes.size >= 20, `got ${codes.size}`);
const missing = [...codes].filter((c) => !mapKeys.has(c));
ok('모든 코드가 REASON_KO 에 존재', missing.length === 0, `missing: ${missing.join(', ')}`);
for (const c of codes) {
  const ko = formatReasonKo(c);
  ok(`${c} → 한국어`, ko && !/[A-Za-z]/.test(ko.replace(/MDD/g, '').replace(/AI/g, '')), ko);
}

// 3) 제보 스크린샷의 코드명 5종 + v2.1.0 아침 급등 목표 익절
const shot = { initial_buy: '최초 매수', signal_buy: '신호 매수', dca_initial: '분할 1차 매수', stop_loss: '손절 매도', take_profit: '익절 매도', morning_gap_tp: '아침 급등 익절' };
for (const [k, v] of Object.entries(shot)) ok(`스크린샷 코드 ${k} → ${v}`, formatReasonKo(k) === v, formatReasonKo(k));

// 4) 미등록 영문 스네이크 코드는 화면에 원문을 내보내지 않는다(안전한 한글 기본값).
ok('미등록 스네이크 코드 fallback', formatReasonKo('brand_new_reason_code') === '기타 사유', formatReasonKo('brand_new_reason_code'));
ok('미등록 대문자 코드 fallback', formatReasonKo('NEW_EVENT_CODE') === '기타 사유', formatReasonKo('NEW_EVENT_CODE'));
ok('한국어 설명 문장은 그대로', formatReasonKo('손절: 현재가 157,210원 ≤ 평균단가-3.0% → 전량 매도') === '손절: 현재가 157,210원 ≤ 평균단가-3.0% → 전량 매도');

// 5) 화면 렌더링 지점이 formatReasonKo 를 거치는지(회귀 방지)
for (const anchor of ['reason: reasonLabel', 'formatReasonKo(e.code || e.event_type', 'formatReasonKo(pause.code', 'formatReasonKo(a.pause_code']) {
  ok(`app.js 렌더링 경유: ${anchor}`, app.includes(anchor));
}
ok('사유 셀에 원문 코드(t.reason) 직접 출력 제거', !app.includes('title="${esc(e.reason)}">${esc(e.reason)}'));

console.log(`\n${passed} assertions passed${failed ? ` (${failed} FAILED)` : ''}`);
process.exit(failed ? 1 : 0);
