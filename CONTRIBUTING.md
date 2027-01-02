# Contributing

How to develop in this repository: the tools the environment provides, the contracts, the conventions, and how to validate a change.
The generic engineering rules (type safety, error handling, testing policy, architecture, module design, formatting, comments) live in `AGENTS.md`; this file covers only what is specific to this project.

## Contracts

One Tela engine (`model = "tela"`) runs on one RTX PRO 6000 and is reachable only by the control plane; `README.md` "How a request travels" states the instance's inbound port and how the control plane reaches the engine.
A job is `{model:"tela", kind:<label>, params:{request:<Tela request>, inputs:[...]}}`.
`control/src/types.ts` holds the injectable contracts; `control/src/constants.ts` and `host/env.sh` hold the fixed values; `control/src/config.ts` holds the container paths.
A behavior change updates the code and `docs/deployment.md` together, and does not add a document that repeats the code.

## Conventions

- **Indentation: tabs.** `.editorconfig` is authoritative: tabs, UTF-8, LF, final newline, no trailing whitespace.
- **Bash:** every script starts with `#!/usr/bin/env bash` and `set -euo pipefail`, except the sourced libraries under `host/`, which set no shell options because they must not change the caller's shell, and `status.sh` and `teardown.sh`, which use `set -uo pipefail` so a failing probe or teardown step does not abort the rest. Quote all expansions. Source paths relative to `BASH_SOURCE`, never assume the caller's cwd.
- **TypeScript (Bun):** strict mode, no `any` unless unavoidable and justified. Prefer `Bun.spawn`, `Bun.serve`, and the standard library over new npm dependencies. If a dependency is truly needed, pin it.
- **Never commit secrets.** Secrets, generated certs, the password file, `data/`, `logs/`, `models/`, and `outputs/` are gitignored (including their `control/` counterparts, plus `*.crt`, `*.key`, `password.hash`, and `hf.env`).
- **No real credentials, tokens, or hostnames in code or docs.** Use obvious placeholders such as `<owner>` and `<token>`.

## Development environment

The dev environment has `bun` (1.3.x) but no Docker, NVIDIA tooling, or Python; the shipped image (`control/Dockerfile`) pins `oven/bun:1.4.3-debian`, so verify against the pinned image when runtime differences matter.
Anything that talks to the Tela engine must be testable against the in-repo mock in `control/test/mock-tela.ts`; the test suite is GPU-free, Docker-free, and network-free, and stays off the filesystem apart from the shell decision-logic tests `AGENTS.md` "In-memory tests only" describes, which need `bash`, coreutils, `tar`, `gzip`, and `sed` on PATH.
There is no `shellcheck`; `bash -n` plus careful review is the substitute.
Do not claim a script ran on hardware it did not run on.

## Testing and validation

`AGENTS.md` "Testing Policy" is the rule for what the suite covers, and `AGENTS.md` "In-memory tests only" is the one exception for the shell decision-logic tests, including what they stub and stand in for; a shell script's fail-fast check stays a runtime check in the script (`AGENTS.md` "Shell scripts fail fast at runtime, and that is not a test"), and the suite does not stand in for it.

Run before declaring work done:

```bash
(cd control && bun test && bun run typecheck)
for f in host/*.sh; do bash -n "$f"; done
```

## Definition of done

- Business logic is covered by tests that run without a GPU, Docker, or network.
- Work state lives in memory and on the instance, never on the control plane's disk: restarting the control plane clears the jobs, the queue, the output list, and the staged inputs, and must never corrupt the configuration or the instance record.
- A restart finds the instance the deployment had and adopts it: the instance record and the pinned instance host keys are the only means by which the restarted control plane names an instance, and only a record settled `ready` whose host confirms itself ready is adopted.
- Timings are recorded as data, not inferred from log scraping where a structured value is available.

## Commits

Only commit when explicitly asked.
Author/committer is set by the orchestrator.
