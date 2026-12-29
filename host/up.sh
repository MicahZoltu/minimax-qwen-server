#!/usr/bin/env bash
set -euo pipefail

HOST_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HOST_ROOT/env.sh"
source "$HOST_ROOT/state.sh"
source "$HOST_ROOT/containers.sh"

reload_host_state_engine_values "$STATE_FILE"

usage() {
	printf 'usage: %s [tela]\n' "$(basename "$0")" >&2
	exit 2
}

if [ "$#" -gt 1 ]; then
	usage
fi

case "${1:-tela}" in
tela) ;;
*) usage ;;
esac

mkdir -p "$MODEL_DIR"

assert_running() {
	local ctr="$1"
	sleep 3
	if ! container_running "$ctr"; then
		printf 'ERROR: container %s is not running; last log lines:\n' "$ctr" >&2
		docker_cmd logs --tail 40 "$ctr" >&2 2>&1 || true
		exit 1
	fi
}

start_tela() {
	if [ -z "$TELA_API_KEY" ]; then
		printf 'ERROR: TELA_API_KEY is not set; refusing to start an unauthenticated engine\n' >&2
		exit 1
	fi
	local serve_args=()
	local serve_args_text
	if ! serve_args_text="$(tela_serve_args 2>&1)"; then
		printf 'ERROR: %s\n' "$(failure_excerpt "$serve_args_text")" >&2
		exit 1
	fi
	mapfile -t serve_args <<<"$serve_args_text"
	remove_container
	docker_cmd run -d --name "$TELA_CONTAINER" \
		--gpus "device=${GPU_ID}" \
		-p "127.0.0.1:${TELA_PORT}:80" \
		-e "TELA_MODELS=$TELA_MODELS" \
		-v "$MODEL_DIR:$TELA_MODELS" \
		"$TELA_IMAGE" \
		"${serve_args[@]}"
	assert_running "$TELA_CONTAINER"
}

start_tela
