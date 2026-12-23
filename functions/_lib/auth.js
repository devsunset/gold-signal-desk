// gold-signal-desk — 쓰기(POST) 보호: 동일 오리진 · JSON 강제 · 관리자 세션(설정 시에만)
//
// 동작 모드
//  - GSD_ADMIN_PASSWORD 가 설정되지 않은 경우("open" 모드): 비밀번호 없이 동작한다.
//    대신 동일 오리진(Origin/Referer) + Content-Type: application/json + JSON 객체 본문 검증으로
//    교차출처 폼 CSRF·단순 요청을 차단한다. (CORS 와일드카드 없음)
//  - GSD_ADMIN_PASSWORD 가 설정된 경우("protected" 모드): 위 검사에 더해 서명 세션 쿠키 필수를 요구한다(401).
//    세션 키는 GSD_SESSION_SECRET 이 있으면 그것을, 없으면 비밀번호에서 PBKDF2 로 파생한다.
//  - 비밀번호 비교는 PBKDF2-SHA256(100,000회) 후 상수시간 비교로 타이밍 공격을 피한다.
import { errorResponse, kstIso } from './domain.js';

export const SESSION_COOKIE = 'gsd_session';
const PBKDF2_ITER = 100000;
const SESSION_TTL_SEC = 12 * 3600;
const enc = new TextEncoder();

export function isPasswordConfigured(env) {
  return !!(env && typeof env.GSD_ADMIN_PASSWORD === 'string' && env.GSD_ADMIN_PASSWORD.length > 0);
}

export function sessionTtlSeconds() { return SESSION_TTL_SEC; }

function b64url(bytes) {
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

async function pbkdf2Bits(password, salt, iterations = PBKDF2_ITER) {
  const key = await crypto.subtle.importKey('raw', enc.encode(String(password)), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(String(salt)), iterations }, key, 256);
  return new Uint8Array(bits);
}

/** 비밀번호 검증 — 평문 Secret 또는 `pbkdf2$<iter>$<salt>$<hashB64url>` 형식 모두 지원 */
export async function verifyPassword(env, input) {
  const stored = env && env.GSD_ADMIN_PASSWORD;
  if (typeof stored !== 'string' || !stored) return false;
  if (typeof input !== 'string' || !input) return false;
  if (stored.startsWith('pbkdf2$')) {
    const parts = stored.split('$');
    if (parts.length !== 4) return false;
    const iter = Math.min(100000, Math.max(1000, Number(parts[1]) || PBKDF2_ITER));
    let expected;
    try { expected = fromB64url(parts[3]); } catch (e) { return false; }
    const got = await pbkdf2Bits(input, parts[2], iter);
    return timingSafeEqual(got, expected);
  }
  const salt = 'gsd-admin-password-v1';
  const [a, b] = await Promise.all([pbkdf2Bits(input, salt), pbkdf2Bits(stored, salt)]);
  return timingSafeEqual(a, b);
}

async function hmacKey(env) {
  let material;
  if (env && typeof env.GSD_SESSION_SECRET === 'string' && env.GSD_SESSION_SECRET) {
    material = env.GSD_SESSION_SECRET;
  } else {
    const bits = await pbkdf2Bits(env.GSD_ADMIN_PASSWORD, 'gsd-session-key-v1');
    material = 'gsd-session:' + b64url(bits);
  }
  return crypto.subtle.importKey('raw', enc.encode(material), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}

export async function createSessionToken(env, ttlSec = SESSION_TTL_SEC) {
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  const nonce = b64url(crypto.getRandomValues(new Uint8Array(12)));
  const payload = `v1.${exp}.${nonce}`;
  const key = await hmacKey(env);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(payload)));
  return `${payload}.${b64url(sig)}`;
}

export async function verifySessionToken(env, token) {
  if (!token || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') return false;
  const exp = Number(parts[1]);
  if (!Number.isFinite(exp) || exp <= Math.floor(Date.now() / 1000)) return false;
  const payload = parts.slice(0, 3).join('.');
  let sig;
  try { sig = fromB64url(parts[3]); } catch (e) { return false; }
  const key = await hmacKey(env);
  const expected = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(payload)));
  return timingSafeEqual(sig, expected);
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

export function sessionCookieHeader(token, maxAgeSec) {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAgeSec}`;
}

export function clearSessionCookieHeader() {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
}

/** 현재 인증 상태 */
export async function getAuthState(env, request) {
  const configured = isPasswordConfigured(env);
  let authenticated = false;
  if (configured) authenticated = await verifySessionToken(env, getSessionCookie(request));
  return {
    configured,
    authenticated,
    can_write: !configured || authenticated,
    mode: configured ? 'protected' : 'open',
  };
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

/** 쓰기(POST) 공통 가드: 오리진 → Content-Type → (설정 시) 세션 → JSON 객체 본문 */
export async function guardWrite(context) {
  const { env, request } = context;
  if (!isAllowedOrigin(request, env)) {
    return { error: errorResponse('BAD_ORIGIN', '허용되지 않은 출처의 요청입니다. (동일 오리진만 허용)', 403) };
  }
  if (!isJsonContentType(request)) {
    return { error: errorResponse('UNSUPPORTED_MEDIA_TYPE', 'Content-Type: application/json 이 필요합니다.', 415) };
  }
  if (isPasswordConfigured(env)) {
    const ok = await verifySessionToken(env, getSessionCookie(request));
    if (!ok) return { error: errorResponse('UNAUTHENTICATED', '관리자 로그인이 필요합니다.', 401) };
  }
  const parsed = await readJsonObject(request);
  if (parsed.error) return { error: parsed.error };
  return { body: parsed.body };
}

/** 관리자 쓰기 감사 로그 (실패해도 요청을 막지 않음) */
export async function logAdminAudit(env, request, action, detail) {
  try {
    const ua = (request.headers.get('User-Agent') || '').slice(0, 180);
    await env.DB.prepare('INSERT INTO admin_audit (at, action, detail, ua) VALUES (?, ?, ?, ?)')
      .bind(kstIso(), String(action).slice(0, 80), String(detail || '').slice(0, 500), ua).run();
  } catch (e) { /* 감사 로그 실패는 무시 */ }
}
