// 리스크 안전장치 API — 기준 조회·변경, 일시정지·재개, 체결 현실성(슬리피지) 설정
import {
  VERSION, MANAGED_IDS, DEFAULT_RISK_RULES, SCHEDULE, normalizeRules, kstIso,
  jsonResponse, errorResponse, readSettings,
} from '../_lib/domain.js';
import { loadCore } from '../_lib/forward.js';

async function getPrice(env) {
  const snap = await env.DB.prepare('SELECT price_krw FROM forward_daily_snapshots ORDER BY trade_date DESC LIMIT 1').all();
  if (snap.results && snap.results.length) return Number(snap.results[0].price_krw);
  const d = await env.DB.prepare('SELECT gold_krw FROM daily_prices ORDER BY trade_date DESC LIMIT 1').all();
  return d.results && d.results.length ? Number(d.results[0].gold_krw) : null;
}

async function buildPayload(env) {
  const core = await loadCore(env);
  return {
    ok: true, version: VERSION, kstNow: kstIso(),
    rules: core.rules,
    rules_by_strategy: core.rulesByStrategy,
    defaults: DEFAULT_RISK_RULES,
    settings: core.settings,
    states: core.risk_states,
    events: core.risk_events,
    schedule: SCHEDULE,
  };
}

export async function onRequestGet(context) {
  try {
    return jsonResponse(await buildPayload(context.env));
  } catch (e) {
    return errorResponse('RISK_LOAD_FAILED', String(e && e.message || e), 500);
  }
}

function clampNum(v, lo, hi) {
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  if (n < lo || n > hi) return null;
  return n;
}

export async function onRequestPost(context) {
  const { env, request } = context;
  let body;
  try { body = await request.json(); } catch (e) { return errorResponse('BAD_JSON', 'JSON 본문이 필요합니다.', 400); }
  const action = body.action;
  const now = kstIso();

  try {
    if (action === 'update_rules') {
      const cur = normalizeRules((await env.DB.prepare('SELECT * FROM risk_rules LIMIT 1').all()).results?.[0] || {});
      const r = body.rules || {};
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
      if (r.liquidate_on_pause !== undefined) next.liquidate_on_pause = Number(r.liquidate_on_pause) ? 1 : 0;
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
      return jsonResponse({ ok: true, message: '리스크 기준을 저장했습니다.', data: await buildPayload(env) });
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
      return jsonResponse({ ok: true, message: '리스크 기준을 기본값으로 되돌렸습니다.', data: await buildPayload(env) });
    }

    if (action === 'update_settings') {
      const s = body.settings || {};
      const cur = await readSettings(env);
      const next = { ...cur };
      if (s.slippage_enabled !== undefined) next.slippage_enabled = !!s.slippage_enabled;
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
      return jsonResponse({ ok: true, message: '체결 현실성 설정을 저장했습니다.', data: await buildPayload(env) });
    }

    const targets = action === 'pause' || action === 'resume'
      ? (body.strategy_id === 'all' ? MANAGED_IDS : [body.strategy_id])
      : [];
    if ((action === 'pause' || action === 'resume') && !targets.every((t) => MANAGED_IDS.includes(t))) {
      return errorResponse('INVALID_STRATEGY', '대상은 ai_signal, fee_guard, momentum_dca 중 하나여야 합니다.', 400);
    }

    if (action === 'pause') {
      const reason = (body.reason || '사용자 수동 일시정지 (자동매매 중단)').slice(0, 200);
      const stmts = [];
      for (const sid of targets) {
        stmts.push(env.DB.prepare(
          `UPDATE forward_accounts SET paused=1, pause_code='MANUAL', pause_reason=?, paused_at=?, status='PAUSED', updated_at=? WHERE strategy_id=?`
        ).bind(reason, now, now, sid));
        stmts.push(env.DB.prepare(
          `INSERT INTO risk_events (strategy_id, event_at, trade_date, event_type, code, message, details_json)
           VALUES (?, ?, NULL, 'PAUSE', 'PAUSE_MANUAL', ?, '{}')`
        ).bind(sid, now, reason));
      }
      await env.DB.batch(stmts);
      return jsonResponse({ ok: true, message: targets.length > 1 ? '자동매매 봇 3종을 일시정지했습니다.' : '자동매매를 일시정지했습니다.', data: await buildPayload(env) });
    }

    if (action === 'resume') {
      const price = await getPrice(env);
      const stmts = [];
      const updated = [];
      for (const sid of targets) {
        const row = (await env.DB.prepare('SELECT * FROM forward_accounts WHERE strategy_id=?').bind(sid).all()).results?.[0];
        if (!row) continue;
        const equity = price ? Number(row.cash_krw) + Number(row.grams) * price : Number(row.peak_equity || row.initial_capital);
        stmts.push(env.DB.prepare(
          `UPDATE forward_accounts SET paused=0, pause_code=NULL, pause_reason=NULL, paused_at=NULL,
             cooldown_days_left=0, consecutive_stops=0, defensive=0, status='NORMAL',
             risk_baseline_equity=?, peak_equity=?, resumed_at=?, updated_at=? WHERE strategy_id=?`
        ).bind(equity, equity, now, now, sid));
        stmts.push(env.DB.prepare(
          `INSERT INTO risk_events (strategy_id, event_at, trade_date, event_type, code, message, details_json)
           VALUES (?, ?, NULL, 'RESUME', 'RESUME', ?, ?)`
        ).bind(sid, now, `자동매매 재개 — 현재 자산 ${Math.round(equity).toLocaleString('ko-KR')}원을 새 손익·고점 기준선으로 설정`,
          JSON.stringify({ baseline_equity: equity, price })));
        updated.push(sid);
      }
      if (!updated.length) return errorResponse('NOT_FOUND', '대상 봇 계좌를 찾지 못했습니다.', 404);
      await env.DB.batch(stmts);
      return jsonResponse({
        ok: true,
        message: '자동매매를 재개했습니다. 현재 자산을 새 기준선으로 설정해 안전장치를 다시 감시합니다.',
        data: await buildPayload(env),
      });
    }

    return errorResponse('UNKNOWN_ACTION', `알 수 없는 action: ${action}`, 400);
  } catch (e) {
    return errorResponse('RISK_ACTION_FAILED', String(e && e.message || e), 500);
  }
}
