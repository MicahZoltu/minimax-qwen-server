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
HOST_VOLUME_NAME="$VOLUME_NAME"
HOST_VOLUME_MOUNTED=false
HOST_VOLUME_POPULATED=false
HOST_VOLUME_SYNCED_AT=""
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
		printf 'MODELS_SOURCE=%q\n' "$MODELS_SOURCE"
		printf 'IMAGE_SOURCE=%q\n' "$IMAGE_SOURCE"
		printf 'HOST_STARTED_AT=%q\n' "$HOST_STARTED_AT"
		printf 'HOST_UPDATED_AT=%q\n' "$HOST_UPDATED_AT"
		printf 'HOST_BOOTSTRAP_STEP=%q\n' "$HOST_BOOTSTRAP_STEP"
		printf 'HOST_ERROR=%q\n' "$HOST_ERROR"
		printf 'HOST_VOLUME_NAME=%q\n' "$HOST_VOLUME_NAME"
		printf 'HOST_VOLUME_MOUNTED=%q\n' "$HOST_VOLUME_MOUNTED"
		printf 'HOST_VOLUME_POPULATED=%q\n' "$HOST_VOLUME_POPULATED"
		printf 'HOST_VOLUME_SYNCED_AT=%q\n' "$HOST_VOLUME_SYNCED_AT"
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

copy_tree() {
	local src="$1" dst="$2"
	if command -v rsync >/dev/null 2>&1; then
		rsync -a --whole-file "$src"/ "$dst"/
	else
		cp -a "$src"/. "$dst"/
	fi
}

mkdir -p "$HOST_STATE_DIR" 2>/dev/null || true

HOST_PHASE=draining
HOST_READY=false
write_state || true
signal_status

for ctr in "$COMFY_CONTAINER" "$QWEN_CONTAINER" "$H3_CONTAINER"; do
	if docker inspect "$ctr" >/dev/null 2>&1; then
		docker stop -t "$STOP_TIMEOUT_SEC" "$ctr" >/dev/null 2>&1 || true
		docker rm "$ctr" >/dev/null 2>&1 || true
		printf 'stopped: %s\n' "$ctr"
	fi
done

MOUNTED=false
if command -v mountpoint >/dev/null 2>&1 && mountpoint -q "$PERSISTENT_MOUNT" 2>/dev/null; then
	MOUNTED=true
fi
HOST_VOLUME_MOUNTED="$MOUNTED"
if [ "$MOUNTED" = true ] && [ -f "$PERSISTENT_MOUNT/manifest.json" ]; then
	HOST_VOLUME_POPULATED=true
fi

SESSION="$HOST_SESSION_ID"
SRC="$OUTPUT_DIR/$SESSION"
DST="$PERSISTENT_MOUNT/outputs/$SESSION"

COPY_OK=false
SYNC_OK=false
MARKER_OK=false
HAD_OUTPUTS=false
if [ -e "$SRC" ]; then
	HAD_OUTPUTS=true
fi
if [ "$MOUNTED" = true ] || [ "$HAD_OUTPUTS" = true ]; then
	HOST_VOLUME_SYNCED_AT=""
fi

if [ "$MOUNTED" != true ]; then
	if [ "$HAD_OUTPUTS" = true ]; then
		HOST_ERROR="persistent volume not mounted at $PERSISTENT_MOUNT; outputs not persisted"
		printf 'WARN: %s\n' "$HOST_ERROR" >&2
	fi
elif [ "$HAD_OUTPUTS" = true ]; then
	if mkdir -p "$DST" 2>/dev/null && copy_tree "$SRC" "$DST"; then
		COPY_OK=true
		printf 'copied outputs: %s -> %s\n' "$SRC" "$DST"
	else
		HOST_ERROR="output copy to $DST failed"
		printf 'WARN: %s\n' "$HOST_ERROR" >&2
		rm -f "$DST/.complete" 2>/dev/null || true
	fi
fi

if [ "$MOUNTED" = true ]; then
	if sync "$PERSISTENT_MOUNT" 2>/dev/null; then
		SYNC_OK=true
	else
		HOST_ERROR="sync of $PERSISTENT_MOUNT failed; outputs may be incomplete"
		printf 'WARN: %s\n' "$HOST_ERROR" >&2
	fi
fi

if [ "$MOUNTED" = true ] && [ "$HAD_OUTPUTS" = true ] && [ -d "$DST" ]; then
	if [ "$COPY_OK" = true ] && [ "$SYNC_OK" = true ]; then
		FILE_COUNT="$(find "$DST" -type f ! -name '.complete' ! -name '.incomplete' 2>/dev/null | wc -l | tr -d ' ')"
		TOTAL_BYTES="$(du -sb "$DST" 2>/dev/null | awk '{ print $1 }')"
		MARKER_TMP="$DST/.complete.tmp.$$"
		if printf '{"session":"%s","files":%s,"bytes":%s,"completed_at":"%s"}\n' \
			"$SESSION" "${FILE_COUNT:-0}" "${TOTAL_BYTES:-0}" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >"$MARKER_TMP" 2>/dev/null \
			&& mv -f "$MARKER_TMP" "$DST/.complete" 2>/dev/null \
			&& [ -f "$DST/.complete" ]; then
			MARKER_OK=true
		else
			rm -f "$MARKER_TMP" 2>/dev/null || true
			HOST_ERROR="completion marker write to $DST/.complete failed"
			printf 'WARN: %s\n' "$HOST_ERROR" >&2
		fi
	fi
	if [ "$MARKER_OK" = true ]; then
		rm -f "$DST/.incomplete" 2>/dev/null || true
		rm -rf "$SRC" 2>/dev/null || true
	else
		rm -f "$DST/.complete" 2>/dev/null || true
		if [ "$COPY_OK" != true ] && [ "$SYNC_OK" != true ]; then
			MARK_REASON=copy_and_sync_failed
		elif [ "$COPY_OK" != true ]; then
			MARK_REASON=copy_failed
		elif [ "$SYNC_OK" != true ]; then
			MARK_REASON=sync_failed
		else
			MARK_REASON=marker_failed
		fi
		INCOMPLETE_TMP="$DST/.incomplete.tmp.$$"
		if ! printf '{"session":"%s","reason":"%s","at":"%s"}\n' \
			"$SESSION" "$MARK_REASON" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >"$INCOMPLETE_TMP" 2>/dev/null \
			|| ! mv -f "$INCOMPLETE_TMP" "$DST/.incomplete" 2>/dev/null; then
			rm -f "$INCOMPLETE_TMP" 2>/dev/null || true
			HOST_ERROR="failed to write $DST/.incomplete after $MARK_REASON"
			printf 'WARN: %s\n' "$HOST_ERROR" >&2
		fi
	fi
fi

TEARDOWN_OK=false
if [ "$MOUNTED" = true ]; then
	if [ "$HAD_OUTPUTS" = true ] && [ "$MARKER_OK" = true ]; then
		TEARDOWN_OK=true
	elif [ "$HAD_OUTPUTS" != true ] && [ "$SYNC_OK" = true ]; then
		TEARDOWN_OK=true
	fi
elif [ "$HAD_OUTPUTS" != true ]; then
	TEARDOWN_OK=true
fi

if [ "$TEARDOWN_OK" = true ]; then
	HOST_PHASE=torn_down
	HOST_READY=false
	if [ "$MOUNTED" = true ] && [ "$SYNC_OK" = true ]; then
		HOST_VOLUME_SYNCED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
	fi
else
	HOST_PHASE=failed
	HOST_READY=false
	if [ -z "$HOST_ERROR" ]; then
		HOST_ERROR="teardown did not complete cleanly"
	fi
fi
write_state || true
signal_status

if [ "$TEARDOWN_OK" != true ]; then
	printf 'teardown failed: %s\n' "${HOST_ERROR:-teardown did not complete cleanly}" >&2
	exit 1
fi

printf 'teardown complete; control plane may terminate the instance\n'
