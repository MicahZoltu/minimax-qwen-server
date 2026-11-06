#!/usr/bin/env bash
set -euo pipefail

HOST_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HOST_ROOT/env.sh"

usage() {
	printf 'usage: %s [comfy]\n' "$(basename "$0")" >&2
	exit 2
}

if [ "$#" -gt 1 ]; then
	usage
fi

case "${1:-comfy}" in
comfy) ;;
*) usage ;;
esac

mkdir -p "$MODEL_DIR" "$OUTPUT_DIR" "$LOG_DIR" "$COMFY_WORK_DIR" "$COMFY_INPUT_DIR"

assert_running() {
	local ctr="$1"
	sleep 3
	if [ "$(docker inspect -f '{{.State.Running}}' "$ctr" 2>/dev/null)" != "true" ]; then
		printf 'ERROR: container %s is not running; last log lines:\n' "$ctr" >&2
		docker logs --tail 40 "$ctr" >&2 2>&1 || true
		exit 1
	fi
}

start_comfy() {
	local cfg_mount=()
	if [ -d "$COMFY_CONFIG_DIR" ]; then
		cfg_mount=(-v "$COMFY_CONFIG_DIR":/comfy-config:ro)
	fi
	docker rm -f "$COMFY_CONTAINER" >/dev/null 2>&1 || true
	docker run -d --name "$COMFY_CONTAINER" \
		--gpus "device=${GPU_ID}" \
		--ipc=host --shm-size=16g \
		-e PYTORCH_CUDA_ALLOC_CONF=expandable_segments:True \
		-p "127.0.0.1:${COMFY_PORT}:${COMFY_PORT}" \
		-v "$MODEL_DIR":/opt/ComfyUI/models:ro \
		-v "$COMFY_INPUT_DIR":/opt/ComfyUI/input \
		-v "$OUTPUT_DIR":/outputs \
		-v "$COMFY_WORK_DIR":/opt/ComfyUI/user \
		"${cfg_mount[@]}" \
		"$COMFY_IMAGE" \
		python3 main.py --listen 0.0.0.0 --port "$COMFY_PORT" --output-directory /outputs --highvram
	assert_running "$COMFY_CONTAINER"
}

start_comfy
