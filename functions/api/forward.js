// 포워드 테스트 리더보드 API — 오늘부터 앞으로 쌓이는 실전 기록
import { buildForwardPayload } from '../_lib/forward.js';
import { jsonResponse, errorResponse } from '../_lib/domain.js';

export async function onRequestGet(context) {
  try {
    return jsonResponse(await buildForwardPayload(context.env));
  } catch (e) {
    return errorResponse('FORWARD_FAILED', String(e && e.message || e), 500);
  }
}
