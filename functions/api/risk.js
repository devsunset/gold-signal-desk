// 리스크 안전장치 API — 기준 조회·변경, 일시정지·재개(내 상태), 체결 현실성(슬리피지) 설정
// 쓰기(POST)는 guardUserWrite(동일 오리진 · application/json · 로그인 세션 필수 → 미로그인 401)로 보호된다.
// 일시정지·재개는 user_bot_states 의 본인 행만 변경한다(공용 forward_accounts 는 읽기 전용 벤치마크).
import {
  VERSION, MANAGED_IDS, DEFAULT_RISK_RULES, SCHEDULE, normalizeRules, kstIso,
  jsonResponse, errorResponse, serverError, readSettings,
  DEFAULT_MORNING_TP_ENABLED, DEFAULT_MORNING_TP_PCT, MORNING_TP_MIN_PCT, MORNING_TP_MAX_PCT,
  RISK_PROFILES, normalizeRiskProfile,
} from '../_lib/domain.js';
import { loadCore } from '../_lib/forward.js';
import { profileOptions, ensureUserAutoAccounts } from '../_lib/user_auto.js';
import { guardUserWrite, getSessionUser, logAdminAudit } from '../_lib/auth.js';

async function buildPayload(env, user = null) {
  const core = await loadCore(env, user);
  return {
    ok: true, version: VERSION, kstNow: kstIso(),
    account_scope: core.account_scope || 'benchmark',
    // v2.1.2 — 로그인 사용자 initial_seed 기준 환산 정보(risk states 의 금액도 같이 환산됨)
    seed_scale: core.seed_scale,
    display_seed: core.display_seed,
    base_seed: core.base_seed,
    user_seed: core.user_seed,
    rules: core.rules,
    rules_by_strategy: core.rulesByStrategy,
    defaults: DEFAULT_RISK_RULES,
    settings: core.settings,
    states: core.risk_states,
    events: core.risk_events,
    schedule: SCHEDULE,
    user: user ? { id: user.id, username: user.username, display_name: user.display_name } : null,
    my_bot_states: core.my_bot_states,
    morning_tp: core.morning_tp,
    auto_settings: core.auto_settings || null,
    profile_options: profileOptions(),
  };
}

export async function onRequestGet(context) {
  try {
    const user = await getSessionUser(context.env, context.request);
    return jsonResponse(await buildPayload(context.env, user));
  } catch (e) {
    return serverError('RISK_LOAD_FAILED', e);
  }
}

function clampNum(v, lo, hi) {
  // JSON 숫자(number)만 허용 — 문자열·불리언·배열의 Number() 강제 변환(true→1, [1]→1 등) 차단
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  if (v < lo || v > hi) return null;
  return v;
}

export async function onRequestPost(context) {
  const { env, request } = context;
  const gate = await guardUserWrite(context);
  if (gate.error) return gate.error;
  const body = gate.body;
  const user = gate.user;
  const action = body.action;
  const now = kstIso();

  try {
    if (action === 'update_rules') {
      if (!body.rules || typeof body.rules !== 'object' || Array.isArray(body.rules)) {
        return errorResponse('INVALID_RULE', 'rules 객체가 필요합니다.', 400);
      }
      const cur = normalizeRules((await env.DB.prepare('SELECT * FROM risk_rules LIMIT 1').all()).results?.[0] || {});
      const r = body.rules;
      const next = { ...cur };
      const checks = [
        ['circuit_loss_pct', 1, 20], ['circuit_mdd_pct', 1, 30], ['defensive_loss_pct', 0.5, 15],
        ['defensive_size_cut_pct', 10, 90], ['fee_brake_pct', 0.5, 5], ['fee_brake_score_boost', 0, 30],
      ];
      for (const [k, lo, hi] of checks) {
        if (r[k] !== undefined) {
          const v = clampNum(r[k], lo, hi);
          if (v === null) return errorResponse('INVALID_RULE', `${k} 값은 ${lo}~${hi} 범위여야 합니다.`, 400);
          next[k] = v;
        }
      }
      const ints = [['max_consecutive_stops', 1, 5], ['cooldown_days', 1, 10], ['fee_window_days', 5, 60]];
      for (const [k, lo, hi] of ints) {
        if (r[k] !== undefined) {
          const v = clampNum(r[k], lo, hi);
          if (v === null || !Number.isInteger(v)) return errorResponse('INVALID_RULE', `${k} 값은 ${lo}~${hi} 정수여야 합니다.`, 400);
          next[k] = v;
        }
      }
      if (r.liquidate_on_pause !== undefined) {
        const lv = r.liquidate_on_pause;
        if (!(typeof lv === 'boolean' || lv === 0 || lv === 1)) {
          return errorResponse('INVALID_RULE', 'liquidate_on_pause 는 true/false 또는 0/1 이어야 합니다.', 400);
        }
        next.liquidate_on_pause = lv ? 1 : 0;
      }
      if (next.defensive_loss_pct >= next.circuit_loss_pct) {
        return errorResponse('INVALID_RULE', '방어 모드 기준(-%)은 서킷브레이커 총 손실 기준(-%)보다 작아야 합니다.', 400);
      }
      const stmts = MANAGED_IDS.map((sid) => env.DB.prepare(
        `UPDATE risk_rules SET max_consecutive_stops=?, cooldown_days=?, defensive_loss_pct=?,
           defensive_size_cut_pct=?, circuit_loss_pct=?, circuit_mdd_pct=?, fee_window_days=?,
           fee_brake_pct=?, fee_brake_score_boost=?, liquidate_on_pause=?, updated_at=? WHERE strategy_id=?`
      ).bind(next.max_consecutive_stops, next.cooldown_days, next.defensive_loss_pct,
        next.defensive_size_cut_pct, next.circuit_loss_pct, next.circuit_mdd_pct, next.fee_window_days,
        next.fee_brake_pct, next.fee_brake_score_boost, next.liquidate_on_pause, now, sid));
      stmts.push(env.DB.prepare(
        `INSERT INTO risk_events (strategy_id, event_at, trade_date, event_type, code, message, details_json)
         VALUES ('ALL', ?, NULL, 'RULE', 'RULE_UPDATE', ?, ?)`
      ).bind(now, `리스크 기준 변경: 총손실 -${next.circuit_loss_pct}% / MDD -${next.circuit_mdd_pct}% 정지, 방어 -${next.defensive_loss_pct}% (매수 ${next.defensive_size_cut_pct}% 축소), 연속손절 ${next.max_consecutive_stops}회→쿨다운 ${next.cooldown_days}일, 수수료 ${next.fee_window_days}거래일 ${next.fee_brake_pct}% 초과 시 보수 모드(+${next.fee_brake_score_boost}점)${next.liquidate_on_pause ? ' · 정지 시 전량 현금화' : ''}`, JSON.stringify(next)));
      await env.DB.batch(stmts);
      await logAdminAudit(env, request, 'RISK_RULES_UPDATE', `user=${user.username} ${JSON.stringify(next)}`);
      return jsonResponse({ ok: true, message: '리스크 기준을 저장했습니다.', data: await buildPayload(env, user) });
    }

    if (action === 'reset_rules') {
      const d = DEFAULT_RISK_RULES;
      const stmts = MANAGED_IDS.map((sid) => env.DB.prepare(
        `UPDATE risk_rules SET max_consecutive_stops=?, cooldown_days=?, defensive_loss_pct=?,
           defensive_size_cut_pct=?, circuit_loss_pct=?, circuit_mdd_pct=?, fee_window_days=?,
           fee_brake_pct=?, fee_brake_score_boost=?, liquidate_on_pause=?, updated_at=? WHERE strategy_id=?`
      ).bind(d.max_consecutive_stops, d.cooldown_days, d.defensive_loss_pct, d.defensive_size_cut_pct,
        d.circuit_loss_pct, d.circuit_mdd_pct, d.fee_window_days, d.fee_brake_pct, d.fee_brake_score_boost,
        d.liquidate_on_pause, now, sid));
      stmts.push(env.DB.prepare(
        `INSERT INTO risk_events (strategy_id, event_at, trade_date, event_type, code, message, details_json)
         VALUES ('ALL', ?, NULL, 'RULE', 'RULE_RESET', '리스크 기준을 기본값으로 되돌림', ?)`
      ).bind(now, JSON.stringify(d)));
      await env.DB.batch(stmts);
      await logAdminAudit(env, request, 'RISK_RULES_RESET', `user=${user.username} 기본값 복원`);
      return jsonResponse({ ok: true, message: '리스크 기준을 기본값으로 되돌렸습니다.', data: await buildPayload(env, user) });
    }

    if (action === 'update_settings') {
      if (!body.settings || typeof body.settings !== 'object' || Array.isArray(body.settings)) {
        return errorResponse('INVALID_SETTING', 'settings 객체가 필요합니다.', 400);
      }
      const s = body.settings;
      const cur = await readSettings(env);
      const next = { ...cur };
      if (s.slippage_enabled !== undefined) {
        if (typeof s.slippage_enabled !== 'boolean') {
          return errorResponse('INVALID_SETTING', 'slippage_enabled 는 true 또는 false (boolean) 여야 합니다.', 400);
        }
        next.slippage_enabled = s.slippage_enabled;
      }
      if (s.slippage_pct !== undefined) {
        const v = clampNum(s.slippage_pct, 0, 1);
        if (v === null) return errorResponse('INVALID_SETTING', '슬리피지는 0~1% 범위여야 합니다.', 400);
        next.slippage_pct = v;
      }
      if (s.slippage_min_krw !== undefined) {
        const v = clampNum(s.slippage_min_krw, 0, 1000);
        if (v === null || !Number.isInteger(v)) return errorResponse('INVALID_SETTING', '최소 슬리피지는 0~1000원 정수여야 합니다.', 400);
        next.slippage_min_krw = v;
      }
      if (s.open_check_gap_pct !== undefined) {
        const v = clampNum(s.open_check_gap_pct, 0.5, 5);
        if (v === null) return errorResponse('INVALID_SETTING', '개장 급변 가드는 0.5~5% 범위여야 합니다.', 400);
        next.open_check_gap_pct = v;
      }
      const vals = {
        slippage_enabled: next.slippage_enabled ? '1' : '0',
        slippage_pct: String(next.slippage_pct),
        slippage_min_krw: String(next.slippage_min_krw),
        open_check_gap_pct: String(next.open_check_gap_pct),
      };
      const stmts = Object.entries(vals).map(([k, v]) => env.DB.prepare(
        `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`).bind(k, v, now));
      stmts.push(env.DB.prepare(
        `INSERT INTO risk_events (strategy_id, event_at, trade_date, event_type, code, message, details_json)
         VALUES ('ALL', ?, NULL, 'SETTING', 'SETTING_UPDATE', ?, ?)`
      ).bind(now, `체결 현실성 설정 변경: 슬리피지 ${next.slippage_enabled ? 'ON' : 'OFF'} ${next.slippage_pct}% (최소 ${next.slippage_min_krw}원), 개장 급변 가드 ±${next.open_check_gap_pct}%`, JSON.stringify(vals)));
      await env.DB.batch(stmts);
      await logAdminAudit(env, request, 'RISK_SETTINGS_UPDATE', `user=${user.username} ${JSON.stringify(vals)}`);
      return jsonResponse({ ok: true, message: '체결 현실성 설정을 저장했습니다.', data: await buildPayload(env, user) });
    }

    if (action === 'pause' || action === 'resume') {
      // 일시정지·재개는 공용 forward_accounts 를 건드리지 않고, 로그인한 사용자 본인의 user_bot_states 행만 변경한다.
      let targets;
      if (body.strategy_id === 'all') targets = MANAGED_IDS.slice();
      else if (typeof body.strategy_id === 'string' && MANAGED_IDS.includes(body.strategy_id)) targets = [body.strategy_id];
      else return errorResponse('INVALID_STRATEGY', '대상은 all, ai_signal, fee_guard, momentum_dca 중 하나여야 합니다.', 400);

      const rowsRes = await env.DB.prepare('SELECT bot_id, paused FROM user_bot_states WHERE user_id = ?').bind(user.id).all();
      const bySid = {};
      (rowsRes.results || []).forEach((r) => { bySid[r.bot_id] = r; });

      if (action === 'pause') {
        const reason = (typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : '사용자 수동 일시정지 (자동매매 중단)').slice(0, 200);
        const stmts = [];
        const updated = [], skipped = [];
        for (const sid of targets) {
          const row = bySid[sid];
          if (row && Number(row.paused) === 1) { skipped.push({ strategy_id: sid, reason: 'already_paused' }); continue; }
          stmts.push(env.DB.prepare(
            `INSERT INTO user_bot_states (user_id, bot_id, paused, custom_note, updated_at) VALUES (?, ?, 1, ?, ?)
             ON CONFLICT(user_id, bot_id) DO UPDATE SET paused=1, custom_note=excluded.custom_note, updated_at=excluded.updated_at`
          ).bind(user.id, sid, reason, now));
          updated.push(sid);
        }
        if (updated.length) {
          await env.DB.batch(stmts);
          await logAdminAudit(env, request, 'USER_BOT_PAUSE', `user=${user.username} ${updated.join(',')} : ${reason}`);
        }
        const msg = updated.length
          ? (updated.length > 1 ? '내 계정의 자동매매 봇 3종을 일시정지했습니다.' : '내 계정의 자동매매를 일시정지했습니다.')
          : '이미 일시정지 상태여서 새로 기록하지 않았습니다.';
        return jsonResponse({ ok: true, message: msg, updated, skipped, data: await buildPayload(env, user) });
      }

      // resume — 내 상태가 paused=1 인 봇에만 적용된다.
      const stmts = [];
      const updated = [], skipped = [];
      for (const sid of targets) {
        const row = bySid[sid];
        if (!row || Number(row.paused) !== 1) {
          skipped.push({ strategy_id: sid, reason: 'not_paused' });
          continue;
        }
        stmts.push(env.DB.prepare(
          `UPDATE user_bot_states SET paused=0, custom_note=NULL, updated_at=? WHERE user_id=? AND bot_id=? AND paused=1`
        ).bind(now, user.id, sid));
        updated.push(sid);
      }
      if (!updated.length) {
        return errorResponse('NOT_PAUSED',
          targets.length > 1
            ? '일시정지한 봇이 없어 재개할 봇이 없습니다.'
            : '이 봇은 일시정지 상태가 아니어서 재개할 수 없습니다.',
          409, { skipped });
      }
      await env.DB.batch(stmts);
      await logAdminAudit(env, request, 'USER_BOT_RESUME', `user=${user.username} ${updated.join(',')}`);
      const skipNote = skipped.length ? ` (일시정지 상태가 아닌 봇 ${skipped.length}개는 건너뜀)` : '';
      return jsonResponse({
        ok: true,
        message: `내 계정의 자동매매를 재개했습니다.${skipNote}`,
        updated, skipped,
        data: await buildPayload(env, user),
      });
    }

    if (action === 'set_morning_tp' || action === 'SET_MORNING_TP') {
      // v2.1.0 — 아침 급등 목표가 익절 설정. 반드시 로그인한 본인(session.user.id)의 user_bot_states 행만 변경한다.
      // v2.4.0 — 자동매매 관점 이름 target_gain_enabled / target_gain_pct 도 같은 설정의 별칭으로 받는다.
      const rawTarget = body.bot_id !== undefined ? body.bot_id : body.strategy_id;
      let targets;
      if (rawTarget === undefined || rawTarget === null || rawTarget === 'all') targets = MANAGED_IDS.slice();
      else if (typeof rawTarget === 'string' && MANAGED_IDS.includes(rawTarget)) targets = [rawTarget];
      else return errorResponse('INVALID_BOT', '대상은 all, ai_signal, fee_guard, momentum_dca 중 하나여야 합니다.', 400);

      const rawEnabled = body.morning_tp_enabled !== undefined ? body.morning_tp_enabled : body.target_gain_enabled;
      const rawPct = body.morning_tp_pct !== undefined ? body.morning_tp_pct : body.target_gain_pct;
      let enabled = null;
      if (rawEnabled !== undefined) {
        const ev = rawEnabled;
        if (!(typeof ev === 'boolean' || ev === 0 || ev === 1)) {
          return errorResponse('INVALID_MORNING_TP', 'morning_tp_enabled 는 true/false 또는 0/1 이어야 합니다.', 400);
        }
        enabled = ev ? 1 : 0;
      }
      let pct = null;
      if (rawPct !== undefined) {
        const v = clampNum(rawPct, MORNING_TP_MIN_PCT, MORNING_TP_MAX_PCT);
        if (v === null) {
          return errorResponse('INVALID_MORNING_TP', `아침 급등 목표가는 ${MORNING_TP_MIN_PCT}~${MORNING_TP_MAX_PCT}% 범위여야 합니다.`, 400);
        }
        pct = Math.round(v * 100) / 100;
      }
      if (enabled === null && pct === null) {
        return errorResponse('INVALID_MORNING_TP', 'morning_tp_enabled 또는 morning_tp_pct 중 하나가 필요합니다.', 400);
      }

      const rowsRes = await env.DB.prepare('SELECT bot_id, morning_tp_enabled, morning_tp_pct FROM user_bot_states WHERE user_id = ?').bind(user.id).all();
      const bySid = {};
      (rowsRes.results || []).forEach((r) => { bySid[r.bot_id] = r; });
      const stmts = [];
      const saved = [];
      for (const sid of targets) {
        const cur = bySid[sid];
        const curEn = cur && cur.morning_tp_enabled !== null && cur.morning_tp_enabled !== undefined ? Number(cur.morning_tp_enabled) : (DEFAULT_MORNING_TP_ENABLED ? 1 : 0);
        const curPct = cur && cur.morning_tp_pct !== null && cur.morning_tp_pct !== undefined && Number.isFinite(Number(cur.morning_tp_pct))
          ? Number(cur.morning_tp_pct) : DEFAULT_MORNING_TP_PCT;
        const nextEn = enabled === null ? curEn : enabled;
        const nextPct = pct === null ? curPct : pct;
        // 새 행이면 paused=0 으로 생성, 기존 행이면 paused·custom_note 는 그대로 두고 목표가 컬럼만 갱신한다.
        stmts.push(env.DB.prepare(
          `INSERT INTO user_bot_states (user_id, bot_id, paused, custom_note, morning_tp_enabled, morning_tp_pct, updated_at)
           VALUES (?, ?, 0, NULL, ?, ?, ?)
           ON CONFLICT(user_id, bot_id) DO UPDATE SET
             morning_tp_enabled=excluded.morning_tp_enabled, morning_tp_pct=excluded.morning_tp_pct, updated_at=excluded.updated_at`
        ).bind(user.id, sid, nextEn, nextPct, now));
        saved.push({ bot_id: sid, morning_tp_enabled: nextEn, morning_tp_pct: nextPct });
      }
      await env.DB.batch(stmts);
      await logAdminAudit(env, request, 'USER_MORNING_TP_UPDATE', `user=${user.username} ${JSON.stringify(saved)}`);
      const head = saved[0];
      const who = targets.length > 1 ? '자동매매 봇 3종 ' : '';
      const message = head.morning_tp_enabled
        ? `${who}아침 급등 목표가를 +${head.morning_tp_pct}%로 저장했습니다.`
        : `${who}아침 급등 목표 익절을 꺼 두었습니다.`;
      return jsonResponse({ ok: true, message, updated: saved, data: await buildPayload(env, user) });
    }

    if (action === 'set_risk_profile' || action === 'SET_RISK_PROFILE') {
      // v2.4.0 — 내 자동매매 매매 성향(conservative | balanced | aggressive). 본인(user_id)의 user_auto_settings 만 변경한다.
      const raw = body.risk_profile !== undefined ? body.risk_profile : body.profile;
      if (typeof raw !== 'string' || !RISK_PROFILES.includes(raw.trim().toLowerCase())) {
        return errorResponse('INVALID_PROFILE', '매매 성향은 conservative(보수적) · balanced(균형) · aggressive(적극적) 중 하나여야 합니다.', 400);
      }
      const profile = normalizeRiskProfile(raw);
      await ensureUserAutoAccounts(env, user);
      await env.DB.prepare('UPDATE user_auto_settings SET risk_profile = ?, updated_at = ? WHERE user_id = ?').bind(profile, now, user.id).run();
      await logAdminAudit(env, request, 'USER_RISK_PROFILE', `user=${user.username} profile=${profile}`);
      const label = { conservative: '보수적', balanced: '균형', aggressive: '적극적' }[profile];
      return jsonResponse({ ok: true, risk_profile: profile, message: `매매 성향을 '${label}'으로 저장했습니다. 내 자동매매 봇 3종의 매수 기준이 이 성향으로 바뀝니다.`, data: await buildPayload(env, user) });
    }

    return errorResponse('UNKNOWN_ACTION', `알 수 없는 action: ${typeof action === 'string' ? action.slice(0, 40) : typeof action}`, 400);
  } catch (e) {
    return serverError('RISK_ACTION_FAILED', e);
  }
}
