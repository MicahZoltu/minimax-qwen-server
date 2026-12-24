#!/usr/bin/env bash
# Sourced by down.sh, status.sh, teardown.sh, and up.sh so the container has one owner; env.sh supplies the container name, the stop timeout, and the privileged runner.

# The docker socket belongs to root and the docker group, and Massed's Ubuntu images log in as a user outside that group, so every docker call goes through docker_cmd: the runner is decided when this file is sourced and again by bootstrap once docker is installed or its daemon started, which is what keeps a pipeline or a command substitution from re-probing the daemon for the same answer.
docker_runner() {
	if [ "$(id -u)" -eq 0 ] || docker info >/dev/null 2>&1; then
		printf 'direct'
	else
		printf 'privileged'
	fi
}

HOST_DOCKER_VIA="$(docker_runner)"

docker_cmd() {
	if [ "$HOST_DOCKER_VIA" = direct ]; then
		docker "$@"
	else
		privileged docker "$@"
	fi
}

container_running() {
	[ "$(docker_cmd inspect -f '{{.State.Running}}' "$1" 2>/dev/null)" = "true" ]
}

stop_containers() {
	if docker_cmd inspect "$TELA_CONTAINER" >/dev/null 2>&1; then
		docker_cmd stop -t "$STOP_TIMEOUT_SEC" "$TELA_CONTAINER" >/dev/null 2>&1 || true
		docker_cmd rm "$TELA_CONTAINER" >/dev/null 2>&1 || true
		printf 'stopped: %s\n' "$TELA_CONTAINER"
	else
		printf 'absent:  %s\n' "$TELA_CONTAINER"
	fi
}

remove_container() {
	docker_cmd rm -f "$TELA_CONTAINER" >/dev/null 2>&1 || true
}
