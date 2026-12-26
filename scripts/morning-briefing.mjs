#!/usr/bin/env node
/**
 * 장전 브리핑 "숫자" 데이터 수집 전용 스크립트 (push-트리거 GitHub Actions에서 실행)
 * - 미국시장 지수, 주요 종목, 섹터 ETF, 환율/원자재, crypto, (참고용) 국내 뉴스 수집
 * - AI 분석(aiAnalysis)은 여기서 생성하지 않음 — Cowork가 이후 단계에서 직접 작성해 채움
 * - data/morning-briefing.json 저장 (기존 aiAnalysis가 있으면 유지 — Cowork가 채운 분석을 덮어쓰지 않음)
 *
 * 권장: KIS_ACCESS_TOKEN, KIS_APP_KEY, KIS_APP_SECRET, NEWSAPI_KEY
 */

import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { collectTelegramMessages, telegramRowsForData } from "./telegram-channel-news.mjs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { yahooPreviousClose } = require("../lib/yahoo-prev-close.js");

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

const KIS_BASE_URL = (process.env.KIS_BASE_URL || "https://openapi.koreainvestment.com:9443").replace(/\/+$/, "");
const KIS_PRICE_PATH = "/uapi/overseas-price/v1/quotations/price";
const KIS_PRICE_TR_ID = "HHDFS00000300";
const EXCHANGE_RATE_URL = "https://open.er-api.com/v6/latest/USD";
const COINGECKO_URL =
  "https://api.coingecko.com/api/v3/simple/price?ids=bitcoin,ethereum,solana&vs_currencies=usd&include_24hr_change=true&include_market_cap=true";
const NEWSAPI_URL = "https://newsapi.org/v2/everything";
const OUTPUT_PATH = path.resolve(process.env.OUTPUT_PATH || "data/morning-briefing.json");

/** KIS 해외지수 API는 404/빈 응답 — Yahoo·CNBC로 수집 (us-market-data.js와 동일 소스) */
/** 브리핑·미증시 공통: 나스닥 종합, S&P500, 나스닥 선물(야간/장전) */
const US_INDICES = [
  { id: "nasdaq", name: "나스닥", yahoo: "^NDX", cnbc: ".NDX" },
  { id: "sp500", name: "S&P 500", yahoo: "^GSPC", cnbc: ".SPX" },
  { id: "dow", name: "다우지수", yahoo: "^DJI", cnbc: ".DJI" },
  { id: "nasdaq-futures", name: "나스닥 선물", yahoo: "NQ=F", cnbc: "@ND.1" },
  { id: "korea-etf", name: "한국 ETF(EWY)", yahoo: "EWY", cnbc: null },
];

const TOP_STOCKS = ["AAPL", "MSFT", "NVDA", "AMZN", "META", "TSLA", "GOOGL", "AMD", "PLTR", "COIN"];

const SECTOR_ETFS = [
  { symbol: "XLK", sector: "기술" },
  { symbol: "XLF", sector: "금융" },
  { symbol: "XLE", sector: "에너지" },
  { symbol: "XLV", sector: "헬스케어" },
  { symbol: "XLI", sector: "산업" },
  { symbol: "XLY", sector: "소비재" },
  { symbol: "XLP", sector: "필수소비" },
  { symbol: "XLU", sector: "유틸리티" },
  { symbol: "XLB", sector: "소재" },
  { symbol: "XLRE", sector: "부동산" },
];

const COMMODITIES = [
  { id: "wti", name: "WTI유가", symbol: "CL=F" },
  { id: "gold", name: "금", symbol: "GC=F" },
  { id: "silver", name: "은", symbol: "SI=F" },
  { id: "copper", name: "구리", symbol: "HG=F" },
  { id: "sox", name: "필라델피아반도체", symbol: "^SOX" },
];

const NEWS_RSS_FEEDS = [
  { url: "https://www.mk.co.kr/rss/30100041/", source: "매일경제 증권" },
  { url: "https://rss.hankyung.com/economy.xml", source: "한국경제" },
  { url: "https://rss.hankyung.com/stock.xml", source: "한국경제 증권" },
  { url: "https://rss.hankyung.com/finance.xml", source: "한국경제 금융" },
  { url: "https://www.mk.co.kr/rss/30000001/", source: "매일경제" },
  { url: "https://rss.yna.co.kr/economy/rss.xml", source: "연합뉴스 경제" },
  { url: "https://rss.mt.co.kr/mt_isa/", source: "머니투데이" },
  { url: "https://rss.edaily.co.kr/edaily/RSSSvc.asmx/economy_news", source: "이데일리 경제" },
  { url: "https://rss.heraldcorp.com/rss/economy.xml", source: "헤럴드경제" },
  { url: "https://www.asiae.co.kr/rss/stock.htm", source: "아시아경제 증권" },
];
const MARKET_NEWS_KEYWORDS = [
  "주식",
  "증시",
  "코스피",
  "코스닥",
  "증권",
  "종목",
  "상장",
  "ipo",
  "etf",
  "투자",
  "개미",
  "외국인",
  "기관",
  "거래소",
  "시총",
  "실적",
  "반도체",
  "배터리",
  "금융",
  "기업",
  "환율",
  "금리",
  "삼성",
  "sk",
  "현대",
  "lg",
  "네이버",
  "카카오",
];

function optionalEnv(name) {
  return String(process.env[name] || "").trim();
}

function sanitizeStr(value) {
  return value == null ? "" : String(value).trim();
}

function toNumber(value) {
  if (value == null || value === "") return null;
  const normalized = typeof value === "string" ? value.replace(/[%,$,\s]/g, "").replace(/^\+/, "") : value;
  const n = Number(normalized);
  return Number.isFinite(n) ? n : null;
}

function round2(value) {
  const n = toNumber(value);
  return n == null ? null : Math.round(n * 100) / 100;
}

function pickFirst(row, keys) {
  if (!row || typeof row !== "object") return "";
  for (const key of keys) {
    const value = row[key];
    if (value != null && String(value).trim() !== "") return value;
  }
  return "";
}

function seoulDateParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Seoul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value || "";
  return { year: get("year"), month: get("month"), day: get("day") };
}

function seoulYmd(date = new Date()) {
  const { year, month, day } = seoulDateParts(date);
  return `${year}-${month}-${day}`;
}

function compactYmd(date = new Date()) {
  return seoulYmd(date).replace(/-/g, "");
}

function addDaysKst(ymd, days) {
  const date = new Date(`${ymd}T12:00:00+09:00`);
  date.setDate(date.getDate() + days);
  return seoulYmd(date);
}

function kstIso(ymd, hhmm) {
  return `${ymd}T${hhmm}:00+09:00`;
}

function newsWindow(now = new Date()) {
  const today = seoulYmd(now);
  const yesterday = addDaysKst(today, -1);
  return {
    from: kstIso(yesterday, "15:30"),
    to: kstIso(today, "06:00"),
  };
}

function inNewsWindow(value, window) {
  if (!value) return false;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return false;
  return date >= new Date(window.from) && date <= new Date(window.to);
}

function isWithinHours(value, hours, now = new Date()) {
  if (!value) return false;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return false;
  const threshold = new Date(now);
  threshold.setHours(threshold.getHours() - hours);
  return date >= threshold;
}

function kstTimeLabel(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("ko-KR", {
    timeZone: "Asia/Seoul",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  })
    .format(date)
    .replace(/\.$/, "");
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function decodeXml(value) {
  return String(value || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

function stripHtml(value) {
  return String(value || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

async function fetchText(url, opts = {}) {
  const res = await fetch(url, {
    ...opts,
    headers: {
      "user-agent": USER_AGENT,
      accept: "*/*",
      ...(opts.headers || {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 280)}`);
  return text;
}

async function fetchJson(url, opts = {}) {
  const text = await fetchText(url, {
    ...opts,
    headers: {
      accept: "application/json",
      ...(opts.headers || {}),
    },
  });
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Invalid JSON from ${url}: ${text.slice(0, 200)}`);
  }
}

function kisAuth() {
  const token = optionalEnv("KIS_ACCESS_TOKEN");
  const appkey = optionalEnv("KIS_APP_KEY");
  const appsecret = optionalEnv("KIS_APP_SECRET");
  if (!token || !appkey || !appsecret) throw new Error("Missing KIS_ACCESS_TOKEN, KIS_APP_KEY, or KIS_APP_SECRET");
  return { token, appkey, appsecret };
}

function isKisTokenError(body) {
  const blob = `${body?.msg_cd || ""} ${body?.msg1 || ""} ${body?.message || ""}`;
  return /EGW00121|기간이 만료|기간 만료|토큰|token/i.test(blob);
}

async function kisGet(pathname, trId, params) {
  const { token, appkey, appsecret } = kisAuth();
  const url = new URL(pathname, KIS_BASE_URL);
  for (const [key, value] of Object.entries(params || {})) {
    url.searchParams.set(key, value == null ? "" : String(value));
  }
  const json = await fetchJson(url.toString(), {
    headers: {
      "content-type": "application/json; charset=utf-8",
      authorization: `Bearer ${token}`,
      appkey,
      appsecret,
      tr_id: trId,
      custtype: "P",
    },
  });
  if (isKisTokenError(json)) throw new Error("KIS_ACCESS_TOKEN expired or invalid (EGW00121)");
  if (json.rt_cd && json.rt_cd !== "0") throw new Error(`KIS rt_cd=${json.rt_cd} msg=${json.msg1 || json.msg_cd || ""}`);
  return json;
}

function outputObject(body, preferred) {
  const value = preferred ? body?.[preferred] : null;
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  for (const key of ["output", "output1", "output2", "OUTPUT"]) {
    const candidate = body?.[key];
    if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) return candidate;
    if (Array.isArray(candidate) && candidate[0] && typeof candidate[0] === "object") return candidate[0];
  }
  return {};
}

async function fetchYahooQuote(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=5d`;
  const json = await fetchJson(url);
  const result = json?.chart?.result?.[0];
  if (!result) throw new Error(`Yahoo chart empty: ${symbol}`);
  const meta = result.meta || {};
  const closes = result.indicators?.quote?.[0]?.close || [];
  const validCloses = Array.isArray(closes) ? closes.filter((n) => n != null && Number.isFinite(Number(n))) : [];
  const price = round2(meta.regularMarketPrice ?? validCloses.at(-1));
  // 전일종가: 2026-08-06에는 chartPreviousClose(range 시작 이전 종가) 버그를 "끝에서 두 번째 값"으로
  // 고쳤는데, 2026-12-24에 그 방식도 틀린 날이 나왔다 — 장 마감 직후 야후 목록의 오늘 칸이 비어 있으면
  // 끝에서 두 번째 값이 그저께 종가가 된다(나스닥100 실제 +1.22% → -0.12%로 표시). 이제는 현재가 날짜보다
  // 앞선 가장 최근 일봉을 날짜로 찾는다. 자세한 설명은 lib/yahoo-prev-close.js.
  const prev = yahooPreviousClose(result, symbol);
  const previousClose = round2(prev.previousClose);
  const changePoints = price != null && previousClose != null ? round2(price - previousClose) : null;
  const changePct = price != null && previousClose ? round2((changePoints / previousClose) * 100) : null;
  return {
    symbol,
    price,
    previousClose,
    previousCloseDate: prev.previousCloseDate,
    priceDate: prev.priceDate,
    changePoints,
    changePct,
  };
}

async function fetchCnbcIndexQuote(cnbcSymbol) {
  const url = `https://quote.cnbc.com/quote-html-webservice/quote.htm?symbols=${encodeURIComponent(cnbcSymbol)}&output=json`;
  const json = await fetchJson(url);
  const quote = Array.isArray(json?.QuickQuoteResult?.QuickQuote)
    ? json.QuickQuoteResult.QuickQuote[0]
    : json?.QuickQuoteResult?.QuickQuote;
  const price = round2(toNumber(quote?.last));
  if (!quote || price == null) throw new Error(`CNBC empty: ${cnbcSymbol}`);
  return {
    price,
    changePct: round2(toNumber(quote.change_pct)),
    changePoints: round2(toNumber(quote.change)),
  };
}

async function fetchUsIndexQuote(index) {
  try {
    const q = await fetchYahooQuote(index.yahoo);
    if (q.price != null) {
      const row = {
        id: index.id,
        name: index.name,
        symbol: index.yahoo,
        close: q.price,
        previousClose: q.previousClose,
        changePct: q.changePct,
        changePoints: q.changePoints,
      };
      // 2026-12-26: 지수는 CNBC 등락률로 한 번 더 맞춰 본다. 야후 일봉 목록에서 하루가 통째로 빠지는
      // 경우는 날짜 기준으로도 못 잡기 때문 — 0.3%p 넘게 다르면 CNBC 값(전일 대비를 직접 주는 값)을 쓴다.
      // 선물은 CNBC 쪽 세션 기준이 달라 비교하지 않는다.
      if (index.cnbc && !/=F$/i.test(index.yahoo)) {
        try {
          const c = await fetchCnbcIndexQuote(index.cnbc);
          if (c.changePct != null && row.changePct != null && Math.abs(c.changePct - row.changePct) > 0.3) {
            console.warn(
              `[morning-briefing] ${index.name} 등락률 불일치 — Yahoo ${row.changePct}% (전일 ${q.previousCloseDate || "?"}) vs CNBC ${c.changePct}% → CNBC 값 사용`
            );
            row.changePct = c.changePct;
            if (c.changePoints != null) {
              row.changePoints = c.changePoints;
              row.previousClose = round2(row.close - c.changePoints);
            }
          }
        } catch (error) {
          console.warn(
            `[morning-briefing] CNBC ${index.cnbc} 교차확인 실패(야후 값 유지): ${error instanceof Error ? error.message : error}`
          );
        }
      }
      return row;
    }
  } catch (error) {
    console.warn(
      `[morning-briefing] Yahoo ${index.yahoo} failed: ${error instanceof Error ? error.message : error}`
    );
  }
  if (!index.cnbc) throw new Error(`No quote source for ${index.id}`);
  const c = await fetchCnbcIndexQuote(index.cnbc);
  return {
    id: index.id,
    name: index.name,
    symbol: index.cnbc,
    close: c.price,
    previousClose: null,
    changePct: c.changePct,
    changePoints: c.changePoints,
  };
}

async function fetchUsMarket() {
  const indices = [];
  for (const index of US_INDICES) {
    try {
      indices.push(await fetchUsIndexQuote(index));
    } catch (error) {
      console.warn(
        `[morning-briefing] ${index.name} index failed: ${error instanceof Error ? error.message : error}`
      );
    }
    await delay(250);
  }
  if (!indices.length) throw new Error("No US index quotes available");
  return { indices };
}

async function fetchKisStock(symbol) {
  const body = await kisGet(KIS_PRICE_PATH, KIS_PRICE_TR_ID, {
    AUTH: "",
    EXCD: "NAS",
    SYMB: symbol,
  });
  const out = outputObject(body);
  const price = round2(pickFirst(out, ["last", "LAST", "ovrs_nmix_prpr", "OVRS_NMIX_PRPR"]));
  const base = round2(pickFirst(out, ["base", "BASE"]));
  const rawRate = round2(pickFirst(out, ["rate", "RATE", "prdy_ctrt", "PRDY_CTRT"]));
  const rawDiff = round2(pickFirst(out, ["diff", "DIFF", "prdy_vrss", "PRDY_VRSS"]));
  // 2026-12-26: KIS의 diff(전일 대비)는 부호 없는 크기로 온다 — 부호는 sign 칸(1상한 2상승 3보합
  // 4하한 5하락)에 따로 있다. 예전엔 diff를 그대로 써서 12/23 엔비디아가 -3.4%인데 +4.81로 찍혔다.
  const sign = String(pickFirst(out, ["sign", "SIGN"]) ?? "").trim();
  let direction = null;
  if (sign === "4" || sign === "5") direction = -1;
  else if (sign === "1" || sign === "2") direction = 1;
  else if (sign === "3") direction = 0;
  else if (rawRate != null) direction = rawRate < 0 ? -1 : rawRate > 0 ? 1 : 0;
  const changePoints = rawDiff != null && direction != null ? round2(Math.abs(rawDiff) * direction) : null;
  const changePct = rawRate != null && direction != null ? round2(Math.abs(rawRate) * direction) : rawRate;
  return { symbol, price, base, changePct, changePoints };
}

// 2026-12-26: 종목 현재가는 야후의 정규장 가격을 쓴다. 브리핑 수집 시각(08:00 KST 전후 = 뉴욕 장 마감
// 직후)에 KIS last는 시간외 가격이라 정규장 종가와 달랐다(12/22 엔비디아 실제 -4.6%인데 -3.4%로 표시).
// 전일 종가는 KIS base(관측상 정확)를 우선 쓰고, 없으면 야후 값을 쓴다.
async function fetchTopStocks() {
  const rows = [];
  for (const symbol of TOP_STOCKS) {
    let kis = null;
    let yq = null;
    try {
      kis = await fetchKisStock(symbol);
    } catch (error) {
      console.warn(`[morning-briefing] KIS ${symbol} failed: ${error instanceof Error ? error.message : error}`);
    }
    try {
      yq = await fetchYahooQuote(symbol);
    } catch (error) {
      console.warn(`[morning-briefing] Yahoo ${symbol} failed: ${error instanceof Error ? error.message : error}`);
    }

    const price = yq?.price ?? null;
    let previousClose = kis?.base ?? null;
    if (previousClose != null && yq?.previousClose != null) {
      const gapPct = Math.abs(previousClose - yq.previousClose) / yq.previousClose * 100;
      if (gapPct > 1) {
        console.warn(
          `[morning-briefing] ${symbol} 전일종가 불일치 — KIS ${previousClose} vs Yahoo ${yq.previousClose} (${yq.previousCloseDate || "?"}) → KIS 값 사용`
        );
      }
    }
    if (previousClose == null) previousClose = yq?.previousClose ?? null;

    if (price != null && previousClose) {
      const changePoints = round2(price - previousClose);
      rows.push({ symbol, price, changePct: round2((changePoints / previousClose) * 100), changePoints });
    } else if (kis?.price != null) {
      console.warn(`[morning-briefing] ${symbol}: 야후 정규장 가격이 없어 KIS 값(시간외일 수 있음)으로 대체`);
      rows.push({ symbol, price: kis.price, changePct: kis.changePct, changePoints: kis.changePoints });
    } else if (yq) {
      rows.push({ symbol, price: yq.price, changePct: yq.changePct, changePoints: yq.changePoints });
    } else {
      console.warn(`[morning-briefing] ${symbol}: KIS·야후 모두 실패 — 이 종목은 건너뜀`);
    }
    await delay(250);
  }
  return rows;
}

async function fetchSectors() {
  const rows = [];
  for (const etf of SECTOR_ETFS) {
    const q = await fetchYahooQuote(etf.symbol);
    rows.push({
      symbol: etf.symbol,
      sector: etf.sector,
      name: `${etf.sector} (${etf.symbol})`,
      price: q.price,
      changePct: q.changePct,
    });
    await delay(250);
  }
  return rows;
}

async function fetchForex() {
  const json = await fetchJson(EXCHANGE_RATE_URL);
  const rates = json?.rates || {};
  const usdKrw = round2(rates.KRW);
  const usdJpy = round2(rates.JPY);
  const usdCny = round2(rates.CNY);
  const eurUsd = rates.EUR ? round2(1 / rates.EUR) : null;
  return {
    rates: {
      "USD/KRW": usdKrw,
      "USD/JPY": usdJpy,
      "USD/CNY": usdCny,
      "EUR/USD": eurUsd,
    },
    base: "USD",
    updatedAt: sanitizeStr(json?.time_last_update_utc || ""),
  };
}

async function fetchCommodities() {
  const rows = [];
  for (const item of COMMODITIES) {
    const q = await fetchYahooQuote(item.symbol);
    rows.push({
      id: item.id,
      name: item.name,
      symbol: item.symbol,
      price: q.price,
      changePct: q.changePct,
      changePoints: q.changePoints,
    });
    await delay(250);
  }
  return rows;
}

async function fetchForexAndCommodities() {
  const [forex, commodities] = await Promise.all([fetchForex(), fetchCommodities()]);
  return { ...forex, commodities };
}

async function fetchCrypto() {
  const json = await fetchJson(COINGECKO_URL);
  const map = {
    bitcoin: "BTC",
    ethereum: "ETH",
    solana: "SOL",
  };
  const assets = Object.entries(map).map(([id, symbol]) => ({
    id,
    symbol,
    priceUsd: round2(json?.[id]?.usd),
    changePct24h: round2(json?.[id]?.usd_24h_change),
    marketCapUsd: round2(json?.[id]?.usd_market_cap),
  }));
  return { assets };
}

function normalizeNewsApi(data, window, { strictWindow = true } = {}) {
  const rows = Array.isArray(data?.articles) ? data.articles : [];
  return rows
    .map((row) => ({
      title: sanitizeStr(row.title),
      url: sanitizeStr(row.url),
      source: sanitizeStr(row.source?.name || "NewsAPI"),
      publishedAt: sanitizeStr(row.publishedAt),
      summary: stripHtml(row.description || row.content || ""),
    }))
    .filter((row) => row.title && row.url && (!strictWindow || inNewsWindow(row.publishedAt, window)));
}

function normalizeRss(xml, source, window, { strictWindow = true } = {}) {
  const items = String(xml || "").match(/<item>[\s\S]*?<\/item>/g) || [];
  return items
    .map((item) => {
      const title = decodeXml((item.match(/<title>([\s\S]*?)<\/title>/) || [])[1]);
      const url = decodeXml((item.match(/<link>([\s\S]*?)<\/link>/) || [])[1]);
      const publishedAt = decodeXml((item.match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1]);
      const summary = stripHtml(decodeXml((item.match(/<description>([\s\S]*?)<\/description>/) || [])[1]));
      return { title, url, source, publishedAt: publishedAt ? new Date(publishedAt).toISOString() : "", summary };
    })
    .filter((row) => row.title && row.url && row.publishedAt && (!strictWindow || inNewsWindow(row.publishedAt, window)));
}

async function fetchNewsApi(window) {
  const apiKey = optionalEnv("NEWSAPI_KEY");
  if (!apiKey) return [];
  const url = new URL(NEWSAPI_URL);
  url.searchParams.set("q", "주식 코스피 코스닥 증시");
  url.searchParams.set("language", "ko");
  url.searchParams.set("sortBy", "publishedAt");
  url.searchParams.set("pageSize", "20");
  url.searchParams.set("from", window.from);
  url.searchParams.set("to", window.to);
  url.searchParams.set("apiKey", apiKey);
  const json = await fetchJson(url);
  return normalizeNewsApi(json, window);
}

async function fetchRssNews(window) {
  const rows = [];
  for (const feed of NEWS_RSS_FEEDS) {
    try {
      const xml = await fetchText(feed.url, { headers: { accept: "application/rss+xml, application/xml, text/xml" } });
      const strictRows = normalizeRss(xml, feed.source, window);
      const fallbackRows = strictRows.length ? [] : normalizeRss(xml, feed.source, window, { strictWindow: false });
      const feedRows = strictRows.length ? strictRows : fallbackRows.filter((row) => isWithinHours(row.publishedAt, 72));
      console.log(`[morning-briefing] ${feed.source} RSS ${feedRows.length}건`);
      rows.push(...feedRows.slice(0, 20));
    } catch (error) {
      console.warn(`[morning-briefing] ${feed.source} RSS failed: ${error instanceof Error ? error.message : error}`);
    }
  }
  return rows;
}

function dedupeNews(rows) {
  const seen = new Set();
  return rows
    .filter((row) => row.title && row.url)
    .sort((a, b) => new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime())
    .filter((row) => {
      const key = row.title.replace(/\s+/g, " ").trim();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

function isMarketNews(row) {
  const text = `${row.title || ""} ${row.url || ""}`.toLowerCase();
  return MARKET_NEWS_KEYWORDS.some((keyword) => text.includes(keyword.toLowerCase()));
}

async function fetchDomesticNews() {
  const telegramMessages = await collectTelegramMessages({ hours: 3, channelLimit: 60 });
  const telegramRows = telegramRowsForData(telegramMessages, 20);
  if (telegramRows.length) return telegramRows;
  const window = newsWindow();
  const rows = [];
  try {
    const newsApiRows = await fetchNewsApi(window);
    rows.push(...newsApiRows);
  } catch (error) {
    console.warn(`[morning-briefing] NewsAPI failed: ${error instanceof Error ? error.message : error}`);
  }
  rows.push(...(await fetchRssNews(window)));
  const unique = dedupeNews(rows);
  const marketNews = unique.filter(isMarketNews);
  const fill = unique.filter((row) => !marketNews.includes(row));
  return [...marketNews, ...fill].slice(0, 20);
}

async function safeCollect(label, fallback, fn, errors) {
  try {
    return await fn();
  } catch (error) {
    const message = `${label}: ${error instanceof Error ? error.message : error}`;
    console.error("[morning-briefing]", message);
    errors.push(message);
    return fallback;
  }
}

const EMPTY_AI_ANALYSIS = {
  keyIssues: [],
  domesticImpact: "",
  watchSectors: [],
  marketComments: {},
  summary: "",
  globalMarketTable: [],
  usMarketPositives: [],
  usMarketNegatives: [],
  domesticCheckTable: [],
  forexCommodityTable: [],
  usNewsTable: [],
  krNewsTable: [],
  todayOutlook: { scenario: "", checkpoints: [] },
  sectorStrategyTable: [],
  todayStrategy: { indexStrategy: "", tradingPrinciples: [] },
  portfolioTable: [],
  watchlist: [],
  riskTable: [],
  conclusion: "",
};

function isAiAnalysisEmpty(ai) {
  if (!ai || typeof ai !== "object") return true;
  if (ai.summary?.trim()) return false;
  if (ai.domesticImpact?.trim()) return false;
  if (ai.conclusion?.trim()) return false;
  const arrays = [
    ai.keyIssues,
    ai.watchSectors,
    ai.globalMarketTable,
    ai.usMarketPositives,
    ai.usMarketNegatives,
    ai.domesticCheckTable,
    ai.forexCommodityTable,
    ai.usNewsTable,
    ai.krNewsTable,
    ai.sectorStrategyTable,
    ai.portfolioTable,
    ai.watchlist,
    ai.riskTable,
    ai.todayStrategy?.tradingPrinciples,
    ai.todayOutlook?.checkpoints,
  ];
  return !arrays.some((arr) => Array.isArray(arr) && arr.length > 0);
}

async function loadExistingBriefing() {
  try {
    const raw = await fs.readFile(OUTPUT_PATH, "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

// 2026-08-06 추가: chartPreviousClose가 range 시작 이전(최대 5~6거래일 전) 종가를 반환해서
// 등락률이 며칠치 누적 변동으로 부풀려지는 버그가 있었다(EWY 실제 -1.17%인데 +17.29%로 표시
// 됐던 사례). previousClose 계산 로직 자체를 고쳤지만, 앞으로 Yahoo API 응답 형식이 바뀌거나
// 비슷한 종류의 버그가 재발했을 때 조용히 잘못된 숫자가 그대로 발행되는 걸 막기 위한 마지막
// 방어선 — 하루 등락률이 비정상적으로 큰 값이면 콘솔에 크게 경고하고 errors 배열에도 남겨서
// 화면/로그에서 바로 눈에 띄게 한다(값 자체를 지우거나 막지는 않는다 — 실제로 극단적인
// 장이 설 수도 있으니 최종 판단은 사람이 하도록).
const SANITY_THRESHOLDS = { index: 15, sector: 15, commodity: 20, stock: 50 };
function sanityCheckChangePct(rows, kind, getLabel, errors) {
  const threshold = SANITY_THRESHOLDS[kind];
  for (const row of rows || []) {
    const pct = Number(row?.changePct);
    if (!Number.isFinite(pct) || Math.abs(pct) <= threshold) continue;
    const label = getLabel(row);
    const message = `⚠️ 등락률 이상치: ${label} ${pct}% (임계값 ±${threshold}% 초과) — 데이터 소스/전일종가 계산 확인 필요`;
    console.warn("[morning-briefing]", message);
    errors.push(message);
  }
}

const PUBLISH_STAMP_PATH = path.resolve("generated/morning-briefing/last-published-date.txt");
async function readPublishStamp() {
  try { return (await fs.readFile(PUBLISH_STAMP_PATH, "utf8")).trim(); } catch { return ""; }
}

async function main() {
  const errors = [];
  const today = seoulYmd();
  const updatedAt = kstIso(today, "06:00");

  // 2026-09-24: 오늘 AI 분석이 이미 발행됐으면 수치를 더 이상 덮어쓰지 않는다.
  // 9/24 실측 — 08:14 분석 작성 시점엔 EWY -3.62%·WTI -2.49%였는데, 08:21·09:57 재수집이
  // EWY -1.86%·WTI -3.18%로 덮어써서 화면의 숫자와 분석 문장이 서로 다른 말을 했다.
  // 아침 브리핑은 "장 열기 전 스냅샷"이므로 분석과 같은 시점의 숫자로 고정하는 게 맞다.
  // 강제로 다시 받으려면 BRIEFING_FORCE_REFRESH=1.
  const stamp = await readPublishStamp();
  const existingEarly = await loadExistingBriefing();
  if (
    process.env.BRIEFING_FORCE_REFRESH !== "1" &&
    stamp === today &&
    existingEarly && String(existingEarly.updatedAt || "").slice(0, 10) === today &&
    !isAiAnalysisEmpty(existingEarly.aiAnalysis)
  ) {
    console.log("[morning-briefing] 오늘 AI 분석이 이미 발행됨 — 분석 시점의 수치로 고정하고 재수집하지 않습니다");
    return;
  }

  const usMarket = await safeCollect("usMarket", { indices: [] }, fetchUsMarket, errors);
  const topStocks = await safeCollect("topStocks", [], fetchTopStocks, errors);
  const sectors = await safeCollect("sectors", [], fetchSectors, errors);
  const forex = await safeCollect("forex", { rates: {}, commodities: [] }, fetchForexAndCommodities, errors);
  const crypto = await safeCollect("crypto", { assets: [] }, fetchCrypto, errors);
  const news = await safeCollect("news", [], fetchDomesticNews, errors);

  // aiAnalysis는 Cowork가 별도 커밋으로 채움. 숫자 데이터만 갱신할 때 **오늘 쓴** 분석은 지우지 않는다.
  // 2026-09-24: 예전엔 어제 분석도 그대로 남겨서, Cowork가 실패한 날엔 어제 문장이 오늘 숫자 옆에
  // 붙어 나갔다. 발행 기록(stamp)이 오늘이 아니면 분석은 비운다(화면은 분석 없이 수치만 보여준다).
  const existing = existingEarly;
  const aiIsToday = stamp === today;
  const preservedAi =
    aiIsToday && existing?.aiAnalysis && !isAiAnalysisEmpty(existing.aiAnalysis)
      ? existing.aiAnalysis
      : EMPTY_AI_ANALYSIS;
  if (preservedAi !== EMPTY_AI_ANALYSIS) {
    console.log("[morning-briefing] preserving today's aiAnalysis");
  } else if (existing?.aiAnalysis && !isAiAnalysisEmpty(existing.aiAnalysis)) {
    console.log(`[morning-briefing] 지난 분석(발행일 ${stamp || "없음"})은 오늘 수치와 섞이지 않게 비웁니다`);
  }

  sanityCheckChangePct(usMarket.indices, "index", (r) => r.name || r.id, errors);
  sanityCheckChangePct(sectors, "sector", (r) => r.name || r.symbol, errors);
  sanityCheckChangePct(forex.commodities, "commodity", (r) => r.name || r.symbol, errors);
  sanityCheckChangePct(topStocks, "stock", (r) => r.symbol, errors);

  const partial = {
    updatedAt,
    usMarket,
    topStocks,
    sectors,
    forex,
    crypto,
    news,
    aiAnalysis: preservedAi,
    errors,
  };

  await fs.mkdir(path.dirname(OUTPUT_PATH), { recursive: true });
  await fs.writeFile(OUTPUT_PATH, `${JSON.stringify(partial, null, 2)}\n`, "utf8");
  console.log("[morning-briefing] wrote", OUTPUT_PATH, {
    news: news.length,
    errors: errors.length,
  });
}

main().catch((error) => {
  console.error("[morning-briefing] fatal", error);
  process.exit(1);
});
