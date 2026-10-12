#!/usr/bin/env bash
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/../env.sh"

mkdir -p "$H3BENCH_LOGS"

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

echo "=== [1/2] MiniMax H3 (FL2VA + Ref2VA) ==="
hf download MiniMaxAI/MiniMax-H3 --local-dir "$H3BENCH_MODELS/MiniMax-H3"

echo "=== [2/2] Qwen3-VL-32B-Instruct-FP8 (text encoder) ==="
hf download Qwen/Qwen3-VL-32B-Instruct-FP8 --local-dir "$H3BENCH_MODELS/Qwen3-VL-32B-FP8"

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
echo "=== FP8 text encoder check ==="
if [ -e "$H3BENCH_MODELS/Qwen3-VL-32B-FP8/config.json" ]; then
	printf '  OK      Qwen3-VL-32B-FP8\n'
else
	printf '  MISSING Qwen3-VL-32B-FP8\n'
fi
