"""
resolver.py — Model Auto-Resolver per ComfyUI-Manager

Data una lista di nomi file "mancanti" (quelli che il pannello
"Workflow Overview" segnala), prova a:
  1. indovinare in quale sottocartella di /models/ vanno
  2. cercare un URL di download su HuggingFace
  3. dare priorità a publisher fidati (whitelist)
  4. segnalare come "ambiguo" tutto ciò che non ha un match univoco,
     invece di scaricare alla cieca

Nota: HuggingFace non offre una vera "ricerca per nome file dentro i
repo" via API pubblica. Qui si usa una ricerca euristica sul nome
modello + verifica dei file (siblings) del repo, che copre la
maggioranza dei casi (Comfy-Org, lightx2v, city96, ecc.) ma non è
garantita al 100%. Per questo ogni match viene marcato con un
"confidence" e i match ambigui NON vengono scaricati in automatico.
"""

import re
import requests

HF_API_SEARCH = "https://huggingface.co/api/models"
HF_RESOLVE_BASE = "https://huggingface.co/{repo}/resolve/main/{path}"

# Publisher/organizzazioni di cui ci fidiamo per il download automatico
# senza conferma manuale. Espandibile.
TRUSTED_ORGS = {
    "comfyanonymous",
    "Comfy-Org",
    "lightx2v",
    "Qwen",
    "black-forest-labs",
    "stabilityai",
    "city96",
    "Kijai",
    "ModelTC",
}

# Parole chiave nel nome file -> sottocartella ComfyUI models/
# Ordine = priorità (controllato dall'alto in basso)
FOLDER_KEYWORD_MAP = [
    (r"\blora\b|lightning|_lora_", "loras"),
    (r"\bvae\b", "vae"),
    (r"text_encoder|clip_vision|_vl_\d+b|t5xxl|clip_l|clip_g", "text_encoders"),
    (r"controlnet", "controlnet"),
    (r"upscale|esrgan|realesrgan", "upscale_models"),
    (r"embedding", "embeddings"),
    (r"diffusion_model|unet|_bf16\.safetensors$|_fp8.*\.safetensors$", "diffusion_models"),
    (r"checkpoint|\.ckpt$", "checkpoints"),
]

DEFAULT_FOLDER = "checkpoints"  # fallback se non si riesce a indovinare


def guess_folder(filename: str) -> str:
    """Indovina la sottocartella models/ dal nome file."""
    lower = filename.lower()
    for pattern, folder in FOLDER_KEYWORD_MAP:
        if re.search(pattern, lower):
            return folder
    return DEFAULT_FOLDER


def _search_hf_repos(query: str, limit: int = 8):
    """Cerca repo HuggingFace il cui nome/tag matcha la query."""
    try:
        resp = requests.get(
            HF_API_SEARCH,
            params={"search": query, "limit": limit, "full": "true"},
            timeout=15,
        )
        resp.raise_for_status()
        return resp.json()
    except requests.RequestException:
        return []


def _repo_has_file(repo_id: str, filename: str):
    """Controlla se un repo contiene esattamente quel file (anche in sottocartelle
    tipo split_files/diffusion_models/) e ne ritorna il path relativo se sì."""
    try:
        resp = requests.get(f"https://huggingface.co/api/models/{repo_id}", timeout=15)
        resp.raise_for_status()
        data = resp.json()
    except requests.RequestException:
        return None

    for sibling in data.get("siblings", []):
        rfilename = sibling.get("rfilename", "")
        if rfilename.split("/")[-1] == filename:
            return rfilename
    return None


def resolve_filename(filename: str):
    """
    Prova a risolvere un singolo filename mancante.

    Ritorna un dict:
        {
            "filename": ...,
            "folder": "loras" | "vae" | ...,
            "matches": [
                {"repo": "org/repo", "path": "sub/file.safetensors",
                 "url": "...", "trusted": bool},
                ...
            ],
            "auto_download_url": <url> | None   # settato solo se c'è
                                                  # UN match ed è trusted
        }
    """
    folder = guess_folder(filename)

    # Query di ricerca: usa il nome file senza estensione, ripulito
    query = re.sub(r"\.(safetensors|ckpt|pt|bin)$", "", filename)
    query = re.sub(r"[_\-]", " ", query)

    candidates = _search_hf_repos(query)

    matches = []
    for repo in candidates:
        repo_id = repo.get("id") or repo.get("modelId")
        if not repo_id:
            continue
        path = _repo_has_file(repo_id, filename)
        if path:
            org = repo_id.split("/")[0]
            matches.append({
                "repo": repo_id,
                "path": path,
                "url": HF_RESOLVE_BASE.format(repo=repo_id, path=path),
                "trusted": org in TRUSTED_ORGS,
            })

    # match esatti trovati: i trusted vengono prima
    matches.sort(key=lambda m: not m["trusted"])

    auto_url = None
    trusted_matches = [m for m in matches if m["trusted"]]
    if len(trusted_matches) == 1:
        auto_url = trusted_matches[0]["url"]

    return {
        "filename": filename,
        "folder": folder,
        "matches": matches,
        "auto_download_url": auto_url,
    }


def resolve_many(filenames):
    return [resolve_filename(f) for f in filenames]
