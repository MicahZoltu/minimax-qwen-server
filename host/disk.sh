#!/usr/bin/env bash
# Sourced by bootstrap.sh and status.sh as the one implementation of the free and total space figures; the free-space threshold and its comparison live in bootstrap.sh.

# Both figures come from one df line, so they describe the same filesystem.
disk_space_gb() {
	local dir="$1" measured free_gb=0 total_gb=0
	measured="$(df -Pk "$dir" 2>/dev/null | awk 'NR==2 { printf "%d %d", $4 / 1024 / 1024, $2 / 1024 / 1024 }' || true)"
	if [ -n "$measured" ]; then
		free_gb="${measured%% *}"
		total_gb="${measured#* }"
	fi
	printf '%s %s' "$free_gb" "$total_gb"
}
