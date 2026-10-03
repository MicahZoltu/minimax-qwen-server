# h3bench

GPU-free benchmark harness for MiniMax H3 quantization and acceleration arms on
a 2x H200 NVL host. The shell scripts here only provision the host; all stateful
and interactive behaviour lives in the Bun web app under `server/`.

The interface contract is `docs/architecture.md`. Read it before changing any
route, config key, path, or DB column.

## Prerequisites

- Ubuntu 24.04 with `sudo`.
- 2x NVIDIA H200 NVL with a working driver (`nvidia-smi`).
- A Hugging Face token with access to `MiniMaxAI/MiniMax-H3` (gated).
- Roughly 500 GB free disk at the repository root. MiniMax H3 ships both the
  FL2VA and Ref2VA partitions (the repo is several hundred GB on disk); the
  harness also stores the FP8 text encoder, the LightX2V LoRAs, the SGLang
  image, and generated outputs. The preflight warns below 500 GB. To fit a
  smaller disk, use `H3BENCH_MODELS_ONLY` (a comma list of `h3,qwen,loras`) and
  prune between arms.

## Bootstrap

Get the committed files onto the host with `deploy.sh` (repository root), then
run one command:

```bash
./deploy.sh user@host
ssh user@host 'cd massed-h3-qi21/h3bench && bash bootstrap.sh'
```

`deploy.sh` transfers only the files committed to git (`git archive HEAD`), so
untracked and ignored paths are never sent. Case archives under `quality-tests/`
are uploaded later through the web UI, `node_modules/` is installed on the host
by `bootstrap.sh` (`bun install`), and `secrets/`, `data/`, `logs/`, `models/`,
and `outputs/` are generated on the host.

The equivalent raw transfer is:

```bash
git archive --format=tar.gz HEAD | ssh user@host \
    'mkdir -p ~/massed-h3-qi21 && tar -xzf - -C ~/massed-h3-qi21'
```

It is idempotent and resumable. It checks the host, installs minimal apt
prerequisites and Bun, generates the web password and a self-signed TLS
certificate, installs server dependencies, starts the web app (a systemd unit
`h3bench-web.service`, or a `nohup` process when systemd is unavailable), then
installs Docker Engine and the NVIDIA Container Toolkit while the UI is already
reachable. On the first run the generated 5-word passphrase is printed once in a
boxed banner; save it. Re-runs leave the existing password untouched and do not
print it again.

Do not run bootstrap with `sudo`: it calls `sudo` itself for the steps that need
root, and running the whole script as root would leave `secrets/` owned by root
and unreadable by the service user.

The SGLang base image defaults to the mutable tag
`lmsysorg/sglang:latest`. For reproducible builds, override `H3_BASE_IMAGE` with
a digest reference, for example
`H3_BASE_IMAGE=lmsysorg/sglang@sha256:<digest> bash bootstrap.sh`.

If Docker was just installed, log out and back in for the `docker` group to
apply. Host provisioning (Docker Engine + NVIDIA Container Toolkit) runs during
bootstrap and is streamed to `logs/install-deps.log`; follow it in the UI's
**Setup log** viewer. Then finish setup from the UI: **download models** and
**build image**.

Model downloads run as the service user and need Hugging Face access to the
gated H3 repo. Either export `HF_TOKEN` before `bootstrap.sh` (it is written to
`secrets/hf.env`, mode 0600, and loaded by the systemd unit) or run
`hf auth login` as the service user; downloads use the default Hugging Face
cache, so that login is found.

The server's source of truth for GPU ids, SGLang ports, image, and limits is
`config/settings.json`; `env.sh` only holds paths and build knobs.

## Host hardening (recommended)

After bootstrap, harden the host's SSH access. This step is **manual and
destructive**: it restricts SSH to public-key authentication, allows only a
single account, and disables every other human account on the host. It is never
run automatically.

```bash
sudo bash scripts/05-harden-ssh.sh
```

Run it from an account that will survive the change, i.e. the target account
itself (default `ubuntu`, override with `H3BENCH_SSH_USER`). The target user
must already have a non-empty `~/.ssh/authorized_keys`, or the script aborts:
it refuses to disable password authentication when no key can log in.

Useful flags:

- `--list` prints the human accounts that would be disabled, makes no changes,
  and needs no root. This is the safe way to preview the blast radius.
- `--dry-run` prints every planned action (backups, config writes, account
  changes, sshd reload) without making changes.
- `--yes` skips the interactive confirmation, which otherwise asks you to type
  the target username.
- `--purge` deletes accounts with `userdel -r` instead of the default, which
  disables them with `usermod -L -s /usr/sbin/nologin`.

Before changing anything the script backs up `sshd_config`, the
`sshd_config.d/*.conf` drop-ins, and `/etc/passwd`, `/etc/shadow`,
`/etc/group` into a timestamped directory under `secrets/` (mode 0700). It
writes `sshd_config.d/00-h3bench-hardening.conf`, removes cloud-init's
`50-cloud-init.conf`, and disables cloud-init password auth via
`/etc/cloud/cloud.cfg.d/99-h3bench-ssh.cfg`. It validates the result with
`sshd -t`/`sshd -T` and restores the backups if validation fails.

Disabling an account does not stop an already-running service: the
`h3bench-web` systemd unit keeps running after its user can no longer log in.

**Keep your current session open.** Before disconnecting, verify a brand-new
key-based login as the target account from a second terminal:

```bash
ssh -o PreferredAuthentications=publickey -o PasswordAuthentication=no ubuntu@<host>
```

Only close the current session once that login succeeds.

## Web UI

Served at `https://<primary-ip>:8443`. The listen port is `H3BENCH_PORT`
(default `8443`, or the legacy `H3BENCH_WEB_PORT`); `bootstrap.sh` exports it
and writes it into the systemd unit, so the printed URL and health check match
the value the server binds. It provides:

- host/GPU/docker/model/image status and streaming setup logs;
- case upload and manifest review (`quality-tests/*.zip`);
- benchmark start/stop and live progress over SSE;
- run results, output video playback, and per arm x case aggregates.

All routes live under `/api`; everything except `POST /api/login` and
`GET /healthz` needs a session cookie, and mutating routes also need the
`X-H3Bench: 1` header.

## Arms

Defined in `config/arms.json`:

| id | label | quantization | steps | LoRA |
|----|-------|--------------|-------|------|
| `bf16` | H3 BF16 (native) | none | 50 | — |
| `fp8` | H3 FP8 (near-lossless) | fp8 + FP8 text encoder | 50 | — |
| `bf16_8step` | H3 BF16 @ 8 steps (control) | none | 8 | — |
| `lightx2v_8step` | LightX2V Turbo 8-step | none | 8 | LightX2V |

FastH3 and INT8 were evaluated and excluded. FastH3 (FastVideo) supports
**T2VA only**, with no FL2VA/Ref2VA checkpoint, so it cannot run 12 of the 13
cases. There is no near-lossless official INT8 for H3; SGLang `convrot_int8` is
approximate, so FP8 is the near-lossless arm.

## Partitions

MiniMax H3 ships two task partitions that must be served **separately**:
`fl2va` serves `t2va` and `fl2va`, `ref2va` serves `ref2va`. A single
official-weights server cannot serve both, so each arm runs in two sequential
passes (`--model-variant fl2va`, then `--model-variant ref2va`). The passes are
sequential so the two full model copies never coexist in VRAM.

## Layout and state

```
bootstrap.sh            one-shot host entry point
env.sh                  paths, ports, GPU ids (sourced by every script)
scripts/                host provisioning (idempotent bash)
docker/Dockerfile       SGLang-Diffusion runtime image
server/                 Bun web control plane + benchmark engine
config/                 settings.json, arms.json, cases.overrides.json
secrets/                password.hash, tls.crt, tls.key   (gitignored)
logs/                   web.log, build.log, install-deps.log, sglang-serve-help.txt
data/                   h3bench.sqlite, media/, uploads/   (gitignored)
models/                 MiniMax-H3/, Qwen3-VL-32B-FP8/, lightx2v/Minimax-h3-Turbo/
outputs/<arm>/<case>/run-<n>.mp4
```

`scripts/` in order: `00-preflight.sh`, `01-install-deps.sh`,
`02-fetch-models.sh`, `03-build-image.sh`, `04-verify-flags.sh`,
`05-harden-ssh.sh`. The CLI
fallback `10-run-benchmark.sh` starts a run through the web API when the UI is
not convenient.

## Models and LoRA paths

`02-fetch-models.sh` downloads the two LightX2V Turbo safetensors into
`models/lightx2v/Minimax-h3-Turbo/`. `models/` is bind-mounted read-only at
`/models` in the SGLang container, so `config/arms.json` sets
`lora.path = "lightx2v/Minimax-h3-Turbo"`, which the server resolves as
`/models/<lora.path>`. If you move the safetensors, keep `lora.path` relative to
`models/` (and therefore to `/models`).

## Security

- TLS uses a self-signed certificate (`secrets/tls.crt`, `secrets/tls.key`,
  mode 0600). Browsers show a one-time trust warning; the UI repeats it.
- The password is 5 random words, stored only as a scrypt hash in
  `secrets/password.hash`; the plaintext is printed once and never persisted.
- The web port is exposed on all interfaces (`0.0.0.0`). Bind it to a trusted
  network or firewall it; do not expose it to the public internet.
- Login is locked out after repeated failures, and sessions are
  `HttpOnly`, `Secure`, `SameSite=Strict`.
