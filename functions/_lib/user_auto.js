// gold-signal-desk v2.4.0 — 로그인 사용자별 '진짜' 자동매매 계좌 (JS: Pages Functions · 접속 시 소급 보정 · API 페이로드)
//
//  - v2.3.0 까지 로그인 사용자의 자동매매 화면은 공용 1,000만 원 벤치마크(forward_accounts)를 ×배율 환산 표시만 했다.
//    v2.4.0 부터 사용자 본인 시드 · 본인 목표 익절률(user_bot_states.morning_tp_*) · 본인 매매 성향(user_auto_settings.risk_profile)으로
//    실제로 운용·체결·정산하는 사용자별 계좌(user_auto_accounts · user_auto_trades · user_auto_snapshots · user_auto_runs)를 둔다.
//  - scripts/user_auto.py(파이프라인 Python) 와 같은 규칙·같은 잠금(pipeline_claims job='utrade:{uid}' / 'usettle:{uid}')·
//    같은 완료 기록(user_auto_runs)을 공유해 어느 쪽이 먼저 돌아도 같은 거래일에 두 번 체결·정산하지 않는다.
//  - 가짜 매매 금지: 장전 예측(forward_predictions)이 있는 거래일만 처리하고 start_date 이전 날짜는 건드리지 않는다.
import {
  AUTO_BOTS, AUTO_MANAGED, STRATEGY_IDS, STRATEGY_META, STATUS_LABELS, SCHEDULE,
  normalizeRules, mddPct, kstDateStr, kstIso, kstParts, readSettings,
  computeAutoStartDate, isKrxTradingDay,
  DEFAULT_INITIAL_CAPITAL, DEFAULT_RISK_RULES, DEFAULT_MORNING_TP_ENABLED, DEFAULT_MORNING_TP_PCT,
  MORNING_TP_MIN_PCT, MORNING_TP_MAX_PCT, RISK_PROFILES, RISK_PROFILE_LABELS, RISK_PROFILE_THRESHOLDS,
  RISK_PROFILE_BACKTEST, normalizeRiskProfile, riskProfileParams, riskProfileThresholds,
  roundTick, DEFAULT_OPEN_GAP_GUARD_PCT,
} from './domain.js';
import {
  marketValue, evaluateRisk, registerSellOutcome, cooldownStartedToday, endOfDayCooldown, currentStatus,
  decideAction, executeAction, mergeRiskRules,
} from '../../public/engine.js';

const MORNING_CHECK_FROM_MIN = 9 * 60 + 30;
const MORNING_CHECK_TO_MIN = 10 * 60 + 30;
const CLAIM_TTL_MS = 15 * 60 * 1000;

function round2(n) { return Math.round(Number(n || 0) * 100) / 100; }
function round4(n) { return Math.round(Number(n || 0) * 10000) / 10000; }
function safeJson(s, fb) { try { return s ? JSON.parse(s) : fb; } catch (e) { return fb; } }

export function isMorningCheckTime(checkedAt) {
  if (!checkedAt) return false;
  const t = Date.parse(String(checkedAt));
  if (!Number.isFinite(t)) return false;
  const p = kstParts(new Date(t));
  const mins = p.hh * 60 + p.mm;
  return mins >= MORNING_CHECK_FROM_MIN && mins <= MORNING_CHECK_TO_MIN;
}

export async function loadUserSeed(env, user) {
  if (!user || !user.id) return DEFAULT_INITIAL_CAPITAL;
  try {
    const row = await env.DB.prepare('SELECT initial_seed FROM user_manual_accounts WHERE user_id = ?').bind(user.id).first();
    const n = Number(row && row.initial_seed);
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_INITIAL_CAPITAL;
  } catch (e) { return DEFAULT_INITIAL_CAPITAL; }
}

/** user_bot_states — 사용자별 봇 일시정지 · 목표 익절률 (0005 이전 컬럼 없음도 기본값으로 안전) */
export async function loadUserBotStatesUser(env, userId) {
  const map = {};
  if (!userId) return map;
  let rows = [];
  try {
    rows = (await env.DB.prepare('SELECT bot_id, paused, custom_note, morning_tp_enabled, morning_tp_pct, updated_at FROM user_bot_states WHERE user_id = ?').bind(userId).all()).results || [];
  } catch (e) {
    try { rows = (await env.DB.prepare('SELECT bot_id, paused, custom_note, updated_at FROM user_bot_states WHERE user_id = ?').bind(userId).all()).results || []; } catch (e2) { rows = []; }
  }
  for (const r of rows) {
    map[r.bot_id] = {
      bot_id: r.bot_id, paused: Number(r.paused || 0), custom_note: r.custom_note || null, updated_at: r.updated_at || null,
      morning_tp_enabled: Number(r.morning_tp_enabled === null || r.morning_tp_enabled === undefined ? 1 : r.morning_tp_enabled),
      morning_tp_pct: (Number.isFinite(Number(r.morning_tp_pct)) && r.morning_tp_pct !== null && r.morning_tp_pct !== undefined) ? Math.round(Number(r.morning_tp_pct) * 100) / 100 : DEFAULT_MORNING_TP_PCT,
    };
  }
  return map;
}

function botStateFor(states, botId) {
  const s = (states && states[botId]) || null;
  if (!s) return { paused: false, morning_tp_enabled: !!DEFAULT_MORNING_TP_ENABLED, morning_tp_pct: Number(DEFAULT_MORNING_TP_PCT) };
  const pct = Number(s.morning_tp_pct);
  return {
    paused: Number(s.paused || 0) === 1,
    morning_tp_enabled: s.morning_tp_enabled === null || s.morning_tp_enabled === undefined ? !!DEFAULT_MORNING_TP_ENABLED : Number(s.morning_tp_enabled) === 1,
    morning_tp_pct: Number.isFinite(pct) && pct >= MORNING_TP_MIN_PCT && pct <= MORNING_TP_MAX_PCT ? pct : Number(DEFAULT_MORNING_TP_PCT),
  };
}

/** 사용자 자동매매 계좌 4봇 + 설정을 처음 만든다(활성화). 이미 있으면 시드 불일치만 초기화한다. */
export async function ensureUserAutoAccounts(env, user, now = new Date()) {
  if (!user || !user.id) return null;
  const uid = user.id;
  const ts = kstIso(now);
  const seed = await loadUserSeed(env, user);
  let st = await env.DB.prepare('SELECT * FROM user_auto_settings WHERE user_id = ?').bind(uid).first();
  if (!st) {
    const startDate = computeAutoStartDate(now);
    await env.DB.prepare(
      'INSERT OR IGNORE INTO user_auto_settings (user_id, risk_profile, start_date, activated_at, updated_at) VALUES (?, ?, ?, ?, ?)'
    ).bind(uid, 'balanced', startDate, ts, ts).run();
    st = await env.DB.prepare('SELECT * FROM user_auto_settings WHERE user_id = ?').bind(uid).first();
  }
  const acctRows = (await env.DB.prepare('SELECT * FROM user_auto_accounts WHERE user_id = ?').bind(uid).all()).results || [];
  const byBot = {}; acctRows.forEach((a) => { byBot[a.bot_id] = a; });
  const missing = AUTO_BOTS.filter((b) => !byBot[b]);
  const seedMismatch = missing.length === 0 && AUTO_BOTS.some((b) => Number(byBot[b].initial_capital) !== seed);
  if (seedMismatch) {
    await resetUserAutoAccounts(env, uid, seed, now, st.risk_profile);
  } else if (missing.length) {
    const startDate = st.start_date || computeAutoStartDate(now);
    await env.DB.batch(missing.map((b) => env.DB.prepare(
      `INSERT OR IGNORE INTO user_auto_accounts
         (user_id, bot_id, start_date, initial_capital, cash_krw, peak_equity, status, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'NORMAL', ?)`
    ).bind(uid, b, startDate, seed, seed, seed, ts)));
  }
  return { settings: st, seed };
}

/** 시드 변경·초기화 — 사용자의 자동매매 계좌 4봇·체결·스냅샷·단계 기록을 새 시드·새 시작 거래일로 초기화한다. 성향은 유지. */
export async function resetUserAutoAccounts(env, userId, seed, now = new Date(), riskProfile = null) {
  const ts = kstIso(now);
  const startDate = computeAutoStartDate(now);
  const st = await env.DB.prepare('SELECT * FROM user_auto_settings WHERE user_id = ?').bind(userId).first();
  const profile = normalizeRiskProfile(riskProfile || (st && st.risk_profile) || 'balanced');
  const stmts = [
    env.DB.prepare('DELETE FROM user_auto_trades WHERE user_id = ?').bind(userId),
    env.DB.prepare('DELETE FROM user_auto_snapshots WHERE user_id = ?').bind(userId),
    env.DB.prepare('DELETE FROM user_auto_runs WHERE user_id = ?').bind(userId),
  ];
  if (st) {
    stmts.push(env.DB.prepare('UPDATE user_auto_settings SET risk_profile = ?, start_date = ?, updated_at = ? WHERE user_id = ?')
      .bind(profile, startDate, ts, userId));
  } else {
    stmts.push(env.DB.prepare('INSERT INTO user_auto_settings (user_id, risk_profile, start_date, activated_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .bind(userId, profile, startDate, ts, ts));
  }
  for (const b of AUTO_BOTS) {
    stmts.push(env.DB.prepare(
      `INSERT INTO user_auto_accounts
         (user_id, bot_id, start_date, initial_capital, cash_krw, grams, avg_cost, realized_pnl_krw, total_fees_krw,
          trade_count, last_trade_date, last_buy_price, tranche_count, consecutive_stops, cooldown_days_left,
          defensive, fee_brake, paused, pause_code, pause_reason, paused_at, peak_equity, risk_baseline_equity,
          resumed_at, status, updated_at)
       VALUES (?, ?, ?, ?, ?, 0, 0, 0, 0, 0, NULL, NULL, 0, 0, 0, 0, 0, 0, NULL, NULL, NULL, ?, NULL, NULL, 'NORMAL', ?)
       ON CONFLICT(user_id, bot_id) DO UPDATE SET
         start_date = excluded.start_date, initial_capital = excluded.initial_capital, cash_krw = excluded.cash_krw,
         grams = 0, avg_cost = 0, realized_pnl_krw = 0, total_fees_krw = 0, trade_count = 0, last_trade_date = NULL,
         last_buy_price = NULL, tranche_count = 0, consecutive_stops = 0, cooldown_days_left = 0, defensive = 0,
         fee_brake = 0, paused = 0, pause_code = NULL, pause_reason = NULL, paused_at = NULL,
         peak_equity = excluded.peak_equity, risk_baseline_equity = NULL, resumed_at = NULL,
         status = 'NORMAL', updated_at = excluded.updated_at`
    ).bind(userId, b, startDate, seed, seed, seed, ts));
  }
  await env.DB.batch(stmts);
  return { start_date: startDate, risk_profile: profile };
}

// ---------------------------------------------------------------------------
// 사용자 1명 · 거래일 1일 처리 (Python scripts/user_auto.py 와 같은 규칙)
// ---------------------------------------------------------------------------
const ACCOUNT_COLS = ['cash_krw', 'grams', 'avg_cost', 'realized_pnl_krw', 'total_fees_krw',
  'trade_count', 'last_trade_date', 'last_buy_price', 'tranche_count',
  'consecutive_stops', 'cooldown_days_left', 'defensive', 'fee_brake',
  'paused', 'pause_code', 'pause_reason', 'paused_at', 'peak_equity',
  'risk_baseline_equity', 'resumed_at', 'status', 'updated_at'];
const ACCOUNT_SET_SQL = ACCOUNT_COLS.map((c) => `"${c}" = ?`).join(', ');
const ACCOUNT_UPDATE_SQL = `UPDATE user_auto_accounts SET ${ACCOUNT_SET_SQL} WHERE user_id = ? AND bot_id = ?`;

function normalizeAccountRow(a) {
  return {
    ...a,
    initial_capital: Number(a.initial_capital),
    cash_krw: Number(a.cash_krw),
    grams: Number(a.grams || 0),
    avg_cost: Number(a.avg_cost || 0),
    realized_pnl_krw: Number(a.realized_pnl_krw || 0),
    total_fees_krw: Number(a.total_fees_krw || 0),
    trade_count: Number(a.trade_count || 0),
    tranche_count: Number(a.tranche_count || 0),
    consecutive_stops: Number(a.consecutive_stops || 0),
    cooldown_days_left: Number(a.cooldown_days_left || 0),
    defensive: Number(a.defensive || 0),
    fee_brake: Number(a.fee_brake || 0),
    paused: Number(a.paused || 0),
    peak_equity: Number(a.peak_equity || a.initial_capital),
    last_buy_price: a.last_buy_price === null || a.last_buy_price === undefined ? null : Number(a.last_buy_price),
    risk_baseline_equity: a.risk_baseline_equity === null || a.risk_baseline_equity === undefined ? null : Number(a.risk_baseline_equity),
  };
}

async function saveUserAccount(env, uid, acct) {
  const vals = ACCOUNT_COLS.map((c) => (acct[c] === undefined ? null : acct[c]));
  await env.DB.prepare(ACCOUNT_UPDATE_SQL).bind(...vals, uid, acct.bot_id).run();
}

async function claimUserJob(env, job, date, trigger, nowMs) {
  const tok = `${kstIso(new Date(nowMs))}|${trigger}|${Math.random().toString(16).slice(2, 10)}`;
  const row = await env.DB.prepare('SELECT claimed_at FROM pipeline_claims WHERE job = ? AND trade_date = ?').bind(job, date).first();
  if (row) {
    const claimedMs = Date.parse(String(row.claimed_at || '').split('|')[0]);
    if (Number.isFinite(claimedMs) && (nowMs - claimedMs) <= CLAIM_TTL_MS) return null;
    await env.DB.prepare('DELETE FROM pipeline_claims WHERE job = ? AND trade_date = ?').bind(job, date).run();
  }
  await env.DB.prepare('INSERT OR IGNORE INTO pipeline_claims (job, trade_date, claimed_at, trigger) VALUES (?, ?, ?, ?)')
    .bind(job, date, tok, trigger).run();
  const got = await env.DB.prepare('SELECT claimed_at FROM pipeline_claims WHERE job = ? AND trade_date = ?').bind(job, date).first();
  return got && String(got.claimed_at) === tok ? tok : null;
}

async function releaseUserJob(env, job, date, tok) {
  if (!tok) return;
  try { await env.DB.prepare('DELETE FROM pipeline_claims WHERE job = ? AND trade_date = ? AND claimed_at = ?').bind(job, date, tok).run(); } catch (e) { /* ignore */ }
}

async function userRunDone(env, uid, job, date) {
  const row = await env.DB.prepare("SELECT 1 AS x FROM user_auto_runs WHERE user_id = ? AND job = ? AND trade_date = ? AND status = 'ok' LIMIT 1").bind(uid, job, date).first();
  return !!row;
}

async function markUserRun(env, uid, job, date, status, trigger, ts, summary) {
  await env.DB.prepare(
    'INSERT OR REPLACE INTO user_auto_runs (user_id, job, trade_date, status, trigger, run_at, summary_json) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).bind(uid, job, date, status, trigger, ts, JSON.stringify(summary)).run();
}

async function feesLastWindowUser(env, uid, botId, date, windowDays) {
  const w = Math.max(1, Math.trunc(Number(windowDays) || 20));
  const res = await env.DB.prepare(
    'SELECT DISTINCT trade_date FROM user_auto_snapshots WHERE user_id = ? AND trade_date <= ? ORDER BY trade_date DESC LIMIT ?'
  ).bind(uid, date, w).all();
  const dates = (res.results || []).map((r) => r.trade_date);
  if (isKrxTradingDay(date)) dates.push(date);
  const uniq = [...new Set(dates)].sort().slice(-w);
  const cutoff = uniq.length ? uniq[0] : date;
  const sum = await env.DB.prepare(
    'SELECT COALESCE(SUM(fee_krw), 0) AS s FROM user_auto_trades WHERE user_id = ? AND bot_id = ? AND trade_date >= ? AND trade_date <= ?'
  ).bind(uid, botId, cutoff, date).first();
  return Number((sum && sum.s) || 0);
}

function morningTpSignalUser(acct, oc, mtpPct) {
  const grams = Number(acct.grams || 0);
  const avg = Number(acct.avg_cost || 0);
  if (grams <= 0 || avg <= 0 || !oc) return false;
  if (!isMorningCheckTime(oc.checked_at)) return false;
  const px = Number(oc.check_price || 0);
  return px > 0 && px >= avg * (1 + Number(mtpPct) / 100);
}

/**
 * 사용자 1명 · 거래일 1일 체결 처리.
 * ctx: { nowMs, refPrice, priceSource, timing, timingNote, pred, settings, oc, openOverheat, sma20, dayRet, ruleBySid, commonRules, trigger }
 */
export async function processUserTrade(env, userRow, date, ctx) {
  const uid = userRow.user_id;
  const startDate = String(userRow.start_date || date);
  if (date < startDate) return null;
  if (await userRunDone(env, uid, 'trade', date)) return null;
  const job = `utrade:${uid}`;
  const tok = await claimUserJob(env, job, date, ctx.trigger || 'catchup', ctx.nowMs || Date.now());
  if (!tok) return null;
  const ts = kstIso(new Date(ctx.nowMs || Date.now()));
  try {
    if (await userRunDone(env, uid, 'trade', date)) return null;
    const profile = normalizeRiskProfile(userRow.risk_profile);
    const params = riskProfileParams(profile);
    const botStates = await loadUserBotStatesUser(env, uid);
    const acctRes = (await env.DB.prepare('SELECT * FROM user_auto_accounts WHERE user_id = ?').bind(uid).all()).results || [];
    const accounts = {}; acctRes.forEach((a) => { accounts[a.bot_id] = normalizeAccountRow(a); });
    const { pred, settings } = ctx;
    const refPrice = Number(ctx.refPrice);
    const actions = [];
    for (const botId of AUTO_BOTS) {
      const acct = accounts[botId];
      if (!acct) continue;
      const managed = AUTO_MANAGED.includes(botId);
      const rules = managed ? (ctx.ruleBySid[botId] || ctx.commonRules) : mergeRiskRules();
      const doneToday = !!(await env.DB.prepare('SELECT 1 AS x FROM user_auto_trades WHERE user_id = ? AND bot_id = ? AND trade_date = ? LIMIT 1').bind(uid, botId, date).first());
      const st = botStateFor(botStates, botId);
      let cooldownBlockedToday = false;
      let cooldownStartedFlag = false;
      let risk;
      if (managed) {
        if (st.paused || Number(acct.paused || 0)) {
          risk = { paused: true, blocked_buy: true, defensive: false, fee_brake: false, liquidate: false, cooldown_active: false };
        } else {
          const equityNow = marketValue(acct, refPrice);
          const feesWin = await feesLastWindowUser(env, uid, botId, date, Number(rules.fee_window_days));
          risk = evaluateRisk(acct, rules, equityNow, acct.peak_equity || acct.initial_capital,
            feesWin, !!acct.fee_brake, !!acct.defensive, acct.risk_baseline_equity);
          cooldownBlockedToday = !!risk.cooldown_active;
          acct.fee_brake = risk.fee_brake ? 1 : 0;
          acct.defensive = risk.defensive ? 1 : 0;
          if (risk.circuit_triggered || risk.pause_code === 'MANUAL') {
            acct.paused = 1; acct.pause_code = risk.pause_code; acct.pause_reason = risk.pause_reason; acct.paused_at = ts;
          }
        }
      } else {
        risk = { paused: false, blocked_buy: false, defensive: false, fee_brake: false, liquidate: false, cooldown_active: false };
      }
      const c = {
        score: Number(pred.composite_score), expected_move_pct: Number(pred.expected_move_pct || 0),
        price: refPrice, day_ret_pct: Number(ctx.dayRet || 0),
        sma20: ctx.sma20 === undefined ? null : ctx.sma20, open_overheat: !!ctx.openOverheat,
        morning_tp_enabled: !!st.morning_tp_enabled, morning_tp_pct: Number(st.morning_tp_pct),
        morning_tp_signal: !!(managed && morningTpSignalUser(acct, ctx.oc, st.morning_tp_pct)),
      };
      const action = doneToday ? null : decideAction(botId, acct, c, params, rules, risk);
      const trade = action ? executeAction(acct, action, refPrice, settings.slippage_enabled !== false, Number(settings.slippage_pct), Number(settings.slippage_min_krw)) : null;
      if (trade) {
        acct.last_trade_date = date;
        await env.DB.prepare(
          `INSERT INTO user_auto_trades
             (user_id, bot_id, trade_date, executed_at, timing, timing_note, side, grams, ref_price, fill_price,
              slippage_krw, gross_krw, fee_krw, net_krw, realized_pnl_krw, cash_after, grams_after,
              reason, note, signal, composite_score, price_source, risk_profile)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(uid, botId, date, ts, ctx.timing, ctx.timingNote || null, trade.side, trade.grams, trade.ref_price, trade.fill_price,
          trade.slippage_krw, trade.gross_krw, trade.fee_krw, trade.net_krw,
          trade.realized_pnl_krw === undefined ? null : trade.realized_pnl_krw,
          trade.cash_after, trade.grams_after, trade.reason || null, trade.note || null,
          pred.signal, Number(pred.composite_score), ctx.priceSource || null, profile).run();
        if (trade.side === 'sell' && managed) {
          const evs = registerSellOutcome(acct, rules, trade.realized_pnl_krw, !!trade.is_stop_loss);
          cooldownStartedFlag = cooldownStartedToday(evs);
        }
        actions.push({ bot: botId, side: trade.side, grams: trade.grams, ref: trade.ref_price, fill: trade.fill_price,
          slip: trade.slippage_krw, fee: trade.fee_krw, reason: trade.reason || null,
          realized: trade.realized_pnl_krw === undefined ? null : trade.realized_pnl_krw });
      }
      if (managed) {
        if (!Number(acct.paused || 0) && !st.paused) endOfDayCooldown(acct, cooldownBlockedToday, cooldownStartedFlag);
        acct.status = currentStatus(acct, !!Number(acct.paused || 0) || st.paused);
      } else {
        acct.status = 'NORMAL';
      }
      const equityNow = marketValue(acct, refPrice);
      acct.peak_equity = Math.max(Number(acct.peak_equity || acct.initial_capital), Number(equityNow));
      acct.updated_at = ts;
      await saveUserAccount(env, uid, acct);
    }
    const summary = { date, user_id: uid, risk_profile: profile, ref_price: refPrice, price_source: ctx.priceSource || null,
      timing: ctx.timing, actions };
    await markUserRun(env, uid, 'trade', date, 'ok', ctx.trigger || 'catchup', ts, summary);
    return summary;
  } finally {
    await releaseUserJob(env, job, date, tok);
  }
}

/** 사용자 1명 · 거래일 1일 정산(종가 스냅샷). */
export async function processUserSettle(env, userRow, date, ctx) {
  const uid = userRow.user_id;
  const startDate = String(userRow.start_date || date);
  if (date < startDate) return null;
  if (await userRunDone(env, uid, 'settle', date)) return null;
  const job = `usettle:${uid}`;
  const tok = await claimUserJob(env, job, date, ctx.trigger || 'catchup', ctx.nowMs || Date.now());
  if (!tok) return null;
  const ts = kstIso(new Date(ctx.nowMs || Date.now()));
  try {
    if (await userRunDone(env, uid, 'settle', date)) return null;
    const closePrice = Number(ctx.closePrice);
    const acctRes = (await env.DB.prepare('SELECT * FROM user_auto_accounts WHERE user_id = ?').bind(uid).all()).results || [];
    const accounts = {}; acctRes.forEach((a) => { accounts[a.bot_id] = normalizeAccountRow(a); });
    const snaps = [];
    for (const botId of AUTO_BOTS) {
      const acct = accounts[botId];
      if (!acct) continue;
      const equity = marketValue(acct, closePrice);
      const prev = await env.DB.prepare('SELECT equity_krw FROM user_auto_snapshots WHERE user_id = ? AND bot_id = ? AND trade_date < ? ORDER BY trade_date DESC LIMIT 1').bind(uid, botId, date).first();
      let dailyRet = 0;
      if (prev && Number(prev.equity_krw) > 0) dailyRet = round4((equity / Number(prev.equity_krw) - 1) * 100);
      const cumRet = round4((equity / Number(acct.initial_capital) - 1) * 100);
      await env.DB.prepare(
        `INSERT OR REPLACE INTO user_auto_snapshots
           (user_id, bot_id, trade_date, equity_krw, cash_krw, grams, price_krw, daily_return_pct, cum_return_pct, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(uid, botId, date, equity, Math.trunc(acct.cash_krw), Math.trunc(acct.grams), closePrice, dailyRet, cumRet, ts).run();
      acct.peak_equity = Math.max(Number(acct.peak_equity || acct.initial_capital), Number(equity));
      acct.updated_at = ts;
      await saveUserAccount(env, uid, acct);
      snaps.push({ bot: botId, equity, cum_return_pct: cumRet });
    }
    const summary = { date, user_id: uid, close_price: closePrice, close_source: ctx.closeSource || null, snapshots: snaps };
    await markUserRun(env, uid, 'settle', date, 'ok', ctx.trigger || 'catchup', ts, summary);
    return summary;
  } finally {
    await releaseUserJob(env, job, date, tok);
  }
}

/**
 * 접속 시 소급 보정 — 로그인 사용자의 미처리 거래일(trade/settle)을 처리한다.
 * (벤치마크 runCatchUp 과 별개로 user_auto_runs 완료 기록 기준으로 판단하므로, 벤치마크가 이미 끝난 날도 사용자 계좌만 뒤처졌으면 보정한다.)
 * ·
 * deps: { resolvePrice(date) -> {price, source, kind}, smaContext(date, refPrice) -> {sma20, dayRet}, ruleBySid, commonRules, settings, now }
 */
export async function runUserAutoCatchup(env, userId, deps) {
  const now = deps.now instanceof Date ? deps.now : new Date();
  const nowMs = now.getTime();
  const p = kstParts(now);
  const today = kstDateStr(now);
  const mins = p.hh * 60 + p.mm;
  const out = { ran: [], deferred: [] };
  if (!userId) return out;
  const stRow = await env.DB.prepare('SELECT * FROM user_auto_settings WHERE user_id = ?').bind(userId).first();
  if (!stRow) return out;
  const startDate = String(stRow.start_date || today);
  const scanFrom = startDate > today ? null : startDate;
  if (!scanFrom) return out;
  const userRow = { user_id: userId, risk_profile: stRow.risk_profile, start_date: startDate };

  // 거래일 목록 (start_date .. today)
  const dates = [];
  {
    const [fy, fm, fd] = scanFrom.split('-').map(Number);
    const end = Date.parse(`${today}T00:00:00Z`);
    for (let t = Date.UTC(fy, fm - 1, fd); t <= end; t += 86400000) {
      const ds = new Date(t).toISOString().slice(0, 10);
      if (isKrxTradingDay(ds)) dates.push(ds);
    }
  }
  if (!dates.length) return out;

  const [runsRes, predRes] = await Promise.all([
    env.DB.prepare("SELECT job, trade_date FROM user_auto_runs WHERE user_id = ? AND status = 'ok' AND trade_date >= ?").bind(userId, scanFrom).all(),
    env.DB.prepare('SELECT predict_date, price_basis, composite_score, expected_move_pct, signal FROM forward_predictions WHERE predict_date >= ?').bind(scanFrom).all(),
  ]);
  const done = new Set((runsRes.results || []).map((r) => `${r.job}|${r.trade_date}`));
  const preds = new Map(); (predRes.results || []).forEach((r) => preds.set(r.predict_date, r));

  const pending = [];
  for (const d of dates) {
    const isToday = d === today;
    const pred = preds.get(d) || null;
    if (!pred) continue; // 장전 예측이 없던 날은 매매하지 않는다(날조 금지)
    if (!done.has(`trade|${d}`)) {
      if (isToday && mins < 15 * 60 + 10) { /* 15:10 이전 — 대기 */ }
      else pending.push({ date: d, job: 'trade' });
    }
    if (!done.has(`settle|${d}`)) {
      if (isToday && mins < 15 * 60 + 45) { /* 15:45 이전 — 대기 */ }
      else pending.push({ date: d, job: 'settle' });
    }
  }
  if (!pending.length) return out;

  const gapThreshold = Number(deps.settings.open_check_gap_pct || DEFAULT_OPEN_GAP_GUARD_PCT);
  for (const item of pending) {
    const d = item.date;
    const pred = preds.get(d) || null;
    if (!pred) continue;
    const priceInfo = await deps.resolvePrice(d);
    if (!priceInfo || !(priceInfo.price > 0)) { out.deferred.push({ ...item, reason: 'no_price' }); continue; }
    const refPrice = Number(priceInfo.price);
    if (item.job === 'trade') {
      // settle 가 먼저 목록에 있지 않도록 trade → settle 순서 보장(같은 날짜는 trade 가 먼저 push 됨)
      const basis = Number(pred.price_basis) || 0;
      const gapNow = basis ? round4((refPrice - basis) / basis * 100) : 0;
      const openOverheat = Math.abs(gapNow) >= gapThreshold;
      const ocRow = await env.DB.prepare('SELECT status, check_price, checked_at FROM forward_open_checks WHERE trade_date = ?').bind(d).first();
      const smaCtx = deps.smaContext(d, refPrice);
      const timing = priceInfo.kind === 'live' ? 'intraday' : 'catchup';
      const timingNote = priceInfo.kind === 'live'
        ? `소급 보정(장중 실시간) — ${p.hh}:${String(p.mm).padStart(2, '0')} KST · 기준가 ${refPrice.toLocaleString('en-US')}원`
        : `소급 보정 — ${d} KRX 종가 ${refPrice.toLocaleString('en-US')}원 기준 (소스 ${priceInfo.source})`;
      try {
        const s = await processUserTrade(env, userRow, d, {
          nowMs, refPrice, priceSource: priceInfo.source, timing, timingNote, pred, settings: deps.settings,
          oc: ocRow || null, openOverheat, sma20: smaCtx.sma20, dayRet: smaCtx.dayRet,
          ruleBySid: deps.ruleBySid, commonRules: deps.commonRules, trigger: 'catchup',
        });
        if (s) out.ran.push({ date: d, job: 'trade', actions: s.actions.length, ref_price: refPrice, source: priceInfo.source });
        else out.deferred.push({ ...item, reason: 'skipped' });
      } catch (e) {
        out.deferred.push({ ...item, reason: 'error' });
        try { console.error('[USER_CATCHUP_FAILED]', 'trade', d, e && e.stack ? e.stack : e); } catch (_) { /* ignore */ }
      }
    } else {
      try {
        const s = await processUserSettle(env, userRow, d, { nowMs, closePrice: refPrice, closeSource: priceInfo.source, trigger: 'catchup' });
        if (s) out.ran.push({ date: d, job: 'settle', close_price: refPrice, source: priceInfo.source });
        else out.deferred.push({ ...item, reason: 'skipped' });
      } catch (e) {
        out.deferred.push({ ...item, reason: 'error' });
        try { console.error('[USER_CATCHUP_FAILED]', 'settle', d, e && e.stack ? e.stack : e); } catch (_) { /* ignore */ }
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// API 페이로드 — 내 실제 자동매매 계좌 (환산 표시 없음 · 실제 시드·실제 g·실제 체결)
// ---------------------------------------------------------------------------
export async function buildUserAutoCore(env, user, g) {
  const now = g.now instanceof Date ? g.now : new Date();
  const today = g.today || kstDateStr(now);
  await ensureUserAutoAccounts(env, user, now);
  const uid = user.id;
  const [st, acctRes, snapRes, tradeRes, runRes] = await Promise.all([
    env.DB.prepare('SELECT * FROM user_auto_settings WHERE user_id = ?').bind(uid).first(),
    env.DB.prepare('SELECT * FROM user_auto_accounts WHERE user_id = ?').bind(uid).all(),
    env.DB.prepare('SELECT bot_id, trade_date, equity_krw, cash_krw, grams, price_krw, daily_return_pct, cum_return_pct FROM user_auto_snapshots WHERE user_id = ? ORDER BY trade_date ASC, bot_id ASC').bind(uid).all(),
    env.DB.prepare('SELECT * FROM user_auto_trades WHERE user_id = ? ORDER BY id ASC').bind(uid).all(),
    env.DB.prepare("SELECT job, trade_date, status FROM user_auto_runs WHERE user_id = ? AND status = 'ok'").bind(uid).all(),
  ]);
  const accounts0 = acctRes.results || [];
  const snaps = snapRes.results || [];
  const tradesRows = tradeRes.results || [];
  const runs = runRes.results || [];
  const byBot0 = {}; accounts0.forEach((a) => { byBot0[a.bot_id] = a; });
  const seed = accounts0.length ? Number(accounts0[0].initial_capital) : (await loadUserSeed(env, user));
  const profile = normalizeRiskProfile(st && st.risk_profile);
  const startDate = String((st && st.start_date) || (accounts0[0] && accounts0[0].start_date) || today);
  const price = g.price ? Number(g.price) : null;
  const settings = g.settings;

  const dates = [...new Set(snaps.map((s) => s.trade_date))].sort();
  const latestSnapDate = dates.length ? dates[dates.length - 1] : null;
  const seriesByBot = {}; AUTO_BOTS.forEach((b) => { seriesByBot[b] = []; });
  for (const s of snaps) {
    if (seriesByBot[s.bot_id]) seriesByBot[s.bot_id].push({ date: s.trade_date, equity: Number(s.equity_krw), cumReturnPct: Number(s.cum_return_pct) });
  }
  const equitySeries = dates.map((d) => {
    const row = { date: d };
    for (const b of AUTO_BOTS) {
      const pt = seriesByBot[b].find((x) => x.date === d);
      row[b] = pt ? pt.equity : null;
    }
    return row;
  });
  const tradingDaysCompleted = dates.filter((d) => d > startDate).length;

  // fee window: 최근 N거래일 = 사용자 스냅샷 거래일 + 오늘(거래일이면)
  const tradingDates = [...new Set(dates)];
  if (isKrxTradingDay(today)) tradingDates.push(today);
  tradingDates.sort();

  const accountsById = {};
  for (const sid of STRATEGY_IDS) {
    const a = byBot0[sid];
    if (!a) continue;
    const meta = STRATEGY_META[sid] || {};
    const initial = Number(a.initial_capital);
    const cash = Number(a.cash_krw);
    const grams = Number(a.grams || 0);
    const avgCost = Number(a.avg_cost || 0);
    const equity = price ? cash + grams * price : (seriesByBot[sid].length ? seriesByBot[sid][seriesByBot[sid].length - 1].equity : initial);
    const cumReturnPct = round2((equity / initial - 1) * 100);
    const mdd = mddPct(seriesByBot[sid].map((p) => p.equity));
    const sells = tradesRows.filter((t) => t.bot_id === sid && t.side === 'sell');
    const wins = sells.filter((t) => Number(t.realized_pnl_krw || 0) > 0);
    const winRatePct = sells.length > 0 ? round2((wins.length / sells.length) * 100) : null;
    const mine = g.myBotStates && g.myBotStates[sid];
    accountsById[sid] = {
      strategy_id: sid,
      name: meta.name || sid, badge: meta.badge || '', tagline: meta.tagline || '',
      risk_managed: !!meta.riskManaged,
      start_date: a.start_date || startDate,
      initial_capital: initial,
      cash_krw: cash,
      grams,
      avg_cost: avgCost,
      market_value: price ? grams * price : equity - cash,
      equity,
      net_profit_krw: equity - initial,
      cum_return_pct: cumReturnPct,
      realized_pnl_krw: Number(a.realized_pnl_krw || 0),
      total_fees_krw: Number(a.total_fees_krw || 0),
      trade_count: Number(a.trade_count || 0),
      win_rate_pct: winRatePct,
      mdd_pct: mdd,
      last_trade_date: a.last_trade_date || null,
      peak_equity: Number(a.peak_equity || initial),
      risk_baseline_equity: a.risk_baseline_equity === null || a.risk_baseline_equity === undefined ? null : Number(a.risk_baseline_equity),
      seed_scale: 1,
      paused: Number(a.paused || 0),
      status: a.status || 'NORMAL',
      pause_code: a.pause_code || null,
      pause_reason: a.pause_reason || null,
      paused_at: a.paused_at || null,
      cooldown_days_left: Number(a.cooldown_days_left || 0),
      consecutive_stops: Number(a.consecutive_stops || 0),
      defensive: Number(a.defensive || 0),
      fee_brake: Number(a.fee_brake || 0),
      tranche_count: Number(a.tranche_count || 0),
      last_buy_price: a.last_buy_price === null || a.last_buy_price === undefined ? null : Number(a.last_buy_price),
      resumed_at: a.resumed_at || null,
      my_paused: mine ? Number(mine.paused || 0) : 0,
      my_paused_at: mine && mine.paused ? mine.updated_at : null,
      my_custom_note: mine && mine.paused ? mine.custom_note : null,
      my_morning_tp_enabled: mine ? Number(mine.morning_tp_enabled) : (DEFAULT_MORNING_TP_ENABLED ? 1 : 0),
      my_morning_tp_pct: mine ? Number(mine.morning_tp_pct) : DEFAULT_MORNING_TP_PCT,
    };
  }
  const bh = accountsById.buy_hold;
  const bhReturn = bh ? bh.cum_return_pct : 0;
  for (const sid of STRATEGY_IDS) {
    const a = accountsById[sid];
    if (!a) continue;
    a.alpha_pct = round2(a.cum_return_pct - bhReturn);
    a.excess_vs_hold_krw = bh ? a.equity - bh.equity : 0;
  }

  // 리스크 상태 (사용자 봇 3종)
  const riskStates = [];
  for (const sid of AUTO_MANAGED) {
    const a = accountsById[sid];
    if (!a) continue;
    const rules = g.ruleBySid[sid] || g.commonRules;
    const baseline = a.risk_baseline_equity || a.initial_capital;
    const cumRiskPct = round2((a.equity / baseline - 1) * 100);
    const peak = Math.max(a.peak_equity, a.equity);
    const drawdownPct = peak > 0 ? round2((a.equity / peak - 1) * 100) : 0;
    let status = 'NORMAL';
    if (a.paused) status = 'PAUSED';
    else if (a.cooldown_days_left > 0) status = 'COOLDOWN';
    else if (a.defensive) status = 'DEFENSIVE';
    let statusLabel = STATUS_LABELS[status];
    if (status === 'COOLDOWN') statusLabel = `쿨다운 ${a.cooldown_days_left}일`;
    let statusDetail = '';
    if (status === 'PAUSED') statusDetail = a.pause_reason || '자동매매가 정지되었습니다.';
    else if (status === 'COOLDOWN') statusDetail = `신규 매수 금지 · 잔여 ${a.cooldown_days_left}거래일`;
    else if (status === 'DEFENSIVE') statusDetail = `1회 매수 비중 ${rules.defensive_size_cut_pct}% 축소`;
    else if (a.fee_brake) statusDetail = `보수 모드 · 확신도 임계 +${rules.fee_brake_score_boost}점`;
    const w = Math.max(1, Number(rules.fee_window_days || 20));
    const winDates = tradingDates.slice(-w);
    const cutoff = winDates.length ? winDates[0] : today;
    const feesLast = tradesRows
      .filter((t) => t.bot_id === sid && String(t.trade_date) >= cutoff && String(t.trade_date) <= today)
      .reduce((s, t) => s + Number(t.fee_krw || 0), 0);
    const feeThreshold = a.initial_capital * rules.fee_brake_pct / 100;
    riskStates.push({
      strategy_id: sid, name: a.name, badge: a.badge,
      status, statusLabel, statusDetail,
      paused: a.paused, pause_code: a.pause_code, pause_reason: a.pause_reason, paused_at: a.paused_at,
      cooldown_days_left: a.cooldown_days_left, consecutive_stops: a.consecutive_stops,
      defensive: a.defensive, fee_brake: a.fee_brake,
      rules,
      equity: a.equity, cum_return_pct: a.cum_return_pct,
      risk_baseline_equity: baseline,
      risk_cum_return_pct: cumRiskPct,
      drawdown_pct: drawdownPct,
      peak_equity: peak,
      to_circuit_loss_pp: round2(cumRiskPct + rules.circuit_loss_pct),
      to_circuit_mdd_pp: round2(drawdownPct + rules.circuit_mdd_pct),
      to_defensive_pp: round2(cumRiskPct + rules.defensive_loss_pct),
      fees_last_window: feesLast,
      fee_threshold: round2(feeThreshold),
      fee_brake_ratio_pct: feeThreshold > 0 ? round2(feesLast / feeThreshold * 100) : 0,
      last_trade_date: a.last_trade_date,
      resumed_at: a.resumed_at,
      my_paused: a.my_paused,
      my_paused_at: a.my_paused_at,
      my_custom_note: a.my_custom_note,
    });
  }

  const runSet = new Set(runs.map((r) => `${r.job}|${r.trade_date}`));
  const tradesToday = tradesRows.filter((t) => t.trade_date === today);
  const thr = riskProfileThresholds(profile);
  const autoSettings = {
    seed_krw: seed,
    risk_profile: profile,
    risk_profile_label: RISK_PROFILE_LABELS[profile],
    start_date: startDate,
    // 목표 익절률 — 사용자별 봇 설정(morning_tp_*)을 자동매매 관점 이름으로도 노출
    target_gain_pct: g.morningTp ? g.morningTp.pct : DEFAULT_MORNING_TP_PCT,
    target_gain_enabled: g.morningTp ? !!g.morningTp.enabled : !!DEFAULT_MORNING_TP_ENABLED,
    thresholds: {
      ai_buy_score: thr.ai_buy_score, ai_sell_score: thr.ai_sell_score,
      fee_guard_score: thr.fee_guard_score, fee_guard_margin_pct: thr.fee_guard_margin_pct,
      fee_guard_move_pct: round2(0.44 + thr.fee_guard_margin_pct),
      dca_min_score: thr.dca_min_score, dca_strong_score: thr.dca_strong_score,
    },
    can_edit: true,
  };

  return {
    account_scope: 'user',
    start_date: startDate,
    trading_days_completed: tradingDaysCompleted,
    day_label: `D+${tradingDaysCompleted}`,
    status: tradingDaysCompleted === 0 ? 'waiting' : 'running',
    latest_snapshot_date: latestSnapDate,
    price,
    latest_daily_price: g.latestDailyPrice,
    ref: g.ref,
    next_prediction_date: g.nextPredictionDate,
    accounts: STRATEGY_IDS.map((sid) => accountsById[sid]).filter(Boolean),
    accountsById,
    equity_series: equitySeries,
    rules: g.commonRules,
    rulesByStrategy: g.ruleBySid,
    risk_states: riskStates,
    risk_events: [],
    settings,
    schedule: g.schedule || SCHEDULE,
    today,
    my_bot_states: g.myBotStates || {},
    morning_tp: g.morningTp,
    seed_scale: 1,
    display_seed: seed,
    base_seed: DEFAULT_INITIAL_CAPITAL,
    user_seed: seed,
    seed_scales: Object.fromEntries(STRATEGY_IDS.map((s) => [s, 1])),
    auto_settings: autoSettings,
    user_auto_trades_today: tradesToday.length,
    user_auto_runs_today: { trade_ok: runSet.has(`trade|${today}`), settle_ok: runSet.has(`settle|${today}`) },
    user_auto_trades_all: tradesRows,
  };
}

/** 프로필 옵션 목록 (UI 성향 선택 카드) */
export function profileOptions() {
  return RISK_PROFILES.map((id) => ({
    id, label: RISK_PROFILE_LABELS[id], thresholds: riskProfileThresholds(id),
    backtest: RISK_PROFILE_BACKTEST[id] || null,
  }));
}

/**
 * 오늘 매수 기준 · '왜 오늘은 안 샀는지' 설명 — 서버에서 엔진(decideAction)으로 실제 판정한다.
 * ctx: { accountsById, riskStates, prediction, openCheck, price, dayRet, sma20, profile, settings, commonRules }
 */
export function buildBuyCriteria(ctx) {
  const profile = normalizeRiskProfile(ctx.profile);
  const th = riskProfileThresholds(profile);
  const params = riskProfileParams(profile);
  const rules = ctx.commonRules || mergeRiskRules();
  const settings = ctx.settings || {};
  const gapThreshold = Number(settings.open_check_gap_pct || DEFAULT_OPEN_GAP_GUARD_PCT);
  const pred = ctx.prediction || null;
  const price = Number(ctx.price || 0);
  const basis = pred ? Number(pred.price_basis) || 0 : 0;
  const gapNow = (pred && basis && price) ? round4((price - basis) / basis * 100) : 0;
  const openOverheat = !!(pred && Math.abs(gapNow) >= gapThreshold);
  const score = pred ? Number(pred.composite_score) : null;
  const eMove = pred ? Number(pred.expected_move_pct || 0) : 0;
  const dayRet = Number(ctx.dayRet || 0);
  const sma20 = ctx.sma20 === undefined ? null : ctx.sma20;
  const pullback = (sma20 !== null && price > 0 && price <= sma20 * 0.995) || dayRet <= -1.0;
  const feeMoveNeeded = round2(0.44 + th.fee_guard_margin_pct);

  const bots = AUTO_MANAGED.map((sid) => {
    const acct = (ctx.accountsById || {})[sid] || null;
    const rs = (ctx.riskStates || []).find((x) => x.strategy_id === sid) || null;
    const paused = !!(acct && (Number(acct.paused) === 1 || Number(acct.my_paused) === 1));
    const cooldown = !!(acct && Number(acct.cooldown_days_left) > 0);
    const feeBrake = !!(acct && Number(acct.fee_brake) === 1);
    const boost = feeBrake ? Number(rules.fee_brake_score_boost || 10) : 0;
    const risk = {
      paused: paused || (rs && rs.status === 'PAUSED'),
      blocked_buy: paused || cooldown || (rs && rs.status === 'PAUSED'),
      defensive: !!(acct && Number(acct.defensive) === 1),
      fee_brake: feeBrake,
      liquidate: false, cooldown_active: cooldown,
    };
    let action = null;
    if (pred && acct) {
      const c = {
        score, expected_move_pct: eMove, price, day_ret_pct: dayRet, sma20, open_overheat: openOverheat,
        morning_tp_enabled: acct.my_morning_tp_enabled !== undefined ? Number(acct.my_morning_tp_enabled) === 1 : true,
        morning_tp_pct: acct.my_morning_tp_pct !== undefined ? Number(acct.my_morning_tp_pct) : DEFAULT_MORNING_TP_PCT,
        morning_tp_signal: false,
      };
      action = decideAction(sid, normalizeCriteriaAccount(acct), c, params, rules, risk);
    }
    const holding = !!(acct && Number(acct.grams) > 0);
    const checks = [];
    if (sid === 'ai_signal') {
      checks.push({ label: `복합 스코어 > +${th.ai_buy_score + boost}`, ok: score !== null && score > th.ai_buy_score + boost, value: score === null ? '—' : `${score >= 0 ? '+' : ''}${score.toFixed(1)}` });
    } else if (sid === 'fee_guard') {
      checks.push({ label: `복합 스코어 ≥ +${th.fee_guard_score + boost}`, ok: score !== null && score >= th.fee_guard_score + boost, value: score === null ? '—' : `${score >= 0 ? '+' : ''}${score.toFixed(1)}` });
      checks.push({ label: `기대 변동폭 ≥ ${feeMoveNeeded.toFixed(2)}%`, ok: eMove >= feeMoveNeeded, value: `${eMove.toFixed(2)}%` });
    } else {
      checks.push({ label: `복합 스코어 ≥ ${th.dca_min_score + boost >= 0 ? '+' : ''}${th.dca_min_score + boost}`, ok: score !== null && score >= th.dca_min_score + boost, value: score === null ? '—' : `${score >= 0 ? '+' : ''}${score.toFixed(1)}` });
      const pbTxt = `눌림(20일선 -0.5%↓·당일 -1%↓) 또는 스코어 ≥ +${th.dca_strong_score}`;
      checks.push({ label: pbTxt, ok: pullback || (score !== null && score >= th.dca_strong_score), value: pullback ? '눌림' : (score !== null ? `${score >= 0 ? '+' : ''}${score.toFixed(1)}` : '—') });
    }
    let state = 'hold';
    let state_label = '미충족';
    let blocking = null;
    if (!pred) { state = 'waiting'; state_label = '신호 대기'; }
    else if (paused) { state = 'blocked'; state_label = '일시정지'; blocking = 'paused'; }
    else if (cooldown) { state = 'blocked'; state_label = '쿨다운'; blocking = 'cooldown'; }
    else if (openOverheat && !holding) { state = 'blocked'; state_label = '급변 보류'; blocking = 'overheat'; }
    if (action && action.side === 'buy') { state = 'buy'; state_label = '충족 · 매수'; blocking = null; }
    else if (action && action.side === 'sell') { state = 'sell'; state_label = action.reason === 'morning_gap_tp' ? '목표 익절 충족' : '청산 조건 충족'; }
    else if (holding && !blocking) { state = 'holding'; state_label = '보유 중'; }
    else if (!blocking && !holding && acct && Number(acct.cash_krw) < price) { state = 'blocked'; state_label = '현금 부족'; blocking = 'no_cash'; }
    const condition = sid === 'ai_signal'
      ? `복합 스코어 +${th.ai_buy_score} 초과 매수 (보유 시 -${th.ai_sell_score} 미만 청산)`
      : sid === 'fee_guard'
        ? `복합 스코어 +${th.fee_guard_score} 이상 · 기대 변동폭 ${feeMoveNeeded.toFixed(2)}% 이상`
        : `복합 스코어 ${th.dca_min_score >= 0 ? '+' : ''}${th.dca_min_score} 이상 · (눌림 또는 +${th.dca_strong_score} 이상)`;
    return {
      strategy_id: sid, name: (STRATEGY_META[sid] || {}).name || sid,
      condition, checks,
      met: !!(action && action.side === 'buy'),
      action: action ? action.side : (pred ? 'hold' : 'waiting'),
      action_reason: action ? action.reason : null,
      state, state_label, blocking,
      holding: holding ? {
        grams: Number(acct.grams), avg_cost: Number(acct.avg_cost || 0),
        target_pct: acct.my_morning_tp_pct !== undefined ? Number(acct.my_morning_tp_pct) : DEFAULT_MORNING_TP_PCT,
        target_enabled: acct.my_morning_tp_enabled !== undefined ? Number(acct.my_morning_tp_enabled) === 1 : true,
        target_price: acct.avg_cost > 0 ? roundTick(Number(acct.avg_cost) * (1 + (Number(acct.my_morning_tp_pct !== undefined ? acct.my_morning_tp_pct : DEFAULT_MORNING_TP_PCT)) / 100)) : null,
        target_met: !!(acct.avg_cost > 0 && price >= Number(acct.avg_cost) * (1 + (Number(acct.my_morning_tp_pct !== undefined ? acct.my_morning_tp_pct : DEFAULT_MORNING_TP_PCT)) / 100)),
        gain_pct: acct.avg_cost > 0 && price > 0 ? round2((price / Number(acct.avg_cost) - 1) * 100) : null,
      } : null,
      score: score === null ? null : round2(score),
      expected_move_pct: round2(eMove),
    };
  });
  const metCount = bots.filter((b) => b.met).length;
  return {
    date: kstDateStr(),
    profile, profile_label: RISK_PROFILE_LABELS[profile],
    has_prediction: !!pred,
    signal: pred ? { score: score === null ? null : round2(score), expected_move_pct: round2(eMove), price_basis: basis, gap_vs_basis_pct: gapNow, open_overheat: openOverheat, gap_threshold_pct: gapThreshold, signal: pred.signal || null } : null,
    day_ret_pct: round2(dayRet), sma20: sma20 === null ? null : Math.round(sma20 * 100) / 100, price,
    bots,
    met_count: metCount,
    summary: !pred ? '오늘 장전 예측이 아직 없습니다. 08:30 예측 확정 후 매수 조건을 판정합니다.'
      : (metCount > 0 ? `오늘 매수 조건을 충족한 봇 ${metCount}개 — 신호 충족 봇은 15:10 최종 판단에서 체결됩니다.`
        : '오늘은 3개 봇 모두 매수 조건을 충족하지 않아 관망합니다.'),
  };
}

function normalizeCriteriaAccount(a) {
  return {
    initial_capital: Number(a.initial_capital), cash_krw: Number(a.cash_krw), grams: Number(a.grams || 0),
    avg_cost: Number(a.avg_cost || 0), tranche_count: Number(a.tranche_count || 0),
    last_buy_price: a.last_buy_price === null || a.last_buy_price === undefined ? null : Number(a.last_buy_price),
  };
}
