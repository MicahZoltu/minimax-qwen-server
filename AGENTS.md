# AGENTS.md

## What this repository is

Two related but independent deliverables live here:

- The **root** scripts (`env.sh`, `bin/`, `docker/`, `docs/scheduler-contract.md`)
  deploy MiniMax H3 + Qwen-Image 2.1 co-resident on a 2x H200 NVL host.
- **`h3bench/`** is a self-contained benchmark harness that measures MiniMax H3
  quantization / acceleration arms before the production server sizing is
  finalized. It does **not** require Qwen-Image and must not import from or
  modify the root scripts.

Unless a task explicitly targets the root deployment, work inside `h3bench/`.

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
- **Never commit secrets.** `h3bench/secrets/`, generated certs, the password
  file, `data/`, `logs/`, `models/`, and `outputs/` are gitignored.
- **No real credentials, tokens, or hostnames in code or docs.** Use env vars.

## Testing and validation

The dev environment has `bun` (1.3.x) but **no** Docker, NVIDIA tooling, or
Python. Anything that talks to SGLang must be testable against the in-repo mock
server. Run before declaring work done:

```bash
cd h3bench/server && bun test
cd h3bench && bash -n bootstrap.sh && for f in scripts/*.sh; do bash -n "$f"; done
```

There is no `shellcheck` in the dev environment; `bash -n` plus careful review
is the substitute. Do not claim a script was executed on GPUs if it was not.

## Definition of done

- Behavior is covered by tests that run without a GPU.
- Docs match the code (config keys, endpoints, file paths).
- The harness is resumable: killing and restarting must not corrupt state or
  lose completed runs.
- Timings are recorded as data, not inferred from log scraping where a
  structured value is available.

## Commits

Only commit when explicitly asked. Author/committer is set by the orchestrator.
