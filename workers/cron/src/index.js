// gold-signal-desk v2.4.0 — Cloudflare Worker Cron Trigger → GitHub Actions workflow_dispatch
//
// - 4개 cron(KST 08:23 premarket · 09:40 open_check · 15:08 trade · 15:43 settle)에 깨어나
//   GitHub REST API 로 daily-gold-pipeline.yml 을 workflow_dispatch 한다(inputs: job · date · trigger='worker').
// - date 는 예약 시각(event.scheduledTime)의 KST 날짜 — 지연돼도 거래일이 밀리지 않는다.
// - 매 실행 결과(HTTP 상태)를 D1 pipeline_runs(job='dispatch', trigger='worker')에 남겨 라이브에서 확인할 수 있다.
// - GET /health(/?job 없음) : 상태 JSON · GET /?job=ping : 연결 확인용 ping dispatch(다른 job 은 HTTP 로 허용하지 않음)
//
// 시크릿: GITHUB_TOKEN (Workers Secret) — repo actions:write (fine-grained: Actions Read and write)
export const WORKER_VERSION = '2.4.0';
const REPO = 'devsunset/gold-signal-desk';
const WORKFLOW_FILE = 'daily-gold-pipeline.yml';
const KST_OFFSET_MS = 9 * 3600 * 1000;

// Cloudflare Cron Trigger 는 요일 범위(0-4·1-5)를 거부하므로(code 10100) 요일 이름 목록(UTC)으로 정의한다.
export const CRON_JOBS = Object.freeze({
  '23 23 * * SUN,MON,TUE,WED,THU': 'premarket',
  '40 0 * * MON,TUE,WED,THU,FRI': 'open_check',
  '8 6 * * MON,TUE,WED,THU,FRI': 'trade',
  '43 6 * * MON,TUE,WED,THU,FRI': 'settle',
});

/** 예약 시각(ms, UTC epoch) → KST 날짜 YYYY-MM-DD */
export function kstDateAt(ms) {
  return new Date(Number(ms) + KST_OFFSET_MS).toISOString().slice(0, 10);
}

/** cron 문자열 → 단계 이름 (모르면 null) */
export function jobForCron(cron) {
  const key = String(cron || '').trim().replace(/\s+/g, ' ').toUpperCase();
  return Object.prototype.hasOwnProperty.call(CRON_JOBS, key) ? CRON_JOBS[key] : null;
}

function kstIsoNow(ms) {
  return new Date(ms + KST_OFFSET_MS).toISOString().replace(/\.\d{3}Z$/, '+09:00');
}

export async function dispatchWorkflow(env, job, date, trigger, fetchImpl = fetch) {
  const url = `https://api.github.com/repos/${REPO}/actions/workflows/${WORKFLOW_FILE}/dispatches`;
  const body = JSON.stringify({ ref: 'main', inputs: { job, date, trigger } });
  let last = { ok: false, status: 0, body: '' };
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.GITHUB_TOKEN}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
          'User-Agent': 'gold-signal-desk-cron',
          'X-GitHub-Api-Version': '2022-11-28',
        },
        body,
      });
      if (res.status >= 200 && res.status < 300) return { ok: true, status: res.status, body: '' };
      let text = '';
      try { text = String(await res.text()).slice(0, 200); } catch (e) { text = ''; }
      last = { ok: false, status: res.status, body: text };
    } catch (e) {
      last = { ok: false, status: 0, body: String(e && e.message ? e.message : e).slice(0, 200) };
    }
  }
  return last;
}

async function logDispatch(env, targetJob, date, result, ms) {
  try {
    await env.DB.prepare(
      'INSERT INTO pipeline_runs (job, trade_date, run_at, status, summary, trigger) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind('dispatch', date, kstIsoNow(ms), result.ok ? 'ok' : 'error',
      JSON.stringify({ target_job: targetJob, date, http_status: result.status, error: result.body || null }),
      'worker').run();
  } catch (e) { /* D1 로그 실패는 dispatch 결과에 영향 없음 */ }
}

export default {
  async scheduled(event, env, ctx) {
    const job = jobForCron(event && event.cron);
    if (!job) {
      console.log('[cron] 알 수 없는 cron', event && event.cron);
      return;
    }
    const ms = Number(event.scheduledTime) || Date.now();
    const date = kstDateAt(ms);
    const result = await dispatchWorkflow(env, job, date, 'worker');
    await logDispatch(env, job, date, result, ms);
    console.log(`[cron] ${event.cron} → job=${job} date=${date} status=${result.status} ok=${result.ok}`);
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    const job = url.searchParams.get('job');
    if (!job) {
      return Response.json({
        ok: true, service: 'gold-signal-desk-cron', version: WORKER_VERSION,
        crons: Object.entries(CRON_JOBS).map(([cron, j]) => ({ cron, job: j })),
      });
    }
    if (job !== 'ping') {
      return Response.json({ ok: false, message: 'HTTP 로는 job=ping 만 허용합니다(연결 확인용). 정규 실행은 Cron Trigger 가 합니다.' }, { status: 400 });
    }
    const date = url.searchParams.get('date') || kstDateAt(Date.now());
    const result = await dispatchWorkflow(env, 'ping', date, 'worker');
    await logDispatch(env, 'ping', date, result, Date.now());
    return Response.json({ ok: result.ok, status: result.status, date }, { status: result.ok ? 200 : 502 });
  },
};
