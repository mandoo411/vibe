#!/usr/bin/env bash
# KIS 접근토큰(JWT)의 exp 를 읽어 만료까지 남은 분을 출력. 읽을 수 없으면 0.
t="${1:-}"
p="$(printf '%s' "$t" | cut -d. -f2 | tr '_-' '/+')"
case $(( ${#p} % 4 )) in 2) p="${p}==";; 3) p="${p}=";; esac
exp="$(printf '%s' "$p" | base64 -d 2>/dev/null | jq -r '.exp // empty' 2>/dev/null)"
if [ -z "$exp" ]; then echo 0; exit 0; fi
now="$(date +%s)"
left=$(( (exp - now) / 60 ))
[ "$left" -lt 0 ] && left=0
echo "$left"
