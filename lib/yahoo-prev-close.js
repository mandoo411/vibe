/**
 * Yahoo 차트 API(v8/finance/chart, interval=1d) 응답에서 "전일 종가"를 날짜 기준으로 찾는다.
 * 2026-12-26 신설 — scripts/morning-briefing.mjs, scripts/promo-render-usmarket.mjs,
 * api/market-overview.js, api/market-ticker.js, api/us-market-data.js가 같은 규칙을 쓴다.
 *
 * 왜 바꿨나: 예전에는 일봉 종가 목록의 "끝에서 두 번째 값"(validCloses.at(-2))을 전일 종가로
 * 썼다. 그런데 장 마감 직후에는 야후 목록의 오늘 칸이 아직 비어 있거나(null) 빠져 있는 날이
 * 있어서, 그때는 끝에서 두 번째 값이 "그저께" 종가가 된다. 2026-12-24 장전 브리핑에서 실제로
 * 나스닥100이 +1.22%인데 -0.12%, S&P500이 +0.82%인데 +0.40%로 나갔다(전일 종가 자리에
 * 12/19 종가가 들어감).
 *
 * 새 규칙: 현재가의 날짜(meta.regularMarketTime, 거래소 시간대 기준)를 구하고, 그 날짜보다
 * "앞선" 일봉 중 가장 최근 것의 종가를 전일 종가로 쓴다. 오늘 칸이 비어 있어도, 이미 채워져
 * 있어도 같은 답이 나온다.
 *
 * 선물(심볼이 =F로 끝남)은 오후 6시(뉴욕)에 다음 세션이 시작돼 현재가 날짜와 일봉 날짜가 어긋날
 * 수 있어서, 확인되기 전까지는 예전 규칙(끝에서 두 번째 값)을 그대로 쓴다.
 */

function finite(value) {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function ymdIn(tz, unixSeconds) {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date(unixSeconds * 1000));
  } catch {
    return new Date(unixSeconds * 1000).toISOString().slice(0, 10);
  }
}

/**
 * @param {object} result  body.chart.result[0]
 * @param {string} [symbol]
 * @returns {{ previousClose: number|null, previousCloseDate: string|null, priceDate: string|null, method: string }}
 */
function yahooPreviousClose(result, symbol) {
  const meta = result?.meta || {};
  const sym = String(symbol || meta.symbol || "");
  const tz = meta.exchangeTimezoneName || "America/New_York";
  const timestamps = Array.isArray(result?.timestamp) ? result.timestamp : [];
  const closes = result?.indicators?.quote?.[0]?.close || [];

  const bars = [];
  for (let i = 0; i < timestamps.length; i += 1) {
    const t = finite(timestamps[i]);
    const c = finite(Array.isArray(closes) ? closes[i] : null);
    if (t == null || c == null) continue;
    bars.push({ date: ymdIn(tz, t), close: c });
  }
  const validCloses = Array.isArray(closes) ? closes.map(finite).filter((n) => n != null) : [];

  // 혹시 나중에 야후가 meta.previousClose를 다시 채워 주면 그 값을 최우선으로 쓴다.
  const metaPrev = finite(meta.previousClose);
  if (metaPrev != null) {
    return { previousClose: metaPrev, previousCloseDate: null, priceDate: null, method: "meta.previousClose" };
  }

  const isFutures = /=F$/i.test(sym);
  const priceTime = finite(meta.regularMarketTime);
  if (!isFutures && priceTime != null && bars.length) {
    const priceDate = ymdIn(tz, priceTime);
    for (let i = bars.length - 1; i >= 0; i -= 1) {
      if (bars[i].date < priceDate) {
        return { previousClose: bars[i].close, previousCloseDate: bars[i].date, priceDate, method: "date" };
      }
    }
  }

  // 날짜 정보가 없거나 선물이면 예전 규칙
  const fallback = validCloses.length >= 2 ? validCloses.at(-2) : finite(meta.chartPreviousClose);
  const fallbackDate = bars.length >= 2 ? bars.at(-2).date : null;
  return {
    previousClose: fallback,
    previousCloseDate: fallbackDate,
    priceDate: priceTime != null ? ymdIn(tz, priceTime) : null,
    method: "position",
  };
}

module.exports = { yahooPreviousClose };
