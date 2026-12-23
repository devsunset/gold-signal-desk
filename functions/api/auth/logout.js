// POST /api/auth/logout — 서버 세션 삭제 + 쿠키 만료
import { VERSION, jsonResponse, serverError } from '../../_lib/domain.js';
import { guardWrite, destroySession, clearSessionCookieHeader } from '../../_lib/auth.js';

export async function onRequestPost(context) {
  const { env, request } = context;
  const gate = await guardWrite(context);
  if (gate.error) return gate.error;
  try {
    await destroySession(env, request);
    return jsonResponse({ ok: true, version: VERSION, user: null, message: '로그아웃했습니다.' }, 200, {
      'Set-Cookie': clearSessionCookieHeader(),
    });
  } catch (e) {
    return serverError('LOGOUT_FAILED', e);
  }
}
