#!/usr/bin/env bash
# Sourced by the other host scripts.

HOST_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export HOST_ROOT

# Massed's Ubuntu images log in as a non-root user that is outside the docker group and has passwordless sudo, so every privileged command in the payload goes through this one runner: it runs the command directly when this process is already root and otherwise through non-interactive sudo, which fails at once rather than prompting on a connection that has no terminal.
privileged() {
	if [ "$(id -u)" -eq 0 ]; then
		"$@"
	elif command -v sudo >/dev/null 2>&1; then
		sudo -n "$@"
	else
		printf 'host: %s requires root and sudo is not installed\n' "${1:-command}" >&2
		return 127
	fi
}

export WORK_DIR=/scratch
export HOST_STATE_DIR="$WORK_DIR/state"
export STATE_FILE="$HOST_STATE_DIR/host.env"
export STATUS_FILE="$HOST_STATE_DIR/status.json"

export MODEL_DIR="$WORK_DIR/models"
export SCRATCH_DIR="$WORK_DIR/scratch"
export HF_VENV_DIR="$SCRATCH_DIR/hf-venv"

export GPU_ID=0

# The digest the ghcr.io/micahzoltu/tela:latest tag was published under; control/src/constants.ts carries the same reference.
export TELA_IMAGE=ghcr.io/micahzoltu/tela:latest@sha256:11f079c045065fb80f914c9e609122c0ddeb9487a4561f6ad66706a919711d93
export TELA_PORT=8765
export TELA_CONTAINER=tela
export TELA_MODELS=/models
export TELA_CHECKPOINT=minimax_h3_ref2va_pruned_int8_convrot.safetensors
# The control plane caps a Tela request body at 300 MiB (MAX_TELA_BODY_BYTES in control/src/constants.ts), so this sits above that cap whether the engine reads the unit as a decimal or a binary megabyte, and the engine never refuses a body the façade accepted.
export TELA_MAX_BODY_MB=315
export TELA_SPARK=on
# The LoRA placement mode for the INT8 checkpoint: fold is the INT8/BF16 placement mode and NVFP4 needs branch.
export TELA_LORA_MODE=fold

# repo|repoPath|destPath, destPath relative to TELA_MODELS.
TELA_HF_DOWNLOADS=(
	"ideogram-ai/Ideogram-4.6-dev-Comfy|diffusion_models/ideogram_4.6_int8_convrot.safetensors|diffusion_models/ideogram_4.6_int8_convrot.safetensors"
	"ideogram-ai/Ideogram-4.6-dev-Comfy|text_encoders/qwen3vl_8b_int8_convrot.safetensors|text_encoders/qwen3vl_8b_int8_convrot.safetensors"
	"ideogram-ai/Ideogram-4.6-dev-Comfy|vae/flux2-vae.safetensors|vae/flux2-vae.safetensors"
	"Comfy-Org/MiniMax-H3|diffusion_models/minimax_h3_ref2va_pruned_int8_convrot.safetensors|diffusion_models/minimax_h3_ref2va_pruned_int8_convrot.safetensors"
	"Comfy-Org/MiniMax-H3|text_encoders/qwen3vl_32b_minimax_h3_int8_convrot.safetensors|text_encoders/qwen3vl_32b_minimax_h3_int8_convrot.safetensors"
	"Comfy-Org/MiniMax-H3|vae/minimax_h3_video_vae_int8_convrot.safetensors|vae/minimax_h3_video_vae_int8_convrot.safetensors"
	"Comfy-Org/MiniMax-H3|vae/minimax_h3_audio_vae_fp32.safetensors|vae/minimax_h3_audio_vae_fp32.safetensors"
)

# Injected by the control plane; not operator configuration.
# The path the control plane pushes this boot's secrets document to over SSH, which bootstrap reads HF_TOKEN and TELA_API_KEY out of.
export HOST_SECRETS_FILE="${HOST_SECRETS_FILE:-}"
export HOST_LOGIN_USER="${HOST_LOGIN_USER:-}"
export HOST_SESSION_ID="${HOST_SESSION_ID:-unknown}"
export HF_TOKEN="${HF_TOKEN:-}"
export TELA_API_KEY="${TELA_API_KEY:-}"
# repo|repoPath|destPath|revision, destPath relative to TELA_MODELS; blank when no LoRA link is set.
export TELA_LORA_DOWNLOAD="${TELA_LORA_DOWNLOAD:-}"
export TELA_LORA_STRENGTH="${TELA_LORA_STRENGTH:-}"
export TELA_SAMPLER="${TELA_SAMPLER:-}"
export TELA_SIGMA_KNOTS="${TELA_SIGMA_KNOTS:-}"
export TELA_STEPS="${TELA_STEPS:-}"
export TELA_SHIFT="${TELA_SHIFT:-}"
export TELA_CFG="${TELA_CFG:-}"

# The single place the delivered secrets document's readability is decided, so load_delivered_secrets reads the document in place only on this answer and takes the privileged copy path for anything it denies; control/test/host-env.test.ts replaces this answer to reach that branch.
delivered_secrets_readable() {
	[ -r "$1" ]
}

# The control plane is a client to this instance, so it pushes the secrets document over the SSH channel it opens outward rather than serving it on a route the instance would have to reach back to.
# The document is the shell assignment file the control plane wrote, and it is sourced the way host/state.sh's own file is; every way it can be missing or unreadable ends in a non-zero return with the reason in SECRETS_FAILURE, so the caller's fail names it.
load_delivered_secrets() {
	local source_file="${HOST_SECRETS_FILE:-}" readable_path status=0
	if [ -z "$source_file" ]; then
		SECRETS_FAILURE="HOST_SECRETS_FILE is not set"
		return 1
	fi
	if [ ! -s "$source_file" ]; then
		SECRETS_FAILURE="no secrets were delivered to ${source_file}"
		return 1
	fi
	# The control plane pushes the document as the account it SSHes in as, which is not always the login user this payload runs as, so the privileged runner reads a document this account cannot.
	readable_path="$source_file"
	if ! delivered_secrets_readable "$source_file"; then
		readable_path="$(mktemp)" || {
			SECRETS_FAILURE="could not create a temporary file to read ${source_file}"
			return 1
		}
		# The copy carries the credential, so its removal is trapped the moment the copy exists rather than resting on the lines below running: a payload that ends between the copy and the removal would otherwise leave the document in the temp directory.
		# The EXIT trap outlives this function's locals, so the path it removes is the global SECRETS_COPY, and the trap replaces any the sourcing script set.
		SECRETS_COPY="$readable_path"
		trap 'rm -f "${SECRETS_COPY:-}"' EXIT
		if ! privileged cat "$source_file" >"$readable_path" 2>/dev/null; then
			SECRETS_FAILURE="the delivered secrets document at ${source_file} is not readable"
			return 1
		fi
	fi
	. "$readable_path" || status=$?
	if [ "$readable_path" != "$source_file" ]; then
		rm -f "$readable_path"
		SECRETS_COPY=""
	fi
	if [ "$status" -ne 0 ]; then
		SECRETS_FAILURE="the delivered secrets document could not be read"
		return 1
	fi
	if [ -z "${TELA_API_KEY:-}" ]; then
		SECRETS_FAILURE="the delivered secrets document carries no TELA_API_KEY"
		return 1
	fi
	return 0
}

# Named once here so the re-exec in bootstrap.sh carries every injected variable across sudo; HOST_LOGIN_USER is absent because the re-exec sets it to the account this payload resolved, and host/state.sh names the subset it persists separately, in HOST_STATE_ENGINE_NAMES.
HOST_INJECTED_NAMES=(
	"HOST_SESSION_ID"
	"HOST_SECRETS_FILE"
	"TELA_LORA_DOWNLOAD"
	"TELA_LORA_STRENGTH"
	"TELA_SAMPLER"
	"TELA_SIGMA_KNOTS"
	"TELA_STEPS"
	"TELA_SHIFT"
	"TELA_CFG"
)

# Prints the quadruple's four fields one per line in the order TELA_LORA_DOWNLOAD carries them, so the caller reads each field back by its line; a field that is absolute or carries .. and a destination outside loras/ or naming no file under it are refused, a revision beginning with - is refused because the hf CLI would read it as an option, any control character in the value is refused because each field is read back by its line and passed to the hf CLI as an argument, and because bootstrap.sh builds $stage/$repo_path from them and moves the download to the destination under the models root; each refusal names the variable and the reason without the operator's value, because the message reaches stderr and from there the instance record that every signed-in member reads.
parse_tela_lora_download() {
	local repo repo_path dest_path revision separators
	case "$TELA_LORA_DOWNLOAD" in
	*$'\n'*)
		printf 'host: TELA_LORA_DOWNLOAD must be a single line\n' >&2
		return 1
		;;
	esac
	case "$TELA_LORA_DOWNLOAD" in
	*[[:cntrl:]]*)
		printf 'host: TELA_LORA_DOWNLOAD must not contain control characters\n' >&2
		return 1
		;;
	esac
	separators="${TELA_LORA_DOWNLOAD//[^|]/}"
	IFS='|' read -r repo repo_path dest_path revision <<<"$TELA_LORA_DOWNLOAD"
	if [ "${#separators}" -ne 3 ] || [ -z "$repo" ] || [ -z "$repo_path" ] || [ -z "$dest_path" ] || [ -z "$revision" ]; then
		printf 'host: TELA_LORA_DOWNLOAD must carry repo|repoPath|destPath|revision with a non-empty repo, repoPath, destPath, and revision\n' >&2
		return 1
	fi
	case "$repo" in
	/*)
		printf 'host: TELA_LORA_DOWNLOAD repository must be relative\n' >&2
		return 1
		;;
	*..*)
		printf 'host: TELA_LORA_DOWNLOAD repository must not carry ..\n' >&2
		return 1
		;;
	esac
	case "$repo_path" in
	/*)
		printf 'host: TELA_LORA_DOWNLOAD repository path must be relative\n' >&2
		return 1
		;;
	*..*)
		printf 'host: TELA_LORA_DOWNLOAD repository path must not carry ..\n' >&2
		return 1
		;;
	esac
	case "$dest_path" in
	/*)
		printf 'host: TELA_LORA_DOWNLOAD destination must be relative\n' >&2
		return 1
		;;
	*..*)
		printf 'host: TELA_LORA_DOWNLOAD destination must not carry ..\n' >&2
		return 1
		;;
	esac
	case "$dest_path" in
	loras/*) ;;
	*)
		printf 'host: TELA_LORA_DOWNLOAD destination must be under loras/\n' >&2
		return 1
		;;
	esac
	if [ -z "${dest_path#loras/}" ]; then
		printf 'host: TELA_LORA_DOWNLOAD destination must name a file under loras/\n' >&2
		return 1
	fi
	case "$revision" in
	-*)
		printf 'host: TELA_LORA_DOWNLOAD revision must not begin with -\n' >&2
		return 1
		;;
	esac
	printf '%s\n' "$repo" "$repo_path" "$dest_path" "$revision"
}

# The serve argv is printed one argument per line so an argument's spaces survive the caller reading it back as an array, so a value carrying a newline or any other control character would split into two arguments and a value beginning with - would be read as the next engine option; each is refused with the name of the variable that carried the value and without the value itself.
require_serve_arg_value() {
	local name="$1" value="$2"
	case "$value" in
	-*)
		printf 'host: %s must not begin with -\n' "$name" >&2
		return 1
		;;
	esac
	case "$value" in
	*$'\n'*)
		printf 'host: %s must be a single line\n' "$name" >&2
		return 1
		;;
	esac
	case "$value" in
	*[[:cntrl:]]*)
		printf 'host: %s must not contain control characters\n' "$name" >&2
		return 1
		;;
	esac
	return 0
}

# Prints the engine serve argv, one argument per line so an argument's spaces survive when the caller captures it as an array; the line-delimited encoding means each printed value must be a single line carrying no control character and no value may read as an option, which parse_tela_lora_download refuses for TELA_LORA_DOWNLOAD and require_serve_arg_value refuses for TELA_LORA_STRENGTH, TELA_SAMPLER, TELA_SIGMA_KNOTS, TELA_STEPS, TELA_SHIFT, and TELA_CFG.
# --lora is always passed when a link is set, while --sampler, --knots, --steps, --shift, and --cfg are passed only when their injected value is non-empty, because a blank value is how the operator leaves that flag off the engine command.
# The TELA_STEPS and TELA_SIGMA_KNOTS refusal runs before the blank-link return, so a run that sets both is refused whether or not a link is set instead of dropping both flags, while a blank link still passes none of the tuning flags.
tela_serve_args() {
	local args=(serve --checkpoint "$TELA_CHECKPOINT" --api-key "$TELA_API_KEY" --max-body-mb "$TELA_MAX_BODY_MB" --spark "$TELA_SPARK")
	local fields_text fields dest_path
	if [ -n "$TELA_SIGMA_KNOTS" ] && [ -n "$TELA_STEPS" ]; then
		printf 'host: TELA_STEPS and TELA_SIGMA_KNOTS must not both be set\n' >&2
		return 1
	fi
	if [ -z "$TELA_LORA_DOWNLOAD" ]; then
		printf '%s\n' "${args[@]}"
		return 0
	fi
	if ! fields_text="$(parse_tela_lora_download)"; then
		return 1
	fi
	mapfile -t fields <<<"$fields_text"
	dest_path="${fields[2]}"
	if [ -z "$TELA_LORA_STRENGTH" ]; then
		printf 'host: TELA_LORA_STRENGTH must be set when TELA_LORA_DOWNLOAD is set\n' >&2
		return 1
	fi
	require_serve_arg_value TELA_LORA_STRENGTH "$TELA_LORA_STRENGTH" || return 1
	args+=(--lora "$TELA_MODELS/$dest_path:$TELA_LORA_STRENGTH:$TELA_LORA_MODE")
	if [ -n "$TELA_SAMPLER" ]; then
		require_serve_arg_value TELA_SAMPLER "$TELA_SAMPLER" || return 1
		args+=(--sampler "$TELA_SAMPLER")
	fi
	if [ -n "$TELA_SIGMA_KNOTS" ]; then
		require_serve_arg_value TELA_SIGMA_KNOTS "$TELA_SIGMA_KNOTS" || return 1
		args+=(--knots "$TELA_SIGMA_KNOTS")
	fi
	if [ -n "$TELA_STEPS" ]; then
		require_serve_arg_value TELA_STEPS "$TELA_STEPS" || return 1
		args+=(--steps "$TELA_STEPS")
	fi
	if [ -n "$TELA_SHIFT" ]; then
		require_serve_arg_value TELA_SHIFT "$TELA_SHIFT" || return 1
		args+=(--shift "$TELA_SHIFT")
	fi
	if [ -n "$TELA_CFG" ]; then
		require_serve_arg_value TELA_CFG "$TELA_CFG" || return 1
		args+=(--cfg "$TELA_CFG")
	fi
	printf '%s\n' "${args[@]}"
	return 0
}

# The first launch after a fresh deployment has no instance record to report a login user from, so the payload falls back to the account Massed injected its launch key into: a regular account (uid at least 1000, never the 65534 nobody) whose authorized_keys is non-empty. The newest key file wins, because that is the key written at this launch, and byte order on the account name settles a tie between two files written within the same second.
discover_login_user() {
	local passwd="${1:-/etc/passwd}" account _password uid _gid _gecos home _shell keys mtime
	local candidates=() ordered=()
	while IFS=: read -r account _password uid _gid _gecos home _shell; do
		case "$uid" in ''|*[!0-9]*) continue ;; esac
		if [ "$uid" -lt 1000 ] || [ "$uid" -eq 65534 ] || [ -z "$home" ]; then
			continue
		fi
		keys="$home/.ssh/authorized_keys"
		if [ ! -s "$keys" ]; then
			continue
		fi
		mtime="$(stat -c %Y -- "$keys" 2>/dev/null || true)"
		if [ -z "$mtime" ]; then
			continue
		fi
		candidates+=("$mtime"$'\t'"$account")
	done <"$passwd"
	if [ "${#candidates[@]}" -eq 0 ]; then
		return 0
	fi
	mapfile -t ordered < <(printf '%s\n' "${candidates[@]}" | LC_ALL=C sort -t $'\t' -k1,1nr -k2,2)
	printf '%s' "${ordered[0]#*$'\t'}"
}

# The account this payload hands its files to: the login user the control plane injected whenever that names a real non-root account, and the discovered account otherwise.
login_user_name() {
	local user="${HOST_LOGIN_USER:-}" uid
	if [ -n "$user" ]; then
		uid="$(id -u -- "$user" 2>/dev/null || true)"
		if [ -n "$uid" ] && [ "$uid" -ne 0 ]; then
			printf '%s' "$user"
			return 0
		fi
	fi
	discover_login_user
}

# Massed starts the payload from the instance's startup command, so it may run as root while the control plane SSHes in as the instance's own login user; the owner is the uid:gid this process must hand its files to, and it is empty unless this process is root and the login user names a different existing account, which is what keeps a payload already running as that user from switching again.
login_user_owner() {
	local user uid gid
	if [ "$(id -u)" -ne 0 ]; then
		return 0
	fi
	user="$(login_user_name)"
	if [ -z "$user" ]; then
		return 0
	fi
	uid="$(id -u -- "$user" 2>/dev/null || true)"
	gid="$(id -g -- "$user" 2>/dev/null || true)"
	if [ -z "$uid" ] || [ -z "$gid" ] || [ "$uid" -eq 0 ]; then
		return 0
	fi
	printf '%s:%s' "$uid" "$gid"
}

# The preflight floor compares total VRAM; GPU_WARN_MB compares the VRAM in use.
export GPU_PREFLIGHT_MIN_TOTAL_MB=90000
export GPU_WARN_MB=92000
export MIN_FREE_GB=200
export HEALTH_TIMEOUT_SEC=1200
export STOP_TIMEOUT_SEC=60

# A failed tool's output is collapsed to this many characters before it becomes a step error message.
export FAILURE_EXCERPT_CHARS=300

# The Docker pins are upstream version strings; bootstrap appends the detected Ubuntu release suffix "~ubuntu.<VERSION_ID>~<VERSION_CODENAME>".
export DOCKER_CE_VERSION=5:29.9.1-1
export DOCKER_CE_CLI_VERSION=5:29.9.1-1
export CONTAINERD_VERSION=2.4.2-2
export DOCKER_BUILDX_VERSION=0.38.0-1
export DOCKER_COMPOSE_VERSION=5.6.0-1
export NVIDIA_CONTAINER_TOOLKIT_VERSION=1.20.1-1
export HUGGINGFACE_HUB_VERSION=2.2.0

# Collapses a failed tool's output to one trimmed line capped at FAILURE_EXCERPT_CHARS, so a step error names the tool's reason instead of only that the command failed.
failure_excerpt() {
	local text="${1:-}" collapsed
	collapsed="$(printf '%s' "$text" | tr -s '[:space:]' ' ' || true)"
	collapsed="${collapsed# }"
	collapsed="${collapsed% }"
	if [ "${#collapsed}" -le "$FAILURE_EXCERPT_CHARS" ]; then
		printf '%s' "$collapsed"
		return 0
	fi
	printf '%s...' "${collapsed:0:$FAILURE_EXCERPT_CHARS}"
	return 0
}
