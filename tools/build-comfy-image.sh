#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HOST_ROOT="$REPO_ROOT/host"
source "$HOST_ROOT/env.sh"

comfy_image="${COMFY_IMAGE_REF:-$COMFY_IMAGE}"

cache_args=()
if [ -n "${BUILD_CACHE_REF:-}" ]; then
	cache_args=(--cache-from "type=registry,ref=${BUILD_CACHE_REF}/comfy:cache" --cache-to "type=registry,ref=${BUILD_CACHE_REF}/comfy:cache,mode=max")
fi

ARTIFACTS_OUT_DIR="${ARTIFACTS_OUT_DIR:-}"

output_args=(--load)
if [ "${PUSH:-0}" = "1" ] && [ -z "$ARTIFACTS_OUT_DIR" ]; then
	output_args=(--push)
fi

docker buildx build --build-arg COMFYUI_REF="$COMFYUI_REF" --build-arg COMFYUI_COMMIT="$COMFYUI_COMMIT" "${cache_args[@]}" "${output_args[@]}" -f "$COMFY_CONFIG_DIR/Dockerfile.debian" -t "$comfy_image" "$COMFY_CONFIG_DIR"

if [ "${PUSH:-0}" = "1" ] && [ -n "$ARTIFACTS_OUT_DIR" ]; then
	docker push "$comfy_image"
fi

if [ -n "$ARTIFACTS_OUT_DIR" ]; then
	mkdir -p "$ARTIFACTS_OUT_DIR"
	if [ "$comfy_image" != "$COMFY_IMAGE" ]; then
		docker tag "$comfy_image" "$COMFY_IMAGE"
	fi
	comfy_tarball="$ARTIFACTS_OUT_DIR/$COMFY_IMAGE_TARBALL"
	docker save -o "$comfy_tarball.tmp.$$" "$COMFY_IMAGE"
	mv -f "$comfy_tarball.tmp.$$" "$comfy_tarball"
fi

if [ "${PUSH:-0}" != "1" ]; then
	docker image inspect --format '{{index .RepoTags 0}} {{.Size}}' "$comfy_image"
fi
