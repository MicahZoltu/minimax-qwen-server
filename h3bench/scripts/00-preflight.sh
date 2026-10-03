#!/usr/bin/env bash
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/../env.sh"

if ! command -v nvidia-smi >/dev/null 2>&1; then
	echo "ERROR: nvidia-smi not found; an NVIDIA driver is required." >&2
	exit 1
fi

echo "=== OS ==="
if [ -r /etc/os-release ]; then
	grep -E '^(PRETTY_NAME|VERSION_ID)=' /etc/os-release || true
fi
echo "kernel: $(uname -r)"

echo
echo "=== GPUs ==="
nvidia-smi --query-gpu=index,name,memory.total,memory.used,driver_version --format=csv

echo
echo "=== Interconnect topology ==="
nvidia-smi topo -m

echo
echo "=== Tools ==="
for tool in curl jq ffmpeg openssl unzip nvidia-smi bun; do
	printf '%-12s %s\n' "$tool" "$(command -v "$tool" 2>/dev/null || echo MISSING)"
done
