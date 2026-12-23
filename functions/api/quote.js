// 실시간 시세 API — KRX 금시장 실제 체결가(네이버 증권) + Yahoo 국제 금·환율 이론가 + 괴리율.
// 프런트엔드가 데스크 히어로 카드에 장중 실시간 가격을 덧씌울 때 호출한다(GET, D1 쓰기 없음).
// KRX 조회 실패 시 Yahoo 이론가로 대체하고 is_fallback=true 로 알린다.

const NAVER_KRX_URL = 'https://api.stock.naver.com/marketindex/metals/M04020000';
const TROY_OUNCE_GRAMS = 31.1034768;
const TICK = 10;
// v2.2.0 — API 응답에도 루트 HTML 과 같은 기본 보안 헤더를 적용한다(클릭재킹·MIME 스니핑·Referer 노출 차단).
const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

function toNum(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(String(v).replace(/,/g, '').trim());
  return Number.isFinite(n) ? n : null;
}

function roundTick(x) {
  return Math.round(Number(x) / TICK) * TICK;
}

function round4(n) {
  return Math.round(Number(n) * 10000) / 10000;
}

function krxLabel(status) {
  const s = String(status || '').toUpperCase();
  if (s === 'PREOPEN') return 'KRX 전일 종가 (실제 체결가)';
  if (s === 'OPEN') return 'KRX 금시장 실시간 체결가';
  if (s === 'CLOSE' || s === 'POSTCLOSE') return 'KRX 장마감 종가 (실제 체결가)';
  return 'KRX 금시장 실제 체결가';
}

async function getJson(url, timeoutMs = 6000, fetchImpl = fetch) {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, {
        headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' },
        signal: ctrl.signal,
      });
      if (!res.ok) return null;
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  } catch (e) {
    return null;
  }
}

function yahooPrice(j) {
  const meta = j && j.chart && j.chart.result && j.chart.result[0] && j.chart.result[0].meta;
  if (!meta) return null;
  const p = toNum(meta.regularMarketPrice);
  if (p) return p;
  const q = j.chart.result[0].indicators && j.chart.result[0].indicators.quote && j.chart.result[0].indicators.quote[0];
  const closes = (q && q.close) || [];
  for (let i = closes.length - 1; i >= 0; i -= 1) {
    const c = toNum(closes[i]);
    if (c) return c;
  }
  return null;
}

// v2.2.0 — buildQuote 에서 만든 실시간 시세를 포트폴리오 주문 체결의 기준가 객체(loadReferencePrice 와 같은 형태)로 변환한다.
// /api/quote 와 주문 체결이 같은 헬퍼(buildQuote)를 사용하므로 미리보기와 실제 체결 기준가가 일치한다.
export function quoteToReference(q, fallbackRef = null, nowIso = new Date().toISOString()) {
  if (!q || !q.ok || !(Number(q.price) > 0)) return null;
  const price = Number(q.price);
  const isFallback = !!q.is_fallback;
  const status = String(q.krx_status || '').toUpperCase();
  // v2.2.4 — 장마감(CLOSE/POSTCLOSE) 실시간 시세도 당일 시세(intraday)로 취급한다(장전 PREOPEN 만 premarket).
  // 그래야 주문 POST 응답의 전일 종가 대비 등락이 데스크와 같은 기준(최신 일봉 = 전일 종가)을 쓴다.
  const kind = q.source === 'naver_marketindex'
    ? (status === 'PREOPEN' ? 'premarket' : 'intraday')
    : (isFallback ? 'intraday' : 'intraday');
  const label = q.source_label || (isFallback ? '이론가 대체 표시' : 'KRX 금시장 실제 체결가');
  return {
    price,
    krx_price: q.krx_price === undefined ? null : q.krx_price,
    theoretical_price: q.theoretical_price === undefined ? null : q.theoretical_price,
    premium_pct: q.premium_pct === undefined ? null : q.premium_pct,
    premium_krw: q.premium_krw === undefined ? null : q.premium_krw,
    is_fallback: isFallback,
    price_kind: q.price_kind || (isFallback ? 'theoretical' : 'krx'),
    trade_date: (fallbackRef && fallbackRef.trade_date) || String(q.fetched_at || nowIso).slice(0, 10),
    price_as_of: q.fetched_at || nowIso,
    quote_date: String(q.fetched_at || nowIso).slice(0, 10),
    quote_time: q.krx_traded_at || q.fetched_at || nowIso,
    source_kind: kind,
    source_label: label,
    krx_traded_at: q.krx_traded_at || null,
    gold_usd: q.usd_oz === undefined ? (fallbackRef ? fallbackRef.gold_usd : null) : q.usd_oz,
    usdkrw: q.usdkrw === undefined ? (fallbackRef ? fallbackRef.usdkrw : null) : q.usdkrw,
    krx_actual: q.krx_price === undefined ? null : q.krx_price,
    krx_premium_pct: q.premium_pct === undefined ? null : q.premium_pct,
    from_live_quote: true,
    live_source: q.source || null,
    ref_time: q.krx_traded_at || q.fetched_at || nowIso,
  };
}

export async function buildQuote(fetchImpl = fetch) {
  const [naver, gj, kj] = await Promise.all([
    getJson(NAVER_KRX_URL, 6000, fetchImpl),
    getJson('https://query1.finance.yahoo.com/v8/finance/chart/GC%3DF?range=1d&interval=5m', 6000, fetchImpl),
    getJson('https://query1.finance.yahoo.com/v8/finance/chart/KRW%3DX?range=1d&interval=5m', 6000, fetchImpl),
  ]);
  const usdOz = yahooPrice(gj);
  const usdkrw = yahooPrice(kj);
  const theory = (usdOz && usdkrw) ? roundTick((usdOz * usdkrw) / TROY_OUNCE_GRAMS) : null;
  const krx = naver ? toNum(naver.closePrice) : null;
  const now = new Date().toISOString();

  if (krx && krx > 0) {
    const premiumPct = theory ? round4(((krx - theory) / theory) * 100) : null;
    // v2.2.4 — 전일 종가 대비 등락: 네이버 금현물 시세의 전일 대비(fluctuations)로 전일 종가를 구한다.
    //  (장전 PREOPEN 이면 fluctuations 는 전전일 대비이므로 prev_close 가 직전 일봉 종가와 같아 데스크 기준과 일치한다.)
    const chgKrw = toNum(naver.fluctuations);
    const prevClose = chgKrw === null ? null : krx - chgKrw;
    const changePct = prevClose ? Math.round((krx / prevClose - 1) * 10000) / 100 : null;
    return {
      ok: true,
      price: krx,
      krx_price: krx,
      prev_close: prevClose,
      change_krw: chgKrw,
      change_pct: changePct,
      theoretical_price: theory,
      premium_pct: premiumPct,
      premium_krw: theory ? Math.round(krx - theory) : null,
      is_fallback: false,
      price_kind: 'krx',
      source_label: krxLabel(naver.marketStatus),
      krx_status: naver.marketStatus || null,
      krx_traded_at: naver.localTradedAt || null,
      usd_oz: usdOz,
      usdkrw,
      fetched_at: now,
      source: 'naver_marketindex',
    };
  }
  if (theory) {
    return {
      ok: true,
      price: theory,
      krx_price: null,
      prev_close: null,
      change_krw: null,
      change_pct: null,
      theoretical_price: theory,
      premium_pct: null,
      premium_krw: null,
      is_fallback: true,
      price_kind: 'theoretical',
      source_label: '이론가 대체 표시 (KRX 시세 조회 불가 · Yahoo 이론 환산)',
      krx_status: null,
      krx_traded_at: null,
      usd_oz: usdOz,
      usdkrw,
      fetched_at: now,
      source: 'yahoo_theoretical',
    };
  }
  return null;
}

export async function onRequestGet(context) {
  try {
    const q = await buildQuote(context && context.fetchImpl ? context.fetchImpl : fetch);
    if (!q) {
      return json({ ok: false, code: 'QUOTE_UNAVAILABLE', message: '실시간 시세를 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.' }, 503);
    }
    return json(q);
  } catch (e) {
    try { console.error('[QUOTE_FAILED]', e && e.stack ? e.stack : e); } catch (_) { /* ignore */ }
    return json({ ok: false, code: 'QUOTE_FAILED', message: '실시간 시세 조회 중 오류가 발생했습니다.' }, 500);
  }
}
