#!/usr/bin/env bash
# Sourced by bootstrap.sh, teardown.sh, and up.sh so every writer preserves the state schema, including the engine API key and the engine launch values up.sh reloads, and refreshes status.json the same way.

# The values write_host_state persists for the engine launch up.sh reloads, named once here so the writer and the reload cannot drift apart.
HOST_STATE_ENGINE_NAMES=(TELA_API_KEY TELA_LORA_DOWNLOAD TELA_LORA_STRENGTH TELA_SAMPLER TELA_SIGMA_KNOTS TELA_STEPS TELA_SHIFT TELA_CFG)

# The launch values the control plane always sets as one coherent group, reloaded together so a hand-run up.sh cannot pair one launch's link with another launch's sampler.
HOST_STATE_LAUNCH_NAMES=(TELA_LORA_DOWNLOAD TELA_LORA_STRENGTH TELA_SAMPLER TELA_SIGMA_KNOTS TELA_STEPS TELA_SHIFT TELA_CFG)

# Fills the launch values the caller left empty from the state file, so a run that did not receive the launch's injected variables still starts the engine with them; the launch values are taken as one group keyed on TELA_LORA_DOWNLOAD alone, so a caller that passed only a link fails the serve-args check; TELA_API_KEY is filled on its own because it is independent.
reload_host_state_engine_values() {
	local state_file="$1" name value
	[ -f "$state_file" ] || return 0
	local names=()
	if [ -z "${TELA_API_KEY:-}" ]; then
		names+=(TELA_API_KEY)
	fi
	if [ -z "${TELA_LORA_DOWNLOAD:-}" ]; then
		names+=("${HOST_STATE_LAUNCH_NAMES[@]}")
	fi
	for name in "${names[@]}"; do
		value="$(set +eu; . "$state_file" >/dev/null 2>&1 || exit 0; printf '%s' "${!name:-}")"
		printf -v "$name" '%s' "$value"
	done
}

# The control plane reads host.env over SSH as the login user, so a payload that is still root hands the file to that account; the state directory itself was handed over before the first write, and a payload that runs as the login user owns the file already.
hand_state_file_to_login_user() {
	local file="$1" owner
	owner="$(login_user_owner)"
	if [ -z "$owner" ]; then
		return 0
	fi
	chown "$owner" "$file" 2>/dev/null || return 1
	return 0
}

write_host_state() {
	local state_file="$1" name
	HOST_UPDATED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
	local tmp="$state_file.tmp.$$"
	# The file carries TELA_API_KEY, so it is created under a tight umask: written under the ambient one, it would stay readable to others for the moment before a chmod made it private.
	(
		umask 077
		{
			printf 'HOST_PHASE=%q\n' "$HOST_PHASE"
			printf 'HOST_READY=%q\n' "$HOST_READY"
			printf 'HOST_SESSION_ID=%q\n' "$HOST_SESSION_ID"
			printf 'HOST_STARTED_AT=%q\n' "$HOST_STARTED_AT"
			printf 'HOST_UPDATED_AT=%q\n' "$HOST_UPDATED_AT"
			printf 'HOST_BOOTSTRAP_STEP=%q\n' "$HOST_BOOTSTRAP_STEP"
			printf 'HOST_ERROR=%q\n' "$HOST_ERROR"
			for name in "${HOST_STATE_ENGINE_NAMES[@]}"; do
				printf '%s=%q\n' "$name" "${!name}"
			done
		} >"$tmp"
	) 2>/dev/null || {
		rm -f "$tmp"
		return 1
	}
	chmod 600 "$tmp" 2>/dev/null || {
		rm -f "$tmp"
		return 1
	}
	mv -f "$tmp" "$state_file" 2>/dev/null || {
		rm -f "$tmp"
		return 1
	}
	hand_state_file_to_login_user "$state_file" || return 1
	return 0
}

signal_status() {
	local tmp="$STATUS_FILE.tmp.$$"
	rm -f "$STATUS_FILE" 2>/dev/null || true
	if bash "$HOST_ROOT/status.sh" --json >"$tmp" 2>/dev/null; then
		if [ -s "$tmp" ] && mv -f "$tmp" "$STATUS_FILE" 2>/dev/null; then
			hand_state_file_to_login_user "$STATUS_FILE" || true
		else
			rm -f "$tmp"
		fi
	else
		rm -f "$tmp"
	fi
}
