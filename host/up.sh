#!/usr/bin/env bash
set -euo pipefail

HOST_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HOST_ROOT/env.sh"

usage() {
	printf 'usage: %s {h3|qwen-image|comfy}\n' "$(basename "$0")" >&2
	exit 2
}

[ "$#" -eq 1 ] || usage

case "$1" in
h3 | qwen-image | comfy) ;;
*) usage ;;
esac

mkdir -p "$MODEL_DIR" "$OUTPUT_DIR" "$LOG_DIR" "$HF_HOME_DIR" "$TORCH_CACHE_DIR" "$COMFY_WORK_DIR"

split_args() {
	local raw="$1"
	ARGS=()
	if [ -n "$raw" ]; then
		read -r -a ARGS <<<"$raw"
	fi
}

assert_running() {
	local ctr="$1"
	sleep 3
	if [ "$(docker inspect -f '{{.State.Running}}' "$ctr" 2>/dev/null)" != "true" ]; then
		printf 'ERROR: container %s is not running; last log lines:\n' "$ctr" >&2
		docker logs --tail 40 "$ctr" >&2 2>&1 || true
		exit 1
	fi
}

start_h3() {
	local enc_args=()
	if [ "$H3_TEXT_ENCODER_FP8" = "1" ]; then
		enc_args=(--component-paths.text_encoder /models/Qwen3-VL-32B-FP8)
	fi
	split_args "$H3_OPT_ARGS"

	docker rm -f "$H3_CONTAINER" >/dev/null 2>&1 || true
	docker run -d --name "$H3_CONTAINER" \
		--gpus "device=${H3_GPU}" \
		--ipc=host --shm-size=32g \
		--ulimit memlock=-1 --ulimit stack=67108864 \
		-e HF_HOME=/hf \
		-e TORCH_HOME=/cache/torch \
		-e PYTORCH_CUDA_ALLOC_CONF=expandable_segments:True \
		-e NCCL_DEBUG="${NCCL_DEBUG:-WARN}" \
		-p "127.0.0.1:${H3_PORT}:${H3_PORT}" \
		-v "$MODEL_DIR":/models:ro \
		-v "$HF_HOME_DIR":/hf \
		-v "$TORCH_CACHE_DIR":/cache/torch \
		-v "$OUTPUT_DIR":/outputs \
		-v "$LOG_DIR":/logs \
		"$IMAGE_TAG" \
		sglang serve \
		--model-path /models/MiniMax-H3 \
		--model-variant "$H3_VARIANT" \
		--num-gpus "$H3_NGPUS" \
		--performance-mode speed \
		--quantization fp8 \
		"${enc_args[@]}" \
		"${ARGS[@]}" \
		--host 0.0.0.0 \
		--port "$H3_PORT"
	assert_running "$H3_CONTAINER"
}

start_qwen() {
	local quant_args=(--component-quantizations.text_encoder fp8)
	local stage_args=()
	if [ "$QWEN_FP8_MODE" = "full" ]; then
		quant_args+=(--component-quantizations.transformer fp8)
	fi
	if [ "$QWEN_PREFIX_KV_DTYPE" != "bf16" ]; then
		stage_args=(--stage-overrides "{\"0\":{\"extras\":{\"prefix_kv_cache_dtype\":\"${QWEN_PREFIX_KV_DTYPE}\"}}}")
	fi
	split_args "$QWEN_OPT_ARGS"

	docker rm -f "$QWEN_CONTAINER" >/dev/null 2>&1 || true
	docker run -d --name "$QWEN_CONTAINER" \
		--gpus "device=${H3_GPU}" \
		--ipc=host --shm-size=16g \
		--ulimit memlock=-1 --ulimit stack=67108864 \
		-e HF_HOME=/hf \
		-e TORCH_HOME=/cache/torch \
		-e PYTORCH_CUDA_ALLOC_CONF=expandable_segments:True \
		-p "127.0.0.1:${QWEN_PORT}:${QWEN_PORT}" \
		-v "$MODEL_DIR":/models:ro \
		-v "$HF_HOME_DIR":/hf \
		-v "$TORCH_CACHE_DIR":/cache/torch \
		-v "$OUTPUT_DIR":/outputs \
		-v "$LOG_DIR":/logs \
		"$IMAGE_TAG" \
		sglang serve \
		--model-path /models/Qwen-Image-2.1 \
		--performance-mode speed \
		"${quant_args[@]}" \
		"${stage_args[@]}" \
		"${ARGS[@]}" \
		--host 0.0.0.0 \
		--port "$QWEN_PORT"
	assert_running "$QWEN_CONTAINER"
}

start_comfy() {
	local cfg_mount=()
	if [ -d "$COMFY_CONFIG_DIR" ]; then
		cfg_mount=(-v "$COMFY_CONFIG_DIR":/comfy-config:ro)
	fi
	docker rm -f "$COMFY_CONTAINER" >/dev/null 2>&1 || true
	docker run -d --name "$COMFY_CONTAINER" \
		--gpus "device=${H3_GPU}" \
		--ipc=host --shm-size=16g \
		-e PYTORCH_CUDA_ALLOC_CONF=expandable_segments:True \
		-p "127.0.0.1:${COMFY_PORT}:${COMFY_PORT}" \
		-v "$MODEL_DIR":/models:ro \
		-v "$OUTPUT_DIR":/outputs \
		-v "$COMFY_WORK_DIR":/opt/ComfyUI/user \
		"${cfg_mount[@]}" \
		"$COMFY_IMAGE" \
		python3 main.py --listen 0.0.0.0 --port "$COMFY_PORT" --output-directory /outputs
	assert_running "$COMFY_CONTAINER"
}

case "$1" in
h3) start_h3 ;;
qwen-image) start_qwen ;;
comfy) start_comfy ;;
*) usage ;;
esac
