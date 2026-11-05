#!/usr/bin/env bash
# status.sh must always emit JSON even when a probe (nvidia-smi, curl, docker) fails, so a non-zero intermediate command must not abort it; hence no -e.
set -uo pipefail

HOST_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HOST_ROOT/env.sh"

MODE=json
while [ "$#" -gt 0 ]; do
	case "$1" in
	--json) MODE=json ;;
	--pretty) MODE=pretty ;;
	--guard) MODE=guard ;;
	-h | --help)
		printf 'usage: %s [--json|--pretty|--guard]\n' "$(basename "$0")"
		exit 0
		;;
	*)
		printf 'usage: %s [--json|--pretty|--guard]\n' "$(basename "$0")" >&2
		exit 2
		;;
	esac
	shift
done

STATE_FILE="$HOST_STATE_DIR/host.env"

HOST_PHASE=bootstrapping
HOST_READY=false
HOST_STARTED_AT=""
HOST_UPDATED_AT=""
HOST_BOOTSTRAP_STEP=start
HOST_ERROR=""
HOST_VOLUME_NAME="$VOLUME_NAME"
HOST_VOLUME_MOUNTED=false
HOST_VOLUME_POPULATED=false
HOST_VOLUME_SYNCED_AT=""
HOST_VOLUME_STATE=""
HOST_VOLUME_POPULATED_AT=""
HOST_VOLUME_POPULATE_STEP=""
HOST_VOLUME_POPULATE_INDEX=""
HOST_VOLUME_POPULATE_TOTAL=""
HOST_DEGRADED=false
HOST_BUSY=false

if [ -f "$STATE_FILE" ]; then
	# shellcheck disable=SC1090
	. "$STATE_FILE"
fi

json_escape() {
	printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g' | tr -d '\000-\037'
}

gpu_name() {
	nvidia-smi --id="$H3_GPU" --query-gpu=name --format=csv,noheader 2>/dev/null | sed 's/^ *//; s/ *$//'
}

gpu_total_used_mb() {
	nvidia-smi --id="$H3_GPU" --query-gpu=memory.used --format=csv,noheader,nounits 2>/dev/null | tr -d ' '
}

gpu_total_mb() {
	nvidia-smi --id="$H3_GPU" --query-gpu=memory.total --format=csv,noheader,nounits 2>/dev/null | tr -d ' '
}

container_running() {
	[ "$(docker inspect -f '{{.State.Running}}' "$1" 2>/dev/null)" = "true" ]
}

MODEL_RUNNING=false
MODEL_HEALTH=down

probe_model() {
	local ctr="$1" path="$2" port="$3"
	MODEL_RUNNING=false
	MODEL_HEALTH=down
	if container_running "$ctr"; then
		MODEL_RUNNING=true
		if curl -sf -m 3 "http://127.0.0.1:${port}${path}" >/dev/null 2>&1; then
			MODEL_HEALTH=ok
		else
			MODEL_HEALTH=starting
		fi
	fi
}

is_nonnegative_integer() {
	case "$1" in
	'' | *[!0-9]*) return 1 ;;
	esac
	return 0
}

guard_check() {
	local used="$1"
	if ! is_nonnegative_integer "$used"; then
		printf 'WARN: GPU %s memory usage unavailable; refusing work\n' "$H3_GPU" >&2
		return 1
	fi
	if [ "$used" -gt "$GPU_WARN_MB" ]; then
		printf 'WARN: GPU %s at %s MiB > %s MiB\n' "$H3_GPU" "$used" "$GPU_WARN_MB" >&2
		return 1
	fi
	return 0
}

if [ "$MODE" = guard ]; then
	guard_check "$(gpu_total_used_mb)"
	exit $?
fi

GPU_NAME="$(gpu_name)"
TOTAL_USED_MB="$(gpu_total_used_mb)"
TOTAL_TOTAL_MB="$(gpu_total_mb)"

USED_MB=0
if is_nonnegative_integer "$TOTAL_USED_MB"; then
	USED_MB="$TOTAL_USED_MB"
fi
USED_GB="$(awk -v m="$USED_MB" 'BEGIN { printf "%.1f", m / 1024 }')"
TOTAL_MB=0
if is_nonnegative_integer "$TOTAL_TOTAL_MB"; then
	TOTAL_MB="$TOTAL_TOTAL_MB"
fi

GUARD_OK=true
if ! guard_check "$TOTAL_USED_MB" >/dev/null 2>&1; then
	GUARD_OK=false
fi

MOUNTED=false
POPULATED=false
if command -v mountpoint >/dev/null 2>&1 && [ -n "$PERSISTENT_MOUNT" ] && mountpoint -q "$PERSISTENT_MOUNT" 2>/dev/null; then
	MOUNTED=true
	if volume_is_populated; then
		POPULATED=true
	fi
fi

VOLUME_STATE="$HOST_VOLUME_STATE"
if [ -z "$VOLUME_STATE" ]; then
	if [ "$POPULATED" = true ]; then
		VOLUME_STATE=populated
	else
		VOLUME_STATE=empty
	fi
fi
VOLUME_POPULATED_AT="$HOST_VOLUME_POPULATED_AT"
if [ -z "$VOLUME_POPULATED_AT" ] && [ "$POPULATED" = true ]; then
	VOLUME_POPULATED_AT="$(read_manifest_populated_at)"
fi

DOCKER_AVAILABLE=false
DOCKER_RUNTIME=""
if command -v docker >/dev/null 2>&1; then
	DOCKER_AVAILABLE=true
	if docker info 2>/dev/null | grep -qi nvidia; then
		DOCKER_RUNTIME=nvidia
	fi
fi

probe_model "$H3_CONTAINER" /health "$H3_PORT"
H3_RUNNING="$MODEL_RUNNING"
H3_HEALTH="$MODEL_HEALTH"
probe_model "$QWEN_CONTAINER" /health "$QWEN_PORT"
QWEN_RUNNING="$MODEL_RUNNING"
QWEN_HEALTH="$MODEL_HEALTH"
probe_model "$COMFY_CONTAINER" /system_stats "$COMFY_PORT"
COMFY_RUNNING="$MODEL_RUNNING"
COMFY_HEALTH="$MODEL_HEALTH"

CONTAINERS_RUNNING=0
for running in "$H3_RUNNING" "$QWEN_RUNNING" "$COMFY_RUNNING"; do
	if [ "$running" = true ]; then
		CONTAINERS_RUNNING=$((CONTAINERS_RUNNING + 1))
	fi
done

FREE_KB="$(df -Pk "${WORK_DIR:-/}" 2>/dev/null | awk 'NR==2 { print $4 }')"
TOTAL_KB="$(df -Pk "${WORK_DIR:-/}" 2>/dev/null | awk 'NR==2 { print $2 }')"
FREE_GB=$(( ${FREE_KB:-0} / 1024 / 1024 ))
TOTAL_GB=$(( ${TOTAL_KB:-0} / 1024 / 1024 ))

PENDING=""
if [ -d "$OUTPUT_DIR" ]; then
	for dir in "$OUTPUT_DIR"/*/; do
		[ -d "$dir" ] || continue
		session="$(basename "$dir")"
		if [ ! -f "$PERSISTENT_MOUNT/outputs/$session/.complete" ]; then
			PENDING="${PENDING}${PENDING:+,}\"$(json_escape "$session")\""
		fi
	done
fi

model_json() {
	local name="$1" ctr="$2" port="$3" running="$4" health="$5"
	printf '{"name":"%s","container":"%s","port":%s,"running":%s,"health":"%s","vram_used_mb":%s,"vram_used_gb":%s}' \
		"$(json_escape "$name")" "$(json_escape "$ctr")" "$port" "$running" "$(json_escape "$health")" "$USED_MB" "$USED_GB"
}

H3_JSON="$(model_json h3 "$H3_CONTAINER" "$H3_PORT" "$H3_RUNNING" "$H3_HEALTH")"
QWEN_JSON="$(model_json qwen-image "$QWEN_CONTAINER" "$QWEN_PORT" "$QWEN_RUNNING" "$QWEN_HEALTH")"
COMFY_JSON="$(model_json comfy "$COMFY_CONTAINER" "$COMFY_PORT" "$COMFY_RUNNING" "$COMFY_HEALTH")"

if [ -n "$HOST_ERROR" ]; then
	ERROR_JSON="\"$(json_escape "$HOST_ERROR")\""
else
	ERROR_JSON=null
fi
if [ -n "$HOST_VOLUME_SYNCED_AT" ]; then
	SYNCED_JSON="\"$(json_escape "$HOST_VOLUME_SYNCED_AT")\""
else
	SYNCED_JSON=null
fi
if [ -n "$VOLUME_POPULATED_AT" ]; then
	POPULATED_AT_JSON="\"$(json_escape "$VOLUME_POPULATED_AT")\""
else
	POPULATED_AT_JSON=null
fi
if [ -n "$HOST_VOLUME_POPULATE_STEP" ] && [ -n "$HOST_VOLUME_POPULATE_TOTAL" ]; then
	PROGRESS_JSON="{ \"step\": \"$(json_escape "$HOST_VOLUME_POPULATE_STEP")\", \"index\": ${HOST_VOLUME_POPULATE_INDEX:-0}, \"total\": ${HOST_VOLUME_POPULATE_TOTAL:-0} }"
else
	PROGRESS_JSON=null
fi

ADMIT=false
if [ "$HOST_READY" = true ] && [ "$GUARD_OK" = true ]; then
	ADMIT=true
fi

NOW="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
[ -n "$HOST_STARTED_AT" ] || HOST_STARTED_AT="$NOW"
[ -n "$HOST_UPDATED_AT" ] || HOST_UPDATED_AT="$NOW"

if [ "$MODE" = pretty ]; then
	printf 'phase:      %s\n' "$HOST_PHASE"
	printf 'ready:      %s\n' "$HOST_READY"
	printf 'degraded:   %s\n' "$HOST_DEGRADED"
	printf 'session:    %s\n' "$HOST_SESSION_ID"
	printf 'step:       %s\n' "$HOST_BOOTSTRAP_STEP"
	printf 'guard_ok:   %s\n' "$GUARD_OK"
	printf 'admit:      %s\n' "$ADMIT"
	printf 'volume:     %s mounted=%s populated=%s state=%s\n' "$HOST_VOLUME_NAME" "$MOUNTED" "$POPULATED" "$VOLUME_STATE"
	printf 'disk:       %s GB free / %s GB total\n' "$FREE_GB" "$TOTAL_GB"
	printf '%-12s %-12s %-6s %-7s %s\n' NAME CONTAINER PORT RUNNING HEALTH
	printf '%-12s %-12s %-6s %-7s %s\n' h3 "$H3_CONTAINER" "$H3_PORT" "$H3_RUNNING" "$H3_HEALTH"
	printf '%-12s %-12s %-6s %-7s %s\n' qwen-image "$QWEN_CONTAINER" "$QWEN_PORT" "$QWEN_RUNNING" "$QWEN_HEALTH"
	printf '%-12s %-12s %-6s %-7s %s\n' comfy "$COMFY_CONTAINER" "$COMFY_PORT" "$COMFY_RUNNING" "$COMFY_HEALTH"
	printf '\nGPU utilisation:\n'
	nvidia-smi --query-gpu=index,name,memory.used,memory.total,utilization.gpu --format=csv 2>/dev/null || true
	exit 0
fi

cat <<EOF
{
	"host": {
		"schema_version": 1,
		"phase": "$HOST_PHASE",
		"ready": $HOST_READY,
		"degraded": $HOST_DEGRADED,
		"session_id": "$(json_escape "$HOST_SESSION_ID")",
		"started_at": "$(json_escape "$HOST_STARTED_AT")",
		"updated_at": "$(json_escape "$HOST_UPDATED_AT")",
		"bootstrap_step": "$(json_escape "$HOST_BOOTSTRAP_STEP")",
		"error": $ERROR_JSON,
		"volume": { "name": "$(json_escape "$HOST_VOLUME_NAME")", "mounted": $MOUNTED, "populated": $POPULATED, "state": "$(json_escape "$VOLUME_STATE")", "populated_at": $POPULATED_AT_JSON, "synced_at": $SYNCED_JSON, "progress": $PROGRESS_JSON },
		"docker": { "available": $DOCKER_AVAILABLE, "runtime": "$(json_escape "$DOCKER_RUNTIME")", "containers_running": $CONTAINERS_RUNNING },
		"disk": { "local_free_gb": $FREE_GB, "local_total_gb": $TOTAL_GB },
		"queue": { "guard_ok": $GUARD_OK, "busy": $HOST_BUSY, "admit": $ADMIT },
		"outputs": { "pending_sessions": [$PENDING] }
	},
	"gpus": [
		{ "index": $H3_GPU, "name": "$(json_escape "$GPU_NAME")", "vram_total_mb": $TOTAL_MB, "vram_used_mb": $USED_MB }
	],
	"models": [
		$H3_JSON,
		$QWEN_JSON,
		$COMFY_JSON
	]
}
EOF
exit 0
