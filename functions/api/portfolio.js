// 내 수동 모의투자 계좌 API — 1g 정수 · 10원 호가 · 수수료 0.22% · 슬리피지 · 하루 최대 1회
import {
  VERSION, FEE_PCT, ROUNDTRIP_PCT, TAX_PCT, TICK,
  calcFee, slippageAdjust, buyCost, sellProceeds, maxBuyGrams, frictionPct,
  ceilTick, kstDateStr, kstIso, marketStatus, jsonResponse, errorResponse, readSettings,
} from '../_lib/domain.js';

const MIN_SEED = 1000000;
const MAX_SEED = 1000000000;

async function loadRaw(env) {
  const [acctRes, priceRes, tradesRes, settings] = await Promise.all([
    env.DB.prepare('SELECT * FROM manual_account WHERE id = 1').all(),
    env.DB.prepare('SELECT trade_date, gold_usd, usdkrw, gold_krw, gold_krw_krx, price_source FROM daily_prices ORDER BY trade_date DESC LIMIT 1').all(),
    env.DB.prepare('SELECT * FROM manual_trades ORDER BY id DESC LIMIT 100').all(),
    readSettings(env),
  ]);
  let acct = acctRes.results?.[0];
  if (!acct) {
    await env.DB.prepare(`INSERT OR IGNORE INTO manual_account (id, seed_krw, cash_krw, free_fill, updated_at) VALUES (1, 10000000, 10000000, 1, ?)`).bind(kstIso()).run();
    acct = (await env.DB.prepare('SELECT * FROM manual_account WHERE id = 1').all()).results[0];
  }
  const priceRow = priceRes.results?.[0] || null;
  return { acct, priceRow, trades: tradesRes.results || [], settings };
}

function buildPayload({ acct, priceRow, trades, settings }) {
  const ms = marketStatus();
  const today = ms.kstDate;
  const ref = priceRow ? Number(priceRow.gold_krw) : 0;
  const seed = Number(acct.seed_krw), cash = Number(acct.cash_krw), grams = Number(acct.grams), avg = Number(acct.avg_cost || 0);
  const marketValue = grams * ref;
  const equity = cash + marketValue;
  const unrealized = grams > 0 ? Math.round(marketValue - avg * grams) : 0;
  const unrealizedPct = grams > 0 && avg > 0 ? Math.round((ref / avg - 1) * 10000) / 100 : 0;
  const totalPnl = equity - seed;
  const friction = frictionPct(settings.slippage_pct, settings.slippage_enabled);
  const breakEvenPrice = grams > 0 && avg > 0 ? ceilTick(avg / (1 - 0.0022)) : null;
  const todayTraded = acct.last_trade_date === today;
  return {
    ok: true, version: VERSION, kstNow: ms.kstNow, market_status: ms,
    price: {
      ref, as_of_date: priceRow?.trade_date || null,
      source: 'theoretical', source_label: '이론 환산가 (10원 호가 반올림)',
      usd_oz: priceRow ? Number(priceRow.gold_usd) : null,
      usdkrw: priceRow ? Number(priceRow.usdkrw) : null,
    },
    settings: {
      slippage_enabled: settings.slippage_enabled,
      slippage_pct: settings.slippage_pct,
      slippage_min_krw: settings.slippage_min_krw,
    },
    fees: {
      buy_pct: FEE_PCT, sell_pct: FEE_PCT, roundtrip_pct: ROUNDTRIP_PCT, tax_pct: TAX_PCT,
      slippage_pct: settings.slippage_pct, slippage_enabled: settings.slippage_enabled,
      friction_pct: Math.round(friction * 100) / 100,
      tick: TICK,
    },
    account: {
      seed_krw: seed, cash_krw: cash, grams, avg_cost: avg,
      market_value: marketValue, equity, total_pnl: totalPnl,
      return_pct: seed ? Math.round(totalPnl / seed * 10000) / 100 : 0,
      unrealized_pnl: unrealized, unrealized_pnl_pct: unrealizedPct,
      realized_pnl_krw: Number(acct.realized_pnl_krw || 0),
      total_fees_krw: Number(acct.total_fees_krw || 0),
      trade_count: Number(acct.trade_count || 0),
      last_trade_date: acct.last_trade_date || null,
      today_traded: todayTraded,
      free_fill: Number(acct.free_fill ? 1 : 0),
      break_even_price: breakEvenPrice,
      break_even_rise_pct: ROUNDTRIP_PCT,
      break_even_rise_with_slippage_pct: Math.round(friction * 100) / 100,
      max_buy_grams_without_slippage: maxBuyGrams(cash, ref),
    },
    limits: {
      daily_limit: 1, today_traded: todayTraded,
      message: todayTraded ? '오늘은 이미 1회 매매했습니다. 하루 최대 1회 제한(모의투자) — 내일 다시 가능합니다.' : null,
    },
    trades: trades.map((t) => ({
      id: t.id, trade_date: t.trade_date, executed_at: t.executed_at, side: t.side, grams: Number(t.grams),
      ref_price: Number(t.ref_price), fill_price: Number(t.fill_price), slippage_krw: Number(t.slippage_krw || 0),
      gross_krw: Number(t.gross_krw), fee_krw: Number(t.fee_krw), net_krw: Number(t.net_krw),
      realized_pnl_krw: t.realized_pnl_krw === null ? null : Number(t.realized_pnl_krw),
      cash_after: Number(t.cash_after), grams_after: Number(t.grams_after), mode: t.mode, note: t.note,
    })),
  };
}

export async function onRequestGet(context) {
  try {
    const raw = await loadRaw(context.env);
    return jsonResponse(buildPayload(raw));
  } catch (e) {
    return errorResponse('PORTFOLIO_LOAD_FAILED', String(e && e.message || e), 500);
  }
}

export async function onRequestPost(context) {
  const { env, request } = context;
  let body;
  try { body = await request.json(); } catch (e) { return errorResponse('BAD_JSON', 'JSON 본문이 필요합니다.', 400); }
  const action = body.action;
  const now = kstIso();
  const ms = marketStatus();
  const today = ms.kstDate;

  try {
    const raw = await loadRaw(env);
    const acct = raw.acct;
    const ref = raw.priceRow ? Number(raw.priceRow.gold_krw) : 0;
    const settings = raw.settings;

    if (action === 'set_free_fill') {
      const val = body.value ? 1 : 0;
      await env.DB.prepare('UPDATE manual_account SET free_fill=?, updated_at=? WHERE id=1').bind(val, now).run();
      const fresh = await loadRaw(env);
      return jsonResponse({ ...buildPayload(fresh), message: val ? '시뮬레이션 자유 체결을 켰습니다. 장외에도 현재 기준가로 즉시 체결됩니다.' : '시뮬레이션 자유 체결을 껐습니다. 평일 09:00~15:30 KST 장중에만 체결됩니다.' });
    }

    if (action === 'reset_daily') {
      await env.DB.prepare('UPDATE manual_account SET last_trade_date=NULL, updated_at=? WHERE id=1').bind(now).run();
      const fresh = await loadRaw(env);
      return jsonResponse({ ...buildPayload(fresh), message: '오늘 매매 한도를 리셋했습니다 (시뮬레이션). 다시 1회 체결할 수 있습니다.' });
    }

    if (action === 'reset' || action === 'set_seed') {
      let seed = Number(acct.seed_krw);
      if (action === 'set_seed') {
        seed = Math.trunc(Number(body.seed_krw));
        if (!Number.isFinite(seed) || seed < MIN_SEED || seed > MAX_SEED) {
          return errorResponse('INVALID_SEED', '초기 시드는 1,000,000원 ~ 1,000,000,000원 범위여야 합니다.', 400);
        }
      }
      const keepFree = Number(acct.free_fill ? 1 : 0);
      await env.DB.batch([
        env.DB.prepare(
          `UPDATE manual_account SET seed_krw=?, cash_krw=?, grams=0, avg_cost=0, realized_pnl_krw=0,
             total_fees_krw=0, trade_count=0, last_trade_date=NULL, free_fill=?, updated_at=? WHERE id=1`
        ).bind(seed, seed, keepFree, now),
        env.DB.prepare('DELETE FROM manual_trades'),
      ]);
      const fresh = await loadRaw(env);
      return jsonResponse({
        ...buildPayload(fresh),
        message: action === 'set_seed'
          ? `초기 시드를 ${seed.toLocaleString('ko-KR')}원으로 설정하고 계좌를 초기화했습니다.`
          : `계좌를 초기화했습니다. (시드 ${seed.toLocaleString('ko-KR')}원 · 0g · 거래 0건)`,
      });
    }

    if (action === 'buy' || action === 'sell' || action === 'sell_all') {
      if (!ref) return errorResponse('NO_PRICE', '기준가 시세가 없어 주문할 수 없습니다.', 500);
      const freeFill = Number(acct.free_fill ? 1 : 0) === 1;
      if (!ms.open && !freeFill) {
        return errorResponse('MARKET_CLOSED',
          `현재 장외 시간입니다(${ms.kstTime} KST · 평일 09:00~15:30 장 운영). '시뮬레이션 자유 체결'을 켜면 언제든 현재 기준가로 체결됩니다.`, 403);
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
        grams = Number(acct.grams);
        if (grams < 1) return errorResponse('NO_HOLDINGS', '보유 중인 금이 없어 전량 매도할 수 없습니다.', 400);
      } else {
        grams = Math.trunc(Number(body.grams));
        if (!Number.isFinite(grams) || grams < 1) return errorResponse('INVALID_GRAMS', '매매 수량은 1g 이상의 정수여야 합니다.', 400);
        if (grams > 100000) return errorResponse('INVALID_GRAMS', '한 번에 100,000g 을 넘을 수 없습니다.', 400);
      }
      const { fill, slip } = slippageAdjust(ref, side, settings.slippage_enabled, settings.slippage_pct, settings.slippage_min_krw);
      const mode = ms.open ? '장중 체결' : '시뮬레이션 자유 체결';
      const cash = Number(acct.cash_krw), held = Number(acct.grams), avg = Number(acct.avg_cost || 0);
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
        tradeRow = [today, now, 'buy', grams, ref, fill, slip, gross, fee, total, null, newCash, newG, mode,
          `매수 ${grams}g · 기준가 ${ref.toLocaleString('ko-KR')}원 → 체결가 ${fill.toLocaleString('ko-KR')}원(슬리피지 ${slip.toLocaleString('ko-KR')}원)`];
        upd = [newCash, newG, newAvg, Number(acct.realized_pnl_krw || 0), Number(acct.total_fees_krw || 0) + fee,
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
        tradeRow = [today, now, 'sell', grams, ref, fill, slip, gross, fee, proceeds, realized, newCash, newG, mode,
          `매도 ${grams}g · 기준가 ${ref.toLocaleString('ko-KR')}원 → 체결가 ${fill.toLocaleString('ko-KR')}원(슬리피지 ${slip.toLocaleString('ko-KR')}원)`];
        upd = [newCash, newG, newAvg, Number(acct.realized_pnl_krw || 0) + realized, Number(acct.total_fees_krw || 0) + fee,
          Number(acct.trade_count || 0) + 1, today, now];
        message = `매도 체결: ${grams}g × ${fill.toLocaleString('ko-KR')}원 · 수수료 ${fee.toLocaleString('ko-KR')}원 · 실수령 ${proceeds.toLocaleString('ko-KR')}원 · 실현손익 ${realized >= 0 ? '+' : ''}${realized.toLocaleString('ko-KR')}원`;
      }
      await env.DB.batch([
        env.DB.prepare(
          `UPDATE manual_account SET cash_krw=?, grams=?, avg_cost=?, realized_pnl_krw=?, total_fees_krw=?,
             trade_count=?, last_trade_date=?, updated_at=? WHERE id=1`).bind(...upd),
        env.DB.prepare(
          `INSERT INTO manual_trades (trade_date, executed_at, side, grams, ref_price, fill_price, slippage_krw,
             gross_krw, fee_krw, net_krw, realized_pnl_krw, cash_after, grams_after, mode, note)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(...tradeRow),
      ]);
      const fresh = await loadRaw(env);
      return jsonResponse({ ...buildPayload(fresh), message });
    }

    return errorResponse('UNKNOWN_ACTION', `알 수 없는 action: ${action}`, 400);
  } catch (e) {
    return errorResponse('PORTFOLIO_ACTION_FAILED', String(e && e.message || e), 500);
  }
}
