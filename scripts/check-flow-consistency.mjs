/**
 * 수급 숫자 일관성 검사 — 2026-12-10 신설. 의존성 없음(클라우드 예약작업의 sparse clone에서 그대로 실행).
 *
 * 사이트의 수급 숫자는 data/daily-market.json의 investor_trend(= KIS 집계, scripts/sync-investor-flow.mjs) 하나뿐이다.
 * 마감시황 본문과 장전 브리핑이 그 숫자를 그대로 옮겨 썼는지 발행 전에 확인한다.
 *
 *   node scripts/check-flow-consistency.mjs closing 2026-12-09
 *     → 그날 analysis·supplyComment 속 "외국인/기관/개인 ...억" 금액이 investor_trend와 같은지
 *   node scripts/check-flow-consistency.mjs briefing
 *     → data/morning-briefing.json aiAnalysis에 적힌 전 거래일 코스피 수급 금액이 investor_trend와 같은지
 *
 * 틀리면 exit 1과 함께 "이렇게 고쳐라" 목록을 출력한다. 수급 언급이 아예 없으면 통과(쓰지 않는 건 허용).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseFlowEok, fmtAbsEok, FLOW_KEYS } from "./investor-flow-format.mjs";

const [mode, dateArg] = process.argv.slice(2);
// 저장소 위치 기준으로 읽는다 — 예약작업이 cd 없이 `node /tmp/xxx/scripts/check-flow-consistency.mjs`로 부를 수 있게
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dm = JSON.parse(fs.readFileSync(path.join(ROOT, "data/daily-market.json"), "utf8"));

// "외국인 -1조1,159억" "외국인은 9,218억원 순매도" 같은 표현에서 (주체, 금액) 뽑기
const RX = /(외국인|기관|개인)(?:은|이|도|과|와|만|들)?\s*((?:[가-힣]{0,8}\s*)?)([+-]?\s*\d[\d,]*\s*조\s*(?:\d[\d,]*\s*억)?|[+-]?\s*\d[\d,]*\s*억)(달러)?/g;
// 당일 시장 전체 순매수가 아닌 다른 지표(누적·선물·주간·월간·종목별·달러 표시)는 검사하지 않는다
const OTHER_METRIC = /누적|선물|주간|이번\s*주|이달|지난달|연간|올해|한\s*달|종목|ETF|채권|달러/;

function mentions(text) {
  const out = [];
  for (const m of String(text || "").matchAll(RX)) {
    if (m[4] || OTHER_METRIC.test(m[2])) continue;
    const v = parseFlowEok(m[3]);
    if (v != null) out.push({ who: m[1], abs: Math.abs(v), raw: m[0] });
  }
  return out;
}

// "1조원 넘게 팔았다" "6천억원대를 받아냈다" 같은 어림수 — 공식 값이 바뀌면 혼자 틀린 문장이 되므로 금지
const APPROX = /(외국인|기관|개인)([^.\n]{0,40}?)(\d[\d,]*\s*(?:조|천억)\s*원?\s*(?:넘게|가까이|이상|안팎|대|가량|규모|에\s*육박))/g;
function approxMentions(text, where) {
  const out = [];
  for (const m of String(text || "").matchAll(APPROX)) {
    if (OTHER_METRIC.test(m[2])) continue;
    out.push(`${where}: 어림수 "${(m[1] + m[2] + m[3]).trim()}" — 정확한 공식 값으로 쓰거나 금액을 빼세요`);
  }
  return out;
}

function expectedAbs(trend, market) {
  const t = trend && trend[market];
  if (!t) return null;
  const o = {};
  for (const [k, nm] of FLOW_KEYS) {
    const v = parseFlowEok(t[k]);
    if (v != null) o[nm] = Math.abs(v);
  }
  return o;
}

function check(text, allowed, where) {
  // allowed: 주체 → 허용 금액 집합 (코스피·코스닥 둘 다 허용; 문장에서 시장 구분이 어렵기 때문)
  const bad = [];
  for (const m of mentions(text)) {
    const ok = allowed[m.who];
    if (!ok || !ok.size) continue;
    // 1억 단위 반올림 차이는 허용, 시장 전체 규모(500억 미만)는 종목 수급일 수 있어 건너뜀
    if (m.abs < 500) continue;
    const hit = [...ok].some((a) => Math.abs(a - m.abs) <= 1);
    if (!hit) bad.push(`${where}: "${m.raw.trim()}" ← 공식 값 ${[...ok].map(fmtAbsEok).join(" 또는 ")}`);
  }
  return bad;
}

function allowedFrom(trend) {
  const allowed = { 외국인: new Set(), 기관: new Set(), 개인: new Set() };
  for (const mk of ["kospi", "kosdaq"]) {
    const e = expectedAbs(trend, mk);
    if (!e) continue;
    for (const [nm, v] of Object.entries(e)) allowed[nm].add(v);
  }
  return allowed;
}

function prevDayWithTrend(beforeYmd) {
  const keys = Object.keys(dm.days || {}).filter((d) => d < beforeYmd).sort();
  for (let i = keys.length - 1; i >= 0; i--) {
    if (dm.days[keys[i]].investor_trend) return keys[i];
  }
  return null;
}

let problems = [];
if (mode === "closing") {
  const ymd = dateArg;
  const day = dm.days[ymd];
  if (!day) { console.error(`${ymd} 항목 없음`); process.exit(1); }
  if (!day.investor_trend) { console.log(`${ymd}: investor_trend 없음 — 검사 생략`); process.exit(0); }
  const allowed = allowedFrom(day.investor_trend);
  problems = problems.concat(check(day.analysis, allowed, "analysis"));
  problems = problems.concat(check(day.supplyComment, allowed, "supplyComment"));
  problems = problems.concat(approxMentions(day.analysis, "analysis"), approxMentions(day.supplyComment, "supplyComment"));
} else if (mode === "briefing") {
  const mb = JSON.parse(fs.readFileSync(path.join(ROOT, "data/morning-briefing.json"), "utf8"));
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" }).format(new Date());
  const prev = dateArg || prevDayWithTrend(today);
  if (!prev) { console.log("전 거래일 investor_trend 없음 — 검사 생략"); process.exit(0); }
  const allowed = allowedFrom(dm.days[prev].investor_trend);
  const text = JSON.stringify(mb.aiAnalysis || {});
  problems = check(text, allowed, `aiAnalysis(기준일 ${prev})`).concat(approxMentions(text, "aiAnalysis"));
  if (!problems.length) console.log(`기준일 ${prev} 수급: ${JSON.stringify(dm.days[prev].investor_trend)}`);
} else {
  console.error("사용: check-flow-consistency.mjs closing <YYYY-MM-DD> | briefing [기준일]");
  process.exit(2);
}

if (problems.length) {
  console.error("수급 숫자 불일치 — data/daily-market.json investor_trend 값으로 고친 뒤 다시 검사하세요:");
  for (const p of problems) console.error("  - " + p);
  process.exit(1);
}
console.log("수급 숫자 일치 ✓");
