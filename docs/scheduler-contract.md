# Scheduler contract

What a future queue/scheduler can rely on. Nothing here is implemented yet --
this is the interface the scripts already honour so the scheduler can be added
without re-plumbing the deployment.

## Invariants

1. **One model per container, stable names**: `h3`, `qwen-image`.
2. **Stable ports**: H3 `30010`, Qwen-Image `30011`. Source `env.sh`.
3. **GPU ownership is declared, not discovered**: `H3_GPU`, `QI_GPU`.
   Currently `0,1` and `1`.
4. **One request in flight per server.** H3 is launched with
   `--batching-max-size 1`. Qwen-Image batching is off by default.
5. **Global concurrency = 1.** Both models contend for GPU 1, so the scheduler
   must never have an H3 job and a Qwen-Image job executing simultaneously.
6. **Models stay resident.** `--restart unless-stopped` +
   `--performance-mode speed`. The scheduler must not stop containers to free
   VRAM; it should refuse work instead.

## Residency budget (why concurrency must be 1)

Because execution is serial, the two activation peaks never coexist:

    sum(resident weights) + max(one model's activation peak) < usable VRAM

    GPU 0: 50.8 GB (H3 rank 0)              + ~30 GB  ->  ~81 GB
    GPU 1: 50.8 GB (H3 rank 1) + 18 GB (QI) + ~30 GB  ->  ~99 GB
    GPU 1 worst case (max references)                  -> ~105 GB
    usable per card                                    -> ~138 GB

If both ran at once, GPU 1 would need ~127 GB -- inside the card but with no
margin. Hence the concurrency-1 rule.

## Introspection

`bin/30-status.sh` emits line-delimited JSON, one object per model:

    {
      "model":         "minimax-h3",
      "port":          30010,
      "running":       true,
      "health":        "ok",            // ok | starting | down
      "gpus":          [0, 1],
      "vram_used_mb":  82600,
      "vram_used_gb":  80,
      "endpoint":      "POST /v1/videos (async: poll /v1/videos/{id})"
    }

Also:

* `--pretty`  human readable + `nvidia-smi` table
* `--guard`   exit non-zero if any GPU exceeds `GPU_WARN_MB`, or GPU 1 exceeds
              `GPU1_WARN_MB`. Call this before admitting a job.
* `--p2p`     CUDA peer-to-peer matrix (diagnostic)

`running` is derived from `docker inspect`; `health` from `GET /health`.
`vram_used_mb` is summed over the GPUs that model owns, so for H3 it counts
GPU 1's *total* usage including Qwen-Image's resident weights. For a
Qwen-Image-only decision, compare `vram_used_mb` against the previous value
rather than against zero.

## Job lifecycle differs per model

| | MiniMax H3 | Qwen-Image 2.1 |
|---|---|---|
| Submit | `POST /v1/videos` -> `{id}` | `POST /v1/images/generations` |
| Poll | `GET /v1/videos/{id}` -> `.status` | n/a (synchronous) |
| Fetch | `GET /v1/videos/{id}/content` | response body, base64 in `.data[0].b64_json` |
| Busy signal | job status != `completed`/`failed` | the HTTP request is open |
| Cancellation | admit/abort between denoise steps | drop the connection |

The scheduler needs a per-model adapter for both patterns.

## Suggested scheduler shape

    queue (FIFO, priority-capable)
      -> admit: acquire global semaphore (1 permit)
      -> bin/30-status.sh --guard          # refuse if VRAM is hot
      -> dispatch to the right port
      -> await completion (async poll or sync response)
      -> release semaphore

Optional: because the two models sit on disjoint GPUs apart from GPU 1, you
*could* allow H3 + Qwen-Image in parallel later -- but only after re-measuring
GPU 1's peak with both executing, and only if that peak stays well under
`GPU1_WARN_MB`. The scripts deliberately do not assume this.

## Things the scheduler should NOT do

* Do not `docker stop` a model to free memory -- reload costs 2-4 minutes and
  loses CUDA graph capture.
* Do not change ports, container names, or GPU assignments at runtime; those
  are baked into the launch scripts.
* Do not submit to a server whose `health` is `starting`.
* Do not run two H3 jobs concurrently on the same server; there is no
  `--batching-max-size` headroom for it.
