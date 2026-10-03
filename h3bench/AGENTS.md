# h3bench — agent notes

Self-contained MiniMax H3 benchmark harness. Read `docs/architecture.md` first:
it is the interface contract every module must honour.

## Layout

```
bootstrap.sh              one-shot host entry point (installs, starts web app)
env.sh                    paths, ports, GPU ids (sourced by every script)
config/
  settings.json           runtime defaults (ports, paths, limits)
  arms.json               benchmark arms and their serve/request parameters
  cases.overrides.json    per-case corrections to the auto-generated manifest
scripts/                  host setup + provisioning (bash, idempotent)
docker/Dockerfile         pinned SGLang-Diffusion runtime image
server/                   Bun web control plane + benchmark engine
  src/types.ts            shared types (the contract)
  src/pipeline/           case parsing, request building, SGLang control, runs
  src/web/                static frontend served by the app
  test/                   bun tests, all GPU-free
docs/                     architecture + benchmark protocol
```

## Rules

- Tabs, no comments, strict TypeScript, `set -euo pipefail` in bash.
- The benchmark engine is TypeScript; shell scripts only do host provisioning
  and are always invoked with an explicit cwd and absolute paths.
- Every externally visible behaviour (HTTP route, config key, DB column,
  manifest field) must be documented in `docs/architecture.md`.
- No module may import from the repository root scripts (`../env.sh`,
  `../bin/`). `h3bench` is independent.
- Tests must pass with no GPU, no Docker, no network: use the mock SGLang
  server and fixture zips.

## Commands

```bash
cd server && bun test
cd server && bun run typecheck
cd .. && bash -n bootstrap.sh && for f in scripts/*.sh; do bash -n "$f"; done
```
