# ComfyUI deployment config

ComfyUI runs as the `comfy` container on the transient GPU instance and is the only runtime on the single H200.
The control plane never exposes it publicly; it is reached through the reverse tunnel on `127.0.0.1:8188`.

This directory is the deployment config.
`host/up.sh comfy` is the runtime launcher, and its values are fixed constants in `host/env.sh` (the single source of truth).
There are no environment-variable overrides for these values.

## Container

| Setting | Value |
| --- | --- |
| container name | `comfy` (`COMFY_CONTAINER`) |
| image | `massed/comfyui:v044` (`COMFY_IMAGE`), loaded from `comfyui-v044.tar` (`COMFY_IMAGE_TARBALL`) |
| port | `127.0.0.1:8188:8188` (`COMFY_PORT`) |
| GPU | `device=0` (`GPU_ID`) |

## Mounts

| Host path (`host/env.sh`) | Resolved path | Container path | Mode |
| --- | --- | --- | --- |
| `$MODEL_DIR` | `/scratch/models` | `/opt/ComfyUI/models` | read-only |
| `$COMFY_INPUT_DIR` | `/scratch/comfy/input` | `/opt/ComfyUI/input` | read-write |
| `$OUTPUT_DIR` | `/scratch/outputs` | `/outputs` | read-write |
| `$COMFY_WORK_DIR` | `/scratch/comfy` | `/opt/ComfyUI/user` | read-write |
| `$COMFY_CONFIG_DIR` (this directory) | `tools/comfy` in the host payload | `/comfy-config` | read-only |

Model weights are downloaded from Hugging Face into local NVMe and bind-mounted read-only; the persistent volume is never mounted into a container (`docs/storage.md` §6).
The input mount keeps uploaded reference images reachable after the container is recreated during recovery.

## Startup command

```bash
docker run -d --name comfy \
	--gpus device=0 \
	--ipc=host --shm-size=16g \
	-e PYTORCH_CUDA_ALLOC_CONF=expandable_segments:True \
	-p 127.0.0.1:8188:8188 \
	-v "$MODEL_DIR":/opt/ComfyUI/models:ro \
	-v "$COMFY_INPUT_DIR":/opt/ComfyUI/input \
	-v "$OUTPUT_DIR":/outputs \
	-v "$COMFY_WORK_DIR":/opt/ComfyUI/user \
	-v "$COMFY_CONFIG_DIR":/comfy-config:ro \
	massed/comfyui:v044 \
	python3 main.py --listen 0.0.0.0 --port 8188 --output-directory /outputs --highvram
```

`host/up.sh` (or `host/up.sh comfy`) issues this command with values expanded from `host/env.sh`: it removes any stale `comfy` container first, binds the port through `$COMFY_PORT`, runs `$COMFY_IMAGE`, and mounts `$COMFY_CONFIG_DIR` at `/comfy-config` only when that directory exists.
`--highvram` keeps the INT8 diffusion and text-encoder weights resident instead of letting ComfyUI unload them between prompts.

## Health

ComfyUI has no `/health` route; `host/status.sh` probes `GET /system_stats` and treats a 200 as `ok`.
There is no `--restart` policy: a container must not silently restart after teardown begins (`docs/bootstrap.md` §5).

## Control-plane proxy

The control plane proxies ComfyUI under `/comfy/*` over HTTP and its WebSocket at `/comfy/ws` over the same reverse tunnel (`control/src/routes/tools.ts`, `control/src/routes/comfy-websocket.ts`, `docs/architecture.md` §7).
Both paths authenticate the session cookie and enforce the forced-password-change gate; the WebSocket upgrade additionally requires an exact `Origin` match against `web.publicOrigin`.
Public `POST /comfy/prompt` and its `/comfy/api/prompt` alias are blocked, so workflow submission goes through the control-plane queue rather than the ComfyUI UI.

Reference-image and mask uploads are the one exception to the control-plane CSRF-header requirement. The upload paths are `/comfy/upload/image`, `/comfy/api/upload/image`, `/comfy/upload/mask`, and `/comfy/api/upload/mask`; each requires an authenticated session and a same-origin signal (`Origin` exactly equals `web.publicOrigin`, or, when `Origin` is omitted, `Sec-Fetch-Site: same-origin` or a `Referer` beginning with `web.publicOrigin` followed by `/`). A missing or mismatched signal is rejected with `403`.
Before forwarding any proxied request, the control plane strips the session cookie, Host, connection and content-length, X-Forwarded-*, the control-plane CSRF header, and the browser Origin, Referer, and Sec-Fetch-* headers. ComfyUI is loopback-only behind the proxy, and forwarding those browser headers would make its loopback-origin middleware reject the request. Uploaded files land in the dedicated ComfyUI input directory (`$COMFY_INPUT_DIR`), and a workflow graph references them by filename.

The control-plane ComfyUI adapter talks to `127.0.0.1:8188` over the tunnel directly, so the public prompt block does not affect queued workflows.
The container and tunnel configuration do not change.
