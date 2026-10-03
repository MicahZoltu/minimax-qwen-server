#!/usr/bin/env bash
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/../env.sh"

BASE="https://127.0.0.1:$H3BENCH_WEB_PORT"
COOKIE="$(mktemp)"
trap 'rm -f "$COOKIE"' EXIT

if [ -f "$H3BENCH_SECRETS/tls.crt" ]; then
	CURL_TLS=(--cacert "$H3BENCH_SECRETS/tls.crt")
else
	CURL_TLS=(-k)
fi

ARMS=""
CASES=""
RUNS=""

usage() {
	echo "usage: $0 [--arms a,b] [--cases x,y] [--runs n]" >&2
	exit 2
}

while [ $# -gt 0 ]; do
	case "$1" in
		--arms) ARMS="${2:-}"; shift 2 ;;
		--cases) CASES="${2:-}"; shift 2 ;;
		--runs) RUNS="${2:-}"; shift 2 ;;
		-h|--help) usage ;;
		*) usage ;;
	esac
done

if ! curl -s "${CURL_TLS[@]}" "$BASE/healthz" >/dev/null 2>&1; then
	echo "ERROR: h3bench web API is not reachable at $BASE." >&2
	echo "Start it with bootstrap.sh (or systemctl start h3bench-web), then open the web UI." >&2
	exit 1
fi

PASSWORD="${H3BENCH_PASSWORD:-}"
if [ -z "$PASSWORD" ]; then
	printf 'h3bench password: '
	IFS= read -rs PASSWORD
	printf '\n'
fi

login_body="$(printf '%s' "$PASSWORD" | jq -Rsc '{password: .}')"
if ! printf '%s' "$login_body" | curl -s "${CURL_TLS[@]}" -c "$COOKIE" -X POST "$BASE/api/login" \
	-H 'Content-Type: application/json' -H 'X-H3Bench: 1' \
	--data-binary @- >/dev/null 2>&1; then
	echo "ERROR: login request failed." >&2
	exit 1
fi

if [ "$(curl -s "${CURL_TLS[@]}" -b "$COOKIE" "$BASE/api/session" | jq -r '.authenticated // false')" != "true" ]; then
	echo "ERROR: authentication failed; check the password." >&2
	exit 1
fi

body="$(jq -nc \
	--arg arms "$ARMS" --arg cases "$CASES" --arg runs "$RUNS" \
	'{arms: (if $arms == "" then null else ($arms | split(",")) end),
	  cases: (if $cases == "" then null else ($cases | split(",")) end),
	  runs: (if $runs == "" then null else ($runs | tonumber) end)}')"

start_response="$(curl -s "${CURL_TLS[@]}" -b "$COOKIE" -X POST "$BASE/api/benchmark/start" \
	-H 'Content-Type: application/json' -H 'X-H3Bench: 1' \
	--data "$body")"
job_id="$(printf '%s' "$start_response" | jq -r '.id // .jobId // empty' 2>/dev/null || true)"
if [ -z "$job_id" ]; then
	echo "ERROR: could not start benchmark: $start_response" >&2
	exit 1
fi
echo "started benchmark job $job_id"

offset=0
while :; do
	page="$(curl -s "${CURL_TLS[@]}" -b "$COOKIE" "$BASE/api/jobs/$job_id/log?offset=$offset")"
	offset="$(printf '%s' "$page" | jq -r '.offset // 0' 2>/dev/null || true)"
	offset="${offset:-0}"
	printf '%s' "$page" | jq -r '.lines[]? | if type == "string" then . else ((.stream // "stdout") + ": " + (.line // "")) end' 2>/dev/null || true
	status="$(curl -s "${CURL_TLS[@]}" -b "$COOKIE" "$BASE/api/jobs/$job_id" | jq -r '.status // empty' 2>/dev/null || true)"
	case "$status" in
		completed|cancelled)
			echo "job $status"
			break
			;;
		failed|interrupted)
			echo "job $status" >&2
			exit 1
			;;
	esac
	sleep 2
done
