#!/usr/bin/env bash
# Stop both model servers. Weights stay on disk; next start reloads in ~2-4 min.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/../env.sh"

docker rm -f "$H3_CONTAINER" "$QI_CONTAINER" 2>/dev/null || true
echo "stopped: $H3_CONTAINER $QI_CONTAINER"
