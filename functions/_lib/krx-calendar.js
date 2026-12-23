// KRX(한국거래소) 거래일 캘린더 — shared/krx_holidays.json (scripts/krx_calendar.py 와 같은 원본, 테스트로 동기 확인)
// 2025~2026: KRX 휴장일 조회 기준 · 2027: 우주항공청 월력요항·공휴일 기준(확정 전 임시공휴일·KRX 추가 휴장 가능)
export const KRX_HOLIDAYS = Object.freeze({"2025-01-01": "신정", "2025-01-27": "임시공휴일 (설 연휴)", "2025-01-28": "설날 연휴", "2025-01-29": "설날", "2025-01-30": "설날 연휴", "2025-03-03": "삼일절 대체휴일", "2025-05-01": "근로자의 날", "2025-05-05": "어린이날·부처님오신날", "2025-05-06": "어린이날·부처님오신날 대체휴일", "2025-06-03": "대통령선거일", "2025-06-06": "현충일", "2025-08-15": "광복절", "2025-10-03": "개천절", "2025-10-06": "추석 연휴", "2025-10-07": "추석", "2025-10-08": "추석 대체휴일", "2025-10-09": "한글날", "2025-12-25": "크리스마스", "2025-12-31": "연말 휴장일", "2026-01-01": "신정", "2026-02-16": "설날 연휴", "2026-02-17": "설날", "2026-02-18": "설날 연휴", "2026-03-02": "삼일절 대체휴일", "2026-05-01": "근로자의 날", "2026-05-05": "어린이날", "2026-05-25": "부처님오신날 대체휴일", "2026-06-03": "전국동시지방선거일", "2026-07-17": "제헌절", "2026-08-17": "광복절 대체휴일", "2026-09-24": "추석 연휴", "2026-09-25": "추석", "2026-10-05": "개천절 대체휴일", "2026-10-09": "한글날", "2026-12-25": "크리스마스", "2026-12-31": "연말 휴장일", "2027-01-01": "신정", "2027-02-08": "설날 연휴", "2027-02-09": "설날 대체휴일", "2027-03-01": "삼일절", "2027-05-03": "노동절 대체휴일", "2027-05-05": "어린이날", "2027-05-13": "부처님오신날", "2027-07-19": "제헌절 대체휴일", "2027-08-16": "광복절 대체휴일", "2027-09-14": "추석 연휴", "2027-09-15": "추석", "2027-09-16": "추석 연휴", "2027-10-04": "개천절 대체휴일", "2027-10-11": "한글날 대체휴일", "2027-12-27": "크리스마스 대체휴일", "2027-12-31": "연말 휴장일"});

export function krxHolidayName(dateStr) {
  if (!dateStr) return null;
  const key = String(dateStr).slice(0, 10);
  return Object.prototype.hasOwnProperty.call(KRX_HOLIDAYS, key) ? KRX_HOLIDAYS[key] : null;
}

export function isWeekend(dateStr) {
  const [y, m, d] = String(dateStr).slice(0, 10).split('-').map(Number);
  const dow = new Date(Date.UTC(y, (m || 1) - 1, d || 1)).getUTCDay();
  return dow === 0 || dow === 6;
}

/** KRX 휴장일(주말 포함) 여부 */
export function isKrxHoliday(dateStr) {
  return isWeekend(dateStr) || krxHolidayName(dateStr) !== null;
}

/** 휴장 사유: 공휴일명 · '주말' · 거래일이면 null */
export function krxClosureReason(dateStr) {
  if (isWeekend(dateStr)) return '주말';
  return krxHolidayName(dateStr);
}

export function isKrxTradingDay(dateStr) {
  return !isKrxHoliday(dateStr);
}

function addDaysStr(dateStr, n) {
  const [y, m, d] = String(dateStr).slice(0, 10).split('-').map(Number);
  const dt = new Date(Date.UTC(y, (m || 1) - 1, (d || 1) + n));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

/** fromDate 이후(기본: 다음 날부터) 첫 KRX 거래일 YYYY-MM-DD */
export function nextKrxTradingDay(fromDateStr, inclusive = false) {
  let cur = String(fromDateStr).slice(0, 10);
  if (!inclusive) cur = addDaysStr(cur, 1);
  for (let i = 0; i < 60; i += 1) {
    if (isKrxTradingDay(cur)) return cur;
    cur = addDaysStr(cur, 1);
  }
  return cur;
}

export function weekdayOf(dateStr) {
  const [y, m, d] = String(dateStr).slice(0, 10).split('-').map(Number);
  return new Date(Date.UTC(y, (m || 1) - 1, d || 1)).getUTCDay();
}
