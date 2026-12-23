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
export IMAGE_DIR="$WORK_DIR/images"
export SCRATCH_DIR="$WORK_DIR/scratch"
export HF_VENV_DIR="$SCRATCH_DIR/hf-venv"

export GPU_ID=0

export TELA_IMAGE=tela:f00096a
export TELA_IMAGE_TARBALL=tela-f00096a.tar
export TELA_PORT=8765
export TELA_CONTAINER=tela
export TELA_MODELS=/models
export TELA_CHECKPOINT=minimax_h3_ref2va_pruned_int8_convrot.safetensors
export TELA_MAX_BODY_MB=300

# repo|repoPath|destPath, destPath relative to TELA_MODELS.
TELA_HF_DOWNLOADS=(
	"ideogram-ai/Ideogram-4.6-dev-Comfy|diffusion_models/ideogram_4.6_int8_convrot.safetensors|diffusion_models/ideogram_4.6_int8_convrot.safetensors"
	"ideogram-ai/Ideogram-4.6-dev-Comfy|text_encoders/qwen3vl_8b_int8_convrot.safetensors|text_encoders/qwen3vl_8b_int8_convrot.safetensors"
	"ideogram-ai/Ideogram-4.6-dev-Comfy|vae/flux2-vae.safetensors|vae/flux2-vae.safetensors"
)

# Injected by the control plane; not operator configuration.
export ARTIFACT_BASE_URL="${ARTIFACT_BASE_URL:-}"
export CONTROL_URL="${CONTROL_URL:-}"
export HOST_LAUNCH_TOKEN="${HOST_LAUNCH_TOKEN:-}"
export HOST_SESSION_ID="${HOST_SESSION_ID:-unknown}"
export HF_TOKEN="${HF_TOKEN:-}"
export TELA_API_KEY="${TELA_API_KEY:-}"

# The preflight floor compares total VRAM; GPU_WARN_MB compares the VRAM in use.
export GPU_PREFLIGHT_MIN_TOTAL_MB=90000
export GPU_WARN_MB=92000
export MIN_FREE_GB=200
export HEALTH_TIMEOUT_SEC=1200
export STOP_TIMEOUT_SEC=60
export FETCH_RETRIES=3
export FETCH_RETRY_SLEEP_SEC=15

# The Docker pins are upstream version strings; bootstrap appends the detected Ubuntu release suffix "~ubuntu.<VERSION_ID>~<VERSION_CODENAME>".
export DOCKER_CE_VERSION=5:29.9.1-1
export DOCKER_CE_CLI_VERSION=5:29.9.1-1
export CONTAINERD_VERSION=2.4.2-2
export DOCKER_BUILDX_VERSION=0.38.0-1
export DOCKER_COMPOSE_VERSION=5.6.0-1
export NVIDIA_CONTAINER_TOOLKIT_VERSION=1.20.1-1
export HUGGINGFACE_HUB_VERSION=2.2.0
