// POST /api/auth/register — 회원가입(가입 즉시 자동 로그인 쿠키 + 1,000만 원 전용 모의계좌 생성)
import { VERSION, DEFAULT_INITIAL_CAPITAL, jsonResponse, errorResponse, serverError, kstIso } from '../../_lib/domain.js';
import {
  guardWrite, normalizeUsername, validateUsername, validatePassword, normalizeDisplayName,
  randomSalt, hashPassword, createSession, sessionCookieHeader, SESSION_TTL_SEC, publicUser,
} from '../../_lib/auth.js';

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
  const dv = normalizeDisplayName(body.display_name, username);
  if (!dv.ok) return errorResponse('INVALID_DISPLAY_NAME', dv.message, 400);

  try {
    const existing = await env.DB.prepare('SELECT id FROM users WHERE username = ?').bind(username).first();
    if (existing) return errorResponse('USERNAME_TAKEN', '이미 사용 중인 아이디입니다.', 409);

    const id = crypto.randomUUID();
    const salt = randomSalt();
    const hash = await hashPassword(body.password, salt);
    const now = kstIso();
    const seed = DEFAULT_INITIAL_CAPITAL;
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
      ok: true, version: VERSION, user,
      message: `회원가입했습니다. ${dv.displayName}님 전용 모의 계좌(${seed.toLocaleString('ko-KR')}원)가 생성되었습니다.`,
    }, 200, { 'Set-Cookie': sessionCookieHeader(sess.token, sess.maxAgeSec) });
  } catch (e) {
    return serverError('REGISTER_FAILED', e);
  }
}
