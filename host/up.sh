#!/usr/bin/env bash
set -euo pipefail

HOST_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HOST_ROOT/env.sh"

STATE_FILE="$HOST_STATE_DIR/host.env"
if [ -z "$TELA_API_KEY" ] && [ -f "$STATE_FILE" ]; then
	# shellcheck disable=SC1090
	. "$STATE_FILE"
fi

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
	if [ "$(docker inspect -f '{{.State.Running}}' "$ctr" 2>/dev/null)" != "true" ]; then
		printf 'ERROR: container %s is not running; last log lines:\n' "$ctr" >&2
		docker logs --tail 40 "$ctr" >&2 2>&1 || true
		exit 1
	fi
}

start_tela() {
	if [ -z "$TELA_API_KEY" ]; then
		printf 'ERROR: TELA_API_KEY is not set; refusing to start an unauthenticated engine\n' >&2
		exit 1
	fi
	docker rm -f "$TELA_CONTAINER" >/dev/null 2>&1 || true
	docker run -d --name "$TELA_CONTAINER" \
		--gpus "device=${GPU_ID}" \
		-p "127.0.0.1:${TELA_PORT}:80" \
		-v "$MODEL_DIR:$TELA_MODELS" \
		"$TELA_IMAGE" \
		serve --api-key "$TELA_API_KEY" --max-body-mb "$TELA_MAX_BODY_MB"
	assert_running "$TELA_CONTAINER"
}

start_tela
