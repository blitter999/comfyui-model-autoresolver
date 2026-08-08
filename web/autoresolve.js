import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

// ComfyUI Model Auto-Resolver — UI panel
//
// Downloads run as SERVER-SIDE JOBS: closing the browser does not stop
// them. This panel starts the job, then follows its status via polling
// (GET /model_autoresolver/jobs/{id}) — so it still works even if the
// tab's websocket is no longer connected. When the panel is reopened,
// we query /model_autoresolver/jobs to find any downloads already in
// progress and reattach to their progress.

const POLL_INTERVAL_MS = 1500;

const STYLE = `
.mar-panel {
  position: fixed; top: 60px; right: 20px; width: 440px;
  max-height: 75vh; overflow-y: auto; background: #202020;
  border: 1px solid #444; border-radius: 8px; padding: 14px;
  z-index: 10000; color: #ddd; font-family: sans-serif; font-size: 13px;
}
.mar-panel h3 { margin: 0 0 4px 0; font-size: 15px; }
.mar-panel h4 { margin: 14px 0 4px 0; font-size: 13px; opacity: .8; }
.mar-panel textarea {
  width: 100%; height: 70px; background: #111; color: #ddd;
  border: 1px solid #444; border-radius: 4px; padding: 6px; box-sizing: border-box;
}
.mar-row {
  border: 1px solid #333; border-radius: 6px; padding: 8px; margin-top: 8px;
}
.mar-row .fname { font-weight: bold; word-break: break-all; }
.mar-badge { font-size: 11px; padding: 1px 6px; border-radius: 10px; margin-left: 6px; }
.mar-badge.trusted { background: #1e5c2f; color: #9fe6ae; }
.mar-badge.untrusted { background: #5c3d1e; color: #e6c69f; }
.mar-badge.none { background: #5c1e1e; color: #e69f9f; }
.mar-badge.embedded { background: #1e4a5c; color: #9fd6e6; }
.mar-btn {
  background: #2f6fed; color: white; border: none; border-radius: 4px;
  padding: 5px 10px; cursor: pointer; margin-top: 6px; margin-right: 6px;
}
.mar-btn.secondary { background: #444; }
.mar-btn:disabled { opacity: .5; cursor: default; }
.mar-progress { height: 6px; background: #111; border-radius: 3px; margin-top: 6px; overflow: hidden; }
.mar-progress-bar { height: 100%; background: #2f6fed; width: 0%; }
.mar-select { width: 100%; margin-top: 4px; background: #111; color: #ddd; border: 1px solid #444; }
.mar-empty { opacity: .6; font-style: italic; margin-top: 6px; }
.mar-note { opacity: .55; font-size: 11px; margin-top: 10px; }
#mar-embedded-actions { margin-top: 6px; }
#mar-embedded-actions .mar-btn { background: #1e5c2f; }
`;

function injectStyle() {
  if (document.getElementById("mar-style")) return;
  const style = document.createElement("style");
  style.id = "mar-style";
  style.textContent = STYLE;
  document.head.appendChild(style);
}

// ---- Extract models embedded in the current workflow ----

function collectModelsFromNodeList(nodes, seen, models) {
  for (const node of nodes || []) {
    const props = node.properties || {};
    const nodeModels = props.models;
    if (Array.isArray(nodeModels)) {
      for (const m of nodeModels) {
        if (!m.name || !m.url) continue;
        const key = `${m.directory || "?"}/${m.name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        models.push({
          filename: m.name,
          url: m.url,
          directory: m.directory || null,
          hash: m.hash || null,
          hash_type: m.hash_type || null,
          source_node: node.type,
        });
      }
    }
  }
}

function extractEmbeddedModels() {
  let serialized;
  try {
    serialized = app.graph.serialize();
  } catch (e) {
    console.error("[model-autoresolver] unable to serialize the graph:", e);
    return [];
  }

  const seen = new Set();
  const models = [];

  collectModelsFromNodeList(serialized.nodes, seen, models);

  const subgraphs = (serialized.definitions && serialized.definitions.subgraphs) || [];
  for (const sg of subgraphs) {
    collectModelsFromNodeList(sg.nodes, seen, models);
  }

  return models;
}

// ---- Fetch existing jobs from the server (to reattach on reopen) ----

async function fetchAllJobs() {
  try {
    const resp = await api.fetchApi("/model_autoresolver/jobs");
    const data = await resp.json();
    return data.jobs || [];
  } catch (e) {
    console.error("[model-autoresolver] unable to read /jobs:", e);
    return [];
  }
}

function findJobFor(jobs, filename, folder) {
  return jobs.find(
    (j) => j.filename === filename && j.folder === folder && j.status !== "error"
  );
}

async function fetchVersion() {
  try {
    const resp = await api.fetchApi("/model_autoresolver/version");
    const data = await resp.json();
    return data.version || "?";
  } catch (e) {
    return "?";
  }
}

// ---- Main panel ----

function createPanel() {
  injectStyle();
  const panel = document.createElement("div");
  panel.className = "mar-panel";
  panel.innerHTML = `
    <h3>🔎 Auto-resolve models <span id="mar-version" style="opacity:.5; font-size:11px; font-weight:normal;"></span></h3>
    <div style="opacity:.7">Reads model metadata already embedded in the current workflow.</div>

    <h4>📋 Found in workflow (authoritative source)</h4>
    <div id="mar-embedded-actions"></div>
    <div id="mar-embedded"></div>

    <h4>🌐 Manual search (fallback, for files without embedded metadata)</h4>
    <textarea id="mar-input" placeholder="missing_file_name.safetensors"></textarea>
    <div>
      <button class="mar-btn secondary" id="mar-resolve">Search on HuggingFace</button>
      <button class="mar-btn secondary" id="mar-close">Close</button>
    </div>
    <div id="mar-results"></div>

    <div class="mar-note">Downloads keep running on the server even if you close this page. Reopen the panel to see the updated status.<br>Shortcut: Ctrl+Alt+M (Cmd+Alt+M on Mac) opens this panel even when the button is hidden.</div>
  `;
  document.body.appendChild(panel);

  panel.querySelector("#mar-close").onclick = () => panel.remove();
  panel.querySelector("#mar-resolve").onclick = () => resolveFilenamesFallback(panel);

  fetchVersion().then((v) => {
    const el = panel.querySelector("#mar-version");
    if (el) el.textContent = `v${v}`;
  });

  renderEmbeddedModels(panel);

  return panel;
}

async function renderEmbeddedModels(panel) {
  const container = panel.querySelector("#mar-embedded");
  const actionsContainer = panel.querySelector("#mar-embedded-actions");
  const models = extractEmbeddedModels();

  window.__marLastSerialized = (() => {
    try {
      return app.graph.serialize();
    } catch {
      return null;
    }
  })();

  if (models.length === 0) {
    container.innerHTML = `<div class="mar-empty">No model metadata found in the current workflow. If you think there should be some, open the console (F12) and type <code>window.__marLastSerialized</code> to inspect the structure. In the meantime, use the manual search below.</div>`;
    return;
  }

  container.innerHTML = "Checking for downloads already in progress...";
  const [existingJobs, missingSet] = await Promise.all([
    fetchAllJobs(),
    fetchMissingSet(models),
  ]);
  container.innerHTML = "";

  // for every row whose download can still be started, keep a
  // reference to (metadata, ui, already attached to a job?) so they
  // can all be kicked off together from the "Download all" button
  const startable = [];

  for (const m of models) {
    const isMissing = missingSet.has(`${m.directory}/${m.filename}`);
    const matchingJob = findJobFor(existingJobs, m.filename, m.directory);
    const { row, ui, needsManualStart } = renderEmbeddedRow(m, matchingJob, isMissing);
    container.appendChild(row);
    if (needsManualStart) {
      startable.push({ m, ui });
    }
  }

  actionsContainer.innerHTML = "";
  if (startable.length > 0) {
    const allBtn = document.createElement("button");
    allBtn.className = "mar-btn";
    allBtn.textContent = `⬇️ Download all (${startable.length})`;
    allBtn.onclick = () => {
      allBtn.disabled = true;
      allBtn.textContent = "Starting all downloads...";
      for (const { m, ui } of startable) {
        beginDownload(m.filename, m.directory, m.url, m.hash, m.hash_type, ui);
      }
    };
    actionsContainer.appendChild(allBtn);
  } else {
    actionsContainer.innerHTML = `<div style="opacity:.6">All models are already downloaded or in progress.</div>`;
  }
}

async function fetchMissingSet(models) {
  const items = models
    .filter((m) => m.directory)
    .map((m) => ({ filename: m.filename, folder: m.directory }));
  if (items.length === 0) return new Set();

  try {
    const resp = await api.fetchApi("/model_autoresolver/missing", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ items }),
    });
    const data = await resp.json();
    return new Set((data.missing || []).map((m) => `${m.folder}/${m.filename}`));
  } catch (e) {
    console.error("[model-autoresolver] unable to check missing set:", e);
    // in caso di errore assumiamo "mancante" per tutti, così l'utente
    // vede comunque il pulsante di download invece di una falsa
    // conferma di integrità
    return new Set(items.map((i) => `${i.folder}/${i.filename}`));
  }
}

function renderEmbeddedRow(m, existingJob, isMissing) {
  const row = document.createElement("div");
  row.className = "mar-row";

  row.innerHTML = `
    <div class="fname">${m.filename} <span class="mar-badge embedded">from workflow</span></div>
    <div style="opacity:.7">node: ${m.source_node} · folder: models/${m.directory || "?"}/</div>
    <div style="opacity:.6">${m.hash && m.hash_type === "SHA256" ? "🔒 will be verified via SHA256 after download" : "hash not available: no automatic verification"}</div>
  `;

  const ui = buildDownloadUI(row);

  if (!m.directory) {
    ui.statusLine.textContent = "⚠️ Destination folder not specified in the workflow: download it manually.";
    ui.btn.remove();
    return { row, ui, needsManualStart: false };
  }

  if (existingJob) {
    attachToJob(existingJob.id, m.filename, ui);
    return { row, ui, needsManualStart: false };
  }

  if (!isMissing) {
    // file already present on disk (downloaded via this extension in a
    // previous session, or via the native ComfyUI/Manager downloader) —
    // offer integrity verification instead of a download button
    ui.progressWrap.style.display = "block";
    ui.progressBar.style.width = "100%";
    ui.statusLine.textContent = "✅ File already present on disk.";

    if (m.hash && m.hash_type === "SHA256") {
      ui.btn.textContent = "Verify integrity";
      ui.btn.onclick = () => verifyIntegrity(m, ui);
    } else {
      // no hash available: we can't verify it, but the user might
      // still want to force a redownload if they suspect it's stale
      // or corrupted — offer that instead of leaving no action at all
      ui.btn.className = "mar-btn secondary";
      ui.btn.textContent = "Force redownload";
      ui.btn.onclick = () => {
        if (confirm(`This will delete and redownload "${m.filename}". Continue?`)) {
          beginDownload(m.filename, m.directory, m.url, m.hash, m.hash_type, ui, true);
        }
      };
    }
    return { row, ui, needsManualStart: false };
  }

  ui.btn.onclick = () => beginDownload(m.filename, m.directory, m.url, m.hash, m.hash_type, ui);
  return { row, ui, needsManualStart: true };
}

// ---- Manual integrity verification for files already on disk ----

async function verifyIntegrity(m, ui) {
  ui.btn.disabled = true;
  ui.btn.textContent = "Verifying...";
  ui.statusLine.textContent = "Reading file and computing SHA256 (can take a while for large files)...";

  try {
    const resp = await api.fetchApi("/model_autoresolver/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        filename: m.filename,
        folder: m.directory,
        hash: m.hash,
        hash_type: m.hash_type,
      }),
    });
    const data = await resp.json();

    if (data.error) {
      ui.statusLine.textContent = "❌ " + data.error;
      ui.btn.textContent = "Verify integrity";
      ui.btn.disabled = false;
      return;
    }

    if (data.status === "ok") {
      ui.statusLine.textContent = "✅ Verified: hash matches, file is intact.";
      ui.btn.textContent = "Verify again";
      ui.btn.disabled = false;
      return;
    }

    if (data.status === "missing") {
      ui.statusLine.textContent = "⚠️ File no longer found on disk.";
      ui.progressWrap.style.display = "none";
      ui.btn.textContent = "Download into container";
      ui.btn.disabled = false;
      ui.btn.onclick = () => beginDownload(m.filename, m.directory, m.url, m.hash, m.hash_type, ui);
      return;
    }

    if (data.status === "corrupted") {
      ui.statusLine.textContent =
        `❌ Corrupted: hash mismatch (expected ${data.expected_hash.slice(0, 12)}…, got ${data.actual_hash.slice(0, 12)}…).`;
      ui.progressBar.style.width = "0%";
      ui.btn.textContent = "Delete & redownload";
      ui.btn.disabled = false;
      ui.btn.onclick = () => beginDownload(m.filename, m.directory, m.url, m.hash, m.hash_type, ui, true);
      return;
    }

    // "unverifiable"
    ui.statusLine.textContent = "ℹ️ No SHA256 hash available for this file, can't verify.";
    ui.btn.remove();
  } catch (e) {
    ui.statusLine.textContent = "Error: " + e;
    ui.btn.textContent = "Verify integrity";
    ui.btn.disabled = false;
  }
}

// ---- Fallback: heuristic HuggingFace search (backend) ----

async function resolveFilenamesFallback(panel) {
  const raw = panel.querySelector("#mar-input").value;
  const filenames = raw.split("\n").map((s) => s.trim()).filter(Boolean);
  if (filenames.length === 0) return;

  const resultsDiv = panel.querySelector("#mar-results");
  resultsDiv.innerHTML = "Searching...";

  let data;
  try {
    const resp = await api.fetchApi("/model_autoresolver/resolve", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filenames }),
    });
    data = await resp.json();
  } catch (e) {
    resultsDiv.innerHTML = `Error: ${e}`;
    return;
  }

  if (data.error) {
    resultsDiv.innerHTML = `Error: ${data.error}`;
    return;
  }

  const existingJobs = await fetchAllJobs();

  resultsDiv.innerHTML = "";
  for (const r of data.results) {
    resultsDiv.appendChild(renderFallbackRow(r, existingJobs));
  }
}

function renderFallbackRow(result, existingJobs) {
  const row = document.createElement("div");
  row.className = "mar-row";

  const hasMatches = result.matches && result.matches.length > 0;
  const badge = result.auto_download_url
    ? `<span class="mar-badge trusted">trusted match</span>`
    : hasMatches
    ? `<span class="mar-badge untrusted">${result.matches.length} candidates, verify</span>`
    : `<span class="mar-badge none">no match</span>`;

  row.innerHTML = `
    <div class="fname">${result.filename} ${badge}</div>
    <div style="opacity:.7">guessed folder: models/${result.folder}/</div>
  `;

  if (!hasMatches) {
    const note = document.createElement("div");
    note.style.opacity = "0.7";
    note.textContent = "No automatic result: download it manually and place it in models/" + result.folder + "/";
    row.appendChild(note);
    return row;
  }

  const select = document.createElement("select");
  select.className = "mar-select";
  for (const m of result.matches) {
    const opt = document.createElement("option");
    opt.value = m.url;
    opt.textContent = `${m.trusted ? "✅" : "⚠️"} ${m.repo} — ${m.path}`;
    if (m.url === result.auto_download_url) opt.selected = true;
    select.appendChild(opt);
  }
  row.appendChild(select);

  const ui = buildDownloadUI(row);
  ui.btn.textContent = result.auto_download_url
    ? "Download (trusted match)"
    : "Download selection (manual verification recommended)";

  const existingJob = findJobFor(existingJobs, result.filename, result.folder);
  if (existingJob) {
    attachToJob(existingJob.id, result.filename, ui);
  } else {
    ui.btn.onclick = () =>
      beginDownload(result.filename, result.folder, select.value, null, null, ui);
  }

  return row;
}

// ---- Shared UI: progress bar + status + button ----

function buildDownloadUI(row) {
  const progressWrap = document.createElement("div");
  progressWrap.className = "mar-progress";
  progressWrap.style.display = "none";
  const progressBar = document.createElement("div");
  progressBar.className = "mar-progress-bar";
  progressWrap.appendChild(progressBar);
  row.appendChild(progressWrap);

  const statusLine = document.createElement("div");
  statusLine.style.opacity = "0.8";
  statusLine.style.marginTop = "4px";
  row.appendChild(statusLine);

  const btn = document.createElement("button");
  btn.className = "mar-btn";
  btn.textContent = "Download into container";
  row.appendChild(btn);

  return { progressWrap, progressBar, statusLine, btn };
}

function updateProgressUI(ui, downloaded, total) {
  ui.progressWrap.style.display = "block";
  if (total > 0) {
    const pct = Math.min(100, Math.round((downloaded / total) * 100));
    ui.progressBar.style.width = pct + "%";
    ui.statusLine.textContent = `${pct}% — ${(downloaded / 1e6).toFixed(1)}MB / ${(total / 1e6).toFixed(1)}MB`;
  } else {
    ui.statusLine.textContent = `${(downloaded / 1e6).toFixed(1)}MB downloaded...`;
  }
}

// ---- Start download (POST -> job_id) ----

async function beginDownload(filename, folder, url, hash, hashType, ui, force = false) {
  ui.btn.disabled = true;
  ui.statusLine.textContent = force ? "Deleting corrupted file and restarting..." : "Starting job on server...";

  try {
    const resp = await api.fetchApi("/model_autoresolver/download", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        filename, folder, url,
        hash: hash || null,
        hash_type: hashType || null,
        force,
      }),
    });
    const data = await resp.json();

    if (data.error) {
      ui.statusLine.textContent = "❌ " + data.error;
      ui.btn.disabled = false;
      return;
    }

    if (data.status === "already_exists") {
      ui.statusLine.textContent = "File already existed: " + data.path;
      ui.progressWrap.style.display = "block";
      ui.progressBar.style.width = "100%";
      ui.btn.remove();
      return;
    }

    // "started" or "already_running": either way there's a job_id to
    // follow via polling — the job lives on the server, not in the tab
    attachToJob(data.job_id, filename, ui);
  } catch (e) {
    ui.statusLine.textContent = "Error: " + e;
    ui.btn.disabled = false;
  }
}

// ---- Poll an existing job (new, or reattached on reopen) ----

function attachToJob(jobId, filename, ui) {
  ui.btn.textContent = "Running on server...";
  ui.btn.disabled = true;
  ui.progressWrap.style.display = "block";
  ui.statusLine.textContent = "Fetching status from server...";

  const poll = async () => {
    let job;
    try {
      const resp = await api.fetchApi(`/model_autoresolver/jobs/${jobId}`);
      job = await resp.json();
    } catch (e) {
      ui.statusLine.textContent = "Error fetching status: " + e;
      return; // retry on next tick anyway
    }

    if (job.error && !job.status) {
      ui.statusLine.textContent = "❌ job not found (the server may have restarted).";
      ui.btn.remove();
      clearInterval(intervalId);
      return;
    }

    if (job.status === "queued" || job.status === "running") {
      updateProgressUI(ui, job.downloaded || 0, job.total || 0);
      return;
    }

    if (job.status === "done") {
      ui.progressBar.style.width = "100%";
      const verifyNote = job.hash_verified ? " · ✅ SHA256 hash verified" : "";
      ui.statusLine.textContent = "✅ Completed: " + job.path + verifyNote;
      ui.btn.remove();
      clearInterval(intervalId);
      return;
    }

    if (job.status === "error") {
      ui.statusLine.textContent = "❌ " + job.error;
      ui.btn.textContent = "Retry (will resume where it left off)";
      ui.btn.disabled = false;
      clearInterval(intervalId);
      return;
    }

    if (job.status === "interrupted") {
      ui.statusLine.textContent = "⏸️ Interrupted (server restart). Still resumable.";
      ui.btn.textContent = "Resume download";
      ui.btn.disabled = false;
      clearInterval(intervalId);
      return;
    }
  };

  const intervalId = setInterval(poll, POLL_INTERVAL_MS);
  poll(); // immediately, don't wait for the first tick
}

// ---- Check whether the current workflow has any missing models ----

async function checkForMissingModels() {
  const models = extractEmbeddedModels();
  if (models.length === 0) return false;
  const missingSet = await fetchMissingSet(models);
  return missingSet.size > 0;
}

// ---- Floating button ----

const VISIBILITY_CHECK_INTERVAL_MS = 4000;

function createFloatingButton() {
  if (document.getElementById("mar-float-btn")) return;

  const btn = document.createElement("button");
  btn.id = "mar-float-btn";
  btn.textContent = "🔎 Auto-resolve models";
  btn.style.cssText = `
    position: fixed;
    top: 10px;
    right: 20px;
    z-index: 99999;
    background: #2f6fed;
    color: white;
    border: none;
    border-radius: 6px;
    padding: 8px 14px;
    font-size: 13px;
    cursor: pointer;
    box-shadow: 0 2px 8px rgba(0,0,0,0.4);
    display: none;
  `;
  btn.onclick = () => togglePanel();
  document.body.appendChild(btn);

  fetchVersion().then((v) => {
    btn.title = `Model Auto-Resolver v${v}`;
  });

  const updateVisibility = async () => {
    // don't hide the button while the panel is open, even if a
    // download just finished and there's momentarily nothing missing
    const panelOpen = !!document.querySelector(".mar-panel");
    const hasMissing = await checkForMissingModels();
    btn.style.display = hasMissing || panelOpen ? "block" : "none";
  };

  updateVisibility();
  setInterval(updateVisibility, VISIBILITY_CHECK_INTERVAL_MS);
}

function togglePanel() {
  const existing = document.querySelector(".mar-panel");
  if (existing) {
    existing.remove();
  } else {
    createPanel();
  }
}

function installKeyboardShortcut() {
  if (window.__marShortcutInstalled) return;
  window.__marShortcutInstalled = true;

  document.addEventListener("keydown", (e) => {
    // Ctrl+Alt+M (Cmd+Alt+M on Mac): opens the panel even when the
    // floating button is hidden because no missing models were
    // detected automatically (e.g. workflow without embedded metadata)
    const modifierOk = (e.ctrlKey || e.metaKey) && e.altKey;
    if (modifierOk && e.key.toLowerCase() === "m") {
      e.preventDefault();
      togglePanel();
    }
  });
}

app.registerExtension({
  name: "comfyui.model_autoresolver",
  async setup() {
    createFloatingButton();
    installKeyboardShortcut();
  },
});
