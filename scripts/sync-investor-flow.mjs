/**
 * 투자자별 수급(코스피·코스닥 외국인/기관/개인)을 KIS에서 받아 data/daily-market.json에 넣는다 — 2026-12-10 신설.
 *
 * 왜: 같은 날 수급을 마감시황(기사 인용 -1조1,159억)과 다음 날 장전 브리핑(다른 기사 -9,218억)이 다르게 적었다.
 *     이제 사이트의 수급 숫자는 이 스크립트가 만든 값 하나뿐이다.
 *     - 평일 장 마감 후(daily-market-sync.yml, 16:00 전후): --status=provisional → "잠정"
 *     - 다음 날 아침(morning-briefing.yml, 07:55): --prev --status=final → 전 거래일 값을 다시 받아 "확정"
 *       값이 바뀌었으면 그날 마감시황 본문(analysis)·supplyComment 속 옛 표기도 새 표기로 바꾼다
 *       (예약작업이 investor_trend 문자열을 그대로 옮겨 쓰도록 강제했기 때문에 문자열 치환이 정확하다).
 *
 * 사용:
 *   node --env-file=.env scripts/sync-investor-flow.mjs                     # 오늘, 잠정
 *   node --env-file=.env scripts/sync-investor-flow.mjs --prev --status=final # 전 거래일, 확정
 *   node --env-file=.env scripts/sync-investor-flow.mjs --date=2026-12-09 --status=final
 *   --dry-run 이면 파일을 쓰지 않고 결과만 출력
 *
 * 실패해도 exit 0 — 수급 하나 때문에 시세 동기화·브리핑 수집 전체를 실패로 만들지 않는다(로그에 경고만).
 */
import fs from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import { requestInvestorFlowDay } from "./daily-market-kis-extra.mjs";
import { trendFromFlow, fmtFlowEok, FLOW_KEYS } from "./investor-flow-format.mjs";

const require = createRequire(import.meta.url);
const KRX = require("../lib/krx-calendar.js");

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, "").split("=");
    return [k, v ?? true];
  })
);

const DATA = path.resolve("data/daily-market.json");

function resolveDate() {
  if (typeof args.date === "string") return args.date;
  const today = KRX.seoulYmd();
  return args.prev ? KRX.prevTradingDay(today) : today;
}

async function fetchFlow(ctx, ymd) {
  const out = {};
  for (const [mk, code, label] of [["kospi", "0001", "코스피"], ["kosdaq", "1001", "코스닥"]]) {
    try {
      const r = await requestInvestorFlowDay({ ...ctx, ymd, marketCode: code, marketLabel: label });
      const e = { foreign: r.foreign, institution: r.institution, individual: r.retail };
      if (Object.values(e).some((v) => v != null)) out[mk] = e;
    } catch (err) {
      console.warn(`::warning::[수급] ${label} ${ymd} 실패: ${err.message}`);
    }
  }
  return out;
}

function replaceAllStrings(text, pairs) {
  let s = String(text || "");
  let n = 0;
  for (const [from, to] of pairs) {
    if (!from || from === to) continue;
    const parts = s.split(from);
    n += parts.length - 1;
    s = parts.join(to);
  }
  return { text: s, count: n };
}

async function main() {
  const ymd = resolveDate();
  const status = args.status === "final" ? "final" : "provisional";
  if (!KRX.isTradingDay(ymd)) {
    console.log(`[수급] ${ymd}는 휴장일 — 건너뜀`);
    return;
  }
  const ctx = {
    baseUrl: (process.env.KIS_BASE_URL || "https://openapi.koreainvestment.com:9443").replace(/\/+$/, ""),
    token: process.env.KIS_ACCESS_TOKEN,
    appKey: process.env.KIS_APP_KEY,
    appSecret: process.env.KIS_APP_SECRET,
  };
  if (!ctx.token || !ctx.appKey || !ctx.appSecret) {
    console.warn("::warning::[수급] KIS 환경변수 없음 — 건너뜀");
    return;
  }

  const doc = JSON.parse(await fs.readFile(DATA, "utf8"));
  const day = doc.days && doc.days[ymd];
  if (!day) {
    console.warn(`::warning::[수급] daily-market.json에 ${ymd} 항목이 없음 — 건너뜀`);
    return;
  }

  const flow = await fetchFlow(ctx, ymd);
  if (!flow.kospi) {
    console.warn(`::warning::[수급] ${ymd} 코스피 수급을 못 받음 — 기존 값 유지`);
    return;
  }

  const newTrend = trendFromFlow(flow);
  const oldTrend = day.investor_trend || {};

  // 바뀐 표기 쌍 (옛 표기 → 새 표기). 괄호 라벨 없는 형태도 같이 바꾼다.
  const pairs = [];
  for (const mk of ["kospi", "kosdaq"]) {
    for (const [k] of FLOW_KEYS) {
      const a = oldTrend[mk] && oldTrend[mk][k];
      const b = newTrend[mk] && newTrend[mk][k];
      if (a && b && a !== b) {
        pairs.push([a, b]);
        pairs.push([a.replace(/\(.*\)$/, ""), b.replace(/\(.*\)$/, "")]);
      }
    }
  }

  const meta = {
    source: "KIS",
    status,
    fetchedAt: new Date().toISOString(),
  };

  console.log(`[수급] ${ymd} (${status})`);
  for (const mk of ["kospi", "kosdaq"]) {
    if (!flow[mk]) continue;
    const line = FLOW_KEYS.map(([k, nm]) => `${nm} ${fmtFlowEok(flow[mk][k]) ?? "-"}`).join(" / ");
    console.log(`  ${mk}: ${line}`);
  }
  if (pairs.length) console.log(`  표기 변경 ${pairs.length / 2}건:`, pairs.filter((_, i) => i % 2 === 0).map(([a, b]) => `${a} → ${b}`).join(", "));

  if (args["dry-run"]) return;

  day.investorFlow = { ...flow, unit: "억원" };
  day.investorFlowMeta = meta;
  day.investor_trend = { ...oldTrend, ...newTrend };

  let replaced = 0;
  if (pairs.length) {
    for (const key of ["analysis", "supplyComment"]) {
      if (typeof day[key] === "string") {
        const r = replaceAllStrings(day[key], pairs);
        day[key] = r.text;
        replaced += r.count;
      }
    }
    if (replaced) console.log(`  본문 표기 ${replaced}곳 갱신`);
  }

  // daily-market.json은 한 줄(압축) 형식으로 저장돼 있다 — 형식을 바꾸면 6MB 전체가 diff로 잡힌다
  await fs.writeFile(DATA, JSON.stringify(doc), "utf8");

  // 이미 발행된 장전 브리핑(오늘자)이 같은 날 잠정 수급을 인용했다면 그 표기도 같이 바꾼다
  // (오늘자 브리핑이 이미 발행됐을 때만 = data/briefing/<오늘>.json이 있을 때만. 아니면 aiAnalysis는 어제 것이다)
  const todayArchive = path.resolve(`data/briefing/${KRX.seoulYmd()}.json`);
  const briefingPublishedToday = await fs.access(todayArchive).then(() => true, () => false);
  if (pairs.length && briefingPublishedToday) {
    const today = KRX.seoulYmd();
    for (const f of ["data/morning-briefing.json", `data/briefing/${today}.json`]) {
      try {
        const raw = await fs.readFile(path.resolve(f), "utf8");
        const mb = JSON.parse(raw);
        if (!mb.aiAnalysis) continue;
        const r = replaceAllStrings(JSON.stringify(mb.aiAnalysis), pairs.map(([a, b]) => [JSON.stringify(a).slice(1, -1), JSON.stringify(b).slice(1, -1)]));
        if (r.count) {
          mb.aiAnalysis = JSON.parse(r.text);
          await fs.writeFile(path.resolve(f), `${JSON.stringify(mb, null, 2)}\n`, "utf8");
          console.log(`  ${f} 브리핑 표기 ${r.count}곳 갱신`);
        }
      } catch {
        /* 파일이 없으면 넘어간다 */
      }
    }
  }

  // 일자별 파일도 있으면 같은 값으로
  const perDay = path.resolve("data/daily", `${ymd}.json`);
  try {
    const pd = JSON.parse(await fs.readFile(perDay, "utf8"));
    const target = pd.days && pd.days[ymd] ? pd.days[ymd] : pd;
    target.investorFlow = day.investorFlow;
    target.investorFlowMeta = meta;
    target.investor_trend = day.investor_trend;
    if (replaced) {
      if (typeof day.analysis === "string") target.analysis = day.analysis;
      if (typeof day.supplyComment === "string") target.supplyComment = day.supplyComment;
    }
    await fs.writeFile(perDay, `${JSON.stringify(pd, null, 2)}\n`, "utf8");
  } catch {
    /* 일자별 파일이 없으면 넘어간다 */
  }
}

main().catch((e) => {
  console.warn(`::warning::[수급] 예외 — ${e.message}`);
});
