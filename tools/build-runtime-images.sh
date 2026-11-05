#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HOST_ROOT="$REPO_ROOT/host"
export SGLANG_BUILD_DIR="${SGLANG_BUILD_DIR:-${TMPDIR:-/tmp}/sglang-build}"
source "$HOST_ROOT/env.sh"

prepare_sglang_source

sglang_image="${SGLANG_IMAGE_REF:-$IMAGE_TAG}"
comfy_image="${COMFY_IMAGE_REF:-$COMFY_IMAGE}"

sglang_cache_args=()
comfy_cache_args=()
if [ -n "${BUILD_CACHE_REF:-}" ]; then
	sglang_cache_args=(--cache-from "type=registry,ref=${BUILD_CACHE_REF}/sglang:cache" --cache-to "type=registry,ref=${BUILD_CACHE_REF}/sglang:cache,mode=max")
	comfy_cache_args=(--cache-from "type=registry,ref=${BUILD_CACHE_REF}/comfy:cache" --cache-to "type=registry,ref=${BUILD_CACHE_REF}/comfy:cache,mode=max")
fi

ARTIFACTS_OUT_DIR="${ARTIFACTS_OUT_DIR:-}"

output_args=(--load)
if [ "${PUSH:-0}" = "1" ] && [ -z "$ARTIFACTS_OUT_DIR" ]; then
	output_args=(--push)
fi

docker buildx build --target runtime --build-arg CUDA_BASE_IMAGE="$SGLANG_CUDA_BASE_IMAGE" --build-arg CUDA_VERSION=13.0.3 --build-arg BRANCH_TYPE=local --build-arg SETUPTOOLS_SCM_PRETEND_VERSION="${SGLANG_SOURCE_TAG#v}" --build-arg FLASHINFER_JIT_CACHE_ARCH="$FLASHINFER_JIT_CACHE_ARCH" --build-arg INSTALL_FLASHINFER_JIT_CACHE=1 --build-arg SGL_VERSION="${SGLANG_SOURCE_TAG#v}" "${sglang_cache_args[@]}" "${output_args[@]}" -f "$HOST_ROOT/docker/Dockerfile.sglang-diffusion" -t "$sglang_image" "$SGLANG_BUILD_DIR/src"

docker buildx build --build-arg COMFYUI_REF="$COMFYUI_REF" --build-arg COMFYUI_COMMIT="$COMFYUI_COMMIT" "${comfy_cache_args[@]}" "${output_args[@]}" -f "$COMFY_CONFIG_DIR/Dockerfile.debian" -t "$comfy_image" "$COMFY_CONFIG_DIR"

if [ "${PUSH:-0}" = "1" ] && [ -n "$ARTIFACTS_OUT_DIR" ]; then
	docker push "$sglang_image"
	docker push "$comfy_image"
fi

if [ -n "$ARTIFACTS_OUT_DIR" ]; then
	mkdir -p "$ARTIFACTS_OUT_DIR"
	if [ "$sglang_image" != "$IMAGE_TAG" ]; then
		docker tag "$sglang_image" "$IMAGE_TAG"
	fi
	if [ "$comfy_image" != "$COMFY_IMAGE" ]; then
		docker tag "$comfy_image" "$COMFY_IMAGE"
	fi
	sglang_tarball="$ARTIFACTS_OUT_DIR/$IMAGE_TARBALL"
	comfy_tarball="$ARTIFACTS_OUT_DIR/$COMFY_IMAGE_TARBALL"
	docker save -o "$sglang_tarball.tmp.$$" "$IMAGE_TAG"
	mv -f "$sglang_tarball.tmp.$$" "$sglang_tarball"
	docker save -o "$comfy_tarball.tmp.$$" "$COMFY_IMAGE"
	mv -f "$comfy_tarball.tmp.$$" "$comfy_tarball"
fi

if [ "${PUSH:-0}" != "1" ]; then
	docker image inspect --format '{{index .RepoTags 0}} {{.Size}}' "$sglang_image" "$comfy_image"
fi
