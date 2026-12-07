#!/usr/bin/env node
/**
 * 마감시황 워치독 — "거래일인데 마감 리포트가 안 채워졌다"를 잡아 텔레그램으로 알린다.
 *
 * 왜 필요한가 (2026-09-10 사고)
 *   마감시황 본문(indexes·analysis·investor_trend·featured_stocks)은 GitHub Actions가
 *   아니라 시우 PC의 Cowork 예약작업이 채운다. 2026-09-10에 Windows 보안 업데이트
 *   KB5124008이 설치되면서 Cowork 로컬 샌드박스의 파일 접근이 막혔고, 그날 예약작업이
 *   돌지 못해 data/daily-market.json의 해당 항목이 거래대금 순위만 있고 지수·총평이
 *   빈 채로 남았다.
 *   카드뉴스 게이트(check-promo-data-ready.mjs)는 정상적으로 발행을 막았지만,
 *   워크플로가 "Success"로 끝나서 아무에게도 알림이 가지 않았다. 하루 통째로 미발행.
 *
 *   같은 사고가 2026-06-23에도 있었고 그때 이 워치독을 만들었는데,
 *   저장소에 푸시되지 않아 실제로는 한 번도 돌지 않았다(2026-09-11 확인).
 *
 * 판정 (오탐을 막는 게 핵심 — 휴장일에 알림이 오면 곧 무시하게 된다)
 *   1) 오늘 항목이 없거나 순위 데이터가 비어 있으면 → 휴장일이거나 KIS 동기화 전. 조용히 종료.
 *   2) 순위 데이터에 0%가 아닌 등락이 있으면 → 장이 열린 거래일이 확실하다.
 *   3) 그런데 지수(indexes.kospi.close)나 총평(analysis)이 비어 있으면 → Cowork 단계 누락. 알림.
 *
 *   실제 2026-09-10 데이터로 확인: topGainers 30건(샘표 +29.99% 등) · indexes 키 자체가 없음
 *   · analysis 0자 → 위 규칙에서 정확히 "거래일 + 리포트 누락"으로 잡힌다.
 *
 * 사용: node scripts/check-daily-report-watchdog.mjs [--stage=first|final]
 *   first — 1차 점검(16:40 KST). "아직 안 됐다" 알림.
 *   final — 마지막 점검(19:00 KST). "오늘 발행 못 한다" 알림.
 */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { readJson, seoulYmd } from "./telegram-utils.mjs";

// 2026-09-24: "거래일인가"를 데이터 모양으로 추측하던 것을 휴장일 달력으로 바꿨다.
// 추석(9/24)에 시세 동기화가 9/23 순위를 복사한 "9/24" 항목을 만들었고, 등락률이 0이 아니라서
// 거래일로 오판해 "마감시황 누락" 알림을 보냈다. 반대로 진짜 거래일에 동기화가 실패하면
// "휴장일이거나 동기화 전"으로 보고 조용히 넘어갔다 — 둘 다 달력으로 해결한다.
const require = createRequire(import.meta.url);
const krx = require("../lib/krx-calendar.js");

const DATA_PATH = process.env.DAILY_MARKET_PATH || "data/daily-market.json";
const stageArg = process.argv.find((a) => a.startsWith("--stage="));
const STAGE = stageArg ? stageArg.split("=")[1] : "first";

/** 장이 열린 날인지 — 순위 목록에 0%가 아닌 등락이 하나라도 있으면 거래일이다. */
function isTradingDay(day) {
  if (!day || typeof day !== "object") return false;
  const lists = [day.topGainers, day.topDecliners, day.topTradingValue];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const s of list) {
      const raw = String((s && (s.change != null ? s.change : s.change_pct)) || "").replace(/[+%,\s]/g, "");
      const chg = Number(raw);
      if (Number.isFinite(chg) && chg !== 0) return true;
    }
  }
  return false;
}

/** 마감 리포트에서 Cowork가 채워야 하는 항목들. 빠진 것 목록을 그대로 돌려준다. */
function missingParts(day) {
  const miss = [];
  const kospiClose = day && day.indexes && day.indexes.kospi ? day.indexes.kospi.close : undefined;
  if (!Number.isFinite(kospiClose)) miss.push("지수(indexes)");
  if (String((day && day.analysis) || "").trim().length < 50) miss.push("총평(analysis)");
  if (!(day && day.investor_trend)) miss.push("수급(investor_trend)");
  if (!day || !Array.isArray(day.featured_stocks) || day.featured_stocks.length === 0) {
    miss.push("특징주(featured_stocks)");
  }
  return miss;
}

async function sendAlert(text) {
  const token = process.env.TELEGRAM_TOKEN;
  const chatId = process.env.TELEGRAM_ADMIN_CHAT_ID || process.env.TELEGRAM_CHANNEL_ID;
  if (!token || !chatId) {
    throw new Error("TELEGRAM_TOKEN 또는 chat id(TELEGRAM_ADMIN_CHAT_ID/TELEGRAM_CHANNEL_ID) 미설정");
  }
  const url = "https://api.telegram.org/bot" + token + "/sendMessage";
  const post = async (body) => {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok && data.ok, description: data.description || res.statusText };
  };
  // 2026-12-07: 누락 항목 이름 "investor_trend"의 밑줄(_)을 Markdown이 기울임 시작으로 읽어
  // "can't parse entities"로 알림 자체가 실패했다 → 서식 오류면 서식 없이 한 번 더 보낸다.
  let r = await post({ chat_id: chatId, text, parse_mode: "Markdown", disable_web_page_preview: true });
  if (!r.ok && /parse entities/i.test(r.description)) {
    r = await post({ chat_id: chatId, text: text.replace(/[*`]/g, ""), disable_web_page_preview: true });
  }
  if (!r.ok) {
    throw new Error("Telegram sendMessage 실패: " + r.description);
  }
}

// 인스타 마감 카드 발행이 켜져 있는지(2026-09-25부터 job에 `if: ${{ false }}`로 꺼 둠) — 안내 문구에만 쓴다
const instaOn = (() => {
  try { return !/^\s*if:\s*\$\{\{\s*false\s*\}\}/m.test(readFileSync(".github/workflows/instagram-carousel-v2.yml", "utf8")); }
  catch { return true; }
})();

async function main() {
  // 2026-10-07: 19:00 백업 schedule이 6시간 넘게 밀려 01:24 KST에 돌았고, 그 시각의 "오늘"(10/7,
  // 아직 장 시작 전)을 점검해 "오늘 시세 동기화 실패" 오경보를 보냈다. 날짜 지정 없이 15:40(시세
  // 동기화 시각) 전에 돌았다면 전날 점검이 밀린 것이므로 직전 거래일을 점검한다.
  let today = process.env.PROMO_FORCE_DATE || seoulYmd();
  if (!process.env.PROMO_FORCE_DATE) {
    const hm = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Seoul", hour: "2-digit", minute: "2-digit", hour12: false,
    }).format(new Date()).replace(":", "");
    if (Number(hm) < 1540) {
      const prev = krx.prevTradingDay(today);
      console.log("[watchdog] " + hm + " KST 실행 — 지연 실행으로 보고 직전 거래일 " + prev + " 점검");
      today = prev;
    }
  }

  let data;
  try {
    data = await readJson(DATA_PATH);
  } catch (err) {
    console.error("[watchdog] " + DATA_PATH + " 읽기 실패: " + err.message);
    process.exitCode = 1;
    return;
  }

  const closed = krx.closedReason(today);
  if (closed) {
    console.log("[watchdog] " + today + ": 한국 증시 휴장(" + closed + ") — 점검 생략");
    return;
  }

  const day = data && data.days ? data.days[today] : null;

  if (!isTradingDay(day)) {
    // 달력상 거래일인데 순위 데이터가 없다 = 15:40 시세 동기화(Daily Market Sync) 실패
    console.log("[watchdog] " + today + ": 거래일인데 시세 데이터 없음 — 알림");
    await sendAlert([
      STAGE === "final" ? "🚨 *[운영] 오늘 시세 동기화 실패*" : "⚠️ *[운영] 시세 동기화 누락 감지*",
      "",
      "날짜: " + today + " (거래일)",
      "15:40 Daily Market Sync가 오늘 순위·등락률을 저장하지 못했습니다.",
      "이 데이터가 없으면 마감시황" + (instaOn ? "·마감 카드뉴스가 모두" : "이") + " 만들어지지 않습니다.",
      "",
      "GitHub Actions → Daily Market Sync 실행 기록을 확인하거나,",
      "Claude에게 \"오늘 시세 동기화 실패 확인해줘\"라고 요청하세요.",
    ].join("\n"));
    return;
  }

  const miss = missingParts(day);
  if (miss.length === 0) {
    console.log("[watchdog] " + today + ": 마감 리포트 정상 — 알림 없음");
    return;
  }

  console.log("[watchdog] " + today + ": 거래일인데 누락 — " + miss.join(", "));

  const head =
    STAGE === "final"
      ? "🚨 *[운영] 오늘 마감시황 발행 실패*"
      : "⚠️ *[운영] 마감시황 리포트 누락 감지*";
  // 2026-09-11부터 마감 리포트는 PC(Cowork)가 아니라 GitHub Actions(Daily Closing Report, 16:20)가 만든다.
  const tail =
    STAGE === "final"
      ? [
          ...(instaOn
            ? ["이 상태로는 오늘 인스타 마감 카드가 나가지 않습니다.", "리포트가 커밋되는 즉시 카드는 자동 발행됩니다."]
            : ["사이트 마감시황이 오늘 비어 있습니다."]),
          "Claude에게 \"오늘 마감시황 미발행 확인해줘\"라고 요청하세요.",
        ]
      : [
          "16:20 Daily Closing Report(GitHub Actions)가 실패했거나 아직 끝나지 않았습니다.",
          "19:00에 한 번 더 확인합니다.",
        ];

  const text = [
    head,
    "",
    "날짜: " + today + " (거래일)",
    "누락: " + miss.join(", ").replace(/_/g, "\\_"),
    "",
    "거래대금·등락률 순위는 수집됐지만,",
    "마감 리포트(지수·총평·수급·특징주)가 반영되지 않았습니다.",
    "",
  ].concat(tail).join("\n");

  await sendAlert(text);
  console.log("[watchdog] 알림 발송 완료");
}

main().catch((err) => {
  console.error("[watchdog] 실패:", err);
  process.exitCode = 1;
});
