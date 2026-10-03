#!/usr/bin/env bash
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/../env.sh"

mkdir -p "$H3BENCH_MODELS/lightx2v/Minimax-h3-Turbo" "$H3BENCH_LOGS"

if ! command -v hf >/dev/null 2>&1; then
	python3 -m pip install --user --break-system-packages -q -U "huggingface_hub[cli]" hf_transfer
	export PATH="$HOME/.local/bin:$PATH"
fi
if ! command -v hf >/dev/null 2>&1; then
	echo "ERROR: hf CLI unavailable after install." >&2
	exit 1
fi
if python3 -c 'import hf_transfer' >/dev/null 2>&1; then
	export HF_HUB_ENABLE_HF_TRANSFER=1
fi

if [ -z "${HF_TOKEN:-}" ] && ! hf auth whoami >/dev/null 2>&1; then
	echo "ERROR: set HF_TOKEN or run 'hf auth login'." >&2
	exit 1
fi

echo "=== [1/3] MiniMax H3 (FL2VA + Ref2VA) ==="
hf download MiniMaxAI/MiniMax-H3 --local-dir "$H3BENCH_MODELS/MiniMax-H3"

echo "=== [2/3] Qwen3-VL-32B-Instruct-FP8 (text encoder) ==="
hf download Qwen/Qwen3-VL-32B-Instruct-FP8 --local-dir "$H3BENCH_MODELS/Qwen3-VL-32B-FP8"

echo "=== [3/3] LightX2V H3 Turbo LoRAs ==="
hf download lightx2v/Minimax-h3-Turbo \
	minimax_h3_fl2v_turbo_8step_v1.0_768p_bf16.safetensors \
	minimax_h3_ref2v_turbo_8step_v1.0_768p_bf16.safetensors \
	--local-dir "$H3BENCH_MODELS/lightx2v/Minimax-h3-Turbo"

echo
echo "=== H3 layout check ==="
for path in model_index.json FL2VA Ref2VA; do
	if [ -e "$H3BENCH_MODELS/MiniMax-H3/$path" ]; then
		printf '  OK      %s\n' "$path"
	else
		printf '  MISSING %s\n' "$path"
	fi
done

echo
echo "=== LoRA check ==="
for file in minimax_h3_fl2v_turbo_8step_v1.0_768p_bf16.safetensors minimax_h3_ref2v_turbo_8step_v1.0_768p_bf16.safetensors; do
	if [ -e "$H3BENCH_MODELS/lightx2v/Minimax-h3-Turbo/$file" ]; then
		printf '  OK      lightx2v/Minimax-h3-Turbo/%s\n' "$file"
	else
		printf '  MISSING lightx2v/Minimax-h3-Turbo/%s\n' "$file"
	fi
done
