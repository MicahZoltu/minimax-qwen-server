#!/usr/bin/env bash
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/../env.sh"
mkdir -p "$H3BENCH_LOGS"

HELP="$(docker run --rm --gpus all "$H3_IMAGE" sglang serve --help 2>&1 || true)"

if [ -z "$HELP" ]; then
	echo "ERROR: could not get 'sglang serve --help' from $H3_IMAGE." >&2
	exit 1
fi

printf '%s\n' "$HELP" > "$H3BENCH_LOGS/sglang-serve-help.txt"

FLAGS=(
	--model-path
	--model-variant
	--num-gpus
	--tp-size
	--ulysses-degree
	--performance-mode
	--quantization
	--encoder-parallel
	--component-paths.text_encoder
	--lora-path
	--lora-weight-name
	--lora-scale
	--lora-alpha
	--lora-merge-mode
	--attention-backend
	--host
	--port
	--warmup-resolutions
	--warmup-num-frames
)

echo "=== flags used by h3bench ==="
missing=0
for flag in "${FLAGS[@]}"; do
	if printf '%s' "$HELP" | grep -qF -- "$flag"; then
		printf '  OK      %s\n' "$flag"
	else
		printf '  MISSING %s\n' "$flag"
		missing=$((missing + 1))
	fi
done

echo
echo "full help: $H3BENCH_LOGS/sglang-serve-help.txt"
if [ "$missing" -gt 0 ]; then
	echo "WARNING: $missing flag(s) missing; SGLang may reject them." >&2
fi
