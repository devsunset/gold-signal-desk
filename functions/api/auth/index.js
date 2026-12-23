// /api/auth — 호환 별칭: GET 은 /api/auth/me 와 동일, POST 는 action(login|register|logout) 로 각 핸들러에 위임
import { onRequestGet as meGet } from './me.js';
import { onRequestPost as loginPost } from './login.js';
import { onRequestPost as registerPost } from './register.js';
import { onRequestPost as logoutPost } from './logout.js';
import { errorResponse, serverError } from '../../_lib/domain.js';
import { guardWrite } from '../../_lib/auth.js';

export async function onRequestGet(context) {
  return meGet(context);
}

export async function onRequestPost(context) {
  try {
    // action 을 읽기 위해 본문을 한 번만 소비하도록, 라우팅은 본문 텍스트를 복제한 요청으로 넘긴다.
    const text = await context.request.clone().text();
    let action = '';
    try { action = JSON.parse(text).action; } catch (e) { action = ''; }
    if (action === 'login') return loginPost(context);
    if (action === 'register') return registerPost(context);
    if (action === 'logout') return logoutPost(context);
    const gate = await guardWrite(context);
    if (gate.error) return gate.error;
    return errorResponse('UNKNOWN_ACTION', 'action 은 login · register · logout 중 하나여야 합니다.', 400);
  } catch (e) {
    return serverError('AUTH_ACTION_FAILED', e);
  }
}
