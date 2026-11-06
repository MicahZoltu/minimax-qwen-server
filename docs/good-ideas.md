# Good ideas

Future features that are not part of the current system contract.

- A host agent to replace SSH push and reverse tunnels for host communication.
- Tools beyond ComfyUI, mounted under `/api/tools/<tool>/*`.
- Email teardown reminders in addition to the in-UI reminders.
- Publishing model weights as OCI artifacts so the `registry` artifact source can serve models, not just images.
- A control-plane input-upload endpoint so `LoadImage` inputs can be staged without opening the ComfyUI editor.
- Server-side workflow validation against ComfyUI's `object_info`, reporting unknown nodes and missing model filenames before a job is queued.
- A curated workflow catalog in the UI, built from the bundled ComfyUI templates with the INT8 filenames pre-filled.
- Verifiable control-plane copies of outputs to the persistent volume, so `outputs.persistent_path` can become authoritative.
