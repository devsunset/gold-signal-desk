// 뉴스·리서치 API — Google News RSS 로 수집한 금·거시 뉴스 (감성 태그·점수·원문 링크)
import { VERSION, kstIso, jsonResponse, serverError } from '../_lib/domain.js';

function parseKeywords(s) {
  try { const a = JSON.parse(s || '[]'); return Array.isArray(a) ? a : []; } catch (e) { return []; }
}

export async function onRequestGet(context) {
  const { env, request } = context;
  try {
    const url = new URL(request.url);
    const rawLimit = url.searchParams.get('limit');
    const parsedLimit = rawLimit === null || rawLimit === '' ? NaN : Number(rawLimit);
    const limit = Number.isFinite(parsedLimit) ? Math.min(120, Math.max(1, Math.trunc(parsedLimit))) : 80;
    const sentimentParam = url.searchParams.get('sentiment') || 'all';
    const sentiment = ['all', 'pos', 'neg', 'neu'].includes(sentimentParam) ? sentimentParam : 'all';
    const langParam = url.searchParams.get('lang') || 'all';
    const lang = ['all', 'ko', 'en'].includes(langParam) ? langParam : 'all';

    const [newsRes, aggRes, sigRes] = await Promise.all([
      env.DB.prepare('SELECT * FROM news ORDER BY published_at DESC LIMIT 150').all(),
      env.DB.prepare(`SELECT COUNT(*) AS c, MAX(collected_at) AS last,
                        SUM(CASE WHEN sentiment_score >= 15 THEN 1 ELSE 0 END) AS pos,
                        SUM(CASE WHEN sentiment_score <= -15 THEN 1 ELSE 0 END) AS neg,
                        SUM(CASE WHEN sentiment_score > -15 AND sentiment_score < 15 THEN 1 ELSE 0 END) AS neu,
                        SUM(CASE WHEN lang = 'ko' THEN 1 ELSE 0 END) AS ko,
                        SUM(CASE WHEN lang = 'en' THEN 1 ELSE 0 END) AS en
                      FROM news`).all(),
      env.DB.prepare('SELECT news_score, generated_at, news_meta_json FROM market_signal WHERE id = 1').all(),
    ]);
    const rows = newsRes.results || [];
    const aggRow = aggRes.results?.[0] || {};
    const counts = {
      all: Number(aggRow.c || rows.length), pos: Number(aggRow.pos || 0), neg: Number(aggRow.neg || 0),
      neu: Number(aggRow.neu || 0), ko: Number(aggRow.ko || 0), en: Number(aggRow.en || 0),
    };
    let items = rows.filter((n) => {
      if (lang !== 'all' && n.lang !== lang) return false;
      const sc = Number(n.sentiment_score || 0);
      if (sentiment === 'pos' && sc < 15) return false;
      if (sentiment === 'neg' && sc > -15) return false;
      if (sentiment === 'neu' && (sc >= 15 || sc <= -15)) return false;
      return true;
    }).slice(0, limit);

    items = items.map((n) => ({
      url_hash: n.url_hash, title: n.title, title_ko: (n.title_ko && String(n.title_ko).trim()) || null,
      link: n.link, source: n.source,
      published_at: n.published_at, query: n.query, lang: n.lang, summary: n.summary,
      sentiment_score: Number(n.sentiment_score || 0), sentiment_label: n.sentiment_label,
      keywords: parseKeywords(n.keywords), collected_at: n.collected_at,
    }));
    const agg = aggRes.results?.[0] || { c: 0, last: null };
    const sig = sigRes.results?.[0] || null;
    let meta = null;
    try { meta = sig ? JSON.parse(sig.news_meta_json || 'null') : null; } catch (e) { meta = null; }
    // v2.2.1 — 집계 기준 문구 정합: scored_window 는 '최신 80건'이 아니라 마지막 채점 수집분(80건, news_meta) 기준이다.
    // 화면 라벨도 '채점 수집분 80건 기준'(짧은 자리 '채점 80건 기준')을 쓴다.
    // 전체 누적 건수(total_count·counts)는 보조 표기이며, 필터 칩·목록 필터는 전체 기준을 유지한다.
    const scoredWindow = (() => {
      if (meta && Number(meta.count) > 0) {
        const count = Number(meta.count);
        return {
          count, pos: Number(meta.pos || 0), neu: Number(meta.neu || 0), neg: Number(meta.neg || 0),
          source: 'news_meta', as_of: sig?.generated_at || null,
          label: `채점 수집분 ${count}건 기준`,
        };
      }
      const w = rows.slice(0, 80);
      const sc = w.map((n) => Number(n.sentiment_score || 0));
      return {
        count: w.length,
        pos: sc.filter((x) => x >= 15).length,
        neg: sc.filter((x) => x <= -15).length,
        neu: sc.filter((x) => x > -15 && x < 15).length,
        source: 'latest_rows', as_of: null,
        label: `채점 수집분 ${w.length}건 기준`,
      };
    })();
    return jsonResponse({
      ok: true, version: VERSION, kstNow: kstIso(),
      collected_at: agg.last, total_count: Number(agg.c || 0),
      counts, news_score: sig ? Number(sig.news_score) : null,
      news_meta: meta, scored_window: scoredWindow, generated_at: sig?.generated_at || null,
      items,
    });
  } catch (e) {
    return serverError('NEWS_FAILED', e);
  }
}
