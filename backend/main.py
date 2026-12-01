"""ClipForge API + static frontend.

Run:  uvicorn backend.main:app --port 8000
"""
from __future__ import annotations

import json
import os
import re
import shutil
import time
import uuid
from pathlib import Path
from typing import List, Optional

from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import downloader, jobs
from .ffmpeg_utils import ExportRequest, build_command, get_ffmpeg, probe, run_export

ROOT = Path(__file__).resolve().parent.parent
DATA = Path(os.environ.get("CLIPFORGE_DATA", ROOT / "data"))
MEDIA = DATA / "media"
EXPORTS = DATA / "exports"
WORK = DATA / "work"
for p in (MEDIA, EXPORTS, WORK):
    p.mkdir(parents=True, exist_ok=True)

MAX_UPLOAD_MB = int(os.environ.get("CLIPFORGE_MAX_UPLOAD_MB", 2048))
KEEP_HOURS = int(os.environ.get("CLIPFORGE_KEEP_HOURS", 48))
ALLOWED_EXT = {".mp4", ".mov", ".m4v", ".mkv", ".webm", ".avi", ".mpg", ".mpeg", ".3gp"}
ID_RE = re.compile(r"^[0-9a-f]{12}$")

app = FastAPI(title="ClipForge", version="1.0.0")


# --------------------------------------------------------------------------- helpers
def _media_dir(media_id: str) -> Path:
    if not ID_RE.match(media_id):
        raise HTTPException(400, "Bad media id")
    d = MEDIA / media_id
    if not (d / "meta.json").exists():
        raise HTTPException(404, "Media not found")
    return d


def _meta(media_id: str) -> dict:
    return json.loads((_media_dir(media_id) / "meta.json").read_text(encoding="utf-8"))


def _write_meta(media_id: str, meta: dict) -> dict:
    meta = {**meta, "id": media_id, "created": meta.get("created", time.time())}
    (MEDIA / media_id / "meta.json").write_text(json.dumps(meta), encoding="utf-8")
    return meta


def cleanup_old() -> None:
    cutoff = time.time() - KEEP_HOURS * 3600
    for root in (MEDIA, EXPORTS, WORK):
        for child in root.iterdir():
            try:
                if child.stat().st_mtime < cutoff:
                    shutil.rmtree(child) if child.is_dir() else child.unlink()
            except OSError:
                pass


@app.on_event("startup")
def _startup() -> None:
    cleanup_old()


# --------------------------------------------------------------------------- API
@app.get("/api/health")
def health() -> dict:
    try:
        ff = get_ffmpeg()
    except RuntimeError as exc:
        return {"ok": False, "error": str(exc)}
    import yt_dlp

    return {"ok": True, "ffmpeg": ff, "yt_dlp": yt_dlp.version.__version__}


class InfoRequest(BaseModel):
    url: str


@app.post("/api/info")
def info(req: InfoRequest) -> dict:
    try:
        return downloader.fetch_info(req.url)
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    except Exception as exc:  # yt-dlp raises many error types
        raise HTTPException(422, f"Couldn't read that link: {str(exc)[:300]}")


class ImportRequest(BaseModel):
    url: str
    quality: str = "1080"
    confirm_rights: bool = False


@app.post("/api/import")
def import_link(req: ImportRequest) -> dict:
    if not req.confirm_rights:
        raise HTTPException(400, "Please confirm you own this video or have permission to reuse it.")
    try:
        url = downloader.validate_url(req.url)
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    media_id = uuid.uuid4().hex[:12]

    def work(job_id: str) -> dict:
        res = downloader.download(job_id, url, req.quality, MEDIA, media_id)
        jobs.update(job_id, progress=95.0, message="Reading video details…")
        pr = probe(MEDIA / media_id / res["file"])
        meta = _write_meta(media_id, {**res, **pr, "origin": "link"})
        return meta

    return {"job_id": jobs.start("import", work)}


@app.post("/api/upload")
async def upload(file: UploadFile = File(...)) -> dict:
    ext = Path(file.filename or "").suffix.lower()
    if ext not in ALLOWED_EXT:
        raise HTTPException(400, f"Unsupported file type {ext or '(none)'}. Try MP4, MOV, MKV or WEBM.")
    media_id = uuid.uuid4().hex[:12]
    d = MEDIA / media_id
    d.mkdir(parents=True)
    dest = d / f"source{ext}"
    size = 0
    limit = MAX_UPLOAD_MB * 1024 * 1024
    with dest.open("wb") as fh:
        while chunk := await file.read(1024 * 1024):
            size += len(chunk)
            if size > limit:
                fh.close()
                shutil.rmtree(d, ignore_errors=True)
                raise HTTPException(413, f"File is larger than {MAX_UPLOAD_MB} MB.")
            fh.write(chunk)
    try:
        pr = probe(dest)
    except ValueError as exc:
        shutil.rmtree(d, ignore_errors=True)
        raise HTTPException(400, str(exc))
    title = Path(file.filename or "Upload").stem[:140]
    return _write_meta(media_id, {"file": dest.name, "title": title, "origin": "upload", **pr})


@app.get("/api/library")
def library() -> List[dict]:
    items = []
    for d in MEDIA.iterdir():
        mp = d / "meta.json"
        if mp.exists():
            try:
                items.append(json.loads(mp.read_text(encoding="utf-8")))
            except ValueError:
                pass
    items.sort(key=lambda m: m.get("created", 0), reverse=True)
    return items[:12]


@app.get("/api/media/{media_id}")
def media_info(media_id: str) -> dict:
    return _meta(media_id)


@app.get("/media/{media_id}/video")
def media_video(media_id: str):
    meta = _meta(media_id)
    return FileResponse(MEDIA / media_id / meta["file"])


@app.delete("/api/media/{media_id}")
def delete_media(media_id: str) -> dict:
    d = _media_dir(media_id)
    shutil.rmtree(d, ignore_errors=True)
    return {"ok": True}


@app.post("/api/export")
def export(req: ExportRequest) -> dict:
    meta = _meta(req.media_id)
    media_path = MEDIA / req.media_id / meta["file"]

    def work(job_id: str) -> dict:
        workdir = WORK / job_id
        out_path = EXPORTS / f"{job_id}.mp4"
        try:
            argv, dur_out = build_command(req, meta, media_path, out_path, workdir, get_ffmpeg())
        except ValueError as exc:
            raise RuntimeError(str(exc))
        run_export(argv, workdir, dur_out, lambda pct: jobs.update(job_id, progress=pct, message="Rendering…"))
        shutil.rmtree(workdir, ignore_errors=True)
        safe = re.sub(r"[^A-Za-z0-9 _.-]+", "", meta.get("title", "clip")).strip()[:60] or "clip"
        return {"file": out_path.name, "download_name": f"{safe} - {req.aspect.replace(':', 'x')}.mp4"}

    return {"job_id": jobs.start("export", work)}


@app.get("/api/jobs/{job_id}")
def job_status(job_id: str) -> dict:
    job = jobs.get(job_id)
    if not job:
        raise HTTPException(404, "Unknown job")
    return job


@app.get("/api/download/{job_id}")
def download(job_id: str, inline: bool = False):
    job = jobs.get(job_id)
    if not job or job["status"] != "done" or job["kind"] != "export":
        raise HTTPException(404, "Export not ready")
    res = job["result"]
    path = EXPORTS / res["file"]
    if not path.exists():
        raise HTTPException(410, "Export expired")
    return FileResponse(
        path,
        media_type="video/mp4",
        filename=None if inline else res["download_name"],
    )


# --------------------------------------------------------------------------- frontend
app.mount("/", StaticFiles(directory=ROOT / "frontend", html=True), name="frontend")
