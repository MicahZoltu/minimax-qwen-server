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
export TELA_MAX_BODY_MB=300
export TELA_SPARK=on
# The LoRA placement mode for the INT8 checkpoint: fold is the INT8/BF16 placement mode and NVFP4 needs branch.
TELA_LORA_MODE=fold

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

# Injected by the control plane for this launch; not operator configuration.
export CONTROL_URL="${CONTROL_URL:-}"
export HOST_LAUNCH_TOKEN="${HOST_LAUNCH_TOKEN:-}"
export HOST_LOGIN_USER="${HOST_LOGIN_USER:-}"
export HOST_SESSION_ID="${HOST_SESSION_ID:-unknown}"
export HF_TOKEN="${HF_TOKEN:-}"
export TELA_API_KEY="${TELA_API_KEY:-}"
# Operator configuration the control plane relays from the runtime settings.
# repo|repoPath|destPath|revision, destPath relative to TELA_MODELS; blank when no LoRA link is set.
export TELA_LORA_DOWNLOAD="${TELA_LORA_DOWNLOAD:-}"
export TELA_LORA_STRENGTH="${TELA_LORA_STRENGTH:-}"
export TELA_SAMPLER="${TELA_SAMPLER:-}"
export TELA_SIGMA_KNOTS="${TELA_SIGMA_KNOTS:-}"

# Named once here so the re-exec in bootstrap.sh carries every injected variable across sudo; HOST_LOGIN_USER is absent because the re-exec sets it to the account this payload resolved, and host/state.sh names the subset it persists separately, in HOST_STATE_ENGINE_NAMES.
HOST_INJECTED_NAMES=(CONTROL_URL HOST_LAUNCH_TOKEN HOST_SESSION_ID HF_TOKEN TELA_API_KEY TELA_LORA_DOWNLOAD TELA_LORA_STRENGTH TELA_SAMPLER TELA_SIGMA_KNOTS)

# Reads TELA_LORA_DOWNLOAD as repo|repoPath|destPath|revision and prints the four fields one per line in that order for the caller to read back; it refuses a value whose | separator count is not three, whose repo, repoPath, destPath, or revision is empty, whose destPath is not under loras/ or carries .., or that carries a newline the line-delimited hand-back cannot represent. destPath is relative to TELA_MODELS, so the loras/ prefix is what keeps a downloaded file under the models root's loras directory.
parse_tela_lora_download() {
	local repo repo_path dest_path revision separators
	case "$TELA_LORA_DOWNLOAD" in
	*$'\n'*)
		printf 'parse_tela_lora_download: TELA_LORA_DOWNLOAD must be a single line\n' >&2
		return 1
		;;
	esac
	separators="${TELA_LORA_DOWNLOAD//[^|]/}"
	IFS='|' read -r repo repo_path dest_path revision <<<"$TELA_LORA_DOWNLOAD"
	if [ "${#separators}" -ne 3 ] || [ -z "$repo" ] || [ -z "$repo_path" ] || [ -z "$dest_path" ] || [ -z "$revision" ]; then
		printf 'parse_tela_lora_download: TELA_LORA_DOWNLOAD must carry repo|repoPath|destPath|revision with a non-empty repo, repoPath, destPath, and revision\n' >&2
		return 1
	fi
	case "$dest_path" in
	*..*)
		printf 'parse_tela_lora_download: TELA_LORA_DOWNLOAD destination %s carries ..\n' "$dest_path" >&2
		return 1
		;;
	esac
	case "$dest_path" in
	loras/*) ;;
	*)
		printf 'parse_tela_lora_download: TELA_LORA_DOWNLOAD destination %s is not under loras/\n' "$dest_path" >&2
		return 1
		;;
	esac
	printf '%s\n' "$repo" "$repo_path" "$dest_path" "$revision"
}

# Prints the engine serve argv, one argument per line so an argument's spaces survive when the caller captures it as an array; the line-delimited encoding means each printed value must be a single line with no newline or other control character, and the LoRA trio is appended only when parse_tela_lora_download accepts TELA_LORA_DOWNLOAD and the strength, sampler, and knots are all set.
tela_serve_args() {
	local args=(serve --checkpoint "$TELA_CHECKPOINT" --api-key "$TELA_API_KEY" --max-body-mb "$TELA_MAX_BODY_MB" --spark "$TELA_SPARK")
	local fields_text fields dest_path
	if [ -z "$TELA_LORA_DOWNLOAD" ]; then
		printf '%s\n' "${args[@]}"
		return 0
	fi
	if ! fields_text="$(parse_tela_lora_download)"; then
		return 1
	fi
	mapfile -t fields <<<"$fields_text"
	dest_path="${fields[2]}"
	if [ -z "$TELA_LORA_STRENGTH" ] || [ -z "$TELA_SAMPLER" ] || [ -z "$TELA_SIGMA_KNOTS" ]; then
		printf 'tela_serve_args: TELA_LORA_STRENGTH, TELA_SAMPLER, and TELA_SIGMA_KNOTS must be set when TELA_LORA_DOWNLOAD is set\n' >&2
		return 1
	fi
	args+=(--lora "$TELA_MODELS/$dest_path:$TELA_LORA_STRENGTH:$TELA_LORA_MODE" --sampler "$TELA_SAMPLER" --knots "$TELA_SIGMA_KNOTS")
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
