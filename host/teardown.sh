#!/usr/bin/env bash
# Teardown is best-effort and must attempt every step even when one fails, so a non-zero intermediate command must not abort it; hence no -e.
set -uo pipefail

HOST_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if ! source "$HOST_ROOT/env.sh" 2>/dev/null; then
	printf 'usage: cannot load %s/env.sh\n' "$HOST_ROOT" >&2
	exit 2
fi

STATE_FILE="$HOST_STATE_DIR/host.env"
STATUS_FILE="$HOST_STATE_DIR/status.json"

HOST_PHASE=bootstrapping
HOST_READY=false
HOST_STARTED_AT=""
HOST_UPDATED_AT=""
HOST_BOOTSTRAP_STEP=teardown
HOST_ERROR=""
HOST_DEGRADED=false
HOST_BUSY=false

if [ -f "$STATE_FILE" ]; then
	# shellcheck disable=SC1090
	. "$STATE_FILE"
fi

HOST_ERROR=""

write_state() {
	HOST_UPDATED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
	local tmp="$STATE_FILE.tmp.$$"
	{
		printf 'HOST_PHASE=%q\n' "$HOST_PHASE"
		printf 'HOST_READY=%q\n' "$HOST_READY"
		printf 'HOST_SESSION_ID=%q\n' "$HOST_SESSION_ID"
		printf 'HOST_STARTED_AT=%q\n' "$HOST_STARTED_AT"
		printf 'HOST_UPDATED_AT=%q\n' "$HOST_UPDATED_AT"
		printf 'HOST_BOOTSTRAP_STEP=%q\n' "$HOST_BOOTSTRAP_STEP"
		printf 'HOST_ERROR=%q\n' "$HOST_ERROR"
		printf 'HOST_DEGRADED=%q\n' "$HOST_DEGRADED"
		printf 'HOST_BUSY=%q\n' "$HOST_BUSY"
	} >"$tmp" 2>/dev/null || {
		rm -f "$tmp"
		return 1
	}
	mv -f "$tmp" "$STATE_FILE" 2>/dev/null || {
		rm -f "$tmp"
		return 1
	}
	return 0
}

signal_status() {
	local tmp="$STATUS_FILE.tmp.$$"
	rm -f "$STATUS_FILE" 2>/dev/null || true
	if bash "$HOST_ROOT/status.sh" --json >"$tmp" 2>/dev/null; then
		if [ -s "$tmp" ]; then
			mv -f "$tmp" "$STATUS_FILE" 2>/dev/null || rm -f "$tmp"
		else
			rm -f "$tmp"
		fi
	else
		rm -f "$tmp"
	fi
}

mkdir -p "$HOST_STATE_DIR" 2>/dev/null || true

HOST_PHASE=draining
HOST_READY=false
write_state || true
signal_status

for ctr in "$COMFY_CONTAINER"; do
	if docker inspect "$ctr" >/dev/null 2>&1; then
		docker stop -t "$STOP_TIMEOUT_SEC" "$ctr" >/dev/null 2>&1 || true
		docker rm "$ctr" >/dev/null 2>&1 || true
		printf 'stopped: %s\n' "$ctr"
	fi
done

HOST_PHASE=torn_down
HOST_READY=false
write_state || true
signal_status

printf 'teardown complete; control plane may terminate the instance\n'
