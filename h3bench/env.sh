#!/usr/bin/env bash
# Paths and build knobs for the h3bench host. Sourced by every script.
# The server's runtime configuration is config/settings.json, not this file.

H3BENCH_ROOT="${H3BENCH_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
export H3BENCH_ROOT

export H3BENCH_CONFIG="$H3BENCH_ROOT/config"
export H3BENCH_DATA="$H3BENCH_ROOT/data"
export H3BENCH_LOGS="$H3BENCH_ROOT/logs"
export H3BENCH_SECRETS="$H3BENCH_ROOT/secrets"
export H3BENCH_MODELS="$H3BENCH_ROOT/models"
export H3BENCH_OUTPUTS="$H3BENCH_ROOT/outputs"
export H3BENCH_CASES="$H3BENCH_ROOT/quality-tests"

export H3BENCH_PORT="${H3BENCH_PORT:-${H3BENCH_WEB_PORT:-8443}}"
export H3BENCH_WEB_PORT="$H3BENCH_PORT"

export H3_IMAGE="${H3_IMAGE:-h3bench/sglang:h3}"
export H3_BASE_IMAGE="${H3_BASE_IMAGE:-lmsysorg/sglang:latest}"
export H3_SGLANG_REF="${H3_SGLANG_REF:-v0.5.21}"

export H3BENCH_CONTAINER_PREFIX="${H3BENCH_CONTAINER_PREFIX:-h3bench}"

export H3BENCH_SSH_USER="${H3BENCH_SSH_USER:-ubuntu}"
