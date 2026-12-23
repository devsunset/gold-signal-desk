// 관리자 세션 API — GSD_ADMIN_PASSWORD 가 설정된 경우에만 로그인 보호가 활성화된다.
//  GET  /api/auth           → { configured, authenticated, can_write, mode }
//  POST /api/auth {action:'login', password} | {action:'logout'}
import { VERSION, jsonResponse, errorResponse, serverError } from '../_lib/domain.js';
import {
  isPasswordConfigured, verifyPassword, createSessionToken, getAuthState,
  sessionCookieHeader, clearSessionCookieHeader, sessionTtlSeconds,
  isAllowedOrigin, isJsonContentType, readJsonObject, logAdminAudit,
} from '../_lib/auth.js';

export async function onRequestGet(context) {
  try {
    const st = await getAuthState(context.env, context.request);
    return jsonResponse({ ok: true, version: VERSION, ...st });
  } catch (e) {
    return serverError('AUTH_STATE_FAILED', e);
  }
}

export async function onRequestPost(context) {
  const { env, request } = context;
  if (!isAllowedOrigin(request, env)) {
    return errorResponse('BAD_ORIGIN', '허용되지 않은 출처의 요청입니다. (동일 오리진만 허용)', 403);
  }
  if (!isJsonContentType(request)) {
    return errorResponse('UNSUPPORTED_MEDIA_TYPE', 'Content-Type: application/json 이 필요합니다.', 415);
  }
  const parsed = await readJsonObject(request);
  if (parsed.error) return parsed.error;
  const body = parsed.body;
  const action = body.action;

  try {
    if (action === 'logout') {
      const st = await getAuthState(env, request);
      // 응답 쿠키만 지우고 요청 쿠키를 다시 보지는 않으므로, 로그아웃 직후 상태는 미인증으로 명시한다.
      const next = { ...st, authenticated: false, can_write: st.configured ? false : true };
      return jsonResponse({ ok: true, message: '관리자 로그아웃했습니다.', ...next }, 200, {
        'Set-Cookie': clearSessionCookieHeader(),
      });
    }
    if (action === 'login') {
      if (!isPasswordConfigured(env)) {
        return jsonResponse({
          ok: true, mode: 'open', configured: false, authenticated: false, can_write: true,
          message: '관리자 비밀번호가 설정되지 않아 별도 로그인이 필요 없습니다. (자동매매 전용 · 설정 보호: 비밀번호 미설정)',
        });
      }
      if (typeof body.password !== 'string' || !body.password) {
        return errorResponse('INVALID_CREDENTIALS', '비밀번호를 입력해 주세요.', 400);
      }
      if (body.password.length > 256) {
        return errorResponse('INVALID_CREDENTIALS', '비밀번호가 올바르지 않습니다.', 401);
      }
      const ok = await verifyPassword(env, body.password);
      if (!ok) {
        await new Promise((r) => setTimeout(r, 350));
        await logAdminAudit(env, request, 'LOGIN_FAIL', '관리자 로그인 실패');
        return errorResponse('INVALID_CREDENTIALS', '비밀번호가 올바르지 않습니다.', 401);
      }
      const ttl = sessionTtlSeconds();
      const token = await createSessionToken(env, ttl);
      await logAdminAudit(env, request, 'LOGIN', '관리자 로그인');
      return jsonResponse({
        ok: true, mode: 'protected', configured: true, authenticated: true, can_write: true,
        message: '관리자 로그인되었습니다.',
      }, 200, { 'Set-Cookie': sessionCookieHeader(token, ttl) });
    }
    return errorResponse('UNKNOWN_ACTION', `알 수 없는 action: ${action}`, 400);
  } catch (e) {
    return serverError('AUTH_ACTION_FAILED', e);
  }
}
