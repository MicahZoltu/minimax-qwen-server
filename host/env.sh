#!/usr/bin/env bash
# Sourced by the other host scripts; deliberately sets no shell options so it cannot change the caller's shell.

HOST_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export HOST_ROOT
export HOST_PARENT="$(cd "$HOST_ROOT/.." && pwd)"

export WORK_DIR=/scratch
export HOST_STATE_DIR="$WORK_DIR/state"
export VOLUME_NAME=comfy-artifacts
export PERSISTENT_MOUNT="/persistent/$VOLUME_NAME"

export MODEL_DIR="$WORK_DIR/models"
export IMAGE_DIR="$WORK_DIR/images"
export OUTPUT_DIR="$WORK_DIR/outputs"
export SCRATCH_DIR="$WORK_DIR/scratch"
export HF_VENV_DIR="$SCRATCH_DIR/hf-venv"
export COMFY_WORK_DIR="$WORK_DIR/comfy"
export COMFY_INPUT_DIR="$COMFY_WORK_DIR/input"
export COMFY_CONFIG_DIR="$HOST_PARENT/tools/comfy"

export GPU_ID=0

export COMFY_PORT=8188
export COMFY_CONTAINER=comfy

export COMFY_IMAGE=massed/comfyui:v044
export COMFY_IMAGE_TARBALL=comfyui-v044.tar
export COMFY_IMAGE_REF="$COMFY_IMAGE"
export COMFYUI_REF=v0.44.0
export COMFYUI_COMMIT=2c75dc1b379a59e0880619d029607af5169a62ef

# The full non-pruned Comfy-Org INT8 weights, split across two repositories.
# The arrays are relative to MODEL_DIR and mirror the paths ComfyUI reads under its model root.
export COMFY_MODEL_REPO_H3=Comfy-Org/MiniMax-H3
export COMFY_MODEL_REPO_QWEN=Comfy-Org/Qwen-Image-2.1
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

# Injected per launch by the control plane; not operator configuration.
# HF_TOKEN is delivered by the secrets endpoint at bootstrap.
export ARTIFACT_BASE_URL="${ARTIFACT_BASE_URL:-}"
export MASSED_CP_URL="${MASSED_CP_URL:-}"
export HOST_LAUNCH_TOKEN="${HOST_LAUNCH_TOKEN:-}"
export HOST_SESSION_ID="${HOST_SESSION_ID:-unknown}"
export HF_TOKEN="${HF_TOKEN:-}"

export GPU_WARN_MB=120000
export MIN_FREE_GB=200
export HEALTH_TIMEOUT_SEC=1200
export STOP_TIMEOUT_SEC=60
export FETCH_RETRIES=3
export FETCH_RETRY_SLEEP_SEC=15

# Host bootstrap package pins (docs/reproducibility.md "Host bootstrap pins").
# The Docker pins are upstream version strings; bootstrap appends the detected Ubuntu release suffix "~ubuntu.<VERSION_ID>~<VERSION_CODENAME>".
export DOCKER_CE_VERSION=5:29.9.1-1
export DOCKER_CE_CLI_VERSION=5:29.9.1-1
export CONTAINERD_VERSION=2.4.2-2
export DOCKER_BUILDX_VERSION=0.38.0-1
export DOCKER_COMPOSE_VERSION=5.6.0-1
export NVIDIA_CONTAINER_TOOLKIT_VERSION=1.20.1-1
export HUGGINGFACE_HUB_VERSION=2.2.0
