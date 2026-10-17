# Contributing

How to develop in this repository: the tools the environment provides, the layout, the conventions, and how to validate a change.
The generic engineering rules (type safety, error handling, testing policy, architecture, module design, formatting, comments) live in `AGENTS.md`; this file covers only what is specific to this project.

## Repository layout

- `control/` — Bun service on the always-on host (`src/{index,config,settings,secrets,db,auth,sse,router,logger}.ts`, plus `src/massed/`, `src/provisioner/`, `src/remote/`, `src/queue/`, `src/models/`, `src/storage/`, `src/routes/`, `src/web/`, `test/`).
- `host/` — slim payload copied onto the transient instance (`bootstrap.sh`, `up.sh`, `down.sh`, `teardown.sh`, `status.sh`, `warmup.sh`, `env.sh`, `docker/Dockerfile.sglang-diffusion`).
- `tools/comfy/` — ComfyUI deployment config.
- `docs/` — authoritative architecture contracts.
- `examples/` — request payloads.

The new system is implemented under `control/` and `host/`.
The legacy benchmark harness (`h3bench/`), the root `env.sh`, `bin/`, `deploy.sh`, the root `docker/`, and `docs/scheduler-contract.md` have been removed.
Their container-launch patterns, warmup ideas, and the SGLang-Diffusion Dockerfile were carried into `host/`; `docs/queue.md` supersedes `docs/scheduler-contract.md`.

## Contracts

`docs/` holds the authoritative architecture contracts: `architecture.md`, `provisioning.md`, `queue.md`, `storage.md`, `bootstrap.md`.
Code must match them, and docs and code change together.
Do not invent architecture beyond these contracts; defer detail to them.

## Conventions

- **Indentation: tabs.** `.editorconfig` is authoritative: tabs, UTF-8, LF, final newline, no trailing whitespace.
- **Bash:** every script starts with `#!/usr/bin/env bash` and `set -euo pipefail` (use `set -uo pipefail` only when a non-zero exit is expected and handled). Quote all expansions. Source paths relative to `BASH_SOURCE`, never assume the caller's cwd.
- **TypeScript (Bun):** strict mode, no `any` unless unavoidable and justified. Prefer `bun:sqlite`, `Bun.spawn`, `Bun.serve`, and the standard library over new npm dependencies. If a dependency is truly needed, pin it.
- **Never commit secrets.** Secrets, generated certs, the password file, `data/`, `logs/`, `models/`, and `outputs/` are gitignored (including their `control/` counterparts, `control/config/settings.json`, `*.crt`, `*.key`, `password.hash`, and `hf.env`).
- **No real credentials, tokens, or hostnames in code or docs.** Use env vars.

## Development environment

The dev environment has `bun` (1.3.x) but **no** Docker, NVIDIA tooling, or Python; the shipped image (`control/Dockerfile`) pins `oven/bun:1.4.3-debian`, so verify against the pinned image when runtime differences matter.
Anything that talks to SGLang must be testable against the in-repo mock server.
There is no `shellcheck`; `bash -n` plus careful review is the substitute.
Do not claim a script was executed on GPUs if it was not.

## Testing and validation

Run before declaring work done:

```bash
cd control && bun test && bun run typecheck
bash -n host/bootstrap.sh && for f in host/*.sh; do bash -n "$f"; done
```

## Definition of done

- Behavior is covered by tests that run without a GPU.
- Code matches the contracts in `docs/` (config keys, endpoints, file paths).
- The queue is persistent and resumable: killing and restarting the control plane must not corrupt state or lose completed work.
- Timings are recorded as data, not inferred from log scraping where a structured value is available.

## Commits

Only commit when explicitly asked.
Author/committer is set by the orchestrator.
