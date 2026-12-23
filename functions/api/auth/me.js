// GET /api/auth/me — 현재 로그인 사용자 { user: { id, username, display_name } | null }
import { VERSION, jsonResponse, serverError } from '../../_lib/domain.js';
import { getSessionUser } from '../../_lib/auth.js';

export async function onRequestGet(context) {
  try {
    const user = await getSessionUser(context.env, context.request);
    return jsonResponse({ ok: true, version: VERSION, user: user || null }, 200, { 'Cache-Control': 'no-store' });
  } catch (e) {
    return serverError('AUTH_ME_FAILED', e);
  }
}
