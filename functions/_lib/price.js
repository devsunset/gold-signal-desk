// 기준가(reference price) 단일 소스 — 데스크 · 모의투자 · 자동매매 현황 · 리스크가 같은 값을 쓴다.
//
// 우선순위: 파이프라인이 저장한 최신 스냅샷(latest_quote, 오늘/최신 거래일 이후) → 최근 KRX 거래일 스냅샷(daily_prices).
// 메인 기준가(price)는 KRX 금시장 실제 체결가(네이버 증권 금현물 시세)이고,
// Yahoo Finance 이론 환산가(theoretical_price = GC=F × USD/KRW ÷ 31.1034768 → 10원 호가)는
// 괴리율(premium_pct)과 KRX 조회 실패 시 대체 표시(폴백, is_fallback=true)에 쓴다.

const LABELS = {
  premarket: 'KRX 전일 종가 (장전 기준)',
  intraday: 'KRX 금시장 실시간 체결가',
  close_snapshot: 'KRX 장마감 종가 스냅샷',
  daily_close: 'KRX 종가 기준',
};

function quoteDate(q) {
  if (!q || !q.quote_time) return null;
  const s = String(q.quote_time);
  const d = s.slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : null;
}

function numOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function round4(n) {
  return n === null || n === undefined ? null : Math.round(Number(n) * 10000) / 10000;
}

function premiumOf(krx, theory) {
  if (!krx || !theory) return { pct: null, krw: null };
  return { pct: round4(((krx - theory) / theory) * 100), krw: Math.round(krx - theory) };
}

// v2.2.4 — 전일 종가 대비 등락(데스크·수동매매 공통).
//  기준가가 "장중·장마감 실시간" 시세(source_kind 가 premarket/daily_close 가 아님)이고 그 시세 날짜(quote_date)가
//  최신 일봉보다 뒤면 전일 종가 = 최신 일봉 종가(latestDaily.gold_krw),
//  장전 스냅샷(premarket)·일봉 기준(daily_close)이면 전일 종가 = 직전 일봉 종가(prevDaily.gold_krw).
export function prevCloseFor(ref, latestDaily, prevDaily) {
  const refQuoteDate = ref && ref.quote_date ? String(ref.quote_date) : null;
  const refKind = ref ? String(ref.source_kind || '') : '';
  const liveSession = refKind && refKind !== 'premarket' && refKind !== 'daily_close';
  const liveAfterLatest = !!(liveSession && refQuoteDate && latestDaily && refQuoteDate > String(latestDaily.trade_date));
  const base = liveAfterLatest ? Number(latestDaily.gold_krw) : (prevDaily ? Number(prevDaily.gold_krw) : null);
  return base && Number.isFinite(base) && base > 0 ? base : null;
}

export function changeFromPrevClose(price, prevClose) {
  const p = Number(price);
  const base = Number(prevClose);
  if (!Number.isFinite(p) || p <= 0 || !Number.isFinite(base) || base <= 0) return { change_krw: null, change_pct: null };
  return { change_krw: p - base, change_pct: Math.round((p / base - 1) * 10000) / 100 };
}

export async function loadReferencePrice(env) {
  let q = null, d = null;
  let newSchema = true;
  const dailySql = 'SELECT trade_date, gold_usd, usdkrw, gold_krw, gold_krw_krx, gold_krw_theory, premium_pct, price_source FROM daily_prices WHERE is_trading_day = 1 ORDER BY trade_date DESC LIMIT 1';
  try {
    const res = await env.DB.batch([
      env.DB.prepare('SELECT * FROM latest_quote WHERE id = 1'),
      env.DB.prepare(dailySql),
    ]);
    q = (res[0].results || [])[0] || null;
    d = (res[1].results || [])[0] || null;
  } catch (e) {
    newSchema = false;
    try {
      const res = await env.DB.batch([
        env.DB.prepare(dailySql),
      ]);
      d = (res[0].results || [])[0] || null;
    } catch (e2) { d = null; }
  }

  let daily = null;
  if (d) {
    const mainPrice = Number(d.gold_krw);
    const krx = numOrNull(d.gold_krw_krx);
    let theory = numOrNull(d.gold_krw_theory);
    if (theory === null && (d.price_source === 'theoretical' || d.price_source === 'theoretical_fallback' || krx === null)) {
      theory = mainPrice;
    }
    const prem = krx && theory ? premiumOf(krx, theory) : { pct: numOrNull(d.premium_pct), krw: null };
    const isFallback = !krx;
    daily = {
      price: mainPrice,
      krx_price: krx,
      theoretical_price: theory,
      premium_pct: prem.pct,
      premium_krw: prem.krw,
      is_fallback: isFallback,
      price_kind: isFallback ? 'theoretical' : 'krx',
      trade_date: d.trade_date,
      price_as_of: d.trade_date,
      quote_date: d.trade_date,
      quote_time: null,
      source_kind: 'daily_close',
      source_label: isFallback ? `이론가 대체 표시 (${d.trade_date} 종가 기준)` : `KRX 종가 (${d.trade_date} 기준)`,
      gold_usd: numOrNull(d.gold_usd),
      usdkrw: numOrNull(d.usdkrw),
      krx_actual: krx,
      krx_premium_pct: prem.pct,
    };
  }

  const qd = quoteDate(q);
  if (q && qd && (!daily || qd >= daily.trade_date)) {
    const kind = q.source || 'intraday';
    const mainPrice = Number(q.price_krw);
    const krx = numOrNull(q.krx_price);
    let theory = numOrNull(q.theory_price);
    if (theory === null && daily) theory = daily.theoretical_price;
    const prem = (krx && theory)
      ? premiumOf(krx, theory)
      : { pct: numOrNull(q.premium_pct), krw: null };
    const isFallback = !krx;
    return {
      price: mainPrice,
      krx_price: krx,
      theoretical_price: theory,
      premium_pct: prem.pct,
      premium_krw: prem.krw,
      is_fallback: isFallback,
      price_kind: isFallback ? 'theoretical' : 'krx',
      trade_date: daily ? daily.trade_date : qd,
      price_as_of: q.quote_time,
      quote_date: qd,
      quote_time: q.quote_time,
      source_kind: kind,
      source_label: q.source_label || LABELS[kind] || (isFallback ? '이론가 대체 표시' : 'KRX 금시장 실제 체결가'),
      krx_traded_at: q.krx_traded_at || null,
      gold_usd: numOrNull(q.gold_usd) !== null ? numOrNull(q.gold_usd) : (daily ? daily.gold_usd : null),
      usdkrw: numOrNull(q.usdkrw) !== null ? numOrNull(q.usdkrw) : (daily ? daily.usdkrw : null),
      krx_actual: krx,
      krx_premium_pct: prem.pct,
      from_latest_quote: true,
      schema_ok: newSchema,
    };
  }
  if (daily) return { ...daily, from_latest_quote: false, schema_ok: newSchema };
  return null;
}
