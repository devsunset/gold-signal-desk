// POST /api/auth/register — 회원가입(가입 즉시 자동 로그인 쿠키 + 사용자별 초기 시드 모의계좌 생성)
// initial_seed(선택): 미입력 시 10,000,000원 · 입력 시 1,000,000 ~ 1,000,000,000원 정수 검증
import { VERSION, DEFAULT_INITIAL_CAPITAL, MIN_SEED, MAX_SEED, jsonResponse, errorResponse, serverError, kstIso } from '../../_lib/domain.js';
import {
  guardWrite, normalizeUsername, validateUsername, validatePassword, normalizeDisplayName,
  randomSalt, hashPassword, createSession, sessionCookieHeader, SESSION_TTL_SEC, publicUser,
} from '../../_lib/auth.js';

/** 회원가입 초기 시드 파싱 — 미입력/빈값이면 기본 10,000,000원, 있으면 범위 검증 */
export function parseInitialSeed(raw) {
  if (raw === undefined || raw === null) return { ok: true, seed: DEFAULT_INITIAL_CAPITAL };
  let n;
  if (typeof raw === 'number') {
    n = raw;
  } else if (typeof raw === 'string') {
    const cleaned = raw.trim().replace(/,/g, '');
    if (cleaned === '') return { ok: true, seed: DEFAULT_INITIAL_CAPITAL };
    if (!/^\d+$/.test(cleaned)) return { ok: false };
    n = Number(cleaned);
  } else {
    return { ok: false };
  }
  if (!Number.isSafeInteger(n) || n < MIN_SEED || n > MAX_SEED) return { ok: false };
  return { ok: true, seed: n };
}

export async function onRequestPost(context) {
  const { env, request } = context;
  const gate = await guardWrite(context);
  if (gate.error) return gate.error;
  const body = gate.body;

  const uv = validateUsername(body.username);
  if (!uv.ok) return errorResponse('INVALID_USERNAME', uv.message, 400);
  const username = uv.username;
  const pv = validatePassword(body.password);
  if (!pv.ok) return errorResponse('INVALID_PASSWORD', pv.message, 400);
  // v2.1.1 — 비밀번호 확인. 프론트는 항상 password_confirm 을 보내지만, 생략한 기존 클라이언트는 통과시킨다.
  if (body.password_confirm !== undefined) {
    if (typeof body.password_confirm !== 'string' || body.password !== body.password_confirm) {
      return errorResponse('PASSWORD_MISMATCH', '비밀번호가 일치하지 않습니다.', 400);
    }
  }
  const dv = normalizeDisplayName(body.display_name, username);
  if (!dv.ok) return errorResponse('INVALID_DISPLAY_NAME', dv.message, 400);
  const sv = parseInitialSeed(body.initial_seed);
  if (!sv.ok) return errorResponse('INVALID_SEED', '초기 시드는 1,000,000원 ~ 1,000,000,000원 범위의 정수여야 합니다.', 400);

  try {
    const existing = await env.DB.prepare('SELECT id FROM users WHERE username = ?').bind(username).first();
    if (existing) return errorResponse('USERNAME_TAKEN', '이미 사용 중인 아이디입니다.', 409);

    const id = crypto.randomUUID();
    const salt = randomSalt();
    const hash = await hashPassword(body.password, salt);
    const now = kstIso();
    const seed = sv.seed;
    try {
      await env.DB.batch([
        env.DB.prepare(
          'INSERT INTO users (id, username, display_name, password_hash, password_salt, created_at) VALUES (?, ?, ?, ?, ?, ?)'
        ).bind(id, username, dv.displayName, hash, salt, now),
        env.DB.prepare(
          `INSERT INTO user_manual_accounts (user_id, initial_seed, cash, gold_grams, avg_cost, realized_pnl, total_fees, trade_count, last_trade_date, free_fill, version, last_op_id, updated_at)
           VALUES (?, ?, ?, 0, 0, 0, 0, 0, NULL, 1, 0, NULL, ?)`
        ).bind(id, seed, seed, now),
      ]);
    } catch (e) {
      // 동시 가입 경합 등으로 UNIQUE 제약에 걸리면 409 로 돌려준다.
      if (/unique/i.test(String(e && e.message))) {
        return errorResponse('USERNAME_TAKEN', '이미 사용 중인 아이디입니다.', 409);
      }
      throw e;
    }

    const sess = await createSession(env, id, SESSION_TTL_SEC);
    const user = publicUser({ id, username, display_name: dv.displayName });
    return jsonResponse({
      ok: true, version: VERSION, user, initial_seed: seed,
      message: `가입 완료 · 시작 시드 ${seed.toLocaleString('ko-KR')}원`,
    }, 200, { 'Set-Cookie': sessionCookieHeader(sess.token, sess.maxAgeSec) });
  } catch (e) {
    return serverError('REGISTER_FAILED', e);
  }
}
