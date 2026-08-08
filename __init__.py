"""
ComfyUI Model Auto-Resolver
============================

Estensione per ComfyUI-Manager che prova a risolvere e scaricare
automaticamente (lato server, dentro il container) i modelli segnalati
come "mancanti" nel pannello Workflow Overview, quando NON sono
presenti nel database curato del Manager.

Endpoint esposti:
  POST /model_autoresolver/resolve
       body: {"filenames": ["a.safetensors", "b.safetensors", ...]}
       -> per ognuno, prova a indovinare cartella + cercare URL su HF

  POST /model_autoresolver/download
       body: {"filename": "...", "folder": "loras", "url": "..."}
       -> scarica lato server nella cartella models/<folder>/
          (path traversal protetto), con progresso su websocket

Installazione: copiare questa cartella dentro custom_nodes/ e
riavviare ComfyUI. Non aggiunge nodi al grafo: è pura infrastruttura
di servizio per il Manager / Workflow Overview.
"""

import os
import re
import traceback

from aiohttp import web

from .resolver import resolve_many

try:
    import folder_paths  # modulo interno di ComfyUI
except ImportError:
    folder_paths = None

try:
    from server import PromptServer
    routes = PromptServer.instance.routes
except Exception:
    PromptServer = None
    routes = None

# Nessun custom node vero e proprio: solo servizio backend.
NODE_CLASS_MAPPINGS = {}
NODE_DISPLAY_NAME_MAPPINGS = {}
WEB_DIRECTORY = "./web"

SAFE_FILENAME_RE = re.compile(r"^[A-Za-z0-9._\-]+$")


def _safe_folder_and_path(folder: str, filename: str):
    """Valida folder/filename per evitare path traversal e ritorna il
    percorso assoluto di destinazione."""
    if not SAFE_FILENAME_RE.match(filename):
        raise ValueError(f"Nome file non valido: {filename!r}")
    if not re.match(r"^[a-z_]+$", folder):
        raise ValueError(f"Nome cartella non valido: {folder!r}")

    if folder_paths is not None:
        base_dirs = folder_paths.get_folder_paths(folder) if folder in folder_paths.folder_names_and_paths else None
        base_dir = base_dirs[0] if base_dirs else os.path.join(folder_paths.models_dir, folder)
    else:
        base_dir = os.path.join(os.getcwd(), "models", folder)

    os.makedirs(base_dir, exist_ok=True)
    dest = os.path.abspath(os.path.join(base_dir, filename))

    if not dest.startswith(os.path.abspath(base_dir) + os.sep):
        raise ValueError("Path traversal rilevato, richiesta rifiutata")

    return dest


async def _send_progress(client_id, filename, downloaded, total):
    if PromptServer is None:
        return
    try:
        PromptServer.instance.send_sync(
            "model_autoresolver.progress",
            {
                "filename": filename,
                "downloaded": downloaded,
                "total": total,
            },
            client_id,
        )
    except Exception:
        pass


def _normalize_download_url(url: str) -> str:
    """HuggingFace usa /blob/ per la pagina di anteprima HTML e /resolve/
    per il file grezzo. Se arriva un link /blob/ (es. copiato dalla UI di
    ComfyUI, o embeddato così nel workflow), lo convertiamo altrimenti si
    scaricherebbe una pagina HTML invece del modello."""
    if "huggingface.co" in url and "/blob/" in url:
        return url.replace("/blob/", "/resolve/")
    return url


if routes is not None:

    @routes.post("/model_autoresolver/resolve")
    async def resolve_endpoint(request):
        try:
            body = await request.json()
            filenames = body.get("filenames", [])
            if not filenames:
                return web.json_response({"error": "filenames vuoto"}, status=400)
            results = resolve_many(filenames)
            return web.json_response({"results": results})
        except Exception as e:
            traceback.print_exc()
            return web.json_response({"error": str(e)}, status=500)

    @routes.post("/model_autoresolver/download")
    async def download_endpoint(request):
        import aiohttp

        try:
            body = await request.json()
            filename = body["filename"]
            folder = body["folder"]
            url = _normalize_download_url(body["url"])
            client_id = body.get("client_id", "")
        except (KeyError, ValueError) as e:
            return web.json_response({"error": f"payload invalido: {e}"}, status=400)

        try:
            dest = _safe_folder_and_path(folder, filename)
        except ValueError as e:
            return web.json_response({"error": str(e)}, status=400)

        if os.path.exists(dest):
            return web.json_response({"status": "already_exists", "path": dest})

        tmp_dest = dest + ".part"

        try:
            async with aiohttp.ClientSession() as session:
                async with session.get(url, timeout=aiohttp.ClientTimeout(total=None)) as resp:
                    if resp.status != 200:
                        return web.json_response(
                            {"error": f"download fallito, HTTP {resp.status}"}, status=502
                        )

                    content_type = resp.headers.get("Content-Type", "")
                    if "text/html" in content_type:
                        return web.json_response(
                            {
                                "error": (
                                    "L'URL restituisce una pagina HTML, non il file binario "
                                    "(probabilmente un link /blob/ non convertibile automaticamente, "
                                    "o non è un link di download diretto). Verifica l'URL."
                                )
                            },
                            status=502,
                        )

                    total = int(resp.headers.get("Content-Length", 0))
                    downloaded = 0
                    chunk_size = 1024 * 1024  # 1MB

                    with open(tmp_dest, "wb") as f:
                        async for chunk in resp.content.iter_chunked(chunk_size):
                            f.write(chunk)
                            downloaded += len(chunk)
                            # aggiorna il progresso ogni ~10MB per non floodare il websocket
                            if downloaded % (10 * chunk_size) < chunk_size:
                                await _send_progress(client_id, filename, downloaded, total)

            os.rename(tmp_dest, dest)
            await _send_progress(client_id, filename, downloaded, downloaded)
            return web.json_response({"status": "ok", "path": dest, "bytes": downloaded})

        except Exception as e:
            traceback.print_exc()
            if os.path.exists(tmp_dest):
                os.remove(tmp_dest)
            return web.json_response({"error": str(e)}, status=500)


__all__ = ["NODE_CLASS_MAPPINGS", "NODE_DISPLAY_NAME_MAPPINGS", "WEB_DIRECTORY"]
