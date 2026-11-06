#!/usr/bin/env bash
# Sourced by the other host scripts; deliberately sets no shell options so it cannot change the caller's shell.

HOST_ROOT="${HOST_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
export HOST_ROOT
export HOST_PARENT="$(cd "$HOST_ROOT/.." && pwd)"

export WORK_DIR="${WORK_DIR:-/scratch}"
export HOST_STATE_DIR="${HOST_STATE_DIR:-$WORK_DIR/state}"
export VOLUME_NAME="${VOLUME_NAME:-comfy-artifacts}"
export PERSISTENT_MOUNT="${PERSISTENT_MOUNT:-/persistent/$VOLUME_NAME}"
export HOST_SESSION_ID="${HOST_SESSION_ID:-unknown}"

export MODEL_DIR="${MODEL_DIR:-$WORK_DIR/models}"
export IMAGE_DIR="${IMAGE_DIR:-$WORK_DIR/images}"
export OUTPUT_DIR="${OUTPUT_DIR:-$WORK_DIR/outputs}"
export LOG_DIR="${LOG_DIR:-$WORK_DIR/logs}"
export SCRATCH_DIR="${SCRATCH_DIR:-$WORK_DIR/scratch}"
export HF_VENV_DIR="${HF_VENV_DIR:-$SCRATCH_DIR/hf-venv}"
export COMFY_WORK_DIR="${COMFY_WORK_DIR:-$WORK_DIR/comfy}"
export COMFY_INPUT_DIR="${COMFY_INPUT_DIR:-$COMFY_WORK_DIR/input}"
export COMFY_CONFIG_DIR="${COMFY_CONFIG_DIR:-$HOST_PARENT/tools/comfy}"

export GPU_ID="${GPU_ID:-0}"

export COMFY_PORT="${COMFY_PORT:-8188}"
export COMFY_CONTAINER="${COMFY_CONTAINER:-comfy}"

export COMFY_IMAGE="${COMFY_IMAGE:-massed/comfyui:v044}"
export COMFY_IMAGE_TARBALL="${COMFY_IMAGE_TARBALL:-comfyui-v044.tar}"
export COMFY_IMAGE_REF="${COMFY_IMAGE_REF:-$COMFY_IMAGE}"
export COMFYUI_REF="${COMFYUI_REF:-v0.44.0}"
export COMFYUI_COMMIT="${COMFYUI_COMMIT:-2c75dc1b379a59e0880619d029607af5169a62ef}"

# The full non-pruned Comfy-Org INT8 weights, split across two repositories.
# The arrays are relative to MODEL_DIR and mirror the paths ComfyUI reads under its model root.
export COMFY_MODEL_REPO_H3="${COMFY_MODEL_REPO_H3:-Comfy-Org/MiniMax-H3}"
export COMFY_MODEL_REPO_QWEN="${COMFY_MODEL_REPO_QWEN:-Comfy-Org/Qwen-Image-2.1}"
COMFY_MODEL_FILES_H3=(
	"diffusion_models/minimax_h3_ref2va_int8_convrot.safetensors"
	"text_encoders/qwen3vl_32b_minimax_h3_int8_convrot.safetensors"
	"vae/minimax_h3_video_vae_fp16.safetensors"
	"vae/minimax_h3_audio_vae_fp32.safetensors"
)
COMFY_MODEL_FILES_QWEN=(
	"diffusion_models/qwen_image_2.1_int8_convrot.safetensors"
	"text_encoders/qwen3vl_8b_int8_convrot.safetensors"
	"vae/qwen_image_2.1_vae_bf16.safetensors"
)

export MODELS_SOURCE="${MODELS_SOURCE:-hf-download}"
export IMAGE_SOURCE="${IMAGE_SOURCE:-control-server}"
export ARTIFACT_BASE_URL="${ARTIFACT_BASE_URL:-}"
export MASSED_CP_URL="${MASSED_CP_URL:-}"
export HOST_LAUNCH_TOKEN="${HOST_LAUNCH_TOKEN:-}"

export GPU_WARN_MB="${GPU_WARN_MB:-120000}"
export MIN_FREE_GB="${MIN_FREE_GB:-200}"
export HEALTH_TIMEOUT_SEC="${HEALTH_TIMEOUT_SEC:-1200}"
export STOP_TIMEOUT_SEC="${STOP_TIMEOUT_SEC:-60}"
export FETCH_RETRIES="${FETCH_RETRIES:-3}"
export FETCH_RETRY_SLEEP_SEC="${FETCH_RETRY_SLEEP_SEC:-15}"

# Host bootstrap package pins (docs/reproducibility.md "Host bootstrap pins").
# The Docker pins are upstream version strings; bootstrap appends the detected Ubuntu release suffix "~ubuntu.<VERSION_ID>~<VERSION_CODENAME>".
export DOCKER_CE_VERSION="${DOCKER_CE_VERSION:-5:29.9.1-1}"
export DOCKER_CE_CLI_VERSION="${DOCKER_CE_CLI_VERSION:-5:29.9.1-1}"
export CONTAINERD_VERSION="${CONTAINERD_VERSION:-2.4.2-2}"
export DOCKER_BUILDX_VERSION="${DOCKER_BUILDX_VERSION:-0.38.0-1}"
export DOCKER_COMPOSE_VERSION="${DOCKER_COMPOSE_VERSION:-5.6.0-1}"
export NVIDIA_CONTAINER_TOOLKIT_VERSION="${NVIDIA_CONTAINER_TOOLKIT_VERSION:-1.20.1-1}"
export HUGGINGFACE_HUB_VERSION="${HUGGINGFACE_HUB_VERSION:-2.2.0}"

volume_manifest_valid() {
	local manifest="$PERSISTENT_MOUNT/manifest.json"
	[ -s "$manifest" ] || return 1
	if command -v jq >/dev/null 2>&1; then
		jq -e . "$manifest" >/dev/null 2>&1
		return $?
	fi
	grep -q '{' "$manifest" 2>/dev/null
}

volume_model_files_present() {
	[ "$MODELS_SOURCE" = massed-persistent ] || return 0
	local models_dir="$PERSISTENT_MOUNT/models"
	local file
	for file in "${COMFY_MODEL_FILES_H3[@]}" "${COMFY_MODEL_FILES_QWEN[@]}"; do
		[ -s "$models_dir/$file" ] || return 1
		[ -f "$models_dir/$file.populate-complete" ] || return 1
	done
	return 0
}

volume_image_tarballs_present() {
	[ "$IMAGE_SOURCE" = massed-persistent ] || return 0
	local images_dir="$PERSISTENT_MOUNT/images"
	[ -s "$images_dir/$COMFY_IMAGE_TARBALL" ] || return 1
	[ -f "$images_dir/$COMFY_IMAGE_TARBALL.populate-complete" ] || return 1
	return 0
}

volume_is_populated() {
	local required=false
	if [ "$MODELS_SOURCE" = massed-persistent ]; then
		required=true
		volume_model_files_present || return 1
	fi
	if [ "$IMAGE_SOURCE" = massed-persistent ]; then
		required=true
		volume_image_tarballs_present || return 1
	fi
	[ "$required" = true ] || return 1
	volume_manifest_valid || return 1
	return 0
}

read_manifest_populated_at() {
	local manifest="$PERSISTENT_MOUNT/manifest.json"
	[ -f "$manifest" ] || return 0
	sed -n 's/.*"populated_at"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$manifest" | head -n 1
}
