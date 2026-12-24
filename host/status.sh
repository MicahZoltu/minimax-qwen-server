#!/usr/bin/env bash
set -uo pipefail

HOST_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HOST_ROOT/env.sh"
source "$HOST_ROOT/containers.sh"
source "$HOST_ROOT/disk.sh"
source "$HOST_ROOT/health.sh"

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

HOST_PHASE=bootstrapping
HOST_READY=false
HOST_STARTED_AT=""
HOST_UPDATED_AT=""
HOST_BOOTSTRAP_STEP=start
HOST_ERROR=""

if [ -f "$STATE_FILE" ]; then
	. "$STATE_FILE"
fi

json_escape() {
	printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g' | tr -d '\000-\037'
}

gpu_name() {
	nvidia-smi --id="$GPU_ID" --query-gpu=name --format=csv,noheader 2>/dev/null | sed 's/^ *//; s/ *$//'
}

gpu_total_used_mb() {
	nvidia-smi --id="$GPU_ID" --query-gpu=memory.used --format=csv,noheader,nounits 2>/dev/null | tr -d ' '
}

gpu_total_mb() {
	nvidia-smi --id="$GPU_ID" --query-gpu=memory.total --format=csv,noheader,nounits 2>/dev/null | tr -d ' '
}

probe_model() {
	TELA_RUNNING=false
	TELA_HEALTH=down
	if ! container_running "$TELA_CONTAINER"; then
		return 0
	fi
	TELA_RUNNING=true
	TELA_HEALTH=starting
	if engine_health_ready; then
		TELA_HEALTH=ok
	fi
}

is_nonnegative_integer() {
	case "$1" in
	'' | *[!0-9]*) return 1 ;;
	esac
	return 0
}

# The guard answers its two refusals with different exit codes, 3 when nvidia-smi gave no usable memory reading and 1 when the GPU is over the warn threshold, so the control plane's admission reason names the failure that happened instead of reporting an unreadable GPU as hot VRAM. The control plane reads code 3 as GUARD_PROBE_FAILED_EXIT in control/src/queue/admission.ts.
guard_check() {
	local used="$1"
	if ! is_nonnegative_integer "$used"; then
		printf 'WARN: GPU %s memory usage unavailable; refusing work\n' "$GPU_ID" >&2
		return 3
	fi
	if [ "$used" -gt "$GPU_WARN_MB" ]; then
		printf 'WARN: GPU %s at %s MiB > %s MiB\n' "$GPU_ID" "$used" "$GPU_WARN_MB" >&2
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

DOCKER_AVAILABLE=false
DOCKER_RUNTIME=""
if command -v docker >/dev/null 2>&1; then
	DOCKER_AVAILABLE=true
	if docker_cmd info 2>/dev/null | grep -qi nvidia; then
		DOCKER_RUNTIME=nvidia
	fi
fi

probe_model

CONTAINERS_RUNNING=0
if [ "$TELA_RUNNING" = true ]; then
	CONTAINERS_RUNNING=1
fi

read -r FREE_GB TOTAL_GB <<<"$(disk_space_gb "${WORK_DIR:-/}")"

model_json() {
	local name="$1" ctr="$2" port="$3" running="$4" health="$5"
	printf '{"name":"%s","container":"%s","port":%s,"running":%s,"health":"%s","vram_used_mb":%s,"vram_used_gb":%s}' \
		"$(json_escape "$name")" "$(json_escape "$ctr")" "$port" "$running" "$(json_escape "$health")" "$USED_MB" "$USED_GB"
}

TELA_JSON="$(model_json tela "$TELA_CONTAINER" "$TELA_PORT" "$TELA_RUNNING" "$TELA_HEALTH")"

if [ -n "$HOST_ERROR" ]; then
	ERROR_JSON="\"$(json_escape "$HOST_ERROR")\""
else
	ERROR_JSON=null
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
	printf 'session:    %s\n' "$HOST_SESSION_ID"
	printf 'step:       %s\n' "$HOST_BOOTSTRAP_STEP"
	printf 'guard_ok:   %s\n' "$GUARD_OK"
	printf 'admit:      %s\n' "$ADMIT"
	printf 'disk:       %s GiB free / %s GiB total\n' "$FREE_GB" "$TOTAL_GB"
	printf '%-12s %-12s %-6s %-7s %s\n' NAME CONTAINER PORT RUNNING HEALTH
	printf '%-12s %-12s %-6s %-7s %s\n' tela "$TELA_CONTAINER" "$TELA_PORT" "$TELA_RUNNING" "$TELA_HEALTH"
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
		"session_id": "$(json_escape "$HOST_SESSION_ID")",
		"started_at": "$(json_escape "$HOST_STARTED_AT")",
		"updated_at": "$(json_escape "$HOST_UPDATED_AT")",
		"bootstrap_step": "$(json_escape "$HOST_BOOTSTRAP_STEP")",
		"error": $ERROR_JSON,
		"docker": { "available": $DOCKER_AVAILABLE, "runtime": "$(json_escape "$DOCKER_RUNTIME")", "containers_running": $CONTAINERS_RUNNING },
		"disk": { "local_free_gb": $FREE_GB, "local_total_gb": $TOTAL_GB },
		"queue": { "guard_ok": $GUARD_OK, "admit": $ADMIT }
	},
	"gpus": [
		{ "index": $GPU_ID, "name": "$(json_escape "$GPU_NAME")", "vram_total_mb": $TOTAL_MB, "vram_used_mb": $USED_MB }
	],
	"models": [
		$TELA_JSON
	]
}
EOF
exit 0
