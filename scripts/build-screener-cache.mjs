#!/usr/bin/env node
/**
 * 매매시그널 '즉시검색' — 국내주식 전종목(KOSPI+KOSDAQ, ETF 제외) 일봉 지표 캐시 빌더.
 *
 * 즉시검색 API(/api/analyze?feature=trade-signal&action=screen)는 요청마다 KIS를 호출하지
 * 않고 이 스크립트가 미리 계산해 둔 data/kr-screener-cache.json을 읽어 즉시 필터링한다.
 * RSI/이동평균/다이버전스는 일봉 기준이라 장중에는 어차피 값이 바뀌지 않으므로(당일 캔들이
 * 확정되기 전까지) 장마감 후 하루 1회 실행으로 충분하다.
 *
 * 종목당 3~4회의 KIS 일봉 조회(inquire-daily-itemchartprice, 약 270봉을 ~100봉씩
 * 페이지네이션) + 시세조회(inquire-price) 1회 + 2026-08-26 추가된 수급조회(inquire-investor)
 * 1회 = 종목당 총 5~6회. 전종목(~2,650개) 기준 총 13,000~16,000회 가까운 API 호출이
 * 발생한다 — 이 프로젝트 sandbox에는 실제 KIS 자격증명이 없어 실행 시간/성공률을 직접
 * 검증하지 못했다. GAP_MS/재시도 파라미터는 실제 GitHub Actions 실행 로그를 보고
 * 조정이 필요할 수 있다.
 *
 * 필수 env: KIS_ACCESS_TOKEN, KIS_APP_KEY, KIS_APP_SECRET (KIS_BASE_URL 선택)
 * 선택 env: SCREENER_GAP_MS(종목간 호출 간격 ms, 기본 220), SCREENER_TARGET_BARS(종목당 확보할
 *           일봉 개수, 기본 260 — MA200 + 52주 고저 계산에 필요한 최소치보다 여유있게)
 */
import fs from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  fetchChartCandles,
  computeMaSeries,
  computeRsiSeries,
  detectDivergence,
  detectHiddenBullishDivergence,
  detectRsi25BullishDivergence,
  rsiOversoldStreak,
  computeMacd,
  computeBollinger,
  computeStochastic,
  computeADX,
  fetchMarketSnapshot,
  fetchInvestorFlow,
  computePeriodReturns,
} = require("../lib/kis-indicators.js");
const { buildSnapshotFromSeries } = require("../lib/trade-condition-eval.js");
const STOCK_LIST = require("../assets/stock-list.json");
const KRX_CAL = require("../lib/krx-calendar.js");

/** (2026-10-07) 캐시 데이터의 기준일 = 마지막 일봉 날짜. GHA 대기로 자정을 넘겨 끝나면 빌드 날짜(다음 날)가
 * "종가" 날짜로 찍혀 AI 종목분석에 "10-07 종가"처럼 아직 오지 않은 종가가 표시됐다(페이블 리뷰에서 발견). */
function dataAsOfDate() {
  const today = KRX_CAL.seoulYmd();
  const hm = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Seoul", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date()).replace(":", ""));
  return KRX_CAL.isTradingDay(today) && hm >= 1530 ? today : KRX_CAL.prevTradingDay(today);
}

const GAP_MS = Number(process.env.SCREENER_GAP_MS || 220);
const TARGET_BARS = Number(process.env.SCREENER_TARGET_BARS || 270); // 2026-08-26: 240일선(MA240) 계산에 여유를 두기 위해 260 -> 270으로 상향
const MAX_RETRIES = 3;
const RETRY_BASE_MS = 1500;
const PROGRESS_EVERY = 200;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function seoulYmd(date = new Date()) {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Seoul" }).format(date);
}

async function buildOne(stock) {
  let attempt = 0;
  for (;;) {
    try {
      const candles = await fetchChartCandles(stock.code, "D", TARGET_BARS);
      if (!candles.length) return null;
      const closes = candles.map((c) => c.close);
      const highs = candles.map((c) => c.high);
      const opens = candles.map((c) => c.open);
      const lows = candles.map((c) => c.low);
      const volumes = candles.map((c) => c.volume);

      const ma = {
        5: computeMaSeries(closes, 5, false),
        10: computeMaSeries(closes, 10, false),
        20: computeMaSeries(closes, 20, false),
        60: computeMaSeries(closes, 60, false),
        120: computeMaSeries(closes, 120, false),
        200: computeMaSeries(closes, 200, false),
        240: computeMaSeries(closes, 240, false), // 2026-08-26: 이격도/이평돌파 240일선 지원
      };
      const rsiSeries = computeRsiSeries(closes);
      const divergence = detectDivergence(closes, rsiSeries);
      const macd = computeMacd(closes);
      const bollinger = computeBollinger(closes);
      const stochastic = computeStochastic(highs, lows, closes);
      const adx = computeADX(highs, lows, closes);
      const market = await fetchMarketSnapshot(stock.code);
      // 2026-08-26: 매매시그널 HTS급 확장 — 외국인/기관 순매수는 별도 엔드포인트 호출 필요.
      const investorFlow = await fetchInvestorFlow(stock.code);
      const periodReturns = computePeriodReturns(closes, candles.map((c) => c.time));
      const snapshot = buildSnapshotFromSeries({
        closes,
        highs,
        lows,
        volumes,
        ma,
        rsiSeries,
        divergence,
        candles,
        macd,
        bollinger,
        stochastic,
        adx,
        marketCapEok: market.marketCapEok,
        tradingValueEok: market.tradingValueEok,
        periodReturns,
        per: market.per,
        pbr: market.pbr,
        eps: market.eps,
        foreignHoldRate: market.foreignHoldRate,
        volTurnoverRate: market.volTurnoverRate,
        foreignNetBuy: investorFlow.foreignNetBuy,
        institutionNetBuy: investorFlow.institutionNetBuy,
        // 2026-09-08: 종가매매 프리셋 — 연속 순매수 일수/순매수 금액. 같은 inquire-investor
        // 응답에서 파생되므로 KIS 추가 호출은 없다(호출량·소요시간 변화 없음).
        foreignNetBuyEok: investorFlow.foreignNetBuyEok,
        institutionNetBuyEok: investorFlow.institutionNetBuyEok,
        foreignNetBuyStreak: investorFlow.foreignNetBuyStreak,
        institutionNetBuyStreak: investorFlow.institutionNetBuyStreak,
        majorNetBuyStreak: investorFlow.majorNetBuyStreak,
        tempStopYn: market.tempStopYn,
        settlementTradeYn: market.settlementTradeYn,
        sector: market.sector,
      });

      // 2026-11-16: 상승 히든 다이버전스 — 해당 종목만 a 직전부터의 종가·RSI 미니차트용 배열을 같이 저장한다.
      let hiddenBull = null;
      try {
        const hd = detectHiddenBullishDivergence(candles, rsiSeries);
        if (hd) {
          const from = Math.max(0, hd.aIdx - 10);
          const { aIdx, hIdx, bIdx, ...rest } = hd;
          hiddenBull = {
            ...rest,
            spark: {
              from: candles[from].time,
              close: closes.slice(from),
              rsi: rsiSeries.slice(from).map((v) => (v == null ? null : Math.round(v * 10) / 10)),
              a: aIdx - from,
              h: hIdx - from,
              b: bIdx - from,
            },
          };
        }
      } catch (_) {
        hiddenBull = null;
      }

      // 2026-12-02: 다이버전스 분석 — RSI 25 이하(연속 일수·최근 60봉 미니차트), RSI 25 찍고 상승 다이버전스
      const sparkFrom = (from, marks) => ({
        from: candles[from].time,
        close: closes.slice(from),
        rsi: rsiSeries.slice(from).map((v) => (v == null ? null : Math.round(v * 10) / 10)),
        ...marks,
      });
      let rsiLow = null;
      let bullDiv = null;
      try {
        const streak = rsiOversoldStreak(rsiSeries, 25);
        if (streak > 0) {
          const from = Math.max(0, closes.length - 60);
          rsiLow = { rsi: Math.round(rsiSeries[closes.length - 1] * 10) / 10, streak, spark: sparkFrom(from, {}) };
        }
        const bd = detectRsi25BullishDivergence(candles, rsiSeries);
        if (bd) {
          const from = Math.max(0, bd.l1Idx - 20);
          const { l1Idx, l2Idx, ...rest } = bd;
          bullDiv = { ...rest, spark: sparkFrom(from, { l1: l1Idx - from, l2: l2Idx - from }) };
        }
      } catch (_) {
        rsiLow = null;
        bullDiv = null;
      }

      const n = closes.length;
      const close = closes[n - 1];
      const prevClose = n >= 2 ? closes[n - 2] : null;
      const changePct = prevClose ? Math.round(((close - prevClose) / prevClose) * 10000) / 100 : 0;
      const volume = volumes[n - 1] || 0;

      const tradingValueWonAccurate =
        market.tradingValueEok != null ? Math.round(market.tradingValueEok * 1e8) : null;

      return {
        code: stock.code,
        name: stock.name,
        market: stock.market,
        close,
        changePct,
        tradingValue: tradingValueWonAccurate != null ? tradingValueWonAccurate : Math.round(close * volume),
        marketCapEok: market.marketCapEok,
        tradingValueEok: market.tradingValueEok,
        snapshot,
        ...(hiddenBull ? { hiddenBull } : {}),
        ...(rsiLow ? { rsiLow } : {}),
        ...(bullDiv ? { bullDiv } : {}),
      };
    } catch (error) {
      attempt += 1;
      if (attempt > MAX_RETRIES) {
        console.warn(`[screener-cache] ${stock.code} ${stock.name} 실패(재시도 초과): ${error.message}`);
        return null;
      }
      await sleep(RETRY_BASE_MS * attempt);
    }
  }
}

async function main() {
  const universe = STOCK_LIST.filter((s) => s.market === "KOSPI" || s.market === "KOSDAQ");
  console.log(`[screener-cache] 대상 ${universe.length}개 종목 스캔 시작 (GAP_MS=${GAP_MS}, TARGET_BARS=${TARGET_BARS})`);

  const startedAt = Date.now();
  const results = [];
  let done = 0;
  let failed = 0;

  for (const stock of universe) {
    const row = await buildOne(stock);
    if (row) results.push(row);
    else failed += 1;
    done += 1;

    if (done % PROGRESS_EVERY === 0) {
      const elapsedMin = ((Date.now() - startedAt) / 60000).toFixed(1);
      console.log(`[screener-cache] 진행 ${done}/${universe.length} (실패 ${failed}) - ${elapsedMin}분 경과`);
    }
    await sleep(GAP_MS);
  }

  // 2026-12-02: KIS 현재가 조회(inquire-price)가 실행 중간부터 계속 실패해 1,645종목 시총이 빈 채로 저장된 적이 있다.
  // 시총이 비면 시총 필터를 쓰는 화면(다이버전스 분석·매매시그널 등)에서 종목이 통째로 빠지므로,
  // 직전 캐시의 시총 × (오늘 종가 / 직전 종가)로 채운다(상장주식수 그대로라는 가정). marketCapCarried 표시.
  try {
    const prevRaw = await fs.readFile(path.resolve("data/kr-screener-cache.json"), "utf8");
    const prevBy = new Map((JSON.parse(prevRaw).stocks || []).map((s) => [s.code, s]));
    let carried = 0;
    for (const r of results) {
      if (r.marketCapEok != null) continue;
      const p = prevBy.get(r.code);
      const pm = p && (p.marketCapEok != null ? p.marketCapEok : null);
      if (pm == null || !p.close || !r.close) continue;
      r.marketCapEok = Math.round((pm * r.close) / p.close);
      r.marketCapCarried = true;
      carried += 1;
    }
    if (carried) console.warn(`[screener-cache] 시총 조회 실패 ${carried}종목 — 직전 캐시 값으로 보정`);
  } catch (_) {
    /* 직전 캐시 없음 */
  }

  const payload = {
    updatedAt: new Date().toISOString(),
    asOfDate: dataAsOfDate(),
    count: results.length,
    failedCount: failed,
    stocks: results,
  };

  const outPath = path.resolve("data/kr-screener-cache.json");
  await fs.mkdir(path.dirname(outPath), { recursive: true });
  await fs.writeFile(outPath, JSON.stringify(payload), "utf8");

  const elapsedMin = ((Date.now() - startedAt) / 60000).toFixed(1);
  console.log(`[screener-cache] 완료 — ${results.length}개 저장, 실패 ${failed}개, 총 ${elapsedMin}분 → ${outPath}`);
}

main().catch((error) => {
  console.error("[screener-cache] 치명적 오류", error);
  process.exit(1);
});
