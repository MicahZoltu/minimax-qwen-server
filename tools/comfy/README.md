# ComfyUI deployment config

ComfyUI runs as the `comfy` container on the transient GPU instance, co-resident with the SGLang servers on the single H200.
The control plane never exposes it publicly; it is reached through the reverse tunnel on `127.0.0.1:8188`.

This directory is the deployment config.
`host/up.sh comfy` is the runtime launcher, and its values come from `host/env.sh` (the single source of truth).

## Container

| Setting | Value |
| --- | --- |
| container name | `comfy` (`COMFY_CONTAINER`) |
| image | `massed/comfyui:h3-qi21-v044` (`COMFY_IMAGE`) |
| port | `127.0.0.1:8188:8188` (`COMFY_PORT`) |
| GPU | `device=0` (`H3_GPU`), shared with both SGLang servers |

## Mounts

| Host path (`host/env.sh`) | Container path | Mode |
| --- | --- | --- |
| `$MODEL_DIR` | `/models` | read-only |
| `$OUTPUT_DIR` | `/outputs` | read-write |
| `$COMFY_WORK_DIR` | `/opt/ComfyUI/user` | read-write |
| `$COMFY_CONFIG_DIR` (this directory) | `/comfy-config` | read-only |

Model weights are bind-mounted read-only from local NVMe; the persistent volume is never mounted into a container (`docs/storage.md` §6).

## Startup command

```bash
docker run -d --name comfy \
	--gpus device=0 \
	--ipc=host --shm-size=16g \
	-e PYTORCH_CUDA_ALLOC_CONF=expandable_segments:True \
	-p 127.0.0.1:8188:8188 \
	-v "$MODEL_DIR":/models:ro \
	-v "$OUTPUT_DIR":/outputs \
	-v "$COMFY_WORK_DIR":/opt/ComfyUI/user \
	-v "$COMFY_CONFIG_DIR":/comfy-config:ro \
	massed/comfyui:h3-qi21-v044 \
	python3 main.py --listen 0.0.0.0 --port 8188 --output-directory /outputs
```

`host/up.sh comfy` issues this command with values expanded from `host/env.sh`: it removes any stale `comfy` container first, binds the port through `$COMFY_PORT`, runs `$COMFY_IMAGE`, and mounts `$COMFY_CONFIG_DIR` at `/comfy-config` only when that directory exists.

## Health

ComfyUI has no `/health` route; `host/status.sh` probes `GET /system_stats` and treats a 200 as `ok`.
There is no `--restart` policy: a container must not silently restart after teardown begins (`docs/bootstrap.md` §5).

## Control-plane proxy

The control plane proxies ComfyUI under `/comfy/*` over HTTP and its WebSocket at `/comfy/ws` over the same reverse tunnel (`control/src/routes/tools.ts`, `control/src/routes/comfy-websocket.ts`, `docs/architecture.md` §7).
Both paths authenticate the session cookie and enforce the forced-password-change gate; the WebSocket upgrade additionally requires an exact `Origin` match against `web.publicOrigin`.
Public `POST /comfy/prompt` and its `/comfy/api/prompt` alias are blocked, so workflow submission goes through the control-plane queue rather than the ComfyUI UI.
The control-plane ComfyUI adapter talks to `127.0.0.1:8188` over the tunnel directly, so the public prompt block does not affect queued workflows.
The container and tunnel configuration do not change.
