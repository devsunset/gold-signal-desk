// 뉴스·리서치 API — Google News RSS 로 수집한 금·거시 뉴스 (감성 태그·점수·원문 링크)
import { VERSION, kstIso, jsonResponse, errorResponse } from '../_lib/domain.js';

function parseKeywords(s) {
  try { const a = JSON.parse(s || '[]'); return Array.isArray(a) ? a : []; } catch (e) { return []; }
}

export async function onRequestGet(context) {
  const { env, request } = context;
  try {
    const url = new URL(request.url);
    const limit = Math.min(120, Math.max(1, Number(url.searchParams.get('limit') || 80)));
    const sentiment = url.searchParams.get('sentiment') || 'all';
    const lang = url.searchParams.get('lang') || 'all';

    const [newsRes, aggRes, sigRes] = await Promise.all([
      env.DB.prepare('SELECT * FROM news ORDER BY published_at DESC LIMIT 150').all(),
      env.DB.prepare('SELECT COUNT(*) AS c, MAX(collected_at) AS last FROM news').all(),
      env.DB.prepare('SELECT news_score, generated_at, news_meta_json FROM market_signal WHERE id = 1').all(),
    ]);
    const rows = newsRes.results || [];
    const counts = { all: rows.length, pos: 0, neg: 0, neu: 0, ko: 0, en: 0 };
    for (const n of rows) {
      const sc = Number(n.sentiment_score || 0);
      if (sc >= 15) counts.pos += 1; else if (sc <= -15) counts.neg += 1; else counts.neu += 1;
      if (n.lang === 'ko') counts.ko += 1; else if (n.lang === 'en') counts.en += 1;
    }
    let items = rows.filter((n) => {
      if (lang !== 'all' && n.lang !== lang) return false;
      const sc = Number(n.sentiment_score || 0);
      if (sentiment === 'pos' && sc < 15) return false;
      if (sentiment === 'neg' && sc > -15) return false;
      if (sentiment === 'neu' && (sc >= 15 || sc <= -15)) return false;
      return true;
    }).slice(0, limit);

    items = items.map((n) => ({
      url_hash: n.url_hash, title: n.title, link: n.link, source: n.source,
      published_at: n.published_at, query: n.query, lang: n.lang, summary: n.summary,
      sentiment_score: Number(n.sentiment_score || 0), sentiment_label: n.sentiment_label,
      keywords: parseKeywords(n.keywords), collected_at: n.collected_at,
    }));
    const agg = aggRes.results?.[0] || { c: 0, last: null };
    const sig = sigRes.results?.[0] || null;
    let meta = null;
    try { meta = sig ? JSON.parse(sig.news_meta_json || 'null') : null; } catch (e) { meta = null; }
    return jsonResponse({
      ok: true, version: VERSION, kstNow: kstIso(),
      collected_at: agg.last, total_count: Number(agg.c || 0),
      counts, news_score: sig ? Number(sig.news_score) : null,
      news_meta: meta, generated_at: sig?.generated_at || null,
      items,
    });
  } catch (e) {
    return errorResponse('NEWS_FAILED', String(e && e.message || e), 500);
  }
}
