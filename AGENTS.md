# AGENTS.md

## What this repository is

This repository is being re-architected into a **control plane that provisions
a single transient H200 NVL (141 GB) instance on demand**. The control plane
runs on an always-on host, asks Massed Compute for one instance, runs MiniMax H3
FP8 + Qwen-Image 2.1 co-resident on that one GPU, exposes ComfyUI and future
tools to multiple trusted users, serves a persistent reorderable work queue with
per-user output tagging and cross-user visibility, and tears the instance down
when it goes idle. Persistent storage is the safety net across instance
lifecycles.

Target layout (forward-looking; code not yet written):

- `control/` — Bun service on the always-on host
  (`src/{index,config,db,auth,sse,router,tls,logger}.ts`, plus `src/massed/`,
  `src/provisioner/`, `src/remote/`, `src/queue/`, `src/models/`,
  `src/storage/`, `src/routes/`, `src/web/`, `test/`).
- `host/` — slim payload copied onto the transient instance
  (`bootstrap.sh`, `up.sh`, `down.sh`, `teardown.sh`, `status.sh`, `warmup.sh`,
  `env.sh`, `docker/Dockerfile.sglang-diffusion`).
- `tools/comfy/` — ComfyUI deployment config.
- `docs/` — authoritative architecture contracts.
- `examples/` — request payloads.

**LEGACY — do not extend.** `h3bench/` (benchmark harness), the root `env.sh`,
`bin/`, and `deploy.sh` (2x-H200 runbook), and `docs/scheduler-contract.md` are
legacy. Read and mine them for reuse (router/tls/sse/db/logger/test-infra, and
the Dockerfile from the legacy root `docker/`), but do not add features to
them. They are removed once the new system lands; `docs/scheduler-contract.md`
is superseded by `docs/queue.md`.

## Contracts

`docs/` holds the authoritative architecture contracts:
`architecture.md`, `provisioning.md`, `queue.md`, `storage.md`, `bootstrap.md`.
Code must match them, and docs and code change together. Do not invent
architecture beyond these contracts; defer detail to them.

## Conventions (apply everywhere)

- **Indentation: tabs.** `.editorconfig` is authoritative: tabs, UTF-8, LF,
  final newline, no trailing whitespace.
- **No comments** in code unless a non-obvious constraint genuinely needs one.
  Prefer self-describing names and small functions.
- **Bash:** every script starts with `#!/usr/bin/env bash` and
  `set -euo pipefail` (use `set -uo pipefail` only when a non-zero exit is
  expected and handled). Quote all expansions. Source paths relative to
  `BASH_SOURCE`, never assume the caller's cwd.
- **TypeScript (Bun):** strict mode, no `any` unless unavoidable and justified.
  Prefer `bun:sqlite`, `Bun.spawn`, `Bun.serve`, and the standard library over
  new npm dependencies. If a dependency is truly needed, pin it.
- **Never commit secrets.** Secrets, generated certs, the password file,
  `data/`, `logs/`, `models/`, and `outputs/` are gitignored.
- **No real credentials, tokens, or hostnames in code or docs.** Use env vars.

## Testing and validation

The dev environment has `bun` (1.3.x) but **no** Docker, NVIDIA tooling, or
Python. Anything that talks to SGLang must be testable against the in-repo mock
server. Run before declaring work done:

```bash
cd control && bun test && bun run typecheck
bash -n host/bootstrap.sh && for f in host/*.sh; do bash -n "$f"; done
```

There is no `shellcheck` in the dev environment; `bash -n` plus careful review
is the substitute. Do not claim a script was executed on GPUs if it was not.

## Definition of done

- Behavior is covered by tests that run without a GPU.
- Code matches the contracts in `docs/` (config keys, endpoints, file paths).
- The queue is persistent and resumable: killing and restarting the control
  plane must not corrupt state or lose completed work.
- Timings are recorded as data, not inferred from log scraping where a
  structured value is available.

## Commits

Only commit when explicitly asked. Author/committer is set by the orchestrator.
