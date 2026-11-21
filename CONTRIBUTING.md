# Contributing

How to develop in this repository: the tools the environment provides, the layout, the conventions, and how to validate a change.
The generic engineering rules (type safety, error handling, testing policy, architecture, module design, formatting, comments) live in `AGENTS.md`; this file covers only what is specific to this project.

## Repository layout

- `control/` -- Bun service on the always-on host (`src/{index,config,constants,context,settings,secrets,db,migrations,auth,sse,router,logger,json,launch-secrets,types}.ts`, plus `src/massed/`, `src/provisioner/`, `src/remote/`, `src/queue/`, `src/models/`, `src/storage/`, `src/routes/`, `src/web/`, `test/`). `src/config.ts` is the fixed container contract (root, `/data`, `/secrets`, listen address, trust proxy); `src/settings.ts` holds the four DB-backed runtime settings and their validation; `src/secrets.ts` reads and writes the UI-supplied secret files under `/secrets`. `src/models/` contains the single ComfyUI adapter (`comfy.ts`) and its shared support code.
- `host/` -- slim payload copied onto the transient instance (`bootstrap.sh`, `up.sh`, `down.sh`, `teardown.sh`, `status.sh`, `env.sh`). `up.sh comfy` starts the one ComfyUI runtime; there is no separate inference server and no separate model-loading step.
- `tools/comfy/` -- ComfyUI deployment config and image build inputs.
- `tools/build-comfy-image.sh` -- builds the ComfyUI runtime image from the pinned inputs.
- `docs/` -- authoritative architecture contracts.
- `examples/` -- ComfyUI API prompt `JobSubmit` payloads.

## Contracts

`docs/` holds the authoritative architecture contracts: `architecture.md`, `provisioning.md`, `queue.md`, `storage.md`, `bootstrap.md`.
Code must match them, and docs and code change together.
Do not invent architecture beyond these contracts; defer detail to them.
The runtime is one ComfyUI server on the instance's port `8188`; a job is `{model:"comfy", kind:<label>, params:{graph:<ComfyUI API prompt>}}`.

## Conventions

- **Indentation: tabs.** `.editorconfig` is authoritative: tabs, UTF-8, LF, final newline, no trailing whitespace.
- **Bash:** every script starts with `#!/usr/bin/env bash` and `set -euo pipefail` (use `set -uo pipefail` only when a non-zero exit is expected and handled). Quote all expansions. Source paths relative to `BASH_SOURCE`, never assume the caller's cwd.
- **TypeScript (Bun):** strict mode, no `any` unless unavoidable and justified. Prefer `bun:sqlite`, `Bun.spawn`, `Bun.serve`, and the standard library over new npm dependencies. If a dependency is truly needed, pin it.
- **Never commit secrets.** Secrets, generated certs, the password file, `data/`, `logs/`, `models/`, and `outputs/` are gitignored (including their `control/` counterparts, plus `*.crt`, `*.key`, `password.hash`, and `hf.env`).
- **No real credentials, tokens, or hostnames in code or docs.** Use obvious placeholders such as `<owner>` and `<token>`.

## Development environment

The dev environment has `bun` (1.3.x) but **no** Docker, NVIDIA tooling, or Python; the shipped image (`control/Dockerfile`) pins `oven/bun:1.4.3-debian`, so verify against the pinned image when runtime differences matter.
Anything that talks to ComfyUI must be testable against the in-repo mock in `control/test/mock-comfy.ts`; the test suite is GPU-free, Docker-free, and network-free.
There is no `shellcheck`; `bash -n` plus careful review is the substitute.
Do not claim a script was executed on GPUs if it was not.

## Testing and validation

Run before declaring work done:

```bash
cd control && bun test && bun run typecheck
bash -n host/bootstrap.sh && for f in host/*.sh; do bash -n "$f"; done
```

When a host script or runtime image input changes, also verify the ComfyUI image build inputs under `tools/comfy/` and the build script `tools/build-comfy-image.sh`; do not run a GPU build in the control-plane test suite.

## Definition of done

- Behavior is covered by tests that run without a GPU.
- Code matches the contracts in `docs/` (config keys, endpoints, file paths, the single ComfyUI runtime).
- The queue is persistent and resumable: killing and restarting the control plane must not corrupt state or lose completed work.
- Migrations are immutable once shipped; a new data change is a new numbered migration, and legacy rows are preserved.
- Timings are recorded as data, not inferred from log scraping where a structured value is available.

## Commits

Only commit when explicitly asked.
Author/committer is set by the orchestrator.
