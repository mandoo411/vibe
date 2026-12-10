/**
 * 투자자별 순매수 금액 표기 — 2026-12-10 신설.
 *
 * 왜: 12/9 마감시황(외국인 -1조1,159억)과 12/10 장전 브리핑(-9,218억)이 같은 날 수급을 서로 다르게 적었다.
 *     기사마다 잠정·확정 집계 시점이 달라서다. 이제 수급 숫자는 KIS 집계 하나만 쓰고,
 *     마감시황·브리핑·검사 스크립트가 모두 이 파일의 같은 표기 함수를 쓴다.
 *     의존성 없는 파일이라 클라우드 예약작업의 sparse clone에서도 그대로 import된다.
 */

/** 억 단위 숫자 → "-1조1,159억(순매도)" / "+823억(순매수)" */
export function fmtFlowEok(v) {
  if (v == null || !Number.isFinite(Number(v))) return null;
  const n = Math.round(Number(v));
  const sign = n >= 0 ? "+" : "-";
  const label = n >= 0 ? "순매수" : "순매도";
  return `${sign}${fmtAbsEok(Math.abs(n))}(${label})`;
}

/** 부호·라벨 없이 금액만: 11159 → "1조1,159억", 10000 → "1조", 823 → "823억" */
export function fmtAbsEok(a) {
  const n = Math.abs(Math.round(Number(a)));
  const jo = Math.floor(n / 10000);
  const rest = n % 10000;
  if (jo && rest) return `${jo}조${rest.toLocaleString("en-US")}억`;
  if (jo) return `${jo}조`;
  return `${rest.toLocaleString("en-US")}억`;
}

/** 표기 문자열 → 억 단위 숫자 (화면 dmxParseEok와 같은 규칙) */
export function parseFlowEok(v) {
  const s = String(v == null ? "" : v).replace(/\s/g, "");
  if (!s) return null;
  let sign = 1;
  if (/^-|순매도/.test(s)) sign = -1;
  if (/^\+/.test(s)) sign = 1;
  const jo = s.match(/([\d,.]+)조/);
  const eok = s.match(/(?:조)?\s*([\d,]+)억/);
  let total = 0;
  let hit = false;
  if (jo) { total += parseFloat(jo[1].replace(/,/g, "")) * 10000; hit = true; }
  if (eok) { total += parseFloat(eok[1].replace(/,/g, "")); hit = true; }
  if (!hit) return null;
  return sign * total;
}

export const FLOW_KEYS = [
  ["foreign", "외국인"],
  ["institution", "기관"],
  ["individual", "개인"],
];

/** investorFlow(숫자) → investor_trend(표기 문자열) */
export function trendFromFlow(flow) {
  const out = {};
  for (const mk of ["kospi", "kosdaq"]) {
    const m = flow && flow[mk];
    if (!m) continue;
    const e = {};
    for (const [k] of FLOW_KEYS) {
      const f = fmtFlowEok(m[k]);
      if (f) e[k] = f;
    }
    if (Object.keys(e).length) out[mk] = e;
  }
  return out;
}

/** 화면·본문에 붙일 집계 기준 문구 */
export function flowBasisLabel(meta) {
  if (!meta) return "";
  if (meta.status === "final") return "한국투자증권(KIS) 집계 · 익일 재확인";
  return "한국투자증권(KIS) 집계 · 장 마감 직후 잠정치";
}
