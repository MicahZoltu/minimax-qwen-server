# Massed Compute control plane

A control plane that provisions a single transient H200 NVL (141 GB) instance from Massed Compute on demand and runs MiniMax H3 FP8 + Qwen-Image 2.1 co-resident on that one GPU.
It exposes ComfyUI to multiple trusted users through a persistent, reorderable work queue with per-user output tagging and cross-user visibility, and automatically tears the instance down when it goes idle.
Persistent storage is the safety net across instance lifecycles.

## Architecture

- **Control plane** runs on an always-on host: it owns the queue, auth, model catalog, storage, and the ComfyUI front end, and it is the only component users talk to.
- **Transient instance**: on demand the control plane provisions one H200 NVL (141 GB) instance from Massed Compute and pushes a slim `host/` payload (`bootstrap.sh`, `up.sh`, `down.sh`, `teardown.sh`, `status.sh`, `warmup.sh`, `env.sh`) that brings up SGLang-Diffusion.
- **One GPU, two models**: MiniMax H3 FP8 and Qwen-Image 2.1 are co-resident on the single GPU; execution is serialized by the queue.
- **Queue**: a persistent, reorderable work queue tags outputs per user and keeps them visible across users.
- **Tools**: ComfyUI.
- **Auto-teardown**: the instance is released when idle, and persistent storage carries state safely across lifecycles.

## Repository layout

    control/      Bun service on the always-on host (queue, auth, provisioning)
    host/         slim payload copied onto the transient instance
    tools/comfy/  ComfyUI deployment config
    docs/         authoritative architecture contracts
    examples/     request payloads

## Running the control plane (Docker)

The control service ships as a Docker image (`control/Dockerfile`) that CI builds and pushes to GitHub Container Registry (`.github/workflows/build-control-image.yml`).
The Swarm host pulls that image and deploys the stack (`control/docker-compose.yml`); the host needs no build tooling.
The container runs as a non-root user, listens on plain HTTP port `80`, and keeps SQLite (`/data`) and secrets (`/secrets`) on named volumes.
The service speaks plain HTTP only and must never be exposed directly to the public internet.
A TLS-terminating reverse proxy with a certificate for the public hostname is a required component that the operator provides and runs outside the system; it terminates TLS and forwards to the control service over the stack's internal overlay network, which is the only network on which the service is reachable.
Set `web.publicOrigin` to the exact public HTTPS URL.

```bash
docker login ghcr.io
export CONTROL_IMAGE=ghcr.io/<owner>/<repo>:latest
docker stack deploy -c control/docker-compose.yml control
```

See `docs/deployment.md` for the required external setup, the CI image tags, GHCR authentication, the reverse-proxy sample, first-run admin, and runtime config.

## Docs

    docs/architecture.md    system overview and component boundaries
    docs/provisioning.md    Massed Compute instance lifecycle and teardown
    docs/queue.md           persistent reorderable queue, tagging, visibility
    docs/storage.md         persistent storage and the cross-lifecycle safety net
    docs/bootstrap.md       host payload bootstrap and model bring-up
    docs/deployment.md      Docker image and stack deployment runbook
    docs/reproducibility.md supply-chain model for the control image

Start with `docs/architecture.md`.

## Contributing

See `CONTRIBUTING.md` for the repository layout, conventions, development environment, and the full validation policy.
Run these checks before declaring work done:

```bash
cd control && bun test && bun run typecheck
bash -n host/bootstrap.sh && for f in host/*.sh; do bash -n "$f"; done
```

Open work and ideas live in `TODO.md` and `docs/good-ideas.md`.
