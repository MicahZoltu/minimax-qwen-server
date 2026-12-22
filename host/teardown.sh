#!/usr/bin/env bash
set -uo pipefail

HOST_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if ! source "$HOST_ROOT/env.sh" 2>/dev/null; then
	printf 'usage: cannot load %s/env.sh\n' "$HOST_ROOT" >&2
	exit 2
fi
source "$HOST_ROOT/state.sh"
source "$HOST_ROOT/containers.sh"

HOST_PHASE=bootstrapping
HOST_READY=false
HOST_STARTED_AT=""
HOST_UPDATED_AT=""

if [ -f "$STATE_FILE" ]; then
	. "$STATE_FILE"
fi

# Assigned after the state file is sourced, because that file carries the step the last run reached.
HOST_BOOTSTRAP_STEP=teardown
HOST_ERROR=""

mkdir -p "$HOST_STATE_DIR" 2>/dev/null || true

HOST_PHASE=draining
HOST_READY=false
write_host_state "$STATE_FILE" || true
signal_status

stop_containers

HOST_PHASE=torn_down
HOST_READY=false
write_host_state "$STATE_FILE" || true
signal_status

printf 'teardown complete; control plane may terminate the instance\n'
