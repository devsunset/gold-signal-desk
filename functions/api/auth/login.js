// POST /api/auth/login — 아이디·비밀번호 로그인 (실패 시 같은 일반 메시지 · 상수시간 비교 · 지연)
import { VERSION, jsonResponse, errorResponse, serverError } from '../../_lib/domain.js';
import {
  guardWrite, normalizeUsername, randomSalt, hashPassword, verifyUserPassword,
  createSession, sessionCookieHeader, SESSION_TTL_SEC, publicUser,
} from '../../_lib/auth.js';

const FAIL_MSG = '아이디 또는 비밀번호가 맞지 않습니다.';

export async function onRequestPost(context) {
  const { env, request } = context;
  const gate = await guardWrite(context);
  if (gate.error) return gate.error;
  const body = gate.body;

  if (typeof body.username !== 'string' || !body.username.trim() || typeof body.password !== 'string' || !body.password) {
    return errorResponse('INVALID_INPUT', '아이디와 비밀번호를 입력해 주세요.', 400);
  }
  if (body.username.length > 64 || body.password.length > 256) {
    return errorResponse('INVALID_CREDENTIALS', FAIL_MSG, 401);
  }
  const username = normalizeUsername(body.username);

  try {
    const row = await env.DB.prepare(
      'SELECT id, username, display_name, password_hash, password_salt FROM users WHERE username = ?'
    ).bind(username).first();

    let ok = false;
    if (row) {
      ok = await verifyUserPassword(body.password, row.password_salt, row.password_hash);
    } else {
      // 존재하지 않는 아이디도 같은 연산(더미 PBKDF2)을 거쳐 응답 시간 차이를 줄인다.
      await hashPassword(body.password, `dummy-${randomSalt()}`);
    }
    if (!ok) {
      await new Promise((r) => setTimeout(r, 350));
      return errorResponse('INVALID_CREDENTIALS', FAIL_MSG, 401);
    }

    const sess = await createSession(env, row.id, SESSION_TTL_SEC);
    return jsonResponse({
      ok: true, version: VERSION, user: publicUser(row),
      message: `${row.display_name}님, 로그인했습니다.`,
    }, 200, { 'Set-Cookie': sessionCookieHeader(sess.token, sess.maxAgeSec) });
  } catch (e) {
    return serverError('LOGIN_FAILED', e);
  }
}
