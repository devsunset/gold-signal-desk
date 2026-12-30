// 내 수동매매 모의계좌 API (v2.0.2 사용자별 분리) — 1g 정수 · 10원 호가 · 수수료 0.22% · 슬리피지 · 하루 최대 1회
//  - GET  : 비로그인 → 공용 프리뷰(price/settings/fees)만 200 { auth_required: true }.
//           로그인 → 본인 user_manual_accounts + user_manual_trades 만 반환.
//  - POST : guardUserWrite(동일 오리진 · application/json · 로그인 세션 필수) — 미로그인 401.
//           모든 변경은 session.user.id 기준 행에만 적용된다(낙관적 락 version/op_id).
import {
  VERSION, FEE_PCT, ROUNDTRIP_PCT, TAX_PCT, TICK, DEFAULT_INITIAL_CAPITAL, MIN_SEED, MAX_SEED,
  calcFee, slippageAdjust, buyCost, sellProceeds, maxBuyGrams, frictionPct,
  ceilTick, kstDateStr, kstIso, marketStatus, jsonResponse, errorResponse, serverError, readSettings,
  breakEvenSellRef, roundTripBreakEven, breakEvenText, kstParts,
} from '../_lib/domain.js';
import { loadReferencePrice, prevCloseFor, changeFromPrevClose } from '../_lib/price.js';
import { buildQuote, quoteToReference } from './quote.js';
import { guardUserWrite, getSessionUser, logAdminAudit } from '../_lib/auth.js';
import { resetUserAutoAccounts } from '../_lib/user_auto.js';


function round2(n) { return Math.round(Number(n || 0) * 100) / 100; }

async function ensureUserAccount(env, userId) {
  let acct = await env.DB.prepare('SELECT * FROM user_manual_accounts WHERE user_id = ?').bind(userId).first();
  if (!acct) {
    const seed = DEFAULT_INITIAL_CAPITAL;
    await env.DB.prepare(
      `INSERT OR IGNORE INTO user_manual_accounts (user_id, initial_seed, cash, gold_grams, avg_cost, realized_pnl, total_fees, trade_count, last_trade_date, free_fill, version, last_op_id, updated_at)
       VALUES (?, ?, ?, 0, 0, 0, 0, 0, NULL, 1, 0, NULL, ?)`
    ).bind(userId, seed, seed, kstIso()).run();
    acct = await env.DB.prepare('SELECT * FROM user_manual_accounts WHERE user_id = ?').bind(userId).first();
  }
  return acct;
}

async function loadRaw(env, user) {
  const [acct, tradesRes, settings, ref, dailyRes] = await Promise.all([
    user ? ensureUserAccount(env, user.id) : Promise.resolve(null),
    user
      ? env.DB.prepare('SELECT * FROM user_manual_trades WHERE user_id = ? ORDER BY id DESC LIMIT 100').bind(user.id).all()
      : Promise.resolve({ results: [] }),
    readSettings(env),
    loadReferencePrice(env),
    // v2.2.4 — 전일 종가 대비 등락(데스크와 같은 규칙): 최근 거래일 일봉 2개(최신·직전)만 읽는다.
    env.DB.prepare('SELECT trade_date, gold_krw FROM daily_prices WHERE is_trading_day = 1 ORDER BY trade_date DESC LIMIT 2')
      .all().catch(() => ({ results: [] })),
  ]);
  return { acct, ref, trades: tradesRes.results || [], settings, user, dailyRows: (dailyRes && dailyRes.results) || [] };
}

function buildPayload({ acct, ref, trades, settings, user, dailyRows }) {
  const ms = marketStatus();
  const today = ms.kstDate;
  const refPrice = ref ? Number(ref.price) : 0;
  const latestDaily = dailyRows && dailyRows[0] ? dailyRows[0] : null;
  const prevDaily = dailyRows && dailyRows[1] ? dailyRows[1] : null;
  // v2.2.4 — 주문 기준가의 전일 종가 대비 등락(데스크 price.change_krw·change_pct 와 같은 헬퍼·같은 값).
  const prevClose = prevCloseFor(ref, latestDaily, prevDaily);
  const chg = changeFromPrevClose(refPrice, prevClose);
  const friction = frictionPct(settings.slippage_pct, settings.slippage_enabled);
  // 1g 매수→매도 기준 손익분기(현재 기준가 기준) — 데스크·수동매매 미리보기가 같은 값을 쓴다.
  const roundBe = roundTripBreakEven(refPrice, settings);
  const base = {
    ok: true, version: VERSION, kstNow: ms.kstNow, market_status: ms,
    price: {
      ref: refPrice,
      price_as_of: ref ? ref.price_as_of : null,
      price_as_of_is_date: ref ? ref.source_kind === 'daily_close' : true,
      quote_time: ref ? ref.quote_time || null : null,
      as_of_date: ref ? ref.trade_date : null,
      source: ref ? ref.source_kind : 'daily_close',
      source_kind: ref ? ref.source_kind : 'daily_close',
      source_label: ref ? ref.source_label : 'KRX 종가 기준',
      price_kind: ref && ref.price_kind ? ref.price_kind : ((ref && ref.krx_price) ? 'krx' : 'theoretical'),
      is_fallback: ref ? !!(ref.is_fallback || !ref.krx_price) : true,
      krx_price: ref && ref.krx_price !== undefined ? ref.krx_price : null,
      theoretical_price: ref && ref.theoretical_price !== undefined ? ref.theoretical_price : null,
      premium_pct: ref && ref.premium_pct !== undefined ? ref.premium_pct : null,
      usd_oz: ref ? ref.gold_usd : null,
      usdkrw: ref ? ref.usdkrw : null,
      // v2.2.4 — 전일 종가 대비 등락(수동매매 주문 기준가 스트립 표시용).
      //  prev_close = 등락의 기준이 된 전일 종가 · last_close_krw/prev_close 로 클라이언트가 실시간 시세 병합 시 재계산한다.
      prev_close: prevClose,
      change_krw: chg.change_krw,
      change_pct: chg.change_pct,
      last_close_krw: latestDaily ? Number(latestDaily.gold_krw) : null,
      last_close_date: latestDaily ? latestDaily.trade_date : null,
    },
    settings: {
      slippage_enabled: settings.slippage_enabled,
      slippage_pct: settings.slippage_pct,
      slippage_min_krw: settings.slippage_min_krw,
    },
    fees: {
      buy_pct: FEE_PCT, sell_pct: FEE_PCT, roundtrip_pct: ROUNDTRIP_PCT, tax_pct: TAX_PCT,
      slippage_pct: settings.slippage_pct, slippage_enabled: settings.slippage_enabled,
      friction_pct: round2(friction),
      tick: TICK,
      // 손익분기 통일 필드 — 현재 기준가 1g 매수→매도 실제 매도 기준가·상승률(10원 호가·수수료 반올림)
      break_even_price: roundBe ? roundBe.break_even_ref : null,
      break_even_rise_pct: roundBe ? roundBe.rise_pct : null,
      break_even_buy_fill: roundBe ? roundBe.buy_fill : null,
      break_even_cost_1g: roundBe ? roundBe.cost_1g : null,
      break_even_text: breakEvenText(roundBe, settings),
    },
  };

  if (!acct) {
    return {
      ...base, auth_required: true, user: null,
      account: null, limits: null, trades: [],
    };
  }

  const seed = Number(acct.initial_seed), cash = Number(acct.cash), grams = Number(acct.gold_grams), avg = Number(acct.avg_cost || 0);
  const marketValue = grams * refPrice;
  const equity = cash + marketValue;
  const unrealized = grams > 0 ? Math.round(marketValue - avg * grams) : 0;
  const unrealizedPct = grams > 0 && avg > 0 ? Math.round((refPrice / avg - 1) * 10000) / 100 : 0;
  const totalPnl = equity - seed;
  // 실제 손익분기: 보유 중이면 평단(수수료·매수 슬리피지 포함) 기준, 미보유면 현재 기준가 1g 매수 가정(roundBe 와 동일)
  let be = null, beBasis = null;
  if (grams > 0 && avg > 0) {
    const beRef = breakEvenSellRef(avg, settings);
    if (beRef) { be = { break_even_ref: beRef, rise_pct: refPrice ? round2((beRef / refPrice - 1) * 100) : 0 }; beBasis = 'holdings'; }
  }
  if (!be) { be = roundBe; beBasis = 'new_buy_1g'; }
  const todayTraded = acct.last_trade_date === today;

  return {
    ...base, auth_required: false,
    user: user ? { id: user.id, username: user.username, display_name: user.display_name } : null,
    account: {
      seed_krw: seed, cash_krw: cash, grams, avg_cost: avg,
      market_value: marketValue, equity, total_pnl: totalPnl,
      return_pct: seed ? Math.round(totalPnl / seed * 10000) / 100 : 0,
      unrealized_pnl: unrealized, unrealized_pnl_pct: unrealizedPct,
      realized_pnl_krw: Number(acct.realized_pnl || 0),
      total_fees_krw: Number(acct.total_fees || 0),
      trade_count: Number(acct.trade_count || 0),
      last_trade_date: acct.last_trade_date || null,
      today_traded: todayTraded,
      free_fill: Number(acct.free_fill ? 1 : 0),
      break_even_price: be ? be.break_even_ref : null,
      break_even_rise_pct: be ? be.rise_pct : null,
      break_even_basis: beBasis,
      break_even_fee_only_price: (grams > 0 && avg > 0) ? ceilTick(avg / (1 - 0.0022)) : null,
      break_even_rise_with_slippage_pct: round2(friction),
      max_buy_grams_without_slippage: maxBuyGrams(cash, refPrice),
    },
    limits: {
      daily_limit: 1, today_traded: todayTraded,
      message: todayTraded ? '오늘은 이미 1회 매매했습니다. 하루 최대 1회 제한(모의투자) — 내일 다시 가능합니다.' : null,
    },
    trades: trades.map((t) => ({
      id: t.id, trade_date: t.trade_date, executed_at: t.created_at, side: t.side, grams: Number(t.grams),
      ref_price: Number(t.market_price), fill_price: Number(t.exec_price), slippage_krw: Number(t.slippage_krw || 0),
      gross_krw: Number(t.gross_amount), fee_krw: Number(t.fee), net_krw: Number(t.net_amount),
      realized_pnl_krw: t.realized_pnl === null || t.realized_pnl === undefined ? null : Number(t.realized_pnl),
      cash_after: Number(t.cash_after), grams_after: Number(t.gold_after), mode: t.mode, note: t.note,
    })),
  };
}

export async function onRequestGet(context) {
  try {
    const user = await getSessionUser(context.env, context.request);
    const raw = await loadRaw(context.env, user);
    return jsonResponse(buildPayload(raw), 200, { 'Cache-Control': 'no-store' });
  } catch (e) {
    return serverError('PORTFOLIO_LOAD_FAILED', e);
  }
}

function parseGramsInput(v) {
  let n;
  if (typeof v === 'number') n = v;
  else if (typeof v === 'string' && v.trim() !== '' && /^-?\d+$/.test(v.trim())) n = Number(v);
  else return null;
  if (!Number.isInteger(n)) return null;
  return n;
}

export async function onRequestPost(context) {
  const { env, request } = context;
  const gate = await guardUserWrite(context);
  if (gate.error) return gate.error;
  const body = gate.body;
  const user = gate.user;
  const userId = user.id;
  const action = body.action;
  const now = kstIso();
  const ms = marketStatus();
  const today = ms.kstDate;

  try {
    const acct = await ensureUserAccount(env, userId);
    const [refRow, settings] = await Promise.all([loadReferencePrice(env), readSettings(env)]);
    let ref = refRow ? Number(refRow.price) : 0;
    // v2.2.0 — 주문 체결 기준가: /api/quote 와 같은 실시간 KRX 금현물 시세(buildQuote)를 먼저 조회한다.
    // 실패(네트워크·시세 없음) 시에만 latest_quote·daily_prices 폴백(refRow)을 사용한다.
    let orderRefRow = refRow;
    let orderRefSource = refRow ? (refRow.source_kind || 'latest_quote') : null;
    let orderRefTime = refRow ? (refRow.price_as_of || refRow.quote_time || null) : null;
    let orderRefLive = false;
    // v2.2.1 — 상태 변경 POST 응답 전체(주문·reset_daily·reset·set_seed·set_free_fill)가 같은 실시간 KRX 시세(buildQuote)를
    // 기준가로 쓴다. 조회는 요청당 한 번만 하고, 실패 시에만 latest_quote·daily_prices 폴백(refRow)을 유지한다.
    let liveResolved = false;
    const resolveLiveRef = async () => {
      if (liveResolved) return orderRefLive;
      liveResolved = true;
      try {
        const fetchImpl = typeof context.fetchImpl === 'function' ? context.fetchImpl : fetch;
        const q = await buildQuote(fetchImpl);
        const liveRef = quoteToReference(q, refRow, now);
        if (liveRef && Number(liveRef.price) > 0) {
          orderRefRow = liveRef;
          ref = Number(liveRef.price);
          orderRefSource = (q && (q.source || q.price_kind)) || 'live_quote';
          orderRefTime = (q && (q.krx_traded_at || q.fetched_at)) || liveRef.price_as_of || now;
          orderRefLive = true;
        }
      } catch (e) { /* 실시간 시세 실패 → latest_quote 폴백 유지 */ }
      return orderRefLive;
    };
    const refMeta = () => ({ ref_price: ref, ref_source: orderRefSource, ref_time: orderRefTime, ref_live: orderRefLive });
    const postPayload = async () => {
      await resolveLiveRef();
      const fresh = await loadRaw(env, user);
      // buildPayload 에 실시간 기준가를 넘겨 price.ref·손익분기·평가액이 모두 같은 기준가를 쓰게 한다.
      return buildPayload({ ...fresh, ref: orderRefRow || fresh.ref });
    };

    if (action === 'set_free_fill') {
      if (typeof body.value !== 'boolean') {
        return errorResponse('INVALID_VALUE', 'value 는 true 또는 false (boolean) 여야 합니다.', 400);
      }
      const val = body.value ? 1 : 0;
      await env.DB.prepare('UPDATE user_manual_accounts SET free_fill=?, updated_at=? WHERE user_id=?').bind(val, now, userId).run();
      await logAdminAudit(env, request, 'PORTFOLIO_SET_FREE_FILL', `user=${user.username} free_fill=${val}`);
      return jsonResponse({ ...(await postPayload()), ...refMeta(), message: val ? '시뮬레이션 자유 체결을 켰습니다. 장외에도 현재 기준가로 즉시 체결됩니다.' : '시뮬레이션 자유 체결을 껐습니다. 평일 09:00~15:30 KST 장중에만 체결됩니다.' });
    }

    if (action === 'reset_daily') {
      await env.DB.prepare('UPDATE user_manual_accounts SET last_trade_date=NULL, updated_at=? WHERE user_id=?').bind(now, userId).run();
      await logAdminAudit(env, request, 'PORTFOLIO_RESET_DAILY', `user=${user.username} 당일 매매 한도 리셋`);
      return jsonResponse({ ...(await postPayload()), ...refMeta(), message: '오늘 매매 한도를 리셋했습니다 (시뮬레이션). 다시 1회 체결할 수 있습니다.' });
    }

    if (action === 'reset' || action === 'set_seed') {
      let seed = Number(acct.initial_seed);
      if (action === 'set_seed') {
        const rawSeed = body.seed_krw;
        if (typeof rawSeed !== 'number' || !Number.isFinite(rawSeed) || !Number.isInteger(rawSeed)
            || rawSeed < MIN_SEED || rawSeed > MAX_SEED) {
          return errorResponse('INVALID_SEED', '초기 시드는 1,000,000원 ~ 1,000,000,000원 범위의 정수여야 합니다.', 400);
        }
        seed = rawSeed;
      }
      const keepFree = Number(acct.free_fill ? 1 : 0);
      const opId = crypto.randomUUID();
      await env.DB.batch([
        env.DB.prepare(
          `UPDATE user_manual_accounts SET initial_seed=?, cash=?, gold_grams=0, avg_cost=0, realized_pnl=0,
             total_fees=0, trade_count=0, last_trade_date=NULL, free_fill=?, updated_at=?,
             version=COALESCE(version, 0) + 1, last_op_id=? WHERE user_id=?`
        ).bind(seed, seed, keepFree, now, opId, userId),
        env.DB.prepare('DELETE FROM user_manual_trades WHERE user_id = ?').bind(userId),
      ]);
      // v2.4.0 — 내 자동매매 계좌(user_auto_*)도 새 시드·새 시작 거래일로 함께 초기화한다(성향은 유지).
      try { await resetUserAutoAccounts(env, userId, seed, new Date()); } catch (e) {
        try { console.error('[USER_AUTO_RESET_SKIPPED]', e && e.message ? e.message : e); } catch (_) { /* ignore */ }
      }
      await logAdminAudit(env, request, action === 'set_seed' ? 'PORTFOLIO_SET_SEED' : 'PORTFOLIO_RESET', `user=${user.username} seed=${seed}`);
      return jsonResponse({
        ...(await postPayload()), ...refMeta(),
        message: action === 'set_seed'
          ? `초기 시드를 ${seed.toLocaleString('ko-KR')}원으로 설정하고 계좌를 초기화했습니다.`
          : `계좌를 초기화했습니다. (시드 ${seed.toLocaleString('ko-KR')}원 · 0g · 거래 0건)`,
      });
    }

    if (action === 'buy' || action === 'sell' || action === 'sell_all') {
      // 주문 차단 조건(장외·하루 1회·수량 오류)은 실시간 시세 조회 전에 먼저 검사한다.
      const freeFill = Number(acct.free_fill ? 1 : 0) === 1;
      if (!ms.open && !freeFill) {
        return errorResponse('MARKET_CLOSED',
          `현재 장외 시간입니다(${ms.kstTime} KST · 평일 09:00~15:30 장 운영${ms.is_holiday ? ` · 오늘은 휴장일(${ms.holiday})` : ''}). '시뮬레이션 자유 체결'을 켜면 언제든 현재 기준가로 체결됩니다.`, 403);
      }
      if (acct.last_trade_date === today) {
        return errorResponse('DAILY_LIMIT',
          '오늘은 이미 1회 매매했습니다. 하루 최대 1회 제한(수동 계좌·자동매매 봇 동일)으로 같은 날짜 2회째는 차단됩니다. 내일 다시 시도하거나 "오늘 매매 한도 리셋"을 눌러 시뮬레이션하세요.', 409, {
            daily_limit: 1, last_trade_date: acct.last_trade_date,
          });
      }
      const side = action === 'buy' ? 'buy' : 'sell';
      let grams;
      if (action === 'sell_all') {
        grams = Number(acct.gold_grams);
        if (grams < 1) return errorResponse('NO_HOLDINGS', '보유 중인 금이 없어 전량 매도할 수 없습니다.', 400);
      } else {
        grams = parseGramsInput(body.grams);
        if (grams === null || grams < 1) return errorResponse('INVALID_GRAMS', '매매 수량은 1g 이상의 정수여야 합니다.', 400);
        if (grams > 100000) return errorResponse('INVALID_GRAMS', '한 번에 100,000g 을 넘을 수 없습니다.', 400);
      }
      // v2.2.0 — /api/quote 와 같은 실시간 KRX 시세(buildQuote)로 체결 기준가를 잡는다(실패 시에만 latest_quote 폴백).
      await resolveLiveRef();
      if (!ref) return errorResponse('NO_PRICE', '기준가 시세가 없어 주문할 수 없습니다.', 503);
      const { fill, slip } = slippageAdjust(ref, side, settings.slippage_enabled, settings.slippage_pct, settings.slippage_min_krw);
      const mode = ms.open ? '장중 체결' : '시뮬레이션 자유 체결';
      const cash = Number(acct.cash), held = Number(acct.gold_grams), avg = Number(acct.avg_cost || 0);
      const version = Number(acct.version || 0);
      let message = '';
      let tradeRow;
      let upd;

      if (side === 'buy') {
        const { gross, fee, total } = buyCost(grams, fill);
        if (total > cash) {
          return errorResponse('INSUFFICIENT_CASH',
            `현금 부족: 필요 ${total.toLocaleString('ko-KR')}원(체결 ${gross.toLocaleString('ko-KR')}원 + 수수료 ${fee.toLocaleString('ko-KR')}원), 보유 현금 ${cash.toLocaleString('ko-KR')}원.`, 400);
        }
        const newG = held + grams;
        const newAvg = (avg * held + total) / newG;
        const newCash = cash - total;
        // (user_id, trade_date, created_at, side, grams, market_price, slippage_krw, exec_price, gross_amount, fee, net_amount, realized_pnl, cash_after, gold_after, mode, note)
        tradeRow = [userId, today, now, 'buy', grams, ref, slip, fill, gross, fee, total, null, newCash, newG, mode,
          `매수 ${grams}g · 기준가 ${ref.toLocaleString('ko-KR')}원 → 체결가 ${fill.toLocaleString('ko-KR')}원(슬리피지 +${slip.toLocaleString('ko-KR')}원)`];
        upd = [newCash, newG, newAvg, Number(acct.realized_pnl || 0), Number(acct.total_fees || 0) + fee,
          Number(acct.trade_count || 0) + 1, today, now];
        message = `매수 체결: ${grams}g × ${fill.toLocaleString('ko-KR')}원 · 수수료 ${fee.toLocaleString('ko-KR')}원 · 총 결제 ${total.toLocaleString('ko-KR')}원 (${mode})`;
      } else {
        if (grams > held) {
          return errorResponse('INSUFFICIENT_GRAMS', `보유 수량 부족: ${grams}g 매도 요청, 보유 ${held}g.`, 400);
        }
        const { gross, fee, proceeds } = sellProceeds(grams, fill);
        const realized = Math.round(proceeds - avg * grams);
        const newG = held - grams;
        const newAvg = newG > 0 ? avg : 0;
        const newCash = cash + proceeds;
        tradeRow = [userId, today, now, 'sell', grams, ref, slip, fill, gross, fee, proceeds, realized, newCash, newG, mode,
          `매도 ${grams}g · 기준가 ${ref.toLocaleString('ko-KR')}원 → 체결가 ${fill.toLocaleString('ko-KR')}원(슬리피지 −${slip.toLocaleString('ko-KR')}원)`];
        upd = [newCash, newG, newAvg, Number(acct.realized_pnl || 0) + realized, Number(acct.total_fees || 0) + fee,
          Number(acct.trade_count || 0) + 1, today, now];
        message = `매도 체결: ${grams}g × ${fill.toLocaleString('ko-KR')}원 · 수수료 ${fee.toLocaleString('ko-KR')}원 · 실수령 ${proceeds.toLocaleString('ko-KR')}원 · 실현손익 ${realized >= 0 ? '+' : ''}${realized.toLocaleString('ko-KR')}원`;
      }

      // 낙관적 락: 본인 행의 version + 최근 거래일 조건이 모두 맞을 때만 갱신. 실패(0행) 시 거래 기록도 INSERT 되지 않는다(op_id 가드).
      const opId = crypto.randomUUID();
      const updStmt = env.DB.prepare(
        `UPDATE user_manual_accounts SET cash=?, gold_grams=?, avg_cost=?, realized_pnl=?, total_fees=?,
           trade_count=?, last_trade_date=?, updated_at=?, version=COALESCE(version, 0) + 1, last_op_id=?
         WHERE user_id=? AND version=? AND (last_trade_date IS NULL OR last_trade_date<>?) AND cash=? AND gold_grams=?`
      ).bind(...upd, opId, userId, version, today, cash, held);
      const insStmt = env.DB.prepare(
        `INSERT INTO user_manual_trades (user_id, trade_date, created_at, side, grams, market_price, slippage_krw,
           exec_price, gross_amount, fee, net_amount, realized_pnl, cash_after, gold_after, mode, note)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
         WHERE EXISTS (SELECT 1 FROM user_manual_accounts WHERE user_id = ? AND last_op_id = ? AND version = ?)`
      ).bind(...tradeRow, userId, opId, version + 1);
      const batchRes = await env.DB.batch([updStmt, insStmt]);
      const changed = Number(batchRes?.[0]?.meta?.changes || 0);
      if (changed !== 1) {
        return errorResponse('CONCURRENT_ORDER', '다른 요청이 먼저 처리되어 주문이 취소되었습니다(동시 주문·중복 클릭 방지). 새로고침 후 다시 시도해 주세요.', 409);
      }
      await logAdminAudit(env, request, 'PORTFOLIO_ORDER', `user=${user.username} ${action} ${grams}g @${fill} (${mode})`);
      // 주문 응답에는 실제 체결에 쓴 기준가 메타를 반환하고, 화면에도 같은 기준가를 돌려준다.
      // 클라이언트가 미리보기 기준가(preview_ref_price)를 보냈고 체결 시점 호가가 달라진 경우에만 차이를 안내한다.
      const rawPreview = body.preview_ref_price;
      const previewRef = (typeof rawPreview === 'number' && Number.isFinite(rawPreview) && rawPreview > 0)
        ? Math.trunc(rawPreview)
        : (typeof rawPreview === 'string' && /^\d+$/.test(rawPreview.trim()) ? Number(rawPreview.trim()) : null);
      const priceChanged = !!(previewRef && previewRef !== ref);
      const orderMeta = {
        ref_price: ref, ref_source: orderRefSource, ref_time: orderRefTime, ref_live: orderRefLive,
        preview_ref_price: previewRef, price_changed: priceChanged,
        price_diff_krw: priceChanged ? ref - previewRef : 0,
      };
      const finalMessage = priceChanged
        ? `주문 시점 호가가 바뀌었습니다 — 미리보기 기준가 ${previewRef.toLocaleString('ko-KR')}원 → 실제 체결 기준가 ${ref.toLocaleString('ko-KR')}원(${ref >= previewRef ? '+' : ''}${(ref - previewRef).toLocaleString('ko-KR')}원). ${message}`
        : message;
      const fresh = await loadRaw(env, user);
      // buildPayload 에 체결에 쓴 기준가를 넘겨 손익분기·평가액·배지까지 응답 전체가 같은 기준가를 쓰게 한다.
      const payload = buildPayload({ ...fresh, ref: orderRefRow || fresh.ref });
      return jsonResponse({ ...payload, message: finalMessage, ...orderMeta, order: orderMeta });
    }

    return errorResponse('UNKNOWN_ACTION', `알 수 없는 action: ${typeof action === 'string' ? action.slice(0, 40) : typeof action}`, 400);
  } catch (e) {
    return serverError('PORTFOLIO_ACTION_FAILED', e);
  }
}
