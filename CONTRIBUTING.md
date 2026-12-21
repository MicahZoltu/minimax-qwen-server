# Contributing

How to develop in this repository: the tools the environment provides, the layout, the conventions, and how to validate a change.
The generic engineering rules (type safety, error handling, testing policy, architecture, module design, formatting, comments) live in `AGENTS.md`; this file covers only what is specific to this project.

## Repository layout

- `control/` — Bun service on the always-on host: `src/{index,config,constants,context,settings,secrets,db,migrations,auth,sse,router,logger,json,launch-secrets,types}.ts`, plus `src/massed/`, `src/provisioner/`, `src/remote/`, `src/queue/`, `src/models/`, `src/outputs/`, `src/routes/`, `src/web/`, and the GPU-free `test/`. `src/models/tela.ts` is the single engine adapter, `src/routes/tela.ts` is the queue-backed `/tela` façade, and `src/models/support.ts` holds the shared adapter code.
- `host/` — payload copied onto the transient instance (`bootstrap.sh`, `up.sh`, `down.sh`, `teardown.sh`, `status.sh`, `env.sh`). `env.sh` is the single source of truth for host paths, the engine image and commit pins, the model list, thresholds, timeouts, and package pins.
- `docs/` — the deployment runbook and `good-ideas.md`.
- `quality-tests/` — media used to exercise a generation by hand; not part of the test suite.

## Contracts

One Tela engine (`model = "tela"`) runs on one RTX PRO 6000 and is reachable only by the control plane, over SSH plus a reverse tunnel; a job is `{model:"tela", kind:<label>, params:{request:<Tela request>, inputs:[...]}}`.
`control/src/types.ts` holds the injectable contracts; `control/src/constants.ts` and `host/env.sh` hold the fixed values; `control/src/config.ts` holds the container paths.
A behavior change updates the code and `docs/deployment.md` together, and does not add a document that repeats the code.

## Conventions

- **Indentation: tabs.** `.editorconfig` is authoritative: tabs, UTF-8, LF, final newline, no trailing whitespace.
- **Bash:** every script starts with `#!/usr/bin/env bash` and `set -euo pipefail` (use `set -uo pipefail` only when a non-zero exit is expected and handled). Quote all expansions. Source paths relative to `BASH_SOURCE`, never assume the caller's cwd.
- **TypeScript (Bun):** strict mode, no `any` unless unavoidable and justified. Prefer `bun:sqlite`, `Bun.spawn`, `Bun.serve`, and the standard library over new npm dependencies. If a dependency is truly needed, pin it.
- **Never commit secrets.** Secrets, generated certs, the password file, `data/`, `logs/`, `models/`, and `outputs/` are gitignored (including their `control/` counterparts, plus `*.crt`, `*.key`, `password.hash`, and `hf.env`).
- **No real credentials, tokens, or hostnames in code or docs.** Use obvious placeholders such as `<owner>` and `<token>`.

## Development environment

The dev environment has `bun` (1.3.x) but no Docker, NVIDIA tooling, or Python; the shipped image (`control/Dockerfile`) pins `oven/bun:1.4.3-debian`, so verify against the pinned image when runtime differences matter.
Anything that talks to the Tela engine must be testable against the in-repo mock in `control/test/mock-tela.ts`; the test suite is GPU-free, Docker-free, and network-free.
There is no `shellcheck`; `bash -n` plus careful review is the substitute.
Do not claim a script ran on hardware it did not run on.

## Testing and validation

Run before declaring work done:

```bash
cd control && bun test && bun run typecheck
for f in host/*.sh; do bash -n "$f"; done
```

## Definition of done

- Behavior is covered by tests that run without a GPU.
- The queue is persistent and resumable: killing and restarting the control plane must not corrupt state or lose completed work.
- Migrations are immutable once shipped; a new data change is a new numbered migration, and legacy rows are preserved.
- Timings are recorded as data, not inferred from log scraping where a structured value is available.

## Commits

Only commit when explicitly asked.
Author/committer is set by the orchestrator.
