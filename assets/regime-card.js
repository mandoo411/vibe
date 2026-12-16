/* 코스피 국면 판단 카드 — 2026-12-15 (콘텐츠 개편안 ③ "아침에 판단하고 저녁에 채점")
 * 데이터: data/regime-log.json (scripts/regime.mjs 가 만든다)
 *   - 장전 브리핑: window.tmRegime.renderMorning(ymd)  → 오늘 국면 + 규칙·AI 판단 + 근거
 *   - 마감시황:   window.tmRegime.renderClosing(ymd)  → 아침 판단 결과 + 누적 기록
 * 판단은 시장 전체에 대한 참고 정보다. 종목 매매 지시 문구, '적중·승률' 같은 표현은 쓰지 않는다.
 */
(function () {
  const PATH = "data/regime-log.json";
  let cache = null;
  let pending = null;

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
  const sign = (n, d = 2) => (n == null || !isFinite(n) ? "–" : `${n > 0 ? "+" : ""}${Number(n).toFixed(d)}%`);
  const tone = (n) => (n > 0 ? "is-up" : n < 0 ? "is-down" : "");
  const WEIGHT = { 1: "확대", 0: "기본", "-1": "축소", "-2": "현금" };
  const REGIME_TONE = { 공격: "is-up", 중립: "", 방어: "is-down" };

  async function fetchLog() {
    if (typeof window.tmFetchJson === "function") return window.tmFetchJson(PATH);
    const t = Date.now();
    for (const url of [`/api/repo-data?path=${encodeURIComponent(PATH)}&t=${t}`, `./${PATH}?t=${t}`]) {
      try {
        const r = await fetch(url, { cache: "no-store" });
        if (r.ok) return r.json();
      } catch (_) {}
    }
    return null;
  }

  function load() {
    if (cache) return Promise.resolve(cache);
    if (!pending)
      pending = fetchLog()
        .then((j) => (cache = j && Array.isArray(j.days) ? j : null))
        .catch(() => null);
    return pending;
  }

  function dayOf(ymd) {
    return cache && cache.days.find((d) => d.date === ymd);
  }

  function shortDate(ymd) {
    const [, m, d] = String(ymd || "").split("-").map(Number);
    return m && d ? `${m}월 ${d}일` : "";
  }

  function summaryLine() {
    const s = cache && cache.summary;
    if (!s || !s.scoredDays) return "";
    const parts = [`${shortDate(s.since)}부터 ${s.scoredDays}거래일 기록`];
    if (s.aiDays) parts.push(`AI 판단 ${s.aiDays}일 중 방향 일치 ${s.dirMatch}일 · 범위 안 ${s.inRange}일`);
    return parts.join(" · ");
  }

  function ruleLine(rule) {
    if (!rule) return "";
    const pos = rule.gapPct >= 0 ? "위" : "아래";
    return `<div class="rg-row"><span class="rg-k">규칙</span><span class="rg-v">코스피가 120일선 ${pos} ${Math.abs(rule.gapPct).toFixed(1)}% → <b class="${REGIME_TONE[rule.state] || ""}">${esc(rule.state)}</b></span></div>`;
  }

  function aiLine(ai) {
    if (!ai) return "";
    return `<div class="rg-row"><span class="rg-k">AI 판단</span><span class="rg-v"><b>${esc(ai.direction)}</b> 예상 · 범위 ${sign(ai.rangeLow, 1)} ~ ${sign(ai.rangeHigh, 1)} · 확신도 ${esc(ai.confidence)} · 비중 ${esc(WEIGHT[String(ai.weight)] || ai.weight)}</span></div>`;
  }

  function resultLine(day) {
    const r = day.result;
    if (!r) return "";
    const ai = r.ai ? ` — 방향 ${r.ai.dirMatch ? "일치" : "불일치"} · 범위 ${r.ai.inRange ? "안" : "밖"}` : "";
    return `<div class="rg-result">결과: 코스피 <b class="${tone(r.chgPct)}">${sign(r.chgPct)}</b> 마감(${esc(r.dirActual)})${ai}</div>`;
  }

  const NOTE = '<p class="rg-note">시장 전체에 대한 참고 정보이며, 개별 종목의 매수·매도 권유가 아닙니다.</p>';

  function renderMorning(ymd) {
    const day = dayOf(ymd);
    if (!day || (!day.rule && !day.ai)) return "";
    const regime = (day.combined && day.combined.regime) || (day.rule && day.rule.state) || "";
    const reasons = day.ai && !day.ai.late && Array.isArray(day.ai.reasons) ? day.ai.reasons : [];
    const sum = summaryLine();
    return `<section class="bq-max rg-wrap"><div class="rg-card">
      <div class="rg-head"><h3 class="rg-title">오늘 국면</h3>${regime ? `<span class="rg-badge ${REGIME_TONE[regime] || ""}">${esc(regime)}</span>` : ""}</div>
      ${ruleLine(day.rule)}${day.ai && !day.ai.late ? aiLine(day.ai) : ""}
      ${reasons.length ? `<ul class="rg-reasons">${reasons.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : ""}
      ${resultLine(day)}
      ${sum ? `<p class="rg-sum">${esc(sum)}</p>` : ""}${NOTE}
    </div></section>`;
  }

  function renderClosing(ymd) {
    const day = dayOf(ymd);
    if (!day || !day.result) return "";
    const r = day.result;
    const s = cache.summary || {};
    const c = s.cumPct || {};
    const td = s.trackDays || {};
    const ai = day.ai && !day.ai.late ? day.ai : null;
    const regime = (day.combined && day.combined.regime) || (day.rule && day.rule.state) || "";
    const t = r.tracks || {};
    const rowsToday = [
      ["규칙", t.rule],
      ["AI", t.ai],
      ["합산", t.combined],
      ["코스피(시가→종가)", t.kospiOC],
    ]
      .filter((x) => x[1] != null)
      .map((x) => `<span class="rg-chip"><span>${x[0]}</span><b class="${tone(x[1])}">${sign(x[1] * 100)}</b></span>`)
      .join("");
    const cum = [
      ["규칙", c.rule, td.rule],
      ["AI", c.ai, td.ai],
      ["합산", c.combined, td.combined],
      ["코스피(시가→종가)", c.kospiOC, s.scoredDays],
      ["코스피(종가→종가)", c.kospiCC, s.scoredDays],
    ].filter((x) => x[2]);
    return `<section class="dm-section dm-section--flush rg-wrap"><div class="rg-card">
      <div class="rg-head"><h3 class="rg-title">아침 판단 결과</h3>${regime ? `<span class="rg-badge ${REGIME_TONE[regime] || ""}">아침 국면 ${esc(regime)}</span>` : ""}</div>
      ${ruleLine(day.rule)}${ai ? aiLine(ai) : `<div class="rg-row"><span class="rg-k">AI 판단</span><span class="rg-v rg-muted">이날은 기록되지 않음 — 규칙만 반영</span></div>`}
      ${resultLine(day)}
      ${rowsToday ? `<div class="rg-sub">비중대로 시가에 맞춰 들고 있었다면 (오늘)</div><div class="rg-chips">${rowsToday}</div>` : ""}
      ${cum.length ? `<div class="rg-sub">누적 (${esc(shortDate(s.since))}부터)</div><table class="rg-table"><tbody>${cum.map((x) => `<tr><th>${x[0]}</th><td class="${tone(x[1])}">${sign(x[1])}</td><td class="rg-muted">${x[2]}일</td></tr>`).join("")}</tbody></table>` : ""}
      ${s.aiDays ? `<p class="rg-sum">AI 판단 ${s.aiDays}일 중 방향 일치 ${s.dirMatch}일 · 범위 안 ${s.inRange}일${s.highConfDays ? ` · 확신도 높음 ${s.highConfDays}일 중 방향 일치 ${s.highConfDirMatch}일` : ""}</p>` : ""}
      <p class="rg-note">판단은 장 시작 전에 기록되어 결과를 본 뒤 고칠 수 없습니다. 수익은 비중 × 코스피 시가→종가 등락률로 계산한 참고치이며 거래비용은 빼지 않았습니다. 시장 전체에 대한 참고 정보이며, 개별 종목의 매수·매도 권유가 아닙니다.</p>
    </div></section>`;
  }

  const CSS = `
  .rg-wrap{margin:0 0 14px}
  .rg-card{padding:14px 16px 14px;border:1px solid var(--border);border-radius:14px;background:var(--bg-panel,var(--bg-elevated));}
  .rg-head{display:flex;align-items:center;gap:8px;margin-bottom:10px}
  .rg-title{margin:0;font-size:15px;font-weight:800;color:var(--text-primary);letter-spacing:-.01em}
  .rg-badge{font-size:13px;font-weight:800;padding:2px 10px;border-radius:999px;border:1px solid currentColor;color:var(--text-secondary)}
  .rg-badge.is-up,.rg-card .is-up{color:var(--up-color,#e5484d)}
  .rg-badge.is-down,.rg-card .is-down{color:var(--down-color,#3b82f6)}
  .rg-row{display:flex;gap:10px;font-size:14px;line-height:1.55;margin:3px 0;color:var(--text-primary)}
  .rg-k{flex:0 0 56px;color:var(--text-muted);font-size:13px;padding-top:1px}
  .rg-v{flex:1;min-width:0}
  .rg-muted{color:var(--text-muted)}
  .rg-reasons{margin:8px 0 0;padding-left:18px;font-size:14px;line-height:1.6;color:var(--text-secondary)}
  .rg-result{margin-top:10px;padding-top:9px;border-top:1px dashed var(--border);font-size:14px;color:var(--text-primary)}
  .rg-sub{margin:12px 0 6px;font-size:12.5px;color:var(--text-muted);font-weight:700}
  .rg-chips{display:flex;flex-wrap:wrap;gap:6px}
  .rg-chip{display:inline-flex;gap:6px;align-items:baseline;padding:4px 10px;border:1px solid var(--border);border-radius:999px;font-size:13px;color:var(--text-secondary)}
  .rg-chip b{font-variant-numeric:tabular-nums}
  .rg-table{width:100%;max-width:420px;border-collapse:collapse;font-size:13.5px}
  .rg-table th{text-align:left;font-weight:600;color:var(--text-secondary);padding:4px 0}
  .rg-table td{text-align:right;padding:4px 0 4px 12px;font-variant-numeric:tabular-nums}
  .rg-sum{margin:10px 0 0;font-size:13px;color:var(--text-secondary)}
  .rg-note{margin:8px 0 0;font-size:12px;line-height:1.5;color:var(--text-muted)}
  @media (max-width:520px){.rg-row{flex-direction:column;gap:0}.rg-k{flex:none}}
  `;
  function injectCss() {
    if (document.getElementById("rg-css")) return;
    const st = document.createElement("style");
    st.id = "rg-css";
    st.textContent = CSS;
    document.head.appendChild(st);
  }
  if (document.head) injectCss();
  else document.addEventListener("DOMContentLoaded", injectCss);

  window.tmRegime = { load, renderMorning, renderClosing, get loaded() { return !!cache; } };
})();
