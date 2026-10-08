#!/usr/bin/env bash
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REMOTE_DIR="massed-h3-qi21"

if [ "$#" -ne 1 ]; then
	echo "usage: $0 [user@]host" >&2
	exit 2
fi

REMOTE="$1"

case "$REMOTE" in
	-*|"")
		echo "error: remote must be a host or <user@host>, not an option" >&2
		exit 2
		;;
esac

if [ -n "$(git -C "$HERE" status --porcelain)" ]; then
	echo "warning: uncommitted changes are NOT transferred; commit first." >&2
	echo "warning: proceeding with the committed HEAD tree only." >&2
fi

FILE_COUNT="$(git -C "$HERE" ls-tree -r --name-only HEAD | wc -l | tr -d '[:space:]')"

git -C "$HERE" archive --format=tar.gz HEAD | ssh "$REMOTE" "mkdir -p '$REMOTE_DIR' && tar -xzf - -C '$REMOTE_DIR'"

echo "transferred $FILE_COUNT committed files"
echo "remote:     $REMOTE"
echo "remote-dir: $REMOTE_DIR"
echo "next:       ssh $REMOTE 'cd $REMOTE_DIR/h3bench && bash bootstrap.sh'"
