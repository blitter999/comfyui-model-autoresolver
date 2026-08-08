"""
ComfyUI Model Auto-Resolver
============================

Estensione per ComfyUI-Manager che prova a risolvere e scaricare
automaticamente (lato server, dentro il container) i modelli segnalati
come "mancanti" nel pannello Workflow Overview, quando NON sono
presenti nel database curato del Manager.

Architettura download: il download gira come TASK IN BACKGROUND sul
processo del server ComfyUI, disaccoppiato dalla richiesta HTTP che lo
avvia. Questo significa che chiudere il browser/la tab NON interrompe
il download: il job continua a girare sul server, e riaprendo la
pagina (anche in un altro browser) puoi interrogare lo stato tramite
il suo job_id, oppure vedere tutti i job attivi/completati.

Endpoint esposti:
  POST /model_autoresolver/resolve
       body: {"filenames": [...]}
       -> ricerca euristica su HuggingFace (fallback)

  POST /model_autoresolver/download
       body: {"filename", "folder", "url", "hash"?, "hash_type"?}
       -> AVVIA un job di download in background, ritorna subito
          {"status": "started", "job_id": "..."} (o "already_exists"
          se il file c'è già, o "already_running" se un job identico
          è già in corso)

  GET /model_autoresolver/jobs
       -> lista di tutti i job (attivi, completati, falliti) noti al
          processo server corrente. Usato dal frontend per
          ricostruire lo stato quando il pannello viene riaperto.

  GET /model_autoresolver/jobs/{job_id}
       -> stato di un singolo job

  POST /model_autoresolver/missing
       body: {"items": [{"filename","folder"}, ...]}
       -> quali di questi file NON esistono ancora su disco (check
          leggero, solo esistenza file, usato per la visibilità del
          pulsante)

  POST /model_autoresolver/verify
       body: {"filename","folder","hash"?,"hash_type"?}
       -> verifica ON-DEMAND (mai automatica) dell'integrità di un
          file già presente su disco, ricalcolandone l'hash SHA256

  GET /model_autoresolver/version
       -> versione corrente del modulo

Nota: i job vivono solo in memoria del processo Python. Se il
container/processo ComfyUI viene riavviato, la lista job si azzera —
ma i file .part parziali restano su disco e vengono comunque ripresi
al prossimo download con lo stesso nome (resume via HTTP Range),
semplicemente senza lo storico del job precedente.

Installazione: copiare questa cartella dentro custom_nodes/ e
riavviare ComfyUI. Non aggiunge nodi al grafo: è pura infrastruttura
di servizio per il Manager / Workflow Overview.
"""

__version__ = "1.4.0"
# Changelog:
#   1.0.0 - prima versione: ricerca euristica HuggingFace + download
#           server-side con progress bar
#   1.1.0 - lettura diretta di properties.models embeddati nel workflow
#           (con ricorsione nei subgraph), verifica hash SHA256, resume
#           via HTTP Range, download come job in background (sopravvive
#           alla chiusura del browser), interfaccia in inglese
#   1.2.0 - il pulsante compare solo se il workflow corrente ha modelli
#           effettivamente mancanti su disco (controllo periodico)
#   1.3.0 - scorciatoia da tastiera (Ctrl+Alt+M) per aprire il pannello
#           anche a pulsante nascosto; verifica integrità on-demand
#           (hash SHA256) dei file già presenti su disco, con opzione
#           "elimina e riscarica" se corrotti; licenza GPL-3.0
#   1.3.1 - aggiunto pulsante "Force redownload" per file già presenti
#           ma senza hash disponibile (prima non c'era alcuna azione
#           possibile in quel caso)
#   1.4.0 - fix performance: scrittura su disco e calcolo hash spostati
#           su thread separati (asyncio.to_thread) invece che bloccare
#           l'event loop del server; prima, download paralleli si
#           rallentavano a vicenda e una verifica integrità su file
#           grandi bloccava l'intero server durante la lettura

import asyncio
import hashlib
import os
import re
import time
import traceback
import uuid

import aiohttp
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

# Stato di tutti i job di download, in memoria di processo.
# job_id -> dict con filename, folder, status, downloaded, total, error, path
_JOBS = {}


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


def _normalize_download_url(url: str) -> str:
    """HuggingFace usa /blob/ per la pagina di anteprima HTML e /resolve/
    per il file grezzo. Se arriva un link /blob/, lo convertiamo,
    altrimenti si scaricherebbe una pagina HTML invece del modello."""
    if "huggingface.co" in url and "/blob/" in url:
        return url.replace("/blob/", "/resolve/")
    return url


def _hash_file_into(path: str, hasher, read_chunk: int = 4 * 1024 * 1024):
    """Legge un file e ne aggiorna l'hasher, in blocchi. Funzione sincrona
    pensata per essere sempre chiamata via asyncio.to_thread, mai
    direttamente da un coroutine, per non bloccare l'event loop."""
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(read_chunk), b""):
            hasher.update(block)


def _write_chunk(f, chunk: bytes, hasher):
    """Scrive un chunk su disco e aggiorna l'hash, se presente. Funzione
    sincrona pensata per essere chiamata via asyncio.to_thread."""
    f.write(chunk)
    if hasher is not None:
        hasher.update(chunk)


async def _broadcast_progress(filename, downloaded, total):
    """Manda il progresso a TUTTI i client connessi (non solo a quello
    che ha avviato il job), così anche riaprendo il pannello in una
    nuova tab si vede il progresso live via websocket, oltre al polling
    di /jobs che fa da fallback/ricostruzione iniziale."""
    if PromptServer is None:
        return
    try:
        PromptServer.instance.send_sync(
            "model_autoresolver.progress",
            {"filename": filename, "downloaded": downloaded, "total": total},
        )
    except Exception:
        pass


async def _run_download_job(job_id: str, filename: str, folder: str, url: str,
                             expected_hash: str, hash_type: str):
    """Task in background: scarica il file, indipendentemente da quale
    client (o nessuno) sia connesso mentre gira.

    NOTA SULLE PERFORMANCE: tutte le operazioni sincrone e potenzialmente
    lente (scrittura su disco, calcolo hash) girano su asyncio.to_thread
    invece che direttamente nel coroutine. Senza questo, ogni f.write()
    bloccherebbe l'intero event loop del server per la durata della
    scrittura — con più download in parallelo (es. "Download all"), o
    con un disco lento (es. bind-mount Docker Desktop/WSL2 verso un
    volume Windows), l'effetto è che i job si rallentano a vicenda
    invece di scaricare davvero in parallelo."""
    job = _JOBS[job_id]
    dest = job["dest"]
    tmp_dest = dest + ".part"

    resume_from = os.path.getsize(tmp_dest) if os.path.exists(tmp_dest) else 0

    hasher = hashlib.sha256() if expected_hash else None
    if hasher is not None and resume_from > 0:
        await asyncio.to_thread(_hash_file_into, tmp_dest, hasher)

    try:
        request_headers = {}
        if resume_from > 0:
            request_headers["Range"] = f"bytes={resume_from}-"

        async with aiohttp.ClientSession() as session:
            async with session.get(
                url, headers=request_headers, timeout=aiohttp.ClientTimeout(total=None)
            ) as resp:
                if resp.status not in (200, 206):
                    job["status"] = "error"
                    job["error"] = f"download fallito, HTTP {resp.status}"
                    return

                content_type = resp.headers.get("Content-Type", "")
                if "text/html" in content_type:
                    job["status"] = "error"
                    job["error"] = (
                        "L'URL restituisce una pagina HTML, non il file binario "
                        "(link non diretto). Verifica l'URL."
                    )
                    return

                server_resumed = resp.status == 206
                if resume_from > 0 and not server_resumed:
                    resume_from = 0
                    hasher = hashlib.sha256() if expected_hash else None

                if server_resumed:
                    content_range = resp.headers.get("Content-Range", "")
                    total = int(content_range.split("/")[-1]) if "/" in content_range else 0
                else:
                    total = int(resp.headers.get("Content-Length", 0))

                downloaded = resume_from
                job["downloaded"] = downloaded
                job["total"] = total
                job["status"] = "running"
                # chunk più grande = meno chiamate a asyncio.to_thread
                # (overhead per chiamata), buon compromesso tra
                # reattività della progress bar e throughput
                chunk_size = 4 * 1024 * 1024
                file_mode = "ab" if resume_from > 0 else "wb"

                last_broadcast = 0
                with open(tmp_dest, file_mode) as f:
                    async for chunk in resp.content.iter_chunked(chunk_size):
                        # scrittura + hash su thread separato: senza
                        # questo, ogni chunk scritto bloccherebbe
                        # l'event loop e rallenterebbe tutti gli altri
                        # download in corso in parallelo
                        await asyncio.to_thread(_write_chunk, f, chunk, hasher)
                        downloaded += len(chunk)
                        job["downloaded"] = downloaded
                        job["total"] = total

                        now = time.monotonic()
                        if now - last_broadcast > 1.5:  # throttle: max ~1 msg/1.5s
                            last_broadcast = now
                            await _broadcast_progress(filename, downloaded, total)

        if hasher is not None:
            actual_hash = hasher.hexdigest()
            if actual_hash != expected_hash:
                os.remove(tmp_dest)
                job["status"] = "error"
                job["error"] = (
                    f"Hash SHA256 non corrispondente "
                    f"(atteso {expected_hash[:12]}…, ottenuto {actual_hash[:12]}…). "
                    f"File scartato."
                )
                await _broadcast_progress(filename, downloaded, downloaded)
                return

        os.rename(tmp_dest, dest)
        job["status"] = "done"
        job["path"] = dest
        job["hash_verified"] = hasher is not None
        await _broadcast_progress(filename, downloaded, downloaded)

    except asyncio.CancelledError:
        # il processo ComfyUI si sta fermando/riavviando: lasciamo il
        # .part sul disco, verrà ripreso al prossimo avvio del job
        job["status"] = "interrupted"
        raise
    except Exception as e:
        traceback.print_exc()
        job["status"] = "error"
        job["error"] = str(e)
        job["partial_bytes"] = os.path.getsize(tmp_dest) if os.path.exists(tmp_dest) else 0


def _find_existing_job(dest: str):
    """Trova un job non ancora concluso per lo stesso file di destinazione,
    per evitare di far partire due download paralleli dello stesso file."""
    for job in _JOBS.values():
        if job["dest"] == dest and job["status"] in ("queued", "running"):
            return job
    return None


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
        try:
            body = await request.json()
            filename = body["filename"]
            folder = body["folder"]
            url = _normalize_download_url(body["url"])
            expected_hash = (body.get("hash") or "").strip().lower() or None
            hash_type = (body.get("hash_type") or "SHA256").upper()
            force = bool(body.get("force"))
        except (KeyError, ValueError) as e:
            return web.json_response({"error": f"payload invalido: {e}"}, status=400)

        if expected_hash and hash_type != "SHA256":
            expected_hash = None

        try:
            dest = _safe_folder_and_path(folder, filename)
        except ValueError as e:
            return web.json_response({"error": str(e)}, status=400)

        if force and os.path.exists(dest):
            # usato per "elimina e riscarica" un file segnalato come
            # corrotto dalla verifica hash manuale
            os.remove(dest)
        if force:
            tmp = dest + ".part"
            if os.path.exists(tmp):
                os.remove(tmp)

        if os.path.exists(dest):
            return web.json_response({"status": "already_exists", "path": dest})

        try:
            existing = _find_existing_job(dest)
            if existing:
                return web.json_response({
                    "status": "already_running",
                    "job_id": existing["id"],
                })

            job_id = uuid.uuid4().hex
            _JOBS[job_id] = {
                "id": job_id,
                "filename": filename,
                "folder": folder,
                "dest": dest,
                "status": "queued",
                "downloaded": 0,
                "total": 0,
                "error": None,
                "path": None,
                "created_at": time.time(),
            }

            # fire-and-forget: il task continua a girare sul server anche
            # se questa richiesta HTTP (e il browser che l'ha fatta) finiscono
            asyncio.ensure_future(
                _run_download_job(job_id, filename, folder, url, expected_hash, hash_type)
            )

            return web.json_response({"status": "started", "job_id": job_id})
        except Exception as e:
            traceback.print_exc()
            return web.json_response({"error": f"errore interno avvio job: {e}"}, status=500)

    @routes.get("/model_autoresolver/version")
    async def version_endpoint(request):
        return web.json_response({"version": __version__})

    @routes.post("/model_autoresolver/missing")
    async def missing_endpoint(request):
        """Dato un elenco di {filename, folder}, ritorna quali file NON
        esistono ancora su disco. Usato dal frontend per decidere se
        mostrare il pulsante (solo se c'è davvero qualcosa da scaricare)."""
        try:
            body = await request.json()
            items = body.get("items", [])
        except Exception as e:
            return web.json_response({"error": str(e)}, status=400)

        missing = []
        for item in items:
            filename = item.get("filename")
            folder = item.get("folder")
            if not filename or not folder:
                continue
            try:
                dest = _safe_folder_and_path(folder, filename)
            except ValueError:
                continue
            if not os.path.exists(dest):
                missing.append({"filename": filename, "folder": folder})

        return web.json_response({"missing": missing})

    @routes.post("/model_autoresolver/verify")
    async def verify_endpoint(request):
        """Verifica manuale (su richiesta dell'utente) dell'integrità di
        un file già presente su disco, ricalcolandone l'hash SHA256.
        NON viene mai chiamato automaticamente/periodicamente: per file
        grandi (es. 38GB) il calcolo dell'hash richiede di rileggere
        l'intero file dal disco, quindi deve restare un'azione esplicita."""
        try:
            body = await request.json()
            filename = body["filename"]
            folder = body["folder"]
            expected_hash = (body.get("hash") or "").strip().lower() or None
            hash_type = (body.get("hash_type") or "SHA256").upper()
        except (KeyError, ValueError) as e:
            return web.json_response({"error": f"invalid payload: {e}"}, status=400)

        try:
            dest = _safe_folder_and_path(folder, filename)
        except ValueError as e:
            return web.json_response({"error": str(e)}, status=400)

        if not os.path.exists(dest):
            return web.json_response({"status": "missing"})

        if not expected_hash or hash_type != "SHA256":
            return web.json_response({"status": "unverifiable", "reason": "no SHA256 hash available in workflow metadata"})

        hasher = hashlib.sha256()
        try:
            # via to_thread: senza questo, verificare un file da 38GB
            # bloccherebbe l'intero server (incluso il progresso di
            # eventuali altri download in corso) per tutta la durata
            # della lettura
            await asyncio.to_thread(_hash_file_into, dest, hasher)
        except Exception as e:
            return web.json_response({"error": f"unable to read file: {e}"}, status=500)

        actual_hash = hasher.hexdigest()
        if actual_hash == expected_hash:
            return web.json_response({"status": "ok", "hash": actual_hash})
        return web.json_response({
            "status": "corrupted",
            "expected_hash": expected_hash,
            "actual_hash": actual_hash,
        })

    @routes.get("/model_autoresolver/jobs")
    async def list_jobs_endpoint(request):
        # job più recenti prima
        jobs = sorted(_JOBS.values(), key=lambda j: j["created_at"], reverse=True)
        return web.json_response({"jobs": jobs})

    @routes.get("/model_autoresolver/jobs/{job_id}")
    async def job_status_endpoint(request):
        job_id = request.match_info["job_id"]
        job = _JOBS.get(job_id)
        if job is None:
            return web.json_response({"error": "job non trovato"}, status=404)
        return web.json_response(job)


__all__ = ["NODE_CLASS_MAPPINGS", "NODE_DISPLAY_NAME_MAPPINGS", "WEB_DIRECTORY"]

print(f"[model-autoresolver] loaded, version {__version__}")
