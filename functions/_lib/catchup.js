// gold-signal-desk v2.3.0 — 접속 시 소급 보정(Catch-up)
//
// 배경: Cloudflare Worker Cron Trigger(정각)가 1차 스케줄러이고 GitHub schedule 이 백업이지만,
//       둘 다 놓친 거래일이 있으면 사용자가 대시보드/자동매매 화면을 열 때 이 모듈이 미처리 단계를 감지해 즉시 보정한다.
//
// 원칙
//  - 미래 시세 왜곡 금지: 지금 시세가 아니라 '그 거래일의 가격'을 쓴다
//      · 장중(당일 09:00~15:30 KST) 접속 → 지금 실시간 KRX 체결가(그 시점이 곧 해당 단계 시각)
//      · 장외·지난 거래일 → 그 거래일 KRX 확정 종가(daily_prices → 네이버 증권 금현물 일별 종가 이력)
//  - 멱등·경합 방지: Python(GitHub Actions)과 같은 pipeline_claims(job, trade_date) 잠금 + pipeline_runs(status='ok') 확인.
//    같은 날 두 번 체결·정산하지 않는다.
//  - 날조 금지: 장전 예측(premarket)이 없던 거래일은 사후에 예측을 만들지 않는다 → 거래도 하지 않는다.
//  - 휴장일·주말·미래 날짜는 건너뛴다. 계좌는 공용 벤치마크(forward_accounts)만 다루며 사용자별 테이블은 건드리지 않는다.
import {
  STRATEGY_IDS, MANAGED_IDS, ROUNDTRIP_PCT, DEFAULT_OPEN_GAP_GUARD_PCT,
  DEFAULT_MORNING_TP_ENABLED, DEFAULT_MORNING_TP_PCT, DEFAULT_RISK_RULES, DEFAULT_INITIAL_CAPITAL,
  DEFAULT_SLIPPAGE_ENABLED, DEFAULT_SLIPPAGE_PCT, DEFAULT_SLIPPAGE_MIN_KRW,
  kstParts, kstDateStr, kstIso, readSettings, normalizeRules, krxHolidayName,
} from './domain.js';
import {
  marketValue, evaluateRisk, registerSellOutcome, cooldownStartedToday, endOfDayCooldown,
  currentStatus, decideAction, executeAction,
} from '../../public/engine.js';
import { buildQuote } from '../api/quote.js';
import { runUserAutoCatchup } from './user_auto.js';

const NAVER_KRX_PRICES_URL = 'https://api.stock.naver.com/marketindex/metals/M04020000/prices';
const UP_SIGNALS = new Set(['buy', 'strong_buy']);
const DOWN_SIGNALS = new Set(['sell', 'strong_sell']);
// 단계별 마감 시각(분) — 이 시각을 지났는데 기록이 없으면 '미처리'
const DEADLINE = { premarket: 8 * 60 + 30, open_check: 9 * 60 + 40, trade: 15 * 60 + 10, settle: 15 * 60 + 45 };
const CLAIM_TTL_MS = 15 * 60 * 1000;
const MAX_JOBS_PER_PASS = 12;

function round2(n) { return Math.round(Number(n || 0) * 100) / 100; }
function round4(n) { return Math.round(Number(n || 0) * 10000) / 10000; }
const pad = (n) => String(n).padStart(2, '0');

/** KRX 거래일 여부 — 주말·휴장일(shared/krx_holidays.json) 제외 */
export function isTradingDate(ds) {
  const s = String(ds || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return dow !== 0 && dow !== 6 && !krxHolidayName(s);
}

/** from..to(포함) 사이 KRX 거래일 목록 */
export function tradingDatesBetween(from, to) {
  const out = [];
  const [fy, fm, fd] = String(from).slice(0, 10).split('-').map(Number);
  const end = Date.parse(`${String(to).slice(0, 10)}T00:00:00Z`);
  for (let t = Date.UTC(fy, fm - 1, fd); t <= end; t += 86400000) {
    const ds = new Date(t).toISOString().slice(0, 10);
    if (isTradingDate(ds)) out.push(ds);
  }
  return out;
}

function fullJson(s) { try { return JSON.parse(s || '{}'); } catch (e) { return {}; } }

/**
 * 네이버 증권 KRX 금현물 일별 종가 이력에서 특정 거래일 종가를 찾는다(최신순 60건 × 최대 4페이지 = 약 240거래일).
 * 응답 예: [{ localTradedAt: '2026-12-30T00:00:00+09:00', closePrice: '153,790', ... }]
 */
export async function fetchNaverClose(fetchImpl, date) {
  for (let page = 1; page <= 4; page += 1) {
    let items = null;
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 6000);
      try {
        const res = await fetchImpl(`${NAVER_KRX_PRICES_URL}?page=${page}&pageSize=60`, {
          headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' }, signal: ctrl.signal,
        });
        if (!res || !res.ok) return null;
        items = await res.json();
      } finally { clearTimeout(timer); }
    } catch (e) { return null; }
    if (!Array.isArray(items) || !items.length) return null;
    for (const it of items) {
      const d = String((it && it.localTradedAt) || '').slice(0, 10);
      if (d === date) {
        const px = Math.round(Number(String(it.closePrice || '').replace(/,/g, '')));
        return Number.isFinite(px) && px > 0 ? px : null;
      }
    }
    const oldest = String((items[items.length - 1] || {}).localTradedAt || '').slice(0, 10);
    if (oldest && oldest < date) return null;
  }
  return null;
}

async function getClosePriceForDate(env, date, fetchImpl) {
  try {
    const row = await env.DB.prepare(
      'SELECT gold_krw, gold_krw_krx FROM daily_prices WHERE trade_date = ? AND is_trading_day = 1').bind(date).first();
    if (row) {
      const v = Number(row.gold_krw_krx || row.gold_krw);
      if (Number.isFinite(v) && v > 0) return { price: v, source: 'daily_prices', kind: 'close' };
    }
  } catch (e) { /* 컬럼 없는 구 스키마 — 아래 이력으로 폴백 */ }
  const naver = await fetchNaverClose(fetchImpl, date);
  if (naver) return { price: naver, source: 'naver_krx_history', kind: 'close' };
  return null;
}

/**
 * 소급 보정 기준가 — '지금 시세'가 아니라 그 거래일의 가격.
 *  - 당일이고 09:00~15:30 KST(장중): 지금 KRX 실시간 체결가(live)
 *  - 당일이고 15:30 이후: 지금 KRX 시세 = 당일 장마감 종가(close)
 *  - 지난 거래일: 그날 KRX 확정 종가(daily_prices → 네이버 이력)
 */
async function resolvePriceForStep(env, date, ctx, fetchImpl) {
  const { today, mins } = ctx;
  if (date === today && mins >= 9 * 60) {
    try {
      const q = await buildQuote(fetchImpl);
      if (q && q.ok && q.price > 0 && q.source === 'naver_marketindex') {
        return { price: Number(q.price), source: 'krx_live', kind: mins <= 15 * 60 + 30 ? 'live' : 'close' };
      }
    } catch (e) { /* 폴백: 아래 종가 경로 */ }
  }
  return getClosePriceForDate(env, date, fetchImpl);
}

async function claimJob(env, job, date, trigger, nowMs) {
  const tok = `${kstIso(new Date(nowMs))}|${trigger}|${Math.random().toString(16).slice(2, 10)}`;
  const row = await env.DB.prepare('SELECT claimed_at FROM pipeline_claims WHERE job = ? AND trade_date = ?').bind(job, date).first();
  if (row) {
    const claimedMs = Date.parse(String(row.claimed_at || '').split('|')[0]);
    if (Number.isFinite(claimedMs) && (nowMs - claimedMs) <= CLAIM_TTL_MS) return null;
    await env.DB.prepare('DELETE FROM pipeline_claims WHERE job = ? AND trade_date = ?').bind(job, date).run();
  }
  await env.DB.prepare(
    'INSERT OR IGNORE INTO pipeline_claims (job, trade_date, claimed_at, trigger) VALUES (?, ?, ?, ?)'
  ).bind(job, date, tok, trigger).run();
  const got = await env.DB.prepare('SELECT claimed_at FROM pipeline_claims WHERE job = ? AND trade_date = ?').bind(job, date).first();
  return got && String(got.claimed_at) === tok ? tok : null;
}

async function releaseJob(env, job, date, tok) {
  if (!tok) return;
  try {
    await env.DB.prepare('DELETE FROM pipeline_claims WHERE job = ? AND trade_date = ? AND claimed_at = ?').bind(job, date, tok).run();
  } catch (e) { /* ignore */ }
}

async function logRun(env, job, date, status, summary, trigger = 'catchup') {
  await env.DB.prepare(
    'INSERT INTO pipeline_runs (job, trade_date, run_at, status, summary, trigger) VALUES (?, ?, ?, ?, ?, ?)'
  ).bind(job, date, kstIso(), status, JSON.stringify(summary), trigger).run();
}

async function logRiskEvent(env, strategyId, eventType, code, message, tradeDate, details) {
  await env.DB.prepare(
    `INSERT INTO risk_events (strategy_id, event_at, trade_date, event_type, code, message, details_json)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).bind(strategyId, kstIso(), tradeDate, eventType, code, message, JSON.stringify(details || {})).run();
}

function effectiveMorningTp(rows) {
  const dflt = { enabled: !!DEFAULT_MORNING_TP_ENABLED, pct: Number(DEFAULT_MORNING_TP_PCT), source: 'default' };
  const sorted = (rows || []).filter((r) => r && r.morning_tp_pct !== null && r.morning_tp_pct !== undefined)
    .sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')) || String(a.bot_id).localeCompare(String(b.bot_id)));
  if (!sorted.length) return dflt;
  const r = sorted[0];
  const pct = Number(r.morning_tp_pct);
  if (!(Number.isFinite(pct) && pct >= 0.5 && pct <= 20.0)) return dflt;
  const en = r.morning_tp_enabled;
  return { enabled: en === null || en === undefined ? true : Number(en) === 1, pct: round2(pct), source: 'user' };
}

async function feesLastWindow(env, sid, date, windowDays) {
  const w = Math.max(1, Math.trunc(Number(windowDays) || 20));
  const res = await env.DB.prepare(
    'SELECT DISTINCT trade_date FROM forward_daily_snapshots WHERE trade_date <= ? ORDER BY trade_date DESC LIMIT ?'
  ).bind(date, w).all();
  const dates = (res.results || []).map((r) => r.trade_date);
  if (isTradingDate(date)) dates.push(date);
  const uniq = [...new Set(dates)].sort().slice(-w);
  const cutoff = uniq.length ? uniq[0] : date;
  const sum = await env.DB.prepare(
    "SELECT COALESCE(SUM(fee_krw), 0) AS s FROM forward_trades WHERE strategy_id = ? AND trade_date >= ? AND trade_date <= ?"
  ).bind(sid, cutoff, date).first();
  return Number((sum && sum.s) || 0);
}

async function smaContext(env, date, refPrice) {
  const res = await env.DB.prepare(
    'SELECT trade_date, gold_krw FROM daily_prices WHERE is_trading_day = 1 AND trade_date < ? ORDER BY trade_date DESC LIMIT 20'
  ).bind(date).all();
  const closes = (res.results || []).map((r) => Number(r.gold_krw)).filter((n) => Number.isFinite(n) && n > 0).reverse();
  const prevClose = closes.length ? closes[closes.length - 1] : refPrice;
  const series = closes.length ? [...closes.slice(-19), refPrice] : [refPrice];
  const sma20 = series.length >= 10 ? series.reduce((a, b) => a + b, 0) / series.length : null;
  const dayRet = prevClose ? round4((refPrice / prevClose - 1) * 100) : 0;
  return { sma20, dayRet };
}

const ACCOUNT_COLS = ['cash_krw', 'grams', 'avg_cost', 'realized_pnl_krw', 'total_fees_krw',
  'trade_count', 'last_trade_date', 'last_buy_price', 'tranche_count',
  'consecutive_stops', 'cooldown_days_left', 'defensive', 'fee_brake',
  'paused', 'pause_code', 'pause_reason', 'paused_at', 'peak_equity',
  'risk_baseline_equity', 'resumed_at', 'status', 'updated_at'];

// 고정 컬럼 목록(정적 상수)으로만 만든 SET 절 — 값은 전부 ? 바인딩(사용자 입력이 SQL 에 닿지 않음)
const ACCOUNT_SET_SQL = ACCOUNT_COLS.map((c) => `"${c}" = ?`).join(', ');
const ACCOUNT_UPDATE_SQL = ['UPDATE forward_accounts SET', ACCOUNT_SET_SQL, 'WHERE strategy_id = ?'].join(' ');

async function saveAccount(env, acct) {
  const vals = ACCOUNT_COLS.map((c) => (acct[c] === undefined ? null : acct[c]));
  await env.DB.prepare(ACCOUNT_UPDATE_SQL).bind(...vals, acct.strategy_id).run();
}

function normalizeAccountRow(a) {
  // D1 행은 flat 객체 — null 필드를 엔진이 기대하는 기본값으로 정리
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

async function runOpenCheckCatchup(env, date, pred, priceInfo, label) {
  const settings = await readSettings(env);
  const threshold = Number(settings.open_check_gap_pct || DEFAULT_OPEN_GAP_GUARD_PCT);
  const basis = Number(pred.price_basis) || 0;
  const price = Number(priceInfo.price);
  const gap = basis ? round4((price - basis) / basis * 100) : 0;
  const overheated = Math.abs(gap) >= threshold;
  const side = gap > 0 ? '급등' : '급락';
  const note = overheated
    ? `소급 보정(${label}): ${price.toLocaleString('en-US')}원이 08:30 기준가 ${basis.toLocaleString('en-US')}원 대비 ${gap >= 0 ? '+' : ''}${gap.toFixed(2)}% ${side}(기준 ±${threshold}%) → 변동성 과열로 신규 매수 보류`
    : `소급 보정(${label}): ${price.toLocaleString('en-US')}원 · 08:30 기준가 대비 ${gap >= 0 ? '+' : ''}${gap.toFixed(2)}%(기준 ±${threshold}% 이내) → 진정 확인`;
  await env.DB.prepare(
    `INSERT OR REPLACE INTO forward_open_checks (trade_date, checked_at, price_basis, check_price, gap_pct, threshold_pct, status, note)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(date, kstIso(), basis, price, gap, threshold, overheated ? 'overheated' : 'normal', note).run();
  const summary = {
    date, status: overheated ? 'overheated' : 'normal', gap_pct: gap, check_price: price, basis,
    catchup: true, price_source: priceInfo.source, note,
  };
  await logRun(env, 'open_check', date, 'ok', summary, 'catchup');
  return summary;
}

async function runTradeCatchup(env, date, pred, priceInfo, ctx, state) {
  const { settings, ruleBySid, commonRules, accounts, tradesByDateSid, mtpRows } = state;
  const ts = kstIso();
  const refPrice = Number(priceInfo.price);
  const live = priceInfo.kind === 'live';
  const timing = live ? 'intraday' : 'catchup';
  const timingNote = live
    ? `소급 보정(장중 실시간) — ${kstParts().hh}:${pad(kstParts().mm)} KST · 기준가 ${refPrice.toLocaleString('en-US')}원`
    : `소급 보정 — ${date} KRX 종가 ${refPrice.toLocaleString('en-US')}원 기준 (소스 ${priceInfo.source})`;
  const ocRes = await env.DB.prepare('SELECT status FROM forward_open_checks WHERE trade_date = ?').bind(date).first();
  const ocStatus = ocRes ? ocRes.status : null;
  const gapThreshold = Number(settings.open_check_gap_pct || DEFAULT_OPEN_GAP_GUARD_PCT);
  const basis = Number(pred.price_basis) || 0;
  const gapNow = basis ? round4((refPrice - basis) / basis * 100) : 0;
  let guardAction, guardNote;
  const openOverheat = Math.abs(gapNow) >= gapThreshold;
  if (openOverheat) {
    guardAction = 'blocked_overheat';
    guardNote = `15:10 재평가: 현재 기준가 ${refPrice.toLocaleString('en-US')}원이 08:30 기준가 ${basis.toLocaleString('en-US')}원 대비 ${gapNow >= 0 ? '+' : ''}${gapNow.toFixed(2)}% ${gapNow > 0 ? '급등' : '급락'} (±${gapThreshold}% 초과) → 오늘 신규 매수 보류`;
  } else if (ocStatus === 'overheated') {
    guardAction = 'allowed_recovered';
    guardNote = `15:10 재평가: 오전 과열(overheated)이었으나 현재 ${gapNow >= 0 ? '+' : ''}${gapNow.toFixed(2)}%(±${gapThreshold}% 이내)로 진정 → 매수 허용`;
  } else if (ocStatus === null || ocStatus === undefined || ocStatus === 'no_prediction') {
    guardAction = 'allowed_no_open_check';
    guardNote = `15:10 재평가: 09:40 체크 기록 없음(${ocStatus}) — 현재 기준가 대비 ${gapNow >= 0 ? '+' : ''}${gapNow.toFixed(2)}% (±${gapThreshold}% 이내)로 매수 허용`;
  } else {
    guardAction = 'allowed';
    guardNote = `15:10 재평가: 08:30 기준가 대비 ${gapNow >= 0 ? '+' : ''}${gapNow.toFixed(2)}% (±${gapThreshold}% 이내) → 매수 허용`;
  }
  const mtp = effectiveMorningTp(mtpRows);
  const mtpSignalSids = new Set((state.mtpSignalRows || []).filter((r) => r.trade_date === date).map((r) => r.strategy_id));
  const { sma20, dayRet } = await smaContext(env, date, refPrice);

  const actionsSummary = [];
  for (const sid of STRATEGY_IDS) {
    const acct = accounts[sid];
    if (!acct) continue;
    const riskManaged = sid !== 'buy_hold';
    const rules = riskManaged ? (ruleBySid[sid] || commonRules) : { ...DEFAULT_RISK_RULES };
    const doneToday = !!(tradesByDateSid[date] && tradesByDateSid[date][sid]);
    const c = {
      score: Number(pred.composite_score), expected_move_pct: Number(pred.expected_move_pct || 0),
      price: refPrice, day_ret_pct: dayRet, sma20, open_overheat: openOverheat,
      morning_tp_enabled: !!mtp.enabled, morning_tp_pct: mtp.pct, morning_tp_signal: mtpSignalSids.has(sid),
    };
    let cooldownBlockedToday = false;
    let cooldownStartedFlag = false;
    let risk;
    if (riskManaged) {
      if (Number(acct.paused || 0)) {
        risk = { paused: true, blocked_buy: true, defensive: false, fee_brake: false, liquidate: false, cooldown_active: false };
      } else {
        const equityNow = marketValue(acct, refPrice);
        const feesWin = await feesLastWindow(env, sid, date, Number(rules.fee_window_days));
        risk = evaluateRisk(acct, rules, equityNow, acct.peak_equity || acct.initial_capital,
          feesWin, !!acct.fee_brake, !!acct.defensive, acct.risk_baseline_equity);
        cooldownBlockedToday = !!risk.cooldown_active;
        let pauseEventLogged = false;
        for (const ev of (risk.events || [])) {
          await logRiskEvent(env, sid, ev.type, ev.code, ev.message, date,
            { cum_return_pct: risk.cum_return_pct, drawdown_pct: risk.drawdown_pct });
          if (ev.type === 'PAUSE') pauseEventLogged = true;
        }
        acct.fee_brake = risk.fee_brake ? 1 : 0;
        acct.defensive = risk.defensive ? 1 : 0;
        if (risk.circuit_triggered || risk.pause_code === 'MANUAL') {
          acct.paused = 1;
          acct.pause_code = risk.pause_code;
          acct.pause_reason = risk.pause_reason;
          acct.paused_at = ts;
          if (!pauseEventLogged) {
            await logRiskEvent(env, sid, 'PAUSE', risk.pause_code, risk.pause_reason || '자동매매 일시정지', date,
              { cum_return_pct: risk.cum_return_pct, drawdown_pct: risk.drawdown_pct });
          }
        }
      }
    } else {
      risk = { paused: false, blocked_buy: false, defensive: false, fee_brake: false, liquidate: false, cooldown_active: false };
    }
    const action = doneToday ? null : decideAction(sid, acct, c, {
      fee_guard_margin_pct: 1.0, take_profit_pct: 5.0, stop_loss_pct: 3.0,
    }, rules, risk);
    const trade = action ? executeAction(acct, action, refPrice,
      settings.slippage_enabled !== false, Number(settings.slippage_pct), Number(settings.slippage_min_krw)) : null;
    if (trade) {
      acct.last_trade_date = date;
      await env.DB.prepare(
        `INSERT INTO forward_trades
           (strategy_id, trade_date, executed_at, timing, timing_note, side, grams, ref_price, fill_price,
            slippage_krw, gross_krw, fee_krw, net_krw, realized_pnl_krw, cash_after, grams_after,
            reason, note, signal, composite_score, price_source)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(sid, date, ts, timing, timingNote, trade.side, trade.grams, trade.ref_price, trade.fill_price,
        trade.slippage_krw, trade.gross_krw, trade.fee_krw, trade.net_krw,
        trade.realized_pnl_krw === undefined ? null : trade.realized_pnl_krw,
        trade.cash_after, trade.grams_after, trade.reason || null, trade.note || null,
        pred.signal, Number(pred.composite_score), priceInfo.source).run();
      if (trade.side === 'sell' && riskManaged) {
        const evs = registerSellOutcome(acct, rules, trade.realized_pnl_krw, !!trade.is_stop_loss);
        cooldownStartedFlag = cooldownStartedToday(evs);
        for (const ev of evs) {
          await logRiskEvent(env, sid, ev.type, ev.code, ev.message, date, { realized_pnl_krw: trade.realized_pnl_krw });
        }
      }
      if (!tradesByDateSid[date]) tradesByDateSid[date] = {};
      tradesByDateSid[date][sid] = true;
      actionsSummary.push({
        strategy: sid, side: trade.side, grams: trade.grams, ref: trade.ref_price, fill: trade.fill_price,
        slip: trade.slippage_krw, fee: trade.fee_krw, reason: trade.reason,
        realized: trade.realized_pnl_krw === undefined ? null : trade.realized_pnl_krw,
      });
    }
    if (riskManaged) {
      if (!Number(acct.paused || 0)) endOfDayCooldown(acct, cooldownBlockedToday, cooldownStartedFlag);
      acct.status = currentStatus(acct, !!Number(acct.paused || 0));
    } else {
      acct.status = 'NORMAL';
    }
    const equityNow = marketValue(acct, refPrice);
    acct.peak_equity = Math.max(Number(acct.peak_equity || acct.initial_capital), Number(equityNow));
    acct.updated_at = ts;
    await saveAccount(env, acct);
  }
  const summary = {
    date, ref_price: refPrice, price_source: priceInfo.source, timing, timing_note: timingNote,
    signal: pred.signal, open_overheat: openOverheat,
    guard: { threshold_pct: gapThreshold, gap_vs_basis_pct: gapNow, open_check_status: ocStatus,
      open_check_missing: ocStatus === null || ocStatus === undefined, action: guardAction, note: guardNote },
    actions: actionsSummary,
    morning_tp: { enabled: !!mtp.enabled, pct: mtp.pct, source: mtp.source, signals: [...mtpSignalSids] },
    catchup: true,
  };
  await logRun(env, 'trade', date, 'ok', summary, 'catchup');
  return summary;
}

async function runSettleCatchup(env, date, pred, priceInfo, accounts) {
  const ts = kstIso();
  const closePrice = Number(priceInfo.price);
  let evalSummary = null;
  if (pred && !pred.evaluated_at) {
    const basis = Number(pred.price_basis) || 0;
    const ret = basis ? round4((closePrice - basis) / basis * 100) : 0;
    const direction = ret > 0 ? 'up' : (ret < 0 ? 'down' : 'flat');
    const sig = pred.signal;
    let hit;
    if (UP_SIGNALS.has(sig)) hit = direction === 'up' ? 1 : 0;
    else if (DOWN_SIGNALS.has(sig)) hit = direction === 'down' ? 1 : 0;
    else hit = Math.abs(ret) <= ROUNDTRIP_PCT ? 1 : 0;
    await env.DB.prepare(
      `UPDATE forward_predictions SET actual_date = ?, actual_close = ?, actual_return_pct = ?,
         actual_direction = ?, hit = ?, evaluated_at = ? WHERE predict_date = ? AND evaluated_at IS NULL`
    ).bind(date, closePrice, ret, direction, hit, ts, date).run();
    evalSummary = {
      predict_date: date, signal: sig, basis, actual_close: closePrice,
      actual_return_pct: ret, direction, hit: !!hit,
    };
  }
  const snapSummary = [];
  for (const sid of STRATEGY_IDS) {
    const acct = accounts[sid];
    if (!acct) continue;
    const equity = marketValue(acct, closePrice);
    const prev = await env.DB.prepare(
      'SELECT equity_krw FROM forward_daily_snapshots WHERE strategy_id = ? AND trade_date < ? ORDER BY trade_date DESC LIMIT 1'
    ).bind(sid, date).first();
    let dailyRet = 0;
    if (prev && Number(prev.equity_krw) > 0) dailyRet = round4((equity / Number(prev.equity_krw) - 1) * 100);
    const cumRet = round4((equity / Number(acct.initial_capital) - 1) * 100);
    await env.DB.prepare(
      `INSERT OR REPLACE INTO forward_daily_snapshots
         (strategy_id, trade_date, equity_krw, cash_krw, grams, price_krw, daily_return_pct, cum_return_pct, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(sid, date, equity, Math.trunc(acct.cash_krw), Math.trunc(acct.grams), closePrice, dailyRet, cumRet, ts).run();
    acct.peak_equity = Math.max(Number(acct.peak_equity || acct.initial_capital), Number(equity));
    acct.updated_at = ts;
    await saveAccount(env, acct);
    snapSummary.push({ strategy: sid, equity, cum_return_pct: cumRet });
  }
  const summary = {
    date, close_price: closePrice, close_source: priceInfo.source, evaluation: evalSummary,
    snapshots: snapSummary, catchup: true,
  };
  await logRun(env, 'settle', date, 'ok', summary, 'catchup');
  return summary;
}

/**
 * 미처리 거래일 단계를 찾아 소급 보정한다. (대시보드·자동매매 API GET 진입점에서 호출)
 * 반환: { ran: [{date, job, ...}], deferred: [...], missed_premarket: [dates] }
 * 오류가 나도 화면은 정상 응답해야 하므로 호출부에서 try/catch 로 감싼다.
 */
export async function runCatchUp(env, opts = {}) {
  const now = opts.now instanceof Date ? opts.now : new Date();
  const fetchImpl = opts.fetchImpl || fetch;
  const p = kstParts(now);
  const today = kstDateStr(now);
  const mins = p.hh * 60 + p.mm;
  const ctx = { today, mins, now };
  const out = { ran: [], deferred: [], missed_premarket: [] };

  // 0) 공용 계좌 시작일 확인 (테이블이 없으면 보정 대상 없음)
  let accountsRows = [];
  try {
    accountsRows = (await env.DB.prepare('SELECT * FROM forward_accounts').all()).results || [];
  } catch (e) { return out; }
  if (!accountsRows.length) return out;
  const startDate = String(accountsRows[0].start_date || today);
  // 최근 45거래일 범위까지만 스캔(과거 전체 재계산 방지)
  const minDateMs = Date.parse(`${today}T00:00:00Z`) - 60 * 86400000;
  const scanFrom = Date.parse(`${startDate}T00:00:00Z`) < minDateMs ? new Date(minDateMs).toISOString().slice(0, 10) : startDate;
  const dates = tradingDatesBetween(scanFrom, today);
  if (!dates.length) return out;

  // 1) 가벼운 상태 스캔 (한 번의 batch)
  let res;
  try {
    res = await env.DB.batch([
      env.DB.prepare('SELECT predict_date, price_basis, composite_score, expected_move_pct, signal, evaluated_at, actual_close FROM forward_predictions WHERE predict_date >= ?').bind(scanFrom),
      env.DB.prepare('SELECT trade_date, status FROM forward_open_checks WHERE trade_date >= ?').bind(scanFrom),
      env.DB.prepare('SELECT DISTINCT trade_date FROM forward_daily_snapshots WHERE trade_date >= ?').bind(scanFrom),
      env.DB.prepare("SELECT job, trade_date, status FROM pipeline_runs WHERE job IN ('open_check','trade','settle') AND trade_date >= ? AND status = 'ok'").bind(scanFrom),
      env.DB.prepare('SELECT strategy_id, trade_date FROM forward_trades WHERE trade_date >= ?').bind(scanFrom),
      env.DB.prepare('SELECT job, trade_date, claimed_at FROM pipeline_claims'),
    ]);
  } catch (e) {
    // 0007 마이그레이션 전(파이프라인 잠금 테이블 없음)에는 소급 보정을 건너뛴다
    return out;
  }
  const preds = new Map(); ((res[0].results) || []).forEach((r) => preds.set(r.predict_date, r));
  const openChecks = new Map(); ((res[1].results) || []).forEach((r) => openChecks.set(r.trade_date, r));
  const snapDates = new Set(((res[2].results) || []).map((r) => r.trade_date));
  const okRuns = new Set(((res[3].results) || []).map((r) => `${r.job}|${r.trade_date}`));
  const tradesByDateSid = {}; ((res[4].results) || []).forEach((r) => { if (!tradesByDateSid[r.trade_date]) tradesByDateSid[r.trade_date] = {}; tradesByDateSid[r.trade_date][r.strategy_id] = true; });
  const claims = new Map(); ((res[5].results) || []).forEach((r) => claims.set(`${r.job}|${r.trade_date}`, r));

  // 2) 미처리 목록 구성 (거래일 오름차순)
  const pending = [];
  for (const d of dates) {
    const isToday = d === today;
    const pred = preds.get(d) || null;
    if (!pred) {
      if (d < today || mins >= DEADLINE.trade) out.missed_premarket.push(d);
      continue; // 장전 예측이 없던 날은 사후 생성·매매하지 않는다
    }
    if (!openChecks.has(d) && (!isToday || mins >= DEADLINE.open_check)) {
      pending.push({ date: d, job: 'open_check' });
    }
    const tradeDone = okRuns.has(`trade|${d}`);
    if (!tradeDone) {
      if (isToday && mins < DEADLINE.trade) { /* 아직 15:10 이전 — 대기 */ }
      else if (isToday && mins < 9 * 60) { /* 장 시작 전 — 대기 */ }
      else pending.push({ date: d, job: 'trade' });
    }
    const settled = snapDates.has(d) && !!pred.evaluated_at;
    if (!settled && (!isToday || mins >= DEADLINE.settle)) {
      pending.push({ date: d, job: 'settle', requiresTrade: !tradeDone });
    }
  }
  // 3) 실행에 필요한 상태 로드
  const settings = await readSettings(env);
  const ruleRows = (await env.DB.prepare('SELECT * FROM risk_rules').all()).results || [];
  const ruleBySid = {}; ruleRows.forEach((r) => { ruleBySid[r.strategy_id] = normalizeRules(r); });
  const commonRules = normalizeRules(ruleRows.find((r) => r.strategy_id === 'fee_guard') || ruleRows[0] || {});

  // v2.4.0 — 로그인 사용자의 '내 자동매매 계좌'(user_auto_*) 미처리 거래일도 같은 접속에서 멱등 보정한다.
  //          (공용 벤치마크에 처리할 단계가 없어도 사용자 계좌만 뒤처졌으면 여기서 보정)
  if (opts.userId) {
    try {
      out.user = await runUserAutoCatchup(env, opts.userId, {
        now, settings, ruleBySid, commonRules,
        resolvePrice: (d) => resolvePriceForStep(env, d, ctx, fetchImpl),
        smaContext: (d, refPrice) => smaContext(env, d, refPrice),
      });
    } catch (e) {
      out.user = { ran: [], deferred: [], error: true };
      try { console.error('[USER_CATCHUP_SKIPPED]', e && e.stack ? e.stack : e); } catch (_) { /* ignore */ }
    }
  }
  if (!pending.length) return out;

  const accounts = {}; accountsRows.forEach((a) => { accounts[a.strategy_id] = normalizeAccountRow(a); });
  let mtpRows = [];
  let mtpSignalRows = [];
  try { mtpRows = (await env.DB.prepare('SELECT bot_id, morning_tp_enabled, morning_tp_pct, updated_at FROM user_bot_states WHERE morning_tp_pct IS NOT NULL').all()).results || []; } catch (e) { mtpRows = []; }
  try { mtpSignalRows = (await env.DB.prepare('SELECT trade_date, strategy_id FROM forward_morning_tp_signals WHERE trade_date >= ?').bind(scanFrom).all()).results || []; } catch (e) { mtpSignalRows = []; }
  const state = { settings, ruleBySid, commonRules, accounts, tradesByDateSid, mtpRows, mtpSignalRows };

  let jobsRun = 0;
  for (const item of pending) {
    if (jobsRun >= MAX_JOBS_PER_PASS) { out.deferred.push({ ...item, reason: 'batch_limit' }); continue; }
    const d = item.date;
    const pred = preds.get(d) || null;
    if (!pred) continue;

    // 다른 실행(Python 등)이 잡고 있는 잠금이 최신이면 이번 접속에서는 건너뛴다
    const claimKey = `${item.job}|${d}`;
    const existingClaim = claims.get(claimKey);
    if (existingClaim) {
      const claimedMs = Date.parse(String(existingClaim.claimed_at || '').split('|')[0]);
      if (Number.isFinite(claimedMs) && (now.getTime() - claimedMs) <= CLAIM_TTL_MS) {
        out.deferred.push({ ...item, reason: 'in_progress' });
        continue;
      }
    }
    if (item.job === 'settle' && item.requiresTrade) {
      // 같은 거래일 trade 가 아직 완료되지 않았으면(이번 패스에서 방금 처리했으면 ok) 정산하지 않고 먼저 trade 를 처리한다
      const tradeStillPending = !okRuns.has(`trade|${d}`);
      if (tradeStillPending) {
        const tIdx = pending.findIndex((x) => x.date === d && x.job === 'trade');
        if (tIdx >= 0) { out.deferred.push({ ...item, reason: 'waiting_for_trade' }); continue; }
      }
    }

    const priceInfo = await resolvePriceForStep(env, d, ctx, fetchImpl);
    if (!priceInfo || !(priceInfo.price > 0)) {
      out.deferred.push({ ...item, reason: 'no_price' });
      continue;
    }
    const tok = await claimJob(env, item.job, d, 'catchup', now.getTime());
    if (!tok) { out.deferred.push({ ...item, reason: 'claim_busy' }); continue; }
    try {
      if (item.job === 'open_check') {
        const label = priceInfo.kind === 'live' ? '장중 실시간' : `${d} 종가`;
        const s = await runOpenCheckCatchup(env, d, pred, priceInfo, label);
        out.ran.push({ date: d, job: 'open_check', status: s.status, gap_pct: s.gap_pct, price: s.check_price, source: priceInfo.source });
        jobsRun += 1;
      } else if (item.job === 'trade') {
        const s = await runTradeCatchup(env, d, pred, priceInfo, ctx, state);
        okRuns.add(`trade|${d}`);
        out.ran.push({ date: d, job: 'trade', timing: s.timing, actions: s.actions.length, ref_price: s.ref_price, source: priceInfo.source });
        jobsRun += 1;
      } else if (item.job === 'settle') {
        const s = await runSettleCatchup(env, d, pred, priceInfo, accounts);
        pred.evaluated_at = pred.evaluated_at || kstIso();
        out.ran.push({ date: d, job: 'settle', close_price: s.close_price, hit: s.evaluation ? s.evaluation.hit : null, source: priceInfo.source });
        jobsRun += 1;
      }
    } catch (e) {
      out.deferred.push({ ...item, reason: 'error' });
      try { console.error('[CATCHUP_FAILED]', item.job, d, e && e.stack ? e.stack : e); } catch (_) { /* ignore */ }
    } finally {
      await releaseJob(env, item.job, d, tok);
    }
  }
  return out;
}
