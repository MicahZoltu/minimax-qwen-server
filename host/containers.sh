#!/usr/bin/env bash
# Sourced by down.sh, status.sh, teardown.sh, and up.sh so the container has one owner; env.sh supplies the container name and the stop timeout.

container_running() {
	[ "$(docker inspect -f '{{.State.Running}}' "$1" 2>/dev/null)" = "true" ]
}

stop_containers() {
	if docker inspect "$TELA_CONTAINER" >/dev/null 2>&1; then
		docker stop -t "$STOP_TIMEOUT_SEC" "$TELA_CONTAINER" >/dev/null 2>&1 || true
		docker rm "$TELA_CONTAINER" >/dev/null 2>&1 || true
		printf 'stopped: %s\n' "$TELA_CONTAINER"
	else
		printf 'absent:  %s\n' "$TELA_CONTAINER"
	fi
}

remove_container() {
	docker rm -f "$TELA_CONTAINER" >/dev/null 2>&1 || true
}
