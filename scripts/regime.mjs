/**
 * 코스피 국면 판단 기록·채점 — 2026-12-15 신설 (콘텐츠 개편안 ③ "아침에 판단하고 저녁에 채점").
 *
 * 세 갈래를 나란히 쌓는다. 결과를 본 뒤 고칠 수 없도록 판단은 장 시작 전에 기록한다.
 *   규칙 — 전 거래일 코스피 종가가 120일 이동평균 위면 비중 100%, 아래면 0%(현금). 36년 검증한 뼈대.
 *   AI   — 08:00 장전 브리핑 예약작업이 밤사이 사건을 보고 내린 판단(방향·범위·확신도·비중 -2~+1).
 *   합산 — (규칙 비중 + AI 비중) / 2. AI 판단이 없는 날은 규칙 비중을 그대로 쓴다.
 *
 * 채점 기준(정직하게, 고칠 수 없게):
 *   - 방향·범위: 전 거래일 종가 대비 오늘 종가 등락률. ±0.3% 안이면 "보합".
 *   - 갈래별 수익: 판단을 보고 움직일 수 있는 가장 이른 때가 시가라서 "시가 → 종가" 등락률 × 비중.
 *     비교 대상은 같은 기준의 코스피(시가→종가)이고, 참고로 코스피 종가→종가도 함께 적는다.
 *   - AI 판단이 09:00 이후에 기록되면 late 로 표시하고 채점에서 뺀다.
 *
 * 사용:
 *   node scripts/regime.mjs rule  [--date=YYYY-MM-DD]          # 규칙 판단 기록(전 거래일까지의 종가만 사용)
 *   node scripts/regime.mjs ai    <YYYY-MM-DD> <판단.json>      # AI 판단 검증 후 기록(장전 브리핑 예약작업)
 *   node scripts/regime.mjs score [--date=YYYY-MM-DD] [--force] # 채점(오늘이면 15:35 이후만) + log.json 재생성
 *   node scripts/regime.mjs show  [YYYY-MM-DD]                  # 기록 확인
 * 파일: data/regime/days/<날짜>.json (하루치), data/regime-log.json (화면용 누적 — /api/repo-data 가 data/ 바로 아래 파일만 허용해서 여기 둔다)
 * 실패해도 exit 0 (경고만) — 다른 발행 작업을 막지 않는다. 단 ai 명령의 형식 오류는 exit 1(예약작업이 고쳐서 다시 실행).
 */
import fs from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const KRX = require("../lib/krx-calendar.js");
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIR = path.join(ROOT, "data", "regime");
const DAYS = path.join(DIR, "days");

const MA_N = 120;
const FLAT_BAND = 0.3; // ±0.3% 안은 보합
const AI_EXPOSURE = { "1": 1.0, "0": 0.6, "-1": 0.3, "-2": 0.0 };
const DIRS = ["상승", "보합", "하락"];
const CONFS = ["낮음", "보통", "높음"];

const args = process.argv.slice(2);
const cmd = args[0];
const opt = (k) => {
  const a = args.find((x) => x.startsWith(`--${k}=`));
  return a ? a.split("=")[1] : null;
};
const flag = (k) => args.includes(`--${k}`);

function nowKst() {
  const d = new Date(Date.now() + 9 * 3600e3);
  return { ymd: d.toISOString().slice(0, 10), hm: d.getUTCHours() * 100 + d.getUTCMinutes(), iso: new Date().toISOString() };
}
const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);
const r4 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10000) / 10000);

async function readJson(p, fb = null) {
  try {
    return JSON.parse(await fs.readFile(p, "utf8"));
  } catch {
    return fb;
  }
}
async function writeJson(p, v) {
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, JSON.stringify(v, null, 2) + "\n");
}
const dayPath = (d) => path.join(DAYS, `${d}.json`);

/** 코스피 일봉(네이버). [{date, open, close}] 오래된 순 */
async function kospiDaily(endYmd) {
  // 테스트용: REGIME_KOSPI_FILE 에 네이버 siseJson 응답을 저장해 두면 그 파일을 쓴다(endYmd 이후 행은 버린다).
  if (process.env.REGIME_KOSPI_FILE) {
    const t = await fs.readFile(process.env.REGIME_KOSPI_FILE, "utf8");
    return JSON.parse(t.replace(/'/g, '"')).slice(1)
      .map((x) => ({ d: String(x[0]).trim(), o: Number(x[1]), c: Number(x[4]) }))
      .filter((x) => x.d.length === 8 && x.c > 0)
      .map((x) => ({ date: `${x.d.slice(0, 4)}-${x.d.slice(4, 6)}-${x.d.slice(6, 8)}`, open: x.o, close: x.c }))
      .filter((x) => x.date <= endYmd);
  }
  const end = endYmd.replace(/-/g, "");
  const startD = new Date(Date.parse(endYmd) - 400 * 864e5).toISOString().slice(0, 10).replace(/-/g, "");
  const url = `https://api.finance.naver.com/siseJson.naver?symbol=KOSPI&requestType=1&startTime=${startD}&endTime=${end}&timeframe=day`;
  let lastErr;
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(20000) });
      const t = await r.text();
      const rows = JSON.parse(t.replace(/'/g, '"')).slice(1);
      const out = [];
      for (const x of rows) {
        const d = String(x[0]).trim();
        if (d.length === 8 && Number(x[4]) > 0)
          out.push({ date: `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`, open: Number(x[1]), close: Number(x[4]) });
      }
      if (out.length > MA_N) return out;
      lastErr = new Error(`rows ${out.length}`);
    } catch (e) {
      lastErr = e;
    }
    await new Promise((res) => setTimeout(res, 3000));
  }
  throw lastErr || new Error("kospi fetch failed");
}

/** date 당일 판단용 규칙: date 이전 거래일까지의 종가만 쓴다(미래 정보 없음). */
function ruleFor(date, rows) {
  const past = rows.filter((r) => r.date < date);
  if (past.length < MA_N) return null;
  const last = past.at(-1);
  const ma = past.slice(-MA_N).reduce((a, r) => a + r.close, 0) / MA_N;
  const above = last.close >= ma;
  return {
    basisDate: last.date,
    kospiClose: r2(last.close),
    ma120: r2(ma),
    gapPct: r2((last.close / ma - 1) * 100),
    above,
    state: above ? "공격" : "방어",
    exposure: above ? 1 : 0,
  };
}

function regimeWord(exp) {
  if (exp >= 0.75) return "공격";
  if (exp <= 0.25) return "방어";
  return "중립";
}

async function cmdRule() {
  const now = nowKst();
  const date = opt("date") || now.ymd;
  if (!KRX.isTradingDay(date)) return console.log(`[regime] ${date} 휴장 — 규칙 기록 생략`);
  const rows = await kospiDaily(date);
  const rule = ruleFor(date, rows);
  if (!rule) return console.log("::warning::[regime] 120일선 계산용 일봉 부족");
  const day = (await readJson(dayPath(date))) || { date };
  if (day.rule && day.rule.basisDate === rule.basisDate && !flag("force")) {
    return console.log(`[regime] ${date} 규칙 이미 기록됨 (${day.rule.state})`);
  }
  day.rule = { ...rule, writtenAt: now.iso };
  if (!day.ai) day.combined = { exposure: rule.exposure, regime: regimeWord(rule.exposure) };
  await writeJson(dayPath(date), day);
  await rebuildLog();
  console.log(`[regime] ${date} 규칙: ${rule.state} — 코스피 ${rule.kospiClose} / 120일선 ${rule.ma120} (${rule.gapPct}%)`);
}

function validateAi(j) {
  const errs = [];
  if (!DIRS.includes(j.direction)) errs.push(`direction 은 ${DIRS.join("/")} 중 하나`);
  const lo = Number(j.rangeLow), hi = Number(j.rangeHigh);
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo > hi || lo < -15 || hi > 15) errs.push("rangeLow ≤ rangeHigh, 단위 %(예: -0.5, 1.0)");
  if (Number.isFinite(lo) && Number.isFinite(hi) && hi - lo < 0.3) errs.push("범위 폭은 0.3%p 이상");
  if (!CONFS.includes(j.confidence)) errs.push(`confidence 는 ${CONFS.join("/")} 중 하나`);
  if (!["1", "0", "-1", "-2"].includes(String(j.weight))) errs.push("weight 는 1, 0, -1, -2 중 하나");
  if (!Array.isArray(j.reasons) || j.reasons.length < 2 || j.reasons.length > 3 || j.reasons.some((s) => typeof s !== "string" || s.trim().length < 5 || s.length > 90))
    errs.push("reasons 는 문장 2~3개(각 90자 이내)");
  const banned = /(적중|승률|성적표|베팅|매수하세요|매도하세요|사세요|파세요|확실|무조건)/;
  if ((j.reasons || []).some((s) => banned.test(s))) errs.push("reasons 에 금지 표현(적중·승률·매수/매도 권유·확실 등)");
  return errs;
}

async function cmdAi() {
  const date = args[1], file = args[2];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || "") || !file) {
    console.error("사용: node scripts/regime.mjs ai YYYY-MM-DD 판단.json");
    process.exit(1);
  }
  const j = await readJson(path.resolve(file));
  if (!j) {
    console.error("판단 파일을 읽을 수 없음(JSON 형식 확인)");
    process.exit(1);
  }
  const errs = validateAi(j);
  if (errs.length) {
    console.error("형식 오류:\n- " + errs.join("\n- "));
    process.exit(1);
  }
  const now = nowKst();
  const day = (await readJson(dayPath(date))) || { date };
  if (day.ai && !day.ai.late) {
    console.log(`[regime] ${date} AI 판단은 이미 ${day.ai.writtenAt} 에 기록됨 — 고치지 않음(사후 수정 금지)`);
    return;
  }
  const late = now.ymd > date || (now.ymd === date && now.hm >= 900);
  day.ai = {
    direction: j.direction,
    rangeLow: r2(Number(j.rangeLow)),
    rangeHigh: r2(Number(j.rangeHigh)),
    confidence: j.confidence,
    weight: Number(j.weight),
    exposure: AI_EXPOSURE[String(j.weight)],
    reasons: j.reasons.map((s) => s.trim()),
    writtenAt: now.iso,
    late,
  };
  if (!day.rule) {
    try {
      const rule = ruleFor(date, await kospiDaily(date));
      if (rule) day.rule = { ...rule, writtenAt: now.iso };
    } catch (e) {
      console.log(`::warning::[regime] 규칙 계산 실패: ${e.message}`);
    }
  }
  const ce = day.rule ? (day.rule.exposure + day.ai.exposure) / 2 : day.ai.exposure;
  day.combined = { exposure: r2(ce), regime: regimeWord(ce) };
  await writeJson(dayPath(date), day);
  await rebuildLog();
  console.log(`[regime] ${date} AI 판단 기록${late ? " (09:00 이후 — 채점 제외)" : ""}: ${j.direction} ${j.rangeLow}~${j.rangeHigh}% 확신도 ${j.confidence} 비중 ${j.weight} → 오늘 국면 ${day.combined.regime}`);
}

async function cmdScore() {
  const now = nowKst();
  const date = opt("date") || now.ymd;
  if (!KRX.isTradingDay(date)) return console.log(`[regime] ${date} 휴장 — 채점 생략`);
  if (date === now.ymd && now.hm < 1535 && !flag("force")) return console.log(`[regime] 장 마감 전(${now.hm}) — 채점 생략`);
  const rows = await kospiDaily(date);
  const i = rows.findIndex((r) => r.date === date);
  if (i < 1) return console.log(`::warning::[regime] ${date} 코스피 일봉 없음 — 채점 보류`);
  const t = rows[i], p = rows[i - 1];
  const day = (await readJson(dayPath(date))) || { date };
  if (!day.rule) {
    const rule = ruleFor(date, rows); // 전 거래일까지만 쓰므로 사후 계산이어도 미래 정보 없음
    if (rule) day.rule = { ...rule, writtenAt: now.iso, backfilled: true };
  }
  const chg = (t.close / p.close - 1) * 100;
  const oc = (t.close / t.open - 1) * 100;
  const dirActual = chg > FLAT_BAND ? "상승" : chg < -FLAT_BAND ? "하락" : "보합";
  const ai = day.ai && !day.ai.late ? day.ai : null;
  const ruleExp = day.rule ? day.rule.exposure : null;
  const combExp = ruleExp == null ? (ai ? ai.exposure : null) : ai ? (ruleExp + ai.exposure) / 2 : ruleExp;
  day.result = {
    kospi: { prevClose: r2(p.close), open: r2(t.open), close: r2(t.close), chgPct: r2(chg), ocPct: r2(oc) },
    dirActual,
    ai: ai ? { dirMatch: ai.direction === dirActual, inRange: chg >= ai.rangeLow && chg <= ai.rangeHigh } : null,
    tracks: {
      rule: ruleExp == null ? null : r4((ruleExp * oc) / 100),
      ai: ai ? r4((ai.exposure * oc) / 100) : null,
      combined: combExp == null ? null : r4((combExp * oc) / 100),
      kospiOC: r4(oc / 100),
      kospiCC: r4(chg / 100),
    },
    scoredAt: now.iso,
  };
  if (combExp != null) day.combined = { exposure: r2(combExp), regime: regimeWord(combExp) };
  await writeJson(dayPath(date), day);
  await rebuildLog();
  console.log(`[regime] ${date} 채점: 코스피 ${r2(chg)}% (${dirActual}), 시가→종가 ${r2(oc)}%` + (ai ? ` / AI ${ai.direction} → ${day.result.ai.dirMatch ? "방향 일치" : "방향 불일치"}, 범위 ${day.result.ai.inRange ? "안" : "밖"}` : " / AI 판단 없음"));
}

async function rebuildLog() {
  let files = [];
  try {
    files = (await fs.readdir(DAYS)).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
  } catch {}
  const days = [];
  for (const f of files) {
    const d = await readJson(path.join(DAYS, f));
    if (d) days.push(d);
  }
  const scored = days.filter((d) => d.result);
  const cum = { rule: 1, ai: 1, combined: 1, kospiOC: 1, kospiCC: 1 };
  const cnt = { rule: 0, ai: 0, combined: 0 };
  let aiDays = 0, dirMatch = 0, inRange = 0, hiDays = 0, hiMatch = 0;
  for (const d of scored) {
    const tr = d.result.tracks;
    for (const k of Object.keys(cum)) if (tr[k] != null) cum[k] *= 1 + tr[k];
    for (const k of Object.keys(cnt)) if (tr[k] != null) cnt[k]++;
    if (d.result.ai) {
      aiDays++;
      if (d.result.ai.dirMatch) dirMatch++;
      if (d.result.ai.inRange) inRange++;
      if (d.ai.confidence === "높음") {
        hiDays++;
        if (d.result.ai.dirMatch) hiMatch++;
      }
    }
  }
  // AI 갈래는 AI 판단이 있던 날끼리만 비교해야 공정하다 — 같은 날의 코스피 시가→종가 누적을 따로 낸다.
  let aiBench = 1;
  for (const d of scored) if (d.result.tracks.ai != null) aiBench *= 1 + d.result.tracks.kospiOC;
  const pct = (x) => r2((x - 1) * 100);
  const log = {
    updatedAt: new Date().toISOString(),
    method: {
      rule: "전 거래일 코스피 종가가 120일 이동평균 위면 비중 100%, 아래면 0%",
      ai: "장전 브리핑에서 밤사이 사건을 보고 정한 비중(+1 100%, 0 60%, -1 30%, -2 0%)",
      combined: "(규칙 비중 + AI 비중) ÷ 2, AI 판단이 없는 날은 규칙 비중",
      scoring: "방향·범위는 전 거래일 종가 대비(±0.3% 안은 보합), 비중 수익은 시가→종가 기준. 판단은 장 시작 전에 기록되고 사후에 고칠 수 없음",
    },
    summary: {
      since: scored[0]?.date || null,
      scoredDays: scored.length,
      aiDays,
      dirMatch,
      inRange,
      highConfDays: hiDays,
      highConfDirMatch: hiMatch,
      cumPct: { rule: pct(cum.rule), ai: pct(cum.ai), combined: pct(cum.combined), kospiOC: pct(cum.kospiOC), kospiCC: pct(cum.kospiCC), kospiOConAiDays: pct(aiBench) },
      trackDays: cnt,
    },
    days: days
      .slice(-120)
      .reverse()
      .map((d) => ({
        date: d.date,
        rule: d.rule ? { state: d.rule.state, gapPct: d.rule.gapPct, ma120: d.rule.ma120, kospiClose: d.rule.kospiClose } : null,
        ai: d.ai ? { direction: d.ai.direction, rangeLow: d.ai.rangeLow, rangeHigh: d.ai.rangeHigh, confidence: d.ai.confidence, weight: d.ai.weight, reasons: d.ai.reasons, late: !!d.ai.late } : null,
        combined: d.combined || null,
        result: d.result ? { chgPct: d.result.kospi.chgPct, ocPct: d.result.kospi.ocPct, dirActual: d.result.dirActual, ai: d.result.ai, tracks: d.result.tracks } : null,
      })),
  };
  await writeJson(path.join(ROOT, "data", "regime-log.json"), log);
}

async function cmdShow() {
  const date = args[1] || nowKst().ymd;
  console.log(JSON.stringify(await readJson(dayPath(date)), null, 2));
}

try {
  if (cmd === "rule") await cmdRule();
  else if (cmd === "ai") await cmdAi();
  else if (cmd === "score") await cmdScore();
  else if (cmd === "rebuild") await rebuildLog();
  else if (cmd === "show") await cmdShow();
  else {
    console.error("명령: rule | ai | score | rebuild | show");
    process.exit(1);
  }
} catch (e) {
  if (cmd === "ai") throw e;
  console.log(`::warning::[regime] ${cmd} 실패: ${e && e.message}`);
}
