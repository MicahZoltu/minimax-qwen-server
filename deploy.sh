#!/usr/bin/env bash
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REMOTE=""
REMOTE_DIR=""
LIST=0

usage() {
	cat <<'EOF'
Usage: deploy.sh [--list] [--help] <user@host> [remote-dir]

Transfer only the files committed to git (the HEAD tree) to a remote host.
Untracked and gitignored paths are never sent, and .git is never transferred.

Options:
  --list   list the committed files that would be transferred, then exit
  --help   print this help and exit

Arguments:
  <user@host>    ssh destination (must contain @)
  [remote-dir]   target directory on the host, relative to the remote home or
                 absolute (default: massed-h3-qi21). A leading ~ is not
                 expanded; use a relative path or an absolute path.

Intentionally excluded:
  quality-tests/  upload case archives through the web UI
  node_modules/   bootstrap.sh runs `bun install` on the host
  secrets/        generated on the host
  data/           generated on the host
  logs/           generated on the host
  models/         downloaded on the host
  outputs/        generated on the host
EOF
}

list_committed() {
	echo "# committed files only (git HEAD); untracked and ignored paths are excluded"
	git -C "$HERE" ls-tree -r --name-only HEAD
}

POSITIONAL=()
while [ "$#" -gt 0 ]; do
	case "$1" in
		--list)
			LIST=1
			;;
		--help|-h)
			usage
			exit 0
			;;
		--*)
			echo "error: unknown option: $1" >&2
			usage >&2
			exit 2
			;;
		*)
			POSITIONAL+=("$1")
			;;
	esac
	shift
done

if [ "${#POSITIONAL[@]}" -gt 2 ]; then
	echo "error: too many arguments" >&2
	usage >&2
	exit 2
fi

REMOTE="${POSITIONAL[0]:-}"
REMOTE_DIR="${POSITIONAL[1]:-massed-h3-qi21}"

if [ "$LIST" -eq 1 ]; then
	list_committed
	exit 0
fi

if [ -z "$REMOTE" ]; then
	echo "error: missing <user@host>" >&2
	usage >&2
	exit 2
fi

case "$REMOTE" in
	*@*)
		;;
	*)
		echo "error: remote must look like <user@host>" >&2
		usage >&2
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
