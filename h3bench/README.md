# h3bench

From your machine:

```bash
./deploy.sh [user@]host
```

On the host:

```bash
ssh user@host
cd massed-h3-qi21/h3bench
read -rp 'HF_TOKEN: ' HF_TOKEN && export HF_TOKEN    # visible, not saved to history
bash bootstrap.sh                                    # prints a one-time web password
```

Open `https://<host>:8443`, log in, then in the browser:
Download models -> Build image -> upload case `.zip` files -> Start benchmark.

Optional, once key login works:

```bash
sudo bash scripts/05-harden-ssh.sh
```

## Reference

Arms (`config/arms.json`): `bf16` (native, 50 steps), `fp8` (fp8 + FP8 text
encoder, 50 steps), `bf16_8step` (native, 8 steps), `fp8_8step` (fp8 + FP8 text
encoder, 8 steps), `fp8_10step`, `fp8_15step`, `fp8_25step` (fp8 + FP8 text
encoder, step sweep), and `lightx2v_8step` (native, 8 steps, LightX2V LoRA).
FastH3 and INT8 were evaluated and excluded.

`numInferenceSteps` is the endpoint-inclusive sigma grid point count, so an
N-step schedule is sent as `N + 1` (the 8-step arms use `9`, the 10/15/25-step
arms use `11/16/26`).

H3 ships two task partitions served separately: `fl2va` (t2va + fl2va) and
`ref2va` (ref2va). Each arm runs two sequential passes so the two model copies
never coexist in VRAM.

GPUs are auto-detected with `nvidia-smi` and all visible GPUs are used, so a
single H200 works without config: it serves `--num-gpus 1` with no sequence
parallelism. Override with `H3BENCH_GPUS=0` or an optional `gpus` block in
`config/settings.json` (e.g. `{ "h3": "0", "ngpus": 1 }`).

Outputs: `outputs/<arm>/<case>/run-<n>.mp4`. Logs: `logs/` (`web.log`,
`build.log`, `install-deps.log`, `sglang-serve-help.txt`). State:
`data/h3bench.sqlite`, `data/media/`, `data/uploads/`.

Tests: `cd server && bun test` and `cd server && bun run typecheck`.

Interface contract: `docs/architecture.md`.
