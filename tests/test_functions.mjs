// Pages Functions 통합 테스트 (Node 22+: node:sqlite 로 D1 을 흉내내 실제 SQL·핸들러 검증)
// 실행: node tests/test_functions.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import * as portfolio from '../functions/api/portfolio.js';
import * as risk from '../functions/api/risk.js';
import * as auth from '../functions/api/auth.js';
import * as news from '../functions/api/news.js';
import * as dashboard from '../functions/api/dashboard.js';
import * as forward from '../functions/api/forward.js';
import * as backtest from '../functions/api/backtest.js';
import { KRX_HOLIDAYS } from '../functions/_lib/krx-calendar.js';
import { feeWindowTradingDates, isKrxTradingDate } from '../functions/_lib/forward.js';
import { feeWindowSum, roundTripBreakEven, breakEvenText } from '../public/engine.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const ORIGIN = 'https://gold-signal-desk.pages.dev';
const tick = () => new Promise((r) => setImmediate(r));
let passed = 0;
function ok(name, cond, extra = '') {
  if (cond) { passed += 1; return; }
  console.error(`FAIL: ${name} ${extra}`);
  process.exitCode = 1;
}
function section(t) { console.log(`\n== ${t}`); }

function makeEnv() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(join(root, 'db/migrations/0001_init.sql'), 'utf8'));
  db.exec(readFileSync(join(root, 'db/migrations/0002_qa_hardening.sql'), 'utf8'));
  db.exec(readFileSync(join(root, 'db/migrations/0003_krx_price.sql'), 'utf8'));
  // 테스트용 거래일 2개 — KRX 실제 종가(155,900원 · 157,520원) + Yahoo 이론 환산가(155,510원 · 156,920원)
  db.exec(`INSERT INTO daily_prices (trade_date, gold_usd, usdkrw, gold_krw, gold_krw_krx, gold_krw_theory, premium_pct, price_source, is_trading_day, updated_at) VALUES
    ('2026-12-21', 3635.9, 1342.4, 157520, 157520, 156920, 0.3824, 'krx', 1, '2026-12-21T08:00:00+09:00'),
    ('2026-12-22', 3618.1, 1336.83, 155900, 155900, 155510, 0.2508, 'krx', 1, '2026-12-22T08:00:00+09:00')`);
  function normParams(params) {
    return params.map((v) => (v === undefined ? null : (typeof v === 'boolean' ? (v ? 1 : 0) : v)));
  }
  class Stmt {
    constructor(sql, params = []) { this.sql = sql; this.params = params; }
    bind(...p) { return new Stmt(this.sql, p); }
    _isRead() { return /^(select|with|pragma)\b/i.test(this.sql.trim()); }
    async all() { await tick(); return { success: true, results: db.prepare(this.sql).all(...normParams(this.params)) }; }
    async first() { await tick(); return db.prepare(this.sql).get(...normParams(this.params)) || null; }
    async run() {
      await tick();
      const r = db.prepare(this.sql).run(...normParams(this.params));
      return { success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
    }
  }
  const DB = {
    prepare(sql) { return new Stmt(sql); },
    async batch(stmts) {
      // 기준가 조회(빠른 읽기)는 즉시, 쓰기 batch 는 잠깐 지연해 동시 요청이 같은 스냅샷으로 경합하도록 함
      const isQuoteBatch = stmts.length && /latest_quote/i.test(stmts[0].sql || '');
      await (isQuoteBatch ? tick() : new Promise((r) => setTimeout(r, 20)));
      db.exec('BEGIN');
      try {
        const out = [];
        for (const st of stmts) {
          if (st._isRead()) {
            out.push({ success: true, results: db.prepare(st.sql).all(...normParams(st.params)), meta: { changes: 0 } });
          } else {
            const r = db.prepare(st.sql).run(...normParams(st.params));
            out.push({ success: true, results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } });
          }
        }
        db.exec('COMMIT');
        return out;
      } catch (e) { db.exec('ROLLBACK'); throw e; }
    },
  };
  return { env: { DB, GSD_ADMIN_PASSWORD: '' }, db };
}

function req(path, { method = 'POST', body, origin = ORIGIN, contentType = 'application/json', cookie, rawBody } = {}) {
  const headers = {};
  if (origin !== null) headers.Origin = origin;
  if (contentType !== null) headers['Content-Type'] = contentType;
  if (cookie) headers.Cookie = cookie;
  headers['User-Agent'] = 'node-test';
  const init = { method, headers };
  if (method !== 'GET' && method !== 'HEAD') init.body = rawBody !== undefined ? rawBody : (body === undefined ? undefined : JSON.stringify(body));
  return new Request(`${ORIGIN}${path}`, init);
}
async function jsonOf(res) { let j = null; try { j = await res.json(); } catch (e) { j = null; } return { status: res.status, j, headers: res.headers }; }

// ---------------------------------------------------------------------------
section('KRX calendar (JS ↔ shared JSON)');
{
  const shared = JSON.parse(readFileSync(join(root, 'shared/krx_holidays.json'), 'utf8')).holidays;
  ok('JS KRX_HOLIDAYS equals shared JSON', JSON.stringify(shared) === JSON.stringify({ ...KRX_HOLIDAYS }), `js=${Object.keys(KRX_HOLIDAYS).length} json=${Object.keys(shared).length}`);
  const { marketStatus } = await import('../functions/_lib/domain.js');
  const ms = marketStatus(new Date('2026-05-05T10:00:00+09:00'));
  ok('marketStatus holiday (어린이날)', ms.open === false && ms.phase === 'holiday' && ms.holiday === '어린이날', JSON.stringify(ms));
  const ms2 = marketStatus(new Date('2026-12-22T10:00:00+09:00'));
  ok('marketStatus open on trading day', ms2.open === true && ms2.phase === 'open', JSON.stringify(ms2));
}

// ---------------------------------------------------------------------------
section('인증·Origin·Content-Type·본문 검증');
{
  const { env } = makeEnv();
  // 비밀번호 미설정(open 모드) — 인증 상태
  let r = await jsonOf(await auth.onRequestGet({ env, request: req('/api/auth', { method: 'GET' }) }));
  ok('auth GET open mode', r.status === 200 && r.j.configured === false && r.j.can_write === true, JSON.stringify(r.j));

  // Origin 없음 → 403
  r = await jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { body: { action: 'reset' }, origin: null }) }));
  ok('POST without Origin → 403 BAD_ORIGIN', r.status === 403 && r.j.code === 'BAD_ORIGIN', JSON.stringify(r.j));
  // 교차 출처 → 403
  r = await jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { body: { action: 'reset' }, origin: 'https://evil.example' }) }));
  ok('POST cross-origin → 403', r.status === 403 && r.j.code === 'BAD_ORIGIN');
  r = await jsonOf(await risk.onRequestPost({ env, request: req('/api/risk', { body: { action: 'pause', strategy_id: 'all' }, origin: 'https://evil.example' }) }));
  ok('risk POST cross-origin → 403', r.status === 403 && r.j.code === 'BAD_ORIGIN');
  // Content-Type text/plain → 415
  r = await jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { body: { action: 'reset' }, contentType: 'text/plain' }) }));
  ok('POST text/plain → 415', r.status === 415 && r.j.code === 'UNSUPPORTED_MEDIA_TYPE', JSON.stringify(r.j));
  // JSON null / 배열 / 빈 본문 → 400 (500 아님)
  r = await jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { rawBody: 'null' }) }));
  ok('JSON null → 400 BAD_JSON', r.status === 400 && r.j.code === 'BAD_JSON', JSON.stringify(r.j));
  r = await jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { rawBody: '[]' }) }));
  ok('JSON array → 400', r.status === 400 && r.j.code === 'BAD_JSON');
  r = await jsonOf(await risk.onRequestPost({ env, request: req('/api/risk', { rawBody: '' }) }));
  ok('empty body → 400', r.status === 400 && r.j.code === 'BAD_JSON');
  // 응답에 ACAO * 없음 + 보안 헤더
  const res = await portfolio.onRequestGet({ env, request: req('/api/portfolio', { method: 'GET' }) });
  ok('no Access-Control-Allow-Origin wildcard', res.headers.get('Access-Control-Allow-Origin') === null);
  ok('X-Content-Type-Options nosniff', res.headers.get('X-Content-Type-Options') === 'nosniff');
  // Referer 폴백(Origin 없이 동일 오리진 Referer) → 허용
  const reqRef = new Request(`${ORIGIN}/api/portfolio`, { method: 'POST', headers: { Referer: `${ORIGIN}/`, 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'reset_daily' }) });
  r = await jsonOf(await portfolio.onRequestPost({ env, request: reqRef }));
  ok('same-origin Referer accepted (fallback)', r.status === 200, JSON.stringify(r.j));
}

// ---------------------------------------------------------------------------
section('입력 검증');
{
  const { env } = makeEnv();
  let r = await jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { body: { action: 'set_free_fill', value: 'false' } }) }));
  ok('set_free_fill string "false" → 400 INVALID_VALUE', r.status === 400 && r.j.code === 'INVALID_VALUE', JSON.stringify(r.j));
  r = await jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { body: { action: 'buy', grams: 1.5 } }) }));
  ok('grams 1.5 → 400 INVALID_GRAMS', r.status === 400 && r.j.code === 'INVALID_GRAMS', JSON.stringify(r.j));
  r = await jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { body: { action: 'set_seed', seed_krw: 999 } }) }));
  ok('set_seed 999 → 400 INVALID_SEED', r.status === 400 && r.j.code === 'INVALID_SEED');
  r = await jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { body: { action: 'no_such' } }) }));
  ok('unknown action → 400', r.status === 400 && r.j.code === 'UNKNOWN_ACTION');
  r = await jsonOf(await risk.onRequestPost({ env, request: req('/api/risk', { body: { action: 'update_settings', settings: { slippage_enabled: 'false' } } }) }));
  ok('slippage_enabled string → 400 INVALID_SETTING', r.status === 400 && r.j.code === 'INVALID_SETTING', JSON.stringify(r.j));
  r = await jsonOf(await risk.onRequestPost({ env, request: req('/api/risk', { body: { action: 'update_settings', settings: { slippage_enabled: false, slippage_pct: 0.05 } } }) }));
  ok('slippage_enabled boolean → 200', r.status === 200, JSON.stringify(r.j));
  r = await jsonOf(await risk.onRequestPost({ env, request: req('/api/risk', { body: { action: 'update_rules', rules: { circuit_loss_pct: 1.0, defensive_loss_pct: 1.0 } } }) }));
  ok('defensive >= circuit → 400 INVALID_RULE', r.status === 400 && r.j.code === 'INVALID_RULE');
}

// ---------------------------------------------------------------------------
section('모의투자 주문 원자화 (동시 sell_all 1건만 성공)');
{
  const { env, db } = makeEnv();
  let r = await jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { body: { action: 'buy', grams: 3 } }) }));
  ok('buy 3g → 200', r.status === 200 && r.j.account.grams === 3, JSON.stringify(r.j && r.j.message));
  // 같은 날 두 번째 주문은 409 DAILY_LIMIT
  r = await jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { body: { action: 'buy', grams: 1 } }) }));
  ok('same-day second order → 409 DAILY_LIMIT', r.status === 409 && r.j.code === 'DAILY_LIMIT');
  // 하루 한도 리셋 후 동시 sell_all 2건
  db.exec("UPDATE manual_account SET last_trade_date = NULL WHERE id = 1");
  const cashBefore = db.prepare('SELECT cash_krw FROM manual_account WHERE id = 1').get().cash_krw;
  const tradesBefore = db.prepare('SELECT COUNT(*) AS n FROM manual_trades').get().n;
  const [r1, r2] = await Promise.all([
    portfolio.onRequestPost({ env, request: req('/api/portfolio', { body: { action: 'sell_all' } }) }).then(jsonOf),
    portfolio.onRequestPost({ env, request: req('/api/portfolio', { body: { action: 'sell_all' } }) }).then(jsonOf),
  ]);
  const statuses = [r1.status, r2.status].sort();
  ok('concurrent sell_all: one 200, one 409 CONCURRENT_ORDER', statuses[0] === 200 && statuses[1] === 409, `statuses=${statuses} codes=${r1.j.code}/${r2.j.code}`);
  const failed = r1.status === 409 ? r1 : r2;
  ok('loser code is CONCURRENT_ORDER', failed.j.code === 'CONCURRENT_ORDER', JSON.stringify(failed.j));
  const acct = db.prepare('SELECT cash_krw, grams, trade_count, version FROM manual_account WHERE id = 1').get();
  const tradesAfter = db.prepare('SELECT COUNT(*) AS n FROM manual_trades').get().n;
  ok('grams now 0', Number(acct.grams) === 0, JSON.stringify(acct));
  ok('only one trade row inserted', tradesAfter === tradesBefore + 1, `${tradesBefore} -> ${tradesAfter}`);
  const saleRow = db.prepare('SELECT net_krw FROM manual_trades ORDER BY id DESC LIMIT 1').get();
  ok('cash increased exactly once by net proceeds', Number(acct.cash_krw) === cashBefore + Number(saleRow.net_krw), `${cashBefore} + ${saleRow.net_krw} vs ${acct.cash_krw}`);
  ok('version incremented once for sell', Number(acct.version) === 2, `version=${acct.version}`);
  // 매도 슬리피지 표기 음수(불리) 문구
  const note = db.prepare('SELECT note FROM manual_trades ORDER BY id DESC LIMIT 1').get().note;
  ok('sell note uses − slippage sign', note.includes('슬리피지 −'), note);
}

// ---------------------------------------------------------------------------
section('비밀번호 설정 시 로그인 보호(protected)');
{
  const { env, db } = makeEnv();
  env.GSD_ADMIN_PASSWORD = 'correct-horse-battery';
  let r = await jsonOf(await auth.onRequestGet({ env, request: req('/api/auth', { method: 'GET' }) }));
  ok('auth GET protected', r.j.configured === true && r.j.authenticated === false && r.j.can_write === false, JSON.stringify(r.j));
  r = await jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { body: { action: 'reset_daily' } }) }));
  ok('POST write without session → 401 UNAUTHENTICATED', r.status === 401 && r.j.code === 'UNAUTHENTICATED', JSON.stringify(r.j));
  r = await jsonOf(await auth.onRequestPost({ env, request: req('/api/auth', { body: { action: 'login', password: 'wrong' } }) }));
  ok('login wrong password → 401', r.status === 401 && r.j.code === 'INVALID_CREDENTIALS');
  r = await jsonOf(await auth.onRequestPost({ env, request: req('/api/auth', { body: { action: 'login', password: 'correct-horse-battery' } }) }));
  const setCookie = r.headers.get('Set-Cookie') || '';
  ok('login correct → 200 + HttpOnly/Secure/SameSite=Strict cookie', r.status === 200 && /gsd_session=/.test(setCookie) && /HttpOnly/.test(setCookie) && /Secure/.test(setCookie) && /SameSite=Strict/.test(setCookie), setCookie);
  const cookie = setCookie.split(';')[0];
  r = await jsonOf(await auth.onRequestGet({ env, request: req('/api/auth', { method: 'GET', cookie }) }));
  ok('auth GET with cookie authenticated', r.j.authenticated === true && r.j.can_write === true);
  r = await jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { body: { action: 'reset_daily' }, cookie }) }));
  ok('POST write with session → 200', r.status === 200, JSON.stringify(r.j));
  r = await jsonOf(await auth.onRequestPost({ env, request: req('/api/auth', { body: { action: 'logout' }, cookie }) }));
  ok('logout clears cookie', /Max-Age=0/.test(r.headers.get('Set-Cookie') || ''));
  // GET 은 비밀번호 설정과 무관하게 공개
  r = await jsonOf(await portfolio.onRequestGet({ env, request: req('/api/portfolio', { method: 'GET' }) }));
  ok('GET stays public when protected', r.status === 200);
  // 세션 쿠키 변조 → 401
  const bad = cookie.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'));
  r = await jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { body: { action: 'reset_daily' }, cookie: bad }) }));
  ok('tampered cookie → 401', r.status === 401, JSON.stringify(r.j));
}

// ---------------------------------------------------------------------------
section('resume 가드 — PAUSED 봇에만 적용');
{
  const { env, db } = makeEnv();
  // 모두 정상 상태에서 resume → 409, 기준선 변화 없음
  let r = await jsonOf(await risk.onRequestPost({ env, request: req('/api/risk', { body: { action: 'resume', strategy_id: 'all' } }) }));
  ok('resume all when none paused → 409 NOT_PAUSED', r.status === 409 && r.j.code === 'NOT_PAUSED', JSON.stringify(r.j));
  const untouched = db.prepare("SELECT risk_baseline_equity, peak_equity FROM forward_accounts WHERE strategy_id='fee_guard'").get();
  ok('non-paused bot baseline untouched', untouched.risk_baseline_equity === null && Number(untouched.peak_equity) === 10000000, JSON.stringify(untouched));
  // ai_signal 만 정지 + 방어/쿨다운 상태값을 흉내
  db.exec("UPDATE forward_accounts SET paused=1, pause_code='CIRCUIT_LOSS', pause_reason='test', paused_at='2026-12-22T10:00:00+09:00', status='PAUSED', defensive=1, cooldown_days_left=2, consecutive_stops=1 WHERE strategy_id='ai_signal'");
  db.exec("UPDATE forward_accounts SET defensive=1, cooldown_days_left=2, consecutive_stops=1 WHERE strategy_id='fee_guard'");
  r = await jsonOf(await risk.onRequestPost({ env, request: req('/api/risk', { body: { action: 'resume', strategy_id: 'fee_guard' } }) }));
  ok('resume a non-paused bot → 409 NOT_PAUSED', r.status === 409 && r.j.code === 'NOT_PAUSED', JSON.stringify(r.j));
  const fg = db.prepare("SELECT risk_baseline_equity, defensive, cooldown_days_left, consecutive_stops FROM forward_accounts WHERE strategy_id='fee_guard'").get();
  ok('fee_guard defensive/cooldown/stop intact', Number(fg.defensive) === 1 && Number(fg.cooldown_days_left) === 2 && Number(fg.consecutive_stops) === 1 && fg.risk_baseline_equity === null, JSON.stringify(fg));
  r = await jsonOf(await risk.onRequestPost({ env, request: req('/api/risk', { body: { action: 'resume', strategy_id: 'all' } }) }));
  ok('resume all → 200, only ai_signal updated, others skipped', r.status === 200 && r.j.updated.length === 1 && r.j.updated[0] === 'ai_signal' && r.j.skipped.length === 2, JSON.stringify({ u: r.j.updated, s: r.j.skipped }));
  const ai = db.prepare("SELECT paused, status, risk_baseline_equity FROM forward_accounts WHERE strategy_id='ai_signal'").get();
  ok('ai_signal resumed with new baseline', Number(ai.paused) === 0 && ai.status === 'NORMAL' && Number(ai.risk_baseline_equity) === 10000000, JSON.stringify(ai));
  const fg2 = db.prepare("SELECT risk_baseline_equity, defensive FROM forward_accounts WHERE strategy_id='fee_guard'").get();
  ok('fee_guard untouched by resume all', Number(fg2.defensive) === 1 && fg2.risk_baseline_equity === null);
  // pause twice → 중복 이벤트 없음
  r = await jsonOf(await risk.onRequestPost({ env, request: req('/api/risk', { body: { action: 'pause', strategy_id: 'fee_guard' } }) }));
  const ev1 = db.prepare("SELECT COUNT(*) AS n FROM risk_events WHERE strategy_id='fee_guard' AND code='PAUSE_MANUAL'").get().n;
  r = await jsonOf(await risk.onRequestPost({ env, request: req('/api/risk', { body: { action: 'pause', strategy_id: 'fee_guard' } }) }));
  const ev2 = db.prepare("SELECT COUNT(*) AS n FROM risk_events WHERE strategy_id='fee_guard' AND code='PAUSE_MANUAL'").get().n;
  ok('pause logs single PAUSE_MANUAL even if repeated', ev1 === 1 && ev2 === 1, `${ev1}/${ev2} status=${r.status}`);
}

// ---------------------------------------------------------------------------
section('기준가 통일(latest_quote) · 뉴스 limit 폴백');
{
  const { env, db } = makeEnv();
  db.exec(`INSERT OR REPLACE INTO latest_quote (id, price_krw, gold_usd, usdkrw, quote_time, source, source_label, fetched_at, updated_at)
           VALUES (1, 160000, 3610.5, 1338.2, '2026-12-22T15:10:00+09:00', 'intraday', '장중 실시간 (체결 기준)', '2026-12-22T15:10:01+09:00', '2026-12-22T15:10:01+09:00')`);
  const d = await jsonOf(await dashboard.onRequestGet({ env, request: req('/api/dashboard', { method: 'GET' }) }));
  ok('dashboard 200', d.status === 200, JSON.stringify(d.j && d.j.message));
  ok('dashboard price uses latest_quote', d.j.price.gold_krw === 160000 && d.j.price.source_kind === 'intraday' && d.j.price.source_label === '장중 실시간 (체결 기준)', JSON.stringify(d.j.price));
  ok('dashboard price_as_of present', d.j.price.price_as_of === '2026-12-22T15:10:00+09:00');
  ok('dashboard calendar has holidays & next_prediction_date', Object.keys(d.j.calendar.holidays).length > 40 && !!d.j.calendar.next_prediction_date, JSON.stringify(d.j.calendar.next_prediction_date));
  ok('dashboard fee has actual break-even', d.j.fee.actual_break_even_price !== null && d.j.fee.actual_break_even_rise_pct !== null, JSON.stringify({ p: d.j.fee.actual_break_even_price, r: d.j.fee.actual_break_even_rise_pct }));
  const p = await jsonOf(await portfolio.onRequestGet({ env, request: req('/api/portfolio', { method: 'GET' }) }));
  ok('portfolio ref price equals dashboard price', p.j.price.ref === d.j.price.gold_krw && p.j.price.source_label === d.j.price.source_label, JSON.stringify(p.j.price));
  const f = await jsonOf(await forward.onRequestGet({ env, request: req('/api/forward', { method: 'GET' }) }));
  ok('forward progress price equals dashboard price', f.status === 200 && f.j.progress.price === 160000 && f.j.progress.source_kind === 'intraday', JSON.stringify(f.j.progress && { p: f.j.progress.price, k: f.j.progress.source_kind }));
  // latest_quote 가 더 오래된 날짜면 daily_prices 로 폴백
  db.exec("UPDATE latest_quote SET quote_time='2026-12-20T15:10:00+09:00' WHERE id=1");
  const p2 = await jsonOf(await portfolio.onRequestGet({ env, request: req('/api/portfolio', { method: 'GET' }) }));
  ok('stale latest_quote falls back to daily close (KRX 155,900)', p2.j.price.ref === 155900 && p2.j.price.source_kind === 'daily_close', JSON.stringify(p2.j.price));
  ok('daily KRX price exposes krx/theory/premium', p2.j.price.krx_price === 155900 && p2.j.price.theoretical_price === 155510 && p2.j.price.is_fallback === false && Math.abs(p2.j.price.premium_pct - 0.2508) < 1e-6, JSON.stringify(p2.j.price));
  // 뉴스 limit=abc → 기본값 폴백(0건 아님)
  db.exec(`INSERT INTO news (url_hash, title, link, source, published_at, query, lang, summary, sentiment_score, sentiment_label, keywords, collected_at) VALUES
    ('h1','테스트1','https://e.com/1','s','2026-12-22T09:00:00+09:00','q','ko','',10,'중립','[]','2026-12-22T09:00:00+09:00'),
    ('h2','테스트2','https://e.com/2','s','2026-12-22T08:00:00+09:00','q','ko','',0,'중립','[]','2026-12-22T09:00:00+09:00'),
    ('h3','테스트3','https://e.com/3','s','2026-12-22T07:00:00+09:00','q','en','',-20,'악재','[]','2026-12-22T09:00:00+09:00')`);
  let n = await jsonOf(await news.onRequestGet({ env, request: req('/api/news?limit=abc', { method: 'GET' }) }));
  ok('news limit=abc → fallback (not 0 items)', n.status === 200 && n.j.items.length === 3, `items=${n.j.items.length}`);
  ok('news counts from DB', n.j.counts.all === 3 && n.j.counts.pos === 0 && n.j.counts.neg === 1 && n.j.counts.neu === 2, JSON.stringify(n.j.counts));
  n = await jsonOf(await news.onRequestGet({ env, request: req('/api/news?limit=1', { method: 'GET' }) }));
  ok('news limit=1 → 1 item', n.j.items.length === 1);
  // 백테스트 GET (빈 테이블에서도 200)
  const bt = await jsonOf(await backtest.onRequestGet({ env, request: req('/api/backtest', { method: 'GET' }) }));
  ok('backtest GET 200 with defaults.pause_resume_days', bt.status === 200 && bt.j.defaults.pause_resume_days === 10, JSON.stringify(bt.j.defaults));
}

// ---------------------------------------------------------------------------
section('R3: 뉴스 title_ko 우선 표시 데이터(없어도 안 깨짐)');
{
  const { env, db } = makeEnv();
  db.exec(`INSERT INTO news (url_hash, title, link, source, published_at, query, lang, summary, sentiment_score, sentiment_label, keywords, collected_at) VALUES
    ('k1','Gold rises on weaker dollar','https://e.com/k1','Wire','2026-12-22T09:00:00+09:00','q','en','',20,'호재','[]','2026-12-22T09:00:00+09:00'),
    ('k2','Gold holds steady','https://e.com/k2','Wire','2026-12-22T08:00:00+09:00','q','en','',0,'중립','[]','2026-12-22T09:00:00+09:00')`);
  // title_ko 컬럼이 아예 없는 기존 스키마에서도 200 + title_ko null 로 안전하게 동작
  let n = await jsonOf(await news.onRequestGet({ env, request: req('/api/news', { method: 'GET' }) }));
  ok('news GET without title_ko column → 200', n.status === 200 && n.j.items.length === 2, JSON.stringify(n.j && n.j.message));
  ok('news items title_ko null when column absent', n.j.items.every((x) => x.title_ko === null) && n.j.items[0].title === 'Gold rises on weaker dollar', JSON.stringify(n.j.items[0]));
  // title_ko 컬럼이 생기고 값이 있는 기사는 한글 제목을 우선 내려준다(공백은 null 처리).
  db.exec('ALTER TABLE news ADD COLUMN title_ko TEXT');
  db.exec("UPDATE news SET title_ko='달러 약세에 금값 상승' WHERE url_hash='k1'");
  db.exec("UPDATE news SET title_ko='   ' WHERE url_hash='k2'");
  n = await jsonOf(await news.onRequestGet({ env, request: req('/api/news', { method: 'GET' }) }));
  const k1 = n.j.items.find((x) => x.url_hash === 'k1');
  const k2 = n.j.items.find((x) => x.url_hash === 'k2');
  ok('news title_ko passed through', k1.title_ko === '달러 약세에 금값 상승' && k1.title === 'Gold rises on weaker dollar', JSON.stringify(k1));
  ok('news whitespace title_ko → null', k2.title_ko === null, JSON.stringify(k2));
  const d = await jsonOf(await dashboard.onRequestGet({ env, request: req('/api/dashboard', { method: 'GET' }) }));
  ok('dashboard news_preview includes title_ko', d.status === 200 && d.j.news_preview.items.some((x) => x.title_ko === '달러 약세에 금값 상승'), JSON.stringify(d.j.news_preview.items));
}

// ---------------------------------------------------------------------------
section('R3: 수수료 브레이크 창 — 휴장일(주말·공휴일) 끼면 거래일만 세기');
{
  ok('isKrxTradingDate: 2026-12-24 Thu trading', isKrxTradingDate('2026-12-24') === true);
  ok('isKrxTradingDate: 2026-12-25 Christmas false', isKrxTradingDate('2026-12-25') === false);
  ok('isKrxTradingDate: 2026-12-26 Sat false', isKrxTradingDate('2026-12-26') === false);
  ok('isKrxTradingDate: 2026-12-28 Mon trading', isKrxTradingDate('2026-12-28') === true);
  const dates = ['2026-12-22', '2026-12-23', '2026-12-24'];
  ok('feeWindowTradingDates holiday today not added', JSON.stringify(feeWindowTradingDates(dates, '2026-12-25')) === JSON.stringify(dates));
  ok('feeWindowTradingDates weekend today not added', JSON.stringify(feeWindowTradingDates(dates, '2026-12-26')) === JSON.stringify(dates));
  ok('feeWindowTradingDates trading today added', JSON.stringify(feeWindowTradingDates(dates, '2026-12-28')) === JSON.stringify([...dates, '2026-12-28']));
  // 20거래일 창: 휴장일(12-25)을 오늘로 둘 때 목록에 끼지 않아 가장 오래된 거래일이 유지된다.
  const past = [];
  for (let d = new Date('2026-12-24T00:00:00Z'); past.length < 20; d = new Date(d.getTime() - 86400000)) {
    const ds = d.toISOString().slice(0, 10);
    if (isKrxTradingDate(ds)) past.unshift(ds);
  }
  ok('past 20 trading days end at 2026-12-24 and exclude 12-25', past[past.length - 1] === '2026-12-24' && !past.includes('2026-12-25'));
  const feeHist = past.map((d, i) => [d, i === 0 ? 5000 : 1000]);   // 가장 오래된 거래일 수수료만 5,000원
  const winOnHoliday = feeWindowTradingDates(past, '2026-12-25');
  ok('window on holiday keeps the 20 trading days incl. oldest 5,000원 (24,000원)', winOnHoliday.length === 20 && feeWindowSum(feeHist, winOnHoliday, 20) === 24000, String(feeWindowSum(feeHist, winOnHoliday, 20)));
  const winOnTrading = feeWindowTradingDates(past, '2026-12-28');
  const feeHistPlus = [...feeHist, ['2026-12-28', 1000]];
  ok('window on next trading day shifts by exactly one trading day (20,000원)', winOnTrading.length === 21 && feeWindowSum(feeHistPlus, winOnTrading, 20) === 20000, String(feeWindowSum(feeHistPlus, winOnTrading, 20)));
}

// ---------------------------------------------------------------------------
section('R3: 재개 직후 쿨다운·연속손절·방어모드 초기화 + 새 기준선');
{
  const { env, db } = makeEnv();
  db.exec(`INSERT OR REPLACE INTO latest_quote (id, price_krw, gold_usd, usdkrw, quote_time, source, source_label, fetched_at, updated_at)
           VALUES (1, 150000, 3610.5, 1338.2, '2026-12-22T15:10:00+09:00', 'intraday', '장중 실시간 (체결 기준)', '2026-12-22T15:10:01+09:00', '2026-12-22T15:10:01+09:00')`);
  db.exec(`UPDATE forward_accounts SET paused=1, pause_code='CIRCUIT_LOSS', pause_reason='손실 -5.5%', paused_at='2026-12-22T15:10:00+09:00',
             status='PAUSED', cash_krw=9400000, grams=0, defensive=1, cooldown_days_left=2, consecutive_stops=1, peak_equity=10000000
           WHERE strategy_id='ai_signal'`);
  let r = await jsonOf(await risk.onRequestPost({ env, request: req('/api/risk', { body: { action: 'resume', strategy_id: 'ai_signal' } }) }));
  ok('resume paused ai_signal → 200', r.status === 200 && r.j.updated.includes('ai_signal'), JSON.stringify(r.j && r.j.message));
  const row = db.prepare("SELECT paused, status, pause_code, defensive, cooldown_days_left, consecutive_stops, risk_baseline_equity, peak_equity, resumed_at FROM forward_accounts WHERE strategy_id='ai_signal'").get();
  ok('resume clears cooldown/consecutive/defensive & sets baseline=equity', Number(row.paused) === 0 && row.status === 'NORMAL' && row.pause_code === null && Number(row.defensive) === 0 && Number(row.cooldown_days_left) === 0 && Number(row.consecutive_stops) === 0 && Number(row.risk_baseline_equity) === 9400000 && Number(row.peak_equity) === 9400000 && !!row.resumed_at, JSON.stringify(row));
  const f = await jsonOf(await forward.onRequestGet({ env, request: req('/api/forward', { method: 'GET' }) }));
  const acc = f.j.accounts.find((a) => a.strategy_id === 'ai_signal');
  const st = f.j.risk.states.find((s) => s.strategy_id === 'ai_signal');
  ok('forward after resume: account NORMAL without cooldown', acc.paused === 0 && acc.status === 'NORMAL' && acc.cooldown_days_left === 0 && acc.consecutive_stops === 0 && acc.defensive === 0, JSON.stringify({ s: acc.status, cd: acc.cooldown_days_left }));
  ok('forward risk state after resume: new baseline → 0% & full headroom', st.status === 'NORMAL' && st.risk_cum_return_pct === 0 && st.drawdown_pct === 0 && Math.abs(st.to_circuit_loss_pp - 5) < 1e-9 && Math.abs(st.to_defensive_pp - 3) < 1e-9, JSON.stringify({ cum: st.risk_cum_return_pct, dd: st.drawdown_pct, l: st.to_circuit_loss_pp, d: st.to_defensive_pp }));
}

// ---------------------------------------------------------------------------
section('R4: 손익분기 수치 통일 — 데스크 · 수동 체험 미리보기 · 계좌 설정');
{
  const { env } = makeEnv();
  const settings = { slippage_enabled: true, slippage_pct: 0.05, slippage_min_krw: 10 };
  const engBe = roundTripBreakEven(155900, settings);
  ok('engine.roundTripBreakEven(155900 KRX) = 156,750원 / +0.55%', engBe.break_even_ref === 156750 && engBe.rise_pct === 0.55 && engBe.buy_fill === 155980 && engBe.cost_1g === 156323, JSON.stringify(engBe));
  ok('legacy 154,630 theory still 155,480 / +0.55% (engine parity)', roundTripBreakEven(154630, settings).break_even_ref === 155480);

  const d = await jsonOf(await dashboard.onRequestGet({ env, request: req('/api/dashboard', { method: 'GET' }) }));
  ok('dashboard price main = KRX 155,900 (+0.25% premium vs 155,510)', d.j.price.gold_krw === 155900 && d.j.price.krx_price === 155900 && d.j.price.theoretical_price === 155510 && d.j.price.is_fallback === false && Math.abs(d.j.price.premium_pct - 0.2508) < 1e-6 && d.j.price.premium_krw === 390, JSON.stringify(d.j.price));
  ok('dashboard prev = 157,520 → change -1,620 (-1.03%)', d.j.price.prev_gold_krw === 157520 && d.j.price.change_krw === -1620 && d.j.price.change_pct === -1.03, JSON.stringify({ prev: d.j.price.prev_gold_krw, chg: d.j.price.change_krw, pct: d.j.price.change_pct }));
  ok('dashboard fee unified fields = 156,750 / 0.55 (based on KRX price)', d.j.fee.break_even_price === 156750 && d.j.fee.break_even_rise_pct === 0.55 && d.j.fee.actual_break_even_price === 156750 && d.j.fee.actual_break_even_rise_pct === 0.55, JSON.stringify(d.j.fee));
  ok('dashboard break_even_text leads with 156,750원 (+0.55%) & notes approx +0.54%', /156,750원 \(\+0\.55%\)/.test(d.j.fee.break_even_text) && d.j.fee.break_even_text.includes('근사 +0.54%') && d.j.fee.break_even_text.includes('수수료 0.44%'), d.j.fee.break_even_text);
  ok('dashboard bots board has 4 bots with equity/return/status', Array.isArray(d.j.bots) && d.j.bots.length === 4 && d.j.bots.every((b) => typeof b.equity === 'number' && typeof b.cum_return_pct === 'number' && b.status) && d.j.bots.find((b) => b.strategy_id === 'fee_guard').badge === '핵심 추천', JSON.stringify(d.j.bots));
  ok('dashboard price spark has 2 closes', Array.isArray(d.j.price.spark) && d.j.price.spark.length === 2 && d.j.price.spark[1] === 155900, JSON.stringify(d.j.price.spark));

  const p0 = await jsonOf(await portfolio.onRequestGet({ env, request: req('/api/portfolio', { method: 'GET' }) }));
  ok('portfolio 미보유 fees = 156,750 / 0.55', p0.status === 200 && p0.j.fees.break_even_price === 156750 && p0.j.fees.break_even_rise_pct === 0.55 && p0.j.fees.break_even_buy_fill === 155980 && p0.j.fees.break_even_cost_1g === 156323, JSON.stringify(p0.j.fees));
  ok('portfolio 계좌 설정(보유 없음) = 156,750원 (+0.55%) · basis new_buy_1g', p0.j.account.break_even_price === 156750 && p0.j.account.break_even_rise_pct === 0.55 && p0.j.account.break_even_basis === 'new_buy_1g', JSON.stringify(p0.j.account));
  ok('portfolio break_even_text identical to dashboard', p0.j.fees.break_even_text === d.j.fee.break_even_text, `${p0.j.fees.break_even_text} | ${d.j.fee.break_even_text}`);
  ok('engine.breakEvenText equals API text', breakEvenText(engBe, settings) === p0.j.fees.break_even_text);

  // 1g 매수 체결 후에도 1g 기준 손익분기(fees)는 동일하고, 계좌 설정은 보유 평단 기준으로 전환
  const b = await jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { body: { action: 'buy', grams: 1 } }) }));
  ok('buy 1g → 200', b.status === 200 && b.j.account.grams === 1, JSON.stringify(b.j && b.j.message));
  ok('after buy: fees 1g break-even stays 156,750 / 0.55', b.j.fees.break_even_price === 156750 && b.j.fees.break_even_rise_pct === 0.55);
  ok('after buy: holdings basis 156,750원 (avg 156,323 기준)', b.j.account.break_even_basis === 'holdings' && b.j.account.break_even_price === 156750 && b.j.account.break_even_rise_pct === 0.55, JSON.stringify({ basis: b.j.account.break_even_basis, p: b.j.account.break_even_price, r: b.j.account.break_even_rise_pct, avg: b.j.account.avg_cost }));
  // 현재 기준가가 오르면 보유 기준 상승률은 음수(이미 본전 위)가 될 수 있다 — API 는 부호 있는 %를 그대로 전달
  const dbEnv = env;
  // (리셋 후 시드/설정 변경 없이 기준가만 확인하는 별도 검증은 생략 — UI 는 beRise >= 0 ? '+' : '' 로 부호 처리)
  ok('default slippage: fee brake threshold text still fee-only +0.44%', d.j.fee.break_even_fee_text.includes('+0.44%'), d.j.fee.break_even_fee_text);
  void dbEnv;
}

// ---------------------------------------------------------------------------
section('R4: API 입력 퍼징 — 음수·NaN·Infinity·거대 정수·문자열 길이·예약어·타입 혼동');
{
  const { env, db } = makeEnv();
  const callP = async (body) => jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { body }) }));
  const callRawP = async (rawBody) => jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { rawBody }) }));
  const callR = async (body) => jsonOf(await risk.onRequestPost({ env, request: req('/api/risk', { body }) }));

  // 1) portfolio.grams — 모두 400 INVALID_GRAMS (500·체결 0건)
  const badGrams = [-1, 0, 1.5, -0.5, 1e21, '1; DROP TABLE manual_account; --', "1' OR '1'='1", '1e3', '', ' ', null, true, [1], { a: 1 }, Number.MAX_SAFE_INTEGER, '100001', 100001];
  let badGramFails = [];
  for (const g of badGrams) {
    const r = await callP({ action: 'buy', grams: g });
    if (!(r.status === 400 && r.j.code === 'INVALID_GRAMS')) badGramFails.push(`${JSON.stringify(g)}=>${r.status}/${r.j && r.j.code}`);
  }
  ok(`portfolio grams fuzz: all ${badGrams.length} bad inputs → 400 INVALID_GRAMS`, badGramFails.length === 0, badGramFails.join(', '));
  ok('grams fuzz caused no trade/DB change', Number(db.prepare('SELECT COUNT(*) AS n FROM manual_trades').get().n) === 0 && Number(db.prepare('SELECT grams FROM manual_account WHERE id=1').get().grams) === 0 && Number(db.prepare('SELECT cash_krw FROM manual_account WHERE id=1').get().cash_krw) === 10000000);

  // 2) set_seed — 타입 혼동(문자열/배열/불리언) 거부
  const badSeeds = [999, -1, 1000000001, 1.5, '10000000', [10000000], true, null, 1e30, '1e7', { v: 10000000 }];
  let badSeedFails = [];
  for (const s of badSeeds) {
    const r = await callP({ action: 'set_seed', seed_krw: s });
    if (!(r.status === 400 && r.j.code === 'INVALID_SEED')) badSeedFails.push(`${JSON.stringify(s)}=>${r.status}/${r.j && r.j.code}`);
  }
  ok('set_seed fuzz → 400 INVALID_SEED (string/array/bool rejected)', badSeedFails.length === 0, badSeedFails.join(', '));
  ok('set_seed fuzz left seed unchanged', Number(db.prepare('SELECT seed_krw FROM manual_account WHERE id=1').get().seed_krw) === 10000000);

  // 3) set_free_fill — boolean만 허용
  let badFreeFails = [];
  for (const v of [1, 0, 'true', 'false', null, [], {}, 'yes']) {
    const r = await callP({ action: 'set_free_fill', value: v });
    if (!(r.status === 400 && r.j.code === 'INVALID_VALUE')) badFreeFails.push(`${JSON.stringify(v)}=>${r.status}`);
  }
  ok('set_free_fill fuzz → 400 INVALID_VALUE', badFreeFails.length === 0, badFreeFails.join(', '));

  // 4) action 예약어/비문자열 → 400 UNKNOWN_ACTION, 응답 메시지 길이 제한
  let badActFails = [];
  for (const a of ['buy; DROP TABLE manual_account', "' OR 1=1 --", 'x'.repeat(500), 123, true, null, [1, 2], { a: 1 }]) {
    const r = await callP({ action: a });
    if (!(r.status === 400 && r.j.code === 'UNKNOWN_ACTION') || String(r.j.message).length > 80) badActFails.push(`${JSON.stringify(a).slice(0, 30)}=>${r.status}/${String(r.j && r.j.message).length}`);
  }
  ok('portfolio unknown action fuzz → 400 + short message', badActFails.length === 0, badActFails.join(', '));
  ok('manual_account table survives SQLi payloads', !!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='manual_account'").get());

  // 5) 본문 크기 제한(64KB) · 깨진 JSON · JSON 스칼라
  const big = JSON.stringify({ action: 'reset', pad: 'x'.repeat(70000) });
  let r = await callRawP(big);
  ok('body > 64KB → 413 PAYLOAD_TOO_LARGE', r.status === 413 && r.j.code === 'PAYLOAD_TOO_LARGE', `${r.status}/${r.j && r.j.code}`);
  r = await callRawP('{bad json');
  ok('malformed JSON → 400 BAD_JSON', r.status === 400 && r.j.code === 'BAD_JSON');
  r = await callRawP('"just a string"');
  ok('JSON scalar string → 400 BAD_JSON', r.status === 400 && r.j.code === 'BAD_JSON');

  // 6) risk.update_rules — 타입 혼동·범위 밖·거대 정수·예약어
  const badRuleVals = { circuit_loss_pct: [true, '5', [5], { v: 5 }, null, -1, 21, 1e308, 0], circuit_mdd_pct: [0, 31, '7', [7]], defensive_loss_pct: [0.4, 16, '3', true], defensive_size_cut_pct: [5, 95, '50'], fee_brake_pct: [0.1, 6, '1.5'], fee_brake_score_boost: [-1, 31, '10'] };
  let badRuleFails = [];
  for (const [k, vals] of Object.entries(badRuleVals)) {
    for (const v of vals) {
      const rr = await callR({ action: 'update_rules', rules: { [k]: v } });
      if (!(rr.status === 400 && rr.j.code === 'INVALID_RULE')) badRuleFails.push(`${k}=${JSON.stringify(v)}=>${rr.status}/${rr.j && rr.j.code}`);
    }
  }
  for (const k of ['max_consecutive_stops', 'cooldown_days', 'fee_window_days']) {
    for (const v of [1.5, 0, 999, '2', [2], true, null]) {
      const rr = await callR({ action: 'update_rules', rules: { [k]: v } });
      if (!(rr.status === 400 && rr.j.code === 'INVALID_RULE')) badRuleFails.push(`${k}=${JSON.stringify(v)}=>${rr.status}/${rr.j && rr.j.code}`);
    }
  }
  for (const v of ['yes', 2, -1, {}, []]) {
    const rr = await callR({ action: 'update_rules', rules: { liquidate_on_pause: v } });
    if (!(rr.status === 400 && rr.j.code === 'INVALID_RULE')) badRuleFails.push(`liquidate_on_pause=${JSON.stringify(v)}=>${rr.status}`);
  }
  for (const v of [null, [], 'x', 5]) {
    const rr = await callR({ action: 'update_rules', rules: v });
    if (!(rr.status === 400 && rr.j.code === 'INVALID_RULE')) badRuleFails.push(`rules=${JSON.stringify(v)}=>${rr.status}`);
  }
  ok('risk.update_rules fuzz → 400 INVALID_RULE', badRuleFails.length === 0, badRuleFails.join(', '));

  // 7) risk.update_settings fuzz
  const badSet = [
    { slippage_enabled: 'true' }, { slippage_enabled: 1 },
    { slippage_pct: true }, { slippage_pct: '0.05' }, { slippage_pct: [0.05] }, { slippage_pct: -0.01 }, { slippage_pct: 1.01 },
    { slippage_min_krw: 1.5 }, { slippage_min_krw: -1 }, { slippage_min_krw: 1001 }, { slippage_min_krw: '10' },
    { open_check_gap_pct: 0.4 }, { open_check_gap_pct: 5.1 }, { open_check_gap_pct: '1.5' }, { open_check_gap_pct: false },
  ];
  let badSetFails = [];
  for (const s of badSet) {
    const rr = await callR({ action: 'update_settings', settings: s });
    if (!(rr.status === 400 && rr.j.code === 'INVALID_SETTING')) badSetFails.push(`${JSON.stringify(s)}=>${rr.status}/${rr.j && rr.j.code}`);
  }
  for (const s of [null, [], 'x', 5]) {
    const rr = await callR({ action: 'update_settings', settings: s });
    if (!(rr.status === 400 && rr.j.code === 'INVALID_SETTING')) badSetFails.push(`settings=${JSON.stringify(s)}=>${rr.status}`);
  }
  ok('risk.update_settings fuzz → 400 INVALID_SETTING', badSetFails.length === 0, badSetFails.join(', '));

  // 8) pause/resume strategy_id 예약어·비문자열, reason 길이 제한
  let badSidFails = [];
  for (const sid of ["' OR 1=1 --", 'buy_hold', ['ai_signal'], null, 123, 'ALL', 'fee_guard; DROP TABLE forward_accounts']) {
    const rr = await callR({ action: 'pause', strategy_id: sid });
    if (!(rr.status === 400 && rr.j.code === 'INVALID_STRATEGY')) badSidFails.push(`${JSON.stringify(sid)}=>${rr.status}/${rr.j && rr.j.code}`);
  }
  ok('risk.pause strategy_id fuzz → 400 INVALID_STRATEGY', badSidFails.length === 0, badSidFails.join(', '));
  r = await callR({ action: 'pause', strategy_id: 'fee_guard', reason: 'R'.repeat(5000) });
  const pausedReason = db.prepare("SELECT pause_reason FROM forward_accounts WHERE strategy_id='fee_guard'").get().pause_reason;
  ok('pause long reason truncated to 200 chars', r.status === 200 && pausedReason.length === 200, `len=${pausedReason && pausedReason.length}`);
  r = await callR({ action: 'pause', strategy_id: 'fee_guard', reason: { evil: true } });
  ok('pause non-string reason falls back safely (already paused → skipped, 200)', r.status === 200, JSON.stringify(r.j && r.j.message));

  // 9) 프로토타입 오염 시도(rules/action 키에 __proto__) → 전역 오염 0
  const payload = '{"action":"update_rules","rules":{"__proto__":{"polluted":true},"circuit_loss_pct":6,"defensive_loss_pct":3}}';
  r = await jsonOf(await risk.onRequestPost({ env, request: req('/api/risk', { rawBody: payload }) }));
  ok('proto-pollution payload handled (200) without polluting Object.prototype', r.status === 200 && ({}).polluted === undefined && Object.prototype.polluted === undefined, `${r.status}`);
  const payload2 = '{"action":"update_settings","settings":{"__proto__":{"polluted":true},"slippage_pct":0.05}}';
  r = await jsonOf(await risk.onRequestPost({ env, request: req('/api/risk', { rawBody: payload2 }) }));
  ok('proto-pollution settings payload no pollution', r.status === 200 && ({}).polluted === undefined, `${r.status}`);

  // 10) news 쿼리 파라미터 퍼징 — limit 클램프·필터 화이트리스트
  db.exec(`INSERT INTO news (url_hash, title, link, source, published_at, query, lang, summary, sentiment_score, sentiment_label, keywords, collected_at) VALUES
    ('f1','t1','javascript:alert(1)','s','2026-12-22T09:00:00+09:00','q','ko','',30,'호재','[]','2026-12-22T09:00:00+09:00'),
    ('f2','t2','https://e.com/2','s','2026-12-22T08:00:00+09:00','q','ko','',0,'중립','[]','2026-12-22T09:00:00+09:00'),
    ('f3','t3','https://e.com/3','s','2026-12-22T07:00:00+09:00','q','en','',-30,'악재','[]','2026-12-22T09:00:00+09:00')`);
  let newsFails = [];
  for (const qs of ['limit=-5', 'limit=0', 'limit=1e309', 'limit=999999999999999999999', 'limit=NaN', 'limit=Infinity', 'limit=1%3BDROP', 'limit=', 'sentiment=%27%20OR%201%3D1--', 'lang=%3Cscript%3E']) {
    const nr = await jsonOf(await news.onRequestGet({ env, request: req(`/api/news?${qs}`, { method: 'GET' }) }));
    if (nr.status !== 200 || nr.j.items.length < 1 || nr.j.items.length > 3) newsFails.push(`${qs}=>${nr.status}/${nr.j && nr.j.items && nr.j.items.length}`);
  }
  ok('news query fuzz → 200, items clamped 1..3, no 500', newsFails.length === 0, newsFails.join(', '));
  r = await jsonOf(await news.onRequestGet({ env, request: req('/api/news?limit=1', { method: 'GET' }) }));
  ok('news limit=1 returns exactly 1 (not 0/negative)', r.status === 200 && r.j.items.length === 1);
  r = await jsonOf(await news.onRequestGet({ env, request: req('/api/news?sentiment=pos', { method: 'GET' }) }));
  ok('news sentiment=pos filters to positive only', r.status === 200 && r.j.items.length === 1 && r.j.items[0].sentiment_score === 30);

  // 11) auth login 입력 퍼징
  const { env: env2 } = makeEnv();
  env2.GSD_ADMIN_PASSWORD = 'correct-horse-battery';
  let authFails = [];
  for (const pw of [null, 123, true, ['x'], { a: 1 }, '', 'x'.repeat(300)]) {
    const ar = await jsonOf(await auth.onRequestPost({ env: env2, request: req('/api/auth', { body: { action: 'login', password: pw } }) }));
    if (!(ar.status === 400 || ar.status === 401)) authFails.push(`${JSON.stringify(pw).slice(0, 20)}=>${ar.status}`);
  }
  ok('auth login password fuzz → 400/401 (never 500)', authFails.length === 0, authFails.join(', '));
  r = await jsonOf(await auth.onRequestPost({ env: env2, request: req('/api/auth', { body: { action: 'login', password: 'wrong-password-123' } }) }));
  ok('auth wrong password → 401 INVALID_CREDENTIALS', r.status === 401 && r.j.code === 'INVALID_CREDENTIALS');

  // 12) 500 오류 응답은 내부 예외 메시지를 노출하지 않는다
  const { env: envBoom } = makeEnv();
  const boomDB = new Proxy(envBoom.DB, { get(t, p) { if (p === 'prepare') return () => { throw new Error('SQLITE_INTERNAL secret_detail'); }; if (p === 'batch') return async () => { throw new Error('SQLITE_INTERNAL secret_detail'); }; return t[p]; } });
  const errRes = await jsonOf(await dashboard.onRequestGet({ env: { ...envBoom, DB: boomDB }, request: req('/api/dashboard', { method: 'GET' }) }));
  ok('500 response hides internal error detail', errRes.status === 500 && errRes.j.code === 'DASHBOARD_FAILED' && !String(errRes.j.message).includes('URI_') && !String(errRes.j.message).includes('SQLITE_INTERNAL') && !String(errRes.j.message).includes('secret_detail'), JSON.stringify(errRes.j));
}

// ---------------------------------------------------------------------------
section('v1.2: /api/quote — KRX 실거래가 + 이론가 + 괴리율 + 폴백');
{
  const quote = await import('../functions/api/quote.js');
  const naverOk = { closePrice: '155,900', marketStatus: 'OPEN', localTradedAt: '2026-12-23T09:30:00+09:00' };
  const chart = (p) => ({ chart: { result: [{ meta: { regularMarketPrice: p } }] } });
  const fetchOk = async (url) => {
    if (String(url).includes('api.stock.naver.com/marketindex/metals/M04020000')) return new Response(JSON.stringify(naverOk), { status: 200 });
    if (String(url).includes('GC%3DF') || String(url).includes('GC=F')) return new Response(JSON.stringify(chart(3618.1)), { status: 200 });
    if (String(url).includes('KRW%3DX') || String(url).includes('KRW=X')) return new Response(JSON.stringify(chart(1336.83)), { status: 200 });
    return new Response('nope', { status: 404 });
  };
  const q1 = await quote.buildQuote(fetchOk);
  ok('/api/quote KRX 155,900 · theory 155,510 · premium +0.25% (+390원)', q1.price === 155900 && q1.krx_price === 155900 && q1.theoretical_price === 155510 && q1.premium_krw === 390 && Math.abs(q1.premium_pct - 0.2508) < 0.001 && q1.is_fallback === false && q1.price_kind === 'krx', JSON.stringify(q1));
  ok('/api/quote OPEN label = KRX 금시장 실시간 체결가', q1.source_label === 'KRX 금시장 실시간 체결가', q1.source_label);
  const fetchNaverDown = async (url) => {
    if (String(url).includes('api.stock.naver.com')) return new Response('down', { status: 503 });
    if (String(url).includes('GC%3DF')) return new Response(JSON.stringify(chart(3618.1)), { status: 200 });
    if (String(url).includes('KRW%3DX')) return new Response(JSON.stringify(chart(1336.83)), { status: 200 });
    return new Response('nope', { status: 404 });
  };
  const q2 = await quote.buildQuote(fetchNaverDown);
  ok('/api/quote KRX 장애 → 이론가 대체 표시(is_fallback) 155,510', q2.price === 155510 && q2.krx_price === null && q2.is_fallback === true && q2.price_kind === 'theoretical' && q2.source_label.includes('이론가 대체 표시'), JSON.stringify(q2));
  const q3 = await quote.buildQuote(async () => new Response('down', { status: 500 }));
  ok('/api/quote 모두 실패 → null (503)', q3 === null, JSON.stringify(q3));
  const res = await quote.onRequestGet({ fetchImpl: fetchOk });
  const j = await res.json();
  ok('/api/quote handler 200 + no-store', res.status === 200 && j.ok === true && j.price === 155900 && res.headers.get('Cache-Control') === 'no-store', JSON.stringify(j));
  const res503 = await quote.onRequestGet({ fetchImpl: async () => new Response('down', { status: 500 }) });
  const j503 = await res503.json();
  ok('/api/quote handler 실패 시 503 QUOTE_UNAVAILABLE', res503.status === 503 && j503.code === 'QUOTE_UNAVAILABLE', JSON.stringify(j503));

  // latest_quote(장중 KRX)가 일봉보다 뒤 날짜면 전일 종가 = 최신 일봉(155,900) → 보합 0.00%
  const { env, db } = makeEnv();
  db.exec(`INSERT OR REPLACE INTO latest_quote (id, price_krw, gold_usd, usdkrw, quote_time, source, source_label, krx_price, theory_price, premium_pct, fetched_at, updated_at)
           VALUES (1, 156200, 3618.1, 1336.83, '2026-12-23T09:41:00+09:00', 'intraday', 'KRX 장중 실시간 (개장 체크)', 156200, 155510, 0.4437, '2026-12-23T09:41:01+09:00', '2026-12-23T09:41:01+09:00')`);
  const d = await jsonOf(await dashboard.onRequestGet({ env, request: req('/api/dashboard', { method: 'GET' }) }));
  ok('intraday KRX 156,200 vs 직전 종가 155,900 → +300 (+0.19%)', d.j.price.gold_krw === 156200 && d.j.price.prev_gold_krw === 155900 && d.j.price.change_krw === 300 && d.j.price.change_pct === 0.19, JSON.stringify({ p: d.j.price.gold_krw, prev: d.j.price.prev_gold_krw, chg: d.j.price.change_krw, pct: d.j.price.change_pct }));
  ok('intraday price exposes krx/theory/premium/is_fallback', d.j.price.krx_price === 156200 && d.j.price.theoretical_price === 155510 && d.j.price.is_fallback === false && d.j.price.krx_actual === 156200 && Math.abs(d.j.price.premium_pct - 0.4437) < 1e-6, JSON.stringify(d.j.price));
  ok('intraday break-even rebased on KRX 156,200', d.j.fee.break_even_price === roundTripBreakEven(156200, { slippage_enabled: true, slippage_pct: 0.05, slippage_min_krw: 10 }).break_even_ref, JSON.stringify(d.j.fee));

  // latest_quote 가 이론가 폴백(krx_price NULL)이면 is_fallback=true · 메인 가격은 이론가
  db.exec("UPDATE latest_quote SET price_krw=155510, krx_price=NULL, theory_price=155510, premium_pct=NULL, source='intraday', source_label='이론가 대체 표시 (KRX 시세 조회 불가 · Yahoo 이론 환산)' WHERE id=1");
  const d2 = await jsonOf(await dashboard.onRequestGet({ env, request: req('/api/dashboard', { method: 'GET' }) }));
  ok('KRX 장애 폴백 → is_fallback=true · 가격 155,510 · krx_price null · premium null', d2.j.price.is_fallback === true && d2.j.price.gold_krw === 155510 && d2.j.price.krx_price === null && d2.j.price.premium_pct === null && d2.j.price.source_label.includes('이론가 대체 표시'), JSON.stringify(d2.j.price));
  ok('폴백 시에도 break-even 은 표시 가격(155,510) 기준으로 일치', d2.j.fee.break_even_price === roundTripBreakEven(155510, { slippage_enabled: true, slippage_pct: 0.05, slippage_min_krw: 10 }).break_even_ref, JSON.stringify({ be: d2.j.fee.break_even_price, p: d2.j.price.gold_krw }));
}

console.log(`\n${passed} assertions passed${process.exitCode ? ' (with failures)' : ''}`);
