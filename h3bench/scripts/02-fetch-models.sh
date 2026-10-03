#!/usr/bin/env bash
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/../env.sh"

H3_MODEL_ID="${H3_MODEL_ID:-MiniMaxAI/MiniMax-H3}"
H3_TEXT_ENCODER_ID="${H3_TEXT_ENCODER_ID:-Qwen/Qwen3-VL-32B-Instruct-FP8}"
H3_LORA_REPO="${H3_LORA_REPO:-lightx2v/Minimax-h3-Turbo}"

mkdir -p "$H3BENCH_MODELS/lightx2v/Minimax-h3-Turbo" "$H3BENCH_LOGS"

if ! command -v hf >/dev/null 2>&1; then
	echo "installing huggingface_hub[cli]"
	if command -v pipx >/dev/null 2>&1; then
		pipx install "huggingface_hub[cli]" || true
		pipx inject huggingface_hub hf_transfer >/dev/null 2>&1 || true
	else
		if ! python3 -m pip --version >/dev/null 2>&1; then
			echo "ERROR: python3-pip is required to install the hf CLI." >&2
			echo "bootstrap.sh installs python3-pip; install it and re-run this job." >&2
			exit 1
		fi
		python3 -m pip install --user --break-system-packages -q -U "huggingface_hub[cli]" hf_transfer \
			|| python3 -m pip install --user --break-system-packages -q -U "huggingface_hub[cli]" \
			|| python3 -m pip install --user -q -U "huggingface_hub[cli]"
	fi
	export PATH="$HOME/.local/bin:$PATH"
fi
if ! command -v hf >/dev/null 2>&1; then
	echo "ERROR: hf CLI unavailable; install with 'pipx install \"huggingface_hub[cli]\"'." >&2
	exit 1
fi
if python3 -c 'import hf_transfer' >/dev/null 2>&1; then
	export HF_HUB_ENABLE_HF_TRANSFER=1
fi

if [ -n "${HF_TOKEN:-}" ]; then
	echo "using HF_TOKEN from environment"
elif ! hf auth whoami >/dev/null 2>&1; then
	echo "ERROR: not authenticated. Run 'hf auth login' or export HF_TOKEN." >&2
	exit 1
fi

want() {
	case ",${H3BENCH_MODELS_ONLY:-h3,qwen,loras}," in
		*",$1,"*) return 0 ;;
		*) return 1 ;;
	esac
}

if want h3; then
	echo "=== [1/3] MiniMax H3 (FL2VA + Ref2VA, ~110 GB) ==="
	hf download "$H3_MODEL_ID" --local-dir "$H3BENCH_MODELS/MiniMax-H3"
fi

if want qwen; then
	echo "=== [2/3] Qwen3-VL-32B-Instruct-FP8 (text encoder) ==="
	hf download "$H3_TEXT_ENCODER_ID" --local-dir "$H3BENCH_MODELS/Qwen3-VL-32B-FP8"
fi

if want loras; then
	echo "=== [3/3] LightX2V H3 Turbo LoRAs ==="
	hf download "$H3_LORA_REPO" \
		minimax_h3_fl2v_turbo_8step_v1.0_768p_bf16.safetensors \
		minimax_h3_ref2v_turbo_8step_v1.0_768p_bf16.safetensors \
		--local-dir "$H3BENCH_MODELS/lightx2v/Minimax-h3-Turbo"
fi

echo
echo "=== disk usage ==="
du -sh "$H3BENCH_MODELS"/* 2>/dev/null || true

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
