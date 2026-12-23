# TODO

Unverified behavior of the Tela system; each item says what to check and how.

## First boot on the RTX PRO 6000

- `provision.bootTimeoutSec` is the provisional `2400` in `control/src/constants.ts`, sized for a cold boot with no persistent volume where every boot re-downloads the model stack. Read the `host.bootstrap_step` transitions and `updated_at` timestamps from `/scratch/state/status.json` through `ready` on a real boot and set the constant from that measurement.
- `MIN_FREE_GB=200` in `host/env.sh` is an estimate rather than a measurement: it gates every boot step in `host/bootstrap.sh` `check_disk` against a documented model footprint of roughly 70 GB, so read the `df` figure at each step of a real boot alongside the staged `TELA_IMAGE_TARBALL` and the Docker data root under `/scratch/docker`, and set the floor from what the run actually needs.
- Confirm `GPU_WARN_MB=92000` against the peak `nvidia-smi` usage during a generation, and that `HEALTH_TIMEOUT_SEC=1200` covers `tela serve` after the model pull.
- Confirm the three Ideogram files land under `$MODEL_DIR/{diffusion_models,text_encoders,vae}`, and that the engine listens inside its container on port 80, which `host/up.sh` publishes as `127.0.0.1:${TELA_PORT}:80`; `TELA_PORT` (8765 in `host/env.sh`) is the host-published port every probe and the tunnel use, so a container that served anything else would be unreachable.

## First job through the façade

- `GET /tela/health` answers `status: "ok"` and `ready: true` in every instance state — an absent instance included, because the queue accepts the submission and the dispatcher provisions — and `draining` only while the queue is at its depth cap; `jobs_queued` is finite and `residency` an object in every state.
- `POST /tela/v1/videos` with a data-URI `first_frame` creates a queue job whose `params` holds no base64, yields an mp4 under `/data/outputs`, and `GET /tela/v1/videos/{id}/content` streams it with a `Content-Length`.
- A content `409` sequence retries at most three times, and a body over 96 MiB is refused with the Tela error envelope.
- Idle teardown completes with no volume involved; only a job submission and a completed video content download hold the watchdog off, so `GET /tela/health` and `GET /tela/v1/videos/{id}` polls alone let the idle window expire.

## First deployment from a foreign origin

- The control image pulled from GHCR and deployed with `docker stack deploy`, behind the TLS proxy, with `web.publicOrigin`, `Secure` cookies, and the rightmost `X-Forwarded-For` trust exercised.
