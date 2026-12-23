// 포워드 테스트 리더보드 API — 오늘부터 앞으로 쌓이는 실전 기록(공용 벤치마크, 누구나 조회)
// 로그인 상태면 응답에 본인 user_bot_states(my_bot_states · my_paused)를 병합한다.
import { buildForwardPayload } from '../_lib/forward.js';
import { jsonResponse, serverError } from '../_lib/domain.js';
import { getSessionUser } from '../_lib/auth.js';

export async function onRequestGet(context) {
  try {
    const user = await getSessionUser(context.env, context.request);
    return jsonResponse(await buildForwardPayload(context.env, user));
  } catch (e) {
    return serverError('FORWARD_FAILED', e);
  }
}
