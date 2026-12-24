# TODO

Unverified behavior of the Tela system; each item says what to check and how.

## First boot on the RTX PRO 6000

- `MIN_FREE_GB=200` in `host/env.sh` has never been measured: it is an estimate of the free space the 350 GB instance needs beside the ~70.8 GB of models, and it gates every boot step in `host/bootstrap.sh` `check_disk`. Read the `df` figure at each step of a real boot, alongside the staged `TELA_IMAGE_TARBALL` and the Docker data root under `/scratch/docker`, and set the floor from what that run actually needs.
- Confirm `GPU_WARN_MB=92000` against the peak `nvidia-smi` usage during a generation.
- Confirm the three Ideogram 4.6 files land under `$MODEL_DIR/{diffusion_models,text_encoders,vae}`, which no product path checks because the façade routes video only for now.

## First job through the façade

- A content `409` sequence retries at most three times, and a body over 96 MiB is refused with the Tela error envelope.

## First deployment from a foreign origin

- The control image pulled from GHCR and deployed with `docker stack deploy`, behind the TLS proxy, with `web.publicOrigin`, `Secure` cookies, and the rightmost `X-Forwarded-For` trust exercised.
