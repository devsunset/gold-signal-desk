// GOLD SIGNAL DESK — 프런트엔드 (의존성 없는 ES 모듈) · 자동매매 중심 카드형 UI
import * as E from './engine.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const view = $('#view');

const SCHEDULE = [
  { key: 'premarket', time: '08:30', cron: '08:23', label: '장전 예측', short: '장전 예측', desc: '뉴스·지표 수집 → 오늘의 신호 확정 저장' },
  { key: 'open_check', time: '09:40', cron: '09:40', label: '개장 체크', short: '개장 체크', desc: '급변 가드 · 목표가 익절' },
  { key: 'trade', time: '15:10', cron: '15:08', label: '최종 체결', short: '최종 체결', desc: '하루 최대 1회 · 09:40 가드 재평가 · 슬리피지 반영' },
  { key: 'settle', time: '15:45', cron: '15:43', label: '종가 정산', short: '종가 정산', desc: '종가 스냅샷 · 예측 적중 정산' },
];
const STRATEGY_IDS = ['buy_hold', 'ai_signal', 'fee_guard', 'momentum_dca'];
const SID_ORDER = { buy_hold: 0, ai_signal: 1, fee_guard: 2, momentum_dca: 3 };
const CHART_COLORS = { buy_hold: 'var(--faint)', ai_signal: 'var(--up)', fee_guard: 'var(--ink)', momentum_dca: 'var(--gold)' };
const STATUS_BADGE = { NORMAL: 'st-normal', COOLDOWN: 'st-cooldown', DEFENSIVE: 'st-defensive', PAUSED: 'st-paused' };
// v2.0.3 — 뉴스 감성 아이콘 배지 (호재 ▲ · 악재 ▼ · 중립 —). 뉴스 탭 기사 리스트와 데스크 금 뉴스 카드가 같은 컴포넌트를 쓴다.
const SENT_ICON = {
  pos: '<svg class="sent-ico" viewBox="0 0 12 12" width="10" height="10" aria-hidden="true" focusable="false"><path d="M6 2.2 10.5 8.8H1.5Z" fill="currentColor"/></svg>',
  neg: '<svg class="sent-ico" viewBox="0 0 12 12" width="10" height="10" aria-hidden="true" focusable="false"><path d="M6 9.8 1.5 3.2h9Z" fill="currentColor"/></svg>',
  neu: '<svg class="sent-ico" viewBox="0 0 12 12" width="10" height="10" aria-hidden="true" focusable="false"><rect x="1.7" y="5" width="8.6" height="2" rx="1" fill="currentColor"/></svg>',
};
/** 감성 라벨(호재/악재/중립)과 점수를 아이콘 필 배지 HTML 로 반환. opts.compact = 데스크 카드용(패딩 2px 8px). */
function sentBadgeHTML(label, score, opts = {}) {
  const kind = String(label || '').trim() === '호재' ? 'pos' : String(label || '').trim() === '악재' ? 'neg' : 'neu';
  const text = kind === 'pos' ? '호재' : kind === 'neg' ? '악재' : '중립';
  const n = score === null || score === undefined || score === '' ? NaN : Number(score);
  const scoreHTML = Number.isFinite(n) ? `<span class="num sent-score">${fmtSigned(n, 0)}</span>` : '';
  return `<span class="sent-badge sent-${kind}${opts.compact ? ' is-compact' : ''}">${SENT_ICON[kind]}<span class="sent-label">${text}</span>${scoreHTML}</span>`;
}
const SID_NAME = { buy_hold: '단순 보유', ai_signal: '단순 AI', fee_guard: '수수료 방어', momentum_dca: '분할·모멘텀' };
const HIST_BOTS = [['all', '전체'], ['buy_hold', '단순 보유'], ['ai_signal', '단순 AI'], ['fee_guard', '수수료 방어'], ['momentum_dca', '분할·모멘텀']];
const HIST_KINDS = [['all', '전체'], ['buy', '매수'], ['sell', '매도'], ['hold', '관망·보류'], ['halt', '정지·쿨다운']];
const HIST_EMPTY = '아직 체결 이력이 없어요. 첫 자동 판단은 다음 거래일 08:30(예측) → 15:10(체결)에 기록됩니다.';

// ---------------------------------------------------------------------------
// 사유·코드 → 화면 표기용 한국어 라벨 (v2.0.2)
// DB/API 내부 값(거래 사유·리스크 이벤트 코드·상태·전략 ID)은 그대로 두고, 화면에만 한국어로 보여 준다.
// 백테스트 체결이유는 engine.js·gold_core.py 의 lower_snake, 리스크 이벤트는 UPPER_SNAKE 코드다.
// ---------------------------------------------------------------------------
const REASON_KO = {
  // 거래 사유 (trades.reason — engine.js / gold_core.py decide_action)
  initial_buy: '최초 매수',
  signal_buy: '신호 매수',
  signal_sell: '신호 매도',
  fee_guard_buy: '수수료 방어 매수',
  fee_guard_sell: '수수료 방어 매도',
  fee_guard_skip: '수수료 미달 관망',
  dca_initial: '분할 1차 매수',
  dca_add: '분할 추가 매수',
  stop_loss: '손절 매도',
  take_profit: '익절 매도',
  morning_gap_tp: '아침 급등 익절',
  trailing_stop: '추적 손절',
  circuit_liquidate: '서킷 정지 전량 매도',
  defense_cut: '방어 모드 축소',
  circuit_breaker: '서킷브레이커 정지',
  manual_pause: '수동 일시정지',
  manual_resume: '수동 재개',
  // 리스크 이벤트 코드 (risk_events.code · forward_accounts.pause_code)
  CIRCUIT_BOTH: '서킷 정지 · 손실+MDD',
  CIRCUIT_LOSS: '서킷 정지 · 총손실',
  CIRCUIT_MDD: '서킷 정지 · MDD',
  MANUAL: '수동 일시정지',
  PAUSE_MANUAL: '수동 일시정지',
  RESUME_MANUAL: '수동 재개',
  AUTO_RESUME: '자동 재개',
  DEFENSIVE_ON: '방어 모드 진입',
  DEFENSIVE_OFF: '방어 모드 해제',
  FEE_BRAKE_ON: '수수료 브레이크 발동',
  FEE_BRAKE_OFF: '수수료 브레이크 해제',
  COOLDOWN_START: '쿨다운 시작',
  CONSECUTIVE_STOPS: '연속 손절 쿨다운',
  RULE_UPDATE: '리스크 기준 변경',
  RULE_RESET: '리스크 기준 복원',
  SETTING_UPDATE: '설정 변경',
  // 리스크 이벤트 구분 (risk_events.event_type)
  PAUSE: '일시정지',
  MODE: '모드 변경',
  COOLDOWN: '쿨다운',
  RESUME: '재개',
  RULE: '리스크 기준',
  SETTING: '설정',
  // 봇 상태 · 단계 상태
  NORMAL: '정상 가동',
  PAUSED: '자동매매 정지',
  DEFENSIVE: '방어 모드',
  overheated: '과열 보류',
  normal: '정상',
  no_prediction: '예측 없음',
  pending: '대기',
  waiting: '대기',
  running: '가동 중',
  // 전략 ID
  buy_hold: '단순 보유',
  ai_signal: '단순 AI',
  fee_guard: '수수료 방어',
  momentum_dca: '분할·모멘텀',
  ALL: '전체',
  // 신호
  hold: '관망',
  buy: '매수',
  sell: '매도',
  strong_buy: '강력 매수',
  strong_sell: '강력 매도',
};
const SNAKE_CODE_RE = /^[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+$/;
const UPPER_CODE_RE = /^[A-Z][A-Z0-9]*$/;
/** 거래 사유·이벤트 코드·상태 코드를 한국어 라벨로 바꾼다. 미등록 영문 스네이크 코드는 화면에 원문을 내보내지 않는다. */
function formatReasonKo(code, fallback = '기타 사유') {
  const raw = String(code === null || code === undefined ? '' : code).trim();
  if (!raw) return fallback;
  if (REASON_KO[raw]) return REASON_KO[raw];
  const up = raw.toUpperCase();
  if (REASON_KO[up]) return REASON_KO[up];
  if (SNAKE_CODE_RE.test(raw) || UPPER_CODE_RE.test(raw)) return fallback;
  return raw; // 이미 한국어 문장(또는 자연어 메시지)은 그대로
}

const state = {
  tab: 'desk',
  dash: null, forward: null, portfolio: null, news: null, backtest: null,
  newsFilter: { sentiment: 'all', lang: 'all' },
  fwdFilter: { strategy: 'all', kind: 'all' },
  btFilter: { strategy: 'all', kind: 'all' },
  pendingScroll: null,
  btParams: null, btResult: null, btBaseResult: null, btDefaults: null, btDaysRef: null, btSeedRef: null,
  pf: { side: 'buy', grams: 1 },
  newsLimit: 30,
  auth: { user: null, loaded: false },
  holidays: {}, guardPct: 1.5,
};

// ---------------------------------------------------------------------------
// 유틸
// ---------------------------------------------------------------------------
function esc(s) {
  return String(s === null || s === undefined ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function safeUrl(u) {
  const s = String(u || '').trim();
  return /^https?:\/\//i.test(s) ? s : '#';
}
const fmtNum = (n) => (n === null || n === undefined || !Number.isFinite(Number(n)) ? '—' : Math.round(Number(n)).toLocaleString('ko-KR'));
/** v2.1.2 — 표시 기준 시드(로그인 사용자 initial_seed · 미로그인 10,000,000원) */
const displaySeedOf = (d) => {
  const n = Number(d && d.display_seed);
  return Number.isFinite(n) && n > 0 ? n : 10000000;
};
const fmtWon = (n) => (n === null || n === undefined || !Number.isFinite(Number(n)) ? '—' : `${fmtNum(n)}원`);
const fmtSigned = (n, digits = 0) => {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '—';
  const v = Number(n);
  const s = v > 0 ? '+' : '';
  return `${s}${digits ? v.toFixed(digits) : Math.round(v).toLocaleString('ko-KR')}`;
};
const fmtPct = (n, digits = 2) => (n === null || n === undefined || !Number.isFinite(Number(n)) ? '—' : `${fmtSigned(Number(n), digits)}%`);
const retCls = (n) => (n > 0.0001 ? 'up' : n < -0.0001 ? 'down' : 'flat');
const arrow = (n) => (n > 0.0001 ? '▲' : n < -0.0001 ? '▼' : '–');
const fmtMdd = (v) => { const n = Math.abs(Number(v) || 0); return n < 0.005 ? '0.00%' : `${n.toFixed(2)}%`; };
const fmtPp = (pp) => (pp > 0 ? `+${Number(pp).toFixed(1)}%p` : `${Number(pp).toFixed(1)}%p`);
const pad2 = (n) => String(n).padStart(2, '0');
const fmtTimeHM = (iso) => {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso).slice(5, 16).replace('-', '.');
  const p = kstPartsOf(d);
  return `${pad2(p.hh)}:${pad2(p.mm)}`;
};
const fmtDateTime = (iso) => {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const p = kstPartsOf(d);
  return `${p.y}.${pad2(p.m)}.${pad2(p.d)} ${pad2(p.hh)}:${pad2(p.mm)}`;
};
const fmtDate = (ds) => {
  if (!ds) return '—';
  const [, m, d] = String(ds).slice(0, 10).split('-');
  return `${Number(m)}/${Number(d)}`;
};
const fmtDateFull = (ds) => {
  if (!ds) return '—';
  const [y, m, d] = String(ds).slice(0, 10).split('-');
  return `${y}.${m}.${d}`;
};
function kstPartsOf(date) {
  const d = new Date(date.getTime() + 9 * 3600 * 1000);
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), hh: d.getUTCHours(), mm: d.getUTCMinutes(), ss: d.getUTCSeconds(), dow: d.getUTCDay() };
}
const kstDateStrOf = (now = new Date()) => { const p = kstPartsOf(now); return `${p.y}-${pad2(p.m)}-${pad2(p.d)}`; };
function kstDateAtUtc(y, m, d, hh, mm) { return new Date(Date.UTC(y, m - 1, d, hh - 9, mm, 0)); }
const weekdayKo = (ds) => {
  if (!ds) return '';
  const [y, m, d] = String(ds).slice(0, 10).split('-').map(Number);
  return ['일', '월', '화', '수', '목', '금', '토'][new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
};

// KRX 거래일(휴장일 캘린더는 /api/dashboard 의 calendar.holidays 로 채워진다)
const holidayName = (ds) => state.holidays[String(ds).slice(0, 10)] || null;
const weekdayNum = (ds) => { const [y, m, d] = String(ds).slice(0, 10).split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)).getUTCDay(); };
function addDaysStr(ds, n) {
  const [y, m, d] = String(ds).slice(0, 10).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}
function isTradingDate(ds) {
  const dow = weekdayNum(ds);
  return dow !== 0 && dow !== 6 && !holidayName(ds);
}
function nextTradingDate(ds, inclusive = false) {
  let cur = String(ds).slice(0, 10);
  if (!inclusive) cur = addDaysStr(cur, 1);
  for (let i = 0; i < 60; i += 1) {
    if (isTradingDate(cur)) return cur;
    cur = addDaysStr(cur, 1);
  }
  return cur;
}
function nextPredictionDateStr(now = new Date()) {
  if (state.dash?.calendar?.next_prediction_date) return state.dash.calendar.next_prediction_date;
  if (state.forward?.calendar?.next_prediction_date) return state.forward.calendar.next_prediction_date;
  const p = kstPartsOf(now);
  const ds = `${p.y}-${pad2(p.m)}-${pad2(p.d)}`;
  const mins = p.hh * 60 + p.mm;
  if (isTradingDate(ds) && mins < 9 * 60 + 30) return ds;
  return nextTradingDate(ds, false);
}
const nextPredLabel = (now = new Date()) => { const ds = nextPredictionDateStr(now); return `${ds}(${weekdayKo(ds)}) 08:30`; };

function localMarketStatus(now = new Date()) {
  const p = kstPartsOf(now);
  const mins = p.hh * 60 + p.mm;
  const ds = `${p.y}-${pad2(p.m)}-${pad2(p.d)}`;
  const weekend = p.dow === 0 || p.dow === 6;
  const holiday = holidayName(ds);
  if (weekend) return { open: false, short: '휴장', detail: '주말', label: '주말 휴장', cls: 'pill-closed' };
  if (holiday) return { open: false, short: '휴장', detail: holiday, label: `휴장 — ${holiday}`, cls: 'pill-closed' };
  if (mins < 9 * 60) return { open: false, short: '장외', detail: '개장 전 09:00', label: '장 개장 전 (09:00 개장)', cls: 'pill-muted' };
  if (mins <= 15 * 60 + 30) {
    const detail = mins >= 15 * 60 + 20 ? '종가 동시호가' : '09:00~15:30';
    return { open: true, short: '장중', detail, label: `장중 · ${detail}`, cls: 'pill-open' };
  }
  return { open: false, short: '장외', detail: '장 마감 15:30', label: '장 마감 (15:30)', cls: 'pill-closed' };
}

const DONE_PHASES = ['done', 'overheated', 'no_trade'];
/**
 * 다음 자동 실행 단계 — 스텝퍼(현재/완료/다음)와 하단 카운트다운이 함께 쓰는 단일 계산 함수.
 * todayState: { date, phases } — 오늘 이미 끝난 단계(완료·과열 보류·관망)는 건너뛴다.
 */
function nextStep(now = new Date(), todayState = null) {
  const p = kstPartsOf(now);
  for (let off = 0; off < 12; off += 1) {
    const base = new Date(Date.UTC(p.y, p.m - 1, p.d + off));
    const ds = `${base.getUTCFullYear()}-${pad2(base.getUTCMonth() + 1)}-${pad2(base.getUTCDate())}`;
    if (!isTradingDate(ds)) continue;
    for (const ev of SCHEDULE) {
      if (off === 0 && todayState && todayState.date === ds && todayState.phases
        && DONE_PHASES.includes(todayState.phases[ev.key])) continue;
      const [hh, mm] = ev.time.split(':').map(Number);
      const at = kstDateAtUtc(base.getUTCFullYear(), base.getUTCMonth() + 1, base.getUTCDate(), hh, mm);
      if (at.getTime() > now.getTime() + 400) {
        return { ev, at, diffMs: at.getTime() - now.getTime(), date: ds, dateStr: `${pad2(base.getUTCMonth() + 1)}/${pad2(base.getUTCDate())}` };
      }
    }
  }
  return null;
}
/** 특정 단계(예: trade)의 다음 예정 시각 — 최근 자동매매 카드의 '다음 체결 예정 시각'용 */
function nextStepOfKey(key, now = new Date(), todayState = null) {
  const ev = SCHEDULE.find((s) => s.key === key);
  if (!ev) return null;
  const p = kstPartsOf(now);
  for (let off = 0; off < 12; off += 1) {
    const base = new Date(Date.UTC(p.y, p.m - 1, p.d + off));
    const ds = `${base.getUTCFullYear()}-${pad2(base.getUTCMonth() + 1)}-${pad2(base.getUTCDate())}`;
    if (!isTradingDate(ds)) continue;
    if (off === 0 && todayState && todayState.date === ds && todayState.phases
      && DONE_PHASES.includes(todayState.phases[key])) continue;
    const [hh, mm] = ev.time.split(':').map(Number);
    const at = kstDateAtUtc(base.getUTCFullYear(), base.getUTCMonth() + 1, base.getUTCDate(), hh, mm);
    if (at.getTime() > now.getTime() + 400) {
      return { ev, at, diffMs: at.getTime() - now.getTime(), date: ds, dateStr: `${pad2(base.getUTCMonth() + 1)}/${pad2(base.getUTCDate())}` };
    }
  }
  return null;
}
/** 현재 탭 데이터의 오늘 4단계 진행 상태(스텝퍼·카운트다운 공용) */
function activeTodayState() {
  if (state.tab === 'forward' && state.forward && state.forward.today) return { date: state.forward.today.date, phases: state.forward.today.phases };
  const d = state.dash && state.dash.forward && state.dash.forward.today;
  if (d) return { date: d.date, phases: d.phases };
  if (state.forward && state.forward.today) return { date: state.forward.today.date, phases: state.forward.today.phases };
  return null;
}
function fmtRemain(ms) {
  let left = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(left / 86400); left -= d * 86400;
  const h = Math.floor(left / 3600); left -= h * 3600;
  const m = Math.floor(left / 60); const s = left % 60;
  return d > 0 ? `${d}일 ${pad2(h)}:${pad2(m)}:${pad2(s)}` : `${pad2(h)}:${pad2(m)}:${pad2(s)}`;
}
function nextTradeText(now = new Date()) {
  const nt = nextStepOfKey('trade', now, activeTodayState());
  if (!nt) return '—';
  return `${nt.dateStr} ${nt.ev.time} · ${fmtRemain(nt.diffMs)} 남음`;
}

async function api(path, opts = {}) {
  const merged = { ...opts, credentials: 'same-origin' };
  merged.headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  const ctrl = new AbortController();
  const timeoutMs = opts.timeoutMs || 15000;
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(path, { ...merged, signal: ctrl.signal });
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error('응답이 오래 걸려 시간 초과되었습니다. 잠시 후 다시 시도해 주세요.');
    throw new Error('네트워크에 연결할 수 없습니다. 연결 상태를 확인하고 다시 시도해 주세요.');
  } finally {
    clearTimeout(timer);
  }
  let data = null;
  try { data = await res.json(); } catch (e) { data = null; }
  if (!res.ok || (data && data.ok === false)) {
    const err = new Error((data && data.message) || `요청 실패 (${res.status})`);
    err.code = data && data.code; err.status = res.status; err.data = data;
    if (res.status === 401) setAuth(null);
    throw err;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('서버 응답을 읽을 수 없습니다(빈 응답 또는 잘못된 형식). 잠시 후 다시 시도해 주세요.');
  }
  return data;
}


async function onWriteError(e) {
  if (e && e.status === 401) {
    setAuth(null);
    toast('로그인이 필요합니다. 다시 로그인해 주세요.', 'err');
    if (await openLoginModal()) await refreshCurrent(true);
    return;
  }
  toast((e && e.message) || '요청에 실패했습니다.', 'err');
}

function toast(msg, type = 'ok') {
  const root = $('#toast-root');
  if (!root) return;
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  root.appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .25s'; setTimeout(() => el.remove(), 260); }, 4200);
}

function modalKeyHandler(modal, onClose) {
  return (ev) => {
    if (ev.key === 'Escape') { ev.preventDefault(); onClose(); return; }
    if (ev.key === 'Tab') {
      const f = $$('button, input, select, textarea, a[href]', modal).filter((x) => !x.disabled && x.offsetParent !== null);
      if (!f.length) { ev.preventDefault(); return; }
      const first = f[0], last = f[f.length - 1];
      if (!modal.contains(document.activeElement)) { ev.preventDefault(); first.focus(); return; }
      if (ev.shiftKey && document.activeElement === first) { ev.preventDefault(); last.focus(); }
      else if (!ev.shiftKey && document.activeElement === last) { ev.preventDefault(); first.focus(); }
    }
  };
}

// 모달을 열기 전에 포커스가 있던 요소로 닫은 뒤 되돌려 준다(키보드 사용자가 길을 잃지 않도록).
function restoreFocusTo(opener) {
  if (opener && opener.isConnected && typeof opener.focus === 'function') {
    try { opener.focus(); return; } catch (e) { /* fallthrough */ }
  }
  const fallback = $('#view') || $('.tabs') || document.body;
  if (fallback && typeof fallback.focus === 'function') {
    if (fallback === document.body) return;
    try { fallback.focus(); } catch (e) { /* ignore */ }
  }
}

function confirmModal({ title, body, confirmLabel = '확인', cancelLabel = '취소', danger = false }) {
  return new Promise((resolve) => {
    const root = $('#modal-root');
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    root.innerHTML = `<div class="modal-overlay"><div class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title" aria-describedby="modal-body">
      <h3 id="modal-title">${esc(title)}</h3>
      <p id="modal-body">${body}</p>
      <div class="actions">
        <button class="btn btn-sm" data-m="cancel" type="button">${esc(cancelLabel)}</button>
        <button class="btn btn-sm ${danger ? 'btn-buy' : 'btn-primary'}" data-m="ok" type="button">${esc(confirmLabel)}</button>
      </div></div></div>`;
    const modal = $('.modal', root);
    const done = (v) => { document.removeEventListener('keydown', onKey); root.innerHTML = ''; resolve(v); restoreFocusTo(opener); };
    const onKey = modalKeyHandler(modal, () => done(false));
    document.addEventListener('keydown', onKey);
    $('[data-m="cancel"]', root).onclick = () => done(false);
    $('[data-m="ok"]', root).onclick = () => done(true);
    $('.modal-overlay', root).onclick = (e) => { if (e.target.classList.contains('modal-overlay')) done(false); };
    $('[data-m="cancel"]', root).focus();
  });
}

// ---------------------------------------------------------------------------
// 자체 로그인 UI (회원가입·로그인 모달 · 헤더 계정 표시)
// ---------------------------------------------------------------------------
function setAuth(user) {
  const prevId = state.auth && state.auth.user ? state.auth.user.id : null;
  const nextId = user && user.id ? user.id : null;
  state.auth = { user: user || null, loaded: true };
  // v2.1.2 — 로그인/로그아웃 시 시드 기준이 달라지므로 데스크·자동매매 캐시를 비운다(다음 조회 즉시 환산 반영).
  if (prevId !== nextId) invalidateSeedViews();
  renderAuthArea();
}
/** 로그인 사용자 시드가 바뀔 때(로그인·로그아웃·초기 시드 변경) 데스크·자동매매·백테스트 캐시를 무효화한다. */
function invalidateSeedViews() {
  state.desk = null; state.dash = null; state.forward = null; state.backtest = null;
  // v2.1.3 — 백테스트는 다음 조회 때 새 시드 기준으로 기본값·결과를 다시 계산한다.
  state.btBaseResult = null; state.btResult = null;
}
/** v2.1.3 — 수동매매 초기 시드 변경 직후 백테스트 초기 시드도 새 시드로 맞춘다(다음 렌더에서 재계산). */
function syncBacktestSeed(seed) {
  const n = Number(seed);
  if (!Number.isFinite(n) || n <= 0) return;
  if (state.btParams) state.btParams = { ...state.btParams, initial_capital: n };
  state.btSeedRef = null;
  state.btBaseResult = null; state.btResult = null;
}
async function loadAuth() {
  try {
    const res = await api('/api/auth/me');
    setAuth(res.user || null);
  } catch (e) { /* 인증 상태 조회 실패해도 읽기는 가능 */ }
}
function renderAuthArea() {
  const el = $('#auth-area');
  if (!el) return;
  const u = state.auth.user;
  if (u) {
    const name = u.display_name || u.username;
    el.innerHTML = `<button class="auth-btn auth-user-btn" id="auth-btn" type="button" title="로그아웃 (${esc(u.username)})"><span class="auth-name">${esc(name)}</span><span class="auth-logout-txt"> · 로그아웃</span></button>`;
    const btn = $('#auth-btn', el);
    if (btn) btn.onclick = doLogout;
  } else {
    el.innerHTML = '<button class="auth-btn" id="auth-btn" type="button">로그인</button>';
    const btn = $('#auth-btn', el);
    if (btn) btn.onclick = async () => { if (await openAuthModal('login')) await refreshCurrent(true); };
  }
}
async function doLogout() {
  try {
    await api('/api/auth/logout', { method: 'POST', body: '{}' });
    setAuth(null);
    toast('로그아웃했습니다.');
    refreshCurrent(true);
  } catch (e) { await onWriteError(e); }
}
function openAuthModal(mode = 'login', notice = '') {
  return new Promise((resolve) => {
    const root = $('#modal-root');
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const intro = notice || '';
    root.innerHTML = `<div class="modal-overlay"><div class="modal auth-modal" role="dialog" aria-modal="true" aria-labelledby="auth-title"${intro ? ' aria-describedby="auth-desc"' : ''}>
      <div class="auth-tabs" role="tablist" aria-label="로그인 또는 회원가입">
        <button type="button" class="auth-tab" role="tab" id="auth-tab-login" data-auth-mode="login" aria-selected="true">로그인</button>
        <button type="button" class="auth-tab" role="tab" id="auth-tab-register" data-auth-mode="register" aria-selected="false">회원가입</button>
      </div>
      <h3 id="auth-title">로그인</h3>
      ${intro ? `<p id="auth-desc">${esc(intro)}</p>` : ''}
      <form id="auth-form" class="mt" novalidate>
        <div class="field"><label for="auth-username">아이디</label><input id="auth-username" name="username" type="text" autocomplete="username" autocapitalize="none" spellcheck="false" maxlength="24" required placeholder="영문 소문자·숫자·_·- 3~24자"></div>
        <div class="field"><label for="auth-password">비밀번호</label><input id="auth-password" name="password" type="password" autocomplete="current-password" maxlength="128" required placeholder="6자 이상"></div>
        <div class="field" id="auth-password-confirm-field" hidden><label for="auth-password-confirm">비밀번호 확인</label><input id="auth-password-confirm" name="password_confirm" type="password" autocomplete="new-password" maxlength="128" placeholder="비밀번호 다시 입력"></div>
        <div class="field" id="auth-display-field" hidden><label for="auth-display">표시 이름 <span class="faint">(선택)</span></label><input id="auth-display" name="display_name" type="text" autocomplete="nickname" maxlength="30" placeholder="비워 두면 아이디로 표시"></div>
        <div class="field" id="auth-seed-field" hidden>
          <label for="auth-seed">초기 시드 (선택, 원)</label>
          <input id="auth-seed" name="initial_seed" type="number" inputmode="numeric" min="1000000" max="1000000000" step="100000" placeholder="미입력 시 10,000,000원">
          <div class="seed-quick" role="group" aria-label="초기 시드 빠른 선택">
            <button type="button" data-seed-quick="5000000">500만</button>
            <button type="button" data-seed-quick="10000000">1,000만</button>
            <button type="button" data-seed-quick="50000000">5,000만</button>
            <button type="button" data-seed-quick="100000000">1억</button>
          </div>
          <span class="hint">1,000,000 ~ 1,000,000,000원</span>
        </div>
        <div id="auth-err" class="inline-note notice-up" role="alert" aria-live="assertive" hidden></div>
        <div class="actions">
          <button class="btn btn-sm" type="button" data-auth-cancel>취소</button>
          <button class="btn btn-sm btn-primary" type="submit" id="auth-submit">로그인</button>
        </div>
      </form></div></div>`;
    const modal = $('.modal', root);
    let curMode = mode === 'register' ? 'register' : 'login';
    const finish = (v) => { document.removeEventListener('keydown', onKey); root.innerHTML = ''; resolve(v); restoreFocusTo(opener); };
    const onKey = modalKeyHandler(modal, () => finish(false));
    document.addEventListener('keydown', onKey);
    const showErr = (msg) => {
      const err = $('#auth-err');
      if (!err) return;
      if (msg) { err.textContent = msg; err.hidden = false; } else { err.textContent = ''; err.hidden = true; }
    };
    const applyMode = (m) => {
      curMode = m === 'register' ? 'register' : 'login';
      $$('[data-auth-mode]', root).forEach((t) => t.setAttribute('aria-selected', String(t.dataset.authMode === curMode)));
      const title = $('#auth-title');
      if (title) title.textContent = curMode === 'register' ? '회원가입' : '로그인';
      const submit = $('#auth-submit');
      if (submit) submit.textContent = curMode === 'register' ? '가입하고 시작하기' : '로그인';
      const disp = $('#auth-display-field');
      if (disp) disp.hidden = curMode !== 'register';
      const seedField = $('#auth-seed-field');
      if (seedField) seedField.hidden = curMode !== 'register';
      const pw = $('#auth-password');
      if (pw) pw.setAttribute('autocomplete', curMode === 'register' ? 'new-password' : 'current-password');
      // v2.1.1 — 비밀번호 확인 칸은 회원가입 모드에서만 보이며, 탭 전환 시 입력값·오류를 비운다.
      const pwConfirmField = $('#auth-password-confirm-field');
      if (pwConfirmField) pwConfirmField.hidden = curMode !== 'register';
      const pwConfirm = $('#auth-password-confirm');
      if (pwConfirm) pwConfirm.value = '';
      showErr('');
    };
    $$('[data-auth-mode]', root).forEach((t) => { t.onclick = () => applyMode(t.dataset.authMode); });
    $$('[data-seed-quick]', root).forEach((b) => {
      b.onclick = () => { const el = $('#auth-seed'); if (el) { el.value = b.dataset.seedQuick; el.focus(); } };
    });
    $('[data-auth-cancel]', root).onclick = () => finish(false);
    $('.modal-overlay', root).onclick = (e) => { if (e.target.classList.contains('modal-overlay')) finish(false); };
    applyMode(curMode);
    const userInput = $('#auth-username');
    if (userInput) userInput.focus();
    $('#auth-form').onsubmit = async (ev) => {
      ev.preventDefault();
      const username = ($('#auth-username')?.value || '').trim();
      const password = $('#auth-password')?.value || '';
      const displayName = ($('#auth-display')?.value || '').trim();
      if (!username || !password) { showErr('아이디와 비밀번호를 입력해 주세요.'); return; }
      if (curMode === 'register' && password.length < 6) { showErr('비밀번호는 6자 이상 입력해 주세요.'); return; }
      const passwordConfirm = curMode === 'register' ? ($('#auth-password-confirm')?.value || '') : '';
      if (curMode === 'register') {
        if (!passwordConfirm) { showErr('비밀번호 확인을 입력해 주세요.'); const el = $('#auth-password-confirm'); if (el) el.focus(); return; }
        if (password !== passwordConfirm) { showErr('비밀번호가 일치하지 않습니다.'); const el = $('#auth-password-confirm'); if (el) el.focus(); return; }
      }
      let initialSeed;
      if (curMode === 'register') {
        const rawSeed = ($('#auth-seed')?.value || '').trim();
        if (rawSeed !== '') {
          const cleaned = rawSeed.replace(/,/g, '');
          const n = Number(cleaned);
          if (!/^\d+$/.test(cleaned) || !Number.isSafeInteger(n) || n < 1000000 || n > 1000000000) {
            showErr('초기 시드는 1,000,000원 ~ 1,000,000,000원 범위의 정수로 입력해 주세요.'); return;
          }
          initialSeed = n;
        }
      }
      const btn = $('#auth-submit');
      if (btn) btn.disabled = true;
      showErr('');
      try {
        const payload = curMode === 'register'
          ? { username, password, password_confirm: passwordConfirm, display_name: displayName, ...(initialSeed !== undefined ? { initial_seed: initialSeed } : {}) }
          : { username, password };
        const path = curMode === 'register' ? '/api/auth/register' : '/api/auth/login';
        const res = await api(path, { method: 'POST', body: JSON.stringify(payload) });
        setAuth(res.user || null);
        toast(res.message || (curMode === 'register' ? '회원가입했습니다.' : '로그인했습니다.'));
        finish(true);
        await refreshCurrent(true);
      } catch (e) {
        showErr((e && e.message) || '요청에 실패했습니다.');
        if (btn) btn.disabled = false;
        const pwEl = $('#auth-password');
        if (pwEl) pwEl.focus();
      }
    };
  });
}
function openLoginModal(notice = '') { return openAuthModal('login', notice); }
async function ensureLogin(notice = '') {
  if (!state.auth.loaded) await loadAuth();
  if (state.auth.user) return true;
  const ok = await openAuthModal('login', notice);
  if (ok) await refreshCurrent(true);
  return ok;
}
function wireAuthButtons(root = document) {
  $$('[data-open-auth]', root).forEach((b) => {
    b.onclick = async () => { if (await openAuthModal(b.dataset.openAuth === 'register' ? 'register' : 'login')) await refreshCurrent(true); };
  });
}

// ---------------------------------------------------------------------------
// 상단 시계 · 장 상태 · 카운트다운
// ---------------------------------------------------------------------------
function tickClock() {
  const now = new Date();
  const p = kstPartsOf(now);
  const clock = $('#clock');
  if (clock) clock.textContent = `${p.y}-${pad2(p.m)}-${pad2(p.d)} ${pad2(p.hh)}:${pad2(p.mm)}:${pad2(p.ss)} KST`;
  const ms = localMarketStatus(now);
  const mp = $('#market-pill');
  if (mp) {
    mp.innerHTML = `<i class="dot" aria-hidden="true"></i><span class="ms-label">${esc(ms.short)}</span><span class="ms-detail"> · ${esc(ms.detail)}</span>`;
    mp.className = `market-state ${ms.open ? 'is-open' : 'is-closed'}`;
    mp.title = ms.label;
  }
  // 스텝퍼와 같은 nextStep 판정을 쓴다 — 오늘 이미 끝난 단계는 건너뛰므로 항상 스텝퍼의 '다음 실행'과 같다.
  const ne = nextStep(now, activeTodayState());
  const leftTxt = ne ? fmtRemain(ne.diffMs) : '';
  $$('.countdown').forEach((cd) => {
    if (!ne) { cd.innerHTML = ''; return; }
    cd.innerHTML = `다음 자동 실행 <b>${esc(ne.ev.short)}</b> ${ne.ev.time}(${ne.dateStr})까지 <b>${leftTxt}</b>`;
  });
  // v2.0.5 — 자동매매 현황 '오늘의 자동매매' 카운트다운 바: 매초 타이머·진행률만 갱신(구조는 timelineHTML 이 그린다)
  const tlCd = $('#tl-countdown');
  if (tlCd) {
    const timer = $('.js-tl-timer', tlCd);
    const target = $('.js-tl-target', tlCd);
    if (timer) timer.textContent = ne ? leftTxt : '--:--:--';
    if (target) {
      const sig = ne ? `${ne.ev.key}|${ne.ev.time}|${ne.dateStr}` : '';
      if (target.dataset.sig !== sig) {
        target.dataset.sig = sig;
        target.innerHTML = ne
          ? `<b>${esc(ne.ev.short)}</b> <span class="num">${esc(ne.ev.time)}</span><span class="tl-cd-date num">(${esc(ne.dateStr)})</span>`
          : '거래일 일정 대기';
      }
    }
    const pct = todayTimelinePct(now);
    const pctTxt = pct.toFixed(1);
    const fill = $('.js-tl-progress', tlCd);
    if (fill && fill.dataset.pct !== pctTxt) { fill.style.width = `${pctTxt}%`; fill.dataset.pct = pctTxt; }
    const bar = $('.tl-progress', tlCd);
    if (bar) bar.setAttribute('aria-valuenow', String(Math.round(pct)));
  }
  $$('.js-next-run').forEach((el) => {
    if (!ne) { el.innerHTML = '<div class="mini-title">실행 일정 대기</div><div class="mini-sub">거래일 기준</div>'; return; }
    el.innerHTML = `<div class="mini-title"><span class="num">${ne.ev.time}</span> ${esc(ne.ev.short)}</div><div class="mini-sub num">${leftTxt} 남음</div>`;
  });
  $$('[data-next-trade]').forEach((el) => { el.textContent = nextTradeText(now); });
}

// ---------------------------------------------------------------------------
// 차트(경량 SVG)
// ---------------------------------------------------------------------------
function sparklineSVG(values, color = 'var(--gold)') {
  const vals = (values || []).map((v) => (v === null || v === undefined ? null : Number(v)));
  const pts = vals.map((v, i) => ({ v, i })).filter((p) => p.v !== null && Number.isFinite(p.v));
  if (pts.length < 2) return '<svg class="spark" viewBox="0 0 100 28" preserveAspectRatio="none" aria-hidden="true"></svg>';
  const min = Math.min(...pts.map((p) => p.v)), max = Math.max(...pts.map((p) => p.v));
  const span = (max - min) || 1;
  const n = vals.length;
  const d = pts.map((p, idx) => {
    const x = n > 1 ? (p.i / (n - 1)) * 100 : 50;
    const y = 25 - ((p.v - min) / span) * 21;
    return `${idx ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`;
  }).join(' ');
  return `<svg class="spark" viewBox="0 0 100 28" preserveAspectRatio="none" aria-hidden="true"><path d="${d}" fill="none" stroke="${color}" stroke-width="1.6" vector-effect="non-scaling-stroke" stroke-linejoin="round" stroke-linecap="round"/></svg>`;
}
function fmtAxisWon(v) {
  const a = Math.abs(v);
  if (a >= 100000000) return `${(v / 100000000).toFixed(1)}억`;
  if (a >= 10000) return `${Math.round(v / 10000).toLocaleString('ko-KR')}만`;
  return Math.round(v).toLocaleString('ko-KR');
}
function chartWidthPx() {
  const vw = window.innerWidth || 390;
  if (vw >= 700) return 604;            // .view 680 - padding 40 - .card padding 36
  return Math.max(280, vw - 60);        // .view padding 14*2 + .card padding 16*2
}
function multiLineChart(dates, series, opts = {}) {
  const compact = (window.innerWidth || 390) < 700;
  const W = opts.width || chartWidthPx();
  const H = opts.height || (compact ? 250 : 300);
  const L = compact ? 58 : 66, R = 14, T = 18, B = 34;
  const plotW = W - L - R, plotH = H - T - B;
  const allVals = [];
  series.forEach((s) => s.values.forEach((v) => { if (v !== null && v !== undefined && Number.isFinite(Number(v))) allVals.push(Number(v)); }));
  if (!allVals.length) return '<div class="tbl-empty">표시할 데이터가 아직 없습니다.</div>';
  let min = Math.min(...allVals), max = Math.max(...allVals);
  if (opts.includeBaseline !== undefined && Number.isFinite(opts.includeBaseline)) { min = Math.min(min, opts.includeBaseline); max = Math.max(max, opts.includeBaseline); }
  const span = (max - min) || Math.max(1, Math.abs(max) * 0.01);
  min -= span * 0.06; max += span * 0.06;
  const xOf = (i) => (dates.length <= 1 ? L + plotW / 2 : L + (i / (dates.length - 1)) * plotW);
  const yOf = (v) => T + plotH - ((v - min) / (max - min)) * plotH;
  const fmtY = opts.yFormat || fmtAxisWon;
  let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(opts.ariaLabel || '자산 곡선 비교 차트')}" style="width:100%;height:auto;display:block">`;
  for (let i = 0; i <= 4; i += 1) {
    const v = min + ((max - min) * i) / 4;
    const y = yOf(v);
    svg += `<line x1="${L}" y1="${y.toFixed(1)}" x2="${W - R}" y2="${y.toFixed(1)}" stroke="var(--hair)" stroke-width="1" ${i === 0 ? '' : 'stroke-dasharray="3 4"'}/>`;
    svg += `<text x="${L - 8}" y="${(y + 4.5).toFixed(1)}" text-anchor="end" font-size="13" fill="var(--muted)">${esc(fmtY(v))}</text>`;
  }
  if (opts.includeBaseline !== undefined && Number.isFinite(opts.includeBaseline)) {
    const yb = yOf(opts.includeBaseline);
    svg += `<line x1="${L}" y1="${yb.toFixed(1)}" x2="${W - R}" y2="${yb.toFixed(1)}" stroke="var(--faint)" stroke-width="1" stroke-dasharray="5 4" opacity="0.8"/>`;
    svg += `<text x="${W - R - 2}" y="${(yb - 7).toFixed(1)}" text-anchor="end" font-size="13" fill="var(--muted)">기준선 ${esc(fmtY(opts.includeBaseline))}</text>`;
  }
  const n = dates.length;
  const xIdx = [];
  const nLabels = compact ? 3 : 5;
  if (n <= nLabels) { for (let i = 0; i < n; i += 1) xIdx.push(i); } else { for (let k = 0; k < nLabels; k += 1) xIdx.push(Math.round((k * (n - 1)) / (nLabels - 1))); }
  [...new Set(xIdx)].forEach((i) => {
    const x = xOf(i);
    svg += `<text x="${x.toFixed(1)}" y="${H - 10}" text-anchor="${n <= 1 ? 'middle' : (i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle')}" font-size="13" fill="var(--muted)">${esc(String(dates[i] || '').slice(2).replace(/-/g, '.'))}</text>`;
  });
  series.forEach((s) => {
    const pts = [];
    s.values.forEach((v, i) => { if (v !== null && v !== undefined && Number.isFinite(Number(v))) pts.push([xOf(i), yOf(Number(v))]); });
    if (!pts.length) return;
    if (pts.length === 1) {
      svg += `<circle cx="${pts[0][0].toFixed(1)}" cy="${pts[0][1].toFixed(1)}" r="4" fill="${s.color}"/>`;
    } else {
      const d = pts.map((p, idx) => `${idx ? 'L' : 'M'}${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(' ');
      svg += `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="${s.width || 2.4}" stroke-linejoin="round" stroke-linecap="round" stroke-dasharray="${s.dash || ''}"/>`;
      const last = pts[pts.length - 1];
      svg += `<circle cx="${last[0].toFixed(1)}" cy="${last[1].toFixed(1)}" r="3.5" fill="${s.color}"/>`;
    }
  });
  svg += '</svg>';
  return svg;
}

// ---------------------------------------------------------------------------
// 공통 조각
// ---------------------------------------------------------------------------
function statusHTML(cls, label) {
  return `<span class="st ${cls}"><i class="dot" aria-hidden="true"></i>${esc(label)}</span>`;
}
const STEP_NAMES = { premarket: '장전 예측', open_check: '개장 체크', trade: '최종 체결', settle: '종가 정산' };
const STEP_BADGE = { done: '완료', overheated: '과열 보류', no_trade: '관망', pending: '대기' };
/**
 * 오늘 4단계 스텝퍼 모델 — 카운트다운과 같은 nextStep() 판정을 공유한다.
 * - 현재(다음 실행): nextStep 결과가 가리키는 단계
 * - 지난 미집계: 예정 시각이 지났는데 기록이 없는 단계
 */
function stepperItems(t, now = new Date()) {
  const phases = t.phases || {};
  const ns = nextStep(now, { date: t.date, phases });
  const nextKey = ns && ns.date === t.date ? ns.ev.key : null;
  const [ty, tm, td] = String(t.date || '').slice(0, 10).split('-').map(Number);
  return SCHEDULE.map((s) => {
    const st = phases[s.key] || 'pending';
    const isCur = s.key === nextKey && st === 'pending';
    const [hh, mm] = s.time.split(':').map(Number);
    const at = ty ? kstDateAtUtc(ty, tm, td, hh, mm) : null;
    const isPast = st === 'pending' && !isCur && !!at && at.getTime() < now.getTime();
    const badge = isCur ? '다음 실행' : (isPast ? '미집계' : (STEP_BADGE[st] || '대기'));
    return { ...s, st, isCur, isPast, badge };
  });
}
/**
 * 오늘 자동매매 경과율(%) — 08:30(장전 예측)~15:45(종가 정산) KST 기준.
 * 자동매매 현황 '오늘의 자동매매' 하단 카운트다운 바의 얇은 골드 진행률 바에 쓴다.
 */
function todayTimelinePct(now = new Date()) {
  const p = kstPartsOf(now);
  const ds = `${p.y}-${pad2(p.m)}-${pad2(p.d)}`;
  if (!isTradingDate(ds)) return 0;
  const mins = p.hh * 60 + p.mm + p.ss / 60;
  const start = 8 * 60 + 30;
  const end = 15 * 60 + 45;
  if (mins <= start) return 0;
  if (mins >= end) return 100;
  return ((mins - start) / (end - start)) * 100;
}
/**
 * 오늘의 자동매매 타임라인 하단 카운트다운 바 모델 — tickClock() 이 1초마다 타이머·진행률만 갱신한다.
 * (구조는 timelineHTML() 이 한 번 그리고, 여기서는 텍스트·너비만 바꿔 펄스 애니메이션이 끊기지 않게 한다.)
 */
function timelineCountdownModel(now = new Date(), todayState = null) {
  const ne = nextStep(now, todayState);
  return {
    ne,
    leftTxt: ne ? fmtRemain(ne.diffMs) : '--:--:--',
    targetHTML: ne
      ? `<b>${esc(ne.ev.short)}</b> <span class="num">${esc(ne.ev.time)}</span><span class="tl-cd-date num">(${esc(ne.dateStr)})</span>`
      : '거래일 일정 대기',
    sig: ne ? `${ne.ev.key}|${ne.ev.time}|${ne.dateStr}` : '',
    pct: todayTimelinePct(now),
  };
}

const TL_CHECK_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.6l4.2 4.2L19 6.8"/></svg>';

/** 개장 체크(09:40) 보조 문구 — 급변 가드 + 아침 급등 목표가 익절(v2.1.0) */
function openCheckDetail(oc, phases, g) {
  const hits = oc && Array.isArray(oc.morning_tp) ? oc.morning_tp.length
    : (oc && Array.isArray(oc.morning_tp_hits) ? oc.morning_tp_hits.length : 0);
  const hitTxt = hits ? ` · 아침 급등 익절 ${hits}건` : '';
  if (phases.open_check === 'overheated' && oc) return `${fmtSigned(oc.gap_pct, 2)}% 급변 → 매수 보류${hitTxt}`;
  if (phases.open_check === 'done' && oc) return `기준가 대비 ${fmtSigned(oc.gap_pct, 2)}%${hitTxt}`;
  return `±${g}% 급변 가드 · 목표가 익절`;
}

/**
 * v2.0.5 — 자동매매 현황 '오늘의 자동매매' 4단계 타임라인.
 * 카드 위 가로 트랙(데스크톱) / 좌측 세로 트랙(모바일) 위에 단계별 원형 노드를 두고,
 * 완료 구간까지 연결선을 컬러로 채운다. 하단에는 다음 실행 카운트다운 바 + 경과율 진행률 바를 붙인다.
 */
function timelineHTML(t) {
  const phases = t.phases || {};
  const pred = t.prediction;
  const oc = t.open_check;
  const tradesToday = t.trades_today ?? t.trades_today_total ?? 0;
  const g = state.guardPct || 1.5;
  const detail = {
    premarket: phases.premarket === 'done' && pred
      ? `${esc(pred.signal_label || '')} ${pred.composite_score !== undefined ? fmtSigned(pred.composite_score, 1) : ''}`
      : (t.date && !isTradingDate(t.date) ? '휴장일 — 자동 실행 없음' : '08:30 자동 실행'),
    open_check: openCheckDetail(oc, phases, g),
    trade: phases.trade === 'done' ? `${tradesToday}건 체결` : phases.trade === 'no_trade' ? '매매 없음 (관망)' : '하루 최대 1회',
    settle: phases.settle === 'done' ? '스냅샷 · 적중 정산' : '종가 자산 스냅샷',
  };
  const trig = t.step_triggers || {};
  for (const k of Object.keys(trig)) {
    if (trig[k] === 'catchup' && detail[k]) detail[k] = `${detail[k]} · 소급 보정`;
  }
  const cd = timelineCountdownModel(new Date(), { date: t.date, phases });
  const steps = stepperItems(t).map((s) => {
    const cls = `${s.st}${s.isCur ? ' current' : ''}${s.isPast ? ' missed' : ''}`;
    const pillCls = s.isCur ? 'current'
      : s.isPast ? 'missed'
        : s.st === 'done' ? 'done'
          : s.st === 'overheated' ? 'warn'
            : s.st === 'no_trade' ? 'muted' : 'pending';
    let mark;
    if (s.st === 'done') mark = `<span class="tl-node-mark">${TL_CHECK_SVG}</span>`;
    else if (s.st === 'overheated') mark = '<span class="tl-node-mark" aria-hidden="true">!</span>';
    else if (s.st === 'no_trade') mark = '<span class="tl-node-mark" aria-hidden="true">–</span>';
    else mark = '<span class="tl-node-dot"></span>';
    return `<li class="tl-step ${cls}" data-step-key="${s.key}" title="${esc(s.label)} — ${esc(s.desc)}">
      <div class="tl-rail" aria-hidden="true"><span class="tl-node">${mark}</span></div>
      <div class="tl-card">
        <div class="tl-card-top"><span class="tl-time num">${s.time}</span><span class="tl-pill ${pillCls}">${esc(s.badge)}</span></div>
        <div class="tl-name">${esc(STEP_NAMES[s.key] || s.short)}</div>
        <div class="tl-desc">${esc(detail[s.key])}</div>
      </div>
    </li>`;
  }).join('');
  return `<div class="tl">
    <ol class="tl-steps" aria-label="오늘의 자동매매 4단계 타임라인">${steps}</ol>
    <div class="tl-countdown" id="tl-countdown" aria-label="다음 자동 실행 카운트다운">
      <div class="tl-cd-main">
        <div class="tl-cd-text">
          <span class="tl-cd-label"><i class="tl-cd-ping" aria-hidden="true"></i>다음 자동 실행</span>
          <span class="tl-cd-sep" aria-hidden="true">·</span>
          <span class="tl-cd-target js-tl-target" data-sig="${esc(cd.sig)}">${cd.targetHTML}</span>
        </div>
        <span class="tl-cd-timer num js-tl-timer">${esc(cd.leftTxt)}</span>
      </div>
      <div class="tl-progress" role="progressbar" aria-label="오늘 자동매매 경과율 (08:30~15:45)" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(cd.pct)}"><i class="js-tl-progress" style="width:${cd.pct.toFixed(1)}%"></i></div>
    </div>
  </div>`;
}

function predResultBadge(p) {
  if (p.evaluated_at === null || p.evaluated_at === undefined) return '<span class="muted xsmall">대기</span>';
  return Number(p.hit) === 1
    ? '<span class="sent-pos">적중</span>'
    : '<span class="sent-neg" style="color:var(--down)">빗나감</span>';
}
function predictionRowsHTML(preds, limit = 8) {
  const rows = preds.slice(0, limit);
  if (!rows.length) {
    return `<div class="tbl-empty">아직 사전 예측이 없습니다. 첫 장전 예측은 <b>${esc(nextPredLabel())}</b>에 자동 저장됩니다.</div>`;
  }
  return `<div class="scroll-hint">← 표를 좌우로 밀어 전체 보기 →</div>
  <div class="table-wrap scroll-x" tabindex="0" role="region" aria-label="사전 예측 표"><table class="tbl">
    <thead><tr><th>날짜</th><th>신호</th><th class="r">기준가</th><th class="r">실제 종가</th><th class="r">수익률</th><th class="c">결과</th></tr></thead>
    <tbody>${rows.map((p) => {
      const dirCls = p.actual_return_pct > 0 ? 'up' : p.actual_return_pct < 0 ? 'down' : 'flat';
      const sigCls = (p.signal === 'strong_buy' || p.signal === 'buy') ? 'up' : (p.signal === 'sell' || p.signal === 'strong_sell') ? 'down' : 'flat';
      return `<tr>
        <td class="num">${esc(fmtDateFull(p.predict_date))} <span class="sub">(${weekdayKo(p.predict_date)})</span></td>
        <td><span class="num ${sigCls}" style="font-weight:700">${esc(p.signal_label)}</span> <span class="num sub">${fmtSigned(p.composite_score, 1)}</span></td>
        <td class="r num">${fmtNum(p.price_basis)}</td>
        <td class="r num">${p.actual_close === null || p.actual_close === undefined ? '—' : fmtNum(p.actual_close)}</td>
        <td class="r num ${p.actual_return_pct === null || p.actual_return_pct === undefined ? '' : dirCls}">${p.actual_return_pct === null || p.actual_return_pct === undefined ? '—' : fmtPct(p.actual_return_pct, 2)}</td>
        <td class="c">${predResultBadge(p)}</td>
      </tr>`;
    }).join('')}</tbody></table></div>`;
}
function feeBarsHTML(resultsById) {
  const list = STRATEGY_IDS.map((sid) => ({ sid, name: resultsById[sid]?.name || SID_NAME[sid] || formatReasonKo(sid, '전략'), fees: Number(resultsById[sid]?.total_fees_krw || 0), trades: Number(resultsById[sid]?.trade_count || 0) }));
  const max = Math.max(1, ...list.map((x) => x.fees));
  return `<div class="fee-bars">${list.map((x) => `<div class="fee-bar-row">
      <span class="nowrap">${esc(x.name.replace(' · 기준선', ''))}</span>
      <div class="fee-bar-track"><i style="width:${Math.max(x.fees > 0 ? 2 : 0, (x.fees / max) * 100).toFixed(1)}%"></i></div>
      <span class="fee-bar-val num">${fmtWon(x.fees)} <span class="faint">· ${x.trades}건</span></span>
    </div>`).join('')}</div>`;
}
// ---------------------------------------------------------------------------
// 자동매매 이력(체결 + 관망·보류 + 정지·쿨다운) — 데스크 요약 / 자동매매 현황 / 백테스트 공용
// ---------------------------------------------------------------------------
function histFromTrade(t, opts = {}) {
  const isBuy = t.side === 'buy';
  const rawReason = t.reason || t.note || '';
  const reasonLabel = formatReasonKo(rawReason, isBuy ? '매수 체결' : '매도 체결');
  // 한국어 설명(t.note)은 라벨과 다를 때만 상세로 붙인다.
  const reasonDetail = t.note && formatReasonKo(t.note) !== reasonLabel ? formatReasonKo(t.note) : '';
  return {
    key: `${opts.prefix || 't'}-${t.id ?? `${t.strategy_id}-${t.trade_date}-${t.seq || ''}`}-${t.side}`,
    ts: t.executed_at || `${t.trade_date}T15:10:00+09:00`,
    date: t.trade_date, executed_at: t.executed_at || null,
    strategy_id: t.strategy_id, strategy_name: SID_NAME[t.strategy_id] || t.strategy_name || formatReasonKo(t.strategy_id, '공통'),
    kind: isBuy ? 'buy' : 'sell', kind_label: isBuy ? '매수' : '매도',
    grams: Number(t.grams), ref_price: t.ref_price, fill_price: t.fill_price,
    slippage_krw: Number(t.slippage_krw || 0), fee_krw: Number(t.fee_krw || 0),
    realized_pnl_krw: t.realized_pnl_krw === null || t.realized_pnl_krw === undefined ? null : Number(t.realized_pnl_krw),
    reason: reasonLabel, reason_detail: reasonDetail, reason_raw: rawReason, timing: t.timing || 'intraday', backtest: !!opts.backtest,
  };
}
function histFromPrediction(p) {
  if (!p || p.signal !== 'hold') return null;
  const score = p.composite_score !== undefined ? ` · 복합 ${fmtSigned(p.composite_score, 1)}점` : '';
  // 데스크 1줄 카드용 짧은 사유 (상세 사유는 자동매매 현황 이력 카드에 유지)
  const shortReason = Number(p.passes_friction) === 1 ? '변동폭 충분 · 신중 진입'
    : Number(p.passes_fee) === 1 ? '변동폭 부족 · 슬리피지 미달'
      : '변동폭 부족 · 수수료 미달';
  return {
    key: `pred-${p.predict_date}`, ts: `${p.predict_date}T08:30:00+09:00`, date: p.predict_date, executed_at: null,
    strategy_id: null, strategy_name: '공통', kind: 'hold', kind_label: p.signal_label || '관망',
    grams: null, ref_price: null, fill_price: null, slippage_krw: 0, fee_krw: null, realized_pnl_krw: null,
    reason: p.reason3 || `관망 판단${score}`, short_reason: shortReason, timing: 'hold', backtest: false,
  };
}
function histFromOpenCheck(o) {
  if (!o || o.status !== 'overheated') return null;
  const gap = o.gap_pct === null || o.gap_pct === undefined ? null : `${fmtSigned(Number(o.gap_pct), 2)}%`;
  return {
    key: `oc-${o.trade_date}`, ts: o.checked_at || `${o.trade_date}T09:40:00+09:00`, date: o.trade_date, executed_at: o.checked_at || null,
    strategy_id: null, strategy_name: '공통', kind: 'hold', kind_label: '급변 보류',
    grams: null, ref_price: null, fill_price: null, slippage_krw: 0, fee_krw: null, realized_pnl_krw: null,
    reason: o.note || `개장 급변 보류 · 기준가 대비 ${gap || '—'} (가드 ±${o.threshold_pct ?? '—'}%)`,
    short_reason: '09:40 급변 보류', timing: 'hold', backtest: false,
  };
}
function histFromRiskEvent(ev) {
  const code = String(ev.code || '');
  const isHalt = /PAUSE|CIRCUIT|COOLDOWN|MANUAL|RESUME|CONSECUTIVE_STOPS/.test(code) || ev.event_type === 'PAUSE' || ev.event_type === 'COOLDOWN';
  const isMode = /DEFENSIVE|MODE/.test(code) || ev.event_type === 'MODE';
  if (!isHalt && !isMode) return null;
  let label = '정지·쿨다운';
  if (/CIRCUIT/.test(code)) label = '서킷 정지';
  else if (/PAUSE_MANUAL|MANUAL/.test(code)) label = '수동 정지';
  else if (/PAUSE/.test(code)) label = '자동 정지';
  else if (/RESUME/.test(code)) label = '재개';
  else if (/COOLDOWN|CONSECUTIVE_STOPS/.test(code)) label = '쿨다운';
  else if (/DEFENSIVE|MODE/.test(code)) label = '방어 모드';
  const sid = ev.strategy_id && ev.strategy_id !== 'ALL' ? ev.strategy_id : null;
  let shortReason = label;
  if (/CIRCUIT/.test(code)) shortReason = '서킷브레이커 · 거래 정지';
  else if (/PAUSE_MANUAL|MANUAL/.test(code)) shortReason = '수동 일시정지';
  else if (/RESUME/.test(code)) shortReason = '자동매매 재개';
  else if (/COOLDOWN|CONSECUTIVE_STOPS/.test(code)) shortReason = '손절 쿨다운';
  else if (/DEFENSIVE|MODE/.test(code)) shortReason = '방어 모드 · 매수 축소';
  return {
    key: `ev-${ev.id ?? `${ev.strategy_id}-${ev.event_at}-${code}`}`, ts: ev.event_at || `${ev.trade_date || ''}T15:10:00+09:00`, date: String(ev.event_at || ev.trade_date || '').slice(0, 10), executed_at: ev.event_at || null,
    strategy_id: sid, strategy_name: sid ? (SID_NAME[sid] || formatReasonKo(sid, '공통')) : '공통', kind: isHalt ? 'halt' : 'hold', kind_label: label,
    grams: null, ref_price: null, fill_price: null, slippage_krw: 0, fee_krw: null, realized_pnl_krw: null,
    reason: formatReasonKo(ev.message || code, shortReason), short_reason: shortReason, timing: 'event', backtest: false,
  };
}
function buildForwardHistory(d) {
  const entries = [];
  // v2.4.0 — 내 자동매매 계좌: 내 시작 거래일(progress.start_date) 이전 날짜의 공용 예측·개장체크 '관망' 행은 내 이력이 아니므로 뺐다
  const isUserScope = d.account_scope === 'user';
  const startDate = isUserScope ? String((d.progress && d.progress.start_date) || '') : '';
  const inScope = (date) => !isUserScope || !startDate || String(date || '') >= startDate;
  (d.trades || []).forEach((t) => entries.push(histFromTrade(t, { prefix: 'ft' })));
  (d.predictions || []).forEach((p) => { if (!inScope(p.predict_date)) return; const e = histFromPrediction(p); if (e) entries.push(e); });
  (d.open_checks || []).forEach((o) => { if (!inScope(o.trade_date)) return; const e = histFromOpenCheck(o); if (e) entries.push(e); });
  ((d.risk && d.risk.events) || []).forEach((ev) => { const e = histFromRiskEvent(ev); if (e) entries.push(e); });
  entries.sort((a, b) => String(b.ts).localeCompare(String(a.ts)));
  return entries;
}
function buildDeskHistory(d) {
  const entries = [];
  const isUserScope = d.account_scope === 'user';
  const startDate = isUserScope ? String((d.forward && d.forward.start_date) || '') : '';
  const inScope = (date) => !isUserScope || !startDate || String(date || '') >= startDate;
  ((d.forward && d.forward.recent_trades) || []).forEach((t) => entries.push(histFromTrade(t, { prefix: 'dt' })));
  ((d.forward && d.forward.recent_predictions) || []).forEach((p) => { if (!inScope(p.predict_date)) return; const e = histFromPrediction(p); if (e) entries.push(e); });
  ((d.risk_summary && d.risk_summary.recent_events) || []).forEach((ev) => { const e = histFromRiskEvent(ev); if (e) entries.push(e); });
  entries.sort((a, b) => String(b.ts).localeCompare(String(a.ts)));
  return entries;
}
function buildBacktestHistory(vm) {
  // vm.trades 는 이미 시간순(오래된→최신) 정렬
  return vm.trades.map((t, i) => histFromTrade({ ...t, id: t.id ?? i }, { prefix: 'bt', backtest: true }));
}
// v2.0.4: 전략×구분 두 축을 항상 'all' 기본값으로 정규화 — 누락·오타 키(예: side)가 들어와도 이력이 통째로 사라지지 않게 한다.
function histFilterState(filt) {
  return { strategy: (filt && filt.strategy) || 'all', kind: (filt && filt.kind) || 'all' };
}
function filterHistory(entries, filt) {
  const f = histFilterState(filt);
  return entries.filter((e) => {
    if (f.strategy !== 'all' && e.strategy_id !== f.strategy) return false;
    if (f.kind !== 'all' && e.kind !== f.kind) return false;
    return true;
  });
}
function historyFilterBarHTML(filt, entries, scope) {
  const f = histFilterState(filt);
  // 건수 뱃지는 반대쪽 축의 현재 필터와의 교집합 기준 — 선택한 조합에서 실제로 보이는 건수와 일치한다.
  const botCount = (v) => entries.filter((e) => (v === 'all' || e.strategy_id === v) && (f.kind === 'all' || e.kind === f.kind)).length;
  const kindCount = (v) => entries.filter((e) => (f.strategy === 'all' || e.strategy_id === f.strategy) && (v === 'all' || e.kind === v)).length;
  const chip = (attr, val, label, active, n) => `<button class="fchip" type="button" data-hist-scope="${scope}" ${attr}="${esc(val)}" aria-pressed="${active}"${n === 0 && !active ? ' data-empty="1"' : ''}>${esc(label)} <span class="num">${n}</span></button>`;
  const botChips = HIST_BOTS.map(([v, l]) => chip('data-hist-bot', v, l, f.strategy === v, botCount(v))).join('');
  const kindChips = HIST_KINDS.map(([v, l]) => chip('data-hist-kind', v, l, f.kind === v, kindCount(v))).join('');
  return `<div class="filter-chips hist-bot-chips" role="group" aria-label="전략 필터">${botChips}</div><div class="filter-chips hist-kind-chips" role="group" aria-label="구분 필터">${kindChips}</div>`;
}
function historyTableHTML(entries, opts = {}) {
  if (!entries.length) return `<div class="tbl-empty">${esc(opts.empty || HIST_EMPTY)}</div>`;
  const rows = entries.map((e) => {
    const hasTrade = e.kind === 'buy' || e.kind === 'sell';
    const isBuy = e.kind === 'buy';
    const slip = Number(e.slippage_krw || 0);
    const when = e.backtest ? fmtDateFull(e.date) : `${fmtDateFull(e.date)} <span class="sub">${e.executed_at ? esc(fmtTimeHM(e.executed_at)) : ''}</span>`;
    const priceCell = hasTrade
      ? `<span class="num">${fmtNum(e.ref_price)} → ${fmtNum(e.fill_price)}</span><div class="sub num">슬리피지 ${slip ? `${isBuy ? '+' : '−'}${fmtNum(slip)}원` : '0원'}</div>`
      : '<span class="faint">—</span>';
    return `<tr class="hk-row hk-${e.kind}">
      <td class="num nowrap">${when}${!e.backtest && timingLabel(e.timing) ? `<div class="sub">${timingLabel(e.timing)}</div>` : ''}</td>
      <td class="nowrap">${esc(e.strategy_name)}</td>
      <td class="nowrap"><span class="hk ${e.kind}">${esc(e.kind_label)}</span></td>
      <td class="r num">${hasTrade ? `${fmtNum(e.grams)}g` : '—'}</td>
      <td class="r">${priceCell}</td>
      <td class="r num">${hasTrade ? `${fmtNum(e.fee_krw)}원` : '—'}</td>
      <td class="r num ${e.realized_pnl_krw === null ? '' : retCls(e.realized_pnl_krw)}">${hasTrade && e.realized_pnl_krw !== null ? `${fmtSigned(e.realized_pnl_krw)}원` : '—'}</td>
      <td class="hist-reason" title="${esc(e.reason_detail ? `${e.reason} — ${e.reason_detail}` : e.reason)}">${esc(e.reason)}</td>
    </tr>`;
  }).join('');
  const cards = entries.map((e) => {
    const hasTrade = e.kind === 'buy' || e.kind === 'sell';
    const isBuy = e.kind === 'buy';
    const slip = Number(e.slippage_krw || 0);
    const when = e.backtest ? fmtDateFull(e.date) : `${fmtDate(e.date)} ${e.executed_at ? fmtTimeHM(e.executed_at) : ''}`;
    return `<article class="hist-card">
      <div class="hist-card-top">
        <span class="hk ${e.kind}">${esc(e.kind_label)}</span>
        <span class="hist-bot">${esc(e.strategy_name)}</span>
        <span class="hist-when num">${esc(when)}${!e.backtest && timingLabel(e.timing) ? ` · ${timingLabel(e.timing)}` : ''}</span>
      </div>
      ${hasTrade ? `<div class="hist-card-main"><span class="num"><b>${fmtNum(e.grams)}g</b> · ${fmtNum(e.ref_price)} → ${fmtNum(e.fill_price)}원</span>${e.realized_pnl_krw !== null ? `<span class="num hist-pnl ${retCls(e.realized_pnl_krw)}">${fmtSigned(e.realized_pnl_krw)}원</span>` : ''}</div>
      <div class="hist-card-sub num">수수료 ${fmtNum(e.fee_krw)}원 · 슬리피지 ${slip ? `${isBuy ? '+' : '−'}${fmtNum(slip)}원` : '0원'}</div>` : ''}
      ${e.reason ? `<div class="hist-card-reason">${esc(e.reason)}</div>` : ''}
      ${e.reason_detail ? `<div class="hist-card-note">${esc(e.reason_detail)}</div>` : ''}
    </article>`;
  }).join('');
  return `<div class="hist-desktop"><div class="table-wrap scroll-x" tabindex="0" role="region" aria-label="${esc(opts.ariaLabel || '자동매매 이력 표')}"><table class="tbl hist-tbl">
      <thead><tr><th>일시</th><th>전략</th><th>구분</th><th class="r">수량(g)</th><th class="r">기준가→체결가(슬리피지)</th><th class="r">수수료</th><th class="r">실현손익</th><th>사유</th></tr></thead>
      <tbody>${rows}</tbody></table></div></div>
    <div class="hist-mobile">${cards}</div>`;
}
function historyBodyHTML(entries, filt, opts = {}) {
  if (!entries.length) return `<div class="tbl-empty">${esc(HIST_EMPTY)}</div>`;
  const list = filterHistory(entries, filt);
  return historyTableHTML(list, { ...opts, empty: '선택한 조건에 맞는 이력이 없습니다.' });
}
function renderForwardHistoryInner() {
  const d = state.forward; if (!d) return;
  const all = buildForwardHistory(d);
  const bar = $('#auto-history-filters');
  if (bar) bar.innerHTML = all.length ? historyFilterBarHTML(state.fwdFilter, all, 'fwd') : '';
  const body = $('#auto-history-body');
  if (body) body.innerHTML = historyBodyHTML(all, state.fwdFilter, { ariaLabel: '자동매매 이력 표' });
  wireHistoryFilters();
}
function renderBacktestHistoryInner() {
  const data = state.backtest; if (!data) return;
  const vm = btViewModel(state.btResult || btRun(data, state.btParams));
  const all = buildBacktestHistory(vm);
  const bar = $('#bt-history-filters');
  if (bar) bar.innerHTML = all.length ? historyFilterBarHTML(state.btFilter, all, 'bt') : '';
  const body = $('#bt-history-body');
  if (body) body.innerHTML = historyBodyHTML(all, state.btFilter, { ariaLabel: '과거 참고 체결 이력 표' });
  wireHistoryFilters();
}
function wireHistoryFilters() {
  $$('[data-hist-scope]', view).forEach((b) => {
    b.onclick = () => {
      const scope = b.dataset.histScope;
      const filt = scope === 'bt' ? state.btFilter : state.fwdFilter;
      if (b.dataset.histBot !== undefined) filt.strategy = b.dataset.histBot;
      if (b.dataset.histKind !== undefined) filt.kind = b.dataset.histKind;
      if (scope === 'bt') renderBacktestHistoryInner(); else renderForwardHistoryInner();
    };
  });
}

// v2.3.0 — 체결 실행 경로 라벨: 장외 지연(delayed) · 접속 시 소급 보정(catchup)
function timingLabel(timing) {
  if (timing === 'delayed') return '지연 체결';
  if (timing === 'catchup') return '소급 보정';
  return '';
}
function timingNote(timing) {
  if (timing === 'catchup') return '지연·누락된 거래일의 확정 종가로 소급 보정한 체결입니다.';
  return '장마감 이후 배치 실행';
}

function tradeTableHTML(trades, opts = {}) {
  if (!trades.length) return `<div class="tbl-empty">${opts.empty || '아직 체결 기록이 없습니다.'}</div>`;
  return `<div class="scroll-hint">← 표를 좌우로 밀어 전체 보기 →</div>
  <div class="table-wrap scroll-x" tabindex="0" role="region" aria-label="체결 이력 표"><table class="tbl">
    <thead><tr><th>일시</th><th>봇</th><th class="c">구분</th><th class="r">수량</th><th class="r">기준가</th><th class="r">슬리피지</th><th class="r">체결가</th><th class="r">금액</th><th class="r">수수료</th><th class="r">실현손익</th><th>사유</th></tr></thead>
    <tbody>${trades.map((t) => {
      const isBuy = t.side === 'buy';
      const pnl = t.realized_pnl_krw;
      const when = opts.backtest ? esc(fmtDateFull(t.trade_date || t.date)) : `${esc(fmtDateFull(t.trade_date))} <span class="sub">${esc(fmtTimeHM(t.executed_at))}</span>`;
      const delayed = !opts.backtest && !!timingLabel(t.timing);
      const slip = Number(t.slippage_krw || 0);
      return `<tr>
        <td class="num">${when}${delayed ? `<br><span class="sub" title="${timingNote(t.timing)}">${timingLabel(t.timing)}</span>` : ''}</td>
        <td>${esc(t.strategy_name || (opts.nameBySid && opts.nameBySid[t.strategy_id]) || formatReasonKo(t.strategy_id, '공통'))}</td>
        <td class="c"><span class="num ${isBuy ? 'up' : 'down'}" style="font-weight:700">${isBuy ? '매수' : '매도'}</span></td>
        <td class="r num">${fmtNum(t.grams)}g</td>
        <td class="r num">${fmtNum(t.ref_price)}</td>
        <td class="r num">${slip ? `${isBuy ? '+' : '−'}${fmtNum(slip)}` : '0'}</td>
        <td class="r num">${fmtNum(t.fill_price)}</td>
        <td class="r num">${fmtNum(t.gross_krw)}</td>
        <td class="r num">${fmtNum(t.fee_krw)}</td>
        <td class="r num ${pnl === null || pnl === undefined ? '' : retCls(pnl)}">${pnl === null || pnl === undefined ? '—' : `${fmtSigned(pnl)}원`}</td>
        <td class="sub" title="${esc(t.note || t.reason ? formatReasonKo(t.note || t.reason, '') : '')}">${esc(formatReasonKo(t.note || t.reason || '', ''))}</td>
      </tr>`;
    }).join('')}</tbody></table></div>`;
}

// ---------------------------------------------------------------------------
// 데스크 (카드 5~6개)
// ---------------------------------------------------------------------------
function svgIcon(kind) {
  const base = 'viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"';
  if (kind === 'signal') return `<svg class="mini-ico" ${base} aria-hidden="true"><path d="M4 19V5"/><path d="M4 19h16"/><path d="M7 15l4-4 3 3 5-6"/></svg>`;
  if (kind === 'clock') return `<svg class="mini-ico" ${base} aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>`;
  if (kind === 'history') return `<svg class="mini-ico" ${base} aria-hidden="true"><path d="M4 6h16"/><path d="M4 12h16"/><path d="M4 18h10"/></svg>`;
  return `<svg class="mini-ico" ${base} aria-hidden="true"><path d="M12 3l7 3v6c0 4.4-3 7.6-7 9-4-1.4-7-4.6-7-9V6l7-3z"/><path d="M9 12l2 2 4-4"/></svg>`;
}
function signalShortReason(sig) {
  if (!sig) return '';
  const q = Number(sig.quant_score) || 0; const n = Number(sig.news_score) || 0;
  if (sig.signal === 'hold') return sig.passes_friction ? '수수료 넘지만 신중' : '수수료 못 미쳐 신중';
  if (sig.signal === 'buy' || sig.signal === 'strong_buy') return q > 0 && n > 0 ? '정량·뉴스 모두 우호' : (q > 0 ? '정량 우호 · 뉴스 주의' : '뉴스 우호 · 정량 주의');
  return q < 0 && n < 0 ? '정량·뉴스 모두 부담' : (q < 0 ? '정량 부담 · 뉴스 주의' : '뉴스 부담 · 정량 주의');
}
function deskBreakEven(p, fee) {
  // 현재 표시 기준가(실제 KRX 체결가, 폴백 시 이론가) 기준으로 엔진과 같은 규칙(10원 호가·수수료 반올림)으로 계산.
  // (실시간 시세로 기준가가 갱신돼도 데스크·수동매매·계좌 설정 3곳이 같은 값을 유지하도록 항상 기준가에서 다시 계산한다.)
  const ref = Math.trunc(Number(p && p.gold_krw) || 0);
  if (ref > 0) {
    try {
      const en = fee && fee.slippage_enabled !== undefined ? !!fee.slippage_enabled : true;
      const pct = fee && fee.slippage_pct !== undefined ? Number(fee.slippage_pct) : 0.05;
      const minKrw = fee && fee.slippage_min_krw !== undefined ? Number(fee.slippage_min_krw) : 10;
      const be = E.roundTripBreakEven(ref, { slippage_enabled: en, slippage_pct: pct, slippage_min_krw: minKrw });
      if (be) return { price: be.break_even_ref, risePct: be.rise_pct };
    } catch (e) { /* ignore */ }
  }
  if (fee && (fee.break_even_price || fee.actual_break_even_price)) {
    const price = fee.break_even_price !== undefined && fee.break_even_price !== null ? fee.break_even_price : fee.actual_break_even_price;
    const rise = fee.break_even_rise_pct !== undefined && fee.break_even_rise_pct !== null ? fee.break_even_rise_pct : fee.actual_break_even_rise_pct;
    return { price: Number(price), risePct: Number(rise) };
  }
  return null;
}

/** 수동매매 주문 미리보기·계좌 설정 공통: 1g 매수→매도 기준 손익분기(현재 기준가) */
function roundBreakEvenFor(data) {
  const fees = (data && data.fees) || {};
  const s = (data && data.settings) || {};
  if (fees.break_even_price !== null && fees.break_even_price !== undefined) {
    return { price: Number(fees.break_even_price), risePct: Number(fees.break_even_rise_pct) };
  }
  const ref = Math.trunc(Number(data && data.price && data.price.ref) || 0);
  if (ref > 0) {
    const be = E.roundTripBreakEven(ref, { slippage_enabled: s.slippage_enabled, slippage_pct: s.slippage_pct, slippage_min_krw: s.slippage_min_krw });
    if (be) return { price: be.break_even_ref, risePct: be.rise_pct };
  }
  return null;
}

function gaugeHTML(score) {
  const s = score === null || score === undefined || !Number.isFinite(Number(score)) ? 0 : Math.max(-100, Math.min(100, Number(score)));
  const pos = Math.max(0, Math.min(100, (s + 100) / 2));
  const zone = s >= 35 ? '호재' : s <= -35 ? '악재' : '관망';
  return `<div class="gauge" role="img" aria-label="복합 스코어 ${fmtSigned(s, 1)}점 · ${esc(zone)} 구간">
    <div class="gauge-track">
      <div class="gauge-zone z-bear" style="width:32.5%"><span>악재</span></div>
      <div class="gauge-zone z-hold" style="width:35%"><span>관망</span></div>
      <div class="gauge-zone z-bull" style="width:32.5%"><span>호재</span></div>
      <div class="gauge-marker" style="left:${pos.toFixed(1)}%"><i></i></div>
    </div>
    <div class="gauge-scale"><span>-100</span><span>-35</span><span>+35</span><span>+100</span></div>
  </div>`;
}

function heroSparkSVG(values) {
  const vals = (values || []).map((v) => (v === null || v === undefined ? null : Number(v)));
  const pts = vals.map((v, i) => ({ v, i })).filter((p) => p.v !== null && Number.isFinite(p.v));
  if (pts.length < 2) return '';
  const min = Math.min(...pts.map((p) => p.v));
  const max = Math.max(...pts.map((p) => p.v));
  const span = (max - min) || 1;
  const W = 600, H = 70, pad = 7;
  const n = vals.length;
  const xy = pts.map((p) => [(n > 1 ? (p.i / (n - 1)) * W : W / 2), H - pad - ((p.v - min) / span) * (H - pad * 2)]);
  const line = xy.map((p, idx) => `${idx ? 'L' : 'M'}${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(' ');
  const area = `${line} L${xy[xy.length - 1][0].toFixed(1)} ${H} L${xy[0][0].toFixed(1)} ${H} Z`;
  const rising = pts[pts.length - 1].v >= pts[0].v;
  const color = rising ? 'var(--up)' : 'var(--down)';
  return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="최근 ${pts.length}거래일 금 1g 가격 추이 (${fmtNum(min)}원 ~ ${fmtNum(max)}원)">
    <path d="${area}" fill="${color}" opacity="0.10"></path>
    <path d="${line}" fill="none" stroke="${color}" stroke-width="2.2" vector-effect="non-scaling-stroke" stroke-linejoin="round" stroke-linecap="round"></path>
  </svg>`;
}

function deskStepperHTML(t, compact = true) {
  const phases = t.phases || {};
  const pred = t.prediction;
  const oc = t.open_check;
  const tradesToday = t.trades_today ?? t.trades_today_total ?? 0;
  const g = state.guardPct || 1.5;
  const details = {
    premarket: phases.premarket === 'done' && pred
      ? `${pred.signal_label || ''} ${pred.composite_score !== undefined ? fmtSigned(pred.composite_score, 1) : ''}`
      : (t.date && !isTradingDate(t.date) ? '휴장일 — 자동 실행 없음' : '08:30 자동 실행'),
    open_check: openCheckDetail(oc, phases, g),
    trade: phases.trade === 'done' ? `${tradesToday}건 체결` : phases.trade === 'no_trade' ? '매매 없음 (관망)' : '하루 최대 1회',
    settle: phases.settle === 'done' ? '스냅샷 · 적중 정산' : '종가 자산 스냅샷',
  };
  const trig = t.step_triggers || {};
  for (const k of Object.keys(trig)) {
    if (trig[k] === 'catchup' && details[k]) details[k] = `${details[k]} · 소급 보정`;
  }
  return `<ol class="stepper" aria-label="오늘의 자동매매 4단계 타임라인">${stepperItems(t).map((s) => {
    const cls = `${s.st}${s.isCur ? ' current' : ''}${s.isPast ? ' missed' : ''}`;
    return `<li class="stp ${cls}" data-step-key="${s.key}" title="${esc(s.label)} — ${esc(s.desc)}">
      <div class="stp-top"><span class="stp-dot" aria-hidden="true"></span><span class="stp-time num">${s.time}</span></div>
      <div class="stp-name">${esc(STEP_NAMES[s.key] || s.short)}</div>
      <div class="stp-state">${esc(s.badge)}</div>
      <div class="stp-detail">${esc(details[s.key] || '')}</div>
    </li>`;
  }).join('')}</ol>`;
}

function heroAsOfText(p) {
  const isDate = p.price_as_of === undefined ? true : !!p.price_as_of_is_date;
  if (isDate) return `${fmtDateFull(p.price_as_of || p.as_of_date)} 종가 기준`;
  const t = fmtTimeHM(p.price_as_of);
  return `${t} KST · ${p.is_fallback ? '이론가 대체' : '실제 체결가'}`;
}

function renderDesk(d) {
  applyCalendarFromDash(d);
  const sig = d.signal; const f = d.forward; const p = d.price; const fee = d.fee;
  const chgCls = retCls(p.change_pct || 0);
  const sCls = sig ? ((sig.signal === 'strong_buy' || sig.signal === 'buy') ? 'up' : (sig.signal === 'sell' || sig.signal === 'strong_sell') ? 'down' : 'flat') : 'flat';
  const sTxtCls = sCls === 'flat' ? 'sig-hold' : sCls;

  // ---------------------------------------------------------------- 1. 히어로 시세 카드
  const isFallback = !!p.is_fallback;
  const krxPrice = (p.krx_price !== null && p.krx_price !== undefined) ? Number(p.krx_price) : null;
  const theoryPrice = (p.theoretical_price !== null && p.theoretical_price !== undefined) ? Number(p.theoretical_price) : null;
  const premiumPct = (p.premium_pct === null || p.premium_pct === undefined) ? null : Number(p.premium_pct);
  const premiumKrw = (p.premium_krw !== null && p.premium_krw !== undefined) ? Number(p.premium_krw) : ((krxPrice && theoryPrice) ? krxPrice - theoryPrice : null);
  const be = deskBreakEven(p, fee);
  const spark = Array.isArray(p.spark) ? p.spark : [];
  const sparkPts = spark.filter((v) => v !== null && v !== undefined && Number.isFinite(Number(v))).map(Number);
  const sparkTxt = sparkPts.length >= 2 ? `${fmtNum(Math.min(...sparkPts))} ~ ${fmtNum(Math.max(...sparkPts))}원` : '';
  const chgTxt = (p.change_krw === null || p.change_krw === undefined) ? '—' : `${arrow(p.change_pct || 0)} ${fmtNum(Math.abs(p.change_krw))}원`;
  const pctTxt = (p.change_pct === null || p.change_pct === undefined) ? '—' : fmtPct(p.change_pct, 2);
  const hero = `<section class="hero-card${isFallback ? ' is-fallback' : ''}" id="hero-card" aria-label="KRX 금 99.99% 1g 현재가">
    <div class="hero-top">
      <div class="hero-id">
        <span class="hero-eyebrow">KRX 금 99.99% 1g</span>
        <span class="hero-live${isFallback ? ' is-fallback' : ''}" id="hero-live-badge"><i class="dot" aria-hidden="true"></i>${isFallback ? '이론가 대체 표시' : '실제 체결가 · KRX'}</span>
      </div>
      <div class="hero-asof" id="hero-asof">${esc(heroAsOfText(p))}</div>
    </div>
    <div class="hero-main">
      <div class="hero-price-col">
        <div class="hero-price num"><span id="hero-price-num">${fmtNum(p.gold_krw)}</span><span class="unit">원</span><span class="per">/g</span></div>
        <div class="hero-change-row">
          <span id="hero-change" class="hero-change num ${chgCls}">${chgTxt}</span>
          <span id="hero-change-pct" class="hero-change-pct num ${chgCls}">${pctTxt}</span>
          <span class="hero-change-note">전일 종가 대비</span>
        </div>
      </div>
      <div class="hero-metrics">
        <div class="hm">
          <span class="hm-k">국제 이론가</span>
          <span class="hm-v num" id="hero-theory">${theoryPrice !== null ? `${fmtNum(theoryPrice)}원` : '—'}</span>
          <span class="hm-s">국제 금 × 환율 ÷ 31.1035</span>
        </div>
        <div class="hm">
          <span class="hm-k">국내 괴리율</span>
          <span class="hm-v num ${premiumPct === null ? '' : retCls(premiumPct)}" id="hero-premium">${premiumPct === null ? '—' : fmtPct(premiumPct, 2)}</span>
          <span class="hm-s" id="hero-premium-krw">${premiumKrw === null ? (isFallback ? 'KRX 시세 조회 불가' : '—') : `${fmtSigned(premiumKrw)}원 · 이론가 대비`}</span>
        </div>
        <div class="hm">
          <span class="hm-k">본전 기준가</span>
          <span class="hm-v num" id="hero-be-num">${be ? `${fmtNum(be.price)}원` : '—'}</span>
          <span class="hm-s" id="hero-be-pct">${be ? `${be.risePct >= 0 ? '+' : ''}${Number(be.risePct).toFixed(2)}% · 수수료+슬리피지` : '—'}</span>
        </div>
      </div>
    </div>
    <div class="hero-spark">
      <div class="hero-spark-head"><span>최근 ${sparkPts.length}거래일 추이${isFallback ? ' · 이론가 기준' : ' · KRX 실제 종가'}</span><span class="num" id="hero-spark-range">${esc(sparkTxt)}</span></div>
      ${heroSparkSVG(spark) || '<div class="spark-empty">추이 데이터가 쌓이면 여기에 표시됩니다.</div>'}
    </div>
  </section>`;

  // ---------------------------------------------------------------- 2. 자동매매 판단 & 오늘 일정
  const todayObj = { prediction: f.today.prediction, open_check: f.today.open_check, trades_today: f.today.trades_today, snapshot_today: f.snapshot_today, phases: f.today.phases, date: f.today.date, step_triggers: f.today.step_triggers || {} };
  const judgeHeadMeta = sig
    ? (sig.confirmed ? `장전 확정 ${fmtTimeHM(sig.generated_at)}` : `참고 신호 · ${fmtTimeHM(sig.generated_at)} 갱신`)
    : '신호 대기';
  // ---------------------------------------------------------------- 2a. 판단 카드 하단 — 핵심 지표 5종 + 오늘의 판단 근거(요약)
  //  (v2.0.2: 아코디언에 숨겨 두었던 지표·근거를 카드 안으로 올려 좌·우 카드 높이를 맞추고 빈 여백을 없엔다)
  const IND_SHORT = { gold: '국제 금', usdkrw: '원/달러', dxy: '달러인덱스', us10y: '미 10년물', vix: 'VIX' };
  const indTiles = (d.indicators || []).map((x) => {
    const cls = retCls(x.change_pct || 0);
    const val = x.id === 'us10y' ? Number(x.value).toFixed(3)
      : (x.id === 'gold' || x.id === 'usdkrw') ? Number(x.value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
        : Number(x.value).toFixed(2);
    const chg = x.id === 'us10y'
      ? (x.change_bp === null || x.change_bp === undefined ? '—' : `${Number(x.change_bp) > 0 ? '+' : ''}${Number(x.change_bp).toFixed(1)}bp`)
      : fmtPct(x.change_pct, 2);
    return `<div class="jm-ind" title="${esc(`${x.name}${x.unit ? ` (${x.unit})` : ''} · ${fmtDateFull(x.date)}`)}">
      <span class="jm-ind-k">${esc(IND_SHORT[x.id] || x.name)}</span>
      <span class="jm-ind-v num">${esc(val)}</span>
      <span class="jm-ind-c num ${cls}">${arrow(x.change_pct || 0)} ${esc(chg)}</span>
    </div>`;
  }).join('');
  const summaryLine = sig ? ((sig.reasons && sig.reasons[2]) || signalShortReason(sig)) : '';
  const judgeReasons = (sig && Array.isArray(sig.reasons) ? sig.reasons : []).filter((r) => r && String(r).trim());
  const extraReasons = judgeReasons.map((r, i) => ({ r, i })).filter((x) => x.r !== summaryLine).slice(0, 2);
  const reasonRows = extraReasons.map(({ r, i }) => `<div class="jm-reason" title="${esc(r)}"><span class="jm-reason-no" aria-hidden="true">${i + 1}</span><span class="jm-reason-tx">${esc(r)}</span></div>`).join('');
  const judgeExtras = (indTiles || reasonRows) ? `<div class="judge-extras">
      ${indTiles ? `<div class="jm-block"><div class="jm-label">핵심 지표 <span class="sub-note">· ${esc(fmtDateFull(p.as_of_date))} 종가 기준</span></div><div class="jm-inds">${indTiles}</div></div>` : ''}
      ${reasonRows ? `<div class="jm-block"><div class="jm-label">오늘의 판단 근거 <span class="sub-note">· ${sig ? (sig.confirmed ? `장전 확정 ${fmtTimeHM(sig.generated_at)}` : '장전 확정 전 · 참고') : '대기'}</span></div><div class="jm-reasons">${reasonRows}</div></div>` : ''}
    </div>` : '';

  const judge = `<section class="card judge-card" aria-labelledby="judge-title">
    <div class="card-head">
      <h2 class="card-title" id="judge-title">자동매매 판단 <span class="title-sub">· 오늘의 신호</span></h2>
      <span class="card-meta">${esc(judgeHeadMeta)}</span>
    </div>
    ${sig ? `
      <div class="gauge-wrap">${gaugeHTML(sig.composite_score)}</div>
      <div class="judge-line">
        <span class="judge-signal ${sTxtCls}">${esc(sig.signal_label)}</span>
        <span class="judge-score num ${sTxtCls}">${fmtSigned(sig.composite_score, 1)}점</span>
        <span class="judge-reason">${esc(signalShortReason(sig))}${sig.confirmed ? '' : ' · 참고'}</span>
      </div>
      <p class="judge-summary">${esc((sig.reasons && sig.reasons[2]) || signalShortReason(sig))}</p>` : `
      <p class="judge-summary">아직 오늘의 신호가 없습니다. 장전 예측(${esc(nextPredLabel())})이 확정되면 여기에 표시됩니다.</p>`}
    ${judgeExtras}
    ${deskStepperHTML(todayObj)}
    <div class="countdown"></div>
  </section>`;

  // ---------------------------------------------------------------- 3. 전략 봇 & 안전장치 보드
  const bots = Array.isArray(d.bots) ? d.bots : [];
  const riskBots = (d.risk_summary && d.risk_summary.bots) || [];
  const rules = d.risk_rules || {};
  const BADGE_SHORT = { '핵심 추천': '핵심', '공격형': '공격형', '분할형': '분할형', '기준선': '기준선' };
  const bbRows = bots.map((b) => {
    const rc = retCls(b.cum_return_pct);
    let stCls = '';
    let stTxt = '정상';
    if (b.strategy_id === 'buy_hold') { stCls = 'is-base'; stTxt = '기준선'; }
    else if (b.status === 'PAUSED') { stCls = 'is-paused'; stTxt = '정지'; }
    else if (b.status === 'COOLDOWN') { stCls = 'is-cooldown'; stTxt = `쿨다운 ${b.cooldown_days_left}일`; }
    else if (b.status === 'DEFENSIVE') { stCls = 'is-defensive'; stTxt = '방어'; }
    else if (b.fee_brake) { stCls = 'is-cooldown'; stTxt = '보수'; }
    // v2.0.2: "핵심 추천 · 보유 0g · 거래 0건"처럼 길어 잘리지 않도록 "핵심 · 0g · 0건" 형식으로 통일
    const subParts = [BADGE_SHORT[b.badge] || b.badge || '기준선', `${fmtNum(b.grams)}g`, `${b.trade_count}건`];
    const subTitle = `${b.badge || ''} · 보유 ${fmtNum(b.grams)}g · 거래 ${b.trade_count}건`;
    return `<div class="bb-row">
      <div class="bb-name"><b>${esc(b.name)}</b><span class="bb-sub" title="${esc(subTitle)}">${esc(subParts.join(' · '))}</span></div>
      <div class="bb-equity num">${fmtNum(b.equity)}원</div>
      <div class="bb-ret num ${rc}">${fmtPct(b.cum_return_pct, 2)}</div>
      <div class="bb-status ${stCls}"><i class="dot" aria-hidden="true"></i>${esc(stTxt)}</div>
    </div>`;
  }).join('');
  const pausedBots = riskBots.filter((b) => b.status === 'PAUSED');
  const cooldownBots = riskBots.filter((b) => b.status === 'COOLDOWN');
  const defensiveBots = riskBots.filter((b) => b.status === 'DEFENSIVE');
  const feeBrakeBots = riskBots.filter((b) => b.fee_brake);
  const minCircuit = riskBots.length ? Math.min(...riskBots.map((b) => Number(b.to_circuit_loss_pp))) : null;
  const minMdd = riskBots.length ? Math.min(...riskBots.map((b) => Number(b.to_circuit_mdd_pp))) : null;
  const minDef = riskBots.length ? Math.min(...riskBots.map((b) => Number(b.to_defensive_pp))) : null;
  const pct1 = (v) => (v === null || v === undefined || !Number.isFinite(v) ? '—' : `${v > 0 ? '+' : ''}${v.toFixed(2)}%p`);
  const sbCircuitState = pausedBots.length ? `정지 ${pausedBots.length}` : (minCircuit !== null ? `여유 ${pct1(minCircuit)}` : '정상');
  const sbDefState = defensiveBots.length ? `방어 ${defensiveBots.length}` : (minDef !== null ? `여유 ${pct1(minDef)}` : '정상');
  const sbCoolState = cooldownBots.length ? `쿨다운 ${cooldownBots.length}` : '정상';
  const sbFeeState = feeBrakeBots.length ? `보수 ${feeBrakeBots.length}` : '정상';
  const botsPanel = `<section class="card bots-card" aria-labelledby="bots-title">
    <div class="card-head">
      <h2 class="card-title" id="bots-title">전략 봇 <span class="title-sub">· 안전장치</span></h2>
      <span class="card-meta">${esc(f.day_label || `D+${f.trading_days_completed}`)} · 시드 각 ${fmtNum(displaySeedOf(d))}원</span>
    </div>
    <div class="bot-board">
      <div class="bb-head"><span>전략</span><span class="r">현재 자산</span><span class="r">수익률</span><span class="r">상태</span></div>
      ${bbRows || '<div class="desk-empty">자동매매 봇 계좌 정보가 없습니다.</div>'}
    </div>
    <div class="safety-board">
      <div class="sb-head">3중 안전장치</div>
      <div class="sb-row"><span class="sb-k">서킷브레이커</span><span class="sb-v">총손실 -${esc(rules.circuit_loss_pct ?? 5)}% · MDD -${esc(rules.circuit_mdd_pct ?? 7)}% 도달 시 자동 정지</span><span class="sb-state${pausedBots.length ? ' is-danger' : ''}">${esc(sbCircuitState)}</span></div>
      <div class="sb-row"><span class="sb-k">방어 모드</span><span class="sb-v">-${esc(rules.defensive_loss_pct ?? 3)}% 도달 시 1회 매수 ${esc(rules.defensive_size_cut_pct ?? 50)}% 축소</span><span class="sb-state${defensiveBots.length ? ' is-warn' : ''}">${esc(sbDefState)}</span></div>
      <div class="sb-row"><span class="sb-k">손절 쿨다운</span><span class="sb-v">${esc(rules.max_consecutive_stops ?? 2)}회 연속 손절 → ${esc(rules.cooldown_days ?? 3)}거래일 신규 매수 금지</span><span class="sb-state${cooldownBots.length ? ' is-warn' : ''}">${esc(sbCoolState)}</span></div>
      <div class="sb-row"><span class="sb-k">수수료 브레이크</span><span class="sb-v">최근 ${esc(rules.fee_window_days ?? 20)}거래일 수수료가 시드의 ${esc(rules.fee_brake_pct ?? 1.5)}% 초과 시 보수 모드</span><span class="sb-state${feeBrakeBots.length ? ' is-warn' : ''}">${esc(sbFeeState)}</span></div>
    </div>
    <button class="text-link" data-goto="forward" type="button">자동매매 현황 · 리스크 설정 →</button>
  </section>`;

  // ---------------------------------------------------------------- 4a. 최근 자동매매
  const deskHist = buildDeskHistory(d);
  const deskRows = deskHist.slice(0, 5).map((e) => {
    const hasTrade = e.kind === 'buy' || e.kind === 'sell';
    if (hasTrade) {
      return `<div class="dt-line">
        <span class="dt-kind ${e.kind}">${esc(e.kind_label)}</span>
        <span class="dt-main"><b>${esc(e.strategy_name)}</b> ${fmtNum(e.grams)}g</span>
        <span class="dt-price num">${fmtNum(e.fill_price)}원</span>
        <span class="dt-date num">${esc(fmtDate(e.date))}</span>
      </div>`;
    }
    return `<div class="dt-line">
      <span class="dt-kind ${e.kind}">${esc(e.kind_label)}</span>
      <span class="dt-main"><span class="dt-reason">${esc(e.short_reason || e.reason)}</span></span>
      <span class="dt-date num">${esc(fmtDate(e.date))}</span>
    </div>`;
  }).join('');
  const deskSummary = deskHist.length <= 2 ? (() => {
    const scoreVal = sig ? `${sig.signal_label || formatReasonKo(sig.signal, '관망')} ${fmtSigned(sig.composite_score, 1)}점` : '신호 대기';
    const em = sig && sig.expected_move_pct !== undefined && sig.expected_move_pct !== null ? Number(sig.expected_move_pct) : null;
    const fr = sig && sig.friction_pct !== undefined && sig.friction_pct !== null ? Number(sig.friction_pct)
      : (fee && fee.friction_pct !== undefined ? Number(fee.friction_pct) : null);
    const pass = !!(sig && Number(sig.passes_friction) === 1);
    const moveVal = (em !== null && fr !== null && Number.isFinite(em) && Number.isFinite(fr))
      ? `<b>${em.toFixed(2)}%</b> <span class="sub">vs 왕복 마찰비용 ${fr.toFixed(2)}%</span> · <b>${pass ? '여유' : '미달'}</b>`
      : '—';
    return `<div class="desk-summary" aria-label="오늘의 판단 요약">
      <div class="ds-head">오늘의 판단 요약</div>
      <div class="ds-row"><span class="ds-k">복합 점수</span><span class="ds-v num">${esc(scoreVal)}</span></div>
      <div class="ds-row"><span class="ds-k">기대 변동폭</span><span class="ds-v num">${moveVal}</span></div>
      <div class="ds-row"><span class="ds-k">다음 체결 예정</span><span class="ds-v num" data-next-trade>${esc(nextTradeText())}</span></div>
    </div>`;
  })() : '';
  const tradesPanel = `<section class="card trades-card" aria-labelledby="trades-title">
    <div class="card-head">
      <h2 class="card-title" id="trades-title">최근 자동매매</h2>
      <button class="text-link" data-goto-history="forward" type="button">전체 이력 →</button>
    </div>
    ${deskRows ? `<div class="desk-lines">${deskRows}</div>` : `<div class="desk-empty">${esc(HIST_EMPTY)}</div>`}
    ${deskSummary}
  </section>`;

  // ---------------------------------------------------------------- 4b. 금 뉴스
  const newsItems = ((d.news_preview && d.news_preview.items) || []).slice(0, 3).map((n) => {
    const sent = n.sentiment_label || '중립';
    const ko = newsTitleKo(n);
    const orig = String(n.title || '');
    const main = ko || orig;
    return `<a class="nl-line" href="${esc(safeUrl(n.link))}" target="_blank" rel="noopener noreferrer">
      <div class="nl-meta">${sentBadgeHTML(sent, n.sentiment_score, { compact: true })}<span>${esc(n.source || '')}</span><span class="num">${esc(fmtDate(n.published_at))}</span></div>
      <div class="nl-title" lang="${ko ? 'ko' : newsTitleLang(n, orig)}">${esc(main)}</div>
      ${ko && orig && orig !== ko ? `<div class="nl-orig" lang="${esc(n.lang || 'en')}">원제: ${esc(orig)}</div>` : ''}
    </a>`;
  }).join('');
  const newsPanel = `<section class="card news-card" aria-labelledby="news-title">
    <div class="card-head">
      <h2 class="card-title" id="news-title">금 뉴스 <span class="title-sub">· 감성 태그</span></h2>
      <button class="text-link" data-goto="news" type="button">전체 보기 →</button>
    </div>
    ${newsItems ? `<div class="desk-lines">${newsItems}</div>` : '<div class="desk-empty">수집된 뉴스가 없습니다.</div>'}
  </section>`;

  // ---------------------------------------------------------------- 5. 하단 아코디언 — 지표·근거는 카드로 올렸으므로 수수료·본전·시세 안내만 남긴다
  const extraFold = `<details class="card fold-card" id="desk-fold">
    <summary><span>수수료 · 본전 · 시세 안내</span></summary>
    <div class="fold-body">
      <div><div class="fold-sub">수수료 · 본전 <span class="sub-note">· 실제 체결가 기준</span></div><div class="fold-note">${esc(fee.break_even_text || fee.break_even_fee_text || '')}<br>${esc(fee.tax_note || '')} · ${esc(fee.unit_note || '')}</div></div>
      <div><div class="fold-sub">시세 안내</div><div class="fold-note">${isFallback ? 'KRX 시세를 불러오지 못해 이론 환산가로 대체 표시 중입니다.' : 'KRX 금시장 금 99.99% 1g 실제 체결가 기준입니다.'}${p.usd_oz !== null && p.usd_oz !== undefined && p.usdkrw !== null && p.usdkrw !== undefined ? ` 국제 금 $${Number(p.usd_oz).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}/oz × 원/달러 ${Number(p.usdkrw).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ÷ 31.1035로 이론가를 환산합니다.` : ''}</div></div>
    </div>
  </details>`;

  return `<section class="page desk-page">
    ${hero}
    <div class="desk-grid">
      ${judge}
      ${botsPanel}
      ${tradesPanel}
      ${newsPanel}
    </div>
    ${extraFold}
  </section>`;
}

function applyCalendarFromDash(d) {
  if (d?.calendar?.holidays) state.holidays = d.calendar.holidays;
  if (d?.settings?.open_check_gap_pct !== undefined) state.guardPct = Number(d.settings.open_check_gap_pct) || 1.5;
  else if (d?.calendar?.guard_pct !== undefined) state.guardPct = Number(d.calendar.guard_pct) || 1.5;
}

// ---------------------------------------------------------------------------
// 실시간 시세 오버레이 (/api/quote) — KRX 실제 체결가를 데스크 히어로 카드에 덧씌운다
// ---------------------------------------------------------------------------
const liveQuote = { timer: null, last: null, at: 0, inflight: false };
function isLiveWindow(now = new Date()) {
  const p = kstPartsOf(now);
  if (p.dow === 0 || p.dow === 6) return false;
  if (holidayName(`${p.y}-${pad2(p.m)}-${pad2(p.d)}`)) return false;
  const mins = p.hh * 60 + p.mm;
  return mins >= 8 * 60 + 5 && mins <= 15 * 60 + 50;
}
async function fetchLiveQuote(maxAgeMs = 0) {
  if (maxAgeMs > 0 && liveQuote.last && (Date.now() - liveQuote.at) < maxAgeMs) {
    if (liveQuote.last.ok && state.tab === 'desk') applyLiveQuoteToDesk(liveQuote.last);
    return liveQuote.last;
  }
  if (liveQuote.inflight) return liveQuote.last;
  liveQuote.inflight = true;
  try {
    const q = await api('/api/quote', { timeoutMs: 9000 });
    liveQuote.last = q;
    liveQuote.at = Date.now();
    if (q && q.ok) {
      if (state.tab === 'desk') applyLiveQuoteToDesk(q);
    }
    return q;
  } catch (e) {
    return null;
  } finally {
    liveQuote.inflight = false;
  }
}
function updateDeskHeroDom() {
  const d = state.dash; if (!d) return;
  const p = d.price; const fee = d.fee;
  const $id = (id) => document.getElementById(id);
  const chgCls = retCls(p.change_pct || 0);
  const setTxt = (id, txt, cls) => { const el = $id(id); if (!el) return; el.textContent = txt; if (cls) el.className = cls; };
  setTxt('hero-price-num', fmtNum(p.gold_krw));
  const chg = (p.change_krw === null || p.change_krw === undefined) ? '—' : `${arrow(p.change_pct || 0)} ${fmtNum(Math.abs(p.change_krw))}원`;
  setTxt('hero-change', chg, `hero-change num ${chgCls}`);
  setTxt('hero-change-pct', (p.change_pct === null || p.change_pct === undefined) ? '—' : fmtPct(p.change_pct, 2), `hero-change-pct num ${chgCls}`);
  const fb = !!p.is_fallback;
  const badge = $id('hero-live-badge');
  if (badge) { badge.className = `hero-live${fb ? ' is-fallback' : ''}`; badge.innerHTML = `<i class="dot" aria-hidden="true"></i>${fb ? '이론가 대체 표시' : '실제 체결가 · KRX'}`; }
  const card = $id('hero-card'); if (card) card.classList.toggle('is-fallback', fb);
  setTxt('hero-asof', heroAsOfText(p));
  setTxt('hero-theory', p.theoretical_price !== null && p.theoretical_price !== undefined ? `${fmtNum(p.theoretical_price)}원` : '—');
  const premPct = (p.premium_pct === null || p.premium_pct === undefined) ? null : Number(p.premium_pct);
  setTxt('hero-premium', premPct === null ? '—' : fmtPct(premPct, 2), `hm-v num ${premPct === null ? '' : retCls(premPct)}`);
  const premKrw = (p.premium_krw !== null && p.premium_krw !== undefined) ? Number(p.premium_krw) : null;
  setTxt('hero-premium-krw', premKrw === null ? (fb ? 'KRX 시세 조회 불가' : '—') : `${fmtSigned(premKrw)}원 · 이론가 대비`);
  const be = deskBreakEven(p, fee);
  setTxt('hero-be-num', be ? `${fmtNum(be.price)}원` : '—');
  setTxt('hero-be-pct', be ? `${be.risePct >= 0 ? '+' : ''}${Number(be.risePct).toFixed(2)}% · 수수료+슬리피지` : '—');
}
function applyLiveQuoteToDesk(q) {
  if (!q || !q.ok || !q.price || state.tab !== 'desk' || !state.dash) return;
  const p = state.dash.price;
  p.gold_krw = Number(q.price);
  if (q.krx_price !== null && q.krx_price !== undefined) { p.krx_price = Number(q.krx_price); p.krx_actual = Number(q.krx_price); } else { p.krx_price = null; p.krx_actual = null; }
  if (q.theoretical_price !== null && q.theoretical_price !== undefined) p.theoretical_price = Number(q.theoretical_price);
  p.premium_pct = q.premium_pct === undefined ? null : q.premium_pct;
  p.premium_krw = q.premium_krw === undefined ? null : q.premium_krw;
  p.is_fallback = !!q.is_fallback;
  p.price_kind = q.price_kind || (q.is_fallback ? 'theoretical' : 'krx');
  if (q.source_label) p.source_label = q.source_label;
  p.price_as_of = q.fetched_at || new Date().toISOString();
  p.price_as_of_is_date = false;
  // 장중 실시간(OPEN/CLOSE)이면 전일 종가 = 최신 일봉 종가(last_close_krw), 장전 스냅샷(PREOPEN)이면 직전 일봉(prev_gold_krw) 기준.
  const qStatus = String(q.krx_status || '').toUpperCase();
  const base = (qStatus === 'OPEN' || qStatus === 'CLOSE' || qStatus === 'POSTCLOSE') && p.last_close_krw ? Number(p.last_close_krw) : Number(p.prev_gold_krw);
  if (base > 0) {
    p.change_krw = p.gold_krw - base;
    p.change_pct = Math.round((p.gold_krw / base - 1) * 10000) / 100;
  }
  updateDeskHeroDom();
  try { window.__gsdLiveQuoteAt = Date.now(); } catch (e) { /* ignore */ }
}
function mergeLiveQuoteIntoPortfolio(data, q) {
  if (!data || !data.price || !q || !q.ok || !q.price) return data;
  const ref = Number(q.price);
  if (!Number.isFinite(ref) || ref <= 0 || ref === Number(data.price.ref)) return data;
  data.price.ref = ref;
  data.price.krx_price = q.krx_price === undefined ? null : q.krx_price;
  data.price.theoretical_price = q.theoretical_price === undefined ? null : q.theoretical_price;
  data.price.premium_pct = q.premium_pct === undefined ? null : q.premium_pct;
  data.price.is_fallback = !!q.is_fallback;
  data.price.price_kind = q.price_kind || (q.is_fallback ? 'theoretical' : 'krx');
  if (q.source_label) data.price.source_label = q.source_label;
  // 실시간 시세로 기준가를 갱신하면 배지도 '실시간 · KRX'로 바뀌도록 source_kind 를 맞춘다.
  data.price.source_kind = /실시간/.test(String(q.source_label || '')) ? 'intraday' : (data.price.source_kind || 'premarket');
  data.price.price_as_of = q.fetched_at || null;
  data.price.price_as_of_is_date = false;
  // v2.2.4 — 실시간 시세 병합 시 전일 종가 대비 등락도 데스크(applyLiveQuoteToDesk)와 같은 규칙으로 다시 계산한다.
  //  장중·장마감(OPEN/CLOSE/POSTCLOSE) 실시간 시세는 최신 일봉 종가(last_close_krw), 장전 스냅샷은 직전 일봉 종가(prev_close) 기준.
  const qStatusChg = String(q.krx_status || '').toUpperCase();
  const livePrevBase = ((qStatusChg === 'OPEN' || qStatusChg === 'CLOSE' || qStatusChg === 'POSTCLOSE') && data.price.last_close_krw)
    ? Number(data.price.last_close_krw)
    : Number(data.price.prev_close);
  if (Number.isFinite(livePrevBase) && livePrevBase > 0) {
    data.price.prev_close = livePrevBase;
    data.price.change_krw = ref - livePrevBase;
    data.price.change_pct = Math.round((ref / livePrevBase - 1) * 10000) / 100;
  }
  try {
    const be = E.roundTripBreakEven(ref, data.settings);
    if (be) {
      data.fees.break_even_price = be.break_even_ref;
      data.fees.break_even_rise_pct = be.rise_pct;
      data.fees.break_even_buy_fill = be.buy_fill;
      data.fees.break_even_cost_1g = be.cost_1g;
      data.fees.break_even_text = E.breakEvenText(be, data.settings);
    }
    // 계좌 평가액·손익·손익분기도 같은 실시간 기준가로 다시 계산해 요약 카드와 주문 미리보기를 일치시킨다.
    const acct = data.account;
    if (acct) {
      const grams = Number(acct.grams) || 0;
      const avg = Number(acct.avg_cost) || 0;
      const cash = Number(acct.cash_krw) || 0;
      const seed = Number(acct.seed_krw) || 0;
      const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;
      acct.market_value = grams * ref;
      acct.equity = cash + acct.market_value;
      acct.total_pnl = acct.equity - seed;
      acct.return_pct = seed ? round2((acct.total_pnl / seed) * 100) : 0;
      acct.unrealized_pnl = grams > 0 ? Math.round(acct.market_value - avg * grams) : 0;
      acct.unrealized_pnl_pct = grams > 0 && avg > 0 ? round2((ref / avg - 1) * 100) : 0;
      if (acct.break_even_basis === 'holdings' && avg > 0) {
        const holdRef = E.breakEvenSellRef(avg, data.settings);
        if (holdRef) {
          acct.break_even_price = holdRef;
          acct.break_even_rise_pct = round2((holdRef / ref - 1) * 100);
          acct.break_even_fee_only_price = E.ceilTick(avg / (1 - 0.0022));
        }
      } else if (be) {
        acct.break_even_price = be.break_even_ref;
        acct.break_even_rise_pct = be.rise_pct;
      }
    }
  } catch (e) { /* ignore */ }
  return data;
}
// v2.2.1 — 수동매매 POST 응답 반영: 응답이 실시간 시세(ref_live=true)면 그 기준가를 그대로 유지하고(스냅샷으로 되돌리지 않음),
// 서버가 실시간 조회에 실패해 폴백 스냅샷(ref_live=false)으로 내려온 경우에만 /api/quote 를 다시 조회해 실시간 기준가를 덧씌운다.
async function adoptPortfolioPost(res) {
  let out = res;
  if (res && res.price && res.ref_live !== true) {
    const q = await fetchLiveQuote().catch(() => null);
    out = mergeLiveQuoteIntoPortfolio(res, q);
  }
  state.portfolio = out;
  return out;
}
function startLiveQuote() {
  clearInterval(liveQuote.timer);
  liveQuote.timer = setInterval(() => {
    if (document.visibilityState !== 'visible') return;
    if (state.tab !== 'desk') return;
    if (!isLiveWindow()) return;
    fetchLiveQuote();
  }, 30000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.tab === 'desk' && isLiveWindow()) fetchLiveQuote();
  });
}

// ---------------------------------------------------------------------------
// 자동매매 현황 (구 포워드 리더보드)
// ---------------------------------------------------------------------------
function forwardBotCardHTML(a, rank) {
  const managed = a.risk_managed;
  const myPaused = Number(a.my_paused) === 1;
  const rc = retCls(a.cum_return_pct);
  const stKey = a.paused ? 'PAUSED' : a.cooldown_days_left > 0 ? 'COOLDOWN' : a.defensive ? 'DEFENSIVE' : 'NORMAL';
  const statusBadge = managed
    ? statusHTML(STATUS_BADGE[stKey], a.paused ? '자동매매 정지' : a.cooldown_days_left > 0 ? `쿨다운 ${a.cooldown_days_left}일` : a.defensive ? '방어 모드' : '정상 가동')
    : statusHTML('st-muted', '기준선 · 리스크 제외');
  let statusDetail = '';
  if (managed) {
    if (a.paused) statusDetail = a.pause_reason || '자동매매 정지';
    else if (a.cooldown_days_left > 0) statusDetail = `신규 매수 금지 · 잔여 ${a.cooldown_days_left}거래일`;
    else if (a.defensive) statusDetail = '1회 매수 비중 50% 축소';
    else if (a.fee_brake) statusDetail = '보수 모드 · 확신도 임계 상향';
    else statusDetail = '안전장치 여유 있음';
  }
  const botMeta = [
    `보유 ${fmtNum(a.grams)}g`,
    ...(a.grams > 0 ? [`평단 ${fmtNum(a.avg_cost)}원`] : []),
    `거래 ${a.trade_count}건`,
    `수수료 ${fmtNum(a.total_fees_krw)}원`,
    `승률 ${a.win_rate_pct === null ? '—' : `${a.win_rate_pct}%`}`,
    `최대낙폭 ${fmtMdd(a.mdd_pct)}`,
    `Alpha <span class="${retCls(a.alpha_pct || 0)}">${fmtSigned(a.alpha_pct, 2)}%p</span>`,
  ].map((x) => `<span class="bm">${x}</span>`).join('');
  return `<article class="bot-row ${rank === 0 ? 'is-top' : ''}">
    <div class="bot-row-top">
      <span class="bot-name">${esc(a.name)}</span>
      ${a.badge ? `<span class="bot-tag ${a.badge === '핵심 추천' ? 'is-gold' : ''}">${esc(a.badge)}</span>` : ''}
      ${statusBadge}
      ${myPaused ? statusHTML('st-paused', '내 일시정지') : ''}
    </div>
    <div class="bot-row-mid">
      <div class="bot-equity num">${fmtNum(a.equity)}<span class="won">원</span></div>
      <span class="ret-pill ${rc} num">${arrow(a.cum_return_pct)} ${fmtPct(a.cum_return_pct, 2)}</span>
    </div>
    <div class="bot-meta num">${botMeta}</div>
    <div class="bot-status-line">${managed ? `${a.paused ? '' : `<span class="${a.fee_brake ? 'gold-txt' : 'muted'}">${a.fee_brake ? '보수 모드' : '수수료 브레이크 미발동'}</span><span class="muted">·</span>`}<span>${esc(statusDetail)}</span>` : '<span class="muted">가만히 보유만 하는 기준선</span>'}</div>
    ${a.paused ? `<div class="bot-pause"><span>${esc(a.pause_code ? formatReasonKo(a.pause_code, '자동매매 정지') : '자동매매 정지')} · ${esc(fmtDateTime(a.paused_at))}</span><span>${esc(a.pause_reason || '')}</span></div>` : ''}
    ${myPaused ? `<div class="bot-pause bot-pause-mine"><span>내 일시정지 · ${esc(fmtDateTime(a.my_paused_at))}</span><span>${esc(a.my_custom_note || '내 계정 상태')}</span><button class="btn btn-sm btn-primary" data-risk-resume="${esc(a.strategy_id)}" type="button">재개하기</button></div>` : ''}
  </article>`;
}

function headroomHTML(label, pp, limit) {
  const danger = pp <= 0.01;
  const warn = pp <= Math.max(0.5, limit * 0.3);
  const pct = Math.max(0, Math.min(100, (pp / (limit || 1)) * 100));
  const cls = danger ? 'danger' : warn ? 'warn' : '';
  return `<div class="headroom-cell"><span class="num small ${danger ? 'up' : ''}">${pp > 0 ? `+${pp.toFixed(2)}` : `${pp.toFixed(2)}`}%p</span><div class="headroom-bar ${cls}"><i style="width:${pct.toFixed(1)}%"></i></div><span class="xsmall faint">${esc(label)} -${limit}%까지</span></div>`;
}

// 모바일 리스크 카드용 프로그레스바 행(≤640px) — 라벨 · 남은 %p · 바 · 기준 한 줄
function headroomCardRow(label, pp, limit, hint) {
  const danger = pp <= 0.01;
  const warn = pp <= Math.max(0.5, limit * 0.3);
  const pct = Math.max(0, Math.min(100, (pp / (limit || 1)) * 100));
  const cls = danger ? 'danger' : warn ? 'warn' : '';
  const val = `${pp > 0 ? '+' : ''}${Number(pp).toFixed(2)}%p`;
  return `<div class="rc-hr">
    <div class="rc-hr-top"><span class="rc-hr-label">${esc(label)}</span><span class="num rc-hr-val ${danger ? 'up' : ''}">${val}</span></div>
    <div class="headroom-bar ${cls}"><i style="width:${pct.toFixed(1)}%"></i></div>
    <div class="rc-hr-sub faint">${esc(hint)}</div>
  </div>`;
}

function riskPanelHTML(risk) {
  const r = risk.rules;
  const states = risk.states || [];
  const pausedCount = states.filter((s) => Number(s.my_paused) === 1).length;
  const rows = states.map((s) => {
    const st = s.status;
    const stHtml = statusHTML(STATUS_BADGE[st] || 'st-muted', `${s.statusLabel}${st === 'COOLDOWN' ? ` ${s.cooldown_days_left}일` : ''}`);
    const feePct = Math.min(100, s.fee_brake_ratio_pct || 0);
    const feeCls = s.fee_brake ? 'danger' : feePct > 70 ? 'warn' : '';
    return `<tr>
      <td><b>${esc(s.name)}</b>${s.fee_brake ? ' <span class="gold-txt xsmall">· 보수</span>' : ''}<div class="sub">${esc(s.statusDetail || '')}</div>${Number(s.my_paused) === 1 ? `<div class="sub my-paused-note">내 일시정지 · ${esc(fmtDateTime(s.my_paused_at))}</div>` : ''}</td>
      <td>${stHtml}</td>
      <td class="r num ${retCls(s.cum_return_pct)}">${fmtPct(s.cum_return_pct, 2)}<div class="sub">${fmtNum(s.equity)}원</div></td>
      <td>${headroomHTML('총 손실 정지선', s.to_circuit_loss_pp, r.circuit_loss_pct)}</td>
      <td>${headroomHTML('고점 대비 MDD', s.to_circuit_mdd_pp, r.circuit_mdd_pct)}</td>
      <td>${headroomHTML('방어 모드', s.to_defensive_pp, r.defensive_loss_pct)}</td>
      <td><div class="headroom-cell">
        <span class="num small ${s.fee_brake ? 'up' : ''}">${fmtNum(s.fees_last_window)} / ${fmtNum(s.fee_threshold)}원</span>
        <div class="headroom-bar ${feeCls}"><i style="width:${feePct.toFixed(1)}%"></i></div>
        <span class="xsmall faint">최근 ${r.fee_window_days}거래일 · 시드의 ${r.fee_brake_pct}%</span>
      </div></td>
      <td class="nowrap">
        ${Number(s.my_paused) === 1
          ? `<button class="btn btn-sm btn-primary" data-risk-resume="${esc(s.strategy_id)}" type="button">재개하기</button>`
          : `<button class="btn btn-sm btn-danger-ghost" data-risk-pause="${esc(s.strategy_id)}" type="button">일시정지</button>`}
      </td>
    </tr>`;
  }).join('');

  const events = (risk.events || []).slice(0, 8).map((e) => `<div class="event-row">
      <span class="event-time">${esc(fmtDateTime(e.event_at))}</span>
      <span class="event-code">${esc(formatReasonKo(e.code || e.event_type || '', '리스크 이벤트'))}</span>
      <span class="event-msg">${esc((e.strategy_id === 'ALL' ? '[전체] ' : '') + (e.message || ''))}</span>
    </div>`).join('') || '<div class="tbl-empty">아직 발동 이력이 없습니다.</div>';

  // 모바일(≤640px) 카드형 — 가로 스크롤 표 대신 봇명·상태·누적 손익·정지선 프로그레스바
  const cards = states.map((s) => {
    const st = s.status;
    const stHtml = statusHTML(STATUS_BADGE[st] || 'st-muted', `${s.statusLabel}${st === 'COOLDOWN' ? ` ${s.cooldown_days_left}일` : ''}`);
    const feePct = Math.min(100, s.fee_brake_ratio_pct || 0);
    const feeCls = s.fee_brake ? 'danger' : feePct > 70 ? 'warn' : '';
    const btn = Number(s.my_paused) === 1
      ? `<button class="btn btn-sm btn-primary" data-risk-resume="${esc(s.strategy_id)}" type="button">재개하기</button>`
      : `<button class="btn btn-sm btn-danger-ghost" data-risk-pause="${esc(s.strategy_id)}" type="button">일시정지</button>`;
    return `<article class="risk-card">
      <div class="rc-top"><span class="rc-name">${esc(s.name)}${s.fee_brake ? ' <span class="gold-txt xsmall">· 보수</span>' : ''}${Number(s.my_paused) === 1 ? ' <span class="gold-txt xsmall">· 내 일시정지</span>' : ''}</span>${stHtml}</div>
      <div class="rc-pnl-row"><span class="ret-pill ${retCls(s.cum_return_pct)} num">${arrow(s.cum_return_pct)} ${fmtPct(s.cum_return_pct, 2)}</span><span class="rc-equity num">${fmtNum(s.equity)}원</span></div>
      ${s.statusDetail ? `<div class="rc-detail">${esc(s.statusDetail)}</div>` : ''}
      <div class="rc-bars">
        ${headroomCardRow('총 손실 여유', s.to_circuit_loss_pp, r.circuit_loss_pct, `서킷 정지선 -${r.circuit_loss_pct}%`)}
        ${headroomCardRow('고점 대비 낙폭 여유', s.to_circuit_mdd_pp, r.circuit_mdd_pct, `서킷 MDD -${r.circuit_mdd_pct}%`)}
        ${headroomCardRow('방어 모드 여유', s.to_defensive_pp, r.defensive_loss_pct, `방어 모드 -${r.defensive_loss_pct}%`)}
        <div class="rc-hr">
          <div class="rc-hr-top"><span class="rc-hr-label">수수료 브레이크</span><span class="num rc-hr-val ${s.fee_brake ? 'up' : ''}">${fmtNum(s.fees_last_window)} / ${fmtNum(s.fee_threshold)}원</span></div>
          <div class="headroom-bar ${feeCls}"><i style="width:${feePct.toFixed(1)}%"></i></div>
          <div class="rc-hr-sub faint">최근 ${r.fee_window_days}거래일 · 시드의 ${r.fee_brake_pct}%</div>
        </div>
      </div>
      <div class="rc-actions">${btn}</div>
    </article>`;
  }).join('') || '<div class="tbl-empty">자동매매 봇 계좌 정보가 없습니다.</div>';

  return `<section class="card" id="risk-panel">
    <div class="card-head">
      <h2 class="card-title">리스크 안전장치</h2><span class="card-meta">자동매매 봇 3종</span>
      <div class="btn-row" style="margin-left:auto">
        <button class="btn btn-sm btn-danger-ghost" data-risk-pause="all" type="button">전체 일시정지</button>
        <button class="btn btn-sm" data-risk-resume="all" type="button" ${pausedCount > 0 ? '' : 'disabled'} title="${pausedCount > 0 ? '내가 일시정지한 봇을 재개합니다' : '일시정지한 봇이 없습니다'}">전체 재개${pausedCount ? ` (${pausedCount})` : ''}</button>
      </div>
    </div>
    <div class="rule-grid">
      <div class="rule"><b>서킷브레이커</b> · 총손실 -${r.circuit_loss_pct}% 또는 MDD -${r.circuit_mdd_pct}% → 정지${r.liquidate_on_pause ? ' · 정지 시 전량 현금화' : ' · 보유 유지'}</div>
      <div class="rule"><b>방어 모드</b> · -${r.defensive_loss_pct}% → 1회 매수 ${r.defensive_size_cut_pct}% 축소</div>
      <div class="rule"><b>쿨다운</b> · ${r.max_consecutive_stops}회 연속 손절 → ${r.cooldown_days}거래일 신규 매수 금지</div>
      <div class="rule"><b>수수료 브레이크</b> · 최근 ${r.fee_window_days}거래일 수수료가 시드의 ${r.fee_brake_pct}% 초과 → 확신도 +${r.fee_brake_score_boost}점</div>
    </div>
    <div class="risk-cards">${cards}</div>
    <div class="scroll-hint risk-scroll-hint">← 표를 좌우로 밀어 전체 항목 보기 →</div>
    <div class="table-wrap scroll-x risk-tbl-wrap" tabindex="0" role="region" aria-label="리스크 상태 표 (가로 스크롤)">
      <table class="tbl risk-tbl">
        <thead><tr><th>봇</th><th>상태</th><th class="r">누적 손익</th><th>총 손실 정지선 여유</th><th>MDD 정지선 여유</th><th>방어 모드 여유</th><th>수수료 브레이크</th><th>제어</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="8"><div class="tbl-empty">자동매매 봇 계좌 정보가 없습니다.</div></td></tr>'}</tbody>
      </table>
    </div>
    <div class="inline-note">일시정지·재개는 로그인 후 내 계정에 저장됩니다.</div>
    <details class="fold">
      <summary>리스크 기준 · 슬리피지 설정 변경</summary>
      <div class="fold-body">
        <form id="risk-rules-form" class="form-grid" aria-label="리스크 기준 변경">
          <div class="field"><label for="rr-circuit_loss_pct">서킷 총 손실 (%)</label><input id="rr-circuit_loss_pct" type="number" name="circuit_loss_pct" min="1" max="20" step="0.5" value="${r.circuit_loss_pct}"></div>
          <div class="field"><label for="rr-circuit_mdd_pct">서킷 MDD (%)</label><input id="rr-circuit_mdd_pct" type="number" name="circuit_mdd_pct" min="1" max="30" step="0.5" value="${r.circuit_mdd_pct}"></div>
          <div class="field"><label for="rr-defensive_loss_pct">방어 모드 손실 (%)</label><input id="rr-defensive_loss_pct" type="number" name="defensive_loss_pct" min="0.5" max="15" step="0.5" value="${r.defensive_loss_pct}"></div>
          <div class="field"><label for="rr-defensive_size_cut_pct">방어 모드 매수 축소 (%)</label><input id="rr-defensive_size_cut_pct" type="number" name="defensive_size_cut_pct" min="10" max="90" step="5" value="${r.defensive_size_cut_pct}"></div>
          <div class="field"><label for="rr-max_consecutive_stops">연속 손절 횟수</label><input id="rr-max_consecutive_stops" type="number" name="max_consecutive_stops" min="1" max="5" step="1" value="${r.max_consecutive_stops}"></div>
          <div class="field"><label for="rr-cooldown_days">쿨다운 (거래일)</label><input id="rr-cooldown_days" type="number" name="cooldown_days" min="1" max="10" step="1" value="${r.cooldown_days}"></div>
          <div class="field"><label for="rr-fee_brake_pct">수수료 브레이크 (%)</label><input id="rr-fee_brake_pct" type="number" name="fee_brake_pct" min="0.5" max="5" step="0.1" value="${r.fee_brake_pct}"></div>
          <div class="field"><label for="rr-fee_window_days">수수료 브레이크 창 (거래일)</label><input id="rr-fee_window_days" type="number" name="fee_window_days" min="5" max="60" step="1" value="${r.fee_window_days}"></div>
          <div class="field"><label for="rr-fee_brake_score_boost">보수 모드 확신도 상향 (점)</label><input id="rr-fee_brake_score_boost" type="number" name="fee_brake_score_boost" min="0" max="30" step="1" value="${r.fee_brake_score_boost}"></div>
          <div class="field"><label>정지 시 동작</label><label class="toggle"><input type="checkbox" name="liquidate_on_pause" ${r.liquidate_on_pause ? 'checked' : ''}>정지 시 보유분 전량 매도</label></div>
          <div class="field" style="justify-content:flex-end"><div class="btn-row"><button class="btn btn-primary btn-sm" type="submit">기준 저장</button><button class="btn btn-sm" type="button" id="risk-rules-reset">기본값</button></div></div>
        </form>
        <form id="exec-settings-form" class="form-grid" aria-label="체결 현실성 설정 변경">
          <div class="field"><label>체결 슬리피지</label><label class="toggle"><input type="checkbox" name="slippage_enabled" ${risk.settings.slippage_enabled ? 'checked' : ''}>모델링 ON</label></div>
          <div class="field"><label for="es-slippage_pct">슬리피지 (%)</label><input id="es-slippage_pct" type="number" name="slippage_pct" min="0" max="1" step="0.01" value="${risk.settings.slippage_pct}"></div>
          <div class="field"><label for="es-slippage_min_krw">최소 슬리피지 (원/g)</label><input id="es-slippage_min_krw" type="number" name="slippage_min_krw" min="0" max="1000" step="10" value="${risk.settings.slippage_min_krw}"></div>
          <div class="field"><label for="es-open_check_gap_pct">개장 급변 가드 (%)</label><input id="es-open_check_gap_pct" type="number" name="open_check_gap_pct" min="0.5" max="5" step="0.1" value="${risk.settings.open_check_gap_pct}"></div>
          <div class="field" style="justify-content:flex-end"><div class="btn-row"><button class="btn btn-primary btn-sm" type="submit">설정 저장</button></div></div>
        </form>
        <div class="inline-note">슬리피지: 매수 기준가 +max(%,10원) 올림 · 매도 기준가 −max(%,10원) 내림. 개장 급변 가드는 09:40·15:10 두 번 평가합니다.</div>
      </div>
    </details>
    <details class="fold"><summary>최근 리스크 발동 이력</summary><div class="fold-body"><div class="event-list">${events}</div></div></details>
  </section>`;
}

function morningTpPreviewTxt(pct, friction) {
  const v = Number(pct);
  const fr = Number(friction) || 0;
  if (!Number.isFinite(v)) return '';
  const net = Math.round((v - fr) * 100) / 100;
  return `실질 순수익 약 ${net >= 0 ? '+' : ''}${net.toFixed(2)}% (왕복 마찰 ${fr.toFixed(2)}% 차감)`;
}

/** v2.2.5 — 예상 실질 순수익(목표 상승률 − 왕복 마찰) 숫자·보조 한 줄 */
function morningTpNetPct(pct, friction) {
  const v = Number(pct);
  const fr = Number(friction) || 0;
  if (!Number.isFinite(v)) return null;
  return Math.round((v - fr) * 100) / 100;
}
function morningTpNetTxt(pct, friction) {
  const net = morningTpNetPct(pct, friction);
  return net === null ? '—' : `${net >= 0 ? '+' : ''}${net.toFixed(2)}%`;
}
function morningTpNoteTxt(pct, friction) {
  if (morningTpNetPct(pct, friction) === null) return '목표가를 입력해 주세요.';
  return `왕복 마찰 ${(Number(friction) || 0).toFixed(2)}% 차감 · 09:40 감지 → 15:10 익절`;
}

/** v2.1.0 / v2.2.5 — 아침 급등 목표가 익절: 내 목표가 설정 (로그인 시 편집 · 비로그인 시 기본 +3.0% 고지) */
function morningTpHtml(mtp, user) {
  const tp = mtp || {};
  const logged = !!user;
  const pct = Number(tp.pct !== undefined ? tp.pct : (tp.default_pct !== undefined ? tp.default_pct : 3.0));
  const enabled = tp.enabled !== undefined ? !!tp.enabled : true;
  const friction = Number(tp.break_even_pct !== undefined ? tp.break_even_pct : (tp.friction_pct !== undefined ? tp.friction_pct : 0.55));
  const quick = Array.isArray(tp.quick_pcts) ? tp.quick_pcts : [1.5, 2, 3, 5];
  const min = Number(tp.min_pct !== undefined ? tp.min_pct : 0.5);
  const max = Number(tp.max_pct !== undefined ? tp.max_pct : 20);
  if (!logged) {
    return `<section class="card compact tp-card" id="morning-tp-panel" aria-labelledby="mtp-title">
      <div class="tp-head">
        <div class="tp-head-titles">
          <h2 class="card-title" id="mtp-title">아침 급등 목표가 익절</h2>
          <span class="tp-head-sub">내 목표가 설정</span>
        </div>
        <span class="tp-badge">적용 봇 3종 · 기본값</span>
      </div>
      <div class="tp-guest">
        <div class="tp-guest-main">
          <span class="tp-guest-v num">+${pct.toFixed(1)}<span class="unit">%</span></span>
          <span class="tp-preview">${esc(morningTpPreviewTxt(pct, friction))}</span>
        </div>
        <button class="btn btn-sm btn-primary" type="button" data-open-auth="login">로그인 후 변경</button>
      </div>
    </section>`;
  }
  return `<section class="card compact tp-card" id="morning-tp-panel" aria-labelledby="mtp-title">
    <form id="morning-tp-form" class="tp-form${enabled ? '' : ' is-off'}" data-friction="${esc(friction)}" data-min="${esc(min)}" data-max="${esc(max)}" novalidate>
      <div class="tp-head">
        <div class="tp-head-titles">
          <h2 class="card-title" id="mtp-title">아침 급등 목표가 익절</h2>
          <span class="tp-head-sub">내 목표가 설정</span>
        </div>
        <div class="tp-head-right">
          <span class="tp-badge">적용 봇 3종 · ${tp.source === 'user' ? '내 설정' : '기본값'}</span>
          <label class="tp-switch">
            <input type="checkbox" id="mtp-enabled" name="morning_tp_enabled" role="switch" aria-checked="${enabled ? 'true' : 'false'}" aria-label="아침 급등 목표가 익절 사용" ${enabled ? 'checked' : ''}>
            <span class="tp-switch-track" aria-hidden="true"><span class="tp-switch-knob"></span></span>
            <span class="tp-state ${enabled ? 'is-on' : 'is-off'}" id="mtp-state">${enabled ? 'ON' : 'OFF'}</span>
          </label>
        </div>
      </div>
      <div class="tp-layout">
        <div class="tp-settings">
          <div class="tp-setting-row">
            <label class="tp-label" for="mtp-pct">목표 상승률</label>
            <div class="tp-field">
              <input id="mtp-pct" name="morning_tp_pct" type="number" inputmode="decimal" min="${esc(min)}" max="${esc(max)}" step="0.1" value="${esc(pct.toFixed(1))}" autocomplete="off">
              <span class="tp-unit" aria-hidden="true">%</span>
            </div>
          </div>
          <div class="quick-chips tp-quick" role="group" aria-label="목표가 빠른 선택">
            ${quick.map((q) => `<button type="button" data-tp-quick="${esc(q)}" aria-pressed="${Number(q) === pct}">+${esc(String(Number(q)))}%</button>`).join('')}
          </div>
        </div>
        <div class="tp-summary">
          <div class="tp-summary-body">
            <div class="tp-summary-label">예상 실질 순수익</div>
            <div class="tp-summary-net num" id="mtp-net">${esc(morningTpNetTxt(pct, friction))}</div>
            <div class="tp-summary-note" id="mtp-preview" aria-live="polite">${esc(morningTpNoteTxt(pct, friction))}</div>
          </div>
          <button class="btn btn-primary tp-save" type="submit">저장</button>
        </div>
      </div>
    </form>
  </section>`;
}

// ---------------------------------------------------------------------------
// v2.4.0 — 매매 성향(risk profile) · 오늘 매수 기준 · 공용 벤치마크 비교 카드
// ---------------------------------------------------------------------------
function profileBacktestTxt(p) {
  const b = p && p.backtest;
  if (!b) return '';
  const avg = Number(b.avg_return_pct);
  return `1년 백테스트 · 매수 ${b.buys}회 · 평균 ${avg >= 0 ? '+' : ''}${avg.toFixed(2)}% · MDD ${Number(b.avg_mdd_pct).toFixed(1)}%`;
}

function profileCriteriaHTML(d) {
  const c = d.buy_criteria;
  const opts = Array.isArray(d.profile_options) ? d.profile_options : [];
  const cur = c && c.profile ? c.profile : (d.auto_settings ? d.auto_settings.risk_profile : 'balanced');
  const curLabel = (opts.find((o) => o.id === cur) || {}).label || '균형';
  const logged = !!((state.auth && state.auth.user) || d.user);
  const isUserScope = d.account_scope === 'user';
  const profileBtns = opts.map((o) => {
    const sel = o.id === cur;
    return `<button class="pf-opt${sel ? ' is-selected' : ''}" type="button" data-risk-profile="${esc(o.id)}" aria-pressed="${sel}">
      <span class="pf-opt-top"><span class="pf-opt-name">${esc(o.label)}</span>${sel ? '<span class="pf-opt-now">현재</span>' : ''}</span>
      <span class="pf-opt-desc num">${esc(profileBacktestTxt(o))}</span>
    </button>`;
  }).join('');
  const bots = (c && Array.isArray(c.bots) ? c.bots : []).map((b) => {
    const checks = (b.checks || []).map((chk) => `<span class="pc-check ${chk.ok ? 'is-ok' : 'is-no'}"><span class="pc-check-l">${esc(chk.label)}</span><span class="pc-check-v num">${esc(chk.value)}</span><span class="pc-check-m" aria-hidden="true">${chk.ok ? '✓' : '✗'}</span></span>`).join('');
    const hold = b.holding ? `<div class="pc-holding num">보유 ${fmtNum(b.holding.grams)}g · 평단 ${fmtNum(b.holding.avg_cost)}원${b.holding.target_enabled ? ` → 목표 +${Number(b.holding.target_pct).toFixed(1)}% ${fmtNum(b.holding.target_price)}원` : ' · 목표 익절 OFF'}${b.holding.gain_pct === null ? '' : ` · 현재 ${fmtPct(b.holding.gain_pct, 2)}`}${b.holding.target_met ? ' · <b>목표 도달</b>' : ''}</div>` : '';
    return `<article class="pc-bot pc-${esc(b.state)}">
      <div class="pc-bot-top"><span class="pc-bot-name">${esc(b.name)}</span><span class="pc-state">${esc(b.state_label)}</span></div>
      <div class="pc-cond">${esc(b.condition)}</div>
      <div class="pc-checks">${checks}</div>
      ${hold}
    </article>`;
  }).join('');
  const sigLine = c && c.signal
    ? `오늘 복합 스코어 <b class="num">${c.signal.score === null ? '—' : fmtSigned(c.signal.score, 1)}</b>점 · 기대 변동폭 <b class="num">${Number(c.signal.expected_move_pct).toFixed(2)}%</b> · 기준가 대비 <b class="num">${fmtSigned(c.signal.gap_vs_basis_pct, 2)}%</b>${c.signal.open_overheat ? ' <span class="pc-warn">· 개장 급변 보호(±' + Number(c.signal.gap_threshold_pct).toFixed(1) + '%)로 신규 매수 보류</span>' : ''}`
    : '오늘 장전 예측이 아직 없습니다.';
  return `<section class="card" id="profile-criteria">
    <div class="card-head">
      <h2 class="card-title">매매 성향 · 오늘 매수 기준</h2>
      <span class="card-meta">현재 성향 <b>${esc(curLabel)}</b>${isUserScope ? ' · 내 계좌 기준' : ' · 공용 벤치마크 기준'}</span>
    </div>
    <div class="pf-opts" role="group" aria-label="매매 성향 선택">${profileBtns}</div>
    ${logged ? '' : '<div class="inline-note">매매 성향은 로그인 후 내 자동매매 계좌에 적용됩니다. <button class="text-link" type="button" data-open-auth="login">로그인</button></div>'}
    <div class="pc-signal">${sigLine}</div>
    <div class="pc-bots">${bots}</div>
    <div class="pc-summary">${esc((c && c.summary) || '')}</div>
    <div class="inline-note">매수 기준은 과거 1년 KRX 금 1g 일별 데이터 백테스트로 고른 성향별 임계값입니다(위 숫자). 안전장치(수수료 브레이크·방어 모드·쿨다운·서킷브레이커·개장 급변 보호)는 모든 성향에 그대로 적용됩니다.</div>
  </section>`;
}

function benchmarkCompareHTML(d) {
  const b = d.benchmark;
  if (!b || d.account_scope !== 'user') return '';
  const mine = Object.fromEntries((d.accounts || []).map((a) => [a.strategy_id, a]));
  const rows = (b.accounts || []).map((ba) => {
    const m = mine[ba.strategy_id];
    const diff = m ? Math.round((m.cum_return_pct - ba.cum_return_pct) * 100) / 100 : null;
    return `<tr>
      <td>${esc(ba.name || SID_NAME[ba.strategy_id] || ba.strategy_id)}</td>
      <td class="r num">${m ? fmtPct(m.cum_return_pct, 2) : '—'}</td>
      <td class="r num">${fmtPct(ba.cum_return_pct, 2)}</td>
      <td class="r num ${diff === null ? '' : retCls(diff)}">${diff === null ? '—' : `${diff >= 0 ? '+' : ''}${diff.toFixed(2)}%p`}</td>
    </tr>`;
  }).join('');
  return `<section class="card compact" id="benchmark-compare">
    <div class="card-head"><h2 class="card-title">공용 벤치마크 비교</h2><span class="card-meta">공용 1,000만 원 계좌 · ${esc(b.day_label || `D+${b.trading_days_completed}`)} · ${esc(b.start_date || '')} 개시</span></div>
    <div class="table-wrap scroll-x" tabindex="0" role="region" aria-label="공용 벤치마크 비교 표"><table class="tbl">
      <thead><tr><th>전략</th><th class="r">내 수익률</th><th class="r">공용 벤치마크</th><th class="r">차이</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
    <div class="inline-note">공용 벤치마크는 누구나 같은 1,000만 원 기준으로 운용되는 비교용 계좌입니다 — 내 계좌와 섞이지 않습니다.</div>
  </section>`;
}

function wireProfilePanel(root = document) {
  $$('[data-risk-profile]', root).forEach((btn) => {
    btn.onclick = async () => {
      const profile = btn.dataset.riskProfile;
      if (!(await ensureLogin('매매 성향 변경은 로그인 후 가능합니다.'))) return;
      if (btn.getAttribute('aria-pressed') === 'true') return;
      $$('[data-risk-profile]', root).forEach((b) => { b.disabled = true; });
      try {
        const res = await api('/api/risk', { method: 'POST', body: JSON.stringify({ action: 'set_risk_profile', risk_profile: profile }) });
        toast(res.message || '매매 성향을 저장했습니다.', 'ok');
        state.forward = null;
        await refreshCurrent();
      } catch (e) { await onWriteError(e); $$('[data-risk-profile]', root).forEach((b) => { b.disabled = false; }); }
    };
  });
}

function renderForward(d) {
  const p = d.progress;
  const isUserScope = d.account_scope === 'user';
  const accounts = d.accounts.slice().sort((a, b) => b.cum_return_pct - a.cum_return_pct);
  const byId = Object.fromEntries(d.accounts.map((a) => [a.strategy_id, a]));
  const predStats = d.prediction_stats;
  const dates = d.equity_series.map((r) => r.date);
  const equitySeries = STRATEGY_IDS.map((sid) => ({ key: sid, name: (byId[sid] || {}).name || SID_NAME[sid] || formatReasonKo(sid, '전략'), color: CHART_COLORS[sid], values: d.equity_series.map((r) => r[sid]) }));
  const latestEquity = {}; STRATEGY_IDS.forEach((sid) => { const a = byId[sid]; latestEquity[sid] = a ? a.equity : null; });
  const seedWon = displaySeedOf(d);
  const chartHTML = dates.length
    ? `<div class="chart-wrap">${multiLineChart(dates, equitySeries, { height: 280, includeBaseline: seedWon, ariaLabel: '자동매매 4대 봇 자산 곡선' })}</div>
       <div class="legend">${equitySeries.map((s) => `<span class="legend-item"><i class="legend-swatch" style="background:${s.color}"></i>${esc(s.name)} <span class="v num">${latestEquity[s.key] === null ? '—' : `${fmtNum(latestEquity[s.key])}원`}</span></span>`).join('')}</div>
       ${dates.length < 2 ? `<div class="inline-note">아직 정산 포인트가 1개(D+0)입니다. 첫 정산(${esc(nextTradingDate(dates[0] || d.calendar?.today || d.today?.date, false))} 15:45)부터 자산 곡선이 쌓입니다.</div>` : ''}`
    : '<div class="tbl-empty">자동매매 자산 곡선은 첫 정산부터 쌓입니다.</div>';

  const fwdHistAll = buildForwardHistory(d);
  const resultsById = {};
  d.accounts.forEach((a) => { resultsById[a.strategy_id] = { name: a.name, total_fees_krw: a.total_fees_krw, trade_count: a.trade_count }; });
  const todayObj = { prediction: d.today.prediction, open_check: d.today.open_check, trades_today: d.today.trades_today_total, snapshot_today: d.today.snapshot_today, phases: d.today.phases, date: d.today.date, step_triggers: d.today.step_triggers || {} };
  const priceMeta = p.source_label ? `${p.source_label}${p.price_as_of_is_date ? ` · ${fmtDateFull(p.price_as_of)}` : ` · ${fmtTimeHM(p.price_as_of)}`}` : '';
  const nextPred = d.calendar?.next_prediction_date || nextPredictionDateStr();
  // v2.2.0 — 오늘 08:30 장전 예측이 이미 끝난 뒤에도 '첫 장전 신호'(내일)로 보이던 모순 수정.
  const todayPred = d.today && d.today.prediction ? d.today.prediction : null;
  const waitingSub = todayPred
    ? `오늘 예측 확정${todayPred.signal_label ? ` (${esc(todayPred.signal_label)})` : ''} · 다음 장전 신호 ${esc(nextPred)}(${esc(weekdayKo(nextPred))}) 08:30`
    : `첫 장전 신호 ${esc(nextPred)}(${esc(weekdayKo(nextPred))}) 08:30`;

  return `<section class="page">
    <header class="page-head">
      <div>
        <div class="page-eyebrow">${isUserScope ? '내 자동매매 계좌' : '매일 자동 운용'}</div>
        <h1>${isUserScope ? '내 자동매매 현황' : '자동매매 현황'}</h1>
        <p class="page-desc">${isUserScope
          ? `내 시드 ${fmtNum(displaySeedOf(d))}원 · ${esc(p.start_date)} 개시 · 4개 전략 봇이 내 계좌로 매일 자동으로 예측·체결·정산합니다.`
          : `${esc(p.start_date)} 개시 · 4개 전략 봇이 매일 자동으로 예측·체결·정산합니다.`}</p>
      </div>
    </header>

    <div class="stat-grid news-stat-grid fwd-stat-grid">
      <div class="stat-card">
        <div class="k">진행</div>
        <div class="v num">${esc(p.day_label)}<span class="unit">· ${p.trading_days_completed}거래일차</span></div>
        <div class="s num">${p.status === 'waiting' ? waitingSub : `예측 적중률 ${predStats.hit_rate_pct === null ? '평가 전' : `${predStats.hit_rate_pct}%`} (${predStats.hits}/${predStats.evaluated}건)`}</div>
      </div>
      <div class="stat-card">
        <div class="k">KRX 기준가</div>
        <div class="v num">${fmtNum(p.price)}<span class="unit">원/g</span></div>
        <div class="s">${priceMeta ? esc(priceMeta) : '실제 체결가 기준'}</div>
      </div>
      <div class="stat-card">
        <div class="k">${isUserScope ? '내 시드' : '봇 시드'}</div>
        <div class="v num">각 ${fmtNum(seedWon)}<span class="unit">원</span></div>
        <div class="s">${isUserScope ? '내 실제 자동매매 계좌 · 4개 전략 봇' : '4개 전략 봇 · 동일 시드'}</div>
      </div>
      <div class="stat-card fwd-run-card">
        <div class="k">운용 상태</div>
        <div class="v fwd-run"><i class="dot" aria-hidden="true"></i>자동 실행</div>
        <div class="s">하루 4단계 · 08:30 → 15:45</div>
      </div>
    </div>

    <section class="card compact" id="today-timeline">
      <div class="card-head hist-head"><h2 class="card-title">오늘의 자동매매</h2><span class="card-meta">${esc(d.today.date)} (${weekdayKo(d.today.date)})</span></div>
      ${timelineHTML(todayObj)}
    </section>

    ${profileCriteriaHTML(d)}

    <section class="card">
      <div class="card-head"><h2 class="card-title">${isUserScope ? '내 4대 봇 현재 성과' : '4대 봇 현재 성과'}</h2><span class="card-meta">수익률 순 · ${isUserScope ? '내 시드' : '동일 시드'} ${fmtNum(seedWon)}원</span></div>
      <div class="bot-list">${accounts.map((a, i) => forwardBotCardHTML(a, i)).join('')}</div>
    </section>

    ${morningTpHtml(d.morning_tp, d.user || state.auth.user)}

    ${riskPanelHTML(d.risk)}

    <section class="card">
      <div class="card-head"><h2 class="card-title">자산 곡선</h2><span class="card-meta">기준선 ${fmtNum(seedWon)}원</span></div>
      ${chartHTML}
      <details class="fold"><summary>누적 지불 수수료 비교</summary><div class="fold-body">${feeBarsHTML(resultsById)}</div></details>
    </section>

    <section class="card">
      <div class="card-head"><h2 class="card-title">사전 예측 적중</h2><span class="card-meta">총 ${predStats.total}건 · 평가 ${predStats.evaluated}건 · 적중 ${predStats.hits}건${predStats.hit_rate_pct === null ? '' : ` · ${predStats.hit_rate_pct}%`}</span></div>
      ${predictionRowsHTML(d.predictions, 10)}
    </section>

    ${benchmarkCompareHTML(d)}

    <section class="card" id="auto-history">
      <div class="card-head hist-head"><h2 class="card-title">자동매매 이력</h2><span class="card-meta">체결 ${d.trades.length}건 · 관망·보류·정지 포함${isUserScope ? ' · 내 계좌' : ''}</span></div>
      <div id="auto-history-filters" class="filter-bar">${fwdHistAll.length ? historyFilterBarHTML(state.fwdFilter, fwdHistAll, 'fwd') : ''}</div>
      <div id="auto-history-body">${historyBodyHTML(fwdHistAll, state.fwdFilter, { ariaLabel: '자동매매 이력 표' })}</div>
      ${d.trades.some((t) => t.timing === 'catchup') ? '<div class="inline-note">일부 체결에 <b>소급 보정</b> 표시 — 접속 시 누락된 거래일을 그날의 확정 종가로 보정한 체결입니다.</div>' : ''}
      ${d.trades.some((t) => t.timing === 'delayed') ? '<div class="inline-note">일부 체결에 <b>지연 체결</b> 표시 — 장마감 이후 체결된 경우입니다.</div>' : ''}
    </section>
  </section>`;
}

// ---------------------------------------------------------------------------
// 이벤트 와이어링 (리스크 제어)
// ---------------------------------------------------------------------------
function wireRiskControls(root) {
  $$('[data-risk-resume]', root).forEach((btn) => {
    btn.onclick = async () => {
      if (!(await ensureLogin('일시정지·재개는 로그인 후 가능합니다.'))) return;
      const sid = btn.dataset.riskResume;
      const ok = await confirmModal({
        title: sid === 'all' ? '내 일시정지 봇 전체 재개' : '내 자동매매 재개',
        body: '내 계정의 일시정지를 해제합니다.',
        confirmLabel: '재개',
      });
      if (!ok) return;
      btn.disabled = true;
      try {
        const res = await api('/api/risk', { method: 'POST', body: JSON.stringify({ action: 'resume', strategy_id: sid }) });
        toast(res.message || '자동매매를 재개했습니다.', 'ok');
        await refreshCurrent(true);
      } catch (e) { await onWriteError(e); btn.disabled = false; }
    };
  });
  $$('[data-risk-pause]', root).forEach((btn) => {
    btn.onclick = async () => {
      if (!(await ensureLogin('일시정지·재개는 로그인 후 가능합니다.'))) return;
      const sid = btn.dataset.riskPause;
      const ok = await confirmModal({
        title: sid === 'all' ? '내 자동매매 봇 3종 전체 일시정지' : '내 자동매매 일시정지',
        body: '내 계정의 신규 매매가 중단됩니다. 언제든 재개할 수 있습니다.',
        confirmLabel: '일시정지', danger: true,
      });
      if (!ok) return;
      btn.disabled = true;
      try {
        const res = await api('/api/risk', { method: 'POST', body: JSON.stringify({ action: 'pause', strategy_id: sid, reason: '사용자 수동 일시정지 (자동매매 중단)' }) });
        toast(res.message || '일시정지했습니다.', 'ok');
        await refreshCurrent(true);
      } catch (e) { await onWriteError(e); btn.disabled = false; }
    };
  });
  const rulesForm = $('#risk-rules-form', root);
  if (rulesForm) {
    rulesForm.onsubmit = async (ev) => {
      ev.preventDefault();
      if (!(await ensureLogin('리스크 기준 변경은 로그인 후 가능합니다.'))) return;
      const fd = new FormData(rulesForm);
      const rules = {
        circuit_loss_pct: Number(fd.get('circuit_loss_pct')),
        circuit_mdd_pct: Number(fd.get('circuit_mdd_pct')),
        defensive_loss_pct: Number(fd.get('defensive_loss_pct')),
        defensive_size_cut_pct: Number(fd.get('defensive_size_cut_pct')),
        max_consecutive_stops: Math.trunc(Number(fd.get('max_consecutive_stops'))),
        cooldown_days: Math.trunc(Number(fd.get('cooldown_days'))),
        fee_brake_pct: Number(fd.get('fee_brake_pct')),
        fee_window_days: Math.trunc(Number(fd.get('fee_window_days'))),
        fee_brake_score_boost: Number(fd.get('fee_brake_score_boost')),
        liquidate_on_pause: fd.get('liquidate_on_pause') ? 1 : 0,
      };
      try {
        const res = await api('/api/risk', { method: 'POST', body: JSON.stringify({ action: 'update_rules', rules }) });
        toast(res.message || '리스크 기준을 저장했습니다.', 'ok');
        await refreshCurrent(true);
      } catch (e) { await onWriteError(e); }
    };
    const resetBtn = $('#risk-rules-reset', root);
    if (resetBtn) resetBtn.onclick = async () => {
      if (!(await ensureLogin('리스크 기준 변경은 로그인 후 가능합니다.'))) return;
      try {
        const res = await api('/api/risk', { method: 'POST', body: JSON.stringify({ action: 'reset_rules' }) });
        toast(res.message || '기본값으로 되돌렸습니다.', 'ok');
        await refreshCurrent(true);
      } catch (e) { await onWriteError(e); }
    };
  }
  const execForm = $('#exec-settings-form', root);
  if (execForm) {
    execForm.onsubmit = async (ev) => {
      ev.preventDefault();
      if (!(await ensureLogin('슬리피지 설정 변경은 로그인 후 가능합니다.'))) return;
      const fd = new FormData(execForm);
      const settings = {
        slippage_enabled: !!fd.get('slippage_enabled'),
        slippage_pct: Number(fd.get('slippage_pct')),
        slippage_min_krw: Math.trunc(Number(fd.get('slippage_min_krw'))),
        open_check_gap_pct: Number(fd.get('open_check_gap_pct')),
      };
      try {
        const res = await api('/api/risk', { method: 'POST', body: JSON.stringify({ action: 'update_settings', settings }) });
        toast(res.message || '설정을 저장했습니다.', 'ok');
        await refreshCurrent(true);
      } catch (e) { await onWriteError(e); }
    };
  }
}

// ---------------------------------------------------------------------------
// v2.1.0 — 아침 급등 목표가 설정 패널 와이어링
// ---------------------------------------------------------------------------
function wireMorningTpPanel(root = document) {
  const form = $('#morning-tp-form', root);
  if (!form) return;
  const input = $('#mtp-pct', form);
  const chk = $('#mtp-enabled', form);
  const preview = $('#mtp-preview', form);
  const netEl = $('#mtp-net', form);
  const stateEl = $('#mtp-state', form);
  if (!input || !chk) return;
  const friction = Number(form.dataset.friction) || 0.55;
  const min = Number(form.dataset.min) || 0.5;
  const max = Number(form.dataset.max) || 20;
  const upd = () => {
    const raw = String(input.value).trim();
    const v = Number(raw);
    const valid = raw !== '' && Number.isFinite(v);
    if (netEl) netEl.textContent = valid ? morningTpNetTxt(v, friction) : '—';
    if (preview) preview.textContent = valid ? morningTpNoteTxt(v, friction) : '목표가를 입력해 주세요.';
    if (stateEl) { stateEl.textContent = chk.checked ? 'ON' : 'OFF'; stateEl.className = `tp-state ${chk.checked ? 'is-on' : 'is-off'}`; }
    chk.setAttribute('aria-checked', String(chk.checked));
    form.classList.toggle('is-off', !chk.checked);
    $$('[data-tp-quick]', form).forEach((b) => b.setAttribute('aria-pressed', String(valid && Number(b.dataset.tpQuick) === v)));
  };
  input.addEventListener('input', upd);
  chk.addEventListener('change', upd);
  $$('[data-tp-quick]', form).forEach((b) => {
    b.onclick = () => { input.value = String(Number(b.dataset.tpQuick)); upd(); input.focus(); };
  });
  upd();
  form.onsubmit = async (ev) => {
    ev.preventDefault();
    const raw = String(input.value).trim();
    const v = Number(raw);
    if (raw === '' || !Number.isFinite(v) || v < min || v > max) {
      toast(`목표가는 ${min}~${max}% 범위로 입력해 주세요.`, 'err');
      input.focus();
      return;
    }
    const pct = Math.round(v * 100) / 100;
    const btn = $('.tp-save', form);
    if (btn) btn.disabled = true;
    try {
      const res = await api('/api/risk', { method: 'POST', body: JSON.stringify({ action: 'set_morning_tp', bot_id: 'all', morning_tp_enabled: chk.checked ? 1 : 0, morning_tp_pct: pct }) });
      toast(res.message || '아침 급등 목표가를 저장했습니다.', 'ok');
      await refreshCurrent(true);
    } catch (e) { await onWriteError(e); if (btn) btn.disabled = false; }
  };
}

// ---------------------------------------------------------------------------
// 수동매매 (1g 모의 주문 계좌)
// ---------------------------------------------------------------------------
function portfolioPreview(data, side, grams) {
  const ref = data.price.ref;
  const s = data.settings;
  const g = Math.max(0, Math.trunc(Number(grams) || 0));
  const { fill, slip } = E.slippageAdjust(ref, side, s.slippage_enabled, s.slippage_pct, s.slippage_min_krw);
  const acct = data.account;
  if (side === 'buy') {
    const c = E.buyCost(g, fill);
    return { side, grams: g, ref, fill, slip, gross: c.gross, fee: c.fee, total: c.total, pnl: null, insufficient: c.total > acct.cash_krw, over: g < 1 };
  }
  const c = E.sellProceeds(g, fill);
  const realized = g > 0 ? Math.round(c.proceeds - acct.avg_cost * g) : 0;
  return { side, grams: g, ref, fill, slip, gross: c.gross, fee: c.fee, total: c.proceeds, pnl: realized, insufficient: g > acct.grams, over: g < 1 };
}
function previewHTML(pv, data) {
  const isBuy = pv.side === 'buy';
  const roundBe = roundBreakEvenFor(data);
  const rows = [
    ['주문 구분', isBuy ? '<b class="up">매수</b>' : '<b class="down">매도</b>'],
    ['수량', `${fmtNum(pv.grams)}g`],
    ['기준가', `${fmtNum(pv.ref)}원`],
    ['체결가 (슬리피지)', `${fmtNum(pv.fill)}원 <span class="faint">(${isBuy ? '+' : '−'}${fmtNum(pv.slip)}원)</span>`],
    [isBuy ? '체결금액' : '매도금액', `${fmtNum(pv.gross)}원`],
    ['수수료 0.22%', `${fmtNum(pv.fee)}원`],
  ];
  return rows.map(([k, v]) => `<div class="prow"><span class="k">${k}</span><span class="v">${v}</span></div>`).join('')
    + `<div class="prow total"><span class="k">${isBuy ? '총 결제액' : '실수령액'}</span><span class="v ${isBuy ? 'up' : 'down'}">${fmtNum(pv.total)}원</span></div>`
    + (isBuy ? '' : `<div class="prow"><span class="k">예상 실현손익</span><span class="v ${retCls(pv.pnl)}">${fmtSigned(pv.pnl)}원</span></div>`)
    + `<div class="prow"><span class="k">손익분기 매도 기준가</span><span class="v">${roundBe ? `${fmtNum(roundBe.price)}원` : '—'}</span></div>`
    + `<div class="prow"><span class="k">손익분기 상승률</span><span class="v">${roundBe ? `약 ${roundBe.risePct >= 0 ? '+' : ''}${Number(roundBe.risePct).toFixed(2)}%` : '—'}</span></div>`;
}
// v2.2.4 — 수동매매 주문 기준가의 전일 종가 대비 등락. 데스크 히어로(.hero-change-row)와 같은 표기·색(상승 ▲ 레드 · 하락 ▼ 블루 · 보합 – 중립).
function pfChangeHTML(p) {
  const hasChg = p && p.change_krw !== null && p.change_krw !== undefined && p.change_pct !== null && p.change_pct !== undefined;
  if (!hasChg) {
    return '<div class="pf-change-row" id="pf-change-row"><span class="pf-change num flat">—</span><span class="pf-change-note">전일 종가 대비</span></div>';
  }
  const cls = retCls(p.change_pct || 0);
  const chgTxt = `${arrow(p.change_pct || 0)} ${fmtNum(Math.abs(p.change_krw))}원`;
  const pctTxt = fmtPct(p.change_pct, 2);
  return `<div class="pf-change-row" id="pf-change-row"><span class="pf-change num ${cls}">${chgTxt}</span><span class="pf-change-pct num ${cls}">${pctTxt}</span><span class="pf-change-note">전일 종가 대비</span></div>`;
}
function renderPortfolioGate(data) {
  const ms = localMarketStatus();
  const be = roundBreakEvenFor(data);
  const slipTxt = data.settings.slippage_enabled ? `슬리피지 ${Number(data.settings.slippage_pct).toFixed(2)}%` : '슬리피지 미적용';
  const asOfRaw = data.price.price_as_of || data.price.as_of_date;
  const asOfIsDate = data.price.price_as_of === undefined ? true : !!data.price.price_as_of_is_date;
  const asOf = asOfIsDate ? `${esc(fmtDateFull(asOfRaw))} 기준` : `기준 ${esc(fmtTimeHM(asOfRaw))} KST`;
  const liveNow = !data.price.is_fallback && (data.price.source_kind === 'intraday' || /실시간/.test(String(data.price.source_label || '')));
  return `<section class="page">
    <header class="page-head">
      <div>
        <h1>수동매매</h1>
        <p class="page-desc">KRX 금 1g 모의 주문 · 수수료 0.22% · ${esc(slipTxt)}</p>
      </div>
      <div class="btn-row">${statusHTML(ms.open ? 'st-normal' : 'st-muted', `${ms.short} · ${ms.detail}`)}</div>
    </header>

    <div class="order-grid">
      <section class="card">
        <div class="price-strip">
          <div class="price-strip-main">
            <div class="k">주문 기준가 · ${esc(data.price.source_label || '')} (${asOf})</div>
            <div class="price-line">
              <div class="big num">${fmtNum(data.price.ref)}<span class="unit">원/g</span></div>
              ${data.price.is_fallback
                ? '<span class="live-badge is-fallback">이론가</span>'
                : (liveNow
                  ? '<span class="live-badge is-live"><i class="dot" aria-hidden="true"></i>실시간 · KRX</span>'
                  : '<span class="live-badge is-ref">KRX · 실제 체결가</span>')}
            </div>
            ${pfChangeHTML(data.price)}
          </div>
        </div>
        <div class="card-head" style="margin-bottom:10px"><h2 class="card-title">참고 시세 · 수수료</h2></div>
        <div class="kv-list acct-kv">
          <div class="kv-row"><span class="k">수수료 (매수/매도)</span><span class="v num">각 0.22% · 왕복 0.44%</span></div>
          <div class="kv-row"><span class="k">슬리피지</span><span class="v num">${data.settings.slippage_enabled ? `${data.settings.slippage_pct}% · 최소 ${data.settings.slippage_min_krw}원` : 'OFF'}</span></div>
          <div class="kv-row be-row"><span class="k">손익분기 매도 기준가</span><span class="v num"><span class="nowrap be-price">${be ? `${fmtNum(be.price)}원` : '—'}</span><small>현재 기준가 1g 매수 → 매도 기준</small></span></div>
          <div class="kv-row be-rise-row"><span class="k">손익분기 상승률</span><span class="v num"><b class="be-rise">${be ? `약 ${Number(be.risePct) >= 0 ? '+' : ''}${Number(be.risePct).toFixed(2)}%` : '—'}</b></span></div>
        </div>
      </section>

      <section class="card login-gate-card">
        <div class="login-gate-inner">
          <div class="login-gate-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="6.5" width="17" height="13" rx="2.5"/><path d="M3.5 10.5h17"/><path d="M8 6.5V4.8A1.8 1.8 0 0 1 9.8 3h4.4A1.8 1.8 0 0 1 16 4.8v1.7"/><circle cx="16.4" cy="14.5" r="1.2" fill="currentColor" stroke="none"/></svg>
          </div>
          <h2 class="login-gate-title">내 모의 계좌</h2>
          <div class="login-gate-spec">기본 1,000만 원 · 시드 직접 설정</div>
          <div class="login-gate-actions">
            <button class="btn btn-primary" data-open-auth="login" type="button">로그인</button>
            <button class="btn" data-open-auth="register" type="button">회원가입</button>
          </div>
        </div>
      </section>
    </div>
  </section>`;
}
function renderPortfolio(data) {
  if (data.auth_required || !data.account) return renderPortfolioGate(data);
  const a = data.account;
  const pv = portfolioPreview(data, state.pf.side, state.pf.grams);
  const rc = retCls(a.total_pnl);
  const ms = localMarketStatus();
  const freeFill = Number(a.free_fill) === 1;
  const canTradeMarket = ms.open || freeFill;
  const todayTraded = a.today_traded;
  const side = state.pf.side;
  const guard = false;
  void guard;
  const maxG = Math.max(0, E.maxBuyGrams(a.cash_krw, E.slippageAdjust(data.price.ref, 'buy', data.settings.slippage_enabled, data.settings.slippage_pct, data.settings.slippage_min_krw).fill));
  let blockMsg = null;
  if (todayTraded) blockMsg = { cls: 'notice-up', text: '오늘은 이미 1회 매매했습니다. 하루 최대 1회 제한 — 내일 다시 가능합니다.' };
  else if (!canTradeMarket) blockMsg = { cls: 'notice-warn', text: `장외 시간입니다(${ms.label}). '자유 체결'을 켜면 언제든 체결됩니다.` };
  else if (pv.over) blockMsg = { cls: 'notice-muted', text: side === 'buy' ? '수량을 1g 이상 정수로 입력하세요.' : '매도 수량을 1g 이상 정수로 입력하세요.' };
  else if (pv.insufficient) blockMsg = side === 'buy' ? { cls: 'notice-up', text: `현금 부족: 총 결제액 ${fmtWon(pv.total)} > 보유 현금 ${fmtWon(a.cash_krw)}.` } : { cls: 'notice-up', text: `보유 수량 부족: ${fmtNum(pv.grams)}g 요청 > 보유 ${fmtNum(a.grams)}g.` };
  const submitDisabled = todayTraded || !canTradeMarket || pv.over || pv.insufficient;
  const trades = data.trades || [];
  const tradeRows = trades.map((t) => {
    const isBuy = t.side === 'buy';
    const slip = Number(t.slippage_krw || 0);
    return `<tr>
      <td class="num">${esc(fmtDateFull(t.trade_date))} <span class="sub">${esc(fmtTimeHM(t.executed_at))}</span></td>
      <td class="c"><span class="num ${isBuy ? 'up' : 'down'}" style="font-weight:700">${isBuy ? '매수' : '매도'}</span></td>
      <td class="r num">${fmtNum(t.grams)}g</td>
      <td class="r num">${fmtNum(t.ref_price)}</td>
      <td class="r num">${slip ? `${isBuy ? '+' : '−'}${fmtNum(slip)}` : '0'}</td>
      <td class="r num">${fmtNum(t.fill_price)}</td>
      <td class="r num">${fmtNum(t.gross_krw)}</td>
      <td class="r num">${fmtNum(t.fee_krw)}</td>
      <td class="r num ${t.realized_pnl_krw === null ? '' : retCls(t.realized_pnl_krw)}">${t.realized_pnl_krw === null ? '—' : `${fmtSigned(t.realized_pnl_krw)}원`}</td>
      <td class="r num">${fmtNum(t.net_krw)}</td>
      <td class="r num">${fmtNum(t.cash_after)}</td>
    </tr>`;
  }).join('');
  const pfAsOfRaw = data.price.price_as_of || data.price.as_of_date;
  const pfAsOfIsDate = data.price.price_as_of === undefined ? true : !!data.price.price_as_of_is_date;
  const priceAsOf = pfAsOfIsDate ? `${esc(fmtDateFull(pfAsOfRaw))} 기준` : `기준 ${esc(fmtTimeHM(pfAsOfRaw))} KST`;
  const beRise = Number(a.break_even_rise_pct);
  // 계좌 설정의 '손익분기 매도 기준가'는 데스크·주문 미리보기와 같은 "현재 기준가(KRX 실제가) 1g 매수→매도" 실제 손익분기다.
  // (보유 중이면 평단 기준 본전가를 보조 행으로 함께 보여 준다.)
  const roundBe = roundBreakEvenFor(data);
  const be = roundBe
    ? `${fmtNum(roundBe.price)}원 (${Number(roundBe.risePct) >= 0 ? '+' : ''}${Number(roundBe.risePct).toFixed(2)}%)`
    : '—';
  const holdBe = (a.break_even_basis === 'holdings' && a.break_even_price)
    ? `${fmtNum(a.break_even_price)}원${a.break_even_rise_pct !== null && a.break_even_rise_pct !== undefined ? ` (${beRise >= 0 ? '+' : ''}${beRise.toFixed(2)}%)` : ''}`
    : null;
  const slipTxt = data.settings.slippage_enabled ? `슬리피지 ${Number(data.settings.slippage_pct).toFixed(2)}%` : '슬리피지 미적용';

  return `<section class="page">
    <header class="page-head">
      <div>
        <h1>수동매매</h1>
        <p class="page-desc">KRX 금 1g 모의 주문 · 수수료 0.22% · ${esc(slipTxt)}</p>
      </div>
      <div class="btn-row">
        <label class="toggle" title="장외에도 현재 기준가로 즉시 체결"><input type="checkbox" id="pf-free-fill" ${freeFill ? 'checked' : ''}> 자유 체결</label>
        ${statusHTML(ms.open ? 'st-normal' : 'st-muted', `${ms.short} · ${ms.detail}`)}
      </div>
    </header>

    <div class="stat-grid">
      <div class="stat-card"><div class="k">총자산</div><div class="v num">${fmtNum(a.equity)}<span class="unit">원</span></div><div class="s ${rc}">수익률 ${fmtPct(a.return_pct, 2)} · ${fmtSigned(a.total_pnl)}원</div></div>
      <div class="stat-card"><div class="k">평가손익</div><div class="v num ${retCls(a.unrealized_pnl)}">${fmtSigned(a.unrealized_pnl)}<span class="unit">원</span></div><div class="s">${a.grams > 0 ? `${fmtPct(a.unrealized_pnl_pct, 2)} · 평단 ${fmtNum(a.avg_cost)}원` : '보유 없음'}</div></div>
      <div class="stat-card"><div class="k">현금 · 보유 금</div><div class="v num">${fmtNum(a.cash_krw)}<span class="unit">원</span></div><div class="s">보유 ${fmtNum(a.grams)}g · 평가 ${fmtNum(a.market_value)}원</div></div>
      <div class="stat-card"><div class="k">실현손익 · 수수료</div><div class="v num ${retCls(a.realized_pnl_krw)}">${fmtSigned(a.realized_pnl_krw)}<span class="unit">원</span></div><div class="s">누적 수수료 ${fmtNum(a.total_fees_krw)}원 · ${a.trade_count}건</div></div>
    </div>

    <div class="order-grid">
      <section class="card">
        <div class="price-strip">
          <div class="price-strip-main"><div class="k">주문 기준가 · ${esc(data.price.source_label || '')} (${priceAsOf})</div><div class="big num">${fmtNum(data.price.ref)}<span class="unit">원/g</span></div>${pfChangeHTML(data.price)}</div>
        </div>
        <div class="card-head" style="margin-bottom:10px"><h2 class="card-title">주문</h2>
          <div class="seg" role="group" aria-label="매수 매도 선택" style="margin-left:auto">
            <button type="button" class="buy" data-pf-side="buy" aria-pressed="${side === 'buy'}">매수</button>
            <button type="button" class="sell" data-pf-side="sell" aria-pressed="${side === 'sell'}">매도</button>
          </div>
        </div>
        <div class="qty-row">
          <div class="qty-input">
            <button type="button" data-pf-delta="-1" aria-label="1g 빼기">−</button>
            <span class="qty-field">
              <input id="pf-grams" type="number" inputmode="numeric" min="1" step="1" value="${esc(state.pf.grams)}" aria-label="수량(g)">
              <span class="qty-unit" aria-hidden="true">g</span>
            </span>
            <button type="button" data-pf-delta="1" aria-label="1g 더하기">＋</button>
          </div>
          <div class="quick-chips">
            ${[1, 5, 10].map((n) => `<button type="button" data-pf-set="${n}">${n}g</button>`).join('')}
            ${side === 'buy' ? `<button type="button" data-pf-set="max">최대 ${fmtNum(maxG)}g</button>` : `<button type="button" data-pf-set="all">보유 전량 ${fmtNum(a.grams)}g</button>`}
          </div>
        </div>
        <div class="preview" id="pf-preview">${previewHTML(pv, data)}</div>
        <div id="pf-block">${blockMsg ? `<div class="notice-inline ${blockMsg.cls}">${esc(blockMsg.text)}</div>` : ''}</div>
        <div class="btn-row" style="margin-top:12px">
          <button class="btn ${side === 'buy' ? 'btn-buy' : 'btn-sell'} btn-block" id="pf-submit" type="button" ${submitDisabled ? 'disabled' : ''}>${side === 'buy' ? '매수 주문' : '매도 주문'} · ${fmtNum(pv.total)}원</button>
          ${side === 'sell' && a.grams > 0 ? `<button class="btn" id="pf-sell-all" type="button" ${todayTraded || !canTradeMarket ? 'disabled' : ''}>전량 매도</button>` : ''}
        </div>
      </section>

      <section class="card acct-card">
        <div class="card-head"><h2 class="card-title">계좌 설정</h2></div>
        <div class="field">
          <label for="pf-seed">초기 시드 (원)</label>
          <div class="seed-row"><input class="input num" id="pf-seed" type="number" min="1000000" max="1000000000" step="100000" value="${a.seed_krw}"><button class="btn" id="pf-seed-apply" type="button">적용</button></div>
          <span class="hint">1,000,000 ~ 1,000,000,000원 · 변경 시 계좌 초기화</span>
        </div>
        <div class="btn-row mt">
          <button class="btn btn-danger-ghost" id="pf-reset" type="button">계좌 초기화</button>
          ${todayTraded ? '<button class="btn" id="pf-reset-daily2" type="button">오늘 매매 한도 리셋</button>' : ''}
        </div>
        <div class="kv-list mt acct-kv">
          <div class="kv-row"><span class="k">보유 평단</span><span class="v num"><span class="nowrap">${a.grams > 0 ? `${fmtNum(a.avg_cost)}원` : '—'}</span></span></div>
          <div class="kv-row"><span class="k">손익분기 기준가</span><span class="v num"><span class="nowrap">${be}</span><small>현재 기준가 1g 매수 → 매도 기준</small></span></div>
          ${holdBe ? `<div class="kv-row"><span class="k">보유 평단 본전가</span><span class="v num"><span class="nowrap">${holdBe}</span><small>보유 ${fmtNum(a.grams)}g · 평단 ${fmtNum(a.avg_cost)}원 기준</small></span></div>` : ''}
          <div class="kv-row"><span class="k">수수료 (매수/매도)</span><span class="v num">각 0.22%</span></div>
          <div class="kv-row"><span class="k">슬리피지</span><span class="v num">${data.settings.slippage_enabled ? `${data.settings.slippage_pct}% · 최소 ${data.settings.slippage_min_krw}원` : 'OFF'}</span></div>
        </div>
        <div class="inline-note acct-note">${freeFill ? '자유 체결 ON — 장외에도 현재 기준가로 체결됩니다.' : '자유 체결 OFF — 평일 09:00~15:30 장중에만 체결됩니다.'}</div>
      </section>
    </div>

    <section class="card">
      <div class="card-head"><h2 class="card-title">거래 내역</h2><span class="card-meta">${trades.length}건</span></div>
      ${trades.length ? `<div class="scroll-hint">← 표를 좌우로 밀어 전체 보기 →</div><div class="table-wrap scroll-x pf-trades-wrap" tabindex="0" role="region" aria-label="거래 내역 표"><table class="tbl pf-trades-tbl">
        <thead><tr><th>일시</th><th class="c">구분</th><th class="r">수량</th><th class="r">기준가</th><th class="r">슬리피지</th><th class="r">체결가</th><th class="r">금액</th><th class="r">수수료</th><th class="r">실현손익</th><th class="r">결제/수령</th><th class="r">현금 잔고</th></tr></thead>
        <tbody>${tradeRows}</tbody></table></div>` : '<div class="tbl-empty">아직 거래 내역이 없습니다. 위 주문에서 첫 1g 매수를 해 보세요.</div>'}
    </section>
  </section>`;
}

function wirePortfolio(data) {
  if (data.auth_required || !data.account) { wireAuthButtons(document); return; }
  const side = state.pf.side;
  const updatePreview = () => {
    const pv = portfolioPreview(data, state.pf.side, state.pf.grams);
    const box = $('#pf-preview');
    if (box) box.innerHTML = previewHTML(pv, data);
    const a = data.account;
    const ms = localMarketStatus();
    const freeFill = Number(a.free_fill) === 1;
    const canTradeMarket = ms.open || freeFill;
    const todayTraded = a.today_traded;
    const guard = false;
    void guard;
    let blockMsg = null;
    if (todayTraded) blockMsg = { cls: 'notice-up', text: '오늘은 이미 1회 매매했습니다. 하루 최대 1회 제한 — 내일 다시 가능합니다.' };
    else if (!canTradeMarket) blockMsg = { cls: 'notice-warn', text: `장외 시간입니다(${ms.label}). '자유 체결'을 켜면 언제든 체결됩니다.` };
    else if (pv.over) blockMsg = { cls: 'notice-muted', text: side === 'buy' ? '수량을 1g 이상 정수로 입력하세요.' : '매도 수량을 1g 이상 정수로 입력하세요.' };
    else if (pv.insufficient) blockMsg = side === 'buy' ? { cls: 'notice-up', text: `현금 부족: 총 결제액 ${fmtWon(pv.total)} > 보유 현금 ${fmtWon(a.cash_krw)}.` } : { cls: 'notice-up', text: `보유 수량 부족: ${fmtNum(pv.grams)}g > 보유 ${fmtNum(a.grams)}g.` };
    const blk = $('#pf-block');
    if (blk) blk.innerHTML = blockMsg ? `<div class="notice-inline ${blockMsg.cls}">${esc(blockMsg.text)}</div>` : '';
    const submit = $('#pf-submit');
    if (submit) {
      submit.disabled = todayTraded || !canTradeMarket || pv.over || pv.insufficient;
      submit.textContent = `${side === 'buy' ? '매수 주문' : '매도 주문'} · ${fmtNum(pv.total)}원`;
    }
  };
  $$('[data-open-login]').forEach((b) => { b.onclick = async () => { if (await openLoginModal()) await refreshCurrent(true); }; });
  wireAuthButtons(document);
  $$('[data-pf-side]').forEach((b) => {
    b.onclick = () => {
      state.pf.side = b.dataset.pfSide;
      if (state.pf.side === 'sell') state.pf.grams = Math.min(Math.max(1, state.pf.grams), Math.max(1, data.account.grams || 1));
      if (state.portfolio) renderTab('portfolio', state.portfolio);
    };
  });
  $$('[data-pf-delta]').forEach((b) => {
    b.onclick = () => {
      state.pf.grams = Math.max(1, Math.trunc((Number(state.pf.grams) || 1) + Number(b.dataset.pfDelta)));
      const inp = $('#pf-grams'); if (inp) inp.value = state.pf.grams;
      updatePreview();
    };
  });
  $$('[data-pf-set]').forEach((b) => {
    b.onclick = () => {
      const v = b.dataset.pfSet;
      if (v === 'all') state.pf.grams = Math.max(1, data.account.grams || 1);
      else if (v === 'max') state.pf.grams = Math.max(1, E.maxBuyGrams(data.account.cash_krw, E.slippageAdjust(data.price.ref, 'buy', data.settings.slippage_enabled, data.settings.slippage_pct, data.settings.slippage_min_krw).fill));
      else state.pf.grams = Number(v);
      const inp = $('#pf-grams'); if (inp) inp.value = state.pf.grams;
      updatePreview();
    };
  });
  const inp = $('#pf-grams');
  if (inp) inp.oninput = () => { state.pf.grams = Math.max(0, Math.trunc(Number(inp.value) || 0)); updatePreview(); };
  const submit = $('#pf-submit');
  if (submit) submit.onclick = async () => {
    if (!(await ensureLogin('주문·계좌 설정은 로그인 후 가능합니다.'))) return;
    const pv = portfolioPreview(data, state.pf.side, state.pf.grams);
    const isBuy = state.pf.side === 'buy';
    const ok = await confirmModal({
      title: isBuy ? '매수 주문 확인' : '매도 주문 확인',
      body: `<b>${isBuy ? '매수' : '매도'} ${fmtNum(pv.grams)}g</b> · 기준가 ${fmtNum(pv.ref)}원 → 체결가 ${fmtNum(pv.fill)}원<br>${isBuy ? '총 결제액' : '실수령액'} <b>${fmtNum(pv.total)}원</b> (수수료 ${fmtNum(pv.fee)}원) — 모의 주문입니다.`,
      confirmLabel: isBuy ? '매수 주문' : '매도 주문',
    });
    if (!ok) return;
    submit.disabled = true;
    try {
      const res = await adoptPortfolioPost(await api('/api/portfolio', { method: 'POST', body: JSON.stringify({ action: state.pf.side === 'buy' ? 'buy' : 'sell', grams: Math.trunc(state.pf.grams), preview_ref_price: Math.trunc(pv.ref) }) }));
      toast(res.message || '주문이 체결되었습니다.', 'ok');
      renderTab('portfolio', res);
    } catch (e) {
      await onWriteError(e);
      try { state.portfolio = await api('/api/portfolio'); } catch (e2) { /* ignore */ }
      renderTab('portfolio', state.portfolio);
    }
  };
  const sellAll = $('#pf-sell-all');
  if (sellAll) sellAll.onclick = async () => {
    if (!(await ensureLogin('주문·계좌 설정은 로그인 후 가능합니다.'))) return;
    const ok = await confirmModal({
      title: '보유 전량 매도 확인',
      body: `<b>보유 ${fmtNum(data.account.grams)}g 전량</b>을 현재 기준가로 매도합니다. 계속할까요?`,
      confirmLabel: '전량 매도',
    });
    if (!ok) return;
    sellAll.disabled = true;
    try {
      const res = await adoptPortfolioPost(await api('/api/portfolio', { method: 'POST', body: JSON.stringify({ action: 'sell_all', preview_ref_price: Math.trunc(data.price.ref) }) }));
      toast(res.message || '전량 매도 완료.', 'ok');
      renderTab('portfolio', res);
    } catch (e) { await onWriteError(e); if (state.portfolio) renderTab('portfolio', state.portfolio); }
  };
  const freeToggle = $('#pf-free-fill');
  if (freeToggle) freeToggle.onchange = async () => {
    if (!(await ensureLogin('주문·계좌 설정은 로그인 후 가능합니다.'))) { freeToggle.checked = !freeToggle.checked; return; }
    try {
      const res = await adoptPortfolioPost(await api('/api/portfolio', { method: 'POST', body: JSON.stringify({ action: 'set_free_fill', value: freeToggle.checked }) }));
      toast(res.message, 'ok');
      renderTab('portfolio', res);
    } catch (e) { freeToggle.checked = !freeToggle.checked; await onWriteError(e); }
  };
  const resetDaily = async () => {
    if (!(await ensureLogin('주문·계좌 설정은 로그인 후 가능합니다.'))) return;
    try {
      const res = await adoptPortfolioPost(await api('/api/portfolio', { method: 'POST', body: JSON.stringify({ action: 'reset_daily' }) }));
      toast(res.message, 'ok'); renderTab('portfolio', res);
    } catch (e) { await onWriteError(e); }
  };
  ['#pf-reset-daily', '#pf-reset-daily2'].forEach((sel) => { const el = $(sel); if (el) el.onclick = resetDaily; });
  const resetBtn = $('#pf-reset');
  if (resetBtn) resetBtn.onclick = async () => {
    if (!(await ensureLogin('주문·계좌 설정은 로그인 후 가능합니다.'))) return;
    const ok = await confirmModal({ title: '계좌 초기화', body: `보유 금과 거래 내역을 모두 지우고 <b>${fmtWon(data.account.seed_krw)}</b> 시드로 되돌립니다. 계속할까요?`, confirmLabel: '초기화', danger: true });
    if (!ok) return;
    try {
      const res = await adoptPortfolioPost(await api('/api/portfolio', { method: 'POST', body: JSON.stringify({ action: 'reset' }) }));
      state.pf.grams = 1; toast(res.message, 'ok'); renderTab('portfolio', res);
    } catch (e) { await onWriteError(e); }
  };
  const seedApply = $('#pf-seed-apply');
  if (seedApply) seedApply.onclick = async () => {
    if (!(await ensureLogin('주문·계좌 설정은 로그인 후 가능합니다.'))) return;
    const seed = Math.trunc(Number($('#pf-seed').value));
    if (!Number.isFinite(seed) || seed < 1000000 || seed > 1000000000) { toast('초기 시드는 1,000,000원 ~ 1,000,000,000원 범위여야 합니다.', 'err'); return; }
    const ok = await confirmModal({ title: '초기 시드 변경', body: `시드를 <b>${fmtWon(seed)}</b>으로 바꾸고 계좌를 초기화합니다(거래 내역 삭제). 계속할까요?`, confirmLabel: '적용', danger: true });
    if (!ok) return;
    try {
      const res = await adoptPortfolioPost(await api('/api/portfolio', { method: 'POST', body: JSON.stringify({ action: 'set_seed', seed_krw: seed }) }));
      state.pf.grams = 1;
      // v2.1.2/2.1.3 — 초기 시드가 바뀌면 데스크·자동매매·백테스트도 새 시드 기준으로 다시 계산되게 캐시를 비운다.
      invalidateSeedViews();
      syncBacktestSeed(res.account && res.account.seed_krw !== undefined ? res.account.seed_krw : seed);
      toast(res.message, 'ok'); renderTab('portfolio', res);
    } catch (e) { await onWriteError(e); }
  };
}

// ---------------------------------------------------------------------------
// 백테스트 (과거 참고)
// ---------------------------------------------------------------------------
function btDefaultParams(data) {
  const d = data.defaults || {};
  const dfltCap = Number(d.initial_capital);
  return {
    // v2.1.3 — 로그인 사용자 초기 시드(display_seed)가 기본 초기 시드, 미로그인 10,000,000원
    initial_capital: Number.isFinite(dfltCap) && dfltCap > 0 ? dfltCap : displaySeedOf(data),
    fee_guard_margin_pct: d.fee_guard_margin_pct ?? 1.0,
    take_profit_pct: d.take_profit_pct ?? 5.0,
    stop_loss_pct: d.stop_loss_pct ?? 3.0,
    pause_resume_days: d.pause_resume_days ?? 10,
  };
}
function btIsDefault(data) {
  const p = state.btParams || {}; const d = btDefaultParams(data);
  return Math.abs(p.initial_capital - d.initial_capital) < 1
    && Math.abs(p.fee_guard_margin_pct - d.fee_guard_margin_pct) < 1e-6
    && Math.abs(p.take_profit_pct - d.take_profit_pct) < 1e-6
    && Math.abs(p.stop_loss_pct - d.stop_loss_pct) < 1e-6
    && Number(p.pause_resume_days) === Number(d.pause_resume_days);
}
function btRun(data, params) {
  const days = data.prices.map((p) => ({ date: p.d, price: p.p, quant_score: p.q, vol20_pct: p.v }));
  return E.runBacktest(days, {
    ...params,
    // v2.4.0 — 내 매매 성향(미로그인·미설정은 균형)으로 백테스트
    profile: (data.defaults && data.defaults.profile) || 'balanced',
    slippage_enabled: data.defaults.slippage_enabled,
    slippage_pct: data.defaults.slippage_pct,
    slippage_min_krw: data.defaults.slippage_min_krw,
    rules: data.defaults.rules,
  });
}
function btViewModel(resultOrData) {
  if (resultOrData.results && resultOrData.equity_curves) {
    const results = {};
    STRATEGY_IDS.forEach((sid) => { results[sid] = resultOrData.results[sid]; });
    const dates = resultOrData.equity_curves.buy_hold.map((p) => p.date);
    const equity = dates.map((dt, i) => {
      const row = { date: dt };
      STRATEGY_IDS.forEach((sid) => { row[sid] = resultOrData.equity_curves[sid][i].equity; });
      return row;
    });
    const trades = STRATEGY_IDS.flatMap((sid) => resultOrData.trades[sid].map((t, i) => ({
      ...t, strategy_id: sid, strategy_name: resultOrData.results[sid].name || SID_NAME[sid] || formatReasonKo(sid, '전략'), id: `${sid}-${i}`, trade_date: t.date, seq: i + 1,
    })));
    trades.sort((a, b) => String(a.trade_date || '').localeCompare(String(b.trade_date || '')) || (SID_ORDER[a.strategy_id] ?? 9) - (SID_ORDER[b.strategy_id] ?? 9) || (a.seq || 0) - (b.seq || 0));
    return { results, equity, trades, start_date: resultOrData.start_date, end_date: resultOrData.end_date, trading_days: resultOrData.trading_days, params: resultOrData.params };
  }
  const results = {};
  (resultOrData.results || []).forEach((x) => { results[x.strategy_id] = x; });
  const nameBySid = {}; Object.values(results).forEach((r) => { nameBySid[r.strategy_id] = r.name; });
  const trades = (resultOrData.trades || []).map((t) => ({ ...t, strategy_name: nameBySid[t.strategy_id] || t.strategy_id }));
  trades.sort((a, b) => String(a.trade_date || '').localeCompare(String(b.trade_date || '')) || (SID_ORDER[a.strategy_id] ?? 9) - (SID_ORDER[b.strategy_id] ?? 9) || (Number(a.seq) || 0) - (Number(b.seq) || 0));
  return { results, equity: resultOrData.equity || [], trades, start_date: resultOrData.run?.start_date, end_date: resultOrData.run?.end_date, trading_days: resultOrData.run?.trading_days, params: resultOrData.run?.params };
}
function btStrategyCardHTML(r, isDefault) {
  const rc = retCls(r.return_pct);
  const pause = r.pause_meta;
  return `<article class="bot-row">
    <div class="bot-row-top">
      <span class="bot-name">${esc(r.name)}</span>
      ${r.badge ? `<span class="bot-tag ${r.badge === '핵심 추천' ? 'is-gold' : ''}">${esc(r.badge)}</span>` : ''}
      ${isDefault ? '<span class="bot-tag">기본 설정</span>' : ''}
    </div>
    <div class="bot-row-mid">
      <div class="bot-equity num">${fmtNum(r.final_value)}<span class="won">원</span></div>
      <span class="ret-pill ${rc} num">${arrow(r.return_pct)} ${fmtPct(r.return_pct, 2)}</span>
    </div>
    <div class="bot-meta num">${[
      `순손익 ${fmtSigned(r.net_profit_krw)}원`, `수수료 ${fmtNum(r.total_fees_krw)}원`, `거래 ${r.trade_count}건`,
      `승률 ${r.win_rate_pct === null || r.win_rate_pct === undefined ? '—' : `${r.win_rate_pct}%`}`,
      `최대낙폭 ${fmtMdd(r.mdd_pct)}`,
      `Alpha <span class="${retCls(r.alpha_pct || 0)}">${fmtSigned(r.alpha_pct, 2)}%p</span>`,
      `최종 보유 ${fmtNum(r.final_grams)}g`,
    ].map((x) => `<span class="bm">${x}</span>`).join('')}</div>
    ${pause ? `<div class="inline-note">서킷 정지: <b>${esc(pause.at || '')}</b> (${esc(formatReasonKo(pause.code || '', '서킷 정지'))})${pause.resumed_at ? ` → <b>${esc(pause.resumed_at)}</b> 재개(새 기준선)` : ' — 이후 거래 중단·보유 유지'}</div>` : ''}
  </article>`;
}

function btResultsInnerHTML(result, data) {
  const vm = btViewModel(result);
  const isDefault = btIsDefault(data);
  const dates = vm.equity.map((r) => r.date);
  const seriesDefs = STRATEGY_IDS.map((sid) => ({ key: sid, name: vm.results[sid]?.name || SID_NAME[sid] || formatReasonKo(sid, '전략'), color: CHART_COLORS[sid], values: vm.equity.map((r) => r[sid]) }));
  const btHistAll = buildBacktestHistory(vm);
  const resultsById = {}; STRATEGY_IDS.forEach((sid) => { resultsById[sid] = vm.results[sid]; });
  let deltaNote = '';
  if (state.btBaseResult && !isDefault) {
    const d = STRATEGY_IDS.map((sid) => {
      const b = state.btBaseResult.results[sid]?.return_pct ?? 0; const c = vm.results[sid]?.return_pct ?? 0;
      return `${vm.results[sid].name.replace(' · 기준선', '')} ${(c - b) >= 0 ? '+' : ''}${(c - b).toFixed(2)}%p`;
    }).join(' · ');
    deltaNote = `<div class="delta-note">기본 설정 대비 수익률 변화: <b>${esc(d)}</b></div>`;
  }
  const ordered = STRATEGY_IDS.slice().sort((a, b) => (vm.results[b]?.return_pct ?? -1e9) - (vm.results[a]?.return_pct ?? -1e9));
  return `<section class="card">
    <div class="card-head"><h2 class="card-title">전략별 성과</h2><span class="card-meta">수익률 순 · 전일 신호 → 당일 체결</span></div>
    ${deltaNote}
    <div class="bot-list">${ordered.map((sid) => btStrategyCardHTML(vm.results[sid], isDefault)).join('')}</div>
  </section>
  <section class="card">
    <div class="card-head"><h2 class="card-title">자산 곡선 · 수수료</h2><span class="card-meta">평가 기준 ${fmtNum(state.btParams.initial_capital)}원</span></div>
    <div class="chart-wrap">${multiLineChart(dates, seriesDefs, { height: 280, includeBaseline: state.btParams.initial_capital, ariaLabel: '과거 백테스트 자산 곡선' })}</div>
    <div class="legend">${seriesDefs.map((s) => `<span class="legend-item"><i class="legend-swatch" style="background:${s.color}"></i>${esc(s.name)} <span class="v num">${fmtPct(vm.results[s.key]?.return_pct ?? 0, 2)}</span></span>`).join('')}</div>
    <details class="fold"><summary>누적 지불 수수료 비교</summary><div class="fold-body">${feeBarsHTML(resultsById)}</div></details>
  </section>
  <section class="card" id="bt-history">
    <div class="card-head hist-head"><h2 class="card-title">과거 참고 체결 이력</h2><span class="card-meta">${btHistAll.length}건 · 시간순(오래된→최신)</span></div>
    <div id="bt-history-filters" class="filter-bar">${historyFilterBarHTML(state.btFilter, btHistAll, 'bt')}</div>
    <div id="bt-history-body">${historyBodyHTML(btHistAll, state.btFilter, { ariaLabel: '과거 참고 체결 이력 표' })}</div>
  </section>`;
}

// v2.2.6 — 백테스트 '서킷 발동 후 자동 재개' 커스텀 드롭다운 (OS 네이티브 select 팝업 교체)
// 옵션 값·라벨 4종은 기존 resumeOpts 그대로다. 문서(document) 리스너는 bindBtSelectGlobal()에서 한 번만 등록한다.
const BT_RESUME_OPTS = [[0, '재개 안 함 (기간 끝까지 정지)'], [5, '5거래일 냉각 후 재개'], [10, '10거래일 냉각 후 재개 (기본)'], [20, '20거래일 냉각 후 재개']];
const BT_SELECT_ARROW = '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M3.5 6 8 10.5 12.5 6"/></svg>';
const BT_SELECT_CHECK = '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M3 8.4 6.6 12 13 4.6"/></svg>';
let btSelectDocBound = false;
let btSelectActiveIndex = -1;

function btResumeLabel(value) {
  const hit = BT_RESUME_OPTS.find(([v]) => Number(v) === Number(value));
  return hit ? hit[1] : BT_RESUME_OPTS[2][1];
}

function btResumeSelectHTML(current, opts = BT_RESUME_OPTS) {
  const cur = Number(current);
  return `<div class="gsd-select" id="bt-resume-select" data-value="${cur}">
    <button class="gsd-select-trigger" id="bt-resume" type="button" aria-haspopup="listbox" aria-expanded="false" aria-controls="bt-resume-menu" aria-labelledby="bt-resume-label bt-resume-value">
      <span class="gsd-select-value" id="bt-resume-value">${esc(btResumeLabel(cur))}</span>
      <span class="gsd-select-arrow" aria-hidden="true">${BT_SELECT_ARROW}</span>
    </button>
    <ul class="gsd-select-menu" id="bt-resume-menu" role="listbox" aria-labelledby="bt-resume-label" tabindex="-1" hidden>
      ${opts.map(([v, l]) => {
        const sel = Number(v) === cur;
        return `<li class="gsd-select-option${sel ? ' is-selected' : ''}" id="bt-resume-opt-${v}" role="option" data-value="${v}" aria-selected="${sel}" tabindex="-1"><span class="gsd-select-opt-label">${esc(l)}</span><span class="gsd-select-check" aria-hidden="true">${BT_SELECT_CHECK}</span></li>`;
      }).join('')}
    </ul>
  </div>`;
}

function btSelectParts() {
  const wrap = $('#bt-resume-select');
  if (!wrap) return null;
  const trigger = $('.gsd-select-trigger', wrap);
  const menu = $('.gsd-select-menu', wrap);
  if (!trigger || !menu) return null;
  return { wrap, trigger, menu, value: $('.gsd-select-value', wrap), options: $$('.gsd-select-option', menu) };
}

function btSelectSetActive(parts, index, { focus = false } = {}) {
  const n = parts.options.length;
  if (!n) return;
  const i = ((index % n) + n) % n;
  btSelectActiveIndex = i;
  parts.options.forEach((o, k) => o.classList.toggle('is-active', k === i));
  if (focus) parts.options[i].focus({ preventScroll: true });
}

function btSelectOpen(parts) {
  const cur = Number(parts.wrap.dataset.value);
  const idx = parts.options.findIndex((o) => Number(o.dataset.value) === cur);
  parts.menu.hidden = false;
  parts.wrap.classList.add('is-open');
  parts.trigger.setAttribute('aria-expanded', 'true');
  btSelectSetActive(parts, idx >= 0 ? idx : 0, { focus: true });
}

function btSelectClose({ focusTrigger = false } = {}) {
  const parts = btSelectParts();
  if (!parts) return;
  const wasOpen = !parts.menu.hidden;
  parts.menu.hidden = true;
  parts.wrap.classList.remove('is-open');
  parts.trigger.setAttribute('aria-expanded', 'false');
  parts.options.forEach((o) => o.classList.remove('is-active'));
  btSelectActiveIndex = -1;
  if (wasOpen && focusTrigger) parts.trigger.focus({ preventScroll: true });
}

/** 트리거 라벨·선택(체크) 상태를 값에 맞춰 동기화한다. 기본값으로 초기화 때도 호출한다. */
function updateBtResumeSelect(value) {
  const parts = btSelectParts();
  if (!parts) return;
  const v = Number(value);
  parts.wrap.dataset.value = String(v);
  if (parts.value) parts.value.textContent = btResumeLabel(v);
  parts.options.forEach((o) => {
    const on = Number(o.dataset.value) === v;
    o.setAttribute('aria-selected', String(on));
    o.classList.toggle('is-selected', on);
  });
}

/** 바깥 클릭·Escape 닫기용 문서 리스너. 앱 수명 동안 한 번만 등록해 탭 전환·재렌더 때 중복되지 않는다. */
function bindBtSelectGlobal() {
  if (btSelectDocBound) return;
  btSelectDocBound = true;
  const closeIfOutside = (ev) => {
    const parts = btSelectParts();
    if (!parts || parts.menu.hidden) return;
    if (!parts.wrap.contains(ev.target)) btSelectClose();
  };
  document.addEventListener('pointerdown', closeIfOutside, true);
  document.addEventListener('click', closeIfOutside, true);
  document.addEventListener('focusin', closeIfOutside);
  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    const parts = btSelectParts();
    if (!parts || parts.menu.hidden) return;
    ev.preventDefault();
    btSelectClose({ focusTrigger: true });
  });
}

function wireBtResumeSelect(wrap, onPick) {
  const trigger = $('.gsd-select-trigger', wrap);
  const menu = $('.gsd-select-menu', wrap);
  if (!trigger || !menu) return;
  const parts = { wrap, trigger, menu, value: $('.gsd-select-value', wrap), options: $$('.gsd-select-option', menu) };
  const pick = (opt) => {
    if (!opt) return;
    const v = Number(opt.dataset.value);
    updateBtResumeSelect(v);
    btSelectClose({ focusTrigger: true });
    onPick(v);
  };
  trigger.onclick = () => {
    if (menu.hidden) btSelectOpen(parts);
    else btSelectClose({ focusTrigger: true });
  };
  trigger.onkeydown = (ev) => {
    const k = ev.key;
    if (k === 'ArrowDown' || k === 'ArrowUp' || k === 'Enter' || k === ' ' || k === 'Spacebar') {
      ev.preventDefault();
      if (menu.hidden) btSelectOpen(parts);
      else if (k === 'Enter' || k === ' ' || k === 'Spacebar') pick(parts.options[btSelectActiveIndex]);
      else btSelectSetActive(parts, btSelectActiveIndex + (k === 'ArrowDown' ? 1 : -1), { focus: true });
    } else if (k === 'Escape' && !menu.hidden) {
      ev.preventDefault();
      ev.stopPropagation();
      btSelectClose({ focusTrigger: true });
    }
  };
  menu.onkeydown = (ev) => {
    const k = ev.key;
    const n = parts.options.length;
    if (k === 'ArrowDown' || k === 'ArrowUp' || k === 'Home' || k === 'End') {
      ev.preventDefault();
      let i = btSelectActiveIndex;
      if (k === 'ArrowDown') i = (i + 1 + n) % n;
      else if (k === 'ArrowUp') i = (i - 1 + n) % n;
      else if (k === 'Home') i = 0;
      else i = n - 1;
      btSelectSetActive(parts, i, { focus: true });
    } else if (k === 'Enter' || k === ' ' || k === 'Spacebar') {
      ev.preventDefault();
      pick(parts.options[btSelectActiveIndex]);
    } else if (k === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      btSelectClose({ focusTrigger: true });
    } else if (k === 'Tab') {
      btSelectClose();
    }
  };
  parts.options.forEach((opt) => {
    opt.onclick = () => pick(opt);
    opt.onmousedown = (ev) => ev.preventDefault();
  });
}

function renderBacktest(data) {
  const seed = displaySeedOf(data);
  const def = btDefaultParams(data);
  if (!state.btParams) state.btParams = { ...def };
  const seedChanged = state.btSeedRef !== seed;
  if (seedChanged) {
    // v2.1.3 — 로그인·회원가입·로그아웃·초기 시드 변경 직후: 초기 시드만 새 기준 시드로 맞추고 나머지 조정값은 유지한다.
    state.btParams = { ...state.btParams, initial_capital: def.initial_capital };
    state.btSeedRef = seed;
  }
  if (seedChanged || state.btDaysRef !== data.prices.length || !state.btBaseResult) {
    state.btDaysRef = data.prices.length;
    state.btDefaults = def;
    state.btBaseResult = btRun(data, def);
    state.btResult = null;
  }
  if (!state.btResult) state.btResult = btRun(data, state.btParams);
  const ob = state.btParams;
  const capMin = Number(data.defaults?.initial_capital_min) > 0 ? Number(data.defaults.initial_capital_min) : 1000000;
  const capMax = Math.max(Number(data.defaults?.initial_capital_max) || 100000000, 100000000, seed);
  const tpMin = Number(data.defaults?.take_profit_min_pct) > 0 ? Number(data.defaults.take_profit_min_pct) : 0.5;
  const tpMax = Number(data.defaults?.take_profit_max_pct) > 0 ? Number(data.defaults.take_profit_max_pct) : 30;
  const slMin = Number(data.defaults?.stop_loss_min_pct) > 0 ? Number(data.defaults.stop_loss_min_pct) : 0.5;
  const slMax = Number(data.defaults?.stop_loss_max_pct) > 0 ? Number(data.defaults.stop_loss_max_pct) : 20;
  const resumeOpts = BT_RESUME_OPTS;
  return `<section class="page">
    <header class="page-head">
      <div>
        <div class="page-eyebrow">과거 데이터 기준</div>
        <h1>백테스트</h1>
        <p class="page-desc">${esc(data.run?.start_date || state.btBaseResult?.start_date || '')} ~ ${esc(data.run?.end_date || state.btBaseResult?.end_date || '')} · ${data.run?.trading_days || data.prices.length}거래일 · 전일 신호로 당일 체결합니다.</p>
      </div>
      <button class="btn btn-sm btn-primary" data-goto="forward" type="button">자동매매 현황 →</button>
    </header>

    <section class="card">
      <div class="card-head">
        <h2 class="card-title">파라미터</h2><span class="card-meta">바꾸면 즉시 재계산</span>
        <button class="text-link" id="bt-reset" type="button" style="margin-left:auto">기본값으로</button>
      </div>
      <div class="form-grid">
        <div class="field slider-row">
          <div class="top"><span class="name">초기 시드</span><span class="value" id="bt-v-cap">${fmtNum(ob.initial_capital)}원</span></div>
          <input type="range" id="bt-cap" min="${capMin}" max="${capMax}" step="1000000" value="${ob.initial_capital}" aria-label="초기 시드">
        </div>
        <div class="field slider-row">
          <div class="top"><span class="name">수수료 방어 안전마진</span><span class="value" id="bt-v-margin">${Number(ob.fee_guard_margin_pct).toFixed(1)}%</span></div>
          <input type="range" id="bt-margin" min="0" max="3" step="0.1" value="${ob.fee_guard_margin_pct}" aria-label="안전마진">
        </div>
        <div class="field slider-row">
          <div class="top"><span class="name">익절 (%) · 분할·모멘텀</span><span class="value" id="bt-v-tp">+${Number(ob.take_profit_pct).toFixed(1)}%</span></div>
          <input type="range" id="bt-tp" min="${tpMin}" max="${tpMax}" step="0.5" value="${ob.take_profit_pct}" aria-label="익절">
        </div>
        <div class="field slider-row">
          <div class="top"><span class="name">손절 (%) · 분할·모멘텀</span><span class="value" id="bt-v-sl">-${Number(ob.stop_loss_pct).toFixed(1)}%</span></div>
          <input type="range" id="bt-sl" min="${slMin}" max="${slMax}" step="0.5" value="${ob.stop_loss_pct}" aria-label="손절">
        </div>
        <div class="field">
          <label for="bt-resume" id="bt-resume-label">서킷 발동 후 자동 재개</label>
          ${btResumeSelectHTML(ob.pause_resume_days, resumeOpts)}
          <span class="hint">냉각 후 현재 자산을 새 기준선으로 재개</span>
        </div>
      </div>
      <div class="inline-note">슬리피지 ${data.defaults.slippage_enabled ? `${data.defaults.slippage_pct}% (최소 ${data.defaults.slippage_min_krw}원)` : '미적용'} · 리스크: 총손실 -${data.defaults.rules.circuit_loss_pct}% / MDD -${data.defaults.rules.circuit_mdd_pct}% 정지, 방어 -${data.defaults.rules.defensive_loss_pct}%, 수수료 ${data.defaults.rules.fee_window_days}거래일 ${data.defaults.rules.fee_brake_pct}% 브레이크.</div>
    </section>

    <div id="bt-results">${btResultsInnerHTML(state.btResult, data)}</div>
  </section>`;
}

function wireBtResultControls(data) {
  const rerender = () => {
    const box = $('#bt-results');
    if (box) { box.innerHTML = btResultsInnerHTML(state.btResult || btRun(data, state.btParams), data); wireBtResultControls(data); }
  };
  wireHistoryFilters();
}
function wireBacktest(data) {
  const recompute = () => {
    state.btResult = btRun(data, state.btParams);
    const box = $('#bt-results');
    if (box) { box.innerHTML = btResultsInnerHTML(state.btResult, data); wireBtResultControls(data); }
  };
  let t = null;
  const bindSlider = (id, key, fmt) => {
    const el = $(id);
    if (!el) return;
    el.oninput = () => {
      const v = Number(el.value);
      state.btParams[key] = v;
      const lbl = { initial_capital: '#bt-v-cap', fee_guard_margin_pct: '#bt-v-margin', take_profit_pct: '#bt-v-tp', stop_loss_pct: '#bt-v-sl' }[key];
      const l = $(lbl);
      if (l) l.textContent = fmt(v);
      clearTimeout(t); t = setTimeout(recompute, 110);
    };
  };
  bindSlider('#bt-cap', 'initial_capital', (v) => `${fmtNum(v)}원`);
  bindSlider('#bt-margin', 'fee_guard_margin_pct', (v) => `${v.toFixed(1)}%`);
  bindSlider('#bt-tp', 'take_profit_pct', (v) => `+${v.toFixed(1)}%`);
  bindSlider('#bt-sl', 'stop_loss_pct', (v) => `-${v.toFixed(1)}%`);
  bindBtSelectGlobal();
  const resumeBox = $('#bt-resume-select');
  if (resumeBox) wireBtResumeSelect(resumeBox, (v) => {
    state.btParams.pause_resume_days = v;
    recompute();
  });
  const reset = $('#bt-reset');
  if (reset) reset.onclick = () => {
    state.btParams = btDefaultParams(data);
    state.btResult = btRun(data, state.btParams);
    state.btFilter = { strategy: 'all', kind: 'all' };
    // v2.2.6 — 커스텀 드롭다운 표시 라벨·선택 상태도 기본값으로 동기화한 뒤 다시 그린다.
    updateBtResumeSelect(state.btParams.pause_resume_days);
    renderTab('backtest', data);
  };
  wireBtResultControls(data);
}

// ---------------------------------------------------------------------------
// 뉴스
// ---------------------------------------------------------------------------
// title_ko(한국어 제목)가 있으면 한글 제목을 우선 표시하고, 없으면 원제(영문) + 출처·감성 칩을 그대로 표시한다.
function newsTitleKo(n) {
  const ko = n && n.title_ko !== null && n.title_ko !== undefined ? String(n.title_ko).trim() : '';
  return ko;
}
function newsTitleLang(n, text) {
  if (n && (n.lang === 'ko' || n.lang === 'en')) return n.lang;
  return /[가-힣]/.test(String(text || '')) ? 'ko' : 'en';
}

function renderNews(data) {
  const filt = state.newsFilter;
  const items = (data.items || []).filter((n) => {
    if (filt.lang !== 'all' && n.lang !== filt.lang) return false;
    if (filt.sentiment === 'pos' && n.sentiment_score < 15) return false;
    if (filt.sentiment === 'neg' && n.sentiment_score > -15) return false;
    if (filt.sentiment === 'neu' && (n.sentiment_score >= 15 || n.sentiment_score <= -15)) return false;
    return true;
  });
  const shownItems = items.slice(0, state.newsLimit);
  const remaining = items.length - shownItems.length;
  // v2.0.3: 뉴스 탭 상단 요약 4카드 + 한 줄 필터/감성 분포 바
  const c = data.counts || {};
  const nAll = Number(c.all) || 0, nPos = Number(c.pos) || 0, nNeu = Number(c.neu) || 0, nNeg = Number(c.neg) || 0;
  const nKo = Number(c.ko) || 0, nEn = Number(c.en) || 0;
  // v2.2.1 — 문구 정합: scored_window 는 '최신 N건'이 아니라 마지막 채점 수집분(news_meta, 80건) 기준이다.
  // 분포 바·감성 점수는 '채점 수집분 80건 기준'(짧은 자리 '채점 80건 기준'), 전체 누적 건수는 보조 표기로 분리한다.
  const sw = data.scored_window || null;
  const hasScored = !!(sw && Number(sw.count) > 0);
  const windowCount = hasScored ? Number(sw.count) : nAll;
  const dPos = hasScored ? Number(sw.pos) || 0 : nPos;
  const dNeu = hasScored ? Number(sw.neu) || 0 : nNeu;
  const dNeg = hasScored ? Number(sw.neg) || 0 : nNeg;
  const windowFullLabel = (sw && sw.label) ? String(sw.label) : `채점 수집분 ${fmtNum(windowCount)}건 기준`;
  const windowLabel = `채점 ${fmtNum(windowCount)}건 기준`;
  const distSegs = [[dPos, 'is-pos'], [dNeu, 'is-neu'], [dNeg, 'is-neg']]
    .filter(([v]) => v > 0)
    .map(([v, cls]) => `<i class="${cls}" style="flex:${v} 1 0"></i>`).join('');
  const distLabel = `감성 분포 — ${windowFullLabel} · 호재 ${dPos}건 · 중립 ${dNeu}건 · 악재 ${dNeg}건`;
  const collectedTxt = data.collected_at ? fmtDateTime(data.collected_at) : '';
  const [colDate, colTime] = collectedTxt ? collectedTxt.split(' ') : ['', ''];
  const hasScore = data.news_score !== null && data.news_score !== undefined;
  const scoreZone = !hasScore ? '' : (Number(data.news_score) >= 15 ? '호재 우세' : Number(data.news_score) <= -15 ? '악재 우세' : '중립권');
  const chip = (name, val, label, count) => `<button class="fchip" type="button" data-news-${name}="${val}" aria-pressed="${filt[name] === val}">${label}${count !== undefined ? ` <span class="num">${count}</span>` : ''}</button>`;
  const listHTML = shownItems.map((n) => {
    const ko = newsTitleKo(n);
    const orig = String(n.title || '');
    const main = ko || orig;
    return `<article class="news-item">
      <div class="news-top">
        ${sentBadgeHTML(n.sentiment_label, n.sentiment_score)}
        <span>${esc(n.source || '출처')}</span><span>·</span><span class="num">${esc(fmtDateTime(n.published_at))}</span>
        ${n.lang ? `<span>· ${n.lang === 'ko' ? '한국어' : 'English'}</span>` : ''}
      </div>
      <a class="news-title" lang="${ko ? 'ko' : newsTitleLang(n, orig)}" href="${esc(safeUrl(n.link))}" target="_blank" rel="noopener noreferrer">${esc(main)}</a>
      ${ko && orig && orig !== ko ? `<div class="news-orig" lang="${esc(n.lang || 'en')}">원제: ${esc(orig)}</div>` : ''}
      ${n.summary ? `<div class="news-summary">${esc(n.summary)}</div>` : ''}
      <div class="news-foot">
        <div class="news-keywords">${(n.keywords || []).slice(0, 5).map((k) => `<span>#${esc(String(k).replace(/^[+-]/, ''))}</span>`).join('')}</div>
        <a class="news-link" href="${esc(safeUrl(n.link))}" target="_blank" rel="noopener noreferrer" aria-label="원문 보기 (새 창)">원문 보기 ↗</a>
      </div>
    </article>`;
  }).join('');

  return `<section class="page">
    <header class="page-head">
      <div>
        <div class="page-eyebrow">금·거시 경제 뉴스</div>
        <h1>뉴스</h1>
        <p class="page-desc">금·거시 뉴스 감성 점수 −100~+100 (금 가격 기준). 달러 강세·금리 인상은 악재, 달러 약세·금리 인하·지정학 위기는 호재로 채점합니다.</p>
      </div>
    </header>
    <div class="stat-grid news-stat-grid">
      <div class="stat-card">
        <div class="k">수집 시각</div>
        <div class="v num">${colTime ? `${esc(colTime)}<span class="unit">KST</span>` : '—'}</div>
        <div class="s num">${colDate ? `${esc(colDate)} 수집` : '수집 시각 없음'}</div>
      </div>
      <div class="stat-card">
        <div class="k">총 수집</div>
        <div class="v num">${fmtNum(data.total_count)}<span class="unit">건</span></div>
        <div class="s">한국어 ${fmtNum(nKo)} · English ${fmtNum(nEn)} · 누적(점수는 ${windowLabel})</div>
      </div>
      <div class="stat-card">
        <div class="k">뉴스 감성</div>
        <div class="v num ${retCls(data.news_score || 0)}">${hasScore ? `${fmtSigned(data.news_score, 1)}<span class="unit">점</span>` : '—'}</div>
        <div class="s">${scoreZone ? `${esc(scoreZone)} · ` : ''}${windowLabel} · 복합 스코어 35% 반영</div>
      </div>
      <div class="stat-card nd-card">
        <div class="k">감성 분포 <span class="k-sub">${windowLabel} · 호재 · 중립 · 악재</span></div>
        <div class="v num nd-v" aria-hidden="true">
          <span class="nd-pos">${SENT_ICON.pos}${fmtNum(dPos)}</span>
          <span class="nd-neu">${SENT_ICON.neu}${fmtNum(dNeu)}</span>
          <span class="nd-neg">${SENT_ICON.neg}${fmtNum(dNeg)}</span>
        </div>
        <div class="nd-bar" role="img" aria-label="${distLabel}">${distSegs}</div>
      </div>
    </div>
    <section class="card news-filter-card" aria-label="뉴스 필터">
      <div class="news-filter-top">
        <div class="filter-chips" role="group" aria-label="감성 필터">
          ${chip('sentiment', 'all', '전체', c.all)}
          ${chip('sentiment', 'pos', '호재', c.pos)}
          ${chip('sentiment', 'neu', '중립', c.neu)}
          ${chip('sentiment', 'neg', '악재', c.neg)}
        </div>
        <div class="filter-chips" role="group" aria-label="언어 필터">
          ${chip('lang', 'all', '전체 언어')}
          ${chip('lang', 'ko', '한국어', c.ko)}
          ${chip('lang', 'en', 'English', c.en)}
        </div>
      </div>
      <div class="news-dist">
        ${hasScored ? `<div class="news-dist-note" title="복합 스코어 반영 시점 집계 — ${windowFullLabel} · 호재 ${dPos} · 중립 ${dNeu} · 악재 ${dNeg} (전체 누적 ${fmtNum(nAll)}건)">복합 스코어 <b>35%</b> 반영 · ${windowFullLabel} · <span class="num">${esc(fmtDateTime(data.generated_at))}</span> 기준 · 전체 누적 <span class="num">${fmtNum(nAll)}</span>건</div>` : ''}
        <div class="news-dist-bar" role="img" aria-label="${distLabel}">${distSegs}</div>
        <div class="news-dist-legend" aria-hidden="true"><span class="lg-pos">호재 ${fmtNum(dPos)}</span><span class="lg-neu">중립 ${fmtNum(dNeu)}</span><span class="lg-neg">악재 ${fmtNum(dNeg)}</span></div>
      </div>
    </section>
    <div class="news-list">${listHTML || '<div class="card"><div class="tbl-empty" style="padding:2px 0">조건에 맞는 뉴스가 없습니다. 필터를 바꿔 보세요.</div></div>'}</div>
    ${remaining > 0 ? `<button class="btn btn-block" id="news-more" type="button">뉴스 더 보기 (${remaining}건 남음)</button>` : ''}
  </section>`;
}

function wireNews() {
  $$('[data-news-sentiment]').forEach((b) => { b.onclick = () => { state.newsFilter.sentiment = b.dataset.newsSentiment; state.newsLimit = 30; if (state.news) renderTab('news', state.news); }; });
  $$('[data-news-lang]').forEach((b) => { b.onclick = () => { state.newsFilter.lang = b.dataset.newsLang; state.newsLimit = 30; if (state.news) renderTab('news', state.news); }; });
  const more = $('#news-more');
  if (more) more.onclick = () => { state.newsLimit += 30; if (state.news) renderTab('news', state.news); };
}

// ---------------------------------------------------------------------------
// 탭 전환 · 렌더링 파이프라인
// ---------------------------------------------------------------------------
const FETCHERS = {
  desk: () => api('/api/dashboard'),
  forward: () => api('/api/forward'),
  backtest: () => api('/api/backtest'),
  news: () => api('/api/news?limit=120'),
  portfolio: async () => {
    // 같은 시세 스냅샷(6초 이내)을 재사용해 데스크·수동매매의 기준가·손익분기가 어긋나지 않게 한다.
    const [p, q] = await Promise.all([api('/api/portfolio'), fetchLiveQuote(12000).catch(() => null)]);
    return mergeLiveQuoteIntoPortfolio(p, q);
  },
};
const TABS = ['desk', 'forward', 'portfolio', 'backtest', 'news'];

function loadingHTML(text = '불러오는 중…') { return `<div class="loading" role="status" aria-live="polite"><span class="spinner" aria-hidden="true"></span> ${esc(text)}</div>`; }
function errorHTML(msg, retryTab) {
  return `<div class="error-box" role="alert" aria-live="assertive"><b>데이터를 불러오지 못했습니다.</b><span>${esc(msg)}</span><button class="btn btn-sm btn-primary" type="button" data-retry="${esc(retryTab)}">다시 시도</button></div>`;
}
function humanError(e) {
  if (e && e.status) return e.message || `요청 실패 (${e.status})`;
  if (e && e.name === 'TypeError') return '데이터 형식이 예상과 달라 화면을 표시하지 못했습니다. 잠시 후 다시 시도해 주세요.';
  return (e && e.message) || String(e);
}

async function refreshCurrent() {
  const tab = state.tab;
  try {
    const data = await FETCHERS[tab]();
    state[tab] = data;
    if (tab === 'desk') state.dash = data;
    if (state.tab === tab) renderTab(tab, data);
    if (tab !== 'desk' && !state.dash) {
      try { const d = await FETCHERS.desk(); state.dash = d; applyCalendarFromDash(d); } catch (e) { /* ignore */ }
    }
  } catch (e) {
    if (state.tab !== tab) return;
    if (window.console && console.warn) console.warn('[gsd] load failed', tab, e);
    view.innerHTML = errorHTML(humanError(e), tab);
    const retry = $('[data-retry]', view);
    if (retry) retry.onclick = () => { view.innerHTML = loadingHTML(); refreshCurrent(); };
  }
}

function renderTab(tab, data) {
  if (tab === 'desk') {
    view.innerHTML = renderDesk(data);
    wireRiskControls(view);
    if (isLiveWindow()) fetchLiveQuote(12000);
  } else if (tab === 'forward') {
    view.innerHTML = renderForward(data);
    wireRiskControls(view);
    wireMorningTpPanel(view);
    wireProfilePanel(view);
    wireHistoryFilters();
  } else if (tab === 'portfolio') {
    view.innerHTML = renderPortfolio(data);
    wirePortfolio(data);
  } else if (tab === 'backtest') {
    view.innerHTML = renderBacktest(data);
    wireBacktest(data);
  } else if (tab === 'news') {
    view.innerHTML = renderNews(data);
    wireNews();
  }
  wireAuthButtons(view);
  $$('[data-goto]', view).forEach((b) => { b.onclick = () => switchTab(b.dataset.goto); });
  $$('[data-goto-history]', view).forEach((b) => {
    b.onclick = async () => {
      const target = b.dataset.gotoHistory;
      state.pendingScroll = target;
      await switchTab(target);
      setTimeout(() => {
        if (state.tab !== target) return;
        const el = document.querySelector('#auto-history') || document.querySelector('#bt-history');
        if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        state.pendingScroll = null;
      }, 90);
    };
  });
  tickClock();
  if (!state.pendingScroll) window.scrollTo({ top: 0, behavior: 'auto' });
}

async function switchTab(tab, opts = {}) {
  if (!FETCHERS[tab]) return;
  state.tab = tab;
  $$('.tab').forEach((t) => { const sel = t.dataset.tab === tab; t.setAttribute('aria-selected', String(sel)); t.tabIndex = sel ? 0 : -1; });
  if (view) { view.setAttribute('aria-labelledby', `tab-${tab}`); }
  revealActiveTab(tab);
  if (location.hash !== `#${tab}`) history.replaceState(null, '', `#${tab}`);
  const cached = state[tab];
  if (cached && !opts.force) {
    renderTab(tab, cached);
    if (tab === 'portfolio' || tab === 'forward') refreshCurrent();
    return;
  }
  view.innerHTML = loadingHTML();
  await refreshCurrent();
}

// ---------------------------------------------------------------------------
// 테마 · 초기화
// ---------------------------------------------------------------------------
function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem('gsd-theme', theme);
  const btn = $('#theme-toggle');
  if (btn) { btn.textContent = theme === 'dark' ? '라이트' : '다크'; btn.setAttribute('aria-label', theme === 'dark' ? '라이트 모드 전환' : '다크 모드 전환'); }
  const meta = $('#theme-color');
  if (meta) meta.setAttribute('content', theme === 'dark' ? '#0d1117' : '#f6f7f9');
}
// 탭 바가 가로로 넘칠 때(모바일) 활성 탭이 화면 안 가운데로 오도록 스크롤한다.
// scrollIntoView 는 문서 세로 스크롤도 움직일 수 있어, 세로 위치는 그대로 복원한다.
function revealActiveTab(tab) {
  const btn = $(`.tab[data-tab="${tab}"]`);
  if (!btn) return;
  const inner = btn.closest('.tabs-inner');
  if (!inner || inner.scrollWidth - inner.clientWidth <= 2) return;
  const y = window.scrollY;
  btn.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' });
  if (Math.abs(window.scrollY - y) > 1) window.scrollTo({ top: y, behavior: 'auto' });
}

// ---------------------------------------------------------------------------
// 모바일 좌우 터치 스와이프로 탭 이동 (데스크 → 자동매매 → 수동매매 → 백테스트 → 뉴스)
//  - 세로 스크롤(|dy| 우세)은 건드리지 않는다: touchmove·touchend 모두 같은 비율(|dx| >= |dy| * 1.25)
//  - 최소 이동 52px, 화면 좌우 20px 시스템 제스처 데드존은 무시
//  - 가로 스크롤 영역(표·탭 바·차트·입력·버튼·모달 등)에서 시작한 제스처는 무시
// ---------------------------------------------------------------------------
const SWIPE = { minDistance: 52, edgeZone: 20, dominance: 1.25, maxDurationMs: 1200 };
const SWIPE_BLOCK_SELECTOR = [
  '.tabs', '.tabs-inner', '.table-wrap', '.table-scroll', '.scroll-x',
  '.seg', '.quick-chips', '.modal-overlay', '.modal', '#modal-root', '.toast-root',
  'input', 'select', 'textarea', 'button', 'svg', 'canvas',
  '[contenteditable="true"]', '[contenteditable=""]',
].join(', ');
const swipe = { active: false, x: 0, y: 0, startedAt: 0, tab: '' };

function hasHorizontalScrollAncestor(node) {
  let current = node instanceof Element ? node : null;
  while (current && current !== document.body && current !== document.documentElement) {
    if (current.scrollWidth - current.clientWidth > 2) {
      const style = window.getComputedStyle(current);
      if (style.overflowX === 'auto' || style.overflowX === 'scroll') return true;
    }
    current = current.parentElement;
  }
  return false;
}

function isModalOpen() {
  const root = $('#modal-root');
  return !!(root && root.childElementCount > 0);
}

function onSwipeStart(ev) {
  swipe.active = false;
  if (!ev.touches || ev.touches.length !== 1) return;
  if (!TABS.includes(state.tab)) return;
  if (isModalOpen()) return;
  const touch = ev.touches[0];
  const width = window.innerWidth || document.documentElement.clientWidth || 0;
  if (touch.clientX < SWIPE.edgeZone || (width > 0 && touch.clientX > width - SWIPE.edgeZone)) return;
  const target = ev.target instanceof Element ? ev.target : null;
  if (!target || !view.contains(target)) return;
  if (target.closest(SWIPE_BLOCK_SELECTOR)) return;
  if (hasHorizontalScrollAncestor(target)) return;
  swipe.active = true;
  swipe.x = touch.clientX;
  swipe.y = touch.clientY;
  swipe.startedAt = Date.now();
  swipe.tab = state.tab;
}

function onSwipeMove(ev) {
  if (!swipe.active) return;
  if (!ev.touches || ev.touches.length !== 1) { swipe.active = false; return; }
  const touch = ev.touches[0];
  const dx = touch.clientX - swipe.x;
  const dy = touch.clientY - swipe.y;
  const adx = Math.abs(dx);
  const ady = Math.abs(dy);
  if (adx < 10 && ady < 10) return;
  // 세로 스크롤 의도(|dy| 우세)가 보이면 이번 제스처의 스와이프 전환을 포기한다.
  if (adx < ady * SWIPE.dominance) {
    if (ady > 12) swipe.active = false;
  }
}

function onSwipeEnd(ev) {
  if (!swipe.active) return;
  const fromTab = swipe.tab;
  const startX = swipe.x;
  const startY = swipe.y;
  const startedAt = swipe.startedAt;
  swipe.active = false;
  if (Date.now() - startedAt > SWIPE.maxDurationMs) return;
  const touch = ev.changedTouches && ev.changedTouches[0];
  if (!touch) return;
  const dx = touch.clientX - startX;
  const dy = touch.clientY - startY;
  const adx = Math.abs(dx);
  const ady = Math.abs(dy);
  if (adx < SWIPE.minDistance) return;
  if (adx < ady * SWIPE.dominance) return;
  if (state.tab !== fromTab) return;
  if (isModalOpen()) return;
  const idx = TABS.indexOf(fromTab);
  // 왼쪽으로 밀면(dx < 0) 다음 탭, 오른쪽으로 밀면(dx > 0) 이전 탭.
  const nextIdx = idx + (dx < 0 ? 1 : -1);
  if (idx < 0 || nextIdx < 0 || nextIdx >= TABS.length) return;
  switchTab(TABS[nextIdx]);
}

function onSwipeCancel() {
  swipe.active = false;
}

function bindTabSwipe() {
  document.addEventListener('touchstart', onSwipeStart, { passive: true });
  document.addEventListener('touchmove', onSwipeMove, { passive: true });
  document.addEventListener('touchend', onSwipeEnd, { passive: true });
  document.addEventListener('touchcancel', onSwipeCancel, { passive: true });
}

function wireTabs() {
  const tabs = $$('.tab');
  tabs.forEach((t, idx) => {
    t.tabIndex = t.dataset.tab === state.tab ? 0 : -1;
    t.onclick = () => switchTab(t.dataset.tab);
    t.onkeydown = (ev) => {
      if (ev.key !== 'ArrowRight' && ev.key !== 'ArrowLeft' && ev.key !== 'Home' && ev.key !== 'End') return;
      ev.preventDefault();
      let next = idx;
      if (ev.key === 'ArrowRight') next = (idx + 1) % tabs.length;
      else if (ev.key === 'ArrowLeft') next = (idx - 1 + tabs.length) % tabs.length;
      else if (ev.key === 'Home') next = 0;
      else next = tabs.length - 1;
      tabs[next].focus();
      switchTab(tabs[next].dataset.tab);
    };
  });
}

function init() {
  const saved = localStorage.getItem('gsd-theme');
  applyTheme(saved === 'dark' ? 'dark' : 'light');
  $('#theme-toggle').onclick = () => applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
  wireTabs();
  bindTabSwipe();
  tickClock();
  setInterval(tickClock, 1000);
  let lastCompact = window.innerWidth < 700;
  let resizeTimer = null;
  window.addEventListener('resize', () => {
    const nowCompact = window.innerWidth < 700;
    if (nowCompact === lastCompact) return;
    lastCompact = nowCompact;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (state.tab === 'forward' || state.tab === 'backtest') {
        const cur = state[state.tab];
        if (cur) renderTab(state.tab, cur);
      }
    }, 200);
  });
  const hash = (location.hash || '').replace('#', '');
  const startTab = FETCHERS[hash] ? hash : 'desk';
  renderAuthArea();
  loadAuth();
  startLiveQuote();
  switchTab(startTab, { force: true });
  if (startTab !== 'desk') {
    FETCHERS.desk().then((d) => { state.dash = d; applyCalendarFromDash(d); tickClock(); if (state.tab !== 'desk') renderAuthArea(); }).catch(() => {});
  }
}

init();
