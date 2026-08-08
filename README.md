# ComfyUI Model Auto-Resolver

[![License: GPL-3.0](https://img.shields.io/badge/License-GPL--3.0-blue.svg)](https://github.com/blitter999/comfyui-model-autoresolver#GPL-3.0-1-ov-file)

Repository: https://github.com/blitter999/comfyui-model-autoresolver.git

Experimental ComfyUI extension that tries to resolve and download
models **server-side**, when they're flagged as "missing" in the
*Workflow Overview* panel but aren't in ComfyUI-Manager's curated
database.

## Why this exists

ComfyUI's "Workflow Overview → Missing Models" panel shows the
filename and size, but the 🔗 link opens the file on HuggingFace **in
the browser** (downloading it to your PC), not inside the Docker
container where ComfyUI actually runs.

**How that 🔗 link really works**: ComfyUI (from the version with
template model-metadata support) embeds the required model metadata
directly in the workflow JSON, inside each node's `properties.models`:
```json
"properties": {
  "models": [
    {
      "name": "wan_2.1_vae.safetensors",
      "url": "https://huggingface.co/.../wan_2.1_vae.safetensors?download=true",
      "hash": "2f...",
      "hash_type": "SHA256",
      "directory": "vae"
    }
  ]
}
```
This extension reads **exactly that data** (the same source as the 🔗
link, not a separate search) and downloads **inside the container**
using the URL and folder already specified in the workflow — no
ambiguity, no guessing needed.

For the (few) files that don't have this embedded metadata — older
workflows, or community LoRAs/custom nodes that weren't updated to the
standard — there's a secondary fallback that searches HuggingFace
heuristically, with a trusted-publisher whitelist and manual
confirmation for everything else.

## Installation

```bash
docker exec -it <container_name> bash
cd /root/ComfyUI/custom_nodes
git clone <this repo> comfyui-model-autoresolver
# or copy the folder in manually
```

If your `docker-compose.yml` mounts `custom_nodes` as a persistent
volume (recommended), you can just copy the
`comfyui-model-autoresolver/` folder there from the host, without
entering the container.

Restart ComfyUI (from the Manager UI: **Restart**, or
`docker restart <container_name>`).

After the restart, a **"🔎 Auto-resolve models"** button will appear
in the top bar of the ComfyUI UI.

## Usage

1. Open the workflow with missing models (the one showing errors in
   the Workflow Overview panel)
2. Click "🔎 Auto-resolve models" in the top-right corner
3. In the **"📋 Found in workflow"** section you'll automatically see
   every model with embedded metadata (blue "from workflow" badge),
   with the correct destination folder already set — click "Download
   into container" for each one. No search needed.
4. If a file doesn't show up there (no embedded metadata in the
   workflow, e.g. community LoRAs/nodes), use the section below,
   **"🌐 Manual search (fallback)"**: paste the filename and click
   "Search on HuggingFace". For these results:
   - **green "trusted match" badge** → found on a trusted publisher
     unambiguously, one-click direct download
   - **orange "N candidates" badge** → multiple results or an
     untrusted one, pick from the dropdown or verify manually first
   - **red "no match" badge** → needs to be found and downloaded by
     hand
5. Either way, the download happens **inside the container**, with a
   progress bar, and lands in `models/<folder>/<filename>`. If the
   file already exists, it's skipped automatically.

## Trusted publisher whitelist

Editable in `resolver.py`, variable `TRUSTED_ORGS`. Defaults:
`comfyanonymous`, `Comfy-Org`, `lightx2v`, `Qwen`, `black-forest-labs`,
`stabilityai`, `city96`, `Kijai`, `ModelTC`.

## Integrity verification (SHA256 hash)

When the workflow provides `hash` + `hash_type: "SHA256"` in
`properties.models`, the download is verified automatically: the
backend computes the SHA256 hash of the downloaded file and compares
it to the expected one. If it doesn't match, the file is **deleted**
and you get an error instead of a silently corrupted model.

Other hash types (e.g. MD5, BLAKE) aren't currently supported and are
ignored (no verification, but the download proceeds anyway). The
HuggingFace fallback search doesn't provide hashes, so those downloads
are never automatically verified.

## Survives closing the browser

Downloads are **not** tied to the tab that started them: when you
click "Download into container", the server creates a background job
(`asyncio.ensure_future`) that keeps running in the ComfyUI Python
process regardless of whether any browser is open. The frontend
follows progress via polling (`GET /model_autoresolver/jobs/{id}`
every 1.5s).

If you close the browser and reopen it (even hours later, even from a
different device on the same network), reopening the "Auto-resolve
models" panel will automatically find jobs already in progress and
resume showing their progress from where it was.

**Limitation**: jobs live in the process's memory — if the
ComfyUI container/process is **restarted** while a download is in
progress, the job is lost (shown as "interrupted"), but the partial
`.part` file stays on disk and the HTTP Range resume will still pick
up from there on the next attempt, so it never truly starts over from
zero — only the visual job history/progress bar resets.

## Resuming interrupted downloads

If a download is interrupted (connection lost, container restarted,
tab closed mid-way), the partial file (`<name>.part`) is **not
deleted**. On the next click of "Download into container" /
"Resume download", the backend:

1. checks how many bytes are already present in the `.part` file
2. requests only the missing bytes from the server (`HTTP Range`
   request)
3. if the source server doesn't support resuming (responds with `200`
   instead of `206 Partial Content`), it automatically restarts from
   zero
4. if hash verification is requested, it recomputes the hash including
   the bytes that were already present before resuming

Especially useful for the ~38GB diffusion model, where an interruption
halfway through without resume support would cost a lot of time.

## Known limitations

- **The search is heuristic**: HuggingFace doesn't offer a real
  "search by filename inside repositories" API, so matching relies on
  searching by model name + checking the repo's file list. Very
  generic names can give poor or no results.
- **Doesn't cover CivitAI**: currently only searches HuggingFace. Many
  "custom/community" LoRAs (like `QWEN_EDIT_ACTION_V1` in the example)
  might only be on CivitAI or smaller repos — in that case it still
  has to be done manually.
- **Resume depends on the source server**: works on HuggingFace (which
  supports HTTP Range), but not every mirror/host supports it — in
  that case the download automatically restarts from zero, with no
  errors but no time savings either.
- **No checksum/hash verification for the fallback**: only downloads
  from metadata embedded in the workflow (which include
  `hash`/`hash_type`) are automatically verified. Downloads from the
  HuggingFace fallback search are not.

## Button visibility

The floating "🔎 Auto-resolve models" button is hidden by default. It
only appears when the currently loaded workflow has embedded model
metadata (`properties.models`) pointing to at least one file that
doesn't yet exist on disk. This is checked every few seconds
(`POST /model_autoresolver/missing`, a lightweight `os.path.exists`
check server-side), so switching to a different workflow — or
finishing all downloads — updates the button's visibility
automatically without needing to reload the page. The button stays
visible while the panel itself is open, even if everything just
finished downloading.

Note: this visibility check only "sees" models that are embedded in
the workflow JSON. If a workflow has missing models with no embedded
metadata at all (e.g. an older workflow, or a community node that
doesn't follow the metadata standard), the button won't appear
automatically for it — the extension has no way to know something's
missing in that case. Its main value is for workflows that do embed
metadata, which is most of the official Comfy-Org templates and any
recently-shared workflow using the standard.

## Version

Current version: **1.4.0** (shown in the panel title and in the
container logs on startup as `[model-autoresolver] loaded, version
1.4.0`).

**1.0.0** — first version: heuristic HuggingFace search + server-side
download with progress bar.

**1.1.0** — direct reading of `properties.models` embedded in the
workflow (with subgraph recursion), SHA256 hash verification, resume
via HTTP Range, downloads run as background jobs (survive closing the
browser), English UI.

**1.2.0** — the button only appears when the current workflow actually
has models missing on disk (periodic check).

**1.3.0** — keyboard shortcut (Ctrl+Alt+M / Cmd+Alt+M) to open the
panel even when the button is hidden; on-demand integrity verification
(SHA256) for files already on disk, with a "delete & redownload"
option if corrupted; GPL-3.0 license.

**1.3.1** — added a "Force redownload" button for files that already
exist on disk but have no hash available (previously there was no
action possible for that case at all).

**1.4.0** — performance fix: disk writes and hash computation now run
on separate threads (`asyncio.to_thread`) instead of blocking the
server's event loop. Previously, parallel downloads would slow each
other down, and verifying a large file's integrity would freeze the
entire server for the duration of the read.

## Performance notes

Disk writes and SHA256 hashing are CPU/IO-bound synchronous
operations. They now run via `asyncio.to_thread` rather than directly
in the async event loop, so:

- Multiple parallel downloads (e.g. via "Download all") no longer
  block each other's disk writes
- Verifying a large file's integrity (which reads the whole file) no
  longer freezes progress reporting for other downloads running at
  the same time

If downloads still feel slow after this fix, the bottleneck is likely
elsewhere:
- **Disk/volume speed** — bind-mounting a Windows volume into
  Docker Desktop/WSL2 is a known source of slow writes; test with
  `dd if=/dev/zero of=<models_dir>/testfile bs=1M count=500
  oflag=direct` inside the container
- **Single-connection downloads** — unlike `aria2c -x8`, this
  extension uses one HTTP connection per file, so it won't outrun a
  per-connection throttled mirror
- **Too many parallel jobs** sharing the same network link — try
  downloading one file at a time and compare

## Keyboard shortcut

If the floating button is hidden (no missing models were detected
automatically — see "Button visibility" above) but you still want to
open the panel — e.g. to run a manual integrity check, or to use the
HuggingFace fallback search for a workflow without embedded metadata —
press **Ctrl+Alt+M** (or **Cmd+Alt+M** on Mac) anywhere in the page.
This toggles the panel open/closed regardless of the button's
visibility state.

## Integrity check for already-downloaded files

For rows where the file already exists on disk, the extension shows a
**"Verify integrity"** button instead of a download button (only when
the workflow provides a SHA256 hash for that file). Clicking it:

1. reads the entire file from disk and computes its SHA256 hash
   (this can take a while for large files — it's never run
   automatically/periodically, only on explicit click, to avoid
   re-reading a 38GB file every few seconds)
2. compares it to the hash embedded in the workflow
3. reports one of:
   - **✅ Verified** — hash matches, file is intact
   - **❌ Corrupted** — hash mismatch (e.g. from an incomplete
     download done outside this extension, a bad mirror, or disk
     corruption), with a **"Delete & redownload"** button that removes
     the bad file and starts a fresh download
   - **⚠️ Missing** — the file was removed between the initial check
     and clicking verify; the row switches back to a normal download
     button

This is separate from the automatic hash check that already runs at
the end of every download started through this extension (see
"Integrity verification" above) — that one catches corruption during
*this extension's own* downloads; this one catches corruption from
*any* source, including files placed there manually or by other tools.

**No hash available?** If the workflow doesn't provide a SHA256 hash
for a file that's already on disk, integrity can't be checked — in
that case the row shows a **"Force redownload"** button instead
(asks for confirmation first, since it deletes the existing file).
Use it if you suspect the file is stale or was downloaded incorrectly
but have no hash to confirm it either way.

## Security

The "trusted and unambiguous" match downloads automatically without
confirmation — designed to be cautious, but it's still an automatic
download from the internet into your container. If you'd prefer zero
automation, ignore the quick-download button and always use the
dropdown to manually choose/verify each source before downloading.

## License

Licensed under **GPL-3.0**. See the [LICENSE](LICENSE) file for the
full text, or view it on GitHub:
https://github.com/blitter999/comfyui-model-autoresolver#GPL-3.0-1-ov-file
