# TODO

Unverified behavior of the Tela system; each item says what to check and how.

## First boot on the RTX PRO 6000

- `provision.bootTimeoutSec` is the provisional `2400` in `control/src/constants.ts`, sized for a cold boot with no persistent volume where every boot re-downloads the model stack (~51.5 GB from `tela pull ref2va --yes` plus ~18 GB of Ideogram 4.6 files). Read the `host.bootstrap_step` transitions and `updated_at` timestamps from `/scratch/state/status.json` through `ready` on a real boot and set the constant from that measurement.
- Confirm `GPU_WARN_MB=92000` against the peak `nvidia-smi` usage during a generation, and that `HEALTH_TIMEOUT_SEC=1200` covers `tela serve` after the model pull.
- Confirm the three Ideogram files land under `$MODEL_DIR/{diffusion_models,text_encoders,vae}` and that `TELA_PORT` matches the port the image serves.

## First job through the façade

- `GET /tela/health` returns `status: "ok"`, a finite `jobs_queued`, and an object `residency` while the instance is ready.
- `POST /tela/v1/videos` with a data-URI `first_frame` creates a queue job whose `params` holds no base64, yields an mp4 under `/data/outputs`, and `GET /tela/v1/videos/{id}/content` streams it with a `Content-Length`.
- A content `409` sequence retries at most three times, and a body over 256 MiB is refused with the Tela error envelope.
- Idle teardown completes with no volume involved, and façade traffic holds the watchdog off during the idle window.

## First deployment from a foreign origin

- The control image pulled from GHCR and deployed with `docker stack deploy`, behind the TLS proxy, with `web.publicOrigin`, `Secure` cookies, and the rightmost `X-Forwarded-For` trust exercised.
- A browser preflight from a foreign origin succeeds unauthenticated, the bearer link authenticates, no redirect is followed, `progress` parses as an integer, and `/tela/v1/capabilities` is not a 2xx JSON response.
