import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

// ComfyUI Model Auto-Resolver — pannello UI
//
// STRATEGIA (aggiornata):
// ComfyUI embedda già i metadati dei modelli richiesti direttamente nel
// workflow JSON, dentro properties.models di ogni nodo:
//   { "name": "...", "url": "...", "hash": "...", "directory": "loras" }
// È la stessa fonte che alimenta il link 🔗 nel pannello "Workflow
// Overview" — quindi leggiamo QUELLA invece di indovinare via ricerca
// HuggingFace. La ricerca resta solo come fallback per i pochi file
// senza questi metadati (workflow vecchi, custom node non aggiornati).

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
`;

function injectStyle() {
  if (document.getElementById("mar-style")) return;
  const style = document.createElement("style");
  style.id = "mar-style";
  style.textContent = STYLE;
  document.head.appendChild(style);
}

// ---- Estrazione modelli embeddati nel workflow corrente ----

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
    console.error("[model-autoresolver] impossibile serializzare il grafo:", e);
    return [];
  }

  const seen = new Set();
  const models = [];

  // 1. nodi al livello principale del grafo
  collectModelsFromNodeList(serialized.nodes, seen, models);

  // 2. nodi annidati dentro eventuali subgraph (nodi compositi tipo
  //    "Image Edit (Qwen-Image 2511 with LoRA)"): i loader veri
  //    (VAELoader, UNETLoader, ecc.) con properties.models stanno lì
  const subgraphs = (serialized.definitions && serialized.definitions.subgraphs) || [];
  for (const sg of subgraphs) {
    collectModelsFromNodeList(sg.nodes, seen, models);
  }

  return models;
}

// ---- Pannello principale ----

function createPanel() {
  injectStyle();
  const panel = document.createElement("div");
  panel.className = "mar-panel";
  panel.innerHTML = `
    <h3>🔎 Auto-resolve models</h3>
    <div style="opacity:.7">Legge i metadati modello già embeddati nel workflow corrente.</div>

    <h4>📋 Trovati nel workflow (fonte autoritativa)</h4>
    <div id="mar-embedded"></div>

    <h4>🌐 Ricerca manuale (fallback, per file senza metadati embeddati)</h4>
    <textarea id="mar-input" placeholder="nome_file_mancante.safetensors"></textarea>
    <div>
      <button class="mar-btn secondary" id="mar-resolve">Cerca su HuggingFace</button>
      <button class="mar-btn secondary" id="mar-close">Chiudi</button>
    </div>
    <div id="mar-results"></div>
  `;
  document.body.appendChild(panel);

  panel.querySelector("#mar-close").onclick = () => panel.remove();
  panel.querySelector("#mar-resolve").onclick = () => resolveFilenamesFallback(panel);

  renderEmbeddedModels(panel);

  return panel;
}

function renderEmbeddedModels(panel) {
  const container = panel.querySelector("#mar-embedded");
  const models = extractEmbeddedModels();

  // Debug: se serve investigare la struttura reale del workflow,
  // apri la console del browser e digita: window.__marLastSerialized
  try {
    window.__marLastSerialized = app.graph.serialize();
  } catch (e) {
    /* ignora */
  }

  if (models.length === 0) {
    container.innerHTML = `<div class="mar-empty">Nessun metadato modello trovato nel workflow corrente. Se pensi che dovrebbero esserci, apri la console del browser (F12) e digita <code>window.__marLastSerialized</code> per ispezionare la struttura — dimmi cosa contiene "properties" e "definitions" e aggiorno l'estrazione. Nel frattempo usa la ricerca manuale sotto.</div>`;
    return;
  }

  container.innerHTML = "";
  for (const m of models) {
    container.appendChild(renderEmbeddedRow(m));
  }
}

function renderEmbeddedRow(m) {
  const row = document.createElement("div");
  row.className = "mar-row";

  row.innerHTML = `
    <div class="fname">${m.filename} <span class="mar-badge embedded">dal workflow</span></div>
    <div style="opacity:.7">nodo: ${m.source_node} · cartella: models/${m.directory || "?"}/</div>
  `;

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

  if (!m.directory) {
    statusLine.textContent = "⚠️ Cartella di destinazione non specificata nel workflow: scaricalo manualmente.";
    return row;
  }

  const btn = document.createElement("button");
  btn.className = "mar-btn";
  btn.textContent = "Scarica nel container";
  btn.onclick = () =>
    startDownload(m.filename, m.directory, m.url, progressWrap, progressBar, statusLine, btn);
  row.appendChild(btn);

  return row;
}

// ---- Fallback: ricerca euristica HuggingFace (backend) ----

async function resolveFilenamesFallback(panel) {
  const raw = panel.querySelector("#mar-input").value;
  const filenames = raw.split("\n").map((s) => s.trim()).filter(Boolean);
  if (filenames.length === 0) return;

  const resultsDiv = panel.querySelector("#mar-results");
  resultsDiv.innerHTML = "Ricerca in corso...";

  let data;
  try {
    const resp = await api.fetchApi("/model_autoresolver/resolve", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filenames }),
    });
    data = await resp.json();
  } catch (e) {
    resultsDiv.innerHTML = `Errore: ${e}`;
    return;
  }

  if (data.error) {
    resultsDiv.innerHTML = `Errore: ${data.error}`;
    return;
  }

  resultsDiv.innerHTML = "";
  for (const r of data.results) {
    resultsDiv.appendChild(renderFallbackRow(r));
  }
}

function renderFallbackRow(result) {
  const row = document.createElement("div");
  row.className = "mar-row";

  const hasMatches = result.matches && result.matches.length > 0;
  const badge = result.auto_download_url
    ? `<span class="mar-badge trusted">match fidato</span>`
    : hasMatches
    ? `<span class="mar-badge untrusted">${result.matches.length} candidati, verifica</span>`
    : `<span class="mar-badge none">nessun match</span>`;

  row.innerHTML = `
    <div class="fname">${result.filename} ${badge}</div>
    <div style="opacity:.7">cartella indovinata: models/${result.folder}/</div>
  `;

  if (hasMatches) {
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
    btn.textContent = result.auto_download_url
      ? "Scarica (match fidato)"
      : "Scarica selezione (verifica manuale consigliata)";
    btn.onclick = () =>
      startDownload(result.filename, result.folder, select.value, progressWrap, progressBar, statusLine, btn);
    row.appendChild(btn);
  } else {
    const note = document.createElement("div");
    note.style.opacity = "0.7";
    note.textContent = "Nessun risultato automatico: scaricalo manualmente e mettilo in models/" + result.folder + "/";
    row.appendChild(note);
  }

  return row;
}

// ---- Download (condiviso tra flusso embedded e fallback) ----

async function startDownload(filename, folder, url, progressWrap, progressBar, statusLine, btn) {
  btn.disabled = true;
  progressWrap.style.display = "block";
  statusLine.textContent = "Avvio download...";

  const clientId = api.clientId || "";

  const onProgress = (event) => {
    const d = event.detail;
    if (d.filename !== filename) return;
    if (d.total > 0) {
      const pct = Math.min(100, Math.round((d.downloaded / d.total) * 100));
      progressBar.style.width = pct + "%";
      statusLine.textContent = `${pct}% — ${(d.downloaded / 1e6).toFixed(1)}MB / ${(d.total / 1e6).toFixed(1)}MB`;
    } else {
      statusLine.textContent = `${(d.downloaded / 1e6).toFixed(1)}MB scaricati...`;
    }
  };
  api.addEventListener("model_autoresolver.progress", onProgress);

  try {
    const resp = await api.fetchApi("/model_autoresolver/download", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filename, folder, url, client_id: clientId }),
    });
    const data = await resp.json();
    if (data.error) {
      statusLine.textContent = "Errore: " + data.error;
    } else if (data.status === "already_exists") {
      statusLine.textContent = "Il file esisteva già: " + data.path;
      progressBar.style.width = "100%";
    } else {
      statusLine.textContent = "Completato: " + data.path;
      progressBar.style.width = "100%";
    }
  } catch (e) {
    statusLine.textContent = "Errore: " + e;
  } finally {
    api.removeEventListener("model_autoresolver.progress", onProgress);
    btn.disabled = false;
  }
}

// ---- Pulsante flottante ----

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
  `;
  btn.onclick = () => {
    const existing = document.querySelector(".mar-panel");
    if (existing) {
      existing.remove();
    } else {
      createPanel();
    }
  };
  document.body.appendChild(btn);
}

app.registerExtension({
  name: "comfyui.model_autoresolver",
  async setup() {
    createFloatingButton();
  },
});
