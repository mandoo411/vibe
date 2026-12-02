/**
 * 히든 다이버전스 (2026-11-16 신설) — 시우 요청: "상승추세 출발점 a보다 눌림 바닥 b가 가격은 높은데
 * RSI는 더 낮은 구간(상승 히든 다이버전스)에 온 종목만 찾기".
 *
 * 판정은 build-screener-cache.mjs가 종목마다 일봉으로 계산해 stocks[].hiddenBull에 넣어 둔다
 * (lib/kis-indicators.js detectHiddenBullishDivergence). 이 스크립트는 그걸 거르고 정렬해서 파일로 쓴다.
 *   2026-12-02 개정(시우 정의): 마지막 상승 파동의 시작 A(종가 바닥) → 고점 H → 조정 중 B.
 *   조건: RSI(B) ≤ RSI(A) − 5 이면서 종가(B) > 종가(A). B가 최근 5거래일 안에 있어야 한다.
 * 추가 필터: 시총 1,000억↑ · 20일 평균 거래대금 50억↑ · 스팩·리츠 제외. 시총 큰 순.
 *
 * 입력: data/kr-screener-cache.json  출력: data/hidden-divergence.json — { asOfDate, picks[], history[] }
 * history: 날짜별 신규 등장 종목(전날 목록에 없던 것)의 기준가와 5·20거래일 뒤 종가 — 신호가 쓸모 있는지 쌓아 보려고.
 */
import fs from "node:fs";

const CACHE = "data/kr-screener-cache.json";
const OUT = "data/hidden-divergence.json";
const MIN_MC_EOK = 1000;
const MIN_TV20_EOK = 50; // 2026-12-02 시우: 거래대금 50억↑
const MAX_PICKS = 80;
const KEEP_HISTORY = 80;
const BAD_NAME = /스팩|리츠/;

const cache = JSON.parse(fs.readFileSync(CACHE, "utf8"));
const asOf = cache.asOfDate;
if (!asOf) {
  console.error("cache has no asOfDate");
  process.exit(1);
}
const byCode = new Map((cache.stocks || []).map((s) => [s.code, s]));

let prev = { picks: [], history: [] };
try {
  prev = JSON.parse(fs.readFileSync(OUT, "utf8"));
} catch (_) {
  /* 첫 실행 */
}
if (!prev.rule || prev.rule.version !== 2) prev = { picks: [], history: [] }; // 11-16판(v1) 기록은 기준이 달라 버림
const firstRun = !prev.asOfDate;
const prevCodes = new Set(prev.asOfDate && prev.asOfDate < asOf ? (prev.picks || []).map((p) => p.code) : (prev.prevCodes || []));

const picks = [];
let scanned = 0;
for (const s of cache.stocks || []) {
  const hb = s.hiddenBull;
  if (!hb) continue;
  scanned += 1;
  if (BAD_NAME.test(s.name || "")) continue;
  if (!(s.marketCapEok >= MIN_MC_EOK)) continue;
  const n = s.snapshot || {};
  const tv20 = n.next && n.next.avgVol20 != null && s.close ? (n.next.avgVol20 * s.close) / 1e8 : null; // 거래정지(거래량 0)는 0억으로 걸러짐
  if (tv20 != null && tv20 < MIN_TV20_EOK) continue;
  picks.push({
    code: s.code,
    name: s.name,
    market: s.market,
    close: s.close,
    changePct: s.changePct,
    marketCapEok: Math.round(s.marketCapEok),
    sector: n.sector || null,
    isNew: !firstRun && !prevCodes.has(s.code), // 첫 실행 날은 비교 대상이 없으니 NEW 표시 안 함
    fromB: hb.bClose ? Math.round((s.close / hb.bClose - 1) * 1000) / 10 : null,
    ...hb,
  });
}
// 최근 발생(B가 가까운) 순 → 같은 날이면 시총 큰 순
picks.sort((a, b) => (a.barsSinceLast - b.barsSinceLast) || (a.barsSinceB - b.barsSinceB) || (b.marketCapEok - a.marketCapEok));
const matched = picks.length;
const top = picks.slice(0, MAX_PICKS);

// 2026-12-02 다이버전스 분석 — ① RSI 25 이하 ② RSI 25 찍고 상승 다이버전스 (같은 시총·거래대금 필터)
function passBase(s) {
  if (BAD_NAME.test(s.name || "")) return false;
  if (!(s.marketCapEok >= MIN_MC_EOK)) return false;
  const nx = (s.snapshot || {}).next || {};
  const tv20 = nx.avgVol20 != null && s.close ? (nx.avgVol20 * s.close) / 1e8 : null;
  return !(tv20 != null && tv20 < MIN_TV20_EOK);
}
const baseOf = (s) => ({
  code: s.code, name: s.name, market: s.market, close: s.close, changePct: s.changePct,
  marketCapEok: Math.round(s.marketCapEok), sector: (s.snapshot || {}).sector || null,
});
const oversold = [];
const bullDiv = [];
for (const s of cache.stocks || []) {
  if (!passBase(s)) continue;
  const rsiNow = s.rsiLow ? s.rsiLow.rsi : (s.snapshot || {}).rsiCur;
  if (rsiNow != null && rsiNow <= 25) oversold.push({ ...baseOf(s), rsi: Math.round(rsiNow * 10) / 10, streak: s.rsiLow ? s.rsiLow.streak : null, spark: s.rsiLow ? s.rsiLow.spark : null });
  if (s.bullDiv) bullDiv.push({ ...baseOf(s), ...s.bullDiv });
}
// 전날 목록과 비교해 오늘 새로 들어온 종목 표시(텔레그램 요약용) — 같은 날 다시 돌면 전날 기준 그대로
const prevList = (key) => {
  if (prev.asOfDate && prev.asOfDate < asOf) return ((prev[key] && prev[key].picks) || []).map((p) => p.code);
  return (prev[key] && prev[key].prevCodes) || [];
};
const prevBull = new Set(prevList("bullDiv"));
const prevOver = new Set(prevList("oversold"));
for (const p of bullDiv) p.isNew = !firstRun && !prevBull.has(p.code);
for (const p of oversold) p.isNew = !firstRun && !prevOver.has(p.code);
oversold.sort((a, b) => a.rsi - b.rsi);
bullDiv.sort((a, b) => (a.barsSinceL2 - b.barsSinceL2) || (b.marketCapEok - a.marketCapEok));

// 기록 — 기존 항목의 경과 거래일과 5·20일 뒤 종가
const history = Array.isArray(prev.history) ? prev.history : [];
for (const h of history) {
  if (h.date >= asOf || h.lastSeen === asOf) continue;
  if ((h.age || 0) >= 20) continue;
  h.age = (h.age || 0) + 1;
  h.lastSeen = asOf;
  for (const p of h.picks) {
    const s = byCode.get(p.code);
    if (!s || !s.close) continue;
    p.last = s.close;
    if (h.age === 5) p.d5 = s.close;
    if (h.age === 20) p.d20 = s.close;
  }
}
const fresh = picks.filter((p) => p.isNew);
const idx = history.findIndex((h) => h.date === asOf);
const entry = {
  date: asOf,
  age: 0,
  lastSeen: asOf,
  matched,
  picks: fresh.map((p) => ({ code: p.code, name: p.name, base: p.close })),
};
if (idx >= 0) history[idx] = entry;
else if (fresh.length) history.push(entry);
history.sort((a, b) => (a.date < b.date ? -1 : 1));
while (history.length > KEEP_HISTORY) history.shift();

const out = {
  updatedAt: new Date().toISOString(),
  asOfDate: asOf,
  rule: { version: 2, basis: "close", waveRisePct: 20, waveMinBars: 15, fastRisePct: 30, rsiGap: 5, recentBars: 5, minMarketCapEok: MIN_MC_EOK, minTradingValue20Eok: MIN_TV20_EOK },
  scanned,
  matched,
  prevCodes: [...prevCodes],
  picks: top,
  oversold: { matched: oversold.length, prevCodes: [...prevOver], picks: oversold.slice(0, MAX_PICKS) },
  bullDiv: { matched: bullDiv.length, prevCodes: [...prevBull], picks: bullDiv.slice(0, MAX_PICKS) },
  history,
};
fs.writeFileSync(OUT, JSON.stringify(out));
console.log(`[divergence] rsi<=25=${oversold.length} bullDiv=${bullDiv.length}`);
console.log(`[hidden-divergence] ${asOf} raw=${scanned} matched=${matched} new=${fresh.length} top=${top.slice(0, 10).map((p) => p.name).join(", ")}`);
