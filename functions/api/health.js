// 헬스 체크
import { VERSION, kstIso, jsonResponse } from '../_lib/domain.js';

export async function onRequestGet() {
  return jsonResponse({ ok: true, app: 'gold-signal-desk', version: VERSION, kstNow: kstIso() });
}
