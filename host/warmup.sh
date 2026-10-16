#!/usr/bin/env bash
set -euo pipefail

HOST_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HOST_ROOT/env.sh"

json_field() {
	local key="$1"
	if command -v jq >/dev/null 2>&1; then
		jq -r --arg k "$key" 'if type == "object" then (.[$k] // empty | tostring) else empty end'
	else
		grep -o "\"${key}\"[[:space:]]*:[[:space:]]*\"[^\"]*\"" | head -n1 | sed 's/^[^:]*:[[:space:]]*"//; s/"$//'
	fi
}

H3_DURATION="$(awk -v f="$H3_FRAMES" 'BEGIN { printf "%.1f", f / 24 }')"
H3_SECONDS="$(awk -v d="$H3_DURATION" 'BEGIN { printf "%d", d + 0.5 }')"

warm_h3() {
	local body resp id status waited=0
	body="$(printf '{"model":"%s","prompt":"warmup","seconds":%s,"task":"t2va","conditions":[],"target":{"short_edge":%s,"aspect_ratio":"16:9","duration_seconds":%s},"num_inference_steps":%s,"flow_shift":12.0,"audio_flow_shift":3.0,"seed":1,"quality":"lossless"}' \
		"$H3_MODEL_ID" "$H3_SECONDS" "$H3_H" "$H3_DURATION" "$H3_STEPS")"
	resp="$(curl -sf -m 60 -X POST "http://127.0.0.1:${H3_PORT}/v1/videos" -H 'Content-Type: application/json' -d "$body" || true)"
	if [ -z "$resp" ]; then
		printf 'ERROR: H3 warmup submit failed\n' >&2
		return 1
	fi
	id="$(printf '%s' "$resp" | json_field id)"
	[ -n "$id" ] || {
		printf 'ERROR: H3 warmup response has no id: %s\n' "$resp" >&2
		return 1
	}
	while [ "$waited" -lt "$WARMUP_TIMEOUT_SEC" ]; do
		status="$(curl -sf -m 30 "http://127.0.0.1:${H3_PORT}/v1/videos/${id}" 2>/dev/null | json_field status || true)"
		case "$status" in
		completed) return 0 ;;
		failed)
			printf 'ERROR: H3 warmup job %s failed\n' "$id" >&2
			return 1
			;;
		esac
		sleep 5
		waited=$((waited + 5))
	done
	printf 'ERROR: H3 warmup job %s did not complete within %ss\n' "$id" "$WARMUP_TIMEOUT_SEC" >&2
	return 1
}

warm_qwen() {
	local body attempt=0
	body="$(printf '{"model":"%s","prompt":"warmup","size":"%sx%s","num_inference_steps":%s,"seed":1}' \
		"$QWEN_MODEL_ID" "$QWEN_W" "$QWEN_H" "$QWEN_STEPS")"
	until curl -sf -m "$WARMUP_TIMEOUT_SEC" -X POST "http://127.0.0.1:${QWEN_PORT}/v1/images/generations" \
		-H 'Content-Type: application/json' -d "$body" >/dev/null 2>&1; do
		attempt=$((attempt + 1))
		if [ "$attempt" -ge "$FETCH_RETRIES" ]; then
			printf 'ERROR: Qwen warmup failed after %s attempts\n' "$attempt" >&2
			return 1
		fi
		sleep "$FETCH_RETRY_SLEEP_SEC"
	done
	return 0
}

warm_h3
warm_qwen
