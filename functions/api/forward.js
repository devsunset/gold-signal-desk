// 포워드 테스트 리더보드 API — 오늘부터 앞으로 쌓이는 실전 기록(공용 벤치마크, 누구나 조회)
// 로그인 상태면 응답에 본인 user_bot_states(my_bot_states · my_paused)를 병합한다.
// v2.3.0 — 접속 시 미처리 거래일 단계를 소급 보정(runCatchUp)한 뒤 응답한다(멱등·실패해도 화면은 정상 응답).
import { buildForwardPayload } from '../_lib/forward.js';
import { runCatchUp } from '../_lib/catchup.js';
import { jsonResponse, serverError } from '../_lib/domain.js';
import { getSessionUser } from '../_lib/auth.js';

export async function onRequestGet(context) {
  try {
    let catchup = null;
    try {
      catchup = await runCatchUp(context.env);
    } catch (e) {
      catchup = null;
      try { console.error('[CATCHUP_SKIPPED]', e && e.message ? e.message : e); } catch (_) { /* ignore */ }
    }
    const user = await getSessionUser(context.env, context.request);
    const payload = await buildForwardPayload(context.env, user);
    if (catchup) payload.catchup = catchup;
    return jsonResponse(payload);
  } catch (e) {
    return serverError('FORWARD_FAILED', e);
  }
}
