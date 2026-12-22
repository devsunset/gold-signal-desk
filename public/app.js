// GOLD SIGNAL DESK — 프런트엔드 (의존성 없는 ES 모듈)
import * as E from './engine.js';

// ---------------------------------------------------------------------------
// 공통 유틸
// ---------------------------------------------------------------------------
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const view = $('#view');

const SCHEDULE = [
  { key: 'premarket', time: '08:30', cron: '08:23', label: '장전 리서치·예측', short: '장전 예측', desc: '밤사이 뉴스·지표 수집 → 오늘의 신호 확정 저장 (룩어헤드 차단)' },
  { key: 'open_check', time: '09:40', cron: '09:40', label: '개장 40분 진정 체크', short: '개장 진정 체크', desc: '08:30 기준가 대비 ±1.5% 이상 급등락이면 추격매수 보류(관망)' },
  { key: 'trade', time: '15:10', cron: '15:08', label: '최종 판단·체결', short: '장중 체결', desc: '마감 15:30 전 · 하루 최대 1회 · 슬리피지 반영' },
  { key: 'settle', time: '15:45', cron: '15:43', label: '장마감 종가 정산', short: '종가 정산', desc: '종가 기준 자산 스냅샷 · 08:30 예측 적중 여부 정산' },
];
const STRATEGY_IDS = ['buy_hold', 'ai_signal', 'fee_guard', 'momentum_dca'];
const CHART_COLORS = { buy_hold: 'var(--muted)', ai_signal: 'var(--up)', fee_guard: 'var(--forest)', momentum_dca: 'var(--gold)' };
const STATUS_BADGE = { NORMAL: 'badge-normal', COOLDOWN: 'badge-cooldown', DEFENSIVE: 'badge-defensive', PAUSED: 'badge-paused' };
const STATUS_LABEL = { NORMAL: '정상 가동', COOLDOWN: '쿨다운', DEFENSIVE: '방어 모드', PAUSED: '자동매매 정지' };

const state = {
  tab: 'desk',
  dash: null, forward: null, portfolio: null, news: null, backtest: null,
  dashError: null, forwardError: null, portfolioError: null, newsError: null, backtestError: null,
  newsFilter: { sentiment: 'all', lang: 'all' },
  fwdFilter: { strategy: 'all', side: 'all' },
  btFilter: { strategy: 'all', side: 'all' },
  btParams: null, btResult: null,
  pf: { side: 'buy', grams: 1 },
  activeSid: null,
  newsLimit: 30,
};

function esc(s) {
  return String(s === null || s === undefined ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
const fmtNum = (n) => (n === null || n === undefined || !Number.isFinite(Number(n)) ? '—' : Math.round(Number(n)).toLocaleString('ko-KR'));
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
const fmtPrice = (n) => fmtNum(n);
const fmtTimeHM = (iso) => {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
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
  const [y, m, d] = String(ds).slice(0, 10).split('-');
  return `${Number(m)}/${Number(d)}`;
};
const fmtDateFull = (ds) => {
  if (!ds) return '—';
  const [y, m, d] = String(ds).slice(0, 10).split('-');
  return `${y}.${m}.${d}`;
};
const weekdayKo = (ds) => {
  const d = new Date(`${String(ds).slice(0, 10)}T00:00:00+09:00`);
  return ['일', '월', '화', '수', '목', '금', '토'][d.getDay()];
};
const pad2 = (n) => String(n).padStart(2, '0');

function kstPartsOf(date) {
  const d = new Date(date.getTime() + 9 * 3600 * 1000);
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), hh: d.getUTCHours(), mm: d.getUTCMinutes(), ss: d.getUTCSeconds(), dow: d.getUTCDay() };
}
const kstDateNow = (now = new Date()) => { const p = kstPartsOf(now); return `${p.y}-${pad2(p.m)}-${pad2(p.d)}`; };
function kstDateAtUtc(y, m, d, hh, mm) { return new Date(Date.UTC(y, m - 1, d, hh - 9, mm, 0)); }

function localMarketStatus(now = new Date()) {
  const p = kstPartsOf(now);
  const mins = p.hh * 60 + p.mm;
  const weekend = p.dow === 0 || p.dow === 6;
  if (weekend) return { open: false, short: '휴장', detail: '주말 휴장', label: '주말 휴장', cls: 'pill-closed' };
  if (mins < 9 * 60) return { open: false, short: '장외', detail: '개장 전 (09:00 개장)', label: '장 개장 전 (09:00 개장)', cls: 'pill-muted' };
  if (mins <= 15 * 60 + 30) {
    const detail = mins >= 15 * 60 + 20 ? '종가 동시호가 (15:20~15:30)' : '09:00~15:30';
    return { open: true, short: '장중', detail, label: `장중 · ${detail}`, cls: 'pill-open' };
  }
  return { open: false, short: '장외', detail: '장 마감 (15:30)', label: '장 마감 (15:30) · 장외', cls: 'pill-closed' };
}

function nextEvent(now = new Date()) {
  const p = kstPartsOf(now);
  for (let off = 0; off < 8; off += 1) {
    const base = new Date(Date.UTC(p.y, p.m - 1, p.d + off));
    const dow = base.getUTCDay();
    if (dow === 0 || dow === 6) continue;
    const y = base.getUTCFullYear(), mo = base.getUTCMonth() + 1, da = base.getUTCDate();
    for (const ev of SCHEDULE) {
      const [hh, mm] = ev.time.split(':').map(Number);
      const at = kstDateAtUtc(y, mo, da, hh, mm);
      if (at.getTime() > now.getTime() + 400) return { ev, at, diffMs: at.getTime() - now.getTime(), dateStr: `${pad2(mo)}/${pad2(da)}` };
    }
  }
  return null;
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  let data = null;
  try { data = await res.json(); } catch (e) { data = null; }
  if (!res.ok || (data && data.ok === false)) {
    const err = new Error((data && data.message) || `요청 실패 (${res.status})`);
    err.code = data && data.code;
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function toast(msg, type = 'ok') {
  const root = $('#toast-root');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  root.appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .25s'; setTimeout(() => el.remove(), 260); }, 4200);
}

function confirmModal({ title, body, confirmLabel = '확인', cancelLabel = '취소', danger = false }) {
  return new Promise((resolve) => {
    const root = $('#modal-root');
    root.innerHTML = `<div class="modal-overlay" role="dialog" aria-modal="true">
      <div class="modal">
        <h3>${esc(title)}</h3>
        <p>${body}</p>
        <div class="actions">
          <button class="btn btn-sm" data-m="cancel" type="button">${esc(cancelLabel)}</button>
          <button class="btn btn-sm ${danger ? 'btn-buy' : 'btn-primary'}" data-m="ok" type="button">${esc(confirmLabel)}</button>
        </div>
      </div></div>`;
    const done = (v) => { root.innerHTML = ''; resolve(v); };
    $('[data-m="cancel"]', root).onclick = () => done(false);
    $('[data-m="ok"]', root).onclick = () => done(true);
    $('.modal-overlay', root).onclick = (e) => { if (e.target.classList.contains('modal-overlay')) done(false); };
  });
}

// ---------------------------------------------------------------------------
// 상단 상태 스트립 · 시계
// ---------------------------------------------------------------------------
function tickClock() {
  const now = new Date();
  const p = kstPartsOf(now);
  const clock = $('#clock');
  if (clock) clock.textContent = `${p.y}-${pad2(p.m)}-${pad2(p.d)} ${pad2(p.hh)}:${pad2(p.mm)}:${pad2(p.ss)} KST`;
  const ms = localMarketStatus(now);
  const mp = $('#market-pill');
  if (mp) { mp.innerHTML = `${ms.short}<span class="pill-detail"> · ${esc(ms.detail)}</span>`; mp.className = `pill ${ms.cls}`; mp.title = ms.label; }
  const cd = $('#countdown');
  if (cd) {
    const ne = nextEvent(now);
    let openPart = '';
    if (ms.open) {
      const closeAt = kstDateAtUtc(p.y, p.m, p.d, 15, 30);
      let left = Math.max(0, Math.floor((closeAt.getTime() - now.getTime()) / 1000));
      const h = Math.floor(left / 3600), m = Math.floor((left % 3600) / 60), s = left % 60;
      openPart = `장 마감까지 <b>${pad2(h)}:${pad2(m)}:${pad2(s)}</b> · `;
    }
    if (ne) {
      let left = Math.floor(ne.diffMs / 1000);
      const d = Math.floor(left / 86400); left -= d * 86400;
      const h = Math.floor(left / 3600); left -= h * 3600;
      const m = Math.floor(left / 60); const s = left % 60;
      const t = d > 0 ? `${d}일 ${pad2(h)}:${pad2(m)}:${pad2(s)}` : `${pad2(h)}:${pad2(m)}:${pad2(s)}`;
      cd.innerHTML = `${openPart}다음 일정 <b>${esc(ne.ev.short)}</b> ${ne.ev.time}(${ne.dateStr})까지 <b>${t}</b>`;
    } else {
      cd.innerHTML = openPart;
    }
  }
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

function multiLineChart(dates, series, opts = {}) {
  const W = 840, H = opts.height || 300, L = 62, R = 14, T = 14, B = 28;
  const plotW = W - L - R, plotH = H - T - B;
  const allVals = [];
  series.forEach((s) => s.values.forEach((v) => { if (v !== null && v !== undefined && Number.isFinite(Number(v))) allVals.push(Number(v)); }));
  if (!allVals.length) return '<div class="tbl-empty">표시할 데이터가 아직 없습니다.</div>';
  let min = Math.min(...allVals), max = Math.max(...allVals);
  if (opts.includeBaseline !== undefined && Number.isFinite(opts.includeBaseline)) {
    min = Math.min(min, opts.includeBaseline); max = Math.max(max, opts.includeBaseline);
  }
  const span = (max - min) || Math.max(1, Math.abs(max) * 0.01);
  min -= span * 0.06; max += span * 0.06;
  const xOf = (i) => (dates.length <= 1 ? L + plotW / 2 : L + (i / (dates.length - 1)) * plotW);
  const yOf = (v) => T + plotH - ((v - min) / (max - min)) * plotH;
  const fmtY = opts.yFormat || fmtAxisWon;
  let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(opts.ariaLabel || '자산 곡선 비교 차트')}" style="width:100%;height:auto;display:block">`;
  // 그리드 & Y 라벨
  for (let i = 0; i <= 4; i += 1) {
    const v = min + ((max - min) * i) / 4;
    const y = yOf(v);
    svg += `<line x1="${L}" y1="${y.toFixed(1)}" x2="${W - R}" y2="${y.toFixed(1)}" stroke="var(--hair)" stroke-width="1" ${i === 0 ? '' : 'stroke-dasharray="3 4"'}/>`;
    svg += `<text x="${L - 7}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" font-size="10.5" fill="var(--muted)" font-family="var(--mono)">${esc(fmtY(v))}</text>`;
  }
  if (opts.includeBaseline !== undefined && Number.isFinite(opts.includeBaseline)) {
    const yb = yOf(opts.includeBaseline);
    svg += `<line x1="${L}" y1="${yb.toFixed(1)}" x2="${W - R}" y2="${yb.toFixed(1)}" stroke="var(--gold)" stroke-width="1" stroke-dasharray="5 4" opacity="0.55"/>`;
    svg += `<text x="${W - R - 2}" y="${(yb - 5).toFixed(1)}" text-anchor="end" font-size="10" fill="var(--gold-ink)">기준선 ${esc(fmtY(opts.includeBaseline))}</text>`;
  }
  // X 라벨 (최대 5개)
  const n = dates.length;
  const xIdx = [];
  if (n <= 5) { for (let i = 0; i < n; i += 1) xIdx.push(i); } else { for (let k = 0; k < 5; k += 1) xIdx.push(Math.round((k * (n - 1)) / 4)); }
  [...new Set(xIdx)].forEach((i) => {
    const x = xOf(i);
    svg += `<text x="${x.toFixed(1)}" y="${H - 9}" text-anchor="${n <= 1 ? 'middle' : (i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle')}" font-size="10.5" fill="var(--muted)" font-family="var(--mono)">${esc(String(dates[i] || '').slice(2).replace(/-/g, '.'))}</text>`;
  });
  // 선
  series.forEach((s) => {
    const pts = [];
    s.values.forEach((v, i) => { if (v !== null && v !== undefined && Number.isFinite(Number(v))) pts.push([xOf(i), yOf(Number(v)), i]); });
    if (!pts.length) return;
    if (pts.length === 1) {
      svg += `<circle cx="${pts[0][0].toFixed(1)}" cy="${pts[0][1].toFixed(1)}" r="4" fill="${s.color}"/>`;
    } else {
      const d = pts.map((p, idx) => `${idx ? 'L' : 'M'}${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(' ');
      svg += `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="${s.width || 2.1}" stroke-linejoin="round" stroke-linecap="round" stroke-dasharray="${s.dash || ''}"/>`;
      const last = pts[pts.length - 1];
      svg += `<circle cx="${last[0].toFixed(1)}" cy="${last[1].toFixed(1)}" r="3" fill="${s.color}"/>`;
    }
  });
  svg += '</svg>';
  return svg;
}

// ---------------------------------------------------------------------------
// 공통 조각 HTML
// ---------------------------------------------------------------------------
function timelineHTML(t) {
  const phases = t.phases || {};
  const pred = t.prediction;
  const oc = t.open_check;
  const tradesToday = t.trades_today ?? t.trades_today_total ?? 0;
  const snapToday = t.snapshot_today;
  const detail = {
    premarket: phases.premarket === 'done' && pred
      ? `확정: ${esc(pred.signal_label || '')}${pred.composite_score !== undefined ? ` · 복합 ${fmtSigned(pred.composite_score, 1)}` : ''} (${fmtTimeHM(pred.generated_at)})`
      : '대기 — 장전 08:30 리서치·예측이 확정되면 여기에 기록됩니다.',
    open_check: phases.open_check === 'done' && oc
      ? `변동성 진정 확인 (기준가 대비 ${fmtSigned(oc.gap_pct, 2)}%)`
      : phases.open_check === 'overheated' && oc
        ? `과열 ${fmtSigned(oc.gap_pct, 2)}% → 추격매수 보류(관망)`
        : '대기 — 개장 40분 후 급등락(±1.5%) 추격매수 가드 체크.',
    trade: phases.trade === 'done'
      ? `${tradesToday}건 체결 · 마감 15:30 전 · 슬리피지 반영 (하루 최대 1회)`
      : phases.trade === 'no_trade'
        ? '관망 — 애매하면 매매 없음 (하루 최대 1회)'
        : '대기 — 마감 20분 전 최종 판단·체결 (마감 15:30 전).',
    settle: phases.settle === 'done' && snapToday
      ? ((pred || tradesToday > 0) ? '종가 정산 완료 — 자산 스냅샷·적중률 반영' : '개시 기준선(D+0) 기록 — 첫 종가 정산은 다음 거래일 15:45')
      : '대기 — 15:45 장마감 종가 기준 자산·예측 적중 정산.',
  };
  const stateOf = (k) => phases[k] || 'pending';
  const dotCls = (k) => ({ done: 'done', overheated: 'overheated', no_trade: 'no_trade', pending: 'pending' }[stateOf(k)] || 'pending');
  const badgeTxt = (k) => ({ done: '완료', overheated: '과열 보류', no_trade: '관망(매매 없음)', pending: '대기' }[stateOf(k)] || '대기');
  return SCHEDULE.map((s) => `<div class="tl-step ${stateOf(s.key)}">
      <div class="tl-top"><span class="tl-time">${s.time}</span><span class="dot ${dotCls(s.key)}" title="${esc(badgeTxt(s.key))}"></span></div>
      <div class="tl-name">${esc(s.label)}</div>
      <div class="tl-desc">${detail[s.key]}</div>
      <div class="tl-cron">cron ${s.cron} KST · ${esc(badgeTxt(s.key))}</div>
    </div>`).join('');
}

function scheduleNoteHTML() {
  return `<div class="schedule-note">4단계 타임라인(평일 KST): <b>08:30 예측 → 09:40 개장 진정 체크 → 15:10 체결(마감 15:30 전) → 15:45 정산</b> · 하루 최대 1회 (애매하면 관망·매매 없음). GitHub Actions cron 은 지연 대비 몇 분 앞당겨 실행됩니다(08:23 / 09:40 / 15:08 / 15:43).</div>`;
}

function predResultBadge(p) {
  if (p.evaluated_at === null || p.evaluated_at === undefined) return '<span class="badge badge-info">평가 대기</span>';
  return Number(p.hit) === 1 ? '<span class="badge badge-up">적중</span>' : '<span class="badge badge-down">빗나감</span>';
}

function predictionRowsHTML(preds, limit = 8) {
  const rows = preds.slice(0, limit);
  if (!rows.length) {
    return `<div class="tbl-empty">아직 기록된 사전 예측이 없습니다.<br>첫 장전 예측은 <b>2026-12-23(수) 08:30</b>(cron 08:23 KST)에 저장됩니다 — 그 전에는 어떤 신호도 미리 저장하지 않습니다.</div>`;
  }
  return `<div class="table-wrap"><table class="tbl">
    <thead><tr><th>날짜</th><th>예측 시각</th><th>신호</th><th class="r">예상 범위(중심)</th><th class="r">기준가</th><th class="r">실제 종가</th><th class="r">실제 수익률</th><th class="c">결과</th></tr></thead>
    <tbody>${rows.map((p) => {
      const dirCls = p.actual_return_pct > 0 ? 'up' : p.actual_return_pct < 0 ? 'down' : 'flat';
      return `<tr>
        <td class="num">${esc(fmtDateFull(p.predict_date))} <span class="faint">(${weekdayKo(p.predict_date)})</span></td>
        <td class="num muted">${esc(fmtTimeHM(p.generated_at))}</td>
        <td><span class="badge ${E.expectedMoveCls ? '' : ''}${p.signal === 'strong_buy' || p.signal === 'buy' ? 'badge-up' : (p.signal === 'sell' || p.signal === 'strong_sell') ? 'badge-down' : 'badge-info'}">${esc(p.signal_label)}</span><span class="num faint small"> ${fmtSigned(p.composite_score, 1)}</span></td>
        <td class="r num">${fmtSigned(p.expected_low_pct, 2)} ~ ${fmtSigned(p.expected_high_pct, 2)}% <span class="faint">(${fmtSigned(p.expected_signed_pct, 2)}%)</span></td>
        <td class="r num">${fmtNum(p.price_basis)}</td>
        <td class="r num">${p.actual_close === null || p.actual_close === undefined ? '—' : fmtNum(p.actual_close)}</td>
        <td class="r num ${p.actual_return_pct === null ? '' : dirCls}">${p.actual_return_pct === null || p.actual_return_pct === undefined ? '—' : fmtPct(p.actual_return_pct, 2)}</td>
        <td class="c">${predResultBadge(p)}</td>
      </tr>`;
    }).join('')}</tbody></table></div>
    <div class="schedule-note">적중 기준: 매수 신호=실제 종가 상승, 매도 신호=하락, 관망=수수료 왕복(0.44%) 미만 변동. 08:30에 저장된 기준가·신호를 15:45 종가로 정산합니다.</div>`;
}

function feeBarsHTML(resultsById) {
  const list = STRATEGY_IDS.map((sid) => ({ sid, name: resultsById[sid]?.name || sid, fees: Number(resultsById[sid]?.total_fees_krw || 0), trades: Number(resultsById[sid]?.trade_count || 0) }));
  const max = Math.max(1, ...list.map((x) => x.fees));
  return `<div class="fee-bars">${list.map((x) => `<div class="fee-bar-row">
      <span class="nowrap">${esc(x.name.replace(' · 기준선', ''))}</span>
      <div class="fee-bar-track"><i style="width:${Math.max(x.fees > 0 ? 2 : 0, (x.fees / max) * 100).toFixed(1)}%"></i></div>
      <span class="fee-bar-val">${fmtWon(x.fees)} <span class="faint">· ${x.trades}건</span></span>
    </div>`).join('')}</div>`;
}

function tradeTableHTML(trades, opts = {}) {
  if (!trades.length) {
    return `<div class="tbl-empty">${opts.empty || '아직 체결 기록이 없습니다.'}</div>`;
  }
  return `<div class="table-wrap"><table class="tbl">
    <thead><tr><th>일시</th><th>봇</th><th class="c">구분</th><th class="r">수량</th><th class="r">기준가</th><th class="r">슬리피지</th><th class="r">체결가</th><th class="r">거래금액</th><th class="r">수수료</th><th class="r">실현손익</th><th>사유</th></tr></thead>
    <tbody>${trades.map((t) => {
      const isBuy = t.side === 'buy';
      const pnl = t.realized_pnl_krw;
      const when = opts.backtest ? esc(fmtDateFull(t.trade_date || t.date)) : `${esc(fmtDateFull(t.trade_date))} ${esc(fmtTimeHM(t.executed_at))}`;
      const delayed = !opts.backtest && t.timing === 'delayed';
      return `<tr>
        <td class="num">${when}${delayed ? '<br><span class="badge badge-warn" title="장마감 이후 배치 실행">지연 체결(장외)</span>' : ''}</td>
        <td>${esc(t.strategy_name || (opts.nameBySid && opts.nameBySid[t.strategy_id]) || t.strategy_id)}</td>
        <td class="c"><span class="badge ${isBuy ? 'badge-up' : 'badge-down'}">${isBuy ? '매수' : '매도'}</span></td>
        <td class="r num">${fmtNum(t.grams)}g</td>
        <td class="r num">${fmtNum(t.ref_price)}</td>
        <td class="r num">${t.slippage_krw ? `+${fmtNum(t.slippage_krw)}` : '0'}</td>
        <td class="r num">${fmtNum(t.fill_price)}</td>
        <td class="r num">${fmtNum(t.gross_krw)}</td>
        <td class="r num">${fmtNum(t.fee_krw)}</td>
        <td class="r num ${pnl === null || pnl === undefined ? '' : retCls(pnl)}">${pnl === null || pnl === undefined ? '—' : `${fmtSigned(pnl)}원`}</td>
        <td class="small">${esc(t.note || t.reason || '')}</td>
      </tr>`;
    }).join('')}</tbody></table></div>`;
}

// ---------------------------------------------------------------------------
// 데스크(대시보드) 탭
// ---------------------------------------------------------------------------
function renderDesk(d) {
  const sig = d.signal;
  const f = d.forward;
  const price = d.price;
  const fee = d.fee;
  const chgCls = retCls(price.change_pct || 0);
  const sigCls = sig ? (E.SIGNAL_DIR?.[sig.signal] === 'up' ? 'up' : E.SIGNAL_DIR?.[sig.signal] === 'down' ? 'down' : 'flat') : 'flat';
  const dirOf = (s) => (s === 'strong_buy' || s === 'buy' ? 'up' : (s === 'sell' || s === 'strong_sell' ? 'down' : 'flat'));
  const sCls = sig ? dirOf(sig.signal) : 'flat';

  const predPending = f.first_prediction_pending;
  const todayPred = f.today.prediction;
  let bannerTitle, bannerDesc;
  if (predPending) {
    bannerTitle = `포워드 테스트 D+${f.trading_days_completed} · 오늘 기준 대기 중 — 4대 봇 ${fmtWon(10000000)} / 0g / 0건 출발 (${f.start_date} 개시)`;
    bannerDesc = `첫 장전 예측은 2026-12-23(수) 08:30 (cron 08:23 KST)에 확정 저장됩니다. 그때부터 4대 봇이 15:10 마감 전 체결 → 15:45 종가 정산으로 매일 기록을 쌓습니다. (하루 최대 1회 · 애매하면 관망·매매 없음)`;
  } else if (todayPred) {
    bannerTitle = `포워드 테스트 D+${f.trading_days_completed} 진행 중 · 오늘의 장전 예측 확정: ${todayPred.signal_label} (복합 ${fmtSigned(todayPred.composite_score, 1)})`;
    bannerDesc = `08:30 예측 저장 완료 → 09:40 개장 진정 체크 → 15:10 체결(마감 15:30 전) → 15:45 종가 정산 순서로 진행됩니다.`;
  } else {
    bannerTitle = `포워드 테스트 D+${f.trading_days_completed} 진행 중 — 오늘의 장전 예측 대기`;
    bannerDesc = `평일 08:30(cron 08:23)에 오늘의 예측이 확정되면 여기에 표시됩니다. 예측 적중률 ${f.prediction_stats.hit_rate_pct === null ? '—' : `${f.prediction_stats.hit_rate_pct}%`} (${f.prediction_stats.hits}/${f.prediction_stats.evaluated}건).`;
  }

  const feeRows = `
    <div class="fee-row"><span class="k">매수 수수료 (VAT 포함)</span><span class="v">0.22%</span></div>
    <div class="fee-row"><span class="k">매도 수수료 (VAT 포함)</span><span class="v">0.22%</span></div>
    <div class="fee-row total"><span class="k">왕복 수수료</span><span class="v">${fee.roundtrip_pct.toFixed(2)}%</span></div>
    <div class="fee-row"><span class="k">슬리피지 (왕복 약)</span><span class="v">${fee.slippage_enabled ? `+${fee.slip_roundtrip_pct.toFixed(2)}%` : 'OFF (0%)'}</span></div>
    <div class="fee-row total"><span class="k">합산 왕복 마찰비용</span><span class="v">약 ${fee.friction_pct.toFixed(2)}%</span></div>`;

  const signalHTML = sig ? `
    <article class="card signal-card">
      <div class="card-head">
        <div class="card-title"><span class="idx">02</span> 오늘의 예측 신호</div>
        <span class="badge ${sig.confirmed ? 'badge-forest badge-normal' : 'badge-gold'}">${sig.confirmed ? `장전 확정 · ${fmtTimeHM(sig.generated_at)}` : '참고 신호 · 장전 확정 전'}</span>
      </div>
      <div class="signal-top">
        <div class="signal-name ${sCls}">${esc(sig.signal_label)}</div>
        <div class="signal-score"><div class="val num ${sCls}">${fmtSigned(sig.composite_score, 1)}</div><div class="lbl">복합 스코어 (-100 ~ +100)</div></div>
      </div>
      <div class="gauge"><div class="gauge-wrap">
        <div class="gauge-track"><span class="gauge-zone gz-ss"></span><span class="gauge-zone gz-s"></span><span class="gauge-zone gz-h"></span><span class="gauge-zone gz-b"></span><span class="gauge-zone gz-bb"></span></div>
        <div class="gauge-needle" style="left:${((Math.max(-100, Math.min(100, sig.composite_score)) + 100) / 2 * 0.7 + 15).toFixed(2)}%"></div>
        <div class="gauge-labels"><span class="l-0">강력 매도</span><span class="l-1">매도</span><span class="l-2">관망</span><span class="l-3">매수</span><span class="l-4">강력 매수</span></div>
      </div></div>
      <div class="chips" style="margin-top:10px">
        <span class="chip">정량 65% <b class="num">${fmtSigned(sig.quant_score, 1)}</b></span>
        <span class="chip">뉴스 감성 35% <b class="num">${fmtSigned(sig.news_score, 1)}</b></span>
        <span class="chip">기준일 ${esc(sig.as_of_date)} · 기준가 ${fmtNum(sig.price_basis)}원</span>
        <span class="chip">확신도 ${sig.confidence.toFixed(0)}/100</span>
      </div>
      <ol class="reasons">${(sig.reasons || []).map((r, i) => `<li><span class="n">${i + 1}</span><span>${esc(r || '')}</span></li>`).join('')}</ol>
      <div class="signal-sub">
        <div class="subbox">
          <div class="k">향후 5거래일 예상 등락 범위 (1σ)</div>
          <div class="v num ${sCls}">${fmtSigned(sig.expected_low_pct, 2)}% ~ ${fmtSigned(sig.expected_high_pct, 2)}%</div>
          <div class="s">중심 ${fmtSigned(sig.expected_signed_pct, 2)}% · 기대 변동폭 ${sig.expected_move_pct.toFixed(2)}%</div>
        </div>
        <div class="subbox">
          <div class="k">왕복 수수료 대비 기대 순이익</div>
          <div class="v">${sig.fee_edge_pct > 0 ? `<span class="up">+${sig.fee_edge_pct.toFixed(2)}%p</span>` : `<span class="flat">${sig.fee_edge_pct.toFixed(2)}%p</span>`} <span class="badge ${sig.passes_fee ? 'badge-up' : 'badge-info'}">${sig.passes_fee ? '수수료 초과' : '수수료 미달'}</span></div>
          <div class="s">슬리피지 포함 ${sig.friction_pct.toFixed(2)}% 기준 <b class="${sig.passes_friction ? 'up' : ''}">${sig.passes_friction ? '초과' : '미달'}</b> (${(sig.expected_move_pct - sig.friction_pct >= 0 ? '+' : '') + (sig.expected_move_pct - sig.friction_pct).toFixed(2)}%p)</div>
        </div>
      </div>
      ${sig.confirmed ? '' : `<div class="notice-inline notice-muted">아직 장전 확정 전 <b>참고 신호</b>입니다. 평일 08:30(cron 08:23 KST) 배치가 오늘의 신호를 저장하면 '장전 확정'으로 대체되고, 15:45 종가로 적중 여부를 정산합니다.</div>`}
    </article>` : `<article class="card"><div class="card-title">오늘의 예측 신호</div><div class="tbl-empty">신호 데이터가 아직 없습니다.</div></article>`;

  const indHTML = d.indicators.map((x) => {
    const cls = retCls(x.change_pct || 0);
    const valStr = x.id === 'us10y' ? Number(x.value).toFixed(3) : (x.id === 'gold' ? Number(x.value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : (x.id === 'usdkrw' ? Number(x.value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : Number(x.value).toFixed(2)));
    const chg = x.id === 'us10y'
      ? `${arrow(x.change_bp || 0)} ${x.change_bp === null || x.change_bp === undefined ? '—' : `${fmtSigned(x.change_bp, 1)}bp`}`
      : `${arrow(x.change_pct || 0)} ${fmtPct(x.change_pct, 2)}`;
    return `<div class="ind-card">
      <div class="ind-head"><span class="ind-sym">${esc(x.symbol)}</span><span class="xsmall faint">${esc(fmtDate(x.date))}</span></div>
      <div class="ind-name">${esc(x.name)}</div>
      <div class="ind-val">${valStr}<span class="unit">${esc(x.unit)}</span></div>
      <div class="ind-chg ${cls}">${chg}</div>
      ${sparklineSVG(x.spark, cls === 'up' ? 'var(--up)' : cls === 'down' ? 'var(--down)' : 'var(--muted)')}
    </div>`;
  }).join('');

  const riskMini = d.risk_summary.bots.map((b) => `<div class="risk-mini-row">
      <div><span class="nm">${esc(b.name)}</span> <span class="badge ${STATUS_BADGE[b.status] || 'badge-info'}">${esc(b.status_label)}${b.status === 'COOLDOWN' ? ` ${b.cooldown_days_left}일` : ''}</span>${b.fee_brake ? ' <span class="badge badge-gold">보수 모드</span>' : ''}</div>
      <div class="detail">정지선까지 ${b.to_circuit_loss_pp > 0 ? `+${b.to_circuit_loss_pp.toFixed(1)}%p` : `${b.to_circuit_loss_pp.toFixed(1)}%p`} · MDD ${b.to_circuit_mdd_pp > 0 ? `+${b.to_circuit_mdd_pp.toFixed(1)}%p` : `${b.to_circuit_mdd_pp.toFixed(1)}%p`}</div>
      ${b.status === 'PAUSED' ? `<div class="notice-inline notice-up" style="margin:2px 0 0;width:100%">${esc(b.pause_reason || '자동매매 정지 상태')} <button class="btn btn-sm btn-primary" data-risk-resume="${esc(b.strategy_id)}" type="button" style="margin-left:6px">재개하기</button></div>` : ''}
    </div>`).join('');

  const html = `<section class="page">
    <div class="banner banner-forest">
      <div class="b-main"><div class="b-title">${esc(bannerTitle)}</div><div class="b-desc">${esc(bannerDesc)}</div></div>
      <button class="btn btn-sm btn-primary" data-goto="forward" type="button">포워드 리더보드 →</button>
    </div>
    <div class="grid-desk">
      <div class="col-main">
        <article class="card price-card">
          <div class="card-head" style="margin-bottom:2px">
            <div class="card-title"><span class="idx">01</span> 현재 금 1g (KRX 금시장 · 케이뱅크 1g 현물 기준)</div>
            <span class="badge ${price.source === 'krx' ? 'badge-gold' : 'badge-info'}">${esc(price.source_label)}</span>
          </div>
          <div class="price-big num">${fmtNum(price.gold_krw)}<span class="won">원 / 1g</span></div>
          <div class="price-change ${chgCls}">
            <span class="arrow">${arrow(price.change_pct || 0)}</span>
            <span class="num">${price.change_krw === null ? '—' : `${price.change_krw > 0 ? '+' : ''}${fmtNum(price.change_krw)}원`}</span>
            <span class="num">(${fmtPct(price.change_pct, 2)})</span>
            <span class="muted small" style="font-weight:500">전일 대비 · 기준일 ${esc(price.as_of_date)}</span>
          </div>
          <div class="price-mom">
            <span class="chip">5일 모멘텀 <b class="num ${retCls(price.mom5_pct || 0)}">${fmtPct(price.mom5_pct, 2)}</b></span>
            <span class="chip">20일 모멘텀 <b class="num ${retCls(price.mom20_pct || 0)}">${fmtPct(price.mom20_pct, 2)}</b></span>
            <span class="chip">20일 변동성(일) <b class="num">${price.vol20_pct === null ? '—' : `${price.vol20_pct.toFixed(2)}%`}</b></span>
            <span class="chip">정량 스코어 <b class="num ${retCls(price.quant_score || 0)}">${price.quant_score === null ? '—' : fmtSigned(price.quant_score, 1)}</b></span>
          </div>
          <div class="price-meta">
            <div class="formula">${esc(price.formula)}</div>
            <div>${price.usd_oz !== undefined ? `GC=F <b class="num">$${Number(price.usd_oz).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</b>/oz × USD/KRW <b class="num">${Number(price.usdkrw).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</b> ÷ 31.1034768 → <b class="num">${fmtNum(price.gold_krw)}원</b>` : ''}</div>
            <div>${esc(price.source_note)}</div>
            ${price.krx_actual !== null && price.krx_actual !== undefined ? `<div>KRX 공식 종가 <b class="num">${fmtNum(price.krx_actual)}원</b> · 괴리율 <b class="num ${retCls(price.krx_premium_pct || 0)}">${fmtSigned(price.krx_premium_pct, 2)}%</b></div>` : ''}
          </div>
        </article>
        ${signalHTML}
        <article class="card timeline-card">
          <div class="card-head"><div class="card-title"><span class="idx">03</span> 오늘의 타임라인 — 08:30 예측 → 09:40 개장 진정 체크 → 15:10 체결(마감 15:30 전) → 15:45 정산</div><span class="badge badge-info">${esc(f.today.date)} (${weekdayKo(f.today.date)})</span></div>
          <div class="timeline">${timelineHTML(f.today)}</div>
          ${scheduleNoteHTML()}
        </article>
      </div>
      <aside class="col-side">
        <article class="card fee-card">
          <div class="card-head"><div class="card-title"><span class="idx">FEE</span> 왕복 마찰비용 · 손익분기</div><span class="badge badge-gold">1g · 10원 호가</span></div>
          <div class="fee-list">${feeRows}</div>
          <div class="fee-highlight">
            <div class="big">${esc(fee.break_even_text)}</div>
            <div class="sub">${esc(fee.break_even_fee_text)}</div>
          </div>
          <div class="fee-notes">
            <div>· ${esc(fee.tax_note)}</div>
            <div>· ${esc(fee.unit_note)}</div>
            <div>· 하루 최대 1회 매매 (수동 계좌·자동매매 봇 동일 · 애매하면 관망·매매 없음)</div>
          </div>
        </article>
        <article class="card forward-mini">
          <div class="card-head"><div class="card-title"><span class="idx">FWD</span> 실전 포워드 테스트</div><span class="badge badge-normal">D+${f.trading_days_completed}</span></div>
          <div class="row"><span class="muted">개시일</span><span class="num">${esc(f.start_date)} (${weekdayKo(f.start_date)})</span></div>
          <div class="row"><span class="muted">진행 거래일</span><span class="num">${f.trading_days_completed}거래일차 (D+${f.trading_days_completed})</span></div>
          <div class="row"><span class="muted">예측 적중률</span><span class="num">${f.prediction_stats.hit_rate_pct === null ? '평가 전' : `${f.prediction_stats.hit_rate_pct}% (${f.prediction_stats.hits}/${f.prediction_stats.evaluated})`}</span></div>
          <div class="row"><span class="muted">예측 대기/완료</span><span class="num">${f.prediction_stats.pending}건 대기 · ${f.prediction_stats.evaluated}건 평가</span></div>
          <div class="row"><span class="muted">시작 자산</span><span class="num">4대 봇 각 10,000,000원</span></div>
          ${f.first_prediction_pending ? `<div class="notice-inline notice-ok">오늘 기준 대기 중 · 첫 장전 신호 <b>2026-12-23(수) 08:30</b> (cron 08:23 KST)</div>` : ''}
        </article>
        <article class="card risk-mini">
          <div class="card-head"><div class="card-title"><span class="idx">RISK</span> 리스크 안전장치 상태</div><span class="badge badge-info">자동매매 봇 3종</span></div>
          <div class="risk-mini-list">${riskMini || '<div class="tbl-empty">계좌 정보 없음</div>'}</div>
          <div class="schedule-note">기준 변경·일시정지·재개는 <button class="btn btn-sm" data-goto="forward" type="button">리더보드</button> 의 리스크 패널에서 할 수 있습니다.</div>
        </article>
      </aside>
    </div>

    <h2 class="section-title">핵심 거시 지표 5종</h2>
    <div class="indicator-grid">${indHTML}</div>

    <h2 class="section-title">최근 사전 예측 → 장마감 실제 결과</h2>
    <article class="card card-tight">
      <div class="card-head" style="margin-bottom:8px">
        <div class="card-title">예측 적중 타임라인</div>
        <div class="chips">
          <span class="chip">평가 완료 <b class="num">${f.prediction_stats.evaluated}</b>건</span>
          <span class="chip">적중 <b class="num up">${f.prediction_stats.hits}</b>건</span>
          <span class="chip">적중률 <b class="num">${f.prediction_stats.hit_rate_pct === null ? '—' : `${f.prediction_stats.hit_rate_pct}%`}</b></span>
        </div>
      </div>
      ${predictionRowsHTML(f.recent_predictions.length ? f.recent_predictions : [], 4)}
    </article>

    <h2 class="section-title">최신 금·거시 뉴스</h2>
    <article class="card card-tight">
      <div class="card-head" style="margin-bottom:8px">
        <div class="card-title">뉴스 감성 <b class="num ${retCls(d.news_preview.news_score || 0)}">${d.news_preview.news_score === null ? '—' : fmtSigned(d.news_preview.news_score, 1)}</b> · 수집 ${fmtNum(d.news_preview.count)}건</div>
        <button class="btn btn-sm" data-goto="news" type="button">뉴스·리서치 전체 보기 →</button>
      </div>
      ${(d.news_preview.items || []).slice(0, 3).map((n) => `<div class="event-row" style="align-items:center">
          <span class="badge ${n.sentiment_label === '호재' ? 'badge-up' : n.sentiment_label === '악재' ? 'badge-down' : 'badge-info'}">${esc(n.sentiment_label || '중립')} ${n.sentiment_score === null ? '' : fmtSigned(n.sentiment_score, 0)}</span>
          <a class="event-msg" href="${esc(n.link)}" target="_blank" rel="noopener noreferrer" style="text-decoration:none">${esc(n.title)}</a>
          <span class="event-time">${esc(n.source || '')} · ${esc(fmtDate(n.published_at))}</span>
        </div>`).join('') || '<div class="tbl-empty">수집된 뉴스가 없습니다.</div>'}
    </article>
  </section>`;
  return html;
}

// ---------------------------------------------------------------------------
// 포워드 리더보드 탭
// ---------------------------------------------------------------------------
function forwardBotCardHTML(a, rank) {
  const managed = a.risk_managed;
  const rc = retCls(a.cum_return_pct);
  const statusBadge = managed ? `<span class="badge ${STATUS_BADGE[a.paused ? 'PAUSED' : a.cooldown_days_left > 0 ? 'COOLDOWN' : a.defensive ? 'DEFENSIVE' : 'NORMAL']}">${a.paused ? '자동매매 정지' : a.cooldown_days_left > 0 ? `쿨다운 ${a.cooldown_days_left}일` : a.defensive ? '방어 모드' : '정상 가동'}</span>` : '<span class="badge badge-info">기준선 · 리스크 규칙 제외</span>';
  let statusDetail = '';
  if (managed) {
    if (a.paused) statusDetail = a.pause_reason || '자동매매 정지';
    else if (a.cooldown_days_left > 0) statusDetail = `신규 매수 금지 · 잔여 ${a.cooldown_days_left}거래일`;
    else if (a.defensive) statusDetail = '1회 매수 비중 50% 축소';
    else if (a.fee_brake) statusDetail = '보수 모드 · 확신도 임계 상향';
    else statusDetail = '모든 안전장치 여유 있음';
  }
  return `<article class="bot-card ${rank === 0 ? 'rank-1' : ''}">
    <div class="bot-head">
      <span class="badge ${a.badge === '핵심 추천' ? 'badge-gold' : a.badge === '기준선' ? 'badge-info' : 'badge-info'}">${esc(a.badge)}</span>
      ${statusBadge}
    </div>
    <div class="bot-name">${esc(a.name)}</div>
    <div class="bot-tagline">${esc(a.tagline)}</div>
    <div class="bot-equity num">${fmtNum(a.equity)}<span class="won">원</span></div>
    <div class="bot-ret"><span class="${rc}">${arrow(a.cum_return_pct)} ${fmtPct(a.cum_return_pct, 2)}</span><span class="pnl">${fmtSigned(a.net_profit_krw)}원</span></div>
    <div class="bot-stats">
      <span class="k">보유</span><span class="v">${fmtNum(a.grams)}g${a.grams > 0 ? ` · 평단 ${fmtNum(a.avg_cost)}` : ''}</span>
      <span class="k">거래 횟수</span><span class="v">${a.trade_count}건</span>
      <span class="k">누적 수수료</span><span class="v">${fmtNum(a.total_fees_krw)}원</span>
      <span class="k">승률</span><span class="v">${a.win_rate_pct === null ? '—' : `${a.win_rate_pct}%`}</span>
      <span class="k">최대낙폭 MDD</span><span class="v">-${Number(a.mdd_pct || 0).toFixed(2)}%</span>
      <span class="k">기준선 대비 Alpha</span><span class="v ${retCls(a.alpha_pct || 0)}">${fmtSigned(a.alpha_pct, 2)}%p</span>
    </div>
    ${managed ? `<div class="bot-status-line">${a.paused ? '' : `<span class="badge ${a.fee_brake ? 'badge-gold' : 'badge-info'}">${a.fee_brake ? '보수 모드 · 수수료 브레이크' : '수수료 브레이크 미발동'}</span>`}<span>${esc(statusDetail)}</span></div>` : `<div class="bot-status-line"><span>가만히 뒀을 때의 기준 — 첫 정산 후 매수·보유만 합니다.</span></div>`}
    ${a.paused ? `<div class="bot-pause"><span class="msg">${esc(a.pause_code === 'MANUAL' ? '사용자 수동 일시정지' : '서킷브레이커 발동')} · ${esc(fmtDateTime(a.paused_at))}</span><span>${esc(a.pause_reason || '')}</span><button class="btn btn-sm btn-primary" data-risk-resume="${esc(a.strategy_id)}" type="button">재개하기</button></div>` : ''}
  </article>`;
}

function headroomHTML(label, pp, limit, unit = '%') {
  const danger = pp <= 0.01;
  const warn = pp <= Math.max(0.5, limit * 0.3);
  const pct = Math.max(0, Math.min(100, (pp / (limit || 1)) * 100));
  const cls = danger ? 'danger' : warn ? 'warn' : '';
  return `<div class="headroom-cell"><span class="num small ${danger ? 'up' : ''}">${pp > 0 ? `+${pp.toFixed(2)}` : `${pp.toFixed(2)}`}%p</span><div class="headroom-bar ${cls}"><i style="width:${pct.toFixed(1)}%"></i></div><span class="xsmall faint">${esc(label)} -${limit}${unit}까지</span></div>`;
}

function riskPanelHTML(risk) {
  const r = risk.rules;
  const states = risk.states || [];
  const rows = states.map((s) => {
    const st = s.status;
    const badge = `<span class="badge ${STATUS_BADGE[st] || 'badge-info'}">${esc(s.statusLabel)}${st === 'COOLDOWN' ? ` ${s.cooldown_days_left}일` : ''}</span>`;
    const feePct = Math.min(100, s.fee_brake_ratio_pct || 0);
    const feeCls = s.fee_brake ? 'danger' : feePct > 70 ? 'warn' : '';
    return `<tr>
      <td><b>${esc(s.name)}</b>${s.fee_brake ? ' <span class="badge badge-gold">보수 모드</span>' : ''}<div class="xsmall faint">${esc(s.statusDetail || '')}</div></td>
      <td>${badge}</td>
      <td class="r num ${retCls(s.cum_return_pct)}">${fmtPct(s.cum_return_pct, 2)}<div class="xsmall faint">${fmtNum(s.equity)}원</div></td>
      <td>${headroomHTML('총 손실 정지선', s.to_circuit_loss_pp, r.circuit_loss_pct)}</td>
      <td>${headroomHTML('고점 대비 MDD', s.to_circuit_mdd_pp, r.circuit_mdd_pct)}</td>
      <td>${headroomHTML('방어 모드', s.to_defensive_pp, r.defensive_loss_pct)}</td>
      <td><div class="headroom-cell">
        <span class="num small ${s.fee_brake ? 'up' : ''}">${fmtNum(s.fees_last_window)} / ${fmtNum(s.fee_threshold)}원</span>
        <div class="headroom-bar ${feeCls}"><i style="width:${feePct.toFixed(1)}%"></i></div>
        <span class="xsmall faint">최근 ${r.fee_window_days}거래일 수수료 · 시드의 ${r.fee_brake_pct}%</span>
      </div></td>
      <td class="nowrap">
        ${s.paused
          ? `<button class="btn btn-sm btn-primary" data-risk-resume="${esc(s.strategy_id)}" type="button">재개하기</button>`
          : `<button class="btn btn-sm btn-danger-ghost" data-risk-pause="${esc(s.strategy_id)}" type="button">일시정지</button>`}
      </td>
    </tr>`;
  }).join('');

  const events = (risk.events || []).slice(0, 8).map((e) => `<div class="event-row">
      <span class="event-time">${esc(fmtDateTime(e.event_at))}</span>
      <span class="badge ${(e.code || '').includes('PAUSE') ? 'badge-paused' : (e.code || '').includes('COOLDOWN') ? 'badge-cooldown' : (e.code || '').includes('FEE') ? 'badge-gold' : 'badge-info'}">${esc(e.code || e.event_type || 'EVENT')}</span>
      <span class="event-msg">${esc((e.strategy_id === 'ALL' ? '[전체] ' : '') + (e.message || ''))}</span>
    </div>`).join('') || '<div class="tbl-empty">아직 발동 이력이 없습니다. 안전장치가 작동하면 여기에 기록됩니다.</div>';

  return `<article class="card" id="risk-panel">
    <div class="card-head">
      <div class="card-title"><span class="idx">RISK</span> 리스크 안전장치 (자동매매 봇 3종 · 기준선 buy_hold 제외)</div>
      <div class="btn-row">
        <button class="btn btn-sm btn-danger-ghost" data-risk-pause="all" type="button">전체 일시정지</button>
        <button class="btn btn-sm" data-risk-resume="all" type="button">전체 재개</button>
      </div>
    </div>
    <div class="risk-rules">
      <div class="rule-box"><div class="t"><span class="n">01</span> 연속 손절 쿨다운</div><div class="d">손실 실현(매도) <b>${r.max_consecutive_stops}회 연속</b> 시 <b>${r.cooldown_days}거래일</b> 신규 매수 금지</div><div class="val">${r.max_consecutive_stops}연속 → ${r.cooldown_days}거래일 정지</div></div>
      <div class="rule-box"><div class="t"><span class="n">02</span> 방어 모드 (Caution)</div><div class="d">기준 자산 대비 누적 <b>-${r.defensive_loss_pct}%</b> 도달 시 1회 매수 비중 <b>${r.defensive_size_cut_pct}% 축소</b></div><div class="val">-${r.defensive_loss_pct}% → 매수 비중 ${100 - r.defensive_size_cut_pct}%</div></div>
      <div class="rule-box"><div class="t"><span class="n">03</span> 서킷브레이커 (킬 스위치)</div><div class="d">총 손실 <b>-${r.circuit_loss_pct}%</b> 또는 고점 대비 낙폭(MDD) <b>-${r.circuit_mdd_pct}%</b> 도달 시 즉시 <b>PAUSED</b><br>${r.liquidate_on_pause ? '<b>정지 시 전량 현금화</b> 옵션 ON' : '기본: 신규 매매 중단 + 보유 유지, 사용자 확인 대기'}</div><div class="val">-${r.circuit_loss_pct}% / MDD -${r.circuit_mdd_pct}% → 정지</div></div>
      <div class="rule-box"><div class="t"><span class="n">04</span> 수수료 과매매 브레이크</div><div class="d">최근 <b>${r.fee_window_days}거래일</b> 누적 수수료가 시드의 <b>${r.fee_brake_pct}%</b> 초과 시 보수 모드 — 확신도 임계 <b>+${r.fee_brake_score_boost}점</b></div><div class="val">${fmtNum(10000000 * r.fee_brake_pct / 100)}원 초과 → 임계 +${r.fee_brake_score_boost}점</div></div>
    </div>
    <div class="table-wrap"><table class="tbl">
      <thead><tr><th>봇</th><th>상태</th><th class="r">누적 손익</th><th>총 손실 정지선 여유</th><th>MDD 정지선 여유</th><th>방어 모드 여유</th><th>수수료 브레이크</th><th>제어</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="8"><div class="tbl-empty">자동매매 봇 계좌 정보가 없습니다.</div></td></tr>'}</tbody>
    </table></div>
    <div class="schedule-note">여유가 <b>0%p 이하</b>면 해당 기준에 도달한 것입니다. '재개하기'는 현재 자산을 <b>새 손익·고점 기준선</b>으로 다시 설정하고 안전장치를 재감시합니다(기준 이탈 상태가 계속되면 다시 정지될 수 있음).</div>
    <details class="settings-fold">
      <summary>리스크 기준 변경 · 체결 현실성(슬리피지) 설정</summary>
      <div class="fold-body">
        <form id="risk-rules-form" class="form-grid">
          <div class="field"><label>서킷 브레이커 총 손실 (%)</label><input type="number" name="circuit_loss_pct" min="1" max="20" step="0.5" value="${r.circuit_loss_pct}"><span class="hint">-${r.circuit_loss_pct}% 도달 시 정지</span></div>
          <div class="field"><label>서킷 브레이커 MDD (%)</label><input type="number" name="circuit_mdd_pct" min="1" max="30" step="0.5" value="${r.circuit_mdd_pct}"><span class="hint">고점 대비 -${r.circuit_mdd_pct}%</span></div>
          <div class="field"><label>방어 모드 손실 (%)</label><input type="number" name="defensive_loss_pct" min="0.5" max="15" step="0.5" value="${r.defensive_loss_pct}"><span class="hint">총 손실 기준보다 작아야 함</span></div>
          <div class="field"><label>방어 모드 매수 축소 (%)</label><input type="number" name="defensive_size_cut_pct" min="10" max="90" step="5" value="${r.defensive_size_cut_pct}"><span class="hint">1회 매수 비중을 이만큼 축소</span></div>
          <div class="field"><label>연속 손절 횟수</label><input type="number" name="max_consecutive_stops" min="1" max="5" step="1" value="${r.max_consecutive_stops}"><span class="hint">회 연속 손실 실현 시</span></div>
          <div class="field"><label>쿨다운 (거래일)</label><input type="number" name="cooldown_days" min="1" max="10" step="1" value="${r.cooldown_days}"><span class="hint">신규 매수 금지 거래일</span></div>
          <div class="field"><label>수수료 브레이크 기준 (%)</label><input type="number" name="fee_brake_pct" min="0.5" max="5" step="0.1" value="${r.fee_brake_pct}"><span class="hint">시드 대비 최근 창 누적 수수료</span></div>
          <div class="field"><label>수수료 브레이크 창 (거래일)</label><input type="number" name="fee_window_days" min="5" max="60" step="1" value="${r.fee_window_days}"><span class="hint">최근 N거래일 합산</span></div>
          <div class="field"><label>보수 모드 확신도 상향 (점)</label><input type="number" name="fee_brake_score_boost" min="0" max="30" step="1" value="${r.fee_brake_score_boost}"><span class="hint">진입 임계 자동 상향</span></div>
          <div class="field"><label>정지 시 전량 현금화 옵션</label><label class="toggle"><input type="checkbox" name="liquidate_on_pause" ${r.liquidate_on_pause ? 'checked' : ''}>정지 발동 시 보유분 전량 매도</label><span class="hint">끄면 기본: 보유 유지 + 사용자 확인 대기</span></div>
          <div class="field" style="justify-content:flex-end"><span class="hint">&nbsp;</span><div class="btn-row"><button class="btn btn-primary btn-sm" type="submit">기준 저장</button><button class="btn btn-sm" type="button" id="risk-rules-reset">기본값</button></div></div>
        </form>
        <form id="exec-settings-form" class="form-grid">
          <div class="field"><label>체결 슬리피지</label><label class="toggle"><input type="checkbox" name="slippage_enabled" ${risk.settings.slippage_enabled ? 'checked' : ''}>모델링 ON (매수 불리/매도 불리)</label><span class="hint">수수료 0.22%와 별도</span></div>
          <div class="field"><label>슬리피지 (%)</label><input type="number" name="slippage_pct" min="0" max="1" step="0.01" value="${risk.settings.slippage_pct}"><span class="hint">기본 0.05%</span></div>
          <div class="field"><label>최소 슬리피지 (원/g)</label><input type="number" name="slippage_min_krw" min="0" max="1000" step="10" value="${risk.settings.slippage_min_krw}"><span class="hint">기본 10원 · 10원 호가 정렬</span></div>
          <div class="field"><label>개장 급변 가드 (%)</label><input type="number" name="open_check_gap_pct" min="0.5" max="5" step="0.1" value="${risk.settings.open_check_gap_pct}"><span class="hint">09:40 기준가 대비 ±% 급변 시 추격매수 보류</span></div>
          <div class="field" style="justify-content:flex-end"><span class="hint">&nbsp;</span><div class="btn-row"><button class="btn btn-primary btn-sm" type="submit">설정 저장</button></div></div>
        </form>
        <div class="schedule-note">슬리피지 모델: 매수 체결가 = 기준가 + max(기준가×%, 최소원) → 10원 단위 올림 · 매도 체결가 = 기준가 − max(...) → 10원 단위 내림. 설정은 다음 체결(포워드 봇·수동 모의투자)부터 적용됩니다.</div>
      </div>
    </details>
    <div class="section-head" style="margin-top:12px"><div class="card-title" style="font-size:12px">최근 리스크 발동 이력</div></div>
    <div class="event-list">${events}</div>
  </article>`;
}

function renderForward(d) {
  const p = d.progress;
  const accounts = d.accounts.slice().sort((a, b) => b.cum_return_pct - a.cum_return_pct);
  const byId = Object.fromEntries(d.accounts.map((a) => [a.strategy_id, a]));
  const predStats = d.prediction_stats;

  const dates = d.equity_series.map((r) => r.date);
  const equitySeries = STRATEGY_IDS.map((sid) => ({
    key: sid, name: (byId[sid] || {}).name || sid, color: CHART_COLORS[sid],
    values: d.equity_series.map((r) => r[sid]),
  }));
  const latestEquity = {};
  STRATEGY_IDS.forEach((sid) => { const a = byId[sid]; latestEquity[sid] = a ? a.equity : null; });
  const hasChartData = dates.length >= 1;
  const chartHTML = hasChartData
    ? `<div class="chart-wrap">${multiLineChart(dates, equitySeries, { height: 300, includeBaseline: 10000000, ariaLabel: '포워드 테스트 4대 봇 자산 곡선' })}</div>
       <div class="legend">${equitySeries.map((s) => `<span class="legend-item"><i class="legend-swatch" style="background:${s.color}"></i>${esc(s.name)} <span class="v">${latestEquity[s.key] === null ? '—' : `${fmtNum(latestEquity[s.key])}원`}</span></span>`).join('')}</div>
       ${dates.length < 2 ? '<div class="schedule-note">아직 정산 포인트가 1개(D+0 개시 기준선)입니다. 첫 정산(2026-12-23 15:45)부터 자산 곡선이 쌓입니다.</div>' : ''}`
    : '<div class="tbl-empty">포워드 자산 곡선은 첫 정산부터 쌓입니다.</div>';

  // 체결 로그 필터
  const fTrade = d.trades.filter((t) => (state.fwdFilter.strategy === 'all' || t.strategy_id === state.fwdFilter.strategy) && (state.fwdFilter.side === 'all' || t.side === state.fwdFilter.side));
  const resultsById = {};
  d.accounts.forEach((a) => {
    resultsById[a.strategy_id] = { name: a.name, total_fees_krw: a.total_fees_krw, trade_count: a.trade_count };
  });

  const today = d.today;
  const todayObj = { prediction: today.prediction, open_check: today.open_check, trades_today: today.trades_today_total, snapshot_today: today.snapshot_today, phases: today.phases };

  const html = `<section class="page">
    <div class="section-head">
      <div>
        <h1 style="font-size:22px;letter-spacing:-0.02em">포워드 리더보드 <span class="badge badge-forest badge-normal" style="vertical-align:3px">실전 포워드 테스트</span></h1>
        <p class="section-desc" style="margin-top:4px">${esc(p.start_date)} 개시 · 오늘부터 앞으로 매일 쌓이는 실전 Paper Trading 기록입니다. (과거 백테스트는 <b>백테스트(과거 참고)</b> 탭에 따로 있습니다.)</p>
      </div>
      <div class="chips">
        <span class="chip">진행 <b class="num">${esc(p.day_label)}</b> · ${p.trading_days_completed}거래일차</span>
        <span class="chip">현재 기준가 <b class="num">${fmtNum(p.price)}원</b></span>
        <span class="chip">4대 봇 동일 시드 <b class="num">10,000,000원</b></span>
      </div>
    </div>

    <div class="banner banner-forest">
      <div class="b-main">
        <div class="b-title">${p.status === 'waiting'
          ? `D+0 · 오늘 기준 대기 중 — 첫 장전 신호는 2026-12-23(수) 08:30 (cron 08:23 KST)`
          : `D+${p.trading_days_completed} 진행 중 · 예측 적중률 ${predStats.hit_rate_pct === null ? '평가 전' : `${predStats.hit_rate_pct}%`} (${predStats.hits}/${predStats.evaluated}건)`}</div>
        <div class="b-desc">08:30 장전 예측 저장 → 09:40 개장 40분 진정 체크(급변 시 추격매수 보류) → 15:10 마감 20분 전 최종 판단·체결(마감 15:30 전 · 하루 최대 1회 · 애매하면 관망·매매 없음 · 슬리피지 반영) → 15:45 장마감 종가 정산. 4대 봇 모두 10,000,000원 · 0g · 0건에서 출발했습니다.</div>
      </div>
    </div>

    <div class="timeline">${timelineHTML(todayObj)}</div>
    ${scheduleNoteHTML()}

    <h2 class="section-title">4대 봇 현재 성과 <span class="faint small" style="font-weight:500">수익률 순</span></h2>
    <div class="bot-grid">${accounts.map((a, i) => forwardBotCardHTML(a, i)).join('')}</div>

    <h2 class="section-title">자산 곡선 · 누적 수수료 비교</h2>
    <div class="grid-desk" style="grid-template-columns:minmax(0,1.55fr) minmax(0,1fr)">
      <article class="card chart-card">
        <div class="card-head"><div class="card-title">4대 봇 일별 자산 곡선 (Equity Curve)</div><span class="badge badge-info">기준선 10,000,000원</span></div>
        ${chartHTML}
      </article>
      <article class="card">
        <div class="card-head"><div class="card-title">누적 지불 수수료 비교</div><span class="badge badge-gold">매수·매도 각 0.22%</span></div>
        ${feeBarsHTML(resultsById)}
        <div class="schedule-note">슬리피지는 체결가에 반영되어 거래금액과 수수료에 간접 영향을 줍니다. 수수료는 각 체결 금액의 0.22%입니다.</div>
      </article>
    </div>

    <h2 class="section-title">오늘의 사전 예측 → 장마감 실제 결과 (적중률 추적)</h2>
    <article class="card card-tight">
      <div class="card-head" style="margin-bottom:8px">
        <div class="card-title">예측 타임라인 <span class="xsmall faint" style="font-weight:500">받은 신호를 미리 저장한 뒤 15:45 종가로 정산</span></div>
        <div class="chips">
          <span class="chip">총 예측 <b class="num">${predStats.total}</b>건</span>
          <span class="chip">평가 완료 <b class="num">${predStats.evaluated}</b>건</span>
          <span class="chip">적중 <b class="num up">${predStats.hits}</b>건</span>
          <span class="chip">적중률 <b class="num">${predStats.hit_rate_pct === null ? '—' : `${predStats.hit_rate_pct}%`}</b></span>
          <span class="chip">평가 대기 <b class="num">${predStats.pending}</b>건</span>
        </div>
      </div>
      ${predictionRowsHTML(d.predictions, 10)}
    </article>

    <h2 class="section-title">리스크 안전장치 · 자동매매 중단 기준</h2>
    ${riskPanelHTML(d.risk)}

    <h2 class="section-title">포워드 체결 이력</h2>
    <article class="card card-tight">
      <div class="card-head" style="margin-bottom:8px">
        <div class="card-title">전체 체결 로그 <span class="faint small">(${d.trades.length}건)</span></div>
        <div class="filters">
          <select id="fwd-filter-strategy" aria-label="봇 필터">
            <option value="all">전체 봇</option>
            ${STRATEGY_IDS.map((sid) => `<option value="${sid}" ${state.fwdFilter.strategy === sid ? 'selected' : ''}>${esc((byId[sid] || {}).name || sid)}</option>`).join('')}
          </select>
          <select id="fwd-filter-side" aria-label="구분 필터">
            <option value="all">전체 구분</option>
            <option value="buy" ${state.fwdFilter.side === 'buy' ? 'selected' : ''}>매수</option>
            <option value="sell" ${state.fwdFilter.side === 'sell' ? 'selected' : ''}>매도</option>
          </select>
        </div>
      </div>
      ${tradeTableHTML(fTrade, { empty: '아직 체결 이력이 없습니다(0건). 첫 체결은 2026-12-23(수) 15:10 장중 체결(마감 15:30 전) 후 기록됩니다 — 하루 최대 1회, 애매하면 관망·매매 없음.' })}
      ${d.trades.some((t) => t.timing === 'delayed') ? '<div class="schedule-note">일부 체결에 <b>지연 체결(장외)</b> 배지가 붙어 있습니다 — GitHub Actions cron 이 지연돼 장마감(15:30) 이후에 실행된 경우로, 실제 실행 시각과 장외 체결임을 투명하게 표시합니다.</div>' : ''}
    </article>
  </section>`;
  return html;
}

function wireRiskControls(root) {
  $$('[data-risk-resume]', root).forEach((btn) => {
    btn.onclick = async () => {
      const sid = btn.dataset.riskResume;
      btn.disabled = true;
      try {
        const res = await api('/api/risk', { method: 'POST', body: JSON.stringify({ action: 'resume', strategy_id: sid }) });
        toast(res.message || '자동매매를 재개했습니다.', 'ok');
        await refreshCurrent(true);
      } catch (e) {
        toast(e.message, 'err');
        btn.disabled = false;
      }
    };
  });
  $$('[data-risk-pause]', root).forEach((btn) => {
    btn.onclick = async () => {
      const sid = btn.dataset.riskPause;
      const ok = await confirmModal({
        title: sid === 'all' ? '자동매매 봇 3종 전체 일시정지' : '자동매매 일시정지',
        body: '신규 매수·매도가 중단되고 보유분은 유지됩니다. 언제든 <b>재개하기</b>로 다시 켤 수 있습니다.',
        confirmLabel: '일시정지', danger: true,
      });
      if (!ok) return;
      btn.disabled = true;
      try {
        const res = await api('/api/risk', { method: 'POST', body: JSON.stringify({ action: 'pause', strategy_id: sid, reason: '사용자 수동 일시정지 (자동매매 중단)' }) });
        toast(res.message || '일시정지했습니다.', 'ok');
        await refreshCurrent(true);
      } catch (e) {
        toast(e.message, 'err');
        btn.disabled = false;
      }
    };
  });
  const rulesForm = $('#risk-rules-form', root);
  if (rulesForm) {
    rulesForm.onsubmit = async (ev) => {
      ev.preventDefault();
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
      } catch (e) { toast(e.message, 'err'); }
    };
    const resetBtn = $('#risk-rules-reset', root);
    if (resetBtn) resetBtn.onclick = async () => {
      try {
        const res = await api('/api/risk', { method: 'POST', body: JSON.stringify({ action: 'reset_rules' }) });
        toast(res.message || '기본값으로 되돌렸습니다.', 'ok');
        await refreshCurrent(true);
      } catch (e) { toast(e.message, 'err'); }
    };
  }
  const execForm = $('#exec-settings-form', root);
  if (execForm) {
    execForm.onsubmit = async (ev) => {
      ev.preventDefault();
      const fd = new FormData(execForm);
      const settings = {
        slippage_enabled: !!fd.get('slippage_enabled'),
        slippage_pct: Number(fd.get('slippage_pct')),
        slippage_min_krw: Math.trunc(Number(fd.get('slippage_min_krw'))),
        open_check_gap_pct: Number(fd.get('open_check_gap_pct')),
      };
      try {
        const res = await api('/api/risk', { method: 'POST', body: JSON.stringify({ action: 'update_settings', settings }) });
        toast(res.message || '체결 현실성 설정을 저장했습니다.', 'ok');
        await refreshCurrent(true);
      } catch (e) { toast(e.message, 'err'); }
    };
  }
}

function wireForwardFilters(data) {
  const fs = $('#fwd-filter-strategy');
  if (fs) fs.onchange = () => { state.fwdFilter.strategy = fs.value; rerenderForward(); };
  const fd = $('#fwd-filter-side');
  if (fd) fd.onchange = () => { state.fwdFilter.side = fd.value; rerenderForward(); };
}

// ---------------------------------------------------------------------------
// 모의투자 탭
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
  const side = pv.side;
  const isBuy = side === 'buy';
  const feeInfo = data.fees;
  const rows = [
    ['주문 구분', isBuy ? '<b class="up">매수</b>' : '<b class="down">매도</b>'],
    ['수량', `${fmtNum(pv.grams)}g`],
    ['기준가 (주문 시점)', `${fmtNum(pv.ref)}원`],
    ['슬리피지 반영 체결가', `${fmtNum(pv.fill)}원 <span class="faint">(${isBuy ? '+' : '−'}${fmtNum(pv.slip)}원 · ${feeInfo.slippage_enabled ? `${feeInfo.slippage_pct}% / 최소 ${data.settings.slippage_min_krw}원` : 'OFF'})</span>`],
    [isBuy ? '체결금액' : '매도금액', `${fmtNum(pv.gross)}원`],
    ['수수료 0.22%', `${fmtNum(pv.fee)}원`],
  ];
  return rows.map(([k, v]) => `<div class="prow"><span class="k">${k}</span><span class="v">${v}</span></div>`).join('')
    + `<div class="prow total"><span class="k">${isBuy ? '총 결제액 (현금 차감)' : '실수령액 (현금 입금)'}</span><span class="v ${isBuy ? 'up' : 'down'}">${fmtNum(pv.total)}원</span></div>`
    + (isBuy ? '' : `<div class="prow"><span class="k">예상 실현손익 (수수료·평균단가 반영)</span><span class="v ${retCls(pv.pnl)}">${fmtSigned(pv.pnl)}원</span></div>`)
    + `<div class="prow"><span class="k">본전 도달 필요 상승률</span><span class="v">수수료만 +0.44% · 슬리피지 포함 +${feeInfo.friction_pct.toFixed(2)}%</span></div>`;
}

function renderPortfolio(data) {
  const a = data.account;
  const pv = portfolioPreview(data, state.pf.side, state.pf.grams);
  const rc = retCls(a.total_pnl);
  const ms = localMarketStatus();
  const freeFill = Number(a.free_fill) === 1;
  const canTradeMarket = ms.open || freeFill;
  const todayTraded = a.today_traded;
  const side = state.pf.side;
  const maxG = Math.max(0, E.maxBuyGrams(a.cash_krw, E.slippageAdjust(data.price.ref, 'buy', data.settings.slippage_enabled, data.settings.slippage_pct, data.settings.slippage_min_krw).fill));
  const peek = $('.notice-inline');

  let blockMsg = null;
  if (todayTraded) blockMsg = { cls: 'notice-up', text: `오늘은 이미 1회 매매했습니다. 하루 최대 1회 제한으로 같은 날짜 2회째는 차단됩니다. 내일 다시 가능하며, 시뮬레이션용으로 '오늘 매매 한도 리셋'을 누를 수 있습니다.` };
  else if (!canTradeMarket) blockMsg = { cls: 'notice-warn', text: `현재 장외 시간입니다(${ms.label}). '시뮬레이션 자유 체결'을 켜면 언제든 현재 기준가로 체결됩니다.` };
  else if (pv.over) blockMsg = side === 'buy' ? { cls: 'notice-muted', text: '수량을 1g 이상 정수로 입력하세요.' } : { cls: 'notice-muted', text: '매도 수량을 1g 이상 정수로 입력하세요.' };
  else if (pv.insufficient) blockMsg = side === 'buy' ? { cls: 'notice-up', text: `현금 부족: 총 결제액 ${fmtWon(pv.total)} > 보유 현금 ${fmtWon(a.cash_krw)}.` } : { cls: 'notice-up', text: `보유 수량 부족: ${fmtNum(pv.grams)}g 요청 > 보유 ${fmtNum(a.grams)}g.` };

  const submitDisabled = todayTraded || !canTradeMarket || pv.over || pv.insufficient;

  const trades = data.trades || [];
  const tradeRows = trades.map((t) => `<tr>
      <td class="num">${esc(fmtDateFull(t.trade_date))} ${esc(fmtTimeHM(t.executed_at))}</td>
      <td class="c"><span class="badge ${t.side === 'buy' ? 'badge-up' : 'badge-down'}">${t.side === 'buy' ? '매수' : '매도'}</span></td>
      <td class="r num">${fmtNum(t.grams)}g</td>
      <td class="r num">${fmtNum(t.ref_price)}</td>
      <td class="r num">${t.slippage_krw ? `+${fmtNum(t.slippage_krw)}` : '0'}</td>
      <td class="r num">${fmtNum(t.fill_price)}</td>
      <td class="r num">${fmtNum(t.gross_krw)}</td>
      <td class="r num">${fmtNum(t.fee_krw)}</td>
      <td class="r num ${t.realized_pnl_krw === null ? '' : retCls(t.realized_pnl_krw)}">${t.realized_pnl_krw === null ? '—' : `${fmtSigned(t.realized_pnl_krw)}원`}</td>
      <td class="r num">${fmtNum(t.net_krw)}</td>
      <td class="r num">${fmtNum(t.cash_after)}</td>
    </tr>`).join('');

  const html = `<section class="page">
    <div class="section-head">
      <div>
        <h1 style="font-size:22px;letter-spacing:-0.02em">내 수동 모의투자 계좌 <span class="badge badge-gold" style="vertical-align:3px">가상 모의투자 · 실제 주문 아님</span></h1>
        <p class="section-desc" style="margin-top:4px">KRX 금 1g 현물 · 정수 g · 10원 호가 · 수수료 0.22% · 슬리피지 반영 · <b>하루 최대 1회</b> · 평일 09:00~15:30 KST 장 운영</p>
      </div>
      <div class="btn-row">
        <label class="toggle" title="장외에도 현재 기준가로 즉시 체결"><input type="checkbox" id="pf-free-fill" ${freeFill ? 'checked' : ''}> 시뮬레이션 자유 체결</label>
        <span class="pill ${ms.open ? 'pill-open' : 'pill-closed'}">${ms.open ? '장중' : '장외'} · ${esc(ms.label)}</span>
      </div>
    </div>

    <div class="summary-grid">
      <div class="stat-card"><div class="k">총자산 (평가금액 + 현금)</div><div class="v">${fmtNum(a.equity)}<span class="unit"> 원</span></div><div class="s ${rc}">수익률 ${fmtPct(a.return_pct, 2)} · ${fmtSigned(a.total_pnl)}원</div></div>
      <div class="stat-card"><div class="k">평가손익 (수수료 반영)</div><div class="v ${retCls(a.unrealized_pnl)}">${fmtSigned(a.unrealized_pnl)}<span class="unit"> 원</span></div><div class="s">${a.grams > 0 ? `${fmtPct(a.unrealized_pnl_pct, 2)} · 평균단가 ${fmtNum(a.avg_cost)}원` : '보유 없음'}</div></div>
      <div class="stat-card"><div class="k">현금 · 보유 금</div><div class="v">${fmtNum(a.cash_krw)}<span class="unit"> 원</span></div><div class="s">보유 ${fmtNum(a.grams)}g · 평가금액 ${fmtNum(a.market_value)}원</div></div>
      <div class="stat-card"><div class="k">실현손익 · 누적 수수료</div><div class="v ${retCls(a.realized_pnl_krw)}">${fmtSigned(a.realized_pnl_krw)}<span class="unit"> 원</span></div><div class="s">누적 수수료 ${fmtNum(a.total_fees_krw)}원 · 거래 ${a.trade_count}건</div></div>
    </div>

    ${todayTraded ? `<div class="banner banner-gold"><div class="b-main"><div class="b-title">오늘 1회 매매 완료 (${esc(a.last_trade_date)}) — 하루 최대 1회 제한</div><div class="b-desc">같은 날짜 2회째 주문은 차단됩니다. 내일 장 다시 주문하거나, 시뮬레이션으로 한도를 리셋해 계속 체험할 수 있습니다.</div></div><button class="btn btn-sm" id="pf-reset-daily" type="button">오늘 매매 한도 리셋 (시뮬레이션)</button></div>` : ''}

    <div class="order-grid">
      <article class="card">
        <div class="price-strip">
          <div><div class="k muted small">주문 기준가 · 이론 환산가 (10원 호가 반올림 · ${esc(fmtDateFull(data.price.as_of_date))} 기준)</div><div class="big num">${fmtNum(data.price.ref)}<span class="unit" style="font-size:13px;color:var(--muted)"> 원/g</span></div></div>
          <span class="badge badge-info" style="margin-left:auto">${esc(data.price.source_label)}</span>
        </div>
        <div class="card-head" style="margin-bottom:10px"><div class="card-title">주문 티켓</div>
          <div class="seg" role="group" aria-label="매수 매도 선택">
            <button type="button" class="buy" data-pf-side="buy" aria-pressed="${side === 'buy'}">매수</button>
            <button type="button" class="sell" data-pf-side="sell" aria-pressed="${side === 'sell'}">매도</button>
          </div>
        </div>
        <div class="qty-row">
          <div class="qty-input">
            <button type="button" data-pf-delta="-1" aria-label="1g 빼기">−</button>
            <input id="pf-grams" type="number" inputmode="numeric" min="1" step="1" value="${esc(state.pf.grams)}" aria-label="수량(g)">
            <button type="button" data-pf-delta="1" aria-label="1g 더하기">＋</button>
          </div>
          <span class="muted small">g (정수 1g 단위)</span>
          <div class="quick-chips">
            ${[1, 5, 10].map((n) => `<button type="button" data-pf-set="${n}">${n}g</button>`).join('')}
            ${side === 'buy' ? `<button type="button" data-pf-set="max">최대 ${fmtNum(maxG)}g</button>` : `<button type="button" data-pf-set="all">보유 전량 ${fmtNum(a.grams)}g</button>`}
          </div>
        </div>
        <div class="preview" id="pf-preview">${previewHTML(pv, data)}</div>
        <div id="pf-block">${blockMsg ? `<div class="notice-inline ${blockMsg.cls}">${esc(blockMsg.text)}</div>` : ''}</div>
        <div class="btn-row" style="margin-top:12px">
          <button class="btn ${side === 'buy' ? 'btn-buy' : 'btn-sell'} btn-block" id="pf-submit" type="button" ${submitDisabled ? 'disabled' : ''}>${side === 'buy' ? '매수 주문' : '매도 주문'} · ${fmtNum(pv.total)}원</button>
          ${side === 'sell' && a.grams > 0 ? `<button class="btn" id="pf-sell-all" type="button" ${todayTraded || !canTradeMarket ? 'disabled' : ''}>전량 매도 (${fmtNum(a.grams)}g)</button>` : ''}
        </div>
        <div class="schedule-note">${freeFill ? '시뮬레이션 자유 체결 모드 ON — 장외에도 현재 기준가에 슬리피지를 반영해 즉시 체결됩니다.' : '자유 체결 OFF — 평일 09:00~15:30 KST 장중에만 체결됩니다. 장외에는 토글로 자유 체결을 켜세요.'} · 주문 시점 기준가에 슬리피지(매수 불리 올림 / 매도 불리 내림)·수수료 0.22%가 반영됩니다.</div>
      </article>

      <article class="card">
        <div class="card-head"><div class="card-title">계좌 설정 · 초기화</div></div>
        <div class="field" style="margin-bottom:10px">
          <label for="pf-seed">초기 시드 (원)</label>
          <div class="btn-row"><input class="input num" id="pf-seed" type="number" min="1000000" max="1000000000" step="100000" value="${a.seed_krw}" style="flex:1;min-width:150px"><button class="btn btn-sm" id="pf-seed-apply" type="button">시드 적용</button></div>
          <span class="hint">1,000,000원 ~ 1,000,000,000원 · 시드 변경 시 계좌가 초기화됩니다.</span>
        </div>
        <div class="btn-row">
          <button class="btn btn-sm btn-danger-ghost" id="pf-reset" type="button">계좌 초기화 (거래 내역 삭제)</button>
          ${todayTraded ? '<button class="btn btn-sm" id="pf-reset-daily2" type="button">오늘 매매 한도 리셋</button>' : ''}
        </div>
        <div class="schedule-note">보유 평균단가 ${a.grams > 0 ? fmtNum(a.avg_cost) + '원' : '—'}${a.break_even_price ? ` · 본전 도달가 ${fmtNum(a.break_even_price)}원 (수수료만 +0.44%, 슬리피지 포함 +${a.break_even_rise_with_slippage_pct.toFixed(2)}%)` : ''}.</div>
        <div class="fee-list" style="margin-top:10px">
          <div class="fee-row"><span class="k">수수료 (매수/매도 각)</span><span class="v">0.22%</span></div>
          <div class="fee-row"><span class="k">슬리피지 (매수 ▲ / 매도 ▼)</span><span class="v">${data.settings.slippage_enabled ? `${data.settings.slippage_pct}% · 최소 ${data.settings.slippage_min_krw}원` : 'OFF'}</span></div>
          <div class="fee-row total"><span class="k">손익분기 상승폭</span><span class="v">+${data.fees.friction_pct.toFixed(2)}% (수수료만 +0.44%)</span></div>
        </div>
      </article>
    </div>

    <h2 class="section-title">거래 내역</h2>
    <article class="card card-tight">
      ${trades.length ? `<div class="table-wrap"><table class="tbl">
        <thead><tr><th>일시</th><th class="c">구분</th><th class="r">수량</th><th class="r">기준가</th><th class="r">슬리피지</th><th class="r">체결가</th><th class="r">금액</th><th class="r">수수료</th><th class="r">실현손익</th><th class="r">결제/수령</th><th class="r">현금 잔고</th></tr></thead>
        <tbody>${tradeRows}</tbody></table></div>` : '<div class="tbl-empty">아직 거래 내역이 없습니다. 위 주문 티켓에서 첫 1g 매수를 해 보세요 — 가상 모의투자이며 실제 주문이 아닙니다.</div>'}
    </article>
  </section>`;
  return html;
}

function wirePortfolio(data) {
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
    let blockMsg = null;
    if (todayTraded) blockMsg = { cls: 'notice-up', text: `오늘은 이미 1회 매매했습니다. 하루 최대 1회 제한으로 같은 날짜 2회째는 차단됩니다. 내일 다시 가능하며, 시뮬레이션용으로 '오늘 매매 한도 리셋'을 누를 수 있습니다.` };
    else if (!canTradeMarket) blockMsg = { cls: 'notice-warn', text: `현재 장외 시간입니다(${ms.label}). '시뮬레이션 자유 체결'을 켜면 언제든 현재 기준가로 체결됩니다.` };
    else if (pv.over) blockMsg = side === 'buy' ? { cls: 'notice-muted', text: '수량을 1g 이상 정수로 입력하세요.' } : { cls: 'notice-muted', text: '매도 수량을 1g 이상 정수로 입력하세요.' };
    else if (pv.insufficient) blockMsg = side === 'buy' ? { cls: 'notice-up', text: `현금 부족: 총 결제액 ${fmtWon(pv.total)} > 보유 현금 ${fmtWon(a.cash_krw)}.` } : { cls: 'notice-up', text: `보유 수량 부족: ${fmtNum(pv.grams)}g 요청 > 보유 ${fmtNum(a.grams)}g.` };
    const blk = $('#pf-block');
    if (blk) blk.innerHTML = blockMsg ? `<div class="notice-inline ${blockMsg.cls}">${esc(blockMsg.text)}</div>` : '';
    const submit = $('#pf-submit');
    if (submit) {
      submit.disabled = todayTraded || !canTradeMarket || pv.over || pv.insufficient;
      submit.textContent = `${side === 'buy' ? '매수 주문' : '매도 주문'} · ${fmtNum(pv.total)}원`;
    }
  };
  $$('[data-pf-side]').forEach((b) => {
    b.onclick = () => {
      state.pf.side = b.dataset.pfSide;
      if (state.pf.side === 'sell') state.pf.grams = Math.min(Math.max(1, state.pf.grams), Math.max(1, data.account.grams || 1));
      renderPortfolioTab();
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
      else if (v === 'max') {
        state.pf.grams = Math.max(1, E.maxBuyGrams(data.account.cash_krw, E.slippageAdjust(data.price.ref, 'buy', data.settings.slippage_enabled, data.settings.slippage_pct, data.settings.slippage_min_krw).fill));
      } else state.pf.grams = Number(v);
      const inp = $('#pf-grams'); if (inp) inp.value = state.pf.grams;
      updatePreview();
    };
  });
  const inp = $('#pf-grams');
  if (inp) inp.oninput = () => { state.pf.grams = Math.max(0, Math.trunc(Number(inp.value) || 0)); updatePreview(); };
  const submit = $('#pf-submit');
  if (submit) submit.onclick = async () => {
    submit.disabled = true;
    try {
      const res = await api('/api/portfolio', { method: 'POST', body: JSON.stringify({ action: state.pf.side === 'buy' ? 'buy' : 'sell', grams: Math.trunc(state.pf.grams) }) });
      state.portfolio = res;
      toast(res.message || '주문이 체결되었습니다.', 'ok');
      renderPortfolioTab();
    } catch (e) {
      toast(e.message, 'err');
      try { state.portfolio = await api('/api/portfolio'); } catch (e2) { /* ignore */ }
      renderPortfolioTab();
    }
  };
  const sellAll = $('#pf-sell-all');
  if (sellAll) sellAll.onclick = async () => {
    sellAll.disabled = true;
    try {
      const res = await api('/api/portfolio', { method: 'POST', body: JSON.stringify({ action: 'sell_all' }) });
      state.portfolio = res;
      toast(res.message || '전량 매도 완료.', 'ok');
      renderPortfolioTab();
    } catch (e) {
      toast(e.message, 'err');
      renderPortfolioTab();
    }
  };
  const freeToggle = $('#pf-free-fill');
  if (freeToggle) freeToggle.onchange = async () => {
    try {
      const res = await api('/api/portfolio', { method: 'POST', body: JSON.stringify({ action: 'set_free_fill', value: freeToggle.checked }) });
      state.portfolio = res;
      toast(res.message, 'ok');
      renderPortfolioTab();
    } catch (e) { toast(e.message, 'err'); }
  };
  const resetDaily = async () => {
    try {
      const res = await api('/api/portfolio', { method: 'POST', body: JSON.stringify({ action: 'reset_daily' }) });
      state.portfolio = res;
      toast(res.message, 'ok');
      renderPortfolioTab();
    } catch (e) { toast(e.message, 'err'); }
  };
  ['#pf-reset-daily', '#pf-reset-daily2'].forEach((sel) => { const el = $(sel); if (el) el.onclick = resetDaily; });
  const resetBtn = $('#pf-reset');
  if (resetBtn) resetBtn.onclick = async () => {
    const ok = await confirmModal({ title: '계좌 초기화', body: `보유 금과 거래 내역을 모두 지우고 <b>${fmtWon(data.account.seed_krw)}</b> 시드로 되돌립니다. 계속할까요?`, confirmLabel: '초기화', danger: true });
    if (!ok) return;
    try {
      const res = await api('/api/portfolio', { method: 'POST', body: JSON.stringify({ action: 'reset' }) });
      state.portfolio = res; state.pf.grams = 1;
      toast(res.message, 'ok');
      renderPortfolioTab();
    } catch (e) { toast(e.message, 'err'); }
  };
  const seedApply = $('#pf-seed-apply');
  if (seedApply) seedApply.onclick = async () => {
    const seed = Math.trunc(Number($('#pf-seed').value));
    if (!Number.isFinite(seed) || seed < 1000000 || seed > 1000000000) { toast('초기 시드는 1,000,000원 ~ 1,000,000,000원 범위여야 합니다.', 'err'); return; }
    const ok = await confirmModal({ title: '초기 시드 변경', body: `시드를 <b>${fmtWon(seed)}</b>으로 바꾸고 계좌를 초기화합니다(거래 내역 삭제). 계속할까요?`, confirmLabel: '적용', danger: true });
    if (!ok) return;
    try {
      const res = await api('/api/portfolio', { method: 'POST', body: JSON.stringify({ action: 'set_seed', seed_krw: seed }) });
      state.portfolio = res; state.pf.grams = 1;
      toast(res.message, 'ok');
      renderPortfolioTab();
    } catch (e) { toast(e.message, 'err'); }
  };
}

// ---------------------------------------------------------------------------
// 백테스트(과거 참고) 탭
// ---------------------------------------------------------------------------
function btViewModel(resultOrData) {
  // resultOrData: E.runBacktest 출력 or API stored 응답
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
      ...t, strategy_id: sid, id: `${sid}-${i}`, trade_date: t.date, seq: i + 1,
    })));
    return { results, equity, trades, start_date: resultOrData.start_date, end_date: resultOrData.end_date, trading_days: resultOrData.trading_days, params: resultOrData.params };
  }
  const results = {};
  (resultOrData.results || []).forEach((x) => { results[x.strategy_id] = x; });
  const nameBySid = {}; Object.values(results).forEach((r) => { nameBySid[r.strategy_id] = r.name; });
  const trades = (resultOrData.trades || []).map((t) => ({ ...t, strategy_name: nameBySid[t.strategy_id] || t.strategy_id }));
  return { results, equity: resultOrData.equity || [], trades, start_date: resultOrData.run?.start_date, end_date: resultOrData.run?.end_date, trading_days: resultOrData.run?.trading_days, params: resultOrData.run?.params };
}

function btStrategyCardHTML(r, isDefault) {
  const rc = retCls(r.return_pct);
  const pause = r.pause_meta;
  return `<article class="card card-tight">
    <div class="bot-head"><span class="badge ${r.badge === '핵심 추천' ? 'badge-gold' : 'badge-info'}">${esc(r.badge || '')}</span>${isDefault ? '<span class="badge badge-muted">기본 설정</span>' : ''}</div>
    <div class="bot-name" style="margin-top:5px">${esc(r.name)}</div>
    <div class="bot-equity num" style="margin-top:5px">${fmtNum(r.final_value)}<span class="won">원</span></div>
    <div class="bot-ret"><span class="${rc}">${arrow(r.return_pct)} ${fmtPct(r.return_pct, 2)}</span><span class="pnl">${fmtSigned(r.net_profit_krw)}원</span></div>
    <div class="bot-stats">
      <span class="k">누적 수수료</span><span class="v">${fmtNum(r.total_fees_krw)}원</span>
      <span class="k">거래 횟수</span><span class="v">${r.trade_count}건</span>
      <span class="k">승률</span><span class="v">${r.win_rate_pct === null || r.win_rate_pct === undefined ? '—' : `${r.win_rate_pct}%`}</span>
      <span class="k">최대낙폭 MDD</span><span class="v">-${Number(r.mdd_pct || 0).toFixed(2)}%</span>
      <span class="k">기준선 대비 Alpha</span><span class="v ${retCls(r.alpha_pct || 0)}">${fmtSigned(r.alpha_pct, 2)}%p</span>
      <span class="k">최종 보유</span><span class="v">${fmtNum(r.final_grams)}g</span>
    </div>
    ${pause ? `<div class="schedule-note" style="margin-top:6px">서킷브레이커 발동: <b>${esc(pause.at || '')}</b> (${esc(pause.code || '')}) — 이후 거래 중단·보유 유지${r.badge === '핵심 추천' && false ? '' : ''}</div>` : ''}
  </article>`;
}

function btResultsHTML(pricesRun, filters) {
  const vm = pricesRun;
  const dates = vm.equity.map((r) => r.date);
  const seriesDefs = STRATEGY_IDS.map((sid) => ({
    key: sid, name: vm.results[sid]?.name || sid, color: CHART_COLORS[sid],
    values: vm.equity.map((r) => r[sid]),
  }));
  const tradeList = vm.trades.filter((t) => (filters.strategy === 'all' || t.strategy_id === filters.strategy) && (filters.side === 'all' || t.side === filters.side));
  const nameBySid = {}; Object.values(vm.results).forEach((r) => { nameBySid[r.strategy_id] = r.name; });
  return { dates, seriesDefs, tradeList, nameBySid, vm };
}

function renderBacktest(data) {
  if (!state.btParams) {
    state.btParams = {
      initial_capital: data.defaults.initial_capital || 10000000,
      fee_guard_margin_pct: data.defaults.fee_guard_margin_pct ?? 1.0,
      take_profit_pct: data.defaults.take_profit_pct ?? 5.0,
      stop_loss_pct: data.defaults.stop_loss_pct ?? 3.0,
    };
  }
  const days = data.prices.map((p) => ({ date: p.d, price: p.p, quant_score: p.q, vol20_pct: p.v }));
  const compute = () => E.runBacktest(days, {
    ...state.btParams,
    slippage_enabled: data.defaults.slippage_enabled,
    slippage_pct: data.defaults.slippage_pct,
    slippage_min_krw: data.defaults.slippage_min_krw,
    rules: data.defaults.rules,
  });
  const result = state.btResult || compute();
  const isDefault = Math.abs(state.btParams.initial_capital - (data.defaults.initial_capital || 10000000)) < 1 && Math.abs(state.btParams.fee_guard_margin_pct - (data.defaults.fee_guard_margin_pct ?? 1.0)) < 1e-6 && Math.abs(state.btParams.take_profit_pct - (data.defaults.take_profit_pct ?? 5.0)) < 1e-6 && Math.abs(state.btParams.stop_loss_pct - (data.defaults.stop_loss_pct ?? 3.0)) < 1e-6;

  const html = `<section class="page">
    <div class="banner banner-gold">
      <div class="b-main"><div class="b-title">과거 참고용 백테스트 — 실전 포워드 테스트가 아닙니다</div><div class="b-desc">과거 1년 일봉(${esc(data.run?.start_date || '')} ~ ${esc(data.run?.end_date || '')} · ${data.run?.trading_days || data.prices.length}거래일)으로 규칙을 검증하는 참고 화면입니다. 실전 리더보드는 <b>포워드 리더보드</b> 탭에서 2026-12-22 개시 이후 매일 쌓입니다.</div></div>
      <button class="btn btn-sm btn-primary" data-goto="forward" type="button">실전 포워드 리더보드 →</button>
    </div>

    <article class="card">
      <div class="card-head"><div class="card-title">백테스트 파라미터 <span class="xsmall faint" style="font-weight:500">값을 바꾸면 브라우저에서 즉시 재계산됩니다</span></div><button class="btn btn-sm" id="bt-reset" type="button">기본값으로</button></div>
      <div class="form-grid">
        <div class="field slider-row">
          <div class="top"><span class="name">초기 시드</span><span class="value" id="bt-v-cap">${fmtNum(state.btParams.initial_capital)}원</span></div>
          <input type="range" id="bt-cap" min="5000000" max="50000000" step="1000000" value="${state.btParams.initial_capital}">
        </div>
        <div class="field slider-row">
          <div class="top"><span class="name">수수료 방어 안전마진</span><span class="value" id="bt-v-margin">${Number(state.btParams.fee_guard_margin_pct).toFixed(1)}%</span></div>
          <input type="range" id="bt-margin" min="0" max="3" step="0.1" value="${state.btParams.fee_guard_margin_pct}">
        </div>
        <div class="field slider-row">
          <div class="top"><span class="name">익절 (%) · 분할·모멘텀</span><span class="value" id="bt-v-tp">+${Number(state.btParams.take_profit_pct).toFixed(1)}%</span></div>
          <input type="range" id="bt-tp" min="2" max="15" step="0.5" value="${state.btParams.take_profit_pct}">
        </div>
        <div class="field slider-row">
          <div class="top"><span class="name">손절 (%) · 분할·모멘텀</span><span class="value" id="bt-v-sl">-${Number(state.btParams.stop_loss_pct).toFixed(1)}%</span></div>
          <input type="range" id="bt-sl" min="1" max="10" step="0.5" value="${state.btParams.stop_loss_pct}">
        </div>
      </div>
      <div class="schedule-note">수수료 방어형 진입·청산 기준 = 왕복 수수료 0.44% + 안전마진. 슬리피지 ${data.defaults.slippage_enabled ? `${data.defaults.slippage_pct}% (최소 ${data.defaults.slippage_min_krw}원)` : '미적용'} 반영 · 리스크 안전장치(기본 기준) 동일 적용: 총손실 -${data.defaults.rules.circuit_loss_pct}% / MDD -${data.defaults.rules.circuit_mdd_pct}% 정지, 방어 -${data.defaults.rules.defensive_loss_pct}%, ${data.defaults.rules.max_consecutive_stops}회 연속 손절 → ${data.defaults.rules.cooldown_days}거래일 쿨다운, 수수료 ${data.defaults.rules.fee_window_days}거래일 ${data.defaults.rules.fee_brake_pct}% 브레이크. 서킷브레이커로 정지한 봇은 과거 백테스트에서 기간 끝까지 거래하지 않고 보유분을 유지합니다(기본 옵션: 보유 유지).</div>
    </article>

    <div id="bt-results">${btResultsInnerHTML(result, data, isDefault)}</div>
  </section>`;
  return html;
}

function btResultsInnerHTML(result, data, isDefault) {
  const vm = btViewModel(result);
  const { dates, seriesDefs, tradeList, nameBySid } = btResultsHTML(vm, state.btFilter);
  const resultsById = {};
  STRATEGY_IDS.forEach((sid) => { resultsById[sid] = vm.results[sid]; });
  const base = state.btDefaults || null;
  let deltaNote = '';
  if (state.btBaseResult && !isDefault) {
    const d = STRATEGY_IDS.map((sid) => {
      const b = state.btBaseResult[sid]?.return_pct ?? 0; const c = vm.results[sid]?.return_pct ?? 0;
      return `${vm.results[sid].name.replace(' · 기준선', '')} ${(c - b) >= 0 ? '+' : ''}${(c - b).toFixed(2)}%p`;
    }).join(' · ');
    deltaNote = `<div class="delta-note">기본 설정 대비 수익률 변화: <b>${esc(d)}</b></div>`;
  }
  const ordered = STRATEGY_IDS.slice().sort((a, b) => (vm.results[b]?.return_pct ?? -1e9) - (vm.results[a]?.return_pct ?? -1e9));
  return `<h2 class="section-title">전략별 참고 성과 <span class="faint small" style="font-weight:500">수익률 순 · 적용 파라미터 기준</span></h2>
    ${deltaNote}
    <div class="bot-grid">${ordered.map((sid) => btStrategyCardHTML(vm.results[sid], isDefault)).join('')}</div>
    <h2 class="section-title" style="margin-top:16px">자산 곡선 · 누적 수수료 비교</h2>
    <div class="grid-desk" style="grid-template-columns:minmax(0,1.55fr) minmax(0,1fr)">
      <article class="card chart-card">
        <div class="card-head"><div class="card-title">과거 1년 자산 곡선 (종가 기준) </div><span class="badge badge-info">평가 기준 ${fmtNum(state.btParams.initial_capital)}원</span></div>
        <div class="chart-wrap">${multiLineChart(dates, seriesDefs, { height: 300, includeBaseline: state.btParams.initial_capital, ariaLabel: '과거 백테스트 자산 곡선' })}</div>
        <div class="legend">${seriesDefs.map((s) => `<span class="legend-item"><i class="legend-swatch" style="background:${s.color}"></i>${esc(s.name)} <span class="v">${fmtPct(vm.results[s.key]?.return_pct ?? 0, 2)}</span></span>`).join('')}</div>
      </article>
      <article class="card">
        <div class="card-head"><div class="card-title">누적 지불 수수료 비교</div><span class="badge badge-gold">0.22% × 2</span></div>
        ${feeBarsHTML(resultsById)}
        <div class="schedule-note">과거 참고용 수치입니다. 미래 성과를 보장하지 않으며 투자 조언이 아닙니다.</div>
      </article>
    </div>
    <h2 class="section-title" style="margin-top:16px">과거 참고 체결 이력 <span class="faint small" style="font-weight:500">(${tradeList.length}건)</span></h2>
    <article class="card card-tight">
      <div class="card-head" style="margin-bottom:8px"><div class="card-title">체결 로그</div>
        <div class="filters">
          <select id="bt-filter-strategy" aria-label="전략 필터"><option value="all">전체 전략</option>${STRATEGY_IDS.map((sid) => `<option value="${sid}" ${state.btFilter.strategy === sid ? 'selected' : ''}>${esc(nameBySid[sid] || sid)}</option>`).join('')}</select>
          <select id="bt-filter-side" aria-label="구분 필터"><option value="all">전체 구분</option><option value="buy" ${state.btFilter.side === 'buy' ? 'selected' : ''}>매수</option><option value="sell" ${state.btFilter.side === 'sell' ? 'selected' : ''}>매도</option></select>
        </div>
      </div>
      ${tradeTableHTML(tradeList, { backtest: true, nameBySid, empty: '조건에 맞는 체결이 없습니다.' })}
    </article>`;
}

function wireBacktest(data) {
  const days = data.prices.map((p) => ({ date: p.d, price: p.p, quant_score: p.q, vol20_pct: p.v }));
  const recompute = () => {
    state.btResult = E.runBacktest(days, {
      ...state.btParams,
      slippage_enabled: data.defaults.slippage_enabled,
      slippage_pct: data.defaults.slippage_pct,
      slippage_min_krw: data.defaults.slippage_min_krw,
      rules: data.defaults.rules,
    });
    const isDefault = Math.abs(state.btParams.initial_capital - (data.defaults.initial_capital || 10000000)) < 1 && Math.abs(state.btParams.fee_guard_margin_pct - (data.defaults.fee_guard_margin_pct ?? 1.0)) < 1e-6 && Math.abs(state.btParams.take_profit_pct - (data.defaults.take_profit_pct ?? 5.0)) < 1e-6 && Math.abs(state.btParams.stop_loss_pct - (data.defaults.stop_loss_pct ?? 3.0)) < 1e-6;
    const box = $('#bt-results');
    if (box) {
      box.innerHTML = btResultsInnerHTML(state.btResult, data, isDefault);
      wireBtResultControls(data);
    }
  };
  const bindSlider = (id, key, fmt) => {
    const el = $(id);
    if (!el) return;
    el.oninput = () => {
      const v = Number(el.value);
      state.btParams[key] = v;
      const lbl = { initial_capital: '#bt-v-cap', fee_guard_margin_pct: '#bt-v-margin', take_profit_pct: '#bt-v-tp', stop_loss_pct: '#bt-v-sl' }[key];
      const l = $(lbl);
      if (l) l.textContent = fmt(v);
      clearTimeout(bindSlider._t);
      bindSlider._t = setTimeout(recompute, 110);
    };
  };
  bindSlider('#bt-cap', 'initial_capital', (v) => `${fmtNum(v)}원`);
  bindSlider('#bt-margin', 'fee_guard_margin_pct', (v) => `${v.toFixed(1)}%`);
  bindSlider('#bt-tp', 'take_profit_pct', (v) => `+${v.toFixed(1)}%`);
  bindSlider('#bt-sl', 'stop_loss_pct', (v) => `-${v.toFixed(1)}%`);
  const reset = $('#bt-reset');
  if (reset) reset.onclick = () => {
    state.btParams = {
      initial_capital: data.defaults.initial_capital || 10000000,
      fee_guard_margin_pct: data.defaults.fee_guard_margin_pct ?? 1.0,
      take_profit_pct: data.defaults.take_profit_pct ?? 5.0,
      stop_loss_pct: data.defaults.stop_loss_pct ?? 3.0,
    };
    state.btResult = null;
    renderBacktestTab();
  };
  wireBtResultControls(data);
}

function wireBtResultControls(data) {
  const fs = $('#bt-filter-strategy');
  if (fs) fs.onchange = () => {
    state.btFilter.strategy = fs.value;
    const box = $('#bt-results');
    if (box) { box.innerHTML = btResultsInnerHTML(state.btResult || btViewModel(data), data, false); wireBtResultControls(data); }
  };
  const fd = $('#bt-filter-side');
  if (fd) fd.onchange = () => {
    state.btFilter.side = fd.value;
    const box = $('#bt-results');
    if (box) { box.innerHTML = btResultsInnerHTML(state.btResult || btViewModel(data), data, false); wireBtResultControls(data); }
  };
}

// ---------------------------------------------------------------------------
// 뉴스·리서치 탭
// ---------------------------------------------------------------------------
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
  const chip = (name, val, label, count) => `<button class="fchip" type="button" data-news-${name}="${val}" aria-pressed="${filt[name] === val}">${label}${count !== undefined ? ` <span class="num">${count}</span>` : ''}</button>`;
  const listHTML = shownItems.map((n) => {
    const sc = n.sentiment_score;
    const bcls = n.sentiment_label === '호재' ? 'badge-up' : n.sentiment_label === '악재' ? 'badge-down' : 'badge-info';
    return `<article class="news-card">
      <div class="news-top">
        <span class="badge ${bcls}">${esc(n.sentiment_label)} <span class="num">${fmtSigned(sc, 0)}</span></span>
        <span class="nowrap">${esc(n.source || '출처')}</span><span>·</span><span class="num nowrap">${esc(fmtDateTime(n.published_at))}</span>
        ${n.lang ? `<span class="badge badge-info">${n.lang === 'ko' ? '한국어' : 'English'}</span>` : ''}
      </div>
      <a class="news-title" href="${esc(n.link)}" target="_blank" rel="noopener noreferrer">${esc(n.title)}</a>
      ${n.summary ? `<div class="news-summary">${esc(n.summary)}</div>` : ''}
      <div class="news-foot">
        <div class="chips">${(n.keywords || []).slice(0, 5).map((k) => `<span class="chip">${esc(k)}</span>`).join('')}</div>
        <a class="news-link" href="${esc(n.link)}" target="_blank" rel="noopener noreferrer">원문 보기 ↗</a>
      </div>
    </article>`;
  }).join('');

  return `<section class="page">
    <div class="section-head">
      <div>
        <h1 style="font-size:22px;letter-spacing:-0.02em">뉴스·리서치</h1>
        <p class="section-desc" style="margin-top:4px">Google News RSS(한국어·영문)에서 수집한 금·거시 경제 기사입니다. 감성 점수는 −100 ~ +100 (금 가격 기준 호재/악재)이며 사전 기반 휴리스틱(키가 있으면 LLM 보강)으로 산출합니다.</p>
      </div>
      <div class="chips">
        <span class="chip">수집 ${data.collected_at ? esc(fmtDateTime(data.collected_at)) : '—'}</span>
        <span class="chip">총 <b class="num">${fmtNum(data.total_count)}</b>건</span>
        <span class="chip">표시 <b class="num">${items.length}</b>건</span>
        <span class="chip">뉴스 감성 <b class="num ${retCls(data.news_score || 0)}">${data.news_score === null ? '—' : fmtSigned(data.news_score, 1)}</b></span>
      </div>
    </div>
    <article class="card card-tight">
      <div class="filters" style="justify-content:space-between">
        <div class="filter-chips">
          ${chip('sentiment', 'all', '전체', data.counts.all)}
          ${chip('sentiment', 'pos', '호재', data.counts.pos)}
          ${chip('sentiment', 'neu', '중립', data.counts.neu)}
          ${chip('sentiment', 'neg', '악재', data.counts.neg)}
        </div>
        <div class="filter-chips">
          ${chip('lang', 'all', '전체 언어')}
          ${chip('lang', 'ko', '한국어', data.counts.ko)}
          ${chip('lang', 'en', 'English', data.counts.en)}
        </div>
      </div>
      ${data.news_meta ? `<div class="schedule-note">이 감성 집계는 오늘의 복합 스코어에 <b>35%</b> 가중치로 반영되었습니다 (호재 ${data.news_meta.pos} · 중립 ${data.news_meta.neu} · 악재 ${data.news_meta.neg} · 집계일 ${esc(fmtDateTime(data.generated_at))}).</div>` : ''}
    </article>
    <div class="news-list">${listHTML || '<div class="card"><div class="tbl-empty">조건에 맞는 뉴스가 없습니다. 필터를 바꿔 보세요.</div></div>'}</div>
    ${remaining > 0 ? `<button class="btn btn-block" id="news-more" type="button">뉴스 더 보기 (${remaining}건 남음)</button>` : ''}
  </section>`;
}

function wireNews() {
  $$('[data-news-sentiment]').forEach((b) => { b.onclick = () => { state.newsFilter.sentiment = b.dataset.newsSentiment; state.newsLimit = 30; renderNewsTab(); }; });
  $$('[data-news-lang]').forEach((b) => { b.onclick = () => { state.newsFilter.lang = b.dataset.newsLang; state.newsLimit = 30; renderNewsTab(); }; });
  const more = $('#news-more');
  if (more) more.onclick = () => { state.newsLimit += 30; renderNewsTab(); };
}

// ---------------------------------------------------------------------------
// 탭 전환 · 렌더링 파이프라인
// ---------------------------------------------------------------------------
const FETCHERS = {
  desk: () => api('/api/dashboard'),
  forward: () => api('/api/forward'),
  portfolio: () => api('/api/portfolio'),
  backtest: () => api('/api/backtest'),
  news: () => api('/api/news?limit=120'),
};

function loadingHTML(text = '불러오는 중…') { return `<div class="loading"><span class="spinner"></span> ${esc(text)}</div>`; }
function errorHTML(msg, retryTab) {
  return `<div class="error-box"><b>데이터를 불러오지 못했습니다.</b><span>${esc(msg)}</span><button class="btn btn-sm" type="button" data-retry="${esc(retryTab)}">다시 시도</button></div>`;
}

function updateHeaderFromData() {
  const d = state.dash;
  const src = $('#source-pill');
  if (src && d) {
    src.textContent = d.price.source_label;
    src.className = `pill ${d.price.source === 'krx' ? 'pill-gold' : 'pill-gold'}`;
    src.title = d.price.source_note || '';
  }
  const fp = $('#forward-pill');
  if (fp && d) {
    const f = d.forward;
    fp.textContent = `포워드 테스트 ${f.day_label} · ${f.start_date} 개시`;
    fp.className = 'pill pill-forest';
  }
}

async function refreshCurrent(force = false) {
  const tab = state.tab;
  try {
    const data = await FETCHERS[tab]();
    state[tab] = data;
    if (tab === 'desk') { state.dash = data; updateHeaderFromData(); }
    renderTab(tab, data);
    // 헤더 배지 갱신용으로 대시보드 백그라운드 로드(최초 1회)
    if (tab !== 'desk' && !state.dash) {
      try { state.dash = await FETCHERS.desk(); updateHeaderFromData(); } catch (e) { /* ignore */ }
    }
  } catch (e) {
    state[tab] = null;
    view.innerHTML = errorHTML(e.message || String(e), tab);
    wireRetry();
  }
}

function wireRetry() {
  $$('[data-retry]').forEach((b) => { b.onclick = () => { refreshCurrent(true); }; });
}

function renderTab(tab, data) {
  if (tab === 'desk') {
    view.innerHTML = renderDesk(data);
    wireRiskControls(view);
    $$('[data-goto]', view).forEach((b) => { b.onclick = () => switchTab(b.dataset.goto); });
  } else if (tab === 'forward') {
    view.innerHTML = renderForward(data);
    wireRiskControls(view);
    wireForwardFilters(data);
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
  window.scrollTo({ top: 0, behavior: 'auto' });
}

function rerenderForward() { if (state.forward) { renderTab('forward', state.forward); } }
function renderForwardTab() { if (state.forward) { renderTab('forward', state.forward); } }
function renderPortfolioTab() { if (state.portfolio) { renderTab('portfolio', state.portfolio); } }
function renderNewsTab() { if (state.news) { renderTab('news', state.news); } }
function renderBacktestTab() { if (state.backtest) { window.scrollTo({ top: 0 }); renderTab('backtest', state.backtest); } }

async function switchTab(tab, opts = {}) {
  if (!FETCHERS[tab]) return;
  state.tab = tab;
  $$('.tab').forEach((t) => t.setAttribute('aria-selected', String(t.dataset.tab === tab)));
  if (location.hash !== `#${tab}`) history.replaceState(null, '', `#${tab}`);
  const cached = state[tab];
  if (cached && !opts.force) {
    renderTab(tab, cached);
    // 포워드/수동은 최신 상태로 조용히 갱신
    if (tab === 'portfolio' || tab === 'forward') refreshCurrent(true);
    return;
  }
  view.innerHTML = loadingHTML('불러오는 중…');
  await refreshCurrent(true);
}

// ---------------------------------------------------------------------------
// 테마 · 초기화
// ---------------------------------------------------------------------------
function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem('gsd-theme', theme);
  const btn = $('#theme-toggle');
  if (btn) btn.textContent = theme === 'dark' ? '라이트' : '다크';
}

function init() {
  const saved = localStorage.getItem('gsd-theme');
  applyTheme(saved === 'dark' ? 'dark' : 'light');
  $('#theme-toggle').onclick = () => applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
  $$('.tab').forEach((t) => { t.onclick = () => switchTab(t.dataset.tab); });
  tickClock();
  setInterval(tickClock, 1000);
  const hash = (location.hash || '').replace('#', '');
  const startTab = FETCHERS[hash] ? hash : 'desk';
  switchTab(startTab, { force: true });
  // 대시보드 헤더 배지 백그라운드 로드
  if (startTab !== 'desk') {
    FETCHERS.desk().then((d) => { state.dash = d; updateHeaderFromData(); }).catch(() => {});
  }
}

init();
