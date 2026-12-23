// 실시간 시세 API — KRX 금시장 실제 체결가(네이버 증권) + Yahoo 국제 금·환율 이론가 + 괴리율.
// 프런트엔드가 데스크 히어로 카드에 장중 실시간 가격을 덧씌울 때 호출한다(GET, D1 쓰기 없음).
// KRX 조회 실패 시 Yahoo 이론가로 대체하고 is_fallback=true 로 알린다.

const NAVER_KRX_URL = 'https://api.stock.naver.com/marketindex/metals/M04020000';
const TROY_OUNCE_GRAMS = 31.1034768;
const TICK = 10;
const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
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
    return {
      ok: true,
      price: krx,
      krx_price: krx,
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
