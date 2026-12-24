#!/usr/bin/env bash
# Sourced by bootstrap.sh and teardown.sh so every writer preserves the state schema, including the engine API key up.sh reloads, and refreshes status.json the same way.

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
	local state_file="$1"
	HOST_UPDATED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
	local tmp="$state_file.tmp.$$"
	{
		printf 'HOST_PHASE=%q\n' "$HOST_PHASE"
		printf 'HOST_READY=%q\n' "$HOST_READY"
		printf 'HOST_SESSION_ID=%q\n' "$HOST_SESSION_ID"
		printf 'HOST_STARTED_AT=%q\n' "$HOST_STARTED_AT"
		printf 'HOST_UPDATED_AT=%q\n' "$HOST_UPDATED_AT"
		printf 'HOST_BOOTSTRAP_STEP=%q\n' "$HOST_BOOTSTRAP_STEP"
		printf 'HOST_ERROR=%q\n' "$HOST_ERROR"
		printf 'TELA_API_KEY=%q\n' "$TELA_API_KEY"
	} >"$tmp" 2>/dev/null || {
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
