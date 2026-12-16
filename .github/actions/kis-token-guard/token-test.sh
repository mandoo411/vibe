#!/usr/bin/env bash
# 토큰으로 삼성전자 현재가를 한 번 조회해 실제로 쓸 수 있는지 확인. 토큰 값은 출력하지 않는다.
#   ok          — 조회 성공
#   unreachable — KIS 서버가 응답하지 않음(토큰 문제 아님. 2026-12-14·15 10~11시에 10분씩 실제로 있었다)
#   fail:<사유> — 서버가 응답했는데 거절(토큰 만료·무효 등)
t="${1:-}"
[ -n "$t" ] || { echo "fail:empty"; exit 0; }
BASE="${KIS_BASE_URL:-https://openapi.koreainvestment.com:9443}"; BASE="${BASE%/}"
r="$(curl -sS -m 20 --retry 2 --retry-delay 5 -G "${BASE}/uapi/domestic-stock/v1/quotations/inquire-price" \
  --data-urlencode "FID_COND_MRKT_DIV_CODE=J" --data-urlencode "FID_INPUT_ISCD=005930" \
  -H "content-type: application/json; charset=utf-8" -H "authorization: Bearer ${t}" \
  -H "appkey: ${KIS_APP_KEY:-}" -H "appsecret: ${KIS_APP_SECRET:-}" -H "tr_id: FHKST01010100" 2>/dev/null)"
[ -n "$r" ] || { echo unreachable; exit 0; }
rt="$(printf '%s' "$r" | jq -r '.rt_cd // empty' 2>/dev/null)"
if [ "$rt" = "0" ]; then echo ok; else echo "fail:$(printf '%s' "$r" | jq -r '(.msg_cd // "") + " " + (.msg1 // "")' 2>/dev/null | head -c 80)"; fi
