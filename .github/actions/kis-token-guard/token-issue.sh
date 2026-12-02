#!/usr/bin/env bash
# KIS tokenP 로 접근토큰 발급 → stdout 에 토큰만 출력. (KIS: 6시간 안 재요청은 같은 토큰, 발급은 1분 1회)
set -uo pipefail
[ -n "${KIS_APP_KEY:-}" ] && [ -n "${KIS_APP_SECRET:-}" ] || { echo "Missing KIS_APP_KEY/KIS_APP_SECRET" >&2; exit 1; }
BASE="${KIS_BASE_URL:-https://openapi.koreainvestment.com:9443}"; BASE="${BASE%/}"
for i in 1 2 3 4 5 6; do
  RESP="$(curl -sS --connect-timeout 30 -m 60 -X POST "${BASE}/oauth2/tokenP" \
    -H "content-type: application/json; charset=utf-8" \
    -d "{\"grant_type\":\"client_credentials\",\"appkey\":\"${KIS_APP_KEY}\",\"appsecret\":\"${KIS_APP_SECRET}\"}" 2>/dev/null)"
  TOK="$(printf '%s' "$RESP" | jq -r '.access_token // empty' 2>/dev/null)"
  if [ -n "$TOK" ]; then printf '%s' "$TOK"; exit 0; fi
  echo "tokenP attempt $i failed: $(printf '%s' "$RESP" | jq -r '(.error_code // "") + " " + (.error_description // "")' 2>/dev/null | head -c 120)" >&2
  sleep 65   # 1분 1회 제한·일시 장애 대비
done
exit 1
