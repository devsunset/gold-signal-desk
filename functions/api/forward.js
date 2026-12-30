// 포워드 테스트 리더보드 API — 오늘부터 앞으로 쌓이는 실전 기록
//  - 비로그인: 공용 벤치마크(1,000만 원, 누구나 조회)
//  - 로그인(v2.4.0): 내 실제 자동매매 계좌(user_auto_*) — 본인 시드·목표 익절률·매매 성향으로 운용(공용은 benchmark 비교용 요약)
// v2.3.0 — 접속 시 미처리 거래일 단계를 소급 보정(runCatchUp)한 뒤 응답한다(멱등·실패해도 화면은 정상 응답).
import { buildForwardPayload } from '../_lib/forward.js';
import { runCatchUp } from '../_lib/catchup.js';
import { jsonResponse, serverError } from '../_lib/domain.js';
import { getSessionUser } from '../_lib/auth.js';
import { ensureUserAutoAccounts } from '../_lib/user_auto.js';

export async function onRequestGet(context) {
  try {
    const { env } = context;
    const user = await getSessionUser(env, context.request);
    if (user) {
      try { await ensureUserAutoAccounts(env, user); } catch (e) {
        try { console.error('[USER_AUTO_ENSURE_SKIPPED]', e && e.message ? e.message : e); } catch (_) { /* ignore */ }
      }
    }
    let catchup = null;
    try {
      catchup = await runCatchUp(env, { userId: user ? user.id : null });
    } catch (e) {
      catchup = null;
      try { console.error('[CATCHUP_SKIPPED]', e && e.message ? e.message : e); } catch (_) { /* ignore */ }
    }
    const payload = await buildForwardPayload(env, user);
    if (catchup) payload.catchup = catchup;
    return jsonResponse(payload);
  } catch (e) {
    return serverError('FORWARD_FAILED', e);
  }
}
