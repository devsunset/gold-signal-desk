// gold-signal-desk v2.0.2 — 자체 회원가입·로그인(세션) + 쓰기(POST) 공통 가드
//
//  - 비밀번호: PBKDF2-SHA256 100,000회 · 사용자별 랜덤 솔트(별도 컬럼) · 상수시간 비교
//  - 세션: 256비트 랜덤 토큰(쿠키 gsd_session) → DB 에는 SHA-256 해시(token_hash)만 저장 · 30일 만료
//  - 쿠키: HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000
//  - 쓰기 공통 가드: 동일 오리진(Origin/Referer) → Content-Type: application/json → JSON 객체 본문 → 로그인 세션 필수(401)
import { errorResponse, kstIso } from './domain.js';

export const SESSION_COOKIE = 'gsd_session';
export const SESSION_TTL_SEC = 30 * 24 * 3600; // 30일 = 2,592,000초
const PBKDF2_ITER = 100000;
const USERNAME_RE = /^[a-z0-9_-]{3,24}$/;
const PASSWORD_MIN = 6;
const PASSWORD_MAX = 128;
const DISPLAY_NAME_MAX = 30;
const enc = new TextEncoder();

export function b64url(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 1) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromB64url(str) {
  const pad = str.length % 4 ? '='.repeat(4 - (str.length % 4)) : '';
  const s = atob(str.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i += 1) out[i] = s.charCodeAt(i);
  return out;
}

export function timingSafeEqual(a, b) {
  const x = a instanceof Uint8Array ? a : new Uint8Array(a);
  const y = b instanceof Uint8Array ? b : new Uint8Array(b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i += 1) diff |= x[i] ^ y[i];
  return diff === 0;
}

export function normalizeUsername(u) {
  return String(u === null || u === undefined ? '' : u).trim().toLowerCase();
}

export function validateUsername(username) {
  const u = normalizeUsername(username);
  if (!USERNAME_RE.test(u)) {
    return { ok: false, message: '아이디는 영문 소문자·숫자·_·- 만 사용해 3~24자로 입력해 주세요.' };
  }
  return { ok: true, username: u };
}

export function validatePassword(password) {
  if (typeof password !== 'string' || password.length < PASSWORD_MIN || password.length > PASSWORD_MAX) {
    return { ok: false, message: `비밀번호는 ${PASSWORD_MIN}자 이상 ${PASSWORD_MAX}자 이하로 입력해 주세요.` };
  }
  return { ok: true };
}

export function normalizeDisplayName(input, fallbackUsername) {
  const raw = typeof input === 'string' ? input.trim() : '';
  const name = raw || fallbackUsername;
  if (name.length > DISPLAY_NAME_MAX) {
    return { ok: false, message: `표시 이름은 ${DISPLAY_NAME_MAX}자 이하로 입력해 주세요.` };
  }
  return { ok: true, displayName: name };
}

export function randomSalt() {
  return b64url(crypto.getRandomValues(new Uint8Array(16)));
}

export function randomToken() {
  return b64url(crypto.getRandomValues(new Uint8Array(32)));
}

/** PBKDF2-SHA256 100,000회 → base64url(32바이트) 해시 */
export async function hashPassword(password, salt) {
  const key = await crypto.subtle.importKey('raw', enc.encode(String(password)), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(String(salt)), iterations: PBKDF2_ITER },
    key, 256,
  );
  return b64url(new Uint8Array(bits));
}

export async function verifyUserPassword(password, salt, storedHash) {
  if (typeof password !== 'string' || typeof salt !== 'string' || typeof storedHash !== 'string') return false;
  const got = await hashPassword(password, salt);
  const a = enc.encode(got);
  const b = enc.encode(storedHash);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** SHA-256 hex (세션 토큰 해시 저장용) */
export async function sha256Hex(input) {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(String(input)));
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) hex += bytes[i].toString(16).padStart(2, '0');
  return hex;
}

export function parseCookies(request) {
  const out = {};
  const raw = request.headers.get('Cookie') || '';
  raw.split(';').forEach((part) => {
    const idx = part.indexOf('=');
    if (idx < 0) return;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = v;
  });
  return out;
}

export function getSessionCookie(request) {
  return parseCookies(request)[SESSION_COOKIE] || '';
}

export function sessionCookieHeader(token, maxAgeSec = SESSION_TTL_SEC) {
  return `${SESSION_COOKIE}=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAgeSec}`;
}

export function clearSessionCookieHeader() {
  return `${SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;
}

export function publicUser(row) {
  if (!row) return null;
  return { id: row.id, username: row.username, display_name: row.display_name };
}

/** 새 로그인 세션 생성 — 원문 토큰은 응답 쿠키로만 나가고 DB 에는 SHA-256 해시만 저장한다. */
export async function createSession(env, userId, ttlSec = SESSION_TTL_SEC) {
  const token = randomToken();
  const tokenHash = await sha256Hex(token);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const expiresIso = new Date(nowMs + ttlSec * 1000).toISOString();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(nowIso),
    env.DB.prepare('INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)').bind(tokenHash, userId, expiresIso, nowIso),
  ]);
  return { token, maxAgeSec: ttlSec, expiresAt: expiresIso };
}

export async function destroySession(env, request) {
  const token = getSessionCookie(request);
  if (!token || token.length > 200) return;
  const tokenHash = await sha256Hex(token);
  await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run();
}

/** 요청 쿠키의 세션 토큰 → 유효한 사용자({id, username, display_name}) 또는 null */
export async function getSessionUser(env, request) {
  const token = getSessionCookie(request);
  if (!token || token.length > 200) return null;
  const tokenHash = await sha256Hex(token);
  const row = await env.DB.prepare(
    `SELECT u.id, u.username, u.display_name
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.expires_at > ?`
  ).bind(tokenHash, new Date().toISOString()).first();
  return publicUser(row);
}

export function allowedOrigins(request, env) {
  const set = new Set();
  try { set.add(new URL(request.url).origin); } catch (e) { /* ignore */ }
  const extra = (env && env.GSD_ALLOWED_ORIGINS) || '';
  extra.split(',').map((s) => s.trim()).filter(Boolean).forEach((o) => set.add(o.replace(/\/+$/, '')));
  return set;
}

/** 동일 오리진(또는 명시 허용 오리진) 검사. Origin 도 Referer 도 없으면 거부. */
export function isAllowedOrigin(request, env) {
  const allowed = allowedOrigins(request, env);
  const origin = request.headers.get('Origin');
  if (origin) return allowed.has(origin.replace(/\/+$/, ''));
  const referer = request.headers.get('Referer');
  if (referer) {
    try { return allowed.has(new URL(referer).origin); } catch (e) { return false; }
  }
  return false;
}

export function isJsonContentType(request) {
  const ct = (request.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
  return ct === 'application/json' || ct === 'application/merge-patch+json';
}

/** JSON 객체 본문만 허용 (null·배열·비객체·빈 본문 → 400) */
export async function readJsonObject(request) {
  let body;
  try {
    const text = await request.text();
    if (!text || !text.trim()) return { error: errorResponse('BAD_JSON', 'JSON 객체 본문이 필요합니다.', 400) };
    if (text.length > 65536) return { error: errorResponse('PAYLOAD_TOO_LARGE', '요청 본문이 너무 큽니다 (최대 64KB).', 413) };
    body = JSON.parse(text);
  } catch (e) {
    return { error: errorResponse('BAD_JSON', 'JSON 본문이 필요합니다.', 400) };
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { error: errorResponse('BAD_JSON', 'JSON 객체 본문이 필요합니다.', 400) };
  }
  return { body };
}

/** 쓰기(POST) 공통 가드: 오리진 → Content-Type → JSON 객체 본문 (로그인 확인은 guardUserWrite 에서) */
export async function guardWrite(context) {
  const { env, request } = context;
  if (!isAllowedOrigin(request, env)) {
    return { error: errorResponse('BAD_ORIGIN', '허용되지 않은 출처의 요청입니다. (동일 오리진만 허용)', 403) };
  }
  if (!isJsonContentType(request)) {
    return { error: errorResponse('UNSUPPORTED_MEDIA_TYPE', 'Content-Type: application/json 이 필요합니다.', 415) };
  }
  const parsed = await readJsonObject(request);
  if (parsed.error) return { error: parsed.error };
  return { body: parsed.body };
}

/** 쓰기 공통 가드 + 로그인 세션 필수(미로그인 시 401 UNAUTHENTICATED) */
export async function guardUserWrite(context) {
  const gate = await guardWrite(context);
  if (gate.error) return { error: gate.error };
  const user = await getSessionUser(context.env, context.request);
  if (!user) return { error: errorResponse('UNAUTHENTICATED', '로그인이 필요합니다.', 401) };
  return { body: gate.body, user };
}

/** 쓰기 감사 로그 (실패해도 요청을 막지 않음) */
export async function logAdminAudit(env, request, action, detail) {
  try {
    const ua = (request.headers.get('User-Agent') || '').slice(0, 180);
    await env.DB.prepare('INSERT INTO admin_audit (at, action, detail, ua) VALUES (?, ?, ?, ?)')
      .bind(kstIso(), String(action).slice(0, 80), String(detail || '').slice(0, 500), ua).run();
  } catch (e) { /* 감사 로그 실패는 무시 */ }
}
