/**
 * KIS(한국투자증권) 일봉 캔들 조회 + 이동평균/RSI 계산 — 공용 모듈.
 *
 * 2026-07-15: api/kis-stock-quote.js에 있는 로직(이동평균/RSI 계산, 일봉 조회)과
 * 100% 동일한 코드를 매매 시그널 스캔(scripts/trade-signal-scan.mjs)에서도 써야 해서
 * 이 공용 모듈로 뺐다. NOTE: api/kis-stock-quote.js 자체는 안정적으로 운영 중인
 * 엔드포인트라 이번 작업에서는 건드리지 않았다(회귀 위험 최소화) — 그 파일은 여전히
 * 자체 사본을 갖고 있다. 이건 프로젝트에 이미 있는 "같은 로직 여러 곳에 존재" 패턴을
 * 하나 더 늘리는 셈이라, 다음에 두 파일 중 한쪽만 고치는 일이 없도록 주의할 것
 * (예: RSI 계산식을 고칠 일이 생기면 여기와 api/kis-stock-quote.js 둘 다 확인).
 */

const DEFAULT_KIS_BASE = "https://openapi.koreainvestment.com:9443";

function sanitizeStr(v) {
  return v == null ? "" : String(v).trim();
}

function toNum(v) {
  if (v === "" || v == null) return null;
  const n = Number(String(v).replace(/,/g, ""));
  return Number.isFinite(n) ? n : null;
}

function normalizeCode6(raw) {
  const digits = String(raw || "").replace(/\D/g, "");
  if (!digits) return "";
  if (digits.length === 6) return digits;
  if (digits.length < 6) return digits.padStart(6, "0");
  return digits.slice(-6);
}

function ymdKst(d = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" }).format(d).replace(/-/g, "");
}

function subtractCalendarDaysFromYmd(ymd, days) {
  const s = String(ymd || "").replace(/\D/g, "");
  if (!/^\d{8}$/.test(s)) return s;
  const y = Number(s.slice(0, 4));
  const m = Number(s.slice(4, 6)) - 1;
  const day = Number(s.slice(6, 8));
  const dt = new Date(Date.UTC(y, m, day));
  dt.setUTCDate(dt.getUTCDate() - Number(days || 0));
  return ymdKst(dt);
}

function requireKisCreds() {
  const token = sanitizeStr(process.env.KIS_ACCESS_TOKEN);
  const appkey = sanitizeStr(process.env.KIS_APP_KEY);
  const appsecret = sanitizeStr(process.env.KIS_APP_SECRET);
  if (!token || !appkey || !appsecret) {
    const err = new Error("Missing KIS credentials");
    err.statusCode = 503;
    throw err;
  }
  return { token, appkey, appsecret };
}

function kisBaseUrl() {
  return sanitizeStr(process.env.KIS_BASE_URL || DEFAULT_KIS_BASE).replace(/\/+$/, "");
}

/* 2026-12-03 토큰 자동 복구 — GitHub Actions 장시간 작업 전용(env KIS_SELF_HEAL=1).
 * 실행 도중 토큰이 만료(EGW00123)·무효(EGW00121)되면 이 프로세스 안에서 한 번 새로 받아 이어간다.
 * KIS는 6시간 안 재요청이면 같은 토큰을 돌려주고 발급은 1분 1회라, 동시에 여러 번 부르지 않게 한 개의 Promise로 묶는다.
 * Vercel 서버 함수에서는 절대 켜지 않는다(요청마다 발급하게 됨). */
let kisHealPromise = null;
let kisHealCount = 0;
function isKisTokenError(j, text) {
  const code = (j && j.msg_cd) || "";
  return /^EGW0012[13]$/.test(code) || /token/i.test((j && j.msg1) || "") || /EGW0012[13]/.test(text || "");
}
async function kisSelfHealToken() {
  if (process.env.KIS_SELF_HEAL !== "1" || kisHealCount >= 3) return false;
  if (!kisHealPromise) {
    kisHealPromise = (async () => {
      kisHealCount += 1;
      const appkey = sanitizeStr(process.env.KIS_APP_KEY);
      const appsecret = sanitizeStr(process.env.KIS_APP_SECRET);
      for (let i = 0; i < 4; i++) {
        try {
          const r = await fetch(new URL("/oauth2/tokenP", kisBaseUrl()).toString(), {
            method: "POST",
            headers: { "content-type": "application/json; charset=utf-8" },
            body: JSON.stringify({ grant_type: "client_credentials", appkey, appsecret }),
          });
          const t = await r.json().catch(() => null);
          if (t && t.access_token) {
            process.env.KIS_ACCESS_TOKEN = t.access_token;
            console.warn(`[kis] 실행 중 토큰 만료 감지 → 새 토큰으로 계속 (${kisHealCount}회째, 만료 ${t.access_token_token_expired || "?"})`);
            return true;
          }
        } catch (_) {
          /* 재시도 */
        }
        await new Promise((res) => setTimeout(res, 65000));
      }
      console.warn("[kis] 토큰 자동 복구 실패");
      return false;
    })().finally(() => {
      setTimeout(() => { kisHealPromise = null; }, 70000);
    });
  }
  return kisHealPromise;
}

async function kisGetJson(path, trId, params, _healed) {
  const { token, appkey, appsecret } = requireKisCreds();
  const url = new URL(path, kisBaseUrl());
  for (const [k, v] of Object.entries(params || {})) {
    url.searchParams.set(k, v == null ? "" : String(v));
  }
  const res = await fetch(url.toString(), {
    method: "GET",
    headers: {
      "content-type": "application/json; charset=utf-8",
      authorization: `Bearer ${token}`,
      appkey,
      appsecret,
      tr_id: trId,
    },
  });
  const text = await res.text();
  let j;
  try {
    j = JSON.parse(text);
  } catch {
    const err = new Error(`KIS invalid JSON: ${text.slice(0, 200)}`);
    err.statusCode = 502;
    throw err;
  }
  if (!res.ok || (j && j.rt_cd && j.rt_cd !== "0")) {
    if (!_healed && isKisTokenError(j, text) && (await kisSelfHealToken())) {
      return kisGetJson(path, trId, params, true);
    }
    const msg = (j && (j.msg1 || j.msg_cd)) || `HTTP ${res.status}`;
    const err = new Error(`KIS error: ${msg}`);
    err.statusCode = 502;
    throw err;
  }
  return j;
}

function mapDailyRow(row) {
  if (!row || typeof row !== "object") return null;
  const dateRaw = sanitizeStr(row.stck_bsop_date || row.STCK_BSOP_DATE);
  if (!/^\d{8}$/.test(dateRaw)) return null;
  const time = `${dateRaw.slice(0, 4)}-${dateRaw.slice(4, 6)}-${dateRaw.slice(6, 8)}`;
  const open = toNum(row.stck_oprc || row.STCK_OPRC);
  const high = toNum(row.stck_hgpr || row.STCK_HGPR);
  const low = toNum(row.stck_lwpr || row.STCK_LWPR);
  const close = toNum(row.stck_clpr || row.STCK_CLPR || row.stck_prpr || row.STCK_PRPR);
  if (open == null || high == null || low == null || close == null) return null;
  const volRaw = toNum(row.acml_vol || row.ACML_VOL);
  const volume = volRaw != null && volRaw >= 0 ? volRaw : 0;
  return {
    time,
    open: Math.round(open),
    high: Math.round(high),
    low: Math.round(low),
    close: Math.round(close),
    volume: Math.round(volume),
  };
}

function normalizePeriod(raw) {
  const p = sanitizeStr(raw).toUpperCase();
  if (p === "W" || p === "M") return p;
  return "D";
}

function targetCount(periodDiv) {
  if (periodDiv === "M") return 120;
  if (periodDiv === "W") return 200;
  return 500;
}

function firstWindowDays(periodDiv) {
  if (periodDiv === "M") return 3650;
  if (periodDiv === "W") return 1460;
  return 750;
}

function backwardChunkDays(periodDiv) {
  if (periodDiv === "M") return 4000;
  if (periodDiv === "W") return 1000;
  return 400;
}

async function fetchChartCandles(code6, periodDiv, targetOverride) {
  const period = normalizePeriod(periodDiv);
  const target =
    targetOverride && Number.isFinite(targetOverride) && targetOverride > 0
      ? Math.floor(targetOverride)
      : targetCount(period);
  const endAll = ymdKst(new Date());
  const byTime = new Map();
  let chunkEnd = endAll;
  const floorYmd = subtractCalendarDaysFromYmd(endAll, firstWindowDays(period));

  for (let iter = 0; iter < 20; iter++) {
    const chunkStart =
      iter === 0 ? floorYmd : subtractCalendarDaysFromYmd(chunkEnd, backwardChunkDays(period));
    let d1 = chunkStart;
    let d2 = chunkEnd;
    if (d1 >= d2) d1 = subtractCalendarDaysFromYmd(d2, 30);
    if (d1 >= d2) break;

    const j = await kisGetJson(
      "/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice",
      "FHKST03010100",
      {
        FID_COND_MRKT_DIV_CODE: "J",
        FID_INPUT_ISCD: code6,
        FID_INPUT_DATE_1: d1,
        FID_INPUT_DATE_2: d2,
        FID_PERIOD_DIV_CODE: period,
        FID_ORG_ADJ_PRC: "0",
      }
    );

    let raw = j.output2;
    if (raw && !Array.isArray(raw)) raw = [raw];
    if (!Array.isArray(raw)) raw = [];
    const batch = [];
    for (const row of raw) {
      const b = mapDailyRow(row);
      if (b) batch.push(b);
    }
    batch.sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0));
    if (!batch.length) break;

    const before = byTime.size;
    for (const b of batch) byTime.set(b.time, b);
    if (byTime.size >= target) break;
    if (byTime.size === before && iter > 1) break;

    const oldestYmd = String(batch[0].time).replace(/\D/g, "").slice(0, 8);
    if (!/^\d{8}$/.test(oldestYmd)) break;
    const nextEnd = subtractCalendarDaysFromYmd(oldestYmd, 1);
    if (nextEnd >= chunkEnd) break;
    chunkEnd = nextEnd;
  }

  return [...byTime.values()].sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0)).slice(-target);
}

function roundSmart(n) {
  if (!Number.isFinite(n)) return n;
  const abs = Math.abs(n);
  if (abs >= 100) return Math.round(n * 100) / 100;
  if (abs >= 1) return Math.round(n * 1000) / 1000;
  return Math.round(n * 1e6) / 1e6;
}

function computeMaSeries(closes, period, smart) {
  const out = [];
  for (let i = 0; i < closes.length; i++) {
    if (i < period - 1) {
      out.push(null);
      continue;
    }
    let sum = 0;
    for (let j = i - period + 1; j <= i; j++) sum += closes[j];
    const avg = sum / period;
    out.push(smart ? roundSmart(avg) : Math.round(avg));
  }
  return out;
}

function computeRsi14(closes) {
  const period = 14;
  if (closes.length < period + 1) return null;

  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= period; i++) {
    const change = closes[i] - closes[i - 1];
    if (change >= 0) avgGain += change;
    else avgLoss -= change;
  }
  avgGain /= period;
  avgLoss /= period;

  for (let i = period + 1; i < closes.length; i++) {
    const change = closes[i] - closes[i - 1];
    const gain = change > 0 ? change : 0;
    const loss = change < 0 ? -change : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
  }

  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return Math.round((100 - 100 / (1 + rs)) * 100) / 100;
}

function computeRsiSeries(closes) {
  const period = 14;
  const out = new Array(closes.length).fill(null);
  if (closes.length < period + 1) return out;

  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= period; i++) {
    const change = closes[i] - closes[i - 1];
    if (change >= 0) avgGain += change;
    else avgLoss -= change;
  }
  avgGain /= period;
  avgLoss /= period;
  out[period] = avgLoss === 0 ? 100 : Math.round((100 - 100 / (1 + avgGain / avgLoss)) * 100) / 100;

  for (let i = period + 1; i < closes.length; i++) {
    const change = closes[i] - closes[i - 1];
    const gain = change > 0 ? change : 0;
    const loss = change < 0 ? -change : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    out[i] = avgLoss === 0 ? 100 : Math.round((100 - 100 / (1 + avgGain / avgLoss)) * 100) / 100;
  }
  return out;
}

function enrichChart(candles, assetType) {
  const closes = candles.map((c) => c.close);
  const smart = assetType === "US" || assetType === "CRYPTO";
  return {
    candles,
    ma20: computeMaSeries(closes, 20, smart),
    ma60: computeMaSeries(closes, 60, smart),
    ma120: computeMaSeries(closes, 120, smart),
    ma200: computeMaSeries(closes, 200, smart),
    rsi14: computeRsi14(closes),
  };
}


/**
 * 2026-07-17: 매매시그널 '즉시검색' — RSI 다이버전스(강세/약세) 감지.
 * 스윙 저점/고점(좌우 PIVOT_WINDOW일 대비 극값) 두 개를 최근 DIVERGENCE_LOOKBACK 거래일
 * 안에서 찾아 가격과 RSI 방향이 어긋나는지 비교한다. 가장 최근 스윙포인트가
 * DIVERGENCE_RECENCY 거래일 이내여야 "지금" 신호로 인정한다(너무 오래된 다이버전스는 무시).
 * 단순화된 v1 구현 — 차트 프로그램의 정교한 피벗 알고리즘과 100% 동일하진 않지만
 * 스크리닝 목적으로는 충분히 유의미하다.
 */
const DIVERGENCE_PIVOT_WINDOW = 2;
const DIVERGENCE_LOOKBACK = 40;
const DIVERGENCE_RECENCY = 5;

function findSwingLows(closes, window) {
  const out = [];
  for (let i = window; i < closes.length - window; i++) {
    let isLow = true;
    for (let k = i - window; k <= i + window; k++) {
      if (k !== i && closes[k] <= closes[i]) {
        isLow = false;
        break;
      }
    }
    if (isLow) out.push(i);
  }
  return out;
}

function findSwingHighs(closes, window) {
  const out = [];
  for (let i = window; i < closes.length - window; i++) {
    let isHigh = true;
    for (let k = i - window; k <= i + window; k++) {
      if (k !== i && closes[k] >= closes[i]) {
        isHigh = false;
        break;
      }
    }
    if (isHigh) out.push(i);
  }
  return out;
}

function detectDivergence(closes, rsiSeries) {
  const result = { bullish: false, bearish: false };
  const n = closes.length;
  if (n < DIVERGENCE_LOOKBACK + DIVERGENCE_PIVOT_WINDOW * 2) return result;

  const startIdx = n - DIVERGENCE_LOOKBACK;
  const lows = findSwingLows(closes, DIVERGENCE_PIVOT_WINDOW).filter((i) => i >= startIdx);
  const highs = findSwingHighs(closes, DIVERGENCE_PIVOT_WINDOW).filter((i) => i >= startIdx);

  if (lows.length >= 2) {
    const i2 = lows[lows.length - 1];
    const i1 = lows[lows.length - 2];
    const recent = n - 1 - i2 <= DIVERGENCE_RECENCY;
    if (
      recent &&
      closes[i2] < closes[i1] &&
      rsiSeries[i2] != null &&
      rsiSeries[i1] != null &&
      rsiSeries[i2] > rsiSeries[i1]
    ) {
      result.bullish = true;
    }
  }
  if (highs.length >= 2) {
    const i2 = highs[highs.length - 1];
    const i1 = highs[highs.length - 2];
    const recent = n - 1 - i2 <= DIVERGENCE_RECENCY;
    if (
      recent &&
      closes[i2] > closes[i1] &&
      rsiSeries[i2] != null &&
      rsiSeries[i1] != null &&
      rsiSeries[i2] < rsiSeries[i1]
    ) {
      result.bearish = true;
    }
  }
  return result;
}


/**
 * 상승 히든 다이버전스 — 2026-12-02 시우 정의(4차). 일봉 "종가" 기준.
 *   파동 시작 후보 A: 앞 20봉·뒤 5봉 중 최저 종가, 이후 최고 종가 H까지 +20%(15봉↑) 또는 +30%(5봉↑) 상승,
 *                    그 뒤 종가가 한 번도 A 이하로 안 내려감(구조 유지),
 *                    오르는 도중(A~H)엔 RSI가 A−5 아래로 간 적 없음(깨끗한 파동 — KT&G 피드백).
 *   히든: H 이후 종가 > A 이면서 RSI ≤ RSI(A) − 5. 연속된 히든 날들이 한 차수(1차·2차…), 차수 바닥 = 최저 종가.
 *   후보가 여럿이면 "이번 조정에서 첫 히든이 가장 늦게 나온 A"를 쓴다 — 더 작은 파동 기준 히든이 이미 지나갔으면
 *   더 큰 파동 기준으로 본다(현대해상: 3/16 기준은 10/14에 이미 발생 → 1/14 기준 1차 11/13, 2차 11/23).
 *   검증: 삼성전자 A 25-11-21(45.9) → B 26-03-31(40.4) → C 26-07-30(33.6), 현재는 구조 붕괴로 없음.
 *   반환: 마지막 차수가 최근 10거래일 안, 1차가 20거래일 안일 때만(몇 달째 히든 반복 중인 종목 제외).
 */
const HDIV_RISE = 0.2;
const HDIV_MIN_BARS = 15;
const HDIV_FAST_RISE = 0.3;
const HDIV_RSI_GAP = 5;
const HDIV_RECENT = 10; // 마지막 히든이 최근 10거래일 안
const HDIV_FIRST_MAX = 20; // 1차 히든이 20거래일보다 오래됐으면 '이미 지나간 히든'으로 제외
const HDIV_START_IDX = 30; // RSI 초기 오차 구간은 건너뜀
const HDIV_PIVOT_BACK = 20;
const HDIV_PIVOT_FWD = 5;

function detectHiddenBullishDivergence(candles, rsiSeries) {
  const n = candles ? candles.length : 0;
  if (n < 80 || !rsiSeries || rsiSeries.length !== n) return null;
  const cl = candles.map((c) => c.close);
  const rsi = rsiSeries;
  let best = null;
  for (let a = n - 2; a >= Math.max(HDIV_START_IDX, HDIV_PIVOT_BACK); a--) {
    if (rsi[a] == null) continue;
    let pivot = true;
    for (let k = a - HDIV_PIVOT_BACK; k <= Math.min(n - 1, a + HDIV_PIVOT_FWD); k++) {
      if (k !== a && cl[k] < cl[a]) { pivot = false; break; }
    }
    if (!pivot) continue;
    let h = a, broken = false;
    for (let k = a + 1; k < n; k++) {
      if (cl[k] <= cl[a]) { broken = true; break; }
      if (cl[k] > cl[h]) h = k;
    }
    if (broken || h >= n - 1) continue;
    const rise = cl[h] / cl[a] - 1;
    if (!((rise >= HDIV_RISE && h - a >= HDIV_MIN_BARS) || (rise >= HDIV_FAST_RISE && h - a >= 5))) continue;
    const lim = rsi[a] - HDIV_RSI_GAP;
    let clean = true;
    for (let k = a + 1; k < h; k++) if (rsi[k] != null && rsi[k] <= lim) { clean = false; break; }
    if (!clean) continue;
    const eps = [];
    let cur = null;
    for (let k = h + 1; k < n; k++) {
      if (rsi[k] != null && rsi[k] <= lim) {
        if (!cur) { cur = { s: k, e: k, bot: k }; eps.push(cur); }
        cur.e = k;
        if (cl[k] < cl[cur.bot] || (cl[k] === cl[cur.bot] && rsi[k] < rsi[cur.bot])) cur.bot = k;
      } else cur = null;
    }
    if (!eps.length) continue;
    // 첫 히든이 더 늦은 후보, 같으면 더 최근 A(먼저 본 것) 유지
    if (!best || eps[0].s > best.eps[0].s) best = { a, h, eps };
  }
  if (!best) return null;
  const { a: A, h: H, eps } = best;
  const last = eps[eps.length - 1];
  if (n - 1 - last.e > HDIV_RECENT - 1) return null;
  if (n - 1 - eps[0].s > HDIV_FIRST_MAX) return null;
  const r1 = (x) => Math.round(x * 10) / 10;
  const b = last.bot;
  return {
    aDate: candles[A].time, aClose: cl[A], aRsi: r1(rsi[A]),
    hDate: candles[H].time, hClose: cl[H],
    bDate: candles[b].time, bClose: cl[b], bRsi: r1(rsi[b]),
    round: eps.length,
    rounds: eps.map((x) => ({ date: candles[x.bot].time, close: cl[x.bot], rsi: r1(rsi[x.bot]) })),
    firstDate: candles[eps[0].bot].time,
    nowRsi: r1(rsi[n - 1]),
    todayHit: last.e === n - 1,
    lastHitDate: candles[last.e].time,
    barsSinceLast: n - 1 - last.e,
    barsSinceB: n - 1 - b,
    risePct: r1((cl[H] / cl[A] - 1) * 100),
    pullbackPct: r1((1 - cl[n - 1] / cl[H]) * 100),
    aboveAPct: r1((cl[n - 1] / cl[A] - 1) * 100),
    rsiGap: r1(rsi[b] - rsi[A]),
    aIdx: A, hIdx: H, bIdx: b,
  };
}

/**
 * 2026-12-02 시우 요청 — "RSI 25 찍고 상승 다이버전스" (일봉 종가 기준).
 *   L1: 최근 60봉 안에서 RSI ≤ 25 였던 구간(연속된 날들)의 최저 종가 날.
 *   L2: L1 이후 최저 종가 날(= 지금까지의 새 저점). 최근 10봉 안, L1과 5봉 이상 떨어짐.
 *   조건: 종가(L2) < 종가(L1)(가격은 더 내려감) 이면서 RSI(L2) ≥ RSI(L1) + 2(지표는 덜 내려감),
 *         L1~L2 사이에 RSI가 L1보다 10 이상 반등한 적 있음(같은 바닥이 아니라 두 번의 바닥).
 *   여러 L1 후보 중 가장 최근 것부터 보고 처음 맞는 것을 쓴다.
 */
const BDIV_LOOKBACK = 60;
const BDIV_RSI_MAX = 25;
const BDIV_RECENT = 10;
const BDIV_MIN_GAP = 5;
const BDIV_MIN_RSI_RISE = 2;
const BDIV_BOUNCE = 10;

function detectRsi25BullishDivergence(candles, rsiSeries) {
  const n = candles ? candles.length : 0;
  if (n < 80 || !rsiSeries || rsiSeries.length !== n) return null;
  const cl = candles.map((c) => c.close);
  const rsi = rsiSeries;
  // RSI ≤ 25 구간들 → 각 구간의 최저 종가 날
  const eps = [];
  let cur = null;
  for (let k = Math.max(30, n - BDIV_LOOKBACK); k < n; k++) {
    if (rsi[k] != null && rsi[k] <= BDIV_RSI_MAX) {
      if (!cur) { cur = { s: k, e: k, bot: k }; eps.push(cur); }
      cur.e = k;
      if (cl[k] < cl[cur.bot]) cur.bot = k;
    } else cur = null;
  }
  for (let i = eps.length - 1; i >= 0; i--) {
    const l1 = eps[i].bot;
    let l2 = l1 + 1;
    if (l2 >= n) continue;
    for (let k = l1 + 1; k < n; k++) if (cl[k] <= cl[l2]) l2 = k;
    if (l2 - l1 < BDIV_MIN_GAP || n - 1 - l2 > BDIV_RECENT - 1) continue;
    if (!(cl[l2] < cl[l1])) continue;
    if (rsi[l2] == null || !(rsi[l2] >= rsi[l1] + BDIV_MIN_RSI_RISE)) continue;
    let peak = -1;
    for (let k = l1 + 1; k < l2; k++) if (rsi[k] != null && rsi[k] > peak) peak = rsi[k];
    if (peak < rsi[l1] + BDIV_BOUNCE) continue;
    const r1 = (x) => Math.round(x * 10) / 10;
    return {
      l1Date: candles[l1].time, l1Close: cl[l1], l1Rsi: r1(rsi[l1]),
      l2Date: candles[l2].time, l2Close: cl[l2], l2Rsi: r1(rsi[l2]),
      bouncePeakRsi: r1(peak),
      priceDropPct: r1((cl[l2] / cl[l1] - 1) * 100),
      rsiRise: r1(rsi[l2] - rsi[l1]),
      fromL2Pct: r1((cl[n - 1] / cl[l2] - 1) * 100),
      todayL2: l2 === n - 1,
      barsSinceL2: n - 1 - l2,
      l1Idx: l1, l2Idx: l2,
    };
  }
  return null;
}

/** 2026-12-02: RSI ≤ 25 연속 일수(오늘 포함). 오늘 RSI가 25 초과면 0 */
function rsiOversoldStreak(rsiSeries, max = 25) {
  let d = 0;
  for (let k = rsiSeries.length - 1; k >= 0; k--) {
    if (rsiSeries[k] != null && rsiSeries[k] <= max) d++;
    else break;
  }
  return d;
}

/**
 * 2026-07-18: 매매시그널 신규 지표군 — MACD, 볼린저밴드, 스토캐스틱, ADX/DMI,
 * 캔들패턴, 갭, 연속 양봉/음봉. 전부 종가/고가/저가/시가 순수 배열 기반 계산이라
 * KIS 일봉 조회 결과(candles)만 있으면 바로 쓸 수 있다.
 */

function computeEmaSeries(closes, period) {
  const n = closes.length;
  const out = new Array(n).fill(null);
  if (n < period) return out;
  const k = 2 / (period + 1);
  let sum = 0;
  for (let i = 0; i < period; i++) sum += closes[i];
  let ema = sum / period;
  out[period - 1] = ema;
  for (let i = period; i < n; i++) {
    ema = closes[i] * k + ema * (1 - k);
    out[i] = ema;
  }
  return out;
}

function computeMacd(closes, fastPeriod = 12, slowPeriod = 26, signalPeriod = 9) {
  const n = closes.length;
  const emaFast = computeEmaSeries(closes, fastPeriod);
  const emaSlow = computeEmaSeries(closes, slowPeriod);
  const macdLine = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    if (emaFast[i] != null && emaSlow[i] != null) macdLine[i] = emaFast[i] - emaSlow[i];
  }
  const firstValid = macdLine.findIndex((v) => v != null);
  const signalLine = new Array(n).fill(null);
  if (firstValid >= 0 && n - firstValid >= signalPeriod) {
    const k = 2 / (signalPeriod + 1);
    let sum = 0;
    for (let i = firstValid; i < firstValid + signalPeriod; i++) sum += macdLine[i];
    let sig = sum / signalPeriod;
    signalLine[firstValid + signalPeriod - 1] = sig;
    for (let i = firstValid + signalPeriod; i < n; i++) {
      sig = macdLine[i] * k + sig * (1 - k);
      signalLine[i] = sig;
    }
  }
  const histogram = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    if (macdLine[i] != null && signalLine[i] != null) histogram[i] = macdLine[i] - signalLine[i];
  }
  return { macdLine, signalLine, histogram };
}

function computeBollinger(closes, period = 20, mult = 2) {
  const n = closes.length;
  const mid = new Array(n).fill(null);
  const upper = new Array(n).fill(null);
  const lower = new Array(n).fill(null);
  const width = new Array(n).fill(null);
  for (let i = period - 1; i < n; i++) {
    let sum = 0;
    for (let j = i - period + 1; j <= i; j++) sum += closes[j];
    const mean = sum / period;
    let variance = 0;
    for (let j = i - period + 1; j <= i; j++) variance += (closes[j] - mean) * (closes[j] - mean);
    const sd = Math.sqrt(variance / period);
    mid[i] = mean;
    upper[i] = mean + mult * sd;
    lower[i] = mean - mult * sd;
    width[i] = mean ? ((mean + mult * sd - (mean - mult * sd)) / mean) * 100 : null;
  }
  return { mid, upper, lower, width };
}

function smoothSma(series, period) {
  const n = series.length;
  const out = new Array(n).fill(null);
  for (let i = period - 1; i < n; i++) {
    let sum = 0;
    let ok = true;
    for (let j = i - period + 1; j <= i; j++) {
      if (series[j] == null) {
        ok = false;
        break;
      }
      sum += series[j];
    }
    out[i] = ok ? sum / period : null;
  }
  return out;
}

function computeStochastic(highs, lows, closes, kPeriod = 14, kSmooth = 3, dPeriod = 3) {
  const n = closes.length;
  const rawK = new Array(n).fill(null);
  for (let i = kPeriod - 1; i < n; i++) {
    let hh = -Infinity;
    let ll = Infinity;
    for (let j = i - kPeriod + 1; j <= i; j++) {
      if (highs[j] > hh) hh = highs[j];
      if (lows[j] < ll) ll = lows[j];
    }
    rawK[i] = hh === ll ? 50 : ((closes[i] - ll) / (hh - ll)) * 100;
  }
  const k = smoothSma(rawK, kSmooth);
  const d = smoothSma(k, dPeriod);
  return { k, d };
}

function computeADX(highs, lows, closes, period = 14) {
  const n = closes.length;
  const plusDM = new Array(n).fill(0);
  const minusDM = new Array(n).fill(0);
  const tr = new Array(n).fill(0);
  for (let i = 1; i < n; i++) {
    const upMove = highs[i] - highs[i - 1];
    const downMove = lows[i - 1] - lows[i];
    plusDM[i] = upMove > downMove && upMove > 0 ? upMove : 0;
    minusDM[i] = downMove > upMove && downMove > 0 ? downMove : 0;
    tr[i] = Math.max(highs[i] - lows[i], Math.abs(highs[i] - closes[i - 1]), Math.abs(lows[i] - closes[i - 1]));
  }
  function wilderSmooth(arr) {
    const out = new Array(n).fill(null);
    if (n <= period) return out;
    let sum = 0;
    for (let i = 1; i <= period; i++) sum += arr[i];
    out[period] = sum;
    for (let i = period + 1; i < n; i++) {
      out[i] = out[i - 1] - out[i - 1] / period + arr[i];
    }
    return out;
  }
  const trS = wilderSmooth(tr);
  const plusDMS = wilderSmooth(plusDM);
  const minusDMS = wilderSmooth(minusDM);
  const plusDI = new Array(n).fill(null);
  const minusDI = new Array(n).fill(null);
  const dx = new Array(n).fill(null);
  for (let i = period; i < n; i++) {
    if (trS[i]) {
      plusDI[i] = (plusDMS[i] / trS[i]) * 100;
      minusDI[i] = (minusDMS[i] / trS[i]) * 100;
      const sum = plusDI[i] + minusDI[i];
      dx[i] = sum ? (Math.abs(plusDI[i] - minusDI[i]) / sum) * 100 : 0;
    }
  }
  const adx = new Array(n).fill(null);
  const firstDx = dx.findIndex((v) => v != null);
  if (firstDx >= 0 && n - firstDx >= period) {
    let sum = 0;
    for (let i = firstDx; i < firstDx + period; i++) sum += dx[i];
    adx[firstDx + period - 1] = sum / period;
    for (let i = firstDx + period; i < n; i++) {
      adx[i] = (adx[i - 1] * (period - 1) + dx[i]) / period;
    }
  }
  return { adx, plusDI, minusDI };
}

/** 마지막 봉 기준 캔들패턴 감지 (장악형/망치형/유성형/도지) — 스크리닝 목적의 단순화 버전 */
function detectCandlePatterns(candles) {
  const out = {
    bullishEngulfing: false,
    bearishEngulfing: false,
    hammer: false,
    shootingStar: false,
    doji: false,
  };
  const n = candles.length;
  if (n < 2) return out;
  const cur = candles[n - 1];
  const prev = candles[n - 2];
  const body = Math.abs(cur.close - cur.open);
  const range = cur.high - cur.low || 1;
  const upperShadow = cur.high - Math.max(cur.open, cur.close);
  const lowerShadow = Math.min(cur.open, cur.close) - cur.low;

  if (range > 0 && body / range < 0.1) out.doji = true;

  if (prev.close < prev.open && cur.close > cur.open && cur.close >= prev.open && cur.open <= prev.close) {
    out.bullishEngulfing = true;
  }
  if (prev.close > prev.open && cur.close < cur.open && cur.open >= prev.close && cur.close <= prev.open) {
    out.bearishEngulfing = true;
  }
  if (body > 0 && lowerShadow >= body * 2 && upperShadow <= body * 0.5) {
    out.hammer = true;
  }
  if (body > 0 && upperShadow >= body * 2 && lowerShadow <= body * 0.5) {
    out.shootingStar = true;
  }
  return out;
}

/** 갭상승/갭하락 — 오늘 시가가 전일 고가/저가를 벗어나서 시작했는지 */
function detectGap(candles) {
  const n = candles.length;
  if (n < 2) return { up: false, down: false };
  const cur = candles[n - 1];
  const prev = candles[n - 2];
  return { up: cur.open > prev.high, down: cur.open < prev.low };
}

/** 연속 양봉/음봉 개수 (오늘부터 거꾸로 셈) */
function consecutiveStreak(candles) {
  let count = 0;
  let dir = null;
  for (let i = candles.length - 1; i >= 0; i--) {
    const c = candles[i];
    const isUp = c.close > c.open;
    const isDown = c.close < c.open;
    if (dir === null) {
      if (isUp) dir = "up";
      else if (isDown) dir = "down";
      else break;
      count = 1;
    } else if ((dir === "up" && isUp) || (dir === "down" && isDown)) {
      count++;
    } else break;
  }
  return { direction: dir, count };
}


/**
 * 2026-07-19: 매매시그널 스크리닝 조건에 시가총액/거래대금이 빠져 있어(사용자가 "시가총액
 * 1000억이상, 거래대금 50억이상" 같은 조건을 말해도 무시되고 결과에 반영이 안 됨) 종목당
 * 시세 조회(inquire-price, FHKST01010100)를 1회 추가해서 시가총액(hts_avls, 억원 단위)과
 * 당일 누적거래대금(acml_tr_pbmn, 원 단위)을 가져온다. 이 엔드포인트는 api/kis-stock-quote.js의
 * 실시간시세 조회에서 이미 쓰고 있는 것과 동일 — stock-analysis.js의 formatMarketCapPretty가
 * hts_avls를 억원 단위로 그대로 해석하는 것과 동일한 단위 가정을 따른다.
 */

/** 2026-09-03: PER/PBR/EPS 전용 숫자 변환. KIS가 "값 없음"을 0으로 내려주므로 0은 null로
 * 바꾼다(위 주석 참고). 적자기업의 음수 PER/EPS는 실제 값이므로 그대로 살린다. */
function toValuation(v) {
  const n = toNum(v);
  return n === 0 ? null : n;
}

async function fetchMarketSnapshot(code6) {
  try {
    const j = await kisGetJson("/uapi/domestic-stock/v1/quotations/inquire-price", "FHKST01010100", {
      FID_COND_MRKT_DIV_CODE: "J",
      FID_INPUT_ISCD: code6,
    });
    const o = (j && j.output) || {};
    const marketCapEok = toNum(o.hts_avls);
    const tradingValueWon = toNum(o.acml_tr_pbmn);
    // 2026-08-26: 매매시그널 HTS급 확장 — 위에서 이미 받아온 같은 응답(o)에 PER/PBR/EPS/
    // 외국인보유율/거래량회전율/52주 공식 고저가 필드가 그대로 들어있어서, 추가 API 호출
    // 없이 그냥 더 추출하기만 하면 된다(기존에는 marketCapEok/tradingValueEok만 썼음).
    // 2026-08-26: 사용자 제보("검색결과에 거래중지 종목도 나온다") — inquire-price 응답에
    // 이미 들어있는 temp_stop_yn(임시정지여부)/sltr_yn(정리매매여부, 상장폐지 직전 마지막
    // 거래 단계)도 추가 API 호출 없이 같이 뽑아서 즉시검색에서 걸러낼 수 있게 한다.
    return {
      marketCapEok: marketCapEok != null ? Math.round(marketCapEok) : null,
      tradingValueEok: tradingValueWon != null ? Math.round((tradingValueWon / 1e8) * 100) / 100 : null,
      // 2026-09-03: KIS는 값이 없는 종목(ETF·리츠·신규상장 등)에 대해 PER/PBR/EPS를 null이
      // 아니라 문자열 "0"으로 내려준다. 그대로 저장하면 "PBR 0.5 미만" 같은 저평가 검색이
      // 데이터 없는 종목 292개(2026-09-02 캐시 실측)를 전부 잡아버린다 — 실제로 리노공업
      // (PBR 5배대)이 "PBR 0.5 미만"에 걸리는 걸 근거 표시 기능 검증 중에 발견했다.
      // 0은 "값 없음"으로 간주해 null로 저장하고, 조건 평가에서 자연히 제외되게 한다.
      per: toValuation(o.per),
      pbr: toValuation(o.pbr),
      eps: toValuation(o.eps),
      foreignHoldRate: toNum(o.hts_frgn_ehrt),
      volTurnoverRate: toNum(o.vol_tnrt),
      high52w: toNum(o.w52_hgpr),
      low52w: toNum(o.w52_lwpr),
      // 2026-09-08: 장중 종가 스캔(scripts/intraday-close-scan.mjs)이 "오늘 봉"을 만들려면
      // 현재가·고가·저가·누적거래량이 필요하다. 같은 응답에 이미 들어 있어 추가 호출은 없다.
      close: toNum(o.stck_prpr),
      high: toNum(o.stck_hgpr),
      low: toNum(o.stck_lwpr),
      // 2026-09-11: 종가베팅 점수(lib/close-betting-score.js)의 캔들 모양 판정에 시가가
      // 필요하다. 같은 응답에 이미 들어 있어 추가 호출은 없다.
      open: toNum(o.stck_oprc),
      volume: toNum(o.acml_vol),
      tempStopYn: sanitizeStr(o.temp_stop_yn) === "Y",
      settlementTradeYn: sanitizeStr(o.sltr_yn) === "Y",
      // 2026-09-03: AI 종목분석의 "동종업계 대비 위치" 계산용. inquire-price 응답에 이미
      // 들어있는 업종 한글명이라 추가 API 호출이 없다. 값이 없는 종목(ETF 등)은 null.
      sector: sanitizeStr(o.bstp_kor_isnm) || null,
    };
  } catch {
    return {
      marketCapEok: null,
      tradingValueEok: null,
      per: null,
      pbr: null,
      eps: null,
      foreignHoldRate: null,
      volTurnoverRate: null,
      high52w: null,
      low52w: null,
      close: null,
      high: null,
      low: null,
      open: null,
      volume: null,
      tempStopYn: false,
      settlementTradeYn: false,
      sector: null,
    };
  }
}

/**
 * 2026-08-26: 매매시그널에 "외국인 순매수", "기관 순매수" 조건을 추가하려면 inquire-price에는
 * 없는 별도 엔드포인트(inquire-investor, FHKST01010900)를 종목당 1회 추가 호출해야 한다.
 * api/analyze.js의 fetchKisInvestorFlow(AI 종목분석 기능용)와 동일한 패턴 — 응답 output 배열의
 * 첫 행(가장 최근 영업일)에서 외국인/기관 순매수 수량만 뽑는다.
 *
 * 2026-09-08 확장(종가매매 프리셋): 이 엔드포인트는 원래 최근 여러 영업일치를 배열로 돌려주는데
 * 지금까지 첫 행만 쓰고 나머지를 통째로 버리고 있었다. "외국인·기관이 며칠째 연속으로 사고
 * 있는가"(양매수 지속)는 종가매매·수급매매 전략의 핵심 축인데 1일치만으로는 표현이 불가능했다.
 * 이미 받아온 응답을 더 읽는 것뿐이라 **KIS 추가 호출은 0회**다.
 *  - 연속 순매수 일수: 최신일부터 거슬러 올라가며 순매수(>0)가 끊기지 않은 날 수
 *  - 양매수(major) 연속 일수: 외국인·기관이 같은 날 둘 다 순매수인 날이 이어진 수
 *  - 순매수 금액(억원): frgn_ntby_tr_pbmn 등 거래대금 필드는 백만원 단위 → /100 하면 억원
 *    (api/stock-analysis.js가 같은 엔드포인트에서 이미 쓰고 있는 환산과 동일)
 * 응답 행 순서를 신뢰하지 않고 영업일(stck_bsop_date) 내림차순으로 직접 정렬한다.
 */
const INVESTOR_STREAK_MAX_DAYS = 30; // 응답이 길어도 이 정도면 충분(연속일수 상한도 겸함)

function investorRowDate(row) {
  const d = row && (row.stck_bsop_date || row.STCK_BSOP_DATE || row.bsop_date || row.date);
  const s = d == null ? "" : String(d).trim();
  return /^\d{8}$/.test(s) ? Number(s) : null;
}

async function fetchInvestorFlow(code6) {
  const empty = {
    flowAsOfDate: null,
    foreignNetBuy: null,
    institutionNetBuy: null,
    foreignNetBuyEok: null,
    institutionNetBuyEok: null,
    foreignNetBuyStreak: null,
    institutionNetBuyStreak: null,
    majorNetBuyStreak: null,
  };
  try {
    const j = await kisGetJson("/uapi/domestic-stock/v1/quotations/inquire-investor", "FHKST01010900", {
      FID_COND_MRKT_DIV_CODE: "J",
      FID_INPUT_ISCD: code6,
    });
    const rows = Array.isArray(j && j.output) ? j.output : [];
    if (!rows.length) return empty;

    // 날짜가 있으면 내림차순 정렬(최신 우선), 없으면 응답 순서를 그대로 신뢰한다.
    const dated = rows.map((r, idx) => ({ r, d: investorRowDate(r), idx }));
    const hasDate = dated.some((x) => x.d != null);
    const sorted = hasDate
      ? dated.filter((x) => x.d != null).sort((a, b) => b.d - a.d).map((x) => x.r)
      : rows.slice();

    // 2026-09-09: 장중·장 마감 직후(14:30, 15:31)에는 KIS가 "당일" 행을 내려주지만 순매수
    // 수량/금액 칸이 비어 있다(집계 미확정). 예전엔 그 빈 행을 그대로 latest로 잡아
    // foreignNetBuy/institutionNetBuy가 null, 연속일수는 0이 되면서 수급을 쓰는 매매기법
    // 프리셋 3종이 전부 0개로 나왔다(실측: 2026-09-09 15:31 회차 398종목 전부 null).
    // 그래서 실제로 값이 들어 있는 가장 최근 행을 기준일로 잡는다 — 없는 값을 지어내지
    // 않으면서, 확정된 직전 영업일 수급으로 판정한다(전일 종가 캐시와 동일한 기준).
    // flowAsOfDate로 어느 날짜 수급인지 함께 돌려주어 화면이 정확히 표기할 수 있게 한다.
    const hasFlowValue = (row) =>
      toNum(row && row.frgn_ntby_qty) != null || toNum(row && row.orgn_ntby_qty) != null;
    const firstWithValue = sorted.findIndex(hasFlowValue);
    if (firstWithValue < 0) return empty;
    const usable = sorted.slice(firstWithValue);

    const latest = usable[0] || {};
    const toEok = (v) => (v == null ? null : Math.round((v / 100) * 10) / 10); // 백만원 → 억원(소수 1자리)

    /** 최신일부터 pick(row)가 양수인 날이 연속으로 몇 일 이어지는지. 값이 없으면 거기서 끊는다. */
    const streakOf = (pick) => {
      let n = 0;
      for (const row of usable.slice(0, INVESTOR_STREAK_MAX_DAYS)) {
        const v = pick(row);
        if (v == null || !(v > 0)) break;
        n += 1;
      }
      return n;
    };
    const frgnQty = (row) => toNum(row.frgn_ntby_qty);
    const orgnQty = (row) => toNum(row.orgn_ntby_qty);

    return {
      flowAsOfDate: investorRowDate(latest),
      foreignNetBuy: toNum(latest.frgn_ntby_qty),
      institutionNetBuy: toNum(latest.orgn_ntby_qty),
      foreignNetBuyEok: toEok(toNum(latest.frgn_ntby_tr_pbmn)),
      institutionNetBuyEok: toEok(toNum(latest.orgn_ntby_tr_pbmn)),
      foreignNetBuyStreak: streakOf(frgnQty),
      institutionNetBuyStreak: streakOf(orgnQty),
      majorNetBuyStreak: streakOf((row) => {
        const f = frgnQty(row);
        const o = orgnQty(row);
        if (f == null || o == null) return null;
        return f > 0 && o > 0 ? 1 : 0;
      }),
    };
  } catch {
    return empty;
  }
}


/**
 * 2026-07-19: 매매시그널 스크리닝에 "최근 3개월 안에 20% 이상 상승" 같은 기간 수익률 조건이
 * 없어서(당일 등락률만 있었음) 표준 기간(1주/1개월/3개월/6개월/1년)에 대해 "N거래일 전 종가 대비
 * 현재 종가 등락률"을 미리 계산해 둔다. 영업일 기준 근사치: 1개월≈21일, 3개월≈63일, 6개월≈126일,
 * 1년≈252일 (실제 캘린더 개월수와 정확히 일치하진 않지만 스크리닝 목적으로는 충분).
 */
const PERIOD_RETURN_DAYS = [5, 21, 63, 126, 252];

// 2026-08-26: 사용자 제보("감자나 액면병합 같은 이슈로 가격이 높아지는 것도 걸러줘. 예: 감자전
// 100원 감자후 1000원") — 한국 증시는 코스피/코스닥 모두 전일 종가 대비 ±30%가 법정 가격제한폭
// 이라(상한가/하한가), 정상적인 매매만으로는 하루 만에 종가가 30%를 넘게 움직일 수 없다.
// (참고: inquire-daily-itemchartprice 호출 시 FID_ORG_ADJ_PRC=0(수정주가)을 이미 쓰고 있어
// 유무상증자·배당락 등은 KIS가 자체 보정해주지만, 감자/주식병합처럼 상장주식수 자체가
// 바뀌는 이벤트는 "수정주가"로도 보정되지 않고 종가 시계열에 그대로 단절로 남는 것으로 보임 —
// 실제로 이 문제가 리포트된 뒤 확인한 정렬 결과 상위권에 "1년 +2900%" 같은 비정상적으로
// 딱 떨어지는 수치가 다수 섞여 있었음.) 그래서 하루 만에 종가가 이 한계를 벗어난 지점이
// 구간 안에 있으면 그 period_return은 "감자/병합/분할 등으로 단절된 시계열이라 신뢰 불가"로
// 보고 null 처리한다(원칙: 실데이터 신뢰 못 하면 지어내지 않고 표시 생략).
const ANOMALY_JUMP_THRESHOLD = 0.32; // 코스피/코스닥 법정 가격제한폭(±30%)에 반올림 오차 여유를 더한 컷오프

function findAnomalyDayIndices(closes) {
  const anomalyAfter = new Array(closes.length).fill(false);
  for (let i = 1; i < closes.length; i++) {
    const prev = closes[i - 1];
    const cur = closes[i];
    if (prev == null || cur == null || prev === 0) continue;
    if (Math.abs((cur - prev) / prev) > ANOMALY_JUMP_THRESHOLD) anomalyAfter[i] = true;
  }
  return anomalyAfter;
}

/**
 * 2026-09-26: "1년(252)" 기준점을 거래일 252개 전이 아니라 **달력 52주(364일) 창의 첫 거래일**로 잡는다.
 * 한국 증시는 1년에 245~248거래일이라 252거래일 전은 52주보다 1~2주 더 과거였다 — SK하이닉스
 * 리포트에서 "1년 +512.8%"의 기준가(30.7만)가 52주 저점(33.3만)보다 낮게 나오는 모순이 생겼다.
 * KIS 52주 고저와 같은 창을 쓰면 기준가는 항상 52주 고저 범위 안에 들어간다.
 * times가 없으면(옛 호출부) 예전처럼 거래일 수로 계산한다.
 */
function ymdToUtcMs(t) {
  const m = String(t || "").match(/^(\d{4})-?(\d{2})-?(\d{2})/);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : null;
}

function yearBaseIndex(times, endIdx, shiftDays) {
  if (!Array.isArray(times) || endIdx < 0 || times[endIdx] == null) return null;
  const endMs = ymdToUtcMs(times[endIdx]);
  const firstMs = ymdToUtcMs(times[0]);
  if (endMs == null || firstMs == null) return null;
  const cutoff = endMs - (364 - (shiftDays || 0)) * 86400000;
  if (firstMs > cutoff) return -1; // 1년치 시계열이 없다
  for (let i = 0; i <= endIdx; i++) {
    const ms = ymdToUtcMs(times[i]);
    if (ms != null && ms >= cutoff) return i;
  }
  return -1;
}

function computePeriodReturns(closes, times) {
  const n = closes.length;
  const anomalyAfter = findAnomalyDayIndices(closes);
  const out = {};
  for (const days of PERIOD_RETURN_DAYS) {
    let idx = n - 1 - days;
    if (days === 252 && Array.isArray(times) && times.length === n) {
      const yi = yearBaseIndex(times, n - 1, 0);
      if (yi != null) idx = yi;
    }
    if (idx < 0 || closes[idx] == null || closes[idx] === 0 || closes[n - 1] == null) {
      out[days] = null;
      continue;
    }
    let anomalous = false;
    for (let i = idx + 1; i <= n - 1; i++) {
      if (anomalyAfter[i]) {
        anomalous = true;
        break;
      }
    }
    out[days] = anomalous ? null : Math.round(((closes[n - 1] - closes[idx]) / closes[idx]) * 10000) / 100;
  }
  return out;
}


/**
 * (2026-10-06) 당일 1분봉 — KIS 주식당일분봉조회(FHKST03010200). **오늘 데이터만** 받을 수 있다(과거일 불가).
 * 한 번에 30개(입력 시각부터 거슬러 올라감)라 15:30부터 09:00까지 반복해서 붙인다(종목당 약 13회).
 * 반환: 시각 오름차순 [{t:"HHMM", o, h, l, c, v}] — 받은 값만 담고 비어 있으면 [].
 * 쓰는 곳: scripts/close-signal-minute.mjs(종가시그널 선정 종목의 다음 날 분봉 저장 → 매도 시점 연구용).
 */
async function fetchMinuteBars(code6, { gapMs = 120, untilHhmmss = "153000" } = {}) {
  const code = normalizeCode6(code6);
  const byTime = new Map();
  let cursor = untilHhmmss;
  for (let iter = 0; iter < 20; iter++) {
    const j = await kisGetJson("/uapi/domestic-stock/v1/quotations/inquire-time-itemchartprice", "FHKST03010200", {
      FID_ETC_CLS_CODE: "",
      FID_COND_MRKT_DIV_CODE: "J",
      FID_INPUT_ISCD: code,
      FID_INPUT_HOUR_1: cursor,
      FID_PW_DATA_INCU_YN: "Y",
    });
    let raw = j.output2;
    if (raw && !Array.isArray(raw)) raw = [raw];
    if (!Array.isArray(raw) || !raw.length) break;
    const today = ymdKst(new Date()).replace(/-/g, "");
    let oldest = null;
    for (const r of raw) {
      const hms = sanitizeStr(r.stck_cntg_hour);
      const d = sanitizeStr(r.stck_bsop_date);
      if (!hms || hms.length < 4 || (d && d !== today)) continue;
      const c = toNum(r.stck_prpr);
      if (c == null || c <= 0) continue;
      const t = hms.slice(0, 4);
      byTime.set(t, { t, o: toNum(r.stck_oprc), h: toNum(r.stck_hgpr), l: toNum(r.stck_lwpr), c, v: toNum(r.cntg_vol) });
      if (!oldest || hms < oldest) oldest = hms;
    }
    if (!oldest || oldest <= "090000") break;
    // 다음 묶음: 가장 이른 봉 1분 전부터
    const hh = Number(oldest.slice(0, 2)), mm = Number(oldest.slice(2, 4));
    const mins = hh * 60 + mm - 1;
    cursor = String(Math.floor(mins / 60)).padStart(2, "0") + String(mins % 60).padStart(2, "0") + "00";
    if (gapMs) await new Promise((r) => setTimeout(r, gapMs));
  }
  return [...byTime.values()].sort((a, b) => (a.t < b.t ? -1 : 1));
}

module.exports = {
  fetchMinuteBars,
  sanitizeStr,
  toNum,
  normalizeCode6,
  ymdKst,
  subtractCalendarDaysFromYmd,
  requireKisCreds,
  kisBaseUrl,
  kisGetJson,
  mapDailyRow,
  normalizePeriod,
  targetCount,
  fetchChartCandles,
  roundSmart,
  computeMaSeries,
  computeRsi14,
  computeRsiSeries,
  detectDivergence,
  detectHiddenBullishDivergence,
  detectRsi25BullishDivergence,
  rsiOversoldStreak,
  enrichChart,
  computeEmaSeries,
  computeMacd,
  computeBollinger,
  computeStochastic,
  computeADX,
  detectCandlePatterns,
  detectGap,
  consecutiveStreak,
  fetchMarketSnapshot,
  fetchInvestorFlow,
  computePeriodReturns,
  yearBaseIndex,
  PERIOD_RETURN_DAYS,
};
