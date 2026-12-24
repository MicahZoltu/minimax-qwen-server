#!/usr/bin/env bash
# Sourced by bootstrap.sh and status.sh so the readiness wait and the status probe ask the engine the same endpoint with the same key and accept only the same answer.

engine_health_probe() {
	local -a auth=()
	if [ -n "${TELA_API_KEY:-}" ]; then
		auth=(-H "Authorization: Bearer ${TELA_API_KEY}")
	fi
	curl -sf -m 3 "${auth[@]}" "http://127.0.0.1:${TELA_PORT}/health" 2>/dev/null
}

# The readiness rule the control plane's admission check reads from the same document: the engine answers with a status of ok.
engine_health_body_ready() {
	grep -Eq '"status"[[:space:]]*:[[:space:]]*"ok"' <<<"${1-}"
}

engine_health_ready() {
	engine_health_body_ready "$(engine_health_probe)"
}
