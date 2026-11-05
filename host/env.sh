#!/usr/bin/env bash
# Sourced by the other host scripts; deliberately sets no shell options so it cannot change the caller's shell.

HOST_ROOT="${HOST_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
export HOST_ROOT
export HOST_PARENT="$(cd "$HOST_ROOT/.." && pwd)"

export WORK_DIR="${WORK_DIR:-/scratch}"
export HOST_STATE_DIR="${HOST_STATE_DIR:-$WORK_DIR/state}"
export VOLUME_NAME="${VOLUME_NAME:-h3-artifacts}"
export PERSISTENT_MOUNT="${PERSISTENT_MOUNT:-/persistent/$VOLUME_NAME}"
export HOST_SESSION_ID="${HOST_SESSION_ID:-unknown}"

export MODEL_DIR="${MODEL_DIR:-$WORK_DIR/models}"
export IMAGE_DIR="${IMAGE_DIR:-$WORK_DIR/images}"
export OUTPUT_DIR="${OUTPUT_DIR:-$WORK_DIR/outputs}"
export LOG_DIR="${LOG_DIR:-$WORK_DIR/logs}"
export SCRATCH_DIR="${SCRATCH_DIR:-$WORK_DIR/scratch}"
export SGLANG_SOURCE_TAG="${SGLANG_SOURCE_TAG:-v0.5.22}"
export SGLANG_SOURCE_URL="${SGLANG_SOURCE_URL:-https://github.com/sgl-project/sglang/archive/refs/tags/${SGLANG_SOURCE_TAG}.tar.gz}"
export SGLANG_SOURCE_SHA256="${SGLANG_SOURCE_SHA256:-9b946c6433c6b1467cd7e5b83951c1e12c84a0bb2cd05646b71e4f4a39772bc6}"
export SGLANG_CUDA_BASE_IMAGE="${SGLANG_CUDA_BASE_IMAGE:-nvidia/cuda:13.0.3-cudnn-devel-ubuntu24.04@sha256:0230b7f243483cb15969fa3cc724a9459599604427052fc2a0d4291c7c0647dd}"
export FLASHINFER_JIT_CACHE_ARCH="${FLASHINFER_JIT_CACHE_ARCH:-sm90a}"
export SGLANG_BUILD_DIR="${SGLANG_BUILD_DIR:-$SCRATCH_DIR/sglang-build}"
export HF_HOME_DIR="${HF_HOME_DIR:-$WORK_DIR/hf}"
export HF_VENV_DIR="${HF_VENV_DIR:-$SCRATCH_DIR/hf-venv}"
export TORCH_CACHE_DIR="${TORCH_CACHE_DIR:-$WORK_DIR/cache/torch}"
export COMFY_WORK_DIR="${COMFY_WORK_DIR:-$WORK_DIR/comfy}"
export COMFY_CONFIG_DIR="${COMFY_CONFIG_DIR:-$HOST_PARENT/tools/comfy}"

export H3_GPU="${H3_GPU:-0}"
export H3_NGPUS="${H3_NGPUS:-1}"

export H3_PORT="${H3_PORT:-30010}"
export QWEN_PORT="${QWEN_PORT:-30011}"
export COMFY_PORT="${COMFY_PORT:-8188}"

export H3_CONTAINER="${H3_CONTAINER:-h3}"
export QWEN_CONTAINER="${QWEN_CONTAINER:-qwen-image}"
export COMFY_CONTAINER="${COMFY_CONTAINER:-comfy}"

export H3_MODEL_ID="${H3_MODEL_ID:-MiniMaxAI/MiniMax-H3}"
export H3_VARIANT="${H3_VARIANT:-ref2va}"
export H3_TEXT_ENCODER_FP8="${H3_TEXT_ENCODER_FP8:-1}"
export QWEN_MODEL_ID="${QWEN_MODEL_ID:-Qwen/Qwen-Image-2.1}"
export QWEN_FP8_MODE="${QWEN_FP8_MODE:-full}"
export QWEN_PREFIX_KV_DTYPE="${QWEN_PREFIX_KV_DTYPE:-bf16}"

export H3_W="${H3_W:-1344}"
export H3_H="${H3_H:-768}"
export H3_FRAMES="${H3_FRAMES:-360}"
export H3_STEPS="${H3_STEPS:-50}"
export QWEN_W="${QWEN_W:-2752}"
export QWEN_H="${QWEN_H:-1536}"
export QWEN_STEPS="${QWEN_STEPS:-40}"

export H3_OPT_ARGS="${H3_OPT_ARGS:---batching-max-size 1}"
export QWEN_OPT_ARGS="${QWEN_OPT_ARGS:-}"

export IMAGE_TAG="${IMAGE_TAG:-massed/sglang-diffusion:h3-qi21}"
export IMAGE_TARBALL="${IMAGE_TARBALL:-sglang-diffusion-h3-qi21.tar}"
export IMAGE_REF="${IMAGE_REF:-$IMAGE_TAG}"
# The image and tarball names carry the ComfyUI version so a cached tarball from the retired Ubuntu image cannot be loaded under the Debian image's name.
export COMFY_IMAGE="${COMFY_IMAGE:-massed/comfyui:h3-qi21-v044}"
export COMFY_IMAGE_TARBALL="${COMFY_IMAGE_TARBALL:-comfyui-h3-qi21-v044.tar}"
export COMFYUI_REF="${COMFYUI_REF:-v0.44.0}"
export COMFYUI_COMMIT="${COMFYUI_COMMIT:-2c75dc1b379a59e0880619d029607af5169a62ef}"

export MODELS_SOURCE="${MODELS_SOURCE:-hf-download}"
export IMAGE_SOURCE="${IMAGE_SOURCE:-control-server}"
export ARTIFACT_BASE_URL="${ARTIFACT_BASE_URL:-}"
export MASSED_CP_URL="${MASSED_CP_URL:-}"
export HOST_LAUNCH_TOKEN="${HOST_LAUNCH_TOKEN:-}"

export GPU_WARN_MB="${GPU_WARN_MB:-120000}"
export MIN_FREE_GB="${MIN_FREE_GB:-200}"
export HEALTH_TIMEOUT_SEC="${HEALTH_TIMEOUT_SEC:-1200}"
export WARMUP_TIMEOUT_SEC="${WARMUP_TIMEOUT_SEC:-1800}"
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

volume_model_dirs_present() {
	[ "$MODELS_SOURCE" = massed-persistent ] || return 0
	local models_dir="$PERSISTENT_MOUNT/models"
	[ -d "$models_dir/MiniMax-H3" ] || return 1
	[ -f "$models_dir/MiniMax-H3/.populate-complete" ] || return 1
	[ -d "$models_dir/Qwen-Image-2.1" ] || return 1
	[ -f "$models_dir/Qwen-Image-2.1/.populate-complete" ] || return 1
	if [ "$H3_TEXT_ENCODER_FP8" = "1" ]; then
		[ -d "$models_dir/Qwen3-VL-32B-FP8" ] || return 1
		[ -f "$models_dir/Qwen3-VL-32B-FP8/.populate-complete" ] || return 1
	fi
	return 0
}

volume_image_tarballs_present() {
	[ "$IMAGE_SOURCE" = massed-persistent ] || return 0
	local images_dir="$PERSISTENT_MOUNT/images"
	[ -f "$images_dir/$IMAGE_TARBALL" ] || return 1
	[ -f "$images_dir/$IMAGE_TARBALL.populate-complete" ] || return 1
	[ -f "$images_dir/$COMFY_IMAGE_TARBALL" ] || return 1
	[ -f "$images_dir/$COMFY_IMAGE_TARBALL.populate-complete" ] || return 1
	return 0
}

volume_is_populated() {
	local required=false
	if [ "$MODELS_SOURCE" = massed-persistent ]; then
		required=true
		volume_model_dirs_present || return 1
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

prepare_sglang_source() {
	local src="$SGLANG_BUILD_DIR/src"
	local tarball="$SGLANG_BUILD_DIR/sglang-${SGLANG_SOURCE_TAG}.tar.gz"
	local marker="$SGLANG_BUILD_DIR/.src-complete"

	if [ -f "$marker" ] && [ -f "$src/python/pyproject.toml" ]; then
		return 0
	fi

	mkdir -p "$SGLANG_BUILD_DIR" || return 1
	if [ ! -f "$tarball" ]; then
		if ! curl -fsSL --retry 3 -o "$tarball.tmp" "$SGLANG_SOURCE_URL"; then
			rm -f "$tarball.tmp"
			return 1
		fi
		if ! printf '%s  %s\n' "$SGLANG_SOURCE_SHA256" "$tarball.tmp" | sha256sum -c -; then
			rm -f "$tarball.tmp"
			return 1
		fi
		if ! mv -f "$tarball.tmp" "$tarball"; then
			rm -f "$tarball.tmp"
			return 1
		fi
	else
		if ! printf '%s  %s\n' "$SGLANG_SOURCE_SHA256" "$tarball" | sha256sum -c -; then
			rm -f "$tarball"
			return 1
		fi
	fi

	rm -f "$marker"
	rm -rf "$SGLANG_BUILD_DIR"/src.tmp.*
	rm -rf "$src" "$src.tmp.$$"
	if ! mkdir -p "$src.tmp.$$"; then
		rm -rf "$src.tmp.$$"
		return 1
	fi
	if ! tar -xzf "$tarball" -C "$src.tmp.$$" --strip-components=1; then
		rm -rf "$src.tmp.$$"
		return 1
	fi
	if [ ! -f "$src.tmp.$$/python/pyproject.toml" ]; then
		rm -rf "$src.tmp.$$"
		return 1
	fi
	if ! mv "$src.tmp.$$" "$src"; then
		rm -rf "$src.tmp.$$"
		return 1
	fi
	touch "$marker" || return 1
	return 0
}
