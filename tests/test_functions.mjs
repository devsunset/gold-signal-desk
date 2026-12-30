// Pages Functions 통합 테스트 (Node 22+: node:sqlite 로 D1 을 흉내내 실제 SQL·핸들러 검증)
// 실행: node tests/test_functions.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import * as portfolio from '../functions/api/portfolio.js';
import * as risk from '../functions/api/risk.js';
import * as register from '../functions/api/auth/register.js';
import * as login from '../functions/api/auth/login.js';
import * as logout from '../functions/api/auth/logout.js';
import * as me from '../functions/api/auth/me.js';
import * as news from '../functions/api/news.js';
import * as dashboard from '../functions/api/dashboard.js';
import * as forward from '../functions/api/forward.js';
import * as backtest from '../functions/api/backtest.js';
import { KRX_HOLIDAYS } from '../functions/_lib/krx-calendar.js';
import { feeWindowTradingDates, isKrxTradingDate } from '../functions/_lib/forward.js';
import { feeWindowSum, roundTripBreakEven, breakEvenText, runBacktest, clampTakeProfitPct, clampStopLossPct, TAKE_PROFIT_MIN_PCT, TAKE_PROFIT_MAX_PCT, STOP_LOSS_MIN_PCT, STOP_LOSS_MAX_PCT } from '../public/engine.js';

// v2.2.0 — 포트폴리오 주문 POST 가 실시간 시세(buildQuote)를 조회한다. 네트워크에 의존하지 않도록
// 기본 전역 fetch 는 실패 스텁으로 고정하고, 실시간 시세 성공 경로는 테스트에서 context.fetchImpl 로 주입한다.
globalThis.fetch = async () => new Response('down', { status: 503 });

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
  db.exec(readFileSync(join(root, 'db/migrations/0004_multi_user_auth.sql'), 'utf8'));
  db.exec(readFileSync(join(root, 'db/migrations/0005_morning_tp_target.sql'), 'utf8'));
  db.exec(readFileSync(join(root, 'db/migrations/0006_news_title_ko.sql'), 'utf8'));
  db.exec(readFileSync(join(root, 'db/migrations/0007_pipeline_cron_catchup.sql'), 'utf8'));
  db.exec(readFileSync(join(root, 'db/migrations/0008_user_auto_trading.sql'), 'utf8'));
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
  return { env: { DB }, db };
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

async function reg(env, username, password = 'pass1234', displayName = '테스터') {
  const res = await register.onRequestPost({ env, request: req('/api/auth/register', { body: { username, password, display_name: displayName } }) });
  const j = await res.json().catch(() => null);
  const sc = res.headers.get('Set-Cookie') || '';
  return { status: res.status, j, setCookie: sc, cookie: sc.split(';')[0], user: j && j.user };
}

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
section('자체 회원가입 · 로그인 · 세션 · 로그아웃');
{
  const { env, db } = makeEnv();
  // 로그아웃 상태 /api/auth/me
  let r = await jsonOf(await me.onRequestGet({ env, request: req('/api/auth/me', { method: 'GET' }) }));
  ok('GET /api/auth/me without cookie → user null', r.status === 200 && r.j.user === null, JSON.stringify(r.j));

  // Origin · Content-Type · JSON 본문
  const base = { username: 'qa_user_a', password: 'pass1234', display_name: '테스터A' };
  r = await jsonOf(await register.onRequestPost({ env, request: req('/api/auth/register', { body: base, origin: null }) }));
  ok('register without Origin → 403 BAD_ORIGIN', r.status === 403 && r.j.code === 'BAD_ORIGIN', JSON.stringify(r.j));
  r = await jsonOf(await register.onRequestPost({ env, request: req('/api/auth/register', { body: base, origin: 'https://evil.example' }) }));
  ok('register cross-origin → 403', r.status === 403 && r.j.code === 'BAD_ORIGIN');
  r = await jsonOf(await register.onRequestPost({ env, request: req('/api/auth/register', { body: base, contentType: 'text/plain' }) }));
  ok('register text/plain → 415', r.status === 415 && r.j.code === 'UNSUPPORTED_MEDIA_TYPE');
  r = await jsonOf(await register.onRequestPost({ env, request: req('/api/auth/register', { rawBody: 'null' }) }));
  ok('register JSON null → 400 BAD_JSON', r.status === 400 && r.j.code === 'BAD_JSON', JSON.stringify(r.j));
  r = await jsonOf(await register.onRequestPost({ env, request: req('/api/auth/register', { rawBody: '[]' }) }));
  ok('register JSON array → 400 BAD_JSON', r.status === 400 && r.j.code === 'BAD_JSON');
  r = await jsonOf(await register.onRequestPost({ env, request: req('/api/auth/register', { rawBody: '' }) }));
  ok('register empty body → 400 BAD_JSON', r.status === 400 && r.j.code === 'BAD_JSON');

  // 아이디 · 비밀번호 · 표시 이름 검증
  for (const u of ['ab', 'a'.repeat(25), '한글아이디', 'user name', 'user@name', 'user.name']) {
    r = await jsonOf(await register.onRequestPost({ env, request: req('/api/auth/register', { body: { username: u, password: 'pass1234' } }) }));
    if (!(r.status === 400 && r.j.code === 'INVALID_USERNAME')) { ok(`invalid username ${u} → 400`, false, `${r.status}/${r.j && r.j.code}`); }
  }
  ok('invalid usernames rejected (400 INVALID_USERNAME)', true);
  for (const pw of ['12345', 'x'.repeat(129), '', null, 123456]) {
    r = await jsonOf(await register.onRequestPost({ env, request: req('/api/auth/register', { body: { username: 'qa_user_b', password: pw } }) }));
    if (!(r.status === 400 && r.j.code === 'INVALID_PASSWORD')) { ok(`invalid password ${JSON.stringify(pw).slice(0, 20)} → 400`, false, `${r.status}/${r.j && r.j.code}`); }
  }
  ok('short/blank/oversized passwords rejected (400 INVALID_PASSWORD)', true);
  // v2.1.1 — 회원가입 비밀번호 확인(password_confirm): 불일치·빈값·비문자열 → 400 PASSWORD_MISMATCH, 생략은 통과
  r = await jsonOf(await register.onRequestPost({ env, request: req('/api/auth/register', { body: { username: 'qa_pw_mismatch', password: 'pass1234', password_confirm: 'pass12345' } }) }));
  ok('register password_confirm mismatch → 400 PASSWORD_MISMATCH (no user)', r.status === 400 && r.j.code === 'PASSWORD_MISMATCH' && r.j.message === '비밀번호가 일치하지 않습니다.' && !db.prepare('SELECT id FROM users WHERE username = ?').get('qa_pw_mismatch'), JSON.stringify(r.j));
  const badConfirms = ['', null, 123456, true, ['pass1234'], { a: 1 }];
  let badConfirmCount = 0;
  for (const pc of badConfirms) {
    const cr = await jsonOf(await register.onRequestPost({ env, request: req('/api/auth/register', { body: { username: `qa_pw_bad_${badConfirmCount}`, password: 'pass1234', password_confirm: pc } }) }));
    const created = db.prepare('SELECT id FROM users WHERE username = ?').get(`qa_pw_bad_${badConfirmCount}`);
    if (cr.status !== 400 || cr.j.code !== 'PASSWORD_MISMATCH' || created) ok(`invalid password_confirm ${JSON.stringify(pc)} → 400 PASSWORD_MISMATCH`, false, `${cr.status}/${cr.j && cr.j.code} created=${!!created}`);
    badConfirmCount += 1;
  }
  ok('blank/non-string password_confirm → 400 PASSWORD_MISMATCH, no user created', true);
  r = await jsonOf(await register.onRequestPost({ env, request: req('/api/auth/register', { body: { username: 'qa_pw_match', password: 'pass1234', password_confirm: 'pass1234' } }) }));
  ok('register password_confirm match → 200', r.status === 200 && r.j.ok === true && r.j.user && r.j.user.username === 'qa_pw_match' && !!db.prepare('SELECT id FROM users WHERE username = ?').get('qa_pw_match'), JSON.stringify(r.j));
  r = await jsonOf(await register.onRequestPost({ env, request: req('/api/auth/register', { body: { username: 'qa_user_b', password: 'pass1234', display_name: 'ㄱ'.repeat(31) } }) }));
  ok('display_name > 30 chars → 400 INVALID_DISPLAY_NAME', r.status === 400 && r.j.code === 'INVALID_DISPLAY_NAME', JSON.stringify(r.j));

  // 정상 가입 (대문자 아이디 → 소문자 정규화)
  const a = await reg(env, 'QA_User_A', 'pass1234', '테스터A');
  ok('register QA_User_A → 200, username normalized to qa_user_a', a.status === 200 && a.j.user.username === 'qa_user_a' && a.j.user.display_name === '테스터A', JSON.stringify(a.j));
  ok('register sets HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000 cookie',
    /gsd_session=[A-Za-z0-9_-]{20,}/.test(a.setCookie) && /HttpOnly/.test(a.setCookie) && /Secure/.test(a.setCookie)
    && /SameSite=Lax/.test(a.setCookie) && /Path=\//.test(a.setCookie) && /Max-Age=2592000/.test(a.setCookie), a.setCookie);
  ok('register returns user id (uuid)', typeof a.j.user.id === 'string' && a.j.user.id.length >= 16);

  // DB 저장: 비밀번호 평문 금지 · 별도 솔트 · 세션 토큰 해시만 저장
  const userRow = db.prepare('SELECT * FROM users WHERE username = ?').get('qa_user_a');
  ok('users row stores PBKDF2 hash, not plaintext', userRow.password_hash !== 'pass1234' && userRow.password_hash.length >= 40 && userRow.password_salt.length >= 16, `${userRow.password_hash.slice(0, 12)}… salt=${userRow.password_salt}`);
  const token = a.cookie.split('=')[1];
  const sessRow = db.prepare('SELECT * FROM sessions WHERE user_id = ?').get(userRow.id);
  ok('sessions stores SHA-256 hex hash only (not raw token)', sessRow && /^[0-9a-f]{64}$/.test(sessRow.token_hash) && sessRow.token_hash !== token, JSON.stringify({ h: sessRow && sessRow.token_hash.slice(0, 12), t: token.slice(0, 6) }));
  ok('session expires in ~30 days', new Date(sessRow.expires_at).getTime() - Date.now() > 29 * 86400 * 1000);
  const acctRow = db.prepare('SELECT * FROM user_manual_accounts WHERE user_id = ?').get(userRow.id);
  ok('register creates user_manual_accounts with 10,000,000 seed', acctRow && Number(acctRow.initial_seed) === 10000000 && Number(acctRow.cash) === 10000000 && Number(acctRow.gold_grams) === 0, JSON.stringify(acctRow));
  ok('register message simplified to 시작 시드', a.j.message === '가입 완료 · 시작 시드 10,000,000원', a.j.message);

  // v2.0.1 회원가입 초기 시드 — 미입력/빈값/ null → 10,000,000 · 직접 입력 30,000,000 · 범위 밖/잘못된 값 400
  r = await jsonOf(await register.onRequestPost({ env, request: req('/api/auth/register', { body: { username: 'qa_seed_empty', password: 'pass1234', initial_seed: '' } }) }));
  const emptyRow = db.prepare('SELECT id FROM users WHERE username = ?').get('qa_seed_empty');
  const emptyAcct = emptyRow ? db.prepare('SELECT initial_seed, cash FROM user_manual_accounts WHERE user_id = ?').get(emptyRow.id) : null;
  ok('register initial_seed "" → 10,000,000', r.status === 200 && r.j.initial_seed === 10000000 && emptyAcct && Number(emptyAcct.initial_seed) === 10000000 && Number(emptyAcct.cash) === 10000000, JSON.stringify({ s: r.status, seed: r.j && r.j.initial_seed, emptyAcct }));
  r = await jsonOf(await register.onRequestPost({ env, request: req('/api/auth/register', { body: { username: 'qa_seed_null', password: 'pass1234', initial_seed: null } }) }));
  ok('register initial_seed null → 10,000,000', r.status === 200 && r.j.initial_seed === 10000000, JSON.stringify({ s: r.status, seed: r.j && r.j.initial_seed }));
  r = await jsonOf(await register.onRequestPost({ env, request: req('/api/auth/register', { body: { username: 'qa_seed_30m', password: 'pass1234', display_name: '시드3천', initial_seed: 30000000 } }) }));
  const seed30Row = db.prepare('SELECT id FROM users WHERE username = ?').get('qa_seed_30m');
  const seed30Acct = seed30Row ? db.prepare('SELECT initial_seed, cash, gold_grams FROM user_manual_accounts WHERE user_id = ?').get(seed30Row.id) : null;
  ok('register initial_seed 30000000 → 30,000,000 saved', r.status === 200 && r.j.initial_seed === 30000000 && seed30Acct && Number(seed30Acct.initial_seed) === 30000000 && Number(seed30Acct.cash) === 30000000 && Number(seed30Acct.gold_grams) === 0, JSON.stringify({ s: r.status, seed: r.j && r.j.initial_seed, seed30Acct }));
  ok('register initial_seed 30000000 message · 시작 시드 30,000,000원', r.j && r.j.message === '가입 완료 · 시작 시드 30,000,000원', r.j && r.j.message);
  const seed30Cookie = (r.headers.get('Set-Cookie') || '').split(';')[0];
  const seed30Pf = await jsonOf(await portfolio.onRequestGet({ env, request: req('/api/portfolio', { method: 'GET', cookie: seed30Cookie }) }));
  ok('GET portfolio for 30,000,000 signup shows seed_krw 30,000,000', seed30Pf.status === 200 && seed30Pf.j.account && seed30Pf.j.account.seed_krw === 30000000 && seed30Pf.j.account.cash_krw === 30000000, JSON.stringify(seed30Pf.j && seed30Pf.j.account));
  r = await jsonOf(await register.onRequestPost({ env, request: req('/api/auth/register', { body: { username: 'qa_seed_comma', password: 'pass1234', initial_seed: '50,000,000' } }) }));
  ok('register initial_seed "50,000,000" (comma string) → 50,000,000', r.status === 200 && r.j.initial_seed === 50000000, JSON.stringify({ s: r.status, seed: r.j && r.j.initial_seed }));
  let badSeedCount = 0;
  for (const bad of [50000, 0, -1000000, 1000000001, 1000000.5, 'abc', '10000x', true, [], {}]) {
    const br = await jsonOf(await register.onRequestPost({ env, request: req('/api/auth/register', { body: { username: `qa_seed_bad_${badSeedCount}`, password: 'pass1234', initial_seed: bad } }) }));
    const created = db.prepare('SELECT id FROM users WHERE username = ?').get(`qa_seed_bad_${badSeedCount}`);
    if (br.status !== 400 || br.j.code !== 'INVALID_SEED' || !/1,000,000원 ~ 1,000,000,000원/.test(br.j.message) || created) {
      ok(`invalid initial_seed ${JSON.stringify(bad)} → 400 INVALID_SEED (no user)`, false, `${br.status}/${br.j && br.j.code}/${br.j && br.j.message} created=${!!created}`);
    }
    badSeedCount += 1;
  }
  ok('invalid initial_seed values (50000 등) → 400 INVALID_SEED, no user created', true);

  // 중복 가입 409 (대소문자 무관)
  r = await jsonOf(await register.onRequestPost({ env, request: req('/api/auth/register', { body: { username: 'QA_USER_A', password: 'otherpass' } }) }));
  ok('duplicate username → 409 USERNAME_TAKEN', r.status === 409 && r.j.code === 'USERNAME_TAKEN', JSON.stringify(r.j));

  // 다른 사용자 같은 비밀번호 → 다른 솔트·다른 해시
  const b = await reg(env, 'qa_user_b', 'pass1234', '테스터B');
  const bRow = db.prepare('SELECT * FROM users WHERE username = ?').get('qa_user_b');
  ok('same password gets per-user salt → different hash', bRow.password_salt !== userRow.password_salt && bRow.password_hash !== userRow.password_hash);

  // 로그인 실패 — 같은 일반 메시지
  r = await jsonOf(await login.onRequestPost({ env, request: req('/api/auth/login', { body: { username: 'qa_user_a', password: 'wrong-password' } }) }));
  ok('login wrong password → 401 generic message', r.status === 401 && r.j.code === 'INVALID_CREDENTIALS' && r.j.message === '아이디 또는 비밀번호가 맞지 않습니다.', JSON.stringify(r.j));
  const wrongPwMsg = r.j.message;
  r = await jsonOf(await login.onRequestPost({ env, request: req('/api/auth/login', { body: { username: 'no_such_user', password: 'wrong-password' } }) }));
  ok('login unknown user → 401 same generic message', r.status === 401 && r.j.message === wrongPwMsg, JSON.stringify(r.j));
  r = await jsonOf(await login.onRequestPost({ env, request: req('/api/auth/login', { body: { username: '', password: '' } }) }));
  ok('login missing username/password → 400 INVALID_INPUT', r.status === 400 && r.j.code === 'INVALID_INPUT');
  for (const pw of [null, 123, true, ['x'], { a: 1 }, 'x'.repeat(300)]) {
    const ar = await jsonOf(await login.onRequestPost({ env, request: req('/api/auth/login', { body: { username: 'qa_user_a', password: pw } }) }));
    if (!(ar.status === 400 || ar.status === 401)) { ok(`login password fuzz ${JSON.stringify(pw).slice(0, 20)} → 400/401`, false, `${ar.status}`); }
  }
  ok('login password fuzz → 400/401 (never 500)', true);

  // 로그인 성공 (대문자 아이디 입력도 소문자 정규화)
  const lg = await jsonOf(await login.onRequestPost({ env, request: req('/api/auth/login', { body: { username: 'QA_USER_A', password: 'pass1234' } }) }));
  const loginCookie = (lg.headers.get('Set-Cookie') || '').split(';')[0];
  ok('login correct → 200 + new session cookie', lg.status === 200 && lg.j.user.username === 'qa_user_a' && /^gsd_session=/.test(loginCookie), JSON.stringify(lg.j));
  ok('login creates second session row (token_hash)', db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?').get(userRow.id).n === 2);

  r = await jsonOf(await me.onRequestGet({ env, request: req('/api/auth/me', { method: 'GET', cookie: loginCookie }) }));
  ok('GET /api/auth/me with cookie → user', r.status === 200 && r.j.user && r.j.user.username === 'qa_user_a' && r.j.user.display_name === '테스터A' && !('password_hash' in r.j.user), JSON.stringify(r.j));
  ok('me response no-store', r.headers.get('Cache-Control') === 'no-store');
  const tampered = loginCookie.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'));
  r = await jsonOf(await me.onRequestGet({ env, request: req('/api/auth/me', { method: 'GET', cookie: tampered }) }));
  ok('tampered cookie → user null', r.status === 200 && r.j.user === null, JSON.stringify(r.j));

  // 미로그인 쓰기 401 · 쿠키 있으면 통과
  r = await jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { body: { action: 'buy', grams: 1 } }) }));
  ok('POST portfolio without cookie → 401 UNAUTHENTICATED', r.status === 401 && r.j.code === 'UNAUTHENTICATED', JSON.stringify(r.j));
  r = await jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { body: { action: 'buy', grams: 1 }, cookie: tampered }) }));
  ok('POST portfolio tampered cookie → 401', r.status === 401, JSON.stringify(r.j));
  r = await jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { body: { action: 'sell_all' }, cookie: loginCookie }) }));
  ok('POST portfolio with login cookie reaches handler (400 NO_HOLDINGS, not 401)', r.status === 400 && r.j.code === 'NO_HOLDINGS', JSON.stringify(r.j));

  // 로그아웃 — 서버 세션 삭제 + 쿠키 만료
  r = await jsonOf(await logout.onRequestPost({ env, request: req('/api/auth/logout', { body: {}, cookie: loginCookie }) }));
  ok('logout → 200 + Set-Cookie Max-Age=0', r.status === 200 && /Max-Age=0/.test(r.headers.get('Set-Cookie') || '') && r.j.user === null, r.headers.get('Set-Cookie'));
  r = await jsonOf(await me.onRequestGet({ env, request: req('/api/auth/me', { method: 'GET', cookie: loginCookie }) }));
  ok('after logout old cookie → user null', r.j.user === null, JSON.stringify(r.j));
  r = await jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { body: { action: 'reset' }, cookie: loginCookie }) }));
  ok('after logout old cookie POST → 401', r.status === 401, JSON.stringify(r.j));

  // 세션 만료
  db.exec(`UPDATE sessions SET expires_at = '2000-01-01T00:00:00.000Z' WHERE user_id = '${userRow.id}'`);
  r = await jsonOf(await me.onRequestGet({ env, request: req('/api/auth/me', { method: 'GET', cookie: a.cookie }) }));
  ok('expired session → me user null', r.j.user === null, JSON.stringify(r.j));
  r = await jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { body: { action: 'reset' }, cookie: a.cookie }) }));
  ok('expired session POST → 401', r.status === 401, JSON.stringify(r.j));

  // 같은 오리진 Referer 폴백 (로그인 사용자)
  const b2 = await reg(env, 'qa_user_c', 'pass1234', '테스터C');
  const reqRef = new Request(`${ORIGIN}/api/portfolio`, { method: 'POST', headers: { Referer: `${ORIGIN}/`, 'Content-Type': 'application/json', Cookie: b2.cookie }, body: JSON.stringify({ action: 'reset_daily' }) });
  r = await jsonOf(await portfolio.onRequestPost({ env, request: reqRef }));
  ok('same-origin Referer accepted (fallback) with session → 200', r.status === 200, JSON.stringify(r.j && r.j.message));
}

// ---------------------------------------------------------------------------
section('미로그인 쓰기 차단(401) · 비로그인 수동매매 프리뷰');
{
  const { env } = makeEnv();
  const portfolioActions = [
    { action: 'buy', grams: 1 }, { action: 'sell', grams: 1 }, { action: 'sell_all' },
    { action: 'reset' }, { action: 'set_seed', seed_krw: 10000000 }, { action: 'reset_daily' },
    { action: 'set_free_fill', value: true },
  ];
  let fails = [];
  for (const body of portfolioActions) {
    const r = await jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { body }) }));
    if (!(r.status === 401 && r.j.code === 'UNAUTHENTICATED')) fails.push(`${body.action}=>${r.status}/${r.j && r.j.code}`);
  }
  ok(`portfolio unauthenticated writes all 401 (${portfolioActions.length})`, fails.length === 0, fails.join(', '));

  const riskActions = [
    { action: 'pause', strategy_id: 'all' }, { action: 'resume', strategy_id: 'all' },
    { action: 'update_rules', rules: { circuit_loss_pct: 5 } }, { action: 'reset_rules' },
    { action: 'update_settings', settings: { slippage_enabled: false } },
  ];
  fails = [];
  for (const body of riskActions) {
    const r = await jsonOf(await risk.onRequestPost({ env, request: req('/api/risk', { body }) }));
    if (!(r.status === 401 && r.j.code === 'UNAUTHENTICATED')) fails.push(`${body.action}=>${r.status}/${r.j && r.j.code}`);
  }
  ok(`risk unauthenticated writes all 401 (${riskActions.length})`, fails.length === 0, fails.join(', '));

  // Origin · Content-Type · JSON 본문 검증이 401 보다 먼저
  let r = await jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { body: { action: 'reset' }, origin: 'https://evil.example' }) }));
  ok('cross-origin POST → 403 BAD_ORIGIN', r.status === 403 && r.j.code === 'BAD_ORIGIN');
  r = await jsonOf(await risk.onRequestPost({ env, request: req('/api/risk', { body: { action: 'pause', strategy_id: 'all' }, origin: 'https://evil.example' }) }));
  ok('risk cross-origin → 403 BAD_ORIGIN', r.status === 403 && r.j.code === 'BAD_ORIGIN');
  r = await jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { body: { action: 'reset' }, contentType: 'text/plain' }) }));
  ok('POST text/plain → 415 UNSUPPORTED_MEDIA_TYPE', r.status === 415 && r.j.code === 'UNSUPPORTED_MEDIA_TYPE');
  r = await jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { rawBody: 'null' }) }));
  ok('JSON null → 400 BAD_JSON', r.status === 400 && r.j.code === 'BAD_JSON');
  r = await jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { rawBody: '[]' }) }));
  ok('JSON array → 400 BAD_JSON', r.status === 400 && r.j.code === 'BAD_JSON');
  r = await jsonOf(await risk.onRequestPost({ env, request: req('/api/risk', { rawBody: '' }) }));
  ok('empty body → 400 BAD_JSON', r.status === 400 && r.j.code === 'BAD_JSON');

  // 비로그인 GET portfolio → 공용 프리뷰만 (계좌·거래 정보 없음)
  const res = await portfolio.onRequestGet({ env, request: req('/api/portfolio', { method: 'GET' }) });
  const pj = await res.json();
  ok('GET /api/portfolio no cookie → 200 auth_required:true · account null · trades []', res.status === 200 && pj.auth_required === true && pj.account === null && Array.isArray(pj.trades) && pj.trades.length === 0, JSON.stringify({ a: pj.auth_required, acct: pj.account }));
  ok('non-logged preview still has price/settings/fees (break-even 156,750)', pj.price.ref === 155900 && pj.fees.break_even_price === 156750 && pj.fees.break_even_rise_pct === 0.55 && pj.settings && pj.settings.slippage_pct === 0.05, JSON.stringify(pj.fees));
  ok('non-logged preview leaks no cash/seed/trades', !jStr(pj).includes('cash_krw') && !jStr(pj).includes('seed_krw') && pj.account === null && pj.trades.length === 0, jStr(pj).slice(0, 120));
  ok('no Access-Control-Allow-Origin wildcard', res.headers.get('Access-Control-Allow-Origin') === null);
  ok('X-Content-Type-Options nosniff', res.headers.get('X-Content-Type-Options') === 'nosniff');
}
function jStr(o) { return JSON.stringify(o); }

// ---------------------------------------------------------------------------
section('입력 검증 (로그인 상태)');
{
  const { env } = makeEnv();
  const u = await reg(env, 'tester1', 'pass1234', '테스터1');
  const cookie = u.cookie;
  let r = await jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { body: { action: 'set_free_fill', value: 'false' }, cookie }) }));
  ok('set_free_fill string "false" → 400 INVALID_VALUE', r.status === 400 && r.j.code === 'INVALID_VALUE', JSON.stringify(r.j));
  r = await jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { body: { action: 'buy', grams: 1.5 }, cookie }) }));
  ok('grams 1.5 → 400 INVALID_GRAMS', r.status === 400 && r.j.code === 'INVALID_GRAMS');
  r = await jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { body: { action: 'set_seed', seed_krw: 999 }, cookie }) }));
  ok('set_seed 999 → 400 INVALID_SEED', r.status === 400 && r.j.code === 'INVALID_SEED');
  r = await jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { body: { action: 'no_such' }, cookie }) }));
  ok('unknown action → 400', r.status === 400 && r.j.code === 'UNKNOWN_ACTION');
  r = await jsonOf(await risk.onRequestPost({ env, request: req('/api/risk', { body: { action: 'update_settings', settings: { slippage_enabled: 'false' } }, cookie }) }));
  ok('slippage_enabled string → 400 INVALID_SETTING', r.status === 400 && r.j.code === 'INVALID_SETTING', JSON.stringify(r.j));
  r = await jsonOf(await risk.onRequestPost({ env, request: req('/api/risk', { body: { action: 'update_settings', settings: { slippage_enabled: false, slippage_pct: 0.05 } }, cookie }) }));
  ok('slippage_enabled boolean → 200', r.status === 200, JSON.stringify(r.j));
  r = await jsonOf(await risk.onRequestPost({ env, request: req('/api/risk', { body: { action: 'update_rules', rules: { circuit_loss_pct: 1.0, defensive_loss_pct: 1.0 } }, cookie }) }));
  ok('defensive >= circuit → 400 INVALID_RULE', r.status === 400 && r.j.code === 'INVALID_RULE');
}

// ---------------------------------------------------------------------------
section('모의투자 주문 원자화 (동시 sell_all 1건만 성공) — 사용자별 테이블');
{
  const { env, db } = makeEnv();
  const u = await reg(env, 'atomic_user', 'pass1234', '원자테스트');
  const { cookie, user } = u;
  let r = await jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { body: { action: 'buy', grams: 3 }, cookie }) }));
  ok('buy 3g → 200', r.status === 200 && r.j.account.grams === 3, JSON.stringify(r.j && r.j.message));
  r = await jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { body: { action: 'buy', grams: 1 }, cookie }) }));
  ok('same-day second order → 409 DAILY_LIMIT', r.status === 409 && r.j.code === 'DAILY_LIMIT');
  db.exec(`UPDATE user_manual_accounts SET last_trade_date = NULL WHERE user_id = '${user.id}'`);
  const cashBefore = db.prepare('SELECT cash FROM user_manual_accounts WHERE user_id = ?').get(user.id).cash;
  const tradesBefore = db.prepare('SELECT COUNT(*) AS n FROM user_manual_trades WHERE user_id = ?').get(user.id).n;
  const [r1, r2] = await Promise.all([
    portfolio.onRequestPost({ env, request: req('/api/portfolio', { body: { action: 'sell_all' }, cookie }) }).then(jsonOf),
    portfolio.onRequestPost({ env, request: req('/api/portfolio', { body: { action: 'sell_all' }, cookie }) }).then(jsonOf),
  ]);
  const statuses = [r1.status, r2.status].sort();
  ok('concurrent sell_all: one 200, one 409 CONCURRENT_ORDER', statuses[0] === 200 && statuses[1] === 409, `statuses=${statuses} codes=${r1.j.code}/${r2.j.code}`);
  const failed = r1.status === 409 ? r1 : r2;
  ok('loser code is CONCURRENT_ORDER', failed.j.code === 'CONCURRENT_ORDER', JSON.stringify(failed.j));
  const acct = db.prepare('SELECT cash, gold_grams, trade_count, version FROM user_manual_accounts WHERE user_id = ?').get(user.id);
  const tradesAfter = db.prepare('SELECT COUNT(*) AS n FROM user_manual_trades WHERE user_id = ?').get(user.id).n;
  ok('gold_grams now 0', Number(acct.gold_grams) === 0, JSON.stringify(acct));
  ok('only one trade row inserted', tradesAfter === tradesBefore + 1, `${tradesBefore} -> ${tradesAfter}`);
  const saleRow = db.prepare('SELECT net_amount FROM user_manual_trades WHERE user_id = ? ORDER BY id DESC LIMIT 1').get(user.id);
  ok('cash increased exactly once by net proceeds', Number(acct.cash) === cashBefore + Number(saleRow.net_amount), `${cashBefore} + ${saleRow.net_amount} vs ${acct.cash}`);
  ok('version incremented once for sell', Number(acct.version) === 2, `version=${acct.version}`);
  const note = db.prepare('SELECT note FROM user_manual_trades WHERE user_id = ? ORDER BY id DESC LIMIT 1').get(user.id).note;
  ok('sell note uses − slippage sign', note.includes('슬리피지 −'), note);

  // 레거시 공용 manual_account / manual_trades 는 건드리지 않는다
  const legacy = db.prepare('SELECT seed_krw, cash_krw, grams FROM manual_account WHERE id = 1').get();
  ok('legacy manual_account untouched (10,000,000 · 0g)', Number(legacy.seed_krw) === 10000000 && Number(legacy.cash_krw) === 10000000 && Number(legacy.grams) === 0, JSON.stringify(legacy));
  ok('legacy manual_trades untouched (0 rows)', db.prepare('SELECT COUNT(*) AS n FROM manual_trades').get().n === 0);
  const persistedTrade = db.prepare('SELECT user_id, grams, market_price, exec_price, gross_amount, fee, net_amount FROM user_manual_trades WHERE user_id = ? ORDER BY id DESC LIMIT 1').get(user.id);
  ok('user_manual_trades rows carry user_id and market/exec/gross/fee/net', persistedTrade.user_id === user.id && Number(persistedTrade.grams) === 3 && persistedTrade.market_price === 155900 && Number(persistedTrade.exec_price) < 155900 && Number(persistedTrade.gross_amount) === Number(persistedTrade.exec_price) * 3 && Number(persistedTrade.net_amount) === Number(persistedTrade.gross_amount) - Number(persistedTrade.fee), JSON.stringify(persistedTrade));
}

// ---------------------------------------------------------------------------
section('유저 A · B 교차 격리 (잔고 · 거래 · 봇 상태)');
{
  const { env, db } = makeEnv();
  const A = await reg(env, 'qa_user_a', 'passA1234', '유저A');
  const B = await reg(env, 'qa_user_b', 'passB1234', '유저B');
  ok('two users registered', A.status === 200 && B.status === 200 && A.user.id !== B.user.id);

  // A가 매수
  let r = await jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { body: { action: 'buy', grams: 3 }, cookie: A.cookie }) }));
  ok('A buy 3g → 200', r.status === 200 && r.j.account.grams === 3, JSON.stringify(r.j && r.j.message));

  // B 조회 → A 데이터 미노출
  r = await jsonOf(await portfolio.onRequestGet({ env, request: req('/api/portfolio', { method: 'GET', cookie: B.cookie }) }));
  ok('B GET portfolio unaffected (grams 0 · cash 10,000,000 · trades [])', r.status === 200 && r.j.auth_required === false && r.j.account.grams === 0 && r.j.account.cash_krw === 10000000 && r.j.trades.length === 0, JSON.stringify({ g: r.j.account && r.j.account.grams, t: r.j.trades && r.j.trades.length }));
  const bAcct = db.prepare('SELECT cash, gold_grams, trade_count, version FROM user_manual_accounts WHERE user_id = ?').get(B.user.id);
  ok('B DB row untouched after A buy', Number(bAcct.cash) === 10000000 && Number(bAcct.gold_grams) === 0 && Number(bAcct.trade_count) === 0 && Number(bAcct.version) === 0, JSON.stringify(bAcct));
  r = await jsonOf(await portfolio.onRequestGet({ env, request: req('/api/portfolio', { method: 'GET', cookie: A.cookie }) }));
  ok('A GET portfolio sees own 3g + 1 trade', r.status === 200 && r.j.account.grams === 3 && r.j.trades.length === 1 && r.j.trades[0].grams === 3);

  // A가 봇 일시정지
  r = await jsonOf(await risk.onRequestPost({ env, request: req('/api/risk', { body: { action: 'pause', strategy_id: 'ai_signal', reason: 'A 일시정지' }, cookie: A.cookie }) }));
  ok('A pause ai_signal → 200 updated [ai_signal]', r.status === 200 && r.j.updated.includes('ai_signal'), JSON.stringify(r.j && r.j.message));
  ok('user_bot_states has A/ai_signal paused=1', Number(db.prepare('SELECT paused FROM user_bot_states WHERE user_id = ? AND bot_id = ?').get(A.user.id, 'ai_signal').paused) === 1);
  ok('shared forward_accounts ai_signal untouched (paused=0)', Number(db.prepare("SELECT paused FROM forward_accounts WHERE strategy_id='ai_signal'").get().paused) === 0);
  ok('no PAUSE_MANUAL written to shared risk_events', db.prepare("SELECT COUNT(*) AS n FROM risk_events WHERE code='PAUSE_MANUAL'").get().n === 0);

  // B는 A의 봇 상태를 볼 수 없다
  r = await jsonOf(await forward.onRequestGet({ env, request: req('/api/forward', { method: 'GET', cookie: B.cookie }) }));
  const bAi = r.j.accounts.find((a) => a.strategy_id === 'ai_signal');
  const bSt = r.j.risk.states.find((s) => s.strategy_id === 'ai_signal');
  ok('B /api/forward: my_paused 0 · my_bot_states empty', bAi.my_paused === 0 && bSt.my_paused === 0 && Object.keys(r.j.my_bot_states || {}).length === 0, JSON.stringify({ mp: bAi.my_paused, st: bSt.my_paused, m: r.j.my_bot_states }));
  r = await jsonOf(await risk.onRequestGet({ env, request: req('/api/risk', { method: 'GET', cookie: B.cookie }) }));
  ok('B /api/risk: ai_signal my_paused 0', r.j.states.find((s) => s.strategy_id === 'ai_signal').my_paused === 0);

  // A는 본인 상태를 본다 (새로고침해도 유지)
  r = await jsonOf(await forward.onRequestGet({ env, request: req('/api/forward', { method: 'GET', cookie: A.cookie }) }));
  const aAi = r.j.accounts.find((a) => a.strategy_id === 'ai_signal');
  const aSt = r.j.risk.states.find((s) => s.strategy_id === 'ai_signal');
  ok('A /api/forward: ai_signal my_paused 1 · my_bot_states.ai_signal.paused 1 · note', aAi.my_paused === 1 && aSt.my_paused === 1 && r.j.my_bot_states.ai_signal.paused === 1 && r.j.my_bot_states.ai_signal.custom_note === 'A 일시정지', JSON.stringify({ a: aAi.my_paused, m: r.j.my_bot_states }));

  // B도 일시정지 → 서로 독립
  r = await jsonOf(await risk.onRequestPost({ env, request: req('/api/risk', { body: { action: 'pause', strategy_id: 'fee_guard', reason: 'B 일시정지' }, cookie: B.cookie }) }));
  ok('B pause fee_guard → 200', r.status === 200 && r.j.updated.includes('fee_guard'));
  r = await jsonOf(await forward.onRequestGet({ env, request: req('/api/forward', { method: 'GET', cookie: A.cookie }) }));
  ok('A my_bot_states lacks fee_guard, keeps own ai_signal', r.j.my_bot_states.ai_signal.paused === 1 && !('fee_guard' in r.j.my_bot_states), JSON.stringify(r.j.my_bot_states));
  r = await jsonOf(await risk.onRequestPost({ env, request: req('/api/risk', { body: { action: 'resume', strategy_id: 'all' }, cookie: A.cookie }) }));
  ok('A resume all → only own ai_signal resumed, fee_guard skipped', r.status === 200 && r.j.updated.length === 1 && r.j.updated[0] === 'ai_signal' && r.j.skipped.some((x) => x.strategy_id === 'fee_guard'), JSON.stringify({ u: r.j.updated, s: r.j.skipped }));
  ok('B fee_guard still paused in user_bot_states', Number(db.prepare('SELECT paused FROM user_bot_states WHERE user_id = ? AND bot_id = ?').get(B.user.id, 'fee_guard').paused) === 1);

  // A 초기화/시드 변경 → B 잔고·거래 변화 0
  r = await jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { body: { action: 'reset' }, cookie: A.cookie }) }));
  ok('A reset → 200 own account cleaned (trades 0)', r.status === 200 && r.j.account.grams === 0 && r.j.account.cash_krw === 10000000 && r.j.trades.length === 0, JSON.stringify(r.j && r.j.message));
  ok('A trades deleted only for A', db.prepare('SELECT COUNT(*) AS n FROM user_manual_trades WHERE user_id = ?').get(A.user.id).n === 0);
  r = await jsonOf(await portfolio.onRequestGet({ env, request: req('/api/portfolio', { method: 'GET', cookie: B.cookie }) }));
  ok('B still clean after A reset', r.j.account.grams === 0 && r.j.account.cash_krw === 10000000 && r.j.trades.length === 0);
  r = await jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { body: { action: 'set_seed', seed_krw: 20000000 }, cookie: A.cookie }) }));
  ok('A set_seed 20,000,000 → 200', r.status === 200 && r.j.account.seed_krw === 20000000 && r.j.account.cash_krw === 20000000);
  r = await jsonOf(await portfolio.onRequestGet({ env, request: req('/api/portfolio', { method: 'GET', cookie: B.cookie }) }));
  ok('B seed/cash unchanged by A set_seed (10,000,000)', r.j.account.seed_krw === 10000000 && r.j.account.cash_krw === 10000000);
  const aAcct = db.prepare('SELECT initial_seed, cash FROM user_manual_accounts WHERE user_id = ?').get(A.user.id);
  ok('A DB row seed 20,000,000', Number(aAcct.initial_seed) === 20000000 && Number(aAcct.cash) === 20000000);
}

// ---------------------------------------------------------------------------
section('개인 봇 상태 일시정지·재개 가드 (공용 기록 불변)');
{
  const { env, db } = makeEnv();
  const u = await reg(env, 'bot_user', 'pass1234', '봇테스트');
  const { cookie, user } = u;
  // 모두 정상 상태에서 resume → 409
  let r = await jsonOf(await risk.onRequestPost({ env, request: req('/api/risk', { body: { action: 'resume', strategy_id: 'all' }, cookie }) }));
  ok('resume all when none paused → 409 NOT_PAUSED', r.status === 409 && r.j.code === 'NOT_PAUSED', JSON.stringify(r.j));

  // pause fee_guard → 내 상태만
  r = await jsonOf(await risk.onRequestPost({ env, request: req('/api/risk', { body: { action: 'pause', strategy_id: 'fee_guard' }, cookie }) }));
  ok('pause fee_guard → 200 updated [fee_guard]', r.status === 200 && r.j.updated.length === 1 && r.j.updated[0] === 'fee_guard', JSON.stringify(r.j && r.j.message));
  const fg = db.prepare('SELECT paused, custom_note FROM user_bot_states WHERE user_id = ? AND bot_id = ?').get(user.id, 'fee_guard');
  ok('user_bot_states fee_guard paused=1 with default note', Number(fg.paused) === 1 && fg.custom_note === '사용자 수동 일시정지 (자동매매 중단)', JSON.stringify(fg));
  const shared = db.prepare("SELECT paused, status, pause_code FROM forward_accounts WHERE strategy_id='fee_guard'").get();
  ok('shared forward_accounts fee_guard untouched', Number(shared.paused) === 0 && shared.status === 'NORMAL' && shared.pause_code === null, JSON.stringify(shared));

  // pause twice → 중복 없음
  r = await jsonOf(await risk.onRequestPost({ env, request: req('/api/risk', { body: { action: 'pause', strategy_id: 'fee_guard' }, cookie }) }));
  ok('pause twice → 200 updated [] skipped already_paused', r.status === 200 && r.j.updated.length === 0 && r.j.skipped.some((x) => x.strategy_id === 'fee_guard' && x.reason === 'already_paused'), JSON.stringify({ u: r.j.updated, s: r.j.skipped }));
  ok('single user_bot_states row for fee_guard', db.prepare('SELECT COUNT(*) AS n FROM user_bot_states WHERE user_id = ? AND bot_id = ?').get(user.id, 'fee_guard').n === 1);

  // resume 내 상태만
  r = await jsonOf(await risk.onRequestPost({ env, request: req('/api/risk', { body: { action: 'resume', strategy_id: 'fee_guard' }, cookie }) }));
  ok('resume fee_guard → 200 updated [fee_guard]', r.status === 200 && r.j.updated.includes('fee_guard'), JSON.stringify(r.j && r.j.message));
  const fg2 = db.prepare('SELECT paused, custom_note FROM user_bot_states WHERE user_id = ? AND bot_id = ?').get(user.id, 'fee_guard');
  ok('resume clears personal paused + note', Number(fg2.paused) === 0 && fg2.custom_note === null, JSON.stringify(fg2));
  ok('shared forward_accounts still untouched after resume', Number(db.prepare("SELECT paused FROM forward_accounts WHERE strategy_id='fee_guard'").get().paused) === 0);

  // 공식 벤치마크가 서킷브레이커로 정지된 상태에서도 내 resume 은 그것을 건드리지 않는다
  db.exec("UPDATE forward_accounts SET paused=1, pause_code='CIRCUIT_LOSS', pause_reason='손실 -5.5%', paused_at='2026-12-22T15:10:00+09:00', status='PAUSED' WHERE strategy_id='ai_signal'");
  r = await jsonOf(await risk.onRequestPost({ env, request: req('/api/risk', { body: { action: 'resume', strategy_id: 'ai_signal' }, cookie }) }));
  ok('resume ai_signal when only benchmark paused → 409 NOT_PAUSED (personal state independent)', r.status === 409 && r.j.code === 'NOT_PAUSED', JSON.stringify(r.j));
  const benchAi = db.prepare("SELECT paused, pause_code, status FROM forward_accounts WHERE strategy_id='ai_signal'").get();
  ok('benchmark ai_signal remains PAUSED after personal resume attempt', Number(benchAi.paused) === 1 && benchAi.pause_code === 'CIRCUIT_LOSS' && benchAi.status === 'PAUSED', JSON.stringify(benchAi));

  // pause all → 3 rows; resume individual then all
  r = await jsonOf(await risk.onRequestPost({ env, request: req('/api/risk', { body: { action: 'pause', strategy_id: 'all' }, cookie }) }));
  ok('pause all → 200 updated 3 managed bots', r.status === 200 && r.j.updated.length === 3 && ['ai_signal', 'fee_guard', 'momentum_dca'].every((s) => r.j.updated.includes(s)), JSON.stringify(r.j.updated));
  r = await jsonOf(await risk.onRequestPost({ env, request: req('/api/risk', { body: { action: 'resume', strategy_id: 'ai_signal' }, cookie }) }));
  ok('resume ai_signal → 200', r.status === 200 && r.j.updated.length === 1 && r.j.updated[0] === 'ai_signal');
  r = await jsonOf(await risk.onRequestPost({ env, request: req('/api/risk', { body: { action: 'resume', strategy_id: 'all' }, cookie }) }));
  ok('resume all → remaining 2 updated, ai_signal skipped', r.status === 200 && r.j.updated.length === 2 && r.j.skipped.some((x) => x.strategy_id === 'ai_signal' && x.reason === 'not_paused'), JSON.stringify({ u: r.j.updated, s: r.j.skipped }));

  // forward_accounts 4대 봇의 기준선·상태는 끝까지 그대로
  const fgRow = db.prepare("SELECT paused, risk_baseline_equity, status FROM forward_accounts WHERE strategy_id='fee_guard'").get();
  ok('benchmark fee_guard baseline/status never touched by personal controls', Number(fgRow.paused) === 0 && fgRow.risk_baseline_equity === null && fgRow.status === 'NORMAL', JSON.stringify(fgRow));
}

// ---------------------------------------------------------------------------
section('기준가 통일(latest_quote) · 뉴스 limit 폴백');
{
  const { env, db } = makeEnv();
  const u = await reg(env, 'quote_user', 'pass1234', '시세테스트');
  db.exec(`INSERT OR REPLACE INTO latest_quote (id, price_krw, gold_usd, usdkrw, quote_time, source, source_label, fetched_at, updated_at)
           VALUES (1, 160000, 3610.5, 1338.2, '2026-12-22T15:10:00+09:00', 'intraday', '장중 실시간 (체결 기준)', '2026-12-22T15:10:01+09:00', '2026-12-22T15:10:01+09:00')`);
  const d = await jsonOf(await dashboard.onRequestGet({ env, request: req('/api/dashboard', { method: 'GET' }) }));
  ok('dashboard 200', d.status === 200, JSON.stringify(d.j && d.j.message));
  ok('dashboard price uses latest_quote', d.j.price.gold_krw === 160000 && d.j.price.source_kind === 'intraday' && d.j.price.source_label === '장중 실시간 (체결 기준)', JSON.stringify(d.j.price));
  ok('dashboard price_as_of present', d.j.price.price_as_of === '2026-12-22T15:10:00+09:00');
  ok('dashboard calendar has holidays & next_prediction_date', Object.keys(d.j.calendar.holidays).length > 40 && !!d.j.calendar.next_prediction_date, JSON.stringify(d.j.calendar.next_prediction_date));
  ok('dashboard fee has actual break-even', d.j.fee.actual_break_even_price !== null && d.j.fee.actual_break_even_rise_pct !== null, JSON.stringify({ p: d.j.fee.actual_break_even_price, r: d.j.fee.actual_break_even_rise_pct }));
  const p = await jsonOf(await portfolio.onRequestGet({ env, request: req('/api/portfolio', { method: 'GET', cookie: u.cookie }) }));
  ok('portfolio ref price equals dashboard price', p.j.price.ref === d.j.price.gold_krw && p.j.price.source_label === d.j.price.source_label, JSON.stringify(p.j.price));
  const f = await jsonOf(await forward.onRequestGet({ env, request: req('/api/forward', { method: 'GET' }) }));
  ok('forward progress price equals dashboard price', f.status === 200 && f.j.progress.price === 160000 && f.j.progress.source_kind === 'intraday', JSON.stringify(f.j.progress && { p: f.j.progress.price, k: f.j.progress.source_kind }));
  ok('forward without login → my_bot_states empty · user null', f.j.user === null && Object.keys(f.j.my_bot_states || {}).length === 0, JSON.stringify(f.j.my_bot_states));
  // latest_quote 가 더 오래된 날짜면 daily_prices 로 폴백
  db.exec("UPDATE latest_quote SET quote_time='2026-12-20T15:10:00+09:00' WHERE id=1");
  const p2 = await jsonOf(await portfolio.onRequestGet({ env, request: req('/api/portfolio', { method: 'GET', cookie: u.cookie }) }));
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
  // 컬럼이 아직 없는 구버전 스키마 상황을 재현하기 위해 잠시 컬럼을 제거한다.
  db.exec('ALTER TABLE news DROP COLUMN title_ko');
  db.exec(`INSERT INTO news (url_hash, title, link, source, published_at, query, lang, summary, sentiment_score, sentiment_label, keywords, collected_at) VALUES
    ('k1','Gold rises on weaker dollar','https://e.com/k1','Wire','2026-12-22T09:00:00+09:00','q','en','',20,'호재','[]','2026-12-22T09:00:00+09:00'),
    ('k2','Gold holds steady','https://e.com/k2','Wire','2026-12-22T08:00:00+09:00','q','en','',0,'중립','[]','2026-12-22T09:00:00+09:00')`);
  let n = await jsonOf(await news.onRequestGet({ env, request: req('/api/news', { method: 'GET' }) }));
  ok('news GET without title_ko column → 200', n.status === 200 && n.j.items.length === 2, JSON.stringify(n.j && n.j.message));
  ok('news items title_ko null when column absent', n.j.items.every((x) => x.title_ko === null) && n.j.items[0].title === 'Gold rises on weaker dollar', JSON.stringify(n.j.items[0]));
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
  const past = [];
  for (let d = new Date('2026-12-24T00:00:00Z'); past.length < 20; d = new Date(d.getTime() - 86400000)) {
    const ds = d.toISOString().slice(0, 10);
    if (isKrxTradingDate(ds)) past.unshift(ds);
  }
  ok('past 20 trading days end at 2026-12-24 and exclude 12-25', past[past.length - 1] === '2026-12-24' && !past.includes('2026-12-25'));
  const feeHist = past.map((d, i) => [d, i === 0 ? 5000 : 1000]);
  const winOnHoliday = feeWindowTradingDates(past, '2026-12-25');
  ok('window on holiday keeps the 20 trading days incl. oldest 5,000원 (24,000원)', winOnHoliday.length === 20 && feeWindowSum(feeHist, winOnHoliday, 20) === 24000, String(feeWindowSum(feeHist, winOnHoliday, 20)));
  const winOnTrading = feeWindowTradingDates(past, '2026-12-28');
  const feeHistPlus = [...feeHist, ['2026-12-28', 1000]];
  ok('window on next trading day shifts by exactly one trading day (20,000원)', winOnTrading.length === 21 && feeWindowSum(feeHistPlus, winOnTrading, 20) === 20000, String(feeWindowSum(feeHistPlus, winOnTrading, 20)));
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

  // 비로그인 프리뷰의 수수료·손익분기
  const p0 = await jsonOf(await portfolio.onRequestGet({ env, request: req('/api/portfolio', { method: 'GET' }) }));
  ok('portfolio preview 미보유 fees = 156,750 / 0.55', p0.status === 200 && p0.j.auth_required === true && p0.j.fees.break_even_price === 156750 && p0.j.fees.break_even_rise_pct === 0.55 && p0.j.fees.break_even_buy_fill === 155980 && p0.j.fees.break_even_cost_1g === 156323, JSON.stringify(p0.j.fees));
  ok('portfolio preview break_even_text identical to dashboard', p0.j.fees.break_even_text === d.j.fee.break_even_text, `${p0.j.fees.break_even_text} | ${d.j.fee.break_even_text}`);
  ok('engine.breakEvenText equals API text', breakEvenText(engBe, settings) === p0.j.fees.break_even_text);

  // 로그인 계좌: 초기(보유 없음) → 1g 매수 후 보유 평단 기준
  const u = await reg(env, 'be_user', 'pass1234', '손익분기');
  const p1 = await jsonOf(await portfolio.onRequestGet({ env, request: req('/api/portfolio', { method: 'GET', cookie: u.cookie }) }));
  ok('portfolio account(보유 없음) = 156,750원 (+0.55%) · basis new_buy_1g', p1.j.account.break_even_price === 156750 && p1.j.account.break_even_rise_pct === 0.55 && p1.j.account.break_even_basis === 'new_buy_1g', JSON.stringify(p1.j.account));
  const b = await jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { body: { action: 'buy', grams: 1 }, cookie: u.cookie }) }));
  ok('buy 1g → 200', b.status === 200 && b.j.account.grams === 1, JSON.stringify(b.j && b.j.message));
  ok('after buy: fees 1g break-even stays 156,750 / 0.55', b.j.fees.break_even_price === 156750 && b.j.fees.break_even_rise_pct === 0.55);
  ok('after buy: holdings basis 156,750원 (avg 156,323 기준)', b.j.account.break_even_basis === 'holdings' && b.j.account.break_even_price === 156750 && b.j.account.break_even_rise_pct === 0.55, JSON.stringify({ basis: b.j.account.break_even_basis, p: b.j.account.break_even_price, r: b.j.account.break_even_rise_pct, avg: b.j.account.avg_cost }));
  ok('default slippage: fee brake threshold text still fee-only +0.44%', d.j.fee.break_even_fee_text.includes('+0.44%'), d.j.fee.break_even_fee_text);
}

// ---------------------------------------------------------------------------
section('R4: API 입력 퍼징 — 음수·NaN·Infinity·거대 정수·문자열 길이·예약어·타입 혼동');
{
  const { env, db } = makeEnv();
  const u = await reg(env, 'fuzz_user', 'pass1234', '퍼징');
  const { cookie, user } = u;
  const callP = async (body) => jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { body, cookie }) }));
  const callRawP = async (rawBody) => jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { rawBody, cookie }) }));
  const callR = async (body) => jsonOf(await risk.onRequestPost({ env, request: req('/api/risk', { body, cookie }) }));

  // 1) portfolio.grams — 모두 400 INVALID_GRAMS (500·체결 0건)
  const badGrams = [-1, 0, 1.5, -0.5, 1e21, '1; DROP TABLE user_manual_accounts; --', "1' OR '1'='1", '1e3', '', ' ', null, true, [1], { a: 1 }, Number.MAX_SAFE_INTEGER, '100001', 100001];
  let badGramFails = [];
  for (const g of badGrams) {
    const r = await callP({ action: 'buy', grams: g });
    if (!(r.status === 400 && r.j.code === 'INVALID_GRAMS')) badGramFails.push(`${JSON.stringify(g)}=>${r.status}/${r.j && r.j.code}`);
  }
  ok(`portfolio grams fuzz: all ${badGrams.length} bad inputs → 400 INVALID_GRAMS`, badGramFails.length === 0, badGramFails.join(', '));
  ok('grams fuzz caused no trade/DB change', Number(db.prepare('SELECT COUNT(*) AS n FROM user_manual_trades WHERE user_id = ?').get(user.id).n) === 0 && Number(db.prepare('SELECT gold_grams FROM user_manual_accounts WHERE user_id = ?').get(user.id).gold_grams) === 0 && Number(db.prepare('SELECT cash FROM user_manual_accounts WHERE user_id = ?').get(user.id).cash) === 10000000);

  // 2) set_seed — 타입 혼동(문자열/배열/불리언) 거부
  const badSeeds = [999, -1, 1000000001, 1.5, '10000000', [10000000], true, null, 1e30, '1e7', { v: 10000000 }];
  let badSeedFails = [];
  for (const s of badSeeds) {
    const r = await callP({ action: 'set_seed', seed_krw: s });
    if (!(r.status === 400 && r.j.code === 'INVALID_SEED')) badSeedFails.push(`${JSON.stringify(s)}=>${r.status}/${r.j && r.j.code}`);
  }
  ok('set_seed fuzz → 400 INVALID_SEED (string/array/bool rejected)', badSeedFails.length === 0, badSeedFails.join(', '));
  ok('set_seed fuzz left seed unchanged', Number(db.prepare('SELECT initial_seed FROM user_manual_accounts WHERE user_id = ?').get(user.id).initial_seed) === 10000000);

  // 3) set_free_fill — boolean만 허용
  let badFreeFails = [];
  for (const v of [1, 0, 'true', 'false', null, [], {}, 'yes']) {
    const r = await callP({ action: 'set_free_fill', value: v });
    if (!(r.status === 400 && r.j.code === 'INVALID_VALUE')) badFreeFails.push(`${JSON.stringify(v)}=>${r.status}`);
  }
  ok('set_free_fill fuzz → 400 INVALID_VALUE', badFreeFails.length === 0, badFreeFails.join(', '));

  // 4) action 예약어/비문자열 → 400 UNKNOWN_ACTION, 응답 메시지 길이 제한
  let badActFails = [];
  for (const a of ['buy; DROP TABLE user_manual_accounts', "' OR 1=1 --", 'x'.repeat(500), 123, true, null, [1, 2], { a: 1 }]) {
    const r = await callP({ action: a });
    if (!(r.status === 400 && r.j.code === 'UNKNOWN_ACTION') || String(r.j.message).length > 100) badActFails.push(`${JSON.stringify(a).slice(0, 30)}=>${r.status}/${String(r.j && r.j.message).length}`);
  }
  ok('portfolio unknown action fuzz → 400 + short message', badActFails.length === 0, badActFails.join(', '));
  ok('user_manual_accounts table survives SQLi payloads', !!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='user_manual_accounts'").get());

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
  for (const sid of ["' OR 1=1 --", 'buy_hold', ['ai_signal'], null, 123, 'ALL', 'fee_guard; DROP TABLE user_bot_states']) {
    const rr = await callR({ action: 'pause', strategy_id: sid });
    if (!(rr.status === 400 && rr.j.code === 'INVALID_STRATEGY')) badSidFails.push(`${JSON.stringify(sid)}=>${rr.status}/${rr.j && rr.j.code}`);
  }
  ok('risk.pause strategy_id fuzz → 400 INVALID_STRATEGY', badSidFails.length === 0, badSidFails.join(', '));
  r = await callR({ action: 'pause', strategy_id: 'fee_guard', reason: 'R'.repeat(5000) });
  const pausedReason = db.prepare('SELECT custom_note FROM user_bot_states WHERE user_id = ? AND bot_id = ?').get(user.id, 'fee_guard').custom_note;
  ok('pause long reason truncated to 200 chars', r.status === 200 && pausedReason.length === 200, `len=${pausedReason && pausedReason.length}`);
  r = await callR({ action: 'pause', strategy_id: 'fee_guard', reason: { evil: true } });
  ok('pause non-string reason falls back safely (already paused → skipped, 200)', r.status === 200, JSON.stringify(r.j && r.j.message));

  // 9) 프로토타입 오염 시도(rules/action 키에 __proto__) → 전역 오염 0
  const payload = '{"action":"update_rules","rules":{"__proto__":{"polluted":true},"circuit_loss_pct":6,"defensive_loss_pct":3}}';
  r = await jsonOf(await risk.onRequestPost({ env, request: req('/api/risk', { rawBody: payload, cookie }) }));
  ok('proto-pollution payload handled (200) without polluting Object.prototype', r.status === 200 && ({}).polluted === undefined && Object.prototype.polluted === undefined, `${r.status}`);
  const payload2 = '{"action":"update_settings","settings":{"__proto__":{"polluted":true},"slippage_pct":0.05}}';
  r = await jsonOf(await risk.onRequestPost({ env, request: req('/api/risk', { rawBody: payload2, cookie }) }));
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

  // 11) 500 오류 응답은 내부 예외 메시지를 노출하지 않는다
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

  const { env, db } = makeEnv();
  db.exec(`INSERT OR REPLACE INTO latest_quote (id, price_krw, gold_usd, usdkrw, quote_time, source, source_label, krx_price, theory_price, premium_pct, fetched_at, updated_at)
           VALUES (1, 156200, 3618.1, 1336.83, '2026-12-23T09:41:00+09:00', 'intraday', 'KRX 장중 실시간 (개장 체크)', 156200, 155510, 0.4437, '2026-12-23T09:41:01+09:00', '2026-12-23T09:41:01+09:00')`);
  const d = await jsonOf(await dashboard.onRequestGet({ env, request: req('/api/dashboard', { method: 'GET' }) }));
  ok('intraday KRX 156,200 vs 직전 종가 155,900 → +300 (+0.19%)', d.j.price.gold_krw === 156200 && d.j.price.prev_gold_krw === 155900 && d.j.price.change_krw === 300 && d.j.price.change_pct === 0.19, JSON.stringify({ p: d.j.price.gold_krw, prev: d.j.price.prev_gold_krw, chg: d.j.price.change_krw, pct: d.j.price.change_pct }));
  ok('intraday price exposes krx/theory/premium/is_fallback', d.j.price.krx_price === 156200 && d.j.price.theoretical_price === 155510 && d.j.price.is_fallback === false && d.j.price.krx_actual === 156200 && Math.abs(d.j.price.premium_pct - 0.4437) < 1e-6, JSON.stringify(d.j.price));
  ok('intraday break-even rebased on KRX 156,200', d.j.fee.break_even_price === roundTripBreakEven(156200, { slippage_enabled: true, slippage_pct: 0.05, slippage_min_krw: 10 }).break_even_ref, JSON.stringify(d.j.fee));

  db.exec("UPDATE latest_quote SET price_krw=155510, krx_price=NULL, theory_price=155510, premium_pct=NULL, source='intraday', source_label='이론가 대체 표시 (KRX 시세 조회 불가 · Yahoo 이론 환산)' WHERE id=1");
  const d2 = await jsonOf(await dashboard.onRequestGet({ env, request: req('/api/dashboard', { method: 'GET' }) }));
  ok('KRX 장애 폴백 → is_fallback=true · 가격 155,510 · krx_price null · premium null', d2.j.price.is_fallback === true && d2.j.price.gold_krw === 155510 && d2.j.price.krx_price === null && d2.j.price.premium_pct === null && d2.j.price.source_label.includes('이론가 대체 표시'), JSON.stringify(d2.j.price));
  ok('폴백 시에도 break-even 은 표시 가격(155,510) 기준으로 일치', d2.j.fee.break_even_price === roundTripBreakEven(155510, { slippage_enabled: true, slippage_pct: 0.05, slippage_min_krw: 10 }).break_even_ref, JSON.stringify({ be: d2.j.fee.break_even_price, p: d2.j.price.gold_krw }));
}

// ---------------------------------------------------------------------------
section('v2.1: 아침 급등 목표가 익절 — 사용자별 설정·격리·검증');
{
  const { env, db } = makeEnv();
  const getF = async (cookie) => jsonOf(await forward.onRequestGet({ env, request: req('/api/forward', { method: 'GET', cookie }) }));
  const getR = async (cookie) => jsonOf(await risk.onRequestGet({ env, request: req('/api/risk', { method: 'GET', cookie }) }));
  const postR = async (body, cookie) => jsonOf(await risk.onRequestPost({ env, request: req('/api/risk', { body, cookie }) }));

  // 1) 비로그인 → 기본값 +3.0% (GET /api/forward · /api/risk)
  let f = await getF();
  ok('비로그인 /api/forward morning_tp 기본 +3.0%', f.status === 200 && f.j.morning_tp && f.j.morning_tp.enabled === true && f.j.morning_tp.pct === 3 && f.j.morning_tp.source === 'default' && f.j.morning_tp.can_edit === false, JSON.stringify(f.j && f.j.morning_tp));
  ok('morning_tp 예상 순수익 net_pct 2.45 (마찰 0.55 차감 · 155,900원 기준)', f.j.morning_tp.net_pct === 2.45 && f.j.morning_tp.break_even_pct === 0.55 && f.j.morning_tp.friction_pct === 0.54, JSON.stringify(f.j.morning_tp));
  ok('morning_tp 범위·빠른선택 · 적용 봇 3종 by_bot (buy_hold 제외)', f.j.morning_tp.min_pct === 0.5 && f.j.morning_tp.max_pct === 20 && JSON.stringify(f.j.morning_tp.quick_pcts) === JSON.stringify([1.5, 2, 3, 5]) && Object.keys(f.j.morning_tp.by_bot).length === 3 && !('buy_hold' in f.j.morning_tp.by_bot), JSON.stringify(f.j.morning_tp));
  let r = await getR();
  ok('비로그인 /api/risk morning_tp 기본 +3.0%', r.status === 200 && r.j.morning_tp && r.j.morning_tp.pct === 3 && r.j.morning_tp.enabled === true && r.j.morning_tp.source === 'default', JSON.stringify(r.j && r.j.morning_tp));

  // 2) 미로그인 쓰기 → 401 UNAUTHENTICATED
  r = await postR({ action: 'set_morning_tp', bot_id: 'all', morning_tp_enabled: 1, morning_tp_pct: 2.5 });
  ok('미로그인 set_morning_tp → 401 UNAUTHENTICATED', r.status === 401 && r.j.code === 'UNAUTHENTICATED', `${r.status}/${r.j && r.j.code}`);
  r = await postR({ action: 'SET_MORNING_TP', bot_id: 'all', morning_tp_pct: 2.5 });
  ok('미로그인 SET_MORNING_TP(별칭) → 401', r.status === 401 && r.j.code === 'UNAUTHENTICATED', `${r.status}/${r.j && r.j.code}`);

  // 3) 두 사용자 가입 → A +2.5% · B +5.0% 완전 격리
  const a = await reg(env, 'qa_tp_a', 'pass1234', '목표A');
  const b = await reg(env, 'qa_tp_b', 'pass1234', '목표B');
  ok('qa_tp_a · qa_tp_b 가입', a.status === 200 && b.status === 200 && a.cookie && b.cookie);

  r = await postR({ action: 'set_morning_tp', bot_id: 'all', morning_tp_enabled: 1, morning_tp_pct: 2.5 }, a.cookie);
  ok('A +2.5% 저장 200', r.status === 200 && r.j.ok === true && /\+2.5%/.test(r.j.message), JSON.stringify(r.j && r.j.message));
  ok('A 저장 응답 morning_tp 2.5% · source user · by_bot 3종 · net 1.95', r.j.data.morning_tp.pct === 2.5 && r.j.data.morning_tp.enabled === true && r.j.data.morning_tp.source === 'user' && r.j.data.morning_tp.net_pct === 1.95 && ['ai_signal', 'fee_guard', 'momentum_dca'].every((sid) => r.j.data.morning_tp.by_bot[sid].pct === 2.5 && r.j.data.morning_tp.by_bot[sid].enabled === true), JSON.stringify(r.j.data.morning_tp));

  r = await postR({ action: 'set_morning_tp', bot_id: 'all', morning_tp_enabled: 1, morning_tp_pct: 5.0 }, b.cookie);
  ok('B +5.0% 저장 200', r.status === 200 && r.j.data.morning_tp.pct === 5 && r.j.data.morning_tp.net_pct === 4.45, JSON.stringify(r.j.data.morning_tp));

  const aF = await getF(a.cookie), bF = await getF(b.cookie);
  ok('A GET /api/forward → 내 목표 2.5% (B 5.0% 와 안 섞임)', aF.j.morning_tp.pct === 2.5 && aF.j.morning_tp.source === 'user' && aF.j.user.username === 'qa_tp_a', JSON.stringify(aF.j.morning_tp));
  ok('B GET /api/forward → 내 목표 5.0%', bF.j.morning_tp.pct === 5 && bF.j.morning_tp.source === 'user' && bF.j.user.username === 'qa_tp_b', JSON.stringify(bF.j.morning_tp));
  ok('A·B 각 관리 봇(3종) 계정에 내 목표가 병합 · buy_hold 는 기본값', aF.j.accounts.filter((x) => x.strategy_id !== 'buy_hold').every((x) => x.my_morning_tp_pct === 2.5) && bF.j.accounts.filter((x) => x.strategy_id !== 'buy_hold').every((x) => x.my_morning_tp_pct === 5) && aF.j.accounts.find((x) => x.strategy_id === 'buy_hold').my_morning_tp_pct === 3, JSON.stringify(aF.j.accounts.map((x) => [x.strategy_id, x.my_morning_tp_pct])));
  const aRows = db.prepare('SELECT bot_id, morning_tp_pct, morning_tp_enabled, paused FROM user_bot_states WHERE user_id = ? ORDER BY bot_id').all(a.j.user.id);
  const bRows = db.prepare('SELECT bot_id, morning_tp_pct, morning_tp_enabled, paused FROM user_bot_states WHERE user_id = ? ORDER BY bot_id').all(b.j.user.id);
  ok('DB A행 3개 모두 2.5 · B행 3개 모두 5.0 (paused 0)', aRows.length === 3 && aRows.every((x) => Number(x.morning_tp_pct) === 2.5 && Number(x.morning_tp_enabled) === 1 && Number(x.paused) === 0) && bRows.length === 3 && bRows.every((x) => Number(x.morning_tp_pct) === 5 && Number(x.paused) === 0), JSON.stringify({ aRows, bRows }));
  const aR = await getR(a.cookie), bR = await getR(b.cookie);
  ok('GET /api/risk 도 본인 값 반환 (A 2.5 · B 5)', aR.j.morning_tp.pct === 2.5 && bR.j.morning_tp.pct === 5, JSON.stringify([aR.j.morning_tp.pct, bR.j.morning_tp.pct]));

  // 4) 토글 OFF — pct 생략 시 기존 값 유지
  r = await postR({ action: 'set_morning_tp', bot_id: 'all', morning_tp_enabled: 0 }, a.cookie);
  ok('A 토글 OFF (pct 생략 → 기존 2.5 유지)', r.status === 200 && r.j.data.morning_tp.enabled === false && r.j.data.morning_tp.pct === 2.5, JSON.stringify(r.j.data.morning_tp));
  const bOff = await getF(b.cookie);
  ok('A OFF 가 B 에 영향 0 (B enabled true · 5.0)', bOff.j.morning_tp.enabled === true && bOff.j.morning_tp.pct === 5);
  r = await postR({ action: 'set_morning_tp', bot_id: 'all', morning_tp_enabled: 1, morning_tp_pct: 2.5 }, a.cookie);
  ok('A 다시 ON +2.5%', r.status === 200 && r.j.data.morning_tp.enabled === true);

  // 5) 단일 봇 지정 — 그 봇만 변경
  r = await postR({ action: 'set_morning_tp', bot_id: 'fee_guard', morning_tp_enabled: 1, morning_tp_pct: 1.5 }, a.cookie);
  ok('A fee_guard 만 +1.5% 변경', r.status === 200 && r.j.data.morning_tp.by_bot.fee_guard.pct === 1.5 && r.j.data.morning_tp.by_bot.ai_signal.pct === 2.5 && r.j.data.morning_tp.by_bot.momentum_dca.pct === 2.5, JSON.stringify(r.j.data.morning_tp.by_bot));
  const bStill = await getF(b.cookie);
  ok('B 는 여전히 5.0% (A 부분 변경도 격리)', bStill.j.morning_tp.pct === 5);

  // 6) 범위 밖 · 타입 오류 → 400 INVALID_MORNING_TP
  const bad = [];
  for (const v of [0.4, 20.1, 0, -1, 100, '3', '2.5', null, true, [3], {}]) {
    const rr = await postR({ action: 'set_morning_tp', bot_id: 'all', morning_tp_pct: v }, a.cookie);
    if (!(rr.status === 400 && rr.j.code === 'INVALID_MORNING_TP')) bad.push(`${JSON.stringify(v)}=>${rr.status}/${rr.j && rr.j.code}`);
  }
  ok('범위 밖/비숫자 morning_tp_pct → 400 INVALID_MORNING_TP', bad.length === 0, bad.join(', '));
  const badEn = [];
  for (const v of ['true', 2, -1, null, '1']) {
    const rr = await postR({ action: 'set_morning_tp', bot_id: 'all', morning_tp_enabled: v }, a.cookie);
    if (!(rr.status === 400 && rr.j.code === 'INVALID_MORNING_TP')) badEn.push(`${JSON.stringify(v)}=>${rr.status}/${rr.j && rr.j.code}`);
  }
  ok('잘못된 morning_tp_enabled → 400 INVALID_MORNING_TP', badEn.length === 0, badEn.join(', '));
  ok('enabled·pct 둘 다 없으면 400', (await postR({ action: 'set_morning_tp', bot_id: 'all' }, a.cookie)).status === 400);
  const badBot = [];
  for (const t of ['buy_hold', 'nope', 123, ['ai_signal'], "ai_signal' OR 1=1"]) {
    const rr = await postR({ action: 'set_morning_tp', bot_id: t, morning_tp_pct: 3 }, a.cookie);
    if (!(rr.status === 400 && rr.j.code === 'INVALID_BOT')) badBot.push(`${JSON.stringify(t)}=>${rr.status}/${rr.j && rr.j.code}`);
  }
  ok('대상 bot_id 검증 → 400 INVALID_BOT', badBot.length === 0, badBot.join(', '));
  let edgeOk = true;
  for (const v of [0.5, 20]) { const rr = await postR({ action: 'set_morning_tp', bot_id: 'all', morning_tp_pct: v }, b.cookie); if (rr.status !== 200 || rr.j.data.morning_tp.pct !== v) edgeOk = false; }
  ok('경계값 0.5% · 20.0% 허용', edgeOk);
  await postR({ action: 'set_morning_tp', bot_id: 'all', morning_tp_pct: 5 }, b.cookie);

  // 7) 목표가 저장은 내 일시정지 상태를 풀지 않는다
  r = await postR({ action: 'pause', strategy_id: 'ai_signal' }, a.cookie);
  ok('A ai_signal 일시정지', r.status === 200);
  r = await postR({ action: 'set_morning_tp', bot_id: 'all', morning_tp_enabled: 1, morning_tp_pct: 2.0 }, a.cookie);
  const aPauseRow = db.prepare('SELECT paused, morning_tp_pct FROM user_bot_states WHERE user_id = ? AND bot_id = ?').get(a.j.user.id, 'ai_signal');
  ok('목표가 저장 후에도 A ai_signal paused=1 유지', r.status === 200 && Number(aPauseRow.paused) === 1 && Number(aPauseRow.morning_tp_pct) === 2, JSON.stringify(aPauseRow));
  const aF2 = await getF(a.cookie);
  ok('A /api/forward my_paused=1 · 목표 2.0% 동시 병합', aF2.j.accounts.find((x) => x.strategy_id === 'ai_signal').my_paused === 1 && aF2.j.morning_tp.pct === 2, JSON.stringify(aF2.j.morning_tp));

  // 8) B 에는 A 의 저장·일시정지 흔적 0
  const bF2 = await getF(b.cookie);
  ok('B 는 A 일시정지·목표 변경에 영향 0', bF2.j.accounts.every((x) => x.my_paused === 0) && bF2.j.morning_tp.pct === 5 && bF2.j.morning_tp.enabled === true, JSON.stringify(bF2.j.morning_tp));
  const totalRows = db.prepare('SELECT COUNT(*) AS n FROM user_bot_states').get().n;
  ok('user_bot_states 행 수 = A 3 + B 3', Number(totalRows) === 6, String(totalRows));
}

// ---------------------------------------------------------------------------
section('v2.4.0 사용자별 실제 자동매매 계좌 — 공용 ×배율 환산 제거 · 내 시드/목표가로 실제 운용 · 공용 벤치마크 보존');
{
  const { env, db } = makeEnv();
  const { computeAutoStartDate, RISK_PROFILES } = await import('../functions/_lib/domain.js');
  const todayStart = computeAutoStartDate(new Date());
  // 벤치마크에 보유·수수료·거래·스냅샷을 넣어 공용 벤치마크 요약이 의미 있게 보이도록 한다(공용 시드 10,000,000원 불변).
  //  fee_guard: 현금 5,309,704 + 30g × 155,900 = 9,986,704 (수수료 10,296 · 평단 150,000원/g)
  db.exec("UPDATE forward_accounts SET cash_krw=5309704, grams=30, avg_cost=150000, total_fees_krw=10296, realized_pnl_krw=0, trade_count=1, peak_equity=10000000, risk_baseline_equity=9800000 WHERE strategy_id='fee_guard'");
  db.exec("INSERT INTO forward_daily_snapshots (strategy_id, trade_date, equity_krw, cash_krw, grams, price_krw, created_at) VALUES ('fee_guard','2026-12-22',9986704,5309704,30,155900,'2026-12-22T15:45:00+09:00')");
  db.exec("INSERT INTO forward_trades (strategy_id, trade_date, executed_at, timing, side, grams, ref_price, fill_price, slippage_krw, gross_krw, fee_krw, net_krw, realized_pnl_krw, cash_after, grams_after, reason, note, signal) VALUES ('fee_guard','2026-12-22','2026-12-22T15:10:00+09:00','intraday','buy',30,155900,156000,100,4680000,10296,4690296,NULL,5309704,30,'fee_guard_buy','테스트 매수','buy')");
  db.exec("UPDATE forward_accounts SET cash_krw=9000000, grams=1, avg_cost=0, peak_equity=10000000 WHERE strategy_id='buy_hold'");

  async function regSeed(username, seed) {
    const res = await register.onRequestPost({ env, request: req('/api/auth/register', { body: { username, password: 'pass1234', display_name: username, initial_seed: seed } }) });
    const j = await res.json().catch(() => null);
    const sc = res.headers.get('Set-Cookie') || '';
    return { status: res.status, j, cookie: sc.split(';')[0], user: j && j.user };
  }
  const getDash = async (cookie) => jsonOf(await dashboard.onRequestGet({ env, request: req('/api/dashboard', { method: 'GET', cookie }) }));
  const getFwd = async (cookie) => jsonOf(await forward.onRequestGet({ env, request: req('/api/forward', { method: 'GET', cookie }) }));
  const getRisk = async (cookie) => jsonOf(await risk.onRequestGet({ env, request: req('/api/risk', { method: 'GET', cookie }) }));
  const acctOf = (j, sid) => j.accounts.find((a) => a.strategy_id === sid);
  const botOf = (j, sid) => j.bots.find((b) => b.strategy_id === sid);
  const riskOf = (j, sid) => j.risk.states.find((x) => x.strategy_id === sid);

  // 1) 미로그인 — 공용 벤치마크 10,000,000원 그대로 (환산 없음)
  const d0 = await getDash(null), f0 = await getFwd(null);
  ok('미로그인 dashboard account_scope benchmark · seed_scale 1 · display_seed 10,000,000', d0.status === 200 && d0.j.account_scope === 'benchmark' && d0.j.seed_scale === 1 && d0.j.display_seed === 10000000 && d0.j.base_seed === 10000000, JSON.stringify({ s: d0.j.seed_scale, d: d0.j.display_seed }));
  ok('미로그인 dashboard fee_guard equity 9,986,704 · grams 30 (벤치마크 원값)', botOf(d0.j, 'fee_guard').equity === 9986704 && botOf(d0.j, 'fee_guard').grams === 30 && botOf(d0.j, 'fee_guard').initial_capital === 10000000, JSON.stringify(botOf(d0.j, 'fee_guard')));
  ok('미로그인 forward scope benchmark · seed_scale 1 · display_seed 10,000,000 · 계좌 원값', f0.status === 200 && f0.j.account_scope === 'benchmark' && f0.j.seed_scale === 1 && f0.j.display_seed === 10000000 && acctOf(f0.j, 'fee_guard').equity === 9986704 && acctOf(f0.j, 'fee_guard').initial_capital === 10000000 && acctOf(f0.j, 'fee_guard').grams === 30 && acctOf(f0.j, 'fee_guard').avg_cost === 150000, JSON.stringify({ s: f0.j.seed_scale, a: acctOf(f0.j, 'fee_guard') }));
  ok('미로그인 forward trade 원값 (grams 30 · gross 4,680,000 · fee 10,296 · 단가 원/g)', f0.j.trades[0].grams === 30 && f0.j.trades[0].gross_krw === 4680000 && f0.j.trades[0].fee_krw === 10296 && f0.j.trades[0].net_krw === 4690296 && f0.j.trades[0].ref_price === 155900 && f0.j.trades[0].fill_price === 156000 && f0.j.trades[0].slippage_krw === 100, JSON.stringify(f0.j.trades[0]));
  ok('미로그인 forward equity_series · risk state 원값', f0.j.equity_series[0].fee_guard === 9986704 && riskOf(f0.j, 'fee_guard').equity === 9986704 && riskOf(f0.j, 'fee_guard').fees_last_window === 10296 && riskOf(f0.j, 'fee_guard').fee_threshold === 150000, JSON.stringify({ eq: f0.j.equity_series[0], st: riskOf(f0.j, 'fee_guard') }));
  const baseFeeReturn = acctOf(f0.j, 'fee_guard').cum_return_pct;
  ok('미로그인 fee_guard 수익률 -0.13% · 건수 1', baseFeeReturn === -0.13 && acctOf(f0.j, 'fee_guard').trade_count === 1, String(baseFeeReturn));
  ok('미로그인 buy_criteria · profile_options 3종(보수적/균형/적극적) · balanced 기본', Array.isArray(f0.j.profile_options) && f0.j.profile_options.map((o) => o.id).join(',') === RISK_PROFILES.join(',') && f0.j.buy_criteria && f0.j.buy_criteria.profile === 'balanced' && f0.j.buy_criteria.bots.length === 3 && f0.j.benchmark === null && f0.j.auto_settings === null, JSON.stringify({ p: f0.j.profile_options && f0.j.profile_options.map((o) => o.id), c: f0.j.buy_criteria && f0.j.buy_criteria.profile }));

  // 2) 계정 A — 초기 시드 50,000,000원: 로그인 사용자는 '내 실제 자동매매 계좌'(새 시작 · 50M)를 기본으로 보고 공용 벤치마크는 비교용
  const A = await regSeed('qa_scale_a', 50000000);
  ok('A 가입 initial_seed 50,000,000', A.status === 200 && A.j.initial_seed === 50000000 && !!A.cookie, JSON.stringify(A.j && A.j.message));
  const fA = await getFwd(A.cookie);
  ok('A forward account_scope user · seed_scale 1(환산 없음) · display_seed 50,000,000 · base_seed 10,000,000 · user_seed 50,000,000', fA.status === 200 && fA.j.account_scope === 'user' && fA.j.seed_scale === 1 && fA.j.display_seed === 50000000 && fA.j.base_seed === 10000000 && fA.j.user_seed === 50000000 && fA.j.user && fA.j.user.username === 'qa_scale_a', JSON.stringify({ scope: fA.j.account_scope, s: fA.j.seed_scale, d: fA.j.display_seed }));
  ok('A auto_settings: seed 50,000,000 · risk_profile balanced · start_date = 첫 운용 거래일 · target_gain 기본 +3.0% ON', fA.j.auto_settings && fA.j.auto_settings.seed_krw === 50000000 && fA.j.auto_settings.risk_profile === 'balanced' && fA.j.auto_settings.risk_profile_label === '균형' && fA.j.auto_settings.start_date === todayStart && fA.j.auto_settings.target_gain_pct === 3 && fA.j.auto_settings.target_gain_enabled === true, JSON.stringify(fA.j.auto_settings));
  ok('A 내 계좌 4봇: initial 50,000,000 · cash 50,000,000 · grams 0 · equity 50,000,000 · 수익률 0% · 거래 0건 · start_date', fA.j.accounts.length === 4 && fA.j.accounts.every((a) => a.initial_capital === 50000000 && a.cash_krw === 50000000 && a.grams === 0 && a.equity === 50000000 && a.cum_return_pct === 0 && a.trade_count === 0 && a.start_date === todayStart), JSON.stringify(fA.j.accounts.map((a) => [a.strategy_id, a.initial_capital, a.equity, a.cum_return_pct])));
  ok('A 내 계좌는 공용 벤치마크 스냅샷·체결을 물려받지 않는다 (trades 0 · equity_series 0 · progress D+0)', fA.j.trades.length === 0 && fA.j.equity_series.length === 0 && fA.j.progress.trading_days_completed === 0 && fA.j.progress.day_label === 'D+0' && fA.j.progress.start_date === todayStart, JSON.stringify(fA.j.progress));
  const aBench = fA.j.benchmark;
  ok('A 공용 벤치마크 비교 요약 = 10M 원값 그대로 (fee_guard 9,986,704 · 수익률 -0.13% · grams 30)', aBench && aBench.base_seed === 10000000 && aBench.accounts.length === 4 && aBench.accounts.find((x) => x.strategy_id === 'fee_guard').equity === 9986704 && aBench.accounts.find((x) => x.strategy_id === 'fee_guard').cum_return_pct === baseFeeReturn && aBench.accounts.find((x) => x.strategy_id === 'fee_guard').grams === 30, JSON.stringify(aBench && aBench.accounts));
  ok('A buy_criteria = 내 계좌 기준 3봇(보유 0g · balanced 임계값 +30/+35)', fA.j.buy_criteria && fA.j.buy_criteria.profile === 'balanced' && fA.j.buy_criteria.bots.length === 3 && fA.j.buy_criteria.bots.every((b) => b.holding === null) && fA.j.auto_settings.thresholds.ai_buy_score === 30 && fA.j.auto_settings.thresholds.fee_guard_score === 30 && fA.j.auto_settings.thresholds.dca_strong_score === 35, JSON.stringify(fA.j.buy_criteria && fA.j.buy_criteria.bots.map((b) => [b.strategy_id, b.state, b.met])));
  const dA = await getDash(A.cookie);
  ok('A dashboard account_scope user · seed_scale 1 · display_seed 50,000,000 · auto_settings balanced', dA.status === 200 && dA.j.account_scope === 'user' && dA.j.seed_scale === 1 && dA.j.display_seed === 50000000 && dA.j.auto_settings && dA.j.auto_settings.risk_profile === 'balanced', JSON.stringify({ scope: dA.j.account_scope, d: dA.j.display_seed }));
  ok('A dashboard 봇 보드 = 내 실제 계좌 4봇 (각 50,000,000 · equity 50,000,000 · grams 0)', dA.j.bots.length === 4 && dA.j.bots.every((b) => b.initial_capital === 50000000 && b.equity === 50000000 && b.grams === 0), JSON.stringify(dA.j.bots.map((b) => [b.strategy_id, b.initial_capital, b.equity, b.grams])));
  ok('A dashboard 위험 요약 3봇 = 내 계좌(equity 50,000,000 · 정지선 여유 5%p · 최근 이벤트 [])', dA.j.risk_summary.bots.length === 3 && dA.j.risk_summary.bots.every((b) => b.status === 'NORMAL' && b.to_circuit_loss_pp === 5) && dA.j.risk_summary.recent_events.length === 0 && dA.j.forward.recent_trades.length === 0, JSON.stringify(dA.j.risk_summary));
  const riskA = await getRisk(A.cookie);
  ok('A GET /api/risk = 내 계좌 기준 3봇(equity 50,000,000) · display_seed 50,000,000 · seed_scale 1', riskA.status === 200 && riskA.j.account_scope === 'user' && riskA.j.states.length === 3 && riskA.j.states.every((s) => s.equity === 50000000 && s.fee_threshold === 750000) && riskA.j.display_seed === 50000000 && riskA.j.seed_scale === 1 && riskA.j.auto_settings.risk_profile === 'balanced', JSON.stringify({ st: riskA.j.states && riskA.j.states.map((s) => s.equity), d: riskA.j.display_seed }));

  // 3) 계정 B — 초기 시드 20,000,000원 · A 와 완전 격리
  const B = await regSeed('qa_scale_b', 20000000);
  const dB = await getDash(B.cookie), fB = await getFwd(B.cookie);
  ok('B forward scope user · display_seed 20,000,000 · 내 계좌 4봇 각 20,000,000', fB.j.account_scope === 'user' && fB.j.display_seed === 20000000 && fB.j.accounts.every((a) => a.initial_capital === 20000000 && a.equity === 20000000), JSON.stringify({ d: fB.j.display_seed }));
  ok('B dashboard 내 계좌 4봇 각 20,000,000 · display_seed 20,000,000', dB.j.account_scope === 'user' && dB.j.display_seed === 20000000 && dB.j.bots.every((b) => b.initial_capital === 20000000 && b.equity === 20000000));
  const fA2 = await getFwd(A.cookie), fB2 = await getFwd(B.cookie);
  ok('교차 격리: A 재조회 50,000,000 유지 · B 재조회 20,000,000 유지', acctOf(fA2.j, 'fee_guard').initial_capital === 50000000 && acctOf(fB2.j, 'fee_guard').initial_capital === 20000000 && fA2.j.display_seed === 50000000 && fB2.j.display_seed === 20000000);
  ok('공용 벤치마크 DB 는 절대 덮어쓰지 않는다 (10M · 30g · 9,986,704 그대로)', (() => {
    const benchFg = db.prepare("SELECT initial_capital, cash_krw, grams, total_fees_krw, avg_cost FROM forward_accounts WHERE strategy_id='fee_guard'").get();
    const benchSnap = db.prepare("SELECT equity_krw, cash_krw, grams FROM forward_daily_snapshots WHERE strategy_id='fee_guard' AND trade_date='2026-12-22'").get();
    const benchTrade = db.prepare("SELECT grams, gross_krw, fee_krw, cash_after, grams_after FROM forward_trades WHERE strategy_id='fee_guard' ORDER BY id DESC LIMIT 1").get();
    return Number(benchFg.initial_capital) === 10000000 && Number(benchFg.cash_krw) === 5309704 && Number(benchFg.grams) === 30 && Number(benchFg.total_fees_krw) === 10296 && Number(benchFg.avg_cost) === 150000 && Number(benchSnap.equity_krw) === 9986704 && Number(benchTrade.gross_krw) === 4680000 && Number(benchTrade.grams) === 30;
  })());

  // 4) A 초기 시드 변경 50M → 30M (수동매매 set_seed) → 내 자동매매 계좌도 새 시드로 초기화 · 성향 유지
  const seedChange = await jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { body: { action: 'set_seed', seed_krw: 30000000 }, cookie: A.cookie }) }));
  ok('A set_seed 30,000,000 → 200', seedChange.status === 200 && seedChange.j.account.seed_krw === 30000000);
  const fA3 = await getFwd(A.cookie), dA3 = await getDash(A.cookie);
  ok('A 시드 변경 후 내 자동매매 계좌 4봇 30,000,000 으로 초기화 (cash 30M · 수익률 0% · 성향 balanced 유지)', fA3.j.account_scope === 'user' && fA3.j.display_seed === 30000000 && fA3.j.accounts.every((a) => a.initial_capital === 30000000 && a.cash_krw === 30000000 && a.equity === 30000000 && a.cum_return_pct === 0) && fA3.j.auto_settings.seed_krw === 30000000 && fA3.j.auto_settings.risk_profile === 'balanced' && dA3.j.bots.every((b) => b.initial_capital === 30000000 && b.equity === 30000000), JSON.stringify(fA3.j.accounts.map((a) => [a.strategy_id, a.initial_capital, a.equity])));
  ok('A 시드 변경이 B(20M)·벤치마크(10M)에 영향 없음', acctOf((await getFwd(B.cookie)).j, 'fee_guard').initial_capital === 20000000 && Number(db.prepare("SELECT initial_capital FROM forward_accounts WHERE strategy_id='fee_guard'").get().initial_capital) === 10000000 && (await getFwd(null)).j.seed_scale === 1);

  // 5) 아주 작은 시드(1,000,000원)도 내 계좌로 실제 반영
  const C = await regSeed('qa_scale_c', 1000000);
  const fC = await getFwd(C.cookie);
  ok('C(1,000,000): 내 자동매매 계좌 4봇 initial 1,000,000 · equity 1,000,000 · display_seed 1,000,000', fC.j.account_scope === 'user' && fC.j.display_seed === 1000000 && fC.j.accounts.every((a) => a.initial_capital === 1000000 && a.equity === 1000000 && a.grams === 0), JSON.stringify(fC.j.accounts.map((a) => [a.strategy_id, a.initial_capital])));
}

// ---------------------------------------------------------------------------
section('v2.1.3 백테스트 — 로그인 시드 연동 · 익절(0.5~30%)/손절(0.5~20%) 범위');
{
  const { env } = makeEnv();
  const getBt = async (cookie) => jsonOf(await backtest.onRequestGet({ env, request: req('/api/backtest', { method: 'GET', cookie }) }));
  const regSeed = async (username, seed) => {
    const res = await register.onRequestPost({ env, request: req('/api/auth/register', { body: { username, password: 'pass1234', display_name: username, initial_seed: seed } }) });
    const j = await res.json().catch(() => null);
    const sc = res.headers.get('Set-Cookie') || '';
    return { status: res.status, j, cookie: sc.split(';')[0], user: j && j.user };
  };

  // 1) 미로그인 — 기본 10,000,000원 · 확장된 범위 메타데이터
  const g = await getBt(null);
  ok('미로그인 backtest defaults.initial_capital 10,000,000 · display_seed 10,000,000 · seed_scale 1 · user null', g.status === 200 && g.j.defaults.initial_capital === 10000000 && g.j.display_seed === 10000000 && g.j.seed_scale === 1 && g.j.user === null && g.j.user_seed === null, JSON.stringify({ c: g.j.defaults.initial_capital, d: g.j.display_seed, s: g.j.seed_scale }));
  ok('backtest 범위 defaults: 시드 100만~1억 · 익절 0.5~30 · 손절 0.5~20', g.j.defaults.initial_capital_min === 1000000 && g.j.defaults.initial_capital_max === 100000000 && g.j.defaults.take_profit_min_pct === 0.5 && g.j.defaults.take_profit_max_pct === 30 && g.j.defaults.stop_loss_min_pct === 0.5 && g.j.defaults.stop_loss_max_pct === 20, JSON.stringify(g.j.defaults));
  ok('backtest 기본 익절 5.0% · 손절 3.0%', g.j.defaults.take_profit_pct === 5 && g.j.defaults.stop_loss_pct === 3, JSON.stringify({ tp: g.j.defaults.take_profit_pct, sl: g.j.defaults.stop_loss_pct }));

  // 2) 5,000만 원 가입 — 백테스트 기본 초기 시드가 내 시드로 자동 적용
  const u50 = await regSeed('qa_bt_50m', 50000000);
  ok('qa_bt_50m 가입 50,000,000', u50.status === 200 && !!u50.cookie, JSON.stringify(u50.j && u50.j.message));
  const b50 = await getBt(u50.cookie);
  ok('로그인 50M backtest defaults.initial_capital 50,000,000 · display_seed 50,000,000 · seed_scale 5 · base_seed 10,000,000 · user_seed 50,000,000', b50.status === 200 && b50.j.defaults.initial_capital === 50000000 && b50.j.display_seed === 50000000 && b50.j.seed_scale === 5 && b50.j.base_seed === 10000000 && b50.j.user_seed === 50000000 && b50.j.user && b50.j.user.username === 'qa_bt_50m', JSON.stringify({ c: b50.j.defaults.initial_capital, d: b50.j.display_seed, s: b50.j.seed_scale, u: b50.j.user }));
  ok('50M backtest 시드 최대 1억 유지 (100,000,000)', b50.j.defaults.initial_capital_max === 100000000, String(b50.j.defaults.initial_capital_max));
  const guestAfter = await getBt(null);
  ok('로그인 사용자 시드가 미로그인 응답에 영향 없음 (10,000,000)', guestAfter.j.defaults.initial_capital === 10000000 && guestAfter.j.display_seed === 10000000, String(guestAfter.j.defaults.initial_capital));

  // 3) 수동매매 set_seed 50M → 30M → 백테스트 기본 초기 시드도 즉시 30M
  const set30 = await jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { body: { action: 'set_seed', seed_krw: 30000000 }, cookie: u50.cookie }) }));
  ok('set_seed 30,000,000 → 200', set30.status === 200 && set30.j.account && set30.j.account.seed_krw === 30000000, JSON.stringify(set30.j && set30.j.account));
  const b30 = await getBt(u50.cookie);
  ok('시드 변경 후 backtest defaults.initial_capital 30,000,000 · display_seed 30,000,000 · seed_scale 3', b30.j.defaults.initial_capital === 30000000 && b30.j.display_seed === 30000000 && b30.j.seed_scale === 3 && b30.j.user_seed === 30000000, JSON.stringify({ c: b30.j.defaults.initial_capital, d: b30.j.display_seed, s: b30.j.seed_scale }));

  // 4) 2억 원 가입 — 시드가 1억을 넘으면 슬라이더 최대값 자동 확장
  const u200 = await regSeed('qa_bt_200m', 200000000);
  const b200 = await getBt(u200.cookie);
  ok('2억 원 backtest defaults.initial_capital 200,000,000 · seed_scale 20 · initial_capital_max 200,000,000 자동 확장', b200.status === 200 && b200.j.defaults.initial_capital === 200000000 && b200.j.seed_scale === 20 && b200.j.defaults.initial_capital_max === 200000000, JSON.stringify({ c: b200.j.defaults.initial_capital, max: b200.j.defaults.initial_capital_max, s: b200.j.seed_scale }));

  // 5) 100만 원 가입 — 최소 시드도 반영
  const u1 = await regSeed('qa_bt_1m', 1000000);
  const b1 = await getBt(u1.cookie);
  ok('100만 원 backtest defaults.initial_capital 1,000,000 · seed_scale 0.1 · initial_capital_max 100,000,000', b1.j.defaults.initial_capital === 1000000 && b1.j.seed_scale === 0.1 && b1.j.defaults.initial_capital_max === 100000000, JSON.stringify({ c: b1.j.defaults.initial_capital, s: b1.j.seed_scale, max: b1.j.defaults.initial_capital_max }));

  // 6) 로그아웃 후 같은 쿠키로 조회하면 다시 10,000,000원 기본값
  await logout.onRequestPost({ env, request: req('/api/auth/logout', { body: {}, cookie: u50.cookie }) });
  const bOut = await getBt(u50.cookie);
  ok('로그아웃 후 backtest defaults.initial_capital 10,000,000 복귀 · user null', bOut.status === 200 && bOut.j.defaults.initial_capital === 10000000 && bOut.j.display_seed === 10000000 && bOut.j.seed_scale === 1 && bOut.j.user === null, JSON.stringify({ c: bOut.j.defaults.initial_capital, d: bOut.j.display_seed, u: bOut.j.user }));

  // 7) 엔진 익절/손절 경계값(0.5 · 30 · 20) — 경계 포함 클램핑
  ok('engine 범위 상수 익절 0.5~30 · 손절 0.5~20', TAKE_PROFIT_MIN_PCT === 0.5 && TAKE_PROFIT_MAX_PCT === 30 && STOP_LOSS_MIN_PCT === 0.5 && STOP_LOSS_MAX_PCT === 20, JSON.stringify([TAKE_PROFIT_MIN_PCT, TAKE_PROFIT_MAX_PCT, STOP_LOSS_MIN_PCT, STOP_LOSS_MAX_PCT]));
  ok('clamp: 경계값 0.5·30·20 유지 · 범위 밖 클램핑 · 비숫자 기본값', clampTakeProfitPct(0.5) === 0.5 && clampTakeProfitPct(30) === 30 && clampTakeProfitPct(31) === 30 && clampTakeProfitPct(0) === 0.5 && clampTakeProfitPct('x') === 5 && clampStopLossPct(0.5) === 0.5 && clampStopLossPct(20) === 20 && clampStopLossPct(20.5) === 20 && clampStopLossPct(0) === 0.5 && clampStopLossPct('x') === 3, JSON.stringify({ tp: [0.5, 30, 31, 0].map(clampTakeProfitPct), sl: [0.5, 20, 20.5, 0].map(clampStopLossPct) }));
  const days = [
    { date: '2026-01-01', price: 150000, quant_score: 30, vol20_pct: 1.0 },
    { date: '2026-01-02', price: 150000, quant_score: 30, vol20_pct: 1.0 },
    { date: '2026-01-03', price: 145000, quant_score: 30, vol20_pct: 1.0 },
    { date: '2026-01-04', price: 145000, quant_score: 30, vol20_pct: 1.0 },
    { date: '2026-01-05', price: 145000, quant_score: 30, vol20_pct: 1.0 },
  ];
  const btMax = runBacktest(days, { take_profit_pct: 30, stop_loss_pct: 20, slippage_enabled: false, pause_resume_days: 0 });
  const btOver = runBacktest(days, { take_profit_pct: 500, stop_loss_pct: 500, slippage_enabled: false, pause_resume_days: 0 });
  const btMin = runBacktest(days, { take_profit_pct: 0.1, stop_loss_pct: 0.1, slippage_enabled: false, pause_resume_days: 0 });
  ok('engine runBacktest 경계값 30/20 그대로 · 범위 밖은 30/20 클램핑 · 최소 0.5/0.5 클램핑', btMax.params.take_profit_pct === 30 && btMax.params.stop_loss_pct === 20 && btOver.params.take_profit_pct === 30 && btOver.params.stop_loss_pct === 20 && btMin.params.take_profit_pct === 0.5 && btMin.params.stop_loss_pct === 0.5, JSON.stringify({ max: btMax.params, over: btOver.params, min: btMin.params }));
  const bt10 = runBacktest(days, { initial_capital: 10000000, take_profit_pct: 5, stop_loss_pct: 3, slippage_enabled: false, pause_resume_days: 0 });
  const bt50 = runBacktest(days, { initial_capital: 50000000, take_profit_pct: 5, stop_loss_pct: 3, slippage_enabled: false, pause_resume_days: 0 });
  ok('engine 초기 시드 50,000,000 → 전략별 initial_capital 50,000,000 · 손익=최종-초기 · buy_hold 최종 ≈ 5×10M', bt50.results.buy_hold.initial_capital === 50000000 && Object.values(bt50.results).every((r) => r.initial_capital === 50000000 && r.net_profit_krw === r.final_value - 50000000) && bt50.results.buy_hold.final_value > bt10.results.buy_hold.final_value * 4.8, JSON.stringify({ f10: bt10.results.buy_hold.final_value, f50: bt50.results.buy_hold.final_value }));
}

// ---------------------------------------------------------------------------
section('v2.2.0 주문 체결 기준가 = /api/quote 실시간 시세 (미리보기↔체결 통일)');
{
  const { env, db } = makeEnv();
  const u = await reg(env, 'qa_live_order', 'pass1234', '체결테스트');
  db.exec(`INSERT OR REPLACE INTO latest_quote (id, price_krw, gold_usd, usdkrw, quote_time, source, source_label, krx_price, theory_price, premium_pct, fetched_at, updated_at)
           VALUES (1, 155810, 3618.1, 1336.83, '2026-12-23T12:26:31+09:00', 'premarket', 'KRX 전일 종가 (장전 기준)', 155810, 155600, 0.135, '2026-12-23T12:26:31+09:00', '2026-12-23T12:26:31+09:00')`);
  const naver = { closePrice: '155,240', marketStatus: 'OPEN', localTradedAt: '2026-12-23T13:38:50+09:00' };
  const chart = (p) => ({ chart: { result: [{ meta: { regularMarketPrice: p } }] } });
  const fetchLive = async (url) => {
    if (String(url).includes('api.stock.naver.com/marketindex/metals/M04020000')) return new Response(JSON.stringify(naver), { status: 200 });
    if (String(url).includes('GC%3DF')) return new Response(JSON.stringify(chart(3618.1)), { status: 200 });
    if (String(url).includes('KRW%3DX')) return new Response(JSON.stringify(chart(1336.83)), { status: 200 });
    return new Response('nope', { status: 404 });
  };
  let r = await jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { body: { action: 'buy', grams: 1, preview_ref_price: 155240 }, cookie: u.cookie }), fetchImpl: fetchLive }));
  ok('실시간 시세 기준 체결 200 · ref_price 155,240 · ref_source naver_marketindex · ref_time 13:38:50 · ref_live true', r.status === 200 && r.j.ref_price === 155240 && r.j.ref_source === 'naver_marketindex' && r.j.ref_time === '2026-12-23T13:38:50+09:00' && r.j.ref_live === true, JSON.stringify({ ref: r.j.ref_price, src: r.j.ref_source, t: r.j.ref_time, live: r.j.ref_live }));
  ok('미리보기와 같은 기준가 → price_changed false · 차이 안내 없음 · order 메타 동봉', r.j.price_changed === false && r.j.price_diff_krw === 0 && !/호가가 바뀌었습니다/.test(r.j.message) && r.j.order && r.j.order.ref_price === 155240, r.j.message);
  ok('체결가·수수료·총액 실시간 기준가 공식 일치 (155,240 → 155,320 · 342 · 155,662)', r.j.trades[0].ref_price === 155240 && r.j.trades[0].fill_price === 155320 && r.j.trades[0].fee_krw === 342 && r.j.trades[0].net_krw === 155662 && r.j.account.cash_krw === 9844338, JSON.stringify(r.j.trades[0]));
  ok('주문 응답 price.ref·손익분기·평가액도 체결 기준가(155,240) 기준', r.j.price.ref === 155240 && r.j.fees.break_even_price === roundTripBreakEven(155240, { slippage_enabled: true, slippage_pct: 0.05, slippage_min_krw: 10 }).break_even_ref && r.j.account.market_value === 155240, JSON.stringify({ ref: r.j.price.ref, be: r.j.fees.break_even_price, mv: r.j.account.market_value }));
  await jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { body: { action: 'reset_daily' }, cookie: u.cookie }) }));
  r = await jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { body: { action: 'buy', grams: 1, preview_ref_price: 155000 }, cookie: u.cookie }), fetchImpl: fetchLive }));
  ok('호가 변동 시에만 price_changed true · +240원 차이 안내', r.status === 200 && r.j.price_changed === true && r.j.price_diff_krw === 240 && r.j.ref_price === 155240 && r.j.message.includes('미리보기 기준가 155,000원 → 실제 체결 기준가 155,240원(+240원)'), r.j.message);
  const { env: env2, db: db2 } = makeEnv();
  const u2 = await reg(env2, 'qa_fallback_order', 'pass1234', '폴백');
  db2.exec(`INSERT OR REPLACE INTO latest_quote (id, price_krw, gold_usd, usdkrw, quote_time, source, source_label, krx_price, theory_price, premium_pct, fetched_at, updated_at)
            VALUES (1, 155810, 3618.1, 1336.83, '2026-12-23T12:26:31+09:00', 'intraday', 'KRX 금시장 실시간 체결가', 155810, 155600, 0.135, '2026-12-23T12:26:31+09:00', '2026-12-23T12:26:31+09:00')`);
  r = await jsonOf(await portfolio.onRequestPost({ env: env2, request: req('/api/portfolio', { body: { action: 'buy', grams: 1, preview_ref_price: 155810 }, cookie: u2.cookie }), fetchImpl: async () => new Response('down', { status: 503 }) }));
  ok('실시간 시세 실패 → latest_quote 폴백 155,810 · ref_live false · ref_source intraday', r.status === 200 && r.j.ref_price === 155810 && r.j.ref_live === false && r.j.ref_source === 'intraday' && r.j.price_changed === false, JSON.stringify({ ref: r.j.ref_price, src: r.j.ref_source, live: r.j.ref_live }));
}

// ---------------------------------------------------------------------------
section('v2.2.0 /api/quote 보안 헤더');
{
  const quote = await import('../functions/api/quote.js');
  const res = await quote.onRequestGet({ fetchImpl: async () => new Response('down', { status: 503 }) });
  ok('/api/quote 응답에 X-Content-Type-Options·X-Frame-Options·Referrer-Policy 적용', res.headers.get('X-Content-Type-Options') === 'nosniff' && res.headers.get('X-Frame-Options') === 'DENY' && res.headers.get('Referrer-Policy') === 'strict-origin-when-cross-origin' && res.headers.get('Cache-Control') === 'no-store', JSON.stringify([...res.headers.entries()]));
}

// ---------------------------------------------------------------------------
section('v2.2.0 뉴스 집계 기준 통일(scored_window)');
{
  const { env, db } = makeEnv();
  db.exec(`INSERT INTO news (url_hash, title, title_ko, link, source, published_at, query, lang, summary, sentiment_score, sentiment_label, keywords, collected_at) VALUES
    ('s1','기사1','기사1','https://e.com/1','s','2026-12-22T09:00:00+09:00','q','ko','',20,'호재','[]','2026-12-22T09:00:00+09:00'),
    ('s2','기사2','기사2','https://e.com/2','s','2026-12-22T08:00:00+09:00','q','ko','',0,'중립','[]','2026-12-22T09:00:00+09:00'),
    ('s3','기사3','기사3','https://e.com/3','s','2026-12-22T07:00:00+09:00','q','ko','',-20,'악재','[]','2026-12-22T09:00:00+09:00'),
    ('s4','기사4','기사4','https://e.com/4','s','2026-12-22T06:00:00+09:00','q','en','',0,'중립','[]','2026-12-22T09:00:00+09:00'),
    ('s5','기사5','기사5','https://e.com/5','s','2026-12-22T05:00:00+09:00','q','en','',20,'호재','[]','2026-12-22T09:00:00+09:00'),
    ('s6','기사6','기사6','https://e.com/6','s','2026-12-22T04:00:00+09:00','q','en','',-20,'악재','[]','2026-12-22T09:00:00+09:00')`);
  db.exec(`INSERT OR REPLACE INTO market_signal (id, as_of_date, generated_at, price_basis, news_score, news_meta_json)
           VALUES (1,'2026-12-22','2026-12-23T12:26:32+09:00',155900,-7.07,'{"count":5,"score":-7.07,"pos":1,"neg":1,"neu":3}')`);
  const r = await jsonOf(await news.onRequestGet({ env, request: req('/api/news', { method: 'GET' }) }));
  ok('scored_window = news_meta 분포(최신 5건 · 1/3/1) · total_count/counts = 전체 6건', r.status === 200 && r.j.total_count === 6 && r.j.counts.all === 6 && r.j.scored_window.count === 5 && r.j.scored_window.pos === 1 && r.j.scored_window.neu === 3 && r.j.scored_window.neg === 1 && r.j.scored_window.source === 'news_meta' && r.j.scored_window.as_of === '2026-12-23T12:26:32+09:00', JSON.stringify({ total: r.j.total_count, sw: r.j.scored_window }));
  ok('v2.2.1 scored_window.label = 채점 수집분 5건 기준 (문구 정합)', r.j.scored_window.label === '채점 수집분 5건 기준', JSON.stringify(r.j.scored_window));
  db.exec('DELETE FROM market_signal');
  const r2 = await jsonOf(await news.onRequestGet({ env, request: req('/api/news', { method: 'GET' }) }));
  ok('news_meta 없음 → 최신 80건 이내 행으로 scored_window 폴백(6건 · 2/2/2)', r2.status === 200 && r2.j.scored_window.count === 6 && r2.j.scored_window.pos === 2 && r2.j.scored_window.neu === 2 && r2.j.scored_window.neg === 2 && r2.j.scored_window.source === 'latest_rows', JSON.stringify(r2.j.scored_window));
  ok('v2.2.1 폴백 scored_window.label = 채점 수집분 6건 기준', r2.j.scored_window.label === '채점 수집분 6건 기준', JSON.stringify(r2.j.scored_window));
  const appSrc = readFileSync(join(root, 'public/app.js'), 'utf8');
  ok('v2.2.1 뉴스 탭 라벨: 최신 N건 기준 제거 → 채점 수집분/채점 N건 기준', !appSrc.includes('`최신 ${fmtNum(windowCount)}건 기준`') && appSrc.includes('`채점 수집분 ${fmtNum(windowCount)}건 기준`') && appSrc.includes('`채점 ${fmtNum(windowCount)}건 기준`'), 'app.js label');
}

// ---------------------------------------------------------------------------
section('v2.2.1 상태 변경 POST 응답 기준가 = /api/quote 실시간 시세 (O-2)');
{
  const { env, db } = makeEnv();
  const u = await reg(env, 'qa_v221_post_ref', 'pass1234', '포스트기준가');
  db.exec(`INSERT OR REPLACE INTO latest_quote (id, price_krw, gold_usd, usdkrw, quote_time, source, source_label, krx_price, theory_price, premium_pct, fetched_at, updated_at)
           VALUES (1, 155810, 3618.1, 1336.83, '2026-12-23T12:26:31+09:00', 'premarket', 'KRX 전일 종가 (장전 기준)', 155810, 155600, 0.135, '2026-12-23T12:26:31+09:00', '2026-12-23T12:26:31+09:00')`);
  const naver = { closePrice: '155,240', marketStatus: 'OPEN', localTradedAt: '2026-12-23T15:03:54+09:00' };
  const chart = (p) => ({ chart: { result: [{ meta: { regularMarketPrice: p } }] } });
  const fetchLive = async (url) => {
    if (String(url).includes('api.stock.naver.com/marketindex/metals/M04020000')) return new Response(JSON.stringify(naver), { status: 200 });
    if (String(url).includes('GC%3DF')) return new Response(JSON.stringify(chart(3618.1)), { status: 200 });
    if (String(url).includes('KRW%3DX')) return new Response(JSON.stringify(chart(1336.83)), { status: 200 });
    return new Response('nope', { status: 404 });
  };
  const post = async (body, fetchImpl) => jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { body, cookie: u.cookie }), ...(fetchImpl ? { fetchImpl } : {}) }));
  const expectLive = (r) => r.status === 200 && r.j.price.ref === 155240 && r.j.ref_price === 155240 && r.j.ref_live === true && r.j.ref_source === 'naver_marketindex' && r.j.ref_time === '2026-12-23T15:03:54+09:00' && r.j.price.source_kind === 'intraday' && /실시간/.test(String(r.j.price.source_label || ''));

  let r = await post({ action: 'reset_daily' }, fetchLive);
  ok('reset_daily 응답 price.ref·ref_price = 실시간 155,240 (스냅샷 155,810 아님) · ref_live true · intraday', expectLive(r), JSON.stringify({ price: r.j.price, ref_price: r.j.ref_price, live: r.j.ref_live }));
  ok('reset_daily 응답 손익분기·is_fallback 도 실시간 기준가(155,240) 기준', r.j.fees.break_even_price === roundTripBreakEven(155240, r.j.settings).break_even_ref && r.j.price.is_fallback === false && r.j.price.krx_price === 155240, JSON.stringify({ be: r.j.fees.break_even_price, p: r.j.price }));

  r = await post({ action: 'set_free_fill', value: true }, fetchLive);
  ok('set_free_fill 응답도 실시간 기준가 유지 (price.ref 155,240 · ref_live true · free_fill 1)', expectLive(r) && r.j.account.free_fill === 1, JSON.stringify({ ref: r.j.price.ref, live: r.j.ref_live, free: r.j.account && r.j.account.free_fill }));

  r = await post({ action: 'set_seed', seed_krw: 30000000 }, fetchLive);
  ok('set_seed 응답도 실시간 기준가 유지 (price.ref 155,240 · ref_live true · seed 30,000,000 · equity 30,000,000)', expectLive(r) && r.j.account.seed_krw === 30000000 && r.j.account.equity === 30000000 && r.j.fees.break_even_price === roundTripBreakEven(155240, r.j.settings).break_even_ref, JSON.stringify({ ref: r.j.price.ref, live: r.j.ref_live, eq: r.j.account && r.j.account.equity }));

  r = await post({ action: 'reset' }, fetchLive);
  ok('reset 응답도 실시간 기준가 유지 (price.ref 155,240 · ref_live true)', expectLive(r), JSON.stringify({ ref: r.j.price.ref, live: r.j.ref_live }));

  // 실시간 시세 실패 → latest_quote 스냅샷(155,810) 폴백 · ref_live false
  r = await post({ action: 'reset_daily' }, async () => new Response('down', { status: 503 }));
  ok('실시간 시세 실패 시 reset_daily 도 latest_quote 폴백(155,810) · ref_live false · ref_source premarket', r.status === 200 && r.j.price.ref === 155810 && r.j.ref_price === 155810 && r.j.ref_live === false && r.j.ref_source === 'premarket' && r.j.price.source_kind === 'premarket', JSON.stringify({ ref: r.j.price.ref, meta: [r.j.ref_price, r.j.ref_source, r.j.ref_live] }));

  // 주문 응답과 reset_daily 응답의 기준가 메타 형태가 같다
  r = await post({ action: 'buy', grams: 1, preview_ref_price: 155240 }, fetchLive);
  ok('buy 응답과 reset_daily 응답의 기준가 메타 동일(ref_price·ref_source·ref_time·ref_live)', r.status === 200 && r.j.ref_price === 155240 && r.j.ref_source === 'naver_marketindex' && r.j.ref_time === '2026-12-23T15:03:54+09:00' && r.j.ref_live === true && r.j.price.ref === 155240 && r.j.price_changed === false, JSON.stringify({ meta: [r.j.ref_price, r.j.ref_source, r.j.ref_time, r.j.ref_live], changed: r.j.price_changed }));

  const appSrc = readFileSync(join(root, 'public/app.js'), 'utf8');
  ok('v2.2.1 프론트: POST 응답은 adoptPortfolioPost 로 반영(ref_live 유지·폴백 시 /api/quote 재병합)', appSrc.includes('async function adoptPortfolioPost(res)') && appSrc.includes("if (res && res.price && res.ref_live !== true)") && (appSrc.match(/adoptPortfolioPost\(await api\('\/api\/portfolio'/g) || []).length === 6, 'adoptPortfolioPost count');
}

// ---------------------------------------------------------------------------
section('v2.2.0 /api/backtest — 저장 결과 ↔ 엔진 재계산·display_seed 일치');
{
  const { env, db } = makeEnv();
  db.exec(`INSERT INTO backtest_runs (run_id, created_at, params_json, initial_capital, fee_guard_margin_pct, take_profit_pct, stop_loss_pct, start_date, end_date, trading_days, data_source, is_default)
    VALUES ('default','2026-12-23T08:38:57+09:00','{"initial_capital":10000000,"fee_guard_margin_pct":1,"take_profit_pct":5,"stop_loss_pct":3,"pause_resume_days":10}',10000000,1,5,3,'2026-12-21','2026-12-22',2,'test',1)`);
  db.exec(`INSERT INTO backtest_strategy_results (run_id, strategy_id, name, badge, initial_capital, final_value, net_profit_krw, return_pct, total_fees_krw, trade_count, win_rate_pct, mdd_pct, alpha_pct, final_grams, final_cash_krw, paused_during_test, pause_json)
    VALUES ('default','buy_hold','단순 보유 · 기준선','기준선',10000000,7245018,-2754982,-27.55,21662,1,NULL,38.43,0,46,132038,0,NULL)`);
  const days = [{ date: '2026-12-21', price: 157520, quant_score: 0, vol20_pct: 1.0 }, { date: '2026-12-22', price: 155900, quant_score: 0, vol20_pct: 1.0 }];
  const baseOpts = { fee_guard_margin_pct: 1, take_profit_pct: 5, stop_loss_pct: 3, pause_resume_days: 10, slippage_enabled: true, slippage_pct: 0.05, slippage_min_krw: 10 };
  const exp10 = runBacktest(days, { ...baseOpts, initial_capital: 10000000 });
  const g0 = await jsonOf(await backtest.onRequestGet({ env, request: req('/api/backtest', { method: 'GET' }) }));
  ok('미로그인: API results 4전략이 엔진 재계산과 완전 일치 (낡은 저장값 7,245,018 무시)', g0.status === 200 && g0.j.results_source === 'engine_recomputed' && g0.j.results.length === 4 && g0.j.results.every((x) => x.final_value === exp10.results[x.strategy_id].final_value && x.return_pct === exp10.results[x.strategy_id].return_pct && x.trade_count === exp10.results[x.strategy_id].trade_count && x.mdd_pct === exp10.results[x.strategy_id].mdd_pct), JSON.stringify(g0.j.results.map((x) => [x.strategy_id, x.final_value])));
  const regBig = await register.onRequestPost({ env, request: req('/api/auth/register', { body: { username: 'qa_bt_align', password: 'pass1234', display_name: '백테스트정합', initial_seed: 50000000 } }) });
  const rj = await regBig.json();
  const c50 = (regBig.headers.get('Set-Cookie') || '').split(';')[0];
  ok('qa_bt_align 50M 가입', regBig.status === 200 && !!c50 && rj.user && rj.user.username === 'qa_bt_align');
  const b50 = await jsonOf(await backtest.onRequestGet({ env, request: req('/api/backtest', { method: 'GET', cookie: c50 }) }));
  const exp50 = runBacktest(days, { ...baseOpts, initial_capital: 50000000 });
  ok('로그인 50M: API results 4전략이 50M 엔진 재계산과 일치(초기자본 50,000,000)', b50.status === 200 && b50.j.display_seed === 50000000 && b50.j.results_source === 'engine_recomputed' && b50.j.results.every((x) => x.initial_capital === 50000000 && x.final_value === exp50.results[x.strategy_id].final_value && x.return_pct === exp50.results[x.strategy_id].return_pct && x.trade_count === exp50.results[x.strategy_id].trade_count), JSON.stringify(b50.j.results.map((x) => [x.strategy_id, x.initial_capital, x.final_value])));
  ok('50M equity·trades 도 엔진 재계산 기준(첫 체결 grams·cash_after)', b50.j.equity.length === 2 && b50.j.equity[1].buy_hold === exp50.equity_curves.buy_hold[1].equity && b50.j.trades.length === exp50.trades.buy_hold.length && b50.j.trades[0].grams === exp50.trades.buy_hold[0].grams && b50.j.trades[0].cash_after === exp50.trades.buy_hold[0].cash_after, JSON.stringify({ eq: b50.j.equity[1], tr: b50.j.trades[0] }));
}

// ---------------------------------------------------------------------------
section('v2.2.4 수동매매 주문 기준가 등락 — 데스크와 같은 전일 종가 대비 가격·등락률');
{
  const { env, db } = makeEnv();
  const u = await reg(env, 'qa_v224_chg', 'pass1234', '등락표시');
  const getP = async (cookie) => jsonOf(await portfolio.onRequestGet({ env, request: req('/api/portfolio', { method: 'GET', ...(cookie ? { cookie } : {}) }) }));
  const getD = async () => jsonOf(await dashboard.onRequestGet({ env, request: req('/api/dashboard', { method: 'GET' }) }));

  // 1) 일봉 종가 기준(daily_close): 155,900 vs 전일 157,520 → -1,620원 -1.03%
  let d = await getD();
  let p = await getP(u.cookie);
  ok('daily_close: portfolio price.prev_close/change_krw/change_pct = 157520 / -1620 / -1.03', p.j.price.prev_close === 157520 && p.j.price.change_krw === -1620 && p.j.price.change_pct === -1.03, JSON.stringify({ prev: p.j.price.prev_close, chg: p.j.price.change_krw, pct: p.j.price.change_pct }));
  ok('daily_close: portfolio 등락 = dashboard 등락 (change_krw·change_pct·전일 종가 일치)', p.j.price.change_krw === d.j.price.change_krw && p.j.price.change_pct === d.j.price.change_pct && p.j.price.prev_close === d.j.price.prev_gold_krw, JSON.stringify({ pf: [p.j.price.prev_close, p.j.price.change_krw, p.j.price.change_pct], d: [d.j.price.prev_gold_krw, d.j.price.change_krw, d.j.price.change_pct] }));
  ok('portfolio price.last_close_krw = 최신 일봉 155,900 (실시간 병합 시 전일 종가 기준)', p.j.price.last_close_krw === 155900 && p.j.price.last_close_date === '2026-12-22', JSON.stringify({ lc: p.j.price.last_close_krw, ld: p.j.price.last_close_date }));

  // 2) 비로그인 프리뷰에도 같은 등락 필드
  const pv = await getP();
  ok('비로그인 프리뷰에도 prev_close·change_krw·change_pct 포함', pv.j.auth_required === true && pv.j.price.prev_close === 157520 && pv.j.price.change_krw === -1620 && pv.j.price.change_pct === -1.03, JSON.stringify(pv.j.price));

  // 3) 장중 실시간(latest_quote intraday 12-23 156,200): 전일 종가 = 최신 일봉 155,900 → +300원 +0.19%
  db.exec(`INSERT OR REPLACE INTO latest_quote (id, price_krw, gold_usd, usdkrw, quote_time, source, source_label, krx_price, theory_price, premium_pct, fetched_at, updated_at)
           VALUES (1, 156200, 3618.1, 1336.83, '2026-12-23T09:41:00+09:00', 'intraday', 'KRX 장중 실시간 (개장 체크)', 156200, 155510, 0.4437, '2026-12-23T09:41:01+09:00', '2026-12-23T09:41:01+09:00')`);
  d = await getD();
  p = await getP(u.cookie);
  ok('장중 실시간: portfolio prev_close 155,900 · +300원 +0.19% (데스크와 일치)', p.j.price.prev_close === 155900 && p.j.price.change_krw === 300 && p.j.price.change_pct === 0.19 && p.j.price.change_krw === d.j.price.change_krw && p.j.price.change_pct === d.j.price.change_pct, JSON.stringify({ pf: [p.j.price.prev_close, p.j.price.change_krw, p.j.price.change_pct], d: [d.j.price.prev_gold_krw, d.j.price.change_krw, d.j.price.change_pct] }));

  // 4) 장전 스냅샷(premarket): 기준가 = 최신 종가 155,900, 전일 종가 = 직전 일봉 157,520 → -1,620원 -1.03%
  db.exec(`UPDATE latest_quote SET price_krw=155900, krx_price=155900, quote_time='2026-12-23T08:30:00+09:00', source='premarket', source_label='KRX 전일 종가 (장전 기준)' WHERE id=1`);
  d = await getD();
  p = await getP(u.cookie);
  ok('장전 스냅샷: portfolio prev_close 157,520 · -1,620원 -1.03% (데스크와 일치)', p.j.price.prev_close === 157520 && p.j.price.change_krw === -1620 && p.j.price.change_pct === -1.03 && p.j.price.change_krw === d.j.price.change_krw && p.j.price.change_pct === d.j.price.change_pct, JSON.stringify({ pf: [p.j.price.prev_close, p.j.price.change_krw, p.j.price.change_pct], d: [d.j.price.prev_gold_krw, d.j.price.change_krw, d.j.price.change_pct] }));

  // 5) 상태 변경 POST 응답에도 같은 등락 필드 — 실시간 OPEN 155,240 vs 전일 종가 155,900 → -660원 -0.42%
  const chart = (v) => ({ chart: { result: [{ meta: { regularMarketPrice: v } }] } });
  const liveFetch = (naverObj) => async (url) => {
    if (String(url).includes('api.stock.naver.com/marketindex/metals/M04020000')) return new Response(JSON.stringify(naverObj), { status: 200 });
    if (String(url).includes('GC%3DF')) return new Response(JSON.stringify(chart(3618.1)), { status: 200 });
    if (String(url).includes('KRW%3DX')) return new Response(JSON.stringify(chart(1336.83)), { status: 200 });
    return new Response('nope', { status: 404 });
  };
  const naverOpen = { closePrice: '155,240', marketStatus: 'OPEN', localTradedAt: '2026-12-23T13:38:50+09:00', fluctuations: '-660', fluctuationsRatio: '-0.42' };
  let r = await jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { body: { action: 'reset_daily' }, cookie: u.cookie }), fetchImpl: liveFetch(naverOpen) }));
  ok('POST reset_daily 응답 price.prev_close 155,900 · change_krw -660 · change_pct -0.42', r.status === 200 && r.j.price.ref === 155240 && r.j.price.prev_close === 155900 && r.j.price.change_krw === -660 && r.j.price.change_pct === -0.42, JSON.stringify({ ref: r.j.price.ref, prev: r.j.price.prev_close, chg: r.j.price.change_krw, pct: r.j.price.change_pct }));

  // 6) 장마감(CLOSE) 실시간 시세도 당일 시세(intraday)로 취급 → 전일 종가 155,900 기준 ▼ 150원 -0.10%
  const naverClose = { closePrice: '155,750', marketStatus: 'CLOSE', localTradedAt: '2026-12-23T15:19:56+09:00', fluctuations: '-150', fluctuationsRatio: '-0.10' };
  r = await jsonOf(await portfolio.onRequestPost({ env, request: req('/api/portfolio', { body: { action: 'set_free_fill', value: true }, cookie: u.cookie }), fetchImpl: liveFetch(naverClose) }));
  ok('POST 장마감(CLOSE) 응답: price.ref 155,750 · source_kind intraday · prev_close 155,900 · -150원 -0.10%', r.status === 200 && r.j.price.ref === 155750 && r.j.price.source_kind === 'intraday' && r.j.price.prev_close === 155900 && r.j.price.change_krw === -150 && r.j.price.change_pct === -0.1, JSON.stringify({ ref: r.j.price.ref, kind: r.j.price.source_kind, prev: r.j.price.prev_close, chg: r.j.price.change_krw, pct: r.j.price.change_pct }));

  // 7) /api/quote buildQuote — 네이버 전일 대비(fluctuations)로 prev_close·change_krw·change_pct 제공
  const quote = await import('../functions/api/quote.js');
  const qClose = await quote.buildQuote(liveFetch(naverClose));
  ok('/api/quote CLOSE 155,750: prev_close 155,900 · change_krw -150 · change_pct -0.1', qClose.price === 155750 && qClose.prev_close === 155900 && qClose.change_krw === -150 && qClose.change_pct === -0.1 && qClose.krx_status === 'CLOSE', JSON.stringify({ p: qClose.price, prev: qClose.prev_close, c: qClose.change_krw, pct: qClose.change_pct }));
  const qNoChg = await quote.buildQuote(liveFetch({ closePrice: '155,900', marketStatus: 'OPEN', localTradedAt: '2026-12-23T09:30:00+09:00' }));
  ok('/api/quote 전일 대비 없음 → prev_close·change_krw·change_pct null (필드 존재)', qNoChg.price === 155900 && 'prev_close' in qNoChg && qNoChg.prev_close === null && qNoChg.change_krw === null && qNoChg.change_pct === null, JSON.stringify({ prev: qNoChg.prev_close, c: qNoChg.change_krw }));
  const qFallback = await quote.buildQuote(async (url) => {
    if (String(url).includes('api.stock.naver.com')) return new Response('down', { status: 503 });
    if (String(url).includes('GC%3DF')) return new Response(JSON.stringify(chart(3618.1)), { status: 200 });
    if (String(url).includes('KRW%3DX')) return new Response(JSON.stringify(chart(1336.83)), { status: 200 });
    return new Response('nope', { status: 404 });
  });
  ok('/api/quote 이론가 폴백 → prev_close·change_krw·change_pct null', qFallback.is_fallback === true && qFallback.prev_close === null && qFallback.change_krw === null && qFallback.change_pct === null, JSON.stringify({ prev: qFallback.prev_close }));

  // 8) 프론트·스타일 정적 검사 — 주문 기준가 스트립(비로그인·로그인)에 등락 표시 · 데스크 색 체계
  const appSrc = readFileSync(join(root, 'public/app.js'), 'utf8');
  const cssSrc = readFileSync(join(root, 'public/styles.css'), 'utf8');
  ok('app.js: pfChangeHTML 이 게이트·로그인 주문 기준가 스트립 양쪽에 삽입', appSrc.includes('function pfChangeHTML(p)') && (appSrc.match(/\$\{pfChangeHTML\(data\.price\)\}/g) || []).length === 2 && appSrc.includes('전일 종가 대비'), 'pfChangeHTML usage');
  ok('app.js: 실시간 시세 병합 시 등락 재계산(데스크와 같은 규칙)', appSrc.includes('data.price.change_krw = ref - livePrevBase;') && appSrc.includes('data.price.change_pct = Math.round((ref / livePrevBase - 1) * 10000) / 100;'));
  ok('styles.css: .pf-change-row 라이트(--up-ink·--down-ink)·다크(--up·--down) 색 지정', cssSrc.includes('.pf-change-row {') && cssSrc.includes('.pf-change-row .up { color: var(--up-ink) !important; }') && cssSrc.includes('.pf-change-row .down { color: var(--down-ink) !important; }') && cssSrc.includes('[data-theme="dark"] .pf-change-row .up { color: var(--up) !important; }') && cssSrc.includes('[data-theme="dark"] .pf-change-row .down { color: var(--down) !important; }'), 'pf-change css');
}

// ---------------------------------------------------------------------------
section('버전 · health');
{
  const health = await import('../functions/api/health.js');
  const h = await jsonOf(await health.onRequestGet({ env: {} }));
  ok('/api/health version 2.4.0', h.status === 200 && h.j.version === '2.4.0', JSON.stringify(h.j));
  const idxHtml = readFileSync(join(root, 'public/index.html'), 'utf8');
  ok('index.html 푸터·정적 자산 ?v=2.4.0', idxHtml.includes('GOLD SIGNAL DESK v2.4.0') && idxHtml.includes('/app.js?v=2.4.0') && idxHtml.includes('/styles.css?v=2.4.0') && !idxHtml.includes('?v=2.3.0') && !idxHtml.includes('GOLD SIGNAL DESK v2.3.0'), 'footer/version mismatch');
}

// ---------------------------------------------------------------------------
section('v2.2.5 목표가 익절 카드 리디자인 — 2단 균형·스위치·순수익 요약 정적 검사');
{
  const appSrc = readFileSync(join(root, 'public/app.js'), 'utf8');
  const cssSrc = readFileSync(join(root, 'public/styles.css'), 'utf8');
  ok('app.js: 헤더 스위치(role=switch·aria-checked)·2단 레이아웃·실시간 순수익(09:40 감지 → 15:10 익절)', appSrc.includes('function morningTpHtml(mtp, user)') && appSrc.includes('role="switch" aria-checked=') && appSrc.includes('class="tp-layout"') && appSrc.includes('id="mtp-net"') && appSrc.includes('09:40 감지 → 15:10 익절') && appSrc.includes("chk.setAttribute('aria-checked', String(chk.checked))") && appSrc.includes("form.classList.toggle('is-off', !chk.checked)"), 'v2.2.5 markup');
  ok('styles.css: .tp-layout 2단(1.35fr·minmax(280px,1fr)·gap 20px)·스위치·OFF opacity·모바일 ≤768 1단', cssSrc.includes('.tp-layout { display: grid; grid-template-columns: minmax(0, 1.35fr) minmax(280px, 1fr); gap: 20px;') && cssSrc.includes('.tp-switch input:checked + .tp-switch-track { background: var(--ok); }') && cssSrc.includes('.tp-form.is-off .tp-settings, .tp-form.is-off .tp-summary-body { opacity: 0.5; }') && cssSrc.includes('@media (max-width: 768px) {') && cssSrc.includes('.tp-summary {'), 'v2.2.5 css');
}

// ---------------------------------------------------------------------------
section('v2.2.6 백테스트 재개 커스텀 드롭다운 — 네이티브 select 제거·접근성·테마 정적 검사');
{
  const appSrc = readFileSync(join(root, 'public/app.js'), 'utf8');
  const cssSrc = readFileSync(join(root, 'public/styles.css'), 'utf8');
  ok('app.js: 네이티브 <select>·<option> 0건', !appSrc.includes('<select') && !appSrc.includes('<option'), 'native select remains');
  ok('app.js: 커스텀 드롭다운 마크업(aria-haspopup=listbox·aria-expanded·role=listbox·role=option·aria-selected)', appSrc.includes('function btResumeSelectHTML(current, opts = BT_RESUME_OPTS)') && appSrc.includes('aria-haspopup="listbox" aria-expanded="false" aria-controls="bt-resume-menu"') && appSrc.includes('role="listbox" aria-labelledby="bt-resume-label"') && appSrc.includes('role="option" data-value="${v}" aria-selected="${sel}"'), 'v2.2.6 markup');
  ok('app.js: 기존 4개 옵션 값·라벨 유지(resumeOpts → BT_RESUME_OPTS 재사용)', appSrc.includes("const BT_RESUME_OPTS = [[0, '재개 안 함 (기간 끝까지 정지)'], [5, '5거래일 냉각 후 재개'], [10, '10거래일 냉각 후 재개 (기본)'], [20, '20거래일 냉각 후 재개']];") && appSrc.includes('const resumeOpts = BT_RESUME_OPTS;'), 'resumeOpts reuse');
  ok('app.js: 문서 리스너 1회 등록(btSelectDocBound)·Escape/바깥 클릭 닫기·키보드(ArrowUp/ArrowDown/Enter/Space/Escape)', appSrc.includes('function bindBtSelectGlobal()') && appSrc.includes('if (btSelectDocBound) return;') && appSrc.includes("document.addEventListener('pointerdown', closeIfOutside, true);") && appSrc.includes("if (ev.key !== 'Escape') return;") && appSrc.includes("k === 'ArrowDown' || k === 'ArrowUp' || k === 'Enter' || k === ' ' || k === 'Spacebar'") && appSrc.includes("k === 'Enter' || k === ' ' || k === 'Spacebar'"), 'v2.2.6 behavior');
  ok('app.js: 옵션 선택 → 라벨/선택 상태 갱신·닫기·recompute, 기본값으로 → updateBtResumeSelect 동기화', appSrc.includes('function updateBtResumeSelect(value)') && appSrc.includes('updateBtResumeSelect(v);') && appSrc.includes('state.btParams.pause_resume_days = v;') && appSrc.includes('updateBtResumeSelect(state.btParams.pause_resume_days);'), 'v2.2.6 sync');
  ok('styles.css: .gsd-select 트리거(44px·골드 포커스)·화살표 회전·메뉴(z-index 30)·선택 강조·체크 표시·다크 테마', cssSrc.includes('.gsd-select { position: relative; width: 100%; }') && cssSrc.includes('.gsd-select-trigger {') && cssSrc.includes('min-height: 44px;') && cssSrc.includes('.gsd-select.is-open .gsd-select-arrow { transform: rotate(180deg);') && cssSrc.includes('z-index: 30;') && cssSrc.includes('.gsd-select-option.is-selected { background: var(--gold-soft);') && cssSrc.includes('.gsd-select-option.is-selected .gsd-select-check { visibility: visible; }') && cssSrc.includes('[data-theme="dark"] .gsd-select-menu { border-color: var(--line-strong);'), 'v2.2.6 css');
}


// ---------------------------------------------------------------------------
section('v2.3.0 접속 시 소급 보정(Catch-up) · 멱등 잠금 · 시세 기준 · Worker cron');
{
  const { runCatchUp, isTradingDate, tradingDatesBetween, fetchNaverClose } = await import('../functions/_lib/catchup.js');
  const worker = await import('../workers/cron/src/index.js');

  function makeCatchupEnv() {
    const { env, db } = makeEnv();
    db.exec(`INSERT OR REPLACE INTO daily_prices (trade_date, gold_usd, usdkrw, gold_krw, gold_krw_krx, gold_krw_theory, premium_pct, price_source, is_trading_day, updated_at) VALUES
      ('2026-12-23', 3600, 1338, 155750, 155750, 155700, 0.03, 'krx', 1, '2026-12-23T15:45:00+09:00'),
      ('2026-12-24', 3600, 1338, 157540, 157540, 157500, 0.03, 'krx', 1, '2026-12-24T15:45:00+09:00'),
      ('2026-12-28', 3600, 1338, 155770, 155770, 155700, 0.04, 'krx', 1, '2026-12-28T15:45:00+09:00'),
      ('2026-12-29', 3600, 1338, 155380, 155380, 155300, 0.05, 'krx', 1, '2026-12-29T15:45:00+09:00')`);
    db.exec(`INSERT INTO forward_predictions (predict_date, generated_at, price_basis, price_basis_source, composite_score, quant_score, news_score, signal, signal_label, expected_move_pct, expected_signed_pct, expected_low_pct, expected_high_pct, fee_edge_pct, friction_pct, passes_fee, passes_friction, confidence, vol20_pct, reason1, reason2, reason3) VALUES
      ('2026-12-28','2026-12-28T11:58:51+09:00',157540,'krx',-3.4756,-2.88,-4.59,'hold','관망',0.09,-0.09,-1.2,1.0,0,0,0,0,3.5,1.387,'r1','r2','r3'),
      ('2026-12-29','2026-12-29T13:44:38+09:00',155770,'krx',-21.6147,-29.19,-7.54,'sell','매도',0.46,-0.46,-1.6,0.7,0.02,0.54,1,0,21.6,1.2024,'r1','r2','r3'),
      ('2026-12-30','2026-12-30T12:35:01+09:00',155380,'krx',-18.5742,-24.04,-8.42,'sell','매도',0.4,-0.4,-1.5,0.7,0,0.54,0,0,18.6,1.1979,'r1','r2','r3')`);
    db.exec(`INSERT INTO forward_open_checks (trade_date, checked_at, price_basis, check_price, gap_pct, threshold_pct, status, note) VALUES
      ('2026-12-29','2026-12-29T16:40:24+09:00',155770,155380,-0.2504,1.5,'normal','test'),
      ('2026-12-30','2026-12-30T16:17:15+09:00',155380,153790,-1.0233,1.5,'normal','test')`);
    db.exec(`INSERT INTO pipeline_runs (job, trade_date, run_at, status, summary, trigger) VALUES ('trade','2026-12-29','2026-12-29T23:55:36+09:00','ok','{}','cron')`);
    return { env, db };
  }
  const downFetch = async (url) => {
    const u = String(url && url.url ? url.url : url);
    if (u.includes('/prices?')) {
      return new Response(JSON.stringify([{ localTradedAt: '2026-12-30T00:00:00+09:00', closePrice: '153,790' }]), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response('down', { status: 503 });
  };

  // ---- 거래일 계산
  ok('isTradingDate: 12-25 크리스마스·주말 false / 12-30 true', isTradingDate('2026-12-25') === false && isTradingDate('2026-12-26') === false && isTradingDate('2026-12-30') === true);
  ok('tradingDatesBetween(12-22..12-30) = 22,23,24,28,29,30 (휴장·주말 제외)', JSON.stringify(tradingDatesBetween('2026-12-22', '2026-12-30')) === JSON.stringify(['2026-12-22', '2026-12-23', '2026-12-24', '2026-12-28', '2026-12-29', '2026-12-30']));
  const nv = await fetchNaverClose(downFetch, '2026-12-30');
  ok('fetchNaverClose: 네이버 이력에서 해당일 종가 파싱(153,790)', nv === 153790, String(nv));

  // ---- 1) 장외 접속(22:40 KST): 지난 거래일 종가로 소급 보정
  const { env, db } = makeCatchupEnv();
  const nowLate = new Date('2026-12-30T22:40:00+09:00');
  const c1 = await runCatchUp(env, { now: nowLate, fetchImpl: downFetch });
  const ranKeys = c1.ran.map((x) => `${x.date}:${x.job}`);
  ok('1차 보정: 12-28 개장체크·체결·정산 / 12-29 정산 / 12-30 체결·정산 6건', JSON.stringify(ranKeys) === JSON.stringify(['2026-12-28:open_check', '2026-12-28:trade', '2026-12-28:settle', '2026-12-29:settle', '2026-12-30:trade', '2026-12-30:settle']), JSON.stringify(ranKeys));
  ok('장전 예측 없던 12-22·23·24 는 missed_premarket — 예측·거래를 지어내지 않음', JSON.stringify(c1.missed_premarket) === JSON.stringify(['2026-12-22', '2026-12-23', '2026-12-24']) && db.prepare("SELECT COUNT(*) n FROM forward_predictions WHERE predict_date IN ('2026-12-22','2026-12-23','2026-12-24')").get().n === 0 && db.prepare("SELECT COUNT(*) n FROM forward_trades WHERE trade_date IN ('2026-12-22','2026-12-23','2026-12-24','2026-12-29','2026-12-30')").get().n === 0, JSON.stringify(c1.missed_premarket));
  const tr28List = db.prepare("SELECT strategy_id, side, timing, trade_date FROM forward_trades").all();
  ok('거래는 조건을 충족한 기준선 buy_hold 12-28 첫 매수 1건뿐(테스트 계좌 0g 시작) · timing catchup', tr28List.length === 1 && tr28List[0].strategy_id === 'buy_hold' && tr28List[0].side === 'buy' && tr28List[0].timing === 'catchup' && tr28List[0].trade_date === '2026-12-28', JSON.stringify(tr28List));
  ok('휴장일 12-25 는 어떤 파이프라인 기록도 만들지 않음', db.prepare("SELECT COUNT(*) n FROM pipeline_runs WHERE trade_date = '2026-12-25'").get().n === 0);

  const oc28 = db.prepare("SELECT * FROM forward_open_checks WHERE trade_date = '2026-12-28'").get();
  ok('12-28 개장체크 소급: 그날 종가 155,770 vs 기준 157,540 → -1.12% normal · note 소급 보정', oc28 && oc28.check_price === 155770 && oc28.status === 'normal' && Math.abs(oc28.gap_pct - (-1.1235)) < 0.001 && String(oc28.note).includes('소급 보정'), JSON.stringify(oc28));
  const tr28 = db.prepare("SELECT * FROM pipeline_runs WHERE job='trade' AND trade_date='2026-12-28' AND status='ok'").get();
  const tr28s = JSON.parse(tr28.summary);
  ok('12-28 체결 소급: ref 155,770 · timing catchup · source daily_prices · buy_hold 첫 매수만(신호 -3.48 → 자동매매 봇 3종 매수 없음)', tr28 && tr28.trigger === 'catchup' && tr28s.ref_price === 155770 && tr28s.timing === 'catchup' && tr28s.price_source === 'daily_prices' && tr28s.actions.length === 1 && tr28s.actions[0].strategy === 'buy_hold', JSON.stringify(tr28s).slice(0, 300));
  const p28 = db.prepare("SELECT evaluated_at, actual_close, actual_return_pct, hit FROM forward_predictions WHERE predict_date='2026-12-28'").get();
  ok('12-28 예측 평가: 종가 155,770 · -1.12% · hold 적중 아님(hit 0)', p28 && p28.evaluated_at && p28.actual_close === 155770 && p28.hit === 0);
  const p29 = db.prepare("SELECT evaluated_at, actual_close, actual_return_pct, hit FROM forward_predictions WHERE predict_date='2026-12-29'").get();
  ok('12-29 예측 평가: 종가 155,380 · -0.25% · sell 하락 적중(hit 1) — 다음날 지연 정산으로 미평가였던 것 보정', p29 && p29.evaluated_at && p29.actual_close === 155380 && p29.hit === 1, JSON.stringify(p29));
  const p30 = db.prepare("SELECT evaluated_at, actual_close, actual_return_pct, hit FROM forward_predictions WHERE predict_date='2026-12-30'").get();
  ok('12-30 예측 평가: 종가 153,790(네이버 이력) · -1.02% · sell 적중(hit 1)', p30 && p30.evaluated_at && p30.actual_close === 153790 && p30.hit === 1, JSON.stringify(p30));
  const tr30 = JSON.parse(db.prepare("SELECT summary FROM pipeline_runs WHERE job='trade' AND trade_date='2026-12-30' AND status='ok'").get().summary);
  ok('12-30 체결 소급: 종가를 daily_prices 에 없어 네이버 이력(153,790)에서 가져옴', tr30.ref_price === 153790 && tr30.price_source === 'naver_krx_history' && tr30.timing === 'catchup', JSON.stringify(tr30).slice(0, 200));
  const snaps = db.prepare("SELECT trade_date, COUNT(*) n, MIN(price_krw) px FROM forward_daily_snapshots GROUP BY trade_date ORDER BY trade_date").all();
  ok('스냅샷: 12-28(155,770)·12-29(155,380)·12-30(153,790) 각 4봇', snaps.length === 3 && snaps.every((x) => x.n === 4) && snaps[0].px === 155770 && snaps[1].px === 155380 && snaps[2].px === 153790, JSON.stringify(snaps));
  const trg = db.prepare("SELECT COUNT(*) n FROM pipeline_runs WHERE trigger='catchup' AND status='ok'").get().n;
  ok('pipeline_runs trigger=catchup ok 6건 기록', trg === 6, String(trg));

  // ---- 2) 멱등: 같은 날 다시 접속해도 아무것도 다시 실행하지 않음
  const beforeRuns = db.prepare("SELECT COUNT(*) n FROM pipeline_runs").get().n;
  const c2 = await runCatchUp(env, { now: new Date('2026-12-30T22:45:00+09:00'), fetchImpl: downFetch });
  ok('재접속 멱등: ran 0건 · pipeline_runs 수 불변', c2.ran.length === 0 && db.prepare("SELECT COUNT(*) n FROM pipeline_runs").get().n === beforeRuns, JSON.stringify(c2.ran));

  // ---- 3) 장중 접속(15:20 KST): 오늘 단계는 지금 실시간 KRX 시세로 (intraday), 정산(15:45)은 아직 안 함
  {
    const { env: e2, db: d2 } = makeEnv();
    d2.exec(`INSERT INTO forward_predictions (predict_date, generated_at, price_basis, price_basis_source, composite_score, quant_score, news_score, signal, signal_label, expected_move_pct, expected_signed_pct, expected_low_pct, expected_high_pct, fee_edge_pct, friction_pct, passes_fee, passes_friction, confidence, vol20_pct, reason1, reason2, reason3) VALUES
      ('2026-12-30','2026-12-30T08:24:00+09:00',155380,'krx',-18.5742,-24.04,-8.42,'sell','매도',0.4,-0.4,-1.5,0.7,0,0.54,0,0,18.6,1.1979,'r1','r2','r3')`);
    const liveFetch = async (url) => {
      const u = String(url && url.url ? url.url : url);
      if (u === 'https://api.stock.naver.com/marketindex/metals/M04020000') {
        return new Response(JSON.stringify({ closePrice: '153,800', marketStatus: 'OPEN', localTradedAt: '2026-12-30T15:20:00+09:00', fluctuations: '-1,580' }), { status: 200 });
      }
      if (u.includes('query1.finance.yahoo.com')) {
        const px = u.includes('GC%3DF') ? 3600 : 1340;
        return new Response(JSON.stringify({ chart: { result: [{ meta: { regularMarketPrice: px } }] } }), { status: 200 });
      }
      return new Response('down', { status: 503 });
    };
    const c3 = await runCatchUp(e2, { now: new Date('2026-12-30T15:20:00+09:00'), fetchImpl: liveFetch });
    const keys3 = c3.ran.map((x) => `${x.date}:${x.job}:${x.source || ''}`);
    ok('장중: 12-30 개장체크·체결만 실행(정산은 15:45 전이라 대기) · krx_live', JSON.stringify(keys3) === JSON.stringify(['2026-12-30:open_check:krx_live', '2026-12-30:trade:krx_live']), JSON.stringify(keys3));
    const t3 = JSON.parse(d2.prepare("SELECT summary FROM pipeline_runs WHERE job='trade' AND trade_date='2026-12-30'").get().summary);
    ok('장중 체결: timing intraday · ref 153,800 · buy_hold 기준선만 매수(매도 신호 -18.6 → 자동매매 봇 3종 0건)', t3.timing === 'intraday' && t3.ref_price === 153800 && t3.actions.length === 1 && t3.actions[0].strategy === 'buy_hold', JSON.stringify(t3).slice(0, 200));
    ok('장중: 12-30 스냅샷은 아직 없음(정산 대기)', d2.prepare("SELECT COUNT(*) n FROM forward_daily_snapshots WHERE trade_date='2026-12-30'").get().n === 0);
  }

  // ---- 4) 잠금 경합: 다른 실행이 trade 를 잡고 있으면 그 날 trade·settle 를 건너뛴다
  {
    const { env: e4, db: d4 } = makeCatchupEnv();
    const nowMs = new Date('2026-12-30T22:40:00+09:00').getTime();
    d4.prepare('INSERT INTO pipeline_claims (job, trade_date, claimed_at, trigger) VALUES (?, ?, ?, ?)')
      .run('trade', '2026-12-28', '2026-12-30T22:39:00+09:00|cron|abc123', 'cron');
    const c4 = await runCatchUp(e4, { now: new Date(nowMs), fetchImpl: downFetch });
    const keys4 = c4.ran.map((x) => `${x.date}:${x.job}`);
    ok('잠금 경합: 12-28 trade·settle 보류, 나머지(12-28 open_check, 12-29 settle, 12-30 trade·settle) 진행', !keys4.includes('2026-12-28:trade') && !keys4.includes('2026-12-28:settle') && keys4.includes('2026-12-28:open_check') && keys4.includes('2026-12-29:settle') && keys4.includes('2026-12-30:settle'), JSON.stringify(keys4));
    ok('잠금 경합: 12-28 trade ok 행 없음 · 스냅샷 없음', d4.prepare("SELECT COUNT(*) n FROM pipeline_runs WHERE job='trade' AND trade_date='2026-12-28' AND status='ok'").get().n === 0 && d4.prepare("SELECT COUNT(*) n FROM forward_daily_snapshots WHERE trade_date='2026-12-28'").get().n === 0);
  }

  // ---- 5) 접속 API 응답에 소급 보정 정보가 붙는다 (dashboard · forward)
  {
    const { env: e5, db: d5 } = makeCatchupEnv();
    d5.exec("INSERT INTO latest_quote (id, price_krw, gold_usd, usdkrw, quote_time, source, source_label, fetched_at, updated_at) VALUES (1, 153790, 3600, 1338, '2026-12-30T15:30:00+09:00', 'close_snapshot', 'KRX 장마감 종가 스냅샷', '2026-12-30T15:45:00+09:00', '2026-12-30T15:45:00+09:00')");
    globalThis.fetch = downFetch;
    const dres = await jsonOf(await dashboard.onRequestGet({ env: e5, request: req('/api/dashboard', { method: 'GET' }) }));
    ok('GET /api/dashboard 200 · version 2.4.0 · catchup 필드 존재', dres.status === 200 && dres.j.version === '2.4.0' && dres.j.catchup && Array.isArray(dres.j.catchup.ran), JSON.stringify(dres.j && dres.j.catchup).slice(0, 200));
    ok('GET /api/dashboard 응답에 step_triggers · catchup_recent 포함', dres.j.forward && dres.j.forward.today && typeof dres.j.forward.today.step_triggers === 'object' && Array.isArray(dres.j.catchup_recent) && dres.j.catchup_recent.length > 0, JSON.stringify(dres.j.forward && dres.j.forward.today && dres.j.forward.today.step_triggers));
    const fres = await jsonOf(await forward.onRequestGet({ env: e5, request: req('/api/forward', { method: 'GET' }) }));
    ok('GET /api/forward 200 · catchup · catchup_recent · today.step_triggers', fres.status === 200 && fres.j.catchup && Array.isArray(fres.j.catchup_recent) && typeof fres.j.today.step_triggers === 'object', JSON.stringify(fres.j && fres.j.catchup_recent).slice(0, 120));
    const anyCatch = Object.values(fres.j.today.step_triggers).includes('catchup');
    ok('보정 후 오늘 phases: premarket done · open_check done · trade no_trade · settle done', fres.j.today.phases.open_check === 'done' && fres.j.today.phases.trade === 'no_trade' && fres.j.today.phases.settle === 'done' && anyCatch === true, JSON.stringify(fres.j.today.phases));
    globalThis.fetch = async () => new Response('down', { status: 503 });
  }

  // ---- 6) Cloudflare Worker Cron Trigger → GitHub workflow_dispatch
  ok('worker: cron → job 매핑 4종 (요일 이름 목록 · 대소문자 무관)', worker.jobForCron('23 23 * * SUN,MON,TUE,WED,THU') === 'premarket' && worker.jobForCron('40 0 * * MON,TUE,WED,THU,FRI') === 'open_check' && worker.jobForCron('8 6 * * mon,tue,wed,thu,fri') === 'trade' && worker.jobForCron('43 6 * * MON,TUE,WED,THU,FRI') === 'settle' && worker.jobForCron('0 0 * * *') === null);
  ok('worker: kstDateAt(23:23 UTC) = 다음 날 KST / 00:40 UTC = 같은 날 KST', worker.kstDateAt(Date.UTC(2026, 11, 29, 23, 23)) === '2026-12-30' && worker.kstDateAt(Date.UTC(2026, 11, 30, 0, 40)) === '2026-12-30');
  {
    const { env: e6, db: d6 } = makeEnv();
    const calls = [];
    const mockFetch = async (url, init) => { calls.push({ url, init }); return new Response(null, { status: 204 }); };
    const origFetch = globalThis.fetch;
    globalThis.fetch = mockFetch;
    await worker.default.scheduled({ cron: '8 6 * * MON,TUE,WED,THU,FRI', scheduledTime: Date.UTC(2026, 11, 30, 6, 8) }, { ...e6, GITHUB_TOKEN: 'test-token' }, null);
    globalThis.fetch = origFetch;
    const body = JSON.parse(calls[0].init.body);
    ok('worker scheduled: GitHub dispatch URL·ref main·inputs(job=trade,date=2026-12-30,trigger=worker)', calls.length === 1 && calls[0].url === 'https://api.github.com/repos/devsunset/gold-signal-desk/actions/workflows/daily-gold-pipeline.yml/dispatches' && body.ref === 'main' && body.inputs.job === 'trade' && body.inputs.date === '2026-12-30' && body.inputs.trigger === 'worker', JSON.stringify(body));
    const logRow = d6.prepare("SELECT * FROM pipeline_runs WHERE job='dispatch'").get();
    ok('worker scheduled: D1 pipeline_runs(job=dispatch, trigger=worker, status=ok) 기록', logRow && logRow.trigger === 'worker' && logRow.status === 'ok' && JSON.parse(logRow.summary).target_job === 'trade', JSON.stringify(logRow));
    // 실패 시 재시도 2회 · error 기록
    let failCalls = 0;
    globalThis.fetch = async () => { failCalls += 1; return new Response('bad', { status: 500 }); };
    await worker.default.scheduled({ cron: '43 6 * * MON,TUE,WED,THU,FRI', scheduledTime: Date.UTC(2026, 11, 30, 6, 43) }, { ...e6, GITHUB_TOKEN: 'test-token' }, null);
    globalThis.fetch = origFetch;
    const errRow = d6.prepare("SELECT * FROM pipeline_runs WHERE job='dispatch' AND status='error'").get();
    ok('worker scheduled 실패: 2회 재시도 후 error 기록(http 500)', failCalls === 2 && errRow && JSON.parse(errRow.summary).http_status === 500, JSON.stringify(errRow));
    // HTTP health · ping 만 허용
    const hres = await jsonOf(await worker.default.fetch(new Request('https://x.workers.dev/'), { ...e6, GITHUB_TOKEN: 't' }));
    ok('worker GET / : health JSON(ok, crons 4개)', hres.status === 200 && hres.j.ok === true && hres.j.crons.length === 4);
    const bad = await jsonOf(await worker.default.fetch(new Request('https://x.workers.dev/?job=trade'), { ...e6, GITHUB_TOKEN: 't' }));
    ok('worker GET /?job=trade : 400 거부(HTTP 로는 ping 만)', bad.status === 400 && bad.j.ok === false);
    globalThis.fetch = async () => new Response(null, { status: 204 });
    const ping = await jsonOf(await worker.default.fetch(new Request('https://x.workers.dev/?job=ping&date=2026-12-30'), { ...e6, GITHUB_TOKEN: 't' }));
    globalThis.fetch = async () => new Response('down', { status: 503 });
    ok('worker GET /?job=ping : dispatch 성공 시 200', ping.status === 200 && ping.j.ok === true);
  }

  // ---- 7) UI 정적 검사: 소급 보정 표기
  const appSrc = readFileSync(join(root, 'public/app.js'), 'utf8');
  ok('app.js: timingLabel(catchup → 소급 보정 · delayed → 지연 체결) · 타임라인 단계 detail 소급 보정 표시', appSrc.includes("if (timing === 'catchup') return '소급 보정';") && appSrc.includes("if (trig[k] === 'catchup' && detail[k]) detail[k] = `${detail[k]} · 소급 보정`;") && appSrc.includes("if (trig[k] === 'catchup' && details[k]) details[k] = `${details[k]} · 소급 보정`;"), 'v2.3.0 ui');
  ok('app.js: todayObj 가 step_triggers 전달(데스크·자동매매 공통)', appSrc.includes('step_triggers: f.today.step_triggers || {}') && appSrc.includes('step_triggers: d.today.step_triggers || {}'));
}

// ---------------------------------------------------------------------------
section('v2.4.0 사용자별 실제 자동매매 계좌 — 소급 보정 처리·멱등·격리·성향별 매수·목표 익절·매수 기준');
{
  const { runCatchUp } = await import('../functions/_lib/catchup.js');
  const dom = await import('../functions/_lib/domain.js');
  const ua = await import('../functions/_lib/user_auto.js');
  const eng = await import('../public/engine.js');
  const downFetch = async () => new Response('down', { status: 503 });

  async function regSeed(env, username, seed, displayName = username) {
    const res = await register.onRequestPost({ env, request: req('/api/auth/register', { body: { username, password: 'pass1234', display_name: displayName, initial_seed: seed } }) });
    const j = await res.json().catch(() => null);
    const sc = res.headers.get('Set-Cookie') || '';
    return { status: res.status, j, cookie: sc.split(';')[0], user: j && j.user };
  }
  const getFwd = async (env, cookie) => jsonOf(await forward.onRequestGet({ env, request: req('/api/forward', { method: 'GET', cookie }) }));
  const getRisk = async (env, cookie) => jsonOf(await risk.onRequestGet({ env, request: req('/api/risk', { method: 'GET', cookie }) }));
  const postRisk = async (env, body, cookie) => jsonOf(await risk.onRequestPost({ env, request: req('/api/risk', { body, cookie }) }));
  const userTrades = (db, uid, date = null) => (date
    ? db.prepare('SELECT * FROM user_auto_trades WHERE user_id = ? AND trade_date = ? ORDER BY id').all(uid, date)
    : db.prepare('SELECT * FROM user_auto_trades WHERE user_id = ? ORDER BY id').all(uid));

  // ---- 1) 성향별 임계값 (엔진 decideAction · domain 상수)
  {
    const risk = { paused: false, blocked_buy: false, defensive: false, fee_brake: false, liquidate: false, cooldown_active: false };
    const rules = eng.mergeRiskRules();
    const mk = () => eng.newAccount(10000000);
    const buyAi = (profile, score) => eng.decideAction('ai_signal', mk(), { score, expected_move_pct: 1, price: 150000 }, dom.riskProfileParams(profile), rules, risk);
    ok('성향 상수: RISK_PROFILES conservative/balanced/aggressive · 기본 balanced · 임계값(보수 35/균형 30/적극 15)', JSON.stringify(dom.RISK_PROFILES) === JSON.stringify(['conservative', 'balanced', 'aggressive']) && dom.DEFAULT_RISK_PROFILE === 'balanced' && dom.RISK_PROFILE_THRESHOLDS.conservative.ai_buy_score === 35 && dom.RISK_PROFILE_THRESHOLDS.balanced.ai_buy_score === 30 && dom.RISK_PROFILE_THRESHOLDS.aggressive.ai_buy_score === 15, JSON.stringify(dom.RISK_PROFILE_THRESHOLDS));
    ok('ai_signal 매수 경계: 균형 30.1 매수·30.0 안 함 / 보수 35.1 매수·35.0 안 함 / 적극 15.1 매수·15.0 안 함', !!buyAi('balanced', 30.1) && buyAi('balanced', 30.0) === null && !!buyAi('conservative', 35.1) && buyAi('conservative', 35.0) === null && !!buyAi('aggressive', 15.1) && buyAi('aggressive', 15.0) === null);
    const buyFg = (profile, score, em) => eng.decideAction('fee_guard', mk(), { score, expected_move_pct: em, price: 150000 }, dom.riskProfileParams(profile), rules, risk);
    ok('fee_guard 경계: 균형 +30 & 기대변동 1.34% / 보수 +35 & 1.44% / 적극 +25 & 1.44%', !!buyFg('balanced', 30, 1.34) && buyFg('balanced', 30, 1.33) === null && buyFg('balanced', 29.9, 2.0) === null && !!buyFg('conservative', 35, 1.44) && buyFg('conservative', 35, 1.43) === null && !!buyFg('aggressive', 25, 1.44) && buyFg('aggressive', 25, 1.43) === null, JSON.stringify([!!buyFg('balanced', 30, 1.34), !!buyFg('balanced', 30, 1.33)]));
    const buyDca = (profile, score, dayRet, sma20) => eng.decideAction('momentum_dca', mk(), { score, expected_move_pct: 1, price: 150000, day_ret_pct: dayRet, sma20 }, dom.riskProfileParams(profile), rules, risk);
    ok('momentum_dca 경계: 균형 +5 & 눌림 / 보수 +10 & 눌림, +35 모멘텀 / 적극 +0 & +25 모멘텀', !!buyDca('balanced', 5, -1.2, null) && buyDca('balanced', 5, 0, null) === null && !!buyDca('balanced', 35, 0, null) && buyDca('balanced', 34.9, 0, null) === null && !!buyDca('conservative', 10, -1.2, null) && buyDca('conservative', 9.9, -1.2, null) === null && !!buyDca('conservative', 35, 0, null) && buyDca('conservative', 34.9, 0, null) === null && !!buyDca('aggressive', 0, -1.2, null) && !!buyDca('aggressive', 25, 0, null) && buyDca('aggressive', 24.9, 0, null) === null);
    ok('normalizeRiskProfile: 알 수 없는 값 → balanced', dom.normalizeRiskProfile('nope') === 'balanced' && dom.normalizeRiskProfile(null) === 'balanced' && dom.normalizeRiskProfile(' CONSERVATIVE ') === 'conservative');
  }

  // ---- 2) ensureUserAutoAccounts — 첫 운용 거래일 규칙 · 시드 불일치 초기화
  {
    const { env, db } = makeEnv();
    const u1 = await regSeed(env, 'qa_auto_s1', 10000000);
    await ua.ensureUserAutoAccounts(env, u1.user, new Date('2026-12-30T15:31:00+09:00'));
    let st = db.prepare('SELECT * FROM user_auto_settings WHERE user_id = ?').get(u1.user.id);
    let accts = db.prepare('SELECT * FROM user_auto_accounts WHERE user_id = ? ORDER BY bot_id').all(u1.user.id);
    ok('ensure(12-30 15:31 장후): start_date = 다음 거래일 2027-01-04 (연말휴장·신정·주말 건너뜀) · balanced · 4봇 10,000,000', st.start_date === '2027-01-04' && st.risk_profile === 'balanced' && accts.length === 4 && accts.every((a) => Number(a.initial_capital) === 10000000 && Number(a.cash_krw) === 10000000 && Number(a.grams) === 0 && a.start_date === '2027-01-04' && a.status === 'NORMAL'), JSON.stringify({ st, accts: accts.map((a) => [a.bot_id, a.initial_capital, a.start_date]) }));
    const u2 = await regSeed(env, 'qa_auto_s2', 50000000);
    await ua.ensureUserAutoAccounts(env, u2.user, new Date('2026-12-30T10:00:00+09:00'));
    const st2 = db.prepare('SELECT * FROM user_auto_settings WHERE user_id = ?').get(u2.user.id);
    ok('ensure(12-30 10:00 장중): start_date = 오늘 2026-12-30 · 시드 50,000,000', st2.start_date === '2026-12-30' && db.prepare("SELECT initial_capital FROM user_auto_accounts WHERE user_id = ? AND bot_id = 'ai_signal'").get(u2.user.id).initial_capital === 50000000);
    // 시드가 바뀌면(수동매매 set_seed 등) 새 시드·새 시작 거래일로 초기화
    db.prepare('UPDATE user_manual_accounts SET initial_seed = 30000000 WHERE user_id = ?').run(u2.user.id);
    await ua.ensureUserAutoAccounts(env, u2.user, new Date('2026-12-30T11:00:00+09:00'));
    const accts3 = db.prepare('SELECT * FROM user_auto_accounts WHERE user_id = ?').all(u2.user.id);
    ok('시드 불일치(50M→30M) → ensure 가 계좌를 30,000,000 으로 재초기화', accts3.length === 4 && accts3.every((a) => Number(a.initial_capital) === 30000000 && Number(a.cash_krw) === 30000000));
  }

  // ---- 3) 접속 시 소급 보정 — 로그인 사용자 계좌도 같은 거래일에 대해 처리(멱등 · 격리)
  {
    const { env, db } = makeEnv();
    db.exec(`INSERT OR REPLACE INTO daily_prices (trade_date, gold_usd, usdkrw, gold_krw, gold_krw_krx, gold_krw_theory, premium_pct, price_source, is_trading_day, updated_at) VALUES
      ('2026-12-28', 3600, 1338, 155770, 155770, 155700, 0.03, 'krx', 1, '2026-12-28T15:45:00+09:00'),
      ('2026-12-29', 3600, 1338, 155380, 155380, 155300, 0.05, 'krx', 1, '2026-12-29T15:45:00+09:00')`);
    db.exec(`INSERT INTO forward_predictions (predict_date, generated_at, price_basis, price_basis_source, composite_score, quant_score, news_score, signal, signal_label, expected_move_pct, expected_signed_pct, expected_low_pct, expected_high_pct, fee_edge_pct, friction_pct, passes_fee, passes_friction, confidence, vol20_pct, reason1, reason2, reason3) VALUES
      ('2026-12-28','2026-12-28T08:24:00+09:00',155770,'krx',32.0,30.0,35.0,'buy','매수',2.0,2.0,0,0,0,0.55,1,1,50,2.0,'r1','r2','r3'),
      ('2026-12-29','2026-12-29T08:24:00+09:00',155770,'krx',32.0,30.0,35.0,'buy','매수',2.0,2.0,0,0,0,0.55,1,1,50,2.0,'r1','r2','r3')`);
    const A = await regSeed(env, 'qa_auto_a', 10000000);
    const B = await regSeed(env, 'qa_auto_b', 20000000);
    await ua.ensureUserAutoAccounts(env, A.user, new Date('2026-12-28T08:00:00+09:00'));
    await ua.ensureUserAutoAccounts(env, B.user, new Date('2026-12-28T08:00:00+09:00'));
    db.prepare("UPDATE user_auto_settings SET risk_profile = 'conservative' WHERE user_id = ?").run(B.user.id);
    const now = new Date('2026-12-29T22:40:00+09:00');
    const c1 = await runCatchUp(env, { now, fetchImpl: downFetch, userId: A.user.id });
    const ukeys = (c1.user && c1.user.ran || []).map((x) => `${x.date}:${x.job}`);
    ok('사용자 소급 보정: 12-28 체결·정산 · 12-29 체결·정산 4건 (A 로그인)', JSON.stringify(ukeys) === JSON.stringify(['2026-12-28:trade', '2026-12-28:settle', '2026-12-29:trade', '2026-12-29:settle']), JSON.stringify(ukeys));
    const a28 = userTrades(db, A.user.id, '2026-12-28');
    ok('A(균형 · +32): 12-28 buy_hold·ai_signal·fee_guard 매수 3건 · DCA 없음 (스코어 32 < +35, 눌림 없음)', a28.length === 3 && JSON.stringify(a28.map((t) => t.bot_id).sort()) === JSON.stringify(['ai_signal', 'buy_hold', 'fee_guard']) && a28.every((t) => t.side === 'buy' && t.timing === 'catchup' && t.risk_profile === 'balanced' && t.price_source === 'daily_prices'), JSON.stringify(a28.map((t) => [t.bot_id, t.side, t.grams, t.fill_price])));
    const aAi = a28.find((t) => t.bot_id === 'ai_signal');
    ok('A ai_signal 체결 금액 = 엔진 규칙(10,000,000 전량 · 슬리피지 0.05% → 155,850 · 수수료 0.22%)', aAi.ref_price === 155770 && aAi.fill_price === 155850 && aAi.grams === eng.maxBuyGrams(10000000, 155850) && aAi.fee_krw === eng.calcFee(aAi.gross_krw) && aAi.cash_after === 10000000 - aAi.net_krw && aAi.grams === 64, JSON.stringify({ fill: aAi.fill_price, grams: aAi.grams, fee: aAi.fee_krw, cash: aAi.cash_after }));
    const a29 = userTrades(db, A.user.id, '2026-12-29');
    ok('A 12-29 체결 0건 (보유 중 · 매도 신호 아님 · 목표 미달)', a29.length === 0, JSON.stringify(a29));
    // B 는 아직 로그인(소급 보정) 전 — 접속 시 자기 계좌만 처리된다
    ok('B 는 로그인 전까지 자기 소급 보정을 받지 않는다 (A 접속이 B 계좌를 건드리지 않음 — 격리)', userTrades(db, B.user.id).length === 0);
    const nA = userTrades(db, A.user.id).length;
    await runCatchUp(env, { now, fetchImpl: downFetch, userId: B.user.id });
    const bTrades = userTrades(db, B.user.id, '2026-12-28');
    ok('B(보수적 · +32 < +35) 로그인 소급 보정 → 12-28 buy_hold 만 매수 · 관리 봇 3종 0건 · risk_profile conservative', bTrades.length === 1 && bTrades[0].bot_id === 'buy_hold' && bTrades[0].risk_profile === 'conservative' && userTrades(db, B.user.id, '2026-12-29').length === 0, JSON.stringify(bTrades.map((t) => t.bot_id)));
    ok('B 로그인 보정 후에도 A 계좌 체결 수 불변 (격리)', userTrades(db, A.user.id).length === nA && db.prepare('SELECT COUNT(*) AS n FROM user_auto_snapshots WHERE user_id = ?').get(B.user.id).n === 8);
    const snapsA = db.prepare("SELECT bot_id, trade_date, price_krw, equity_krw FROM user_auto_snapshots WHERE user_id = ? ORDER BY trade_date, bot_id").all(A.user.id);
    ok('A 스냅샷 12-28(155,770)·12-29(155,380) × 4봇 = 8행', snapsA.length === 8 && snapsA.filter((s) => s.trade_date === '2026-12-28').length === 4 && snapsA.filter((s) => s.trade_date === '2026-12-29').length === 4 && snapsA.find((s) => s.trade_date === '2026-12-28' && s.bot_id === 'ai_signal').price_krw === 155770, JSON.stringify(snapsA.slice(0, 4)));
    const runsA = db.prepare("SELECT job, trade_date, status, trigger FROM user_auto_runs WHERE user_id = ? ORDER BY trade_date, job").all(A.user.id);
    ok('A user_auto_runs 4건 ok · trigger catchup', runsA.length === 4 && runsA.every((r) => r.status === 'ok' && r.trigger === 'catchup'), JSON.stringify(runsA));
    ok('pipeline_claims 잠금 누수 0 (utrade/usettle 해제)', db.prepare("SELECT COUNT(*) AS n FROM pipeline_claims WHERE job LIKE 'utrade:%' OR job LIKE 'usettle:%'").get().n === 0);
    const fwdCols = db.prepare('PRAGMA table_info(forward_trades)').all().map((c) => c.name);
    const uatCols = db.prepare('PRAGMA table_info(user_auto_trades)').all().map((c) => c.name);
    ok('사용자 체결은 user_auto_trades 에만 (공용 forward_trades 에 user_id 컬럼 없음) · 12-28 벤치마크 4건과 별도로 A 3건·B 1건', !fwdCols.includes('user_id') && uatCols.includes('user_id') && db.prepare("SELECT COUNT(*) AS n FROM forward_trades WHERE trade_date='2026-12-28'").get().n === 4 && userTrades(db, A.user.id).length === 3 && userTrades(db, B.user.id).length === 1, JSON.stringify({ f: db.prepare("SELECT COUNT(*) AS n FROM forward_trades WHERE trade_date='2026-12-28'").get().n, a: userTrades(db, A.user.id).length, b: userTrades(db, B.user.id).length }));

    // 멱등 — 다시 접속해도 사용자 계좌는 추가 체결·정산 0
    const nT = userTrades(db, A.user.id).length, nS = db.prepare('SELECT COUNT(*) AS n FROM user_auto_snapshots WHERE user_id = ?').get(A.user.id).n;
    const c2 = await runCatchUp(env, { now: new Date('2026-12-29T22:45:00+09:00'), fetchImpl: downFetch, userId: A.user.id });
    ok('재접속 멱등: 사용자 ran 0건 · 체결·스냅샷 수 불변', (c2.user ? c2.user.ran.length : 0) === 0 && userTrades(db, A.user.id).length === nT && db.prepare('SELECT COUNT(*) AS n FROM user_auto_snapshots WHERE user_id = ?').get(A.user.id).n === nS, JSON.stringify(c2.user));

    // API 페이로드 — 로그인 사용자는 내 실제 계좌
    const fA = await getFwd(env, A.cookie);
    const acctAi = fA.j.accounts.find((a) => a.strategy_id === 'ai_signal');
    const acctBh = fA.j.accounts.find((a) => a.strategy_id === 'buy_hold');
    ok('GET /api/forward (A): account_scope user · 내 계좌 4봇 실제 금액 · 거래 3건 · 스냅샷 2일', fA.status === 200 && fA.j.account_scope === 'user' && fA.j.accounts.length === 4 && acctAi.grams === aAi.grams && acctAi.cash_krw === aAi.cash_after && acctAi.trade_count === 1 && acctBh.trade_count === 1 && fA.j.trades.length === 3 && fA.j.trades.every((t) => t.strategy_id !== undefined && t.strategy_name && t.timing === 'catchup') && fA.j.equity_series.length === 2 && fA.j.progress.trading_days_completed === 1 && fA.j.progress.day_label === 'D+1' && fA.j.progress.start_date === '2026-12-28', JSON.stringify({ g: acctAi.grams, c: acctAi.cash_krw, t: fA.j.trades.length, eq: fA.j.equity_series.length, p: fA.j.progress }));
    ok('GET /api/forward (A): 거래 이력은 내 계좌(user_auto_trades) — buy_hold·ai_signal·fee_guard 3건', JSON.stringify(fA.j.trades.map((t) => t.strategy_id).sort()) === JSON.stringify(['ai_signal', 'buy_hold', 'fee_guard']) && fA.j.trades.every((t) => t.grams === userTrades(db, A.user.id).find((x) => x.id === t.id).grams));
    ok('GET /api/forward (A): 공용 벤치마크 비교 요약(10M 원값 · 4전략) · 리스크 상태 3봇 내 계좌 기준', fA.j.benchmark && fA.j.benchmark.base_seed === 10000000 && fA.j.benchmark.accounts.length === 4 && fA.j.risk.states.length === 3 && fA.j.risk.states.every((s) => s.equity === fA.j.accounts.find((a) => a.strategy_id === s.strategy_id).equity), JSON.stringify(fA.j.benchmark && fA.j.benchmark.accounts.map((b) => [b.strategy_id, b.equity])));
    const dA = await jsonOf(await dashboard.onRequestGet({ env, request: req('/api/dashboard', { method: 'GET', cookie: A.cookie }) }));
    ok('GET /api/dashboard (A): account_scope user · 봇 보드 = 내 계좌 · 최근 자동매매 = 내 체결 3건', dA.status === 200 && dA.j.account_scope === 'user' && dA.j.bots.length === 4 && dA.j.bots.find((b) => b.strategy_id === 'ai_signal').grams === aAi.grams && dA.j.forward.recent_trades.length === 3 && dA.j.forward.recent_trades.every((t) => t.trade_date === '2026-12-28') && dA.j.risk_summary.bots.length === 3 && dA.j.risk_summary.recent_events.length === 0, JSON.stringify({ bots: dA.j.bots.map((b) => [b.strategy_id, b.grams]), rt: dA.j.forward.recent_trades.length }));
  }

  // ---- 4) 목표 익절률(내 설정) · 아침 급등 신호 · 일시정지 — processUserTrade 직접
  {
    const { env, db } = makeEnv();
    const U1 = await regSeed(env, 'qa_auto_tp1', 10000000);
    const U2 = await regSeed(env, 'qa_auto_tp2', 10000000);
    const U0 = await regSeed(env, 'qa_auto_tp0', 10000000);   // 시작 거래일 가드용 (12-29 시작)
    await ua.ensureUserAutoAccounts(env, U1.user, new Date('2026-12-28T08:00:00+09:00'));
    await ua.ensureUserAutoAccounts(env, U2.user, new Date('2026-12-28T08:00:00+09:00'));
    await ua.ensureUserAutoAccounts(env, U0.user, new Date('2026-12-29T08:00:00+09:00'));
    // U1: ai_signal 목표 +2.0% · U2: 기본 +3.0% · U1 fee_guard 일시정지
    db.prepare("INSERT INTO user_bot_states (user_id, bot_id, paused, morning_tp_enabled, morning_tp_pct, updated_at) VALUES (?, 'ai_signal', 0, 1, 2.0, '2026-12-28T09:00:00+09:00')").run(U1.user.id);
    db.prepare("INSERT INTO user_bot_states (user_id, bot_id, paused, morning_tp_enabled, morning_tp_pct, updated_at) VALUES (?, 'fee_guard', 1, 1, 3.0, '2026-12-28T09:00:00+09:00')").run(U1.user.id);
    const commonRules = dom.normalizeRules({});
    const ruleBySid = { ai_signal: commonRules, fee_guard: commonRules, momentum_dca: commonRules };
    const ctxBase = (date, refPrice, score, eMove, extra = {}) => ({
      nowMs: new Date(`${date}T15:10:00+09:00`).getTime(), refPrice, priceSource: 'daily_prices', timing: 'catchup', timingNote: 'test',
      pred: { composite_score: score, expected_move_pct: eMove, price_basis: refPrice, signal: 'buy' },
      settings: { slippage_enabled: true, slippage_pct: 0.05, slippage_min_krw: 10, open_check_gap_pct: 1.5 },
      oc: null, openOverheat: false, sma20: null, dayRet: 0, ruleBySid, commonRules, trigger: 'catchup', ...extra,
    });
    const row1 = { user_id: U1.user.id, risk_profile: 'balanced', start_date: '2026-12-28' };
    const row2 = { user_id: U2.user.id, risk_profile: 'balanced', start_date: '2026-12-28' };
    const row0 = { user_id: U0.user.id, risk_profile: 'balanced', start_date: '2026-12-29' };
    // start_date 이전 날짜는 처리하지 않는다 (U0 는 12-29 시작 → 12-28 무시)
    const skip = await ua.processUserTrade(env, row0, '2026-12-28', ctxBase('2026-12-28', 150000, 32, 2.0));
    ok('start_date 이전 날짜는 처리하지 않는다 (U0 12-29 시작 · 12-28 요청 → null · 체결 0 · 기록 0)', skip === null && userTrades(db, U0.user.id).length === 0 && db.prepare('SELECT COUNT(*) AS n FROM user_auto_runs WHERE user_id = ?').get(U0.user.id).n === 0);
    // U1 12-28: ai_signal 매수(균형 32>30) · fee_guard 는 일시정지로 0 · buy_hold 매수
    const s1 = await ua.processUserTrade(env, row1, '2026-12-28', ctxBase('2026-12-28', 150000, 32, 2.0));
    const bots1 = s1.actions.map((a) => a.bot).sort();
    ok('U1 12-28: 일시정지된 fee_guard 제외 · ai_signal·buy_hold 매수 · ai_signal 상태 PAUSED? (아니: ai_signal 은 정상)', JSON.stringify(bots1) === JSON.stringify(['ai_signal', 'buy_hold']) && db.prepare("SELECT status FROM user_auto_accounts WHERE user_id = ? AND bot_id = 'fee_guard'").get(U1.user.id).status === 'PAUSED' && Number(db.prepare("SELECT grams FROM user_auto_accounts WHERE user_id = ? AND bot_id = 'fee_guard'").get(U1.user.id).grams) === 0, JSON.stringify(bots1));
    const avg1 = Number(db.prepare("SELECT avg_cost FROM user_auto_accounts WHERE user_id = ? AND bot_id = 'ai_signal'").get(U1.user.id).avg_cost);
    // U2 12-28: 같은 날 같은 가격으로 구매 · 기본 목표 +3.0%
    const s2a = await ua.processUserTrade(env, row2, '2026-12-28', ctxBase('2026-12-28', 150000, 32, 2.0));
    ok('U2 12-28: 기본 설정 · fee_guard 포함 3봇 매수(buy_hold·ai_signal·fee_guard) — U1 과 평단 동일', s2a && JSON.stringify(s2a.actions.map((a) => a.bot).sort()) === JSON.stringify(['ai_signal', 'buy_hold', 'fee_guard']) && Number(db.prepare("SELECT avg_cost FROM user_auto_accounts WHERE user_id = ? AND bot_id = 'ai_signal'").get(U2.user.id).avg_cost) === avg1, JSON.stringify(s2a && s2a.actions.map((a) => a.bot)));
    // 12-29 시세를 평단 +2.5% 로 — U1(+2.0%)은 익절, U2(+3.0%)는 보유
    const px = Math.round(avg1 * 1.025);
    const s1b = await ua.processUserTrade(env, row1, '2026-12-29', ctxBase('2026-12-29', px, 5, 0.5));
    const s2b = await ua.processUserTrade(env, row2, '2026-12-29', ctxBase('2026-12-29', px, 5, 0.5));
    const a1 = s1b.actions.find((a) => a.bot === 'ai_signal');
    ok('U1(목표 +2.0%) 은 +2.5% 시세에서 morning_gap_tp 전량 익절 · U2(기본 +3.0%)는 보유', !!a1 && a1.side === 'sell' && a1.reason === 'morning_gap_tp' && Number(db.prepare("SELECT grams FROM user_auto_accounts WHERE user_id = ? AND bot_id = 'ai_signal'").get(U1.user.id).grams) === 0 && !s2b.actions.some((a) => a.bot === 'ai_signal') && Number(db.prepare("SELECT grams FROM user_auto_accounts WHERE user_id = ? AND bot_id = 'ai_signal'").get(U2.user.id).grams) > 0, JSON.stringify({ a1, s2: s2b.actions.map((a) => a.bot) }));
    const sellRow = db.prepare("SELECT * FROM user_auto_trades WHERE user_id = ? AND bot_id = 'ai_signal' AND side = 'sell'").get(U1.user.id);
    ok('U1 익절 체결: realized_pnl_krw > 0 · grams_after 0', !!sellRow && Number(sellRow.realized_pnl_krw) > 0 && Number(sellRow.grams_after) === 0, JSON.stringify(sellRow && [sellRow.realized_pnl_krw, sellRow.grams_after]));

    // 아침 급등 신호(09:40 개장 체크) — 09:40 체크면 목표 아래 15:10 시세여도 익절 · 15:10 체크는 신호 아님
    const U3 = await regSeed(env, 'qa_auto_tp3', 10000000);
    await ua.ensureUserAutoAccounts(env, U3.user, new Date('2026-12-28T08:00:00+09:00'));
    const row3 = { user_id: U3.user.id, risk_profile: 'balanced', start_date: '2026-12-28' };
    await ua.processUserTrade(env, row3, '2026-12-28', ctxBase('2026-12-28', 150000, 32, 2.0));
    const avg3 = Number(db.prepare("SELECT avg_cost FROM user_auto_accounts WHERE user_id = ? AND bot_id = 'ai_signal'").get(U3.user.id).avg_cost);
    const ocPrice = Math.round(avg3 * 1.031);
    const ocMorning = { status: 'normal', check_price: ocPrice, checked_at: '2026-12-29T09:40:05+09:00' };
    const s3 = await ua.processUserTrade(env, row3, '2026-12-29', ctxBase('2026-12-29', Math.round(avg3 * 1.001), 5, 0.5, { oc: ocMorning }));
    ok('09:40 개장 체크에서 목표 도달(morning_tp_signal) → 15:10 시세가 목표 아래여도 morning_gap_tp 익절', s3.actions.some((a) => a.bot === 'ai_signal' && a.reason === 'morning_gap_tp'), JSON.stringify(s3.actions));
    const U4 = await regSeed(env, 'qa_auto_tp4', 10000000);
    await ua.ensureUserAutoAccounts(env, U4.user, new Date('2026-12-28T08:00:00+09:00'));
    const row4 = { user_id: U4.user.id, risk_profile: 'balanced', start_date: '2026-12-28' };
    await ua.processUserTrade(env, row4, '2026-12-28', ctxBase('2026-12-28', 150000, 32, 2.0));
    const ocLate = { status: 'normal', check_price: ocPrice, checked_at: '2026-12-29T15:10:05+09:00' };
    const s4 = await ua.processUserTrade(env, row4, '2026-12-29', ctxBase('2026-12-29', Math.round(avg3 * 1.001), 5, 0.5, { oc: ocLate }));
    ok('15:10 시각의 개장 체크(소급 보정)는 아침 급등 신호로 쓰지 않는다 → 익절 안 함', !s4.actions.some((a) => a.bot === 'ai_signal'), JSON.stringify(s4.actions));
  }

  // ---- 5) 매매 성향 API · 목표 익절 별칭 · 오늘 매수 기준(buy_criteria) · 공용 벤치마크
  {
    const { env, db } = makeEnv();
    const { kstDateStr } = await import('../functions/_lib/domain.js');
    const today = kstDateStr();
    db.exec(`INSERT OR REPLACE INTO forward_predictions (predict_date, generated_at, price_basis, price_basis_source, composite_score, quant_score, news_score, signal, signal_label, expected_move_pct, expected_signed_pct, expected_low_pct, expected_high_pct, fee_edge_pct, friction_pct, passes_fee, passes_friction, confidence, vol20_pct, reason1, reason2, reason3) VALUES
      ('${today}','${today}T08:24:00+09:00',155900,'krx',-18.57,-24.0,-8.4,'sell','매도',0.40,0,0,0,0,0.55,0,0,18.6,1.1979,'r1','r2','r3')`);
    const U = await regSeed(env, 'qa_auto_crit', 10000000);
    let f = await getFwd(env, U.cookie);
    let c = f.j.buy_criteria;
    ok('buy_criteria (오늘 -18.57 매도 신호 · 균형): 3봇 모두 미충족 · 요약 "관망" · 각 봇 조건 숫자(+30 / +30·1.34% / +5·+35)', c && c.has_prediction && c.profile === 'balanced' && c.met_count === 0 && c.bots.length === 3 && c.bots.every((b) => b.met === false && b.state === 'hold') && c.summary.includes('관망') && c.bots[0].condition.includes('+30') && c.bots[1].condition.includes('+30') && c.bots[1].condition.includes('1.34%') && c.bots[2].condition.includes('+5') && c.bots[2].condition.includes('+35') && c.bots[0].checks[0].ok === false && c.bots[0].checks[0].value === '-18.6', JSON.stringify(c));
    // 성향 변경 API — 미로그인 401 · 잘못된 값 400 · 정상 200
    let r = await postRisk(env, { action: 'set_risk_profile', risk_profile: 'balanced' });
    ok('set_risk_profile 미로그인 → 401 UNAUTHENTICATED', r.status === 401 && r.j.code === 'UNAUTHENTICATED', `${r.status}/${r.j && r.j.code}`);
    r = await postRisk(env, { action: 'set_risk_profile', risk_profile: 'yolo' }, U.cookie);
    ok('set_risk_profile 잘못된 성향 → 400 INVALID_PROFILE', r.status === 400 && r.j.code === 'INVALID_PROFILE', `${r.status}/${r.j && r.j.code}`);
    r = await postRisk(env, { action: 'set_risk_profile', risk_profile: 'conservative' }, U.cookie);
    ok('set_risk_profile → 200 · 보수적 저장 · 응답 data.auto_settings.risk_profile conservative', r.status === 200 && r.j.ok === true && r.j.risk_profile === 'conservative' && r.j.data.auto_settings.risk_profile === 'conservative' && db.prepare('SELECT risk_profile FROM user_auto_settings WHERE user_id = ?').get(U.user.id).risk_profile === 'conservative', JSON.stringify(r.j && r.j.message));
    // 스코어 +32 · 기대변동 2.0% 로 갱신 → 성향별 충족 봇 수가 달라진다
    db.prepare("UPDATE forward_predictions SET composite_score = 32.0, expected_move_pct = 2.0, signal = 'buy' WHERE predict_date = ?").run(today);
    f = await getFwd(env, U.cookie);
    ok('보수적(+32): 충족 0봇 (매수 > +35 미달)', f.j.buy_criteria.profile === 'conservative' && f.j.buy_criteria.met_count === 0 && f.j.buy_criteria.bots.every((b) => !b.met), JSON.stringify(f.j.buy_criteria.bots.map((b) => [b.strategy_id, b.met, b.state])));
    let sw = await postRisk(env, { action: 'set_risk_profile', risk_profile: 'balanced' }, U.cookie);
    f = await getFwd(env, U.cookie);
    ok('균형(+32): ai_signal·fee_guard 충족 2봇 · momentum_dca 미충족(눌림 없음 · +32 < +35)', sw.status === 200 && f.j.buy_criteria.profile === 'balanced' && f.j.buy_criteria.met_count === 2 && f.j.buy_criteria.bots.find((b) => b.strategy_id === 'ai_signal').met === true && f.j.buy_criteria.bots.find((b) => b.strategy_id === 'fee_guard').met === true && f.j.buy_criteria.bots.find((b) => b.strategy_id === 'momentum_dca').met === false && f.j.buy_criteria.summary.includes('충족한 봇 2개'), JSON.stringify(f.j.buy_criteria.bots.map((b) => [b.strategy_id, b.met, b.state])));
    sw = await postRisk(env, { action: 'set_risk_profile', risk_profile: 'aggressive' }, U.cookie);
    f = await getFwd(env, U.cookie);
    ok('적극적(+32): 3봇 모두 충족 (+32 ≥ +25 모멘텀)', sw.status === 200 && f.j.buy_criteria.profile === 'aggressive' && f.j.buy_criteria.met_count === 3 && f.j.buy_criteria.bots.every((b) => b.met === true), JSON.stringify(f.j.buy_criteria.bots.map((b) => [b.strategy_id, b.met, b.state])));
    ok('buy_criteria 는 로그인 사용자의 내 계좌(보유 0g · 현금 10,000,000) 기준 · benchmark 비교 필드 포함', f.j.buy_criteria.bots.every((b) => b.holding === null) && f.j.benchmark && f.j.benchmark.base_seed === 10000000);

    // 목표 익절 별칭(target_gain_enabled · target_gain_pct) — class 0008 자동매매 관점 이름
    r = await postRisk(env, { action: 'set_morning_tp', bot_id: 'all', target_gain_enabled: 0, target_gain_pct: 4.5 }, U.cookie);
    const bs = db.prepare("SELECT bot_id, morning_tp_enabled, morning_tp_pct FROM user_bot_states WHERE user_id = ? ORDER BY bot_id").all(U.user.id);
    ok('set_morning_tp 별칭 target_gain_enabled=0 · target_gain_pct=4.5 → 3봇 저장', r.status === 200 && bs.length === 3 && bs.every((x) => Number(x.morning_tp_enabled) === 0 && Number(x.morning_tp_pct) === 4.5), JSON.stringify(bs));
    f = await getFwd(env, U.cookie);
    ok('auto_settings.target_gain_pct 4.5 · target_gain_enabled false · morning_tp 도 OFF 4.5', f.j.auto_settings.target_gain_pct === 4.5 && f.j.auto_settings.target_gain_enabled === false && f.j.morning_tp.enabled === false && f.j.morning_tp.pct === 4.5, JSON.stringify(f.j.auto_settings));
    r = await postRisk(env, { action: 'set_morning_tp', target_gain_pct: 0.4 }, U.cookie);
    ok('target_gain_pct 범위 밖(0.4) → 400 INVALID_MORNING_TP', r.status === 400 && r.j.code === 'INVALID_MORNING_TP');
    // 미로그인 forward: buy_criteria(기준 balanced, 공용 벤치마크 기준) · benchmark null
    const g = await getFwd(env, null);
    ok('미로그인 forward: account_scope benchmark · buy_criteria.profile balanced · benchmark null · auto_settings null', g.j.account_scope === 'benchmark' && g.j.buy_criteria && g.j.buy_criteria.profile === 'balanced' && g.j.benchmark === null && g.j.auto_settings === null, JSON.stringify({ s: g.j.account_scope, b: g.j.benchmark }));
  }

  // ---- 6) UI 정적 검사 — 내 자동매매 계좌 화면 · 매매 성향/매수 기준 카드 · 벤치마크 비교
  const appSrc = readFileSync(join(root, 'public/app.js'), 'utf8');
  const cssSrc = readFileSync(join(root, 'public/styles.css'), 'utf8');
  ok('app.js: 성향/매수기준 카드(profileCriteriaHTML) · 벤치마크 비교(benchmarkCompareHTML) · 성향 와이어링(wireProfilePanel → set_risk_profile)', appSrc.includes('function profileCriteriaHTML(d)') && appSrc.includes('function benchmarkCompareHTML(d)') && appSrc.includes('function wireProfilePanel(root = document)') && appSrc.includes("data-risk-profile=\"${esc(o.id)}\"") && appSrc.includes("action: 'set_risk_profile', risk_profile: profile") && appSrc.includes('wireProfilePanel(view);'));
  ok('app.js: 로그인=내 자동매매 계좌 표기(내 자동매매 현황 · 내 시드 · 내 4대 봇 현재 성과) / 비로그인=기존', appSrc.includes("isUserScope ? '내 자동매매 현황' : '자동매매 현황'") && appSrc.includes("isUserScope ? '내 시드' : '봇 시드'") && appSrc.includes("isUserScope ? '내 4대 봇 현재 성과' : '4대 봇 현재 성과'") && appSrc.includes('${profileCriteriaHTML(d)}') && appSrc.includes('${benchmarkCompareHTML(d)}'));
  ok('app.js: 백테스트도 내 매매 성향으로 재계산(btRun → profile)', appSrc.includes("profile: (data.defaults && data.defaults.profile) || 'balanced'"));
  ok('app.js: 내 계좌 이력은 시작 거래일 이전 공용 예측·개장체크 관망 행을 뺀다(inScope 필터)', appSrc.includes('const inScope = (date) => !isUserScope || !startDate || String(date || \'\') >= startDate;') && appSrc.includes('if (!inScope(p.predict_date)) return;'));
  ok('styles.css: 매매 성향 카드(.pf-opt / .pc-bot / .pc-check) · 모바일 1열', cssSrc.includes('#profile-criteria .pf-opts') && cssSrc.includes('.pf-opt.is-selected') && cssSrc.includes('.pc-bots') && cssSrc.includes('.pc-check.is-ok') && cssSrc.includes('@media (max-width: 900px)'));
}

console.log(`\n${passed} assertions passed${process.exitCode ? ' (with failures)' : ''}`);
