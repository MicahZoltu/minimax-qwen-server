#!/usr/bin/env bash
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/../env.sh"

hr() { printf '%s\n' "------------------------------------------------------------"; }

echo "=== OS ==="
if [ -r /etc/os-release ]; then
	grep -E '^(PRETTY_NAME|VERSION_ID)=' /etc/os-release || true
fi
echo "kernel: $(uname -r)"

hr
echo "=== GPUs ==="
if command -v nvidia-smi >/dev/null 2>&1; then
	nvidia-smi --query-gpu=index,name,memory.total,memory.used,driver_version --format=csv || true
else
	echo "nvidia-smi MISSING"
fi

hr
echo "=== Interconnect topology ==="
if command -v nvidia-smi >/dev/null 2>&1; then
	nvidia-smi topo -m 2>/dev/null || echo "(topo unavailable)"
else
	echo "(nvidia-smi unavailable)"
fi

hr
echo "=== CPU / RAM ==="
echo "vCPU: $(nproc)"
free -h | awk 'NR == 1 || NR == 2'

hr
echo "=== Disk ==="
df -h "$H3BENCH_ROOT" / 2>/dev/null || df -h "$H3BENCH_ROOT"
avail_kb="$(df -Pk "$H3BENCH_ROOT" | awk 'NR == 2 {print $4}')"
avail_kb="${avail_kb:-0}"
avail_gb=$((avail_kb / 1024 / 1024))
echo
echo "free at $H3BENCH_ROOT: ${avail_gb} GB (${avail_kb} KB)"
if [ "$avail_gb" -lt 500 ]; then
	echo "WARNING: less than 500 GB free. MiniMax H3 (both partitions, ~250-350 GB on" >&2
	echo "         disk) plus the FP8 text encoder, LoRAs, the SGLang image and outputs" >&2
	echo "         need roughly 500 GB. Free space, or download a subset with" >&2
	echo "         H3BENCH_MODELS_ONLY (h3,qwen,loras) and prune between arms." >&2
fi

hr
echo "=== Docker ==="
if command -v docker >/dev/null 2>&1; then
	docker --version || true
	docker info 2>/dev/null | grep -iE 'runtime|nvidia' || echo "  (nvidia runtime not visible)"
else
	echo "NOT INSTALLED -- bootstrap.sh installs it"
fi

hr
echo "=== Tooling ==="
for tool in curl jq ffmpeg openssl unzip nvidia-smi bun; do
	printf '%-12s %s\n' "$tool" "$(command -v "$tool" 2>/dev/null || echo MISSING)"
done
