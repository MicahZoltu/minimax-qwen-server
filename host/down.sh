#!/usr/bin/env bash
set -euo pipefail

HOST_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HOST_ROOT/env.sh"

for ctr in "$COMFY_CONTAINER" "$QWEN_CONTAINER" "$H3_CONTAINER"; do
	if docker inspect "$ctr" >/dev/null 2>&1; then
		docker stop -t "$STOP_TIMEOUT_SEC" "$ctr" >/dev/null 2>&1 || true
		docker rm "$ctr" >/dev/null 2>&1 || true
		printf 'stopped: %s\n' "$ctr"
	else
		printf 'absent:  %s\n' "$ctr"
	fi
done
