/**
 * 다이버전스 분석 텔레그램 요약 (2026-12-03 시우 요청: "장 마감 후 다이버전스 서치 하는 대로 정리해서 텔레그램 발송")
 *
 * kr-screener-cache.yml 에서 build-hidden-divergence.mjs 다음에 돈다. data/hidden-divergence.json 을 읽어
 *   ① RSI 25 이하 ② RSI 25 찍고 상승 다이버전스(오늘 새로 들어온 것) ③ 히든 다이버전스
 * 를 한 메시지로 보낸다. 가격(원)은 넣지 않는다(시세 라이선스 — 사이트 밖 발송은 %·RSI만).
 *
 * 보낼 곳: DIVERGENCE_TG_TARGET = channel(기본, 공개 발송 일시중지 설정을 따른다) | dm(운영자 DM) | both
 * 같은 거래일에 두 번 보내지 않도록 data/divergence-telegram-stamp.json 에 보낸 날짜를 남긴다.
 * DRY_RUN=1 이면 보내지 않고 본문만 출력.
 */
import fs from "node:fs";
import { sendTelegramMessage, htmlText, SITE_URL, dayKo } from "./telegram-utils.mjs";

const DATA = "data/hidden-divergence.json";
const STAMP = "data/divergence-telegram-stamp.json";
const MAX_LINES = 12;

const d = JSON.parse(fs.readFileSync(DATA, "utf8"));
const asOf = d.asOfDate;
if (!asOf) {
  console.log("[tg-divergence] asOfDate 없음 — 건너뜀");
  process.exit(0);
}
let stamp = {};
try {
  stamp = JSON.parse(fs.readFileSync(STAMP, "utf8"));
} catch (_) {
  /* 처음 */
}
if (stamp.sentFor === asOf && process.env.FORCE_SEND !== "1") {
  console.log(`[tg-divergence] ${asOf} 이미 발송 — 건너뜀`);
  process.exit(0);
}

const md = (s) => (s ? `${Number(s.slice(5, 7))}/${Number(s.slice(8, 10))}` : "");
const r1 = (n) => (n == null || !isFinite(n) ? "–" : Number(n).toFixed(1));
const pct = (n) => (n == null || !isFinite(n) ? "" : `${n > 0 ? "+" : ""}${Number(n).toFixed(1)}%`);
const nm = (p) => htmlText(p.name);
const more = (n, shown) => (n > shown ? `  … 외 ${n - shown}종목` : "");

const over = (d.oversold && d.oversold.picks) || [];
const bullAll = (d.bullDiv && d.bullDiv.picks) || [];
const bullNew = bullAll.filter((p) => p.isNew);
const hidden = d.picks || [];

const lines = [];
lines.push(`<b>📊 다이버전스 분석 · ${md(asOf)}(${dayKo(asOf)}) 종가</b>`);
lines.push(`RSI25↓ ${over.length} · 상승 다이버전스 ${d.bullDiv ? d.bullDiv.matched : 0}(신규 ${bullNew.length}) · 히든 ${d.matched || 0}`);

lines.push("");
lines.push(`<b>🔻 RSI 25 이하</b> (${over.length})`);
if (!over.length) lines.push("  해당 없음");
for (const p of over.slice(0, MAX_LINES)) {
  lines.push(`• ${nm(p)} RSI ${r1(p.rsi)}${p.streak ? ` · ${p.streak}일째` : ""}${p.isNew ? " 🆕" : ""}`);
}
if (more(over.length, Math.min(over.length, MAX_LINES))) lines.push(more(over.length, Math.min(over.length, MAX_LINES)));

lines.push("");
lines.push(`<b>📈 상승 다이버전스 — 오늘 새로 나온 종목</b> (${bullNew.length})`);
if (!bullNew.length) lines.push("  새로 나온 종목 없음");
for (const p of bullNew.slice(0, MAX_LINES)) {
  lines.push(`• ${nm(p)} RSI ${r1(p.l1Rsi)}→${r1(p.l2Rsi)} · 바닥 ${md(p.l1Date)}→${md(p.l2Date)} (${pct(p.priceDropPct)})`);
}
if (more(bullNew.length, Math.min(bullNew.length, MAX_LINES))) lines.push(more(bullNew.length, Math.min(bullNew.length, MAX_LINES)));

lines.push("");
lines.push(`<b>🔁 히든 다이버전스</b> (${hidden.length})`);
if (!hidden.length) lines.push("  해당 없음");
for (const p of hidden.slice(0, MAX_LINES)) {
  const tag = p.todayHit ? " 🆕오늘" : "";
  lines.push(`• ${nm(p)} ${p.round || 1}차${tag} · RSI ${r1(p.aRsi)}→${r1(p.bRsi)} · A ${md(p.aDate)} → B ${md(p.bDate)} (A 대비 ${pct(p.aboveAPct)})`);
}
if (more(hidden.length, Math.min(hidden.length, MAX_LINES))) lines.push(more(hidden.length, Math.min(hidden.length, MAX_LINES)));

lines.push("");
lines.push(`시총 1,000억↑·거래대금 50억↑, 일봉 종가 기준. 차트 모양을 찾아 보여주는 것이며 매수 추천이 아닙니다.`);
lines.push(`${SITE_URL}/hidden-divergence.html`);

const text = lines.filter((l, i, a) => !(l === "" && a[i - 1] === "")).join("\n").replace(/\n{3,}/g, "\n\n");

if (process.env.DRY_RUN === "1") {
  console.log(text);
  process.exit(0);
}

const target = (process.env.DIVERGENCE_TG_TARGET || "channel").toLowerCase();
let sent = 0;
if (target === "channel" || target === "both") {
  const r = await sendTelegramMessage(text, { parseMode: "HTML" });
  if (r) sent += 1;
}
if (target === "dm" || target === "both") {
  const admin = process.env.TELEGRAM_ADMIN_CHAT_ID;
  if (admin) {
    await sendTelegramMessage(text, { parseMode: "HTML", chatId: admin });
    sent += 1;
  } else console.warn("[tg-divergence] TELEGRAM_ADMIN_CHAT_ID 없음 — DM 건너뜀");
}
if (sent) {
  fs.writeFileSync(STAMP, JSON.stringify({ sentFor: asOf, at: new Date().toISOString(), target }));
  console.log(`[tg-divergence] ${asOf} 발송 완료(${target})`);
} else {
  console.log(`[tg-divergence] ${asOf} 발송 안 함(target=${target}, 공개 발송 일시중지일 수 있음)`);
}
