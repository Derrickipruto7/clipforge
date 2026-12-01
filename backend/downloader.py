"""yt-dlp wrapper: fetch metadata and download a video into the media library."""
from __future__ import annotations

import ipaddress
import os
import re
import socket
from pathlib import Path
from urllib.parse import urlparse

import yt_dlp

from . import jobs
from .ffmpeg_utils import get_ffmpeg

QUALITY_FORMATS = {
    "720": "bv*[height<=720][vcodec^=avc1]+ba[ext=m4a]/bv*[height<=720]+ba/b[height<=720]/b",
    "1080": "bv*[height<=1080][vcodec^=avc1]+ba[ext=m4a]/bv*[height<=1080]+ba/b[height<=1080]/b",
    "best": "bv*+ba/b",
}

MAX_DURATION = int(os.environ.get("CLIPFORGE_MAX_DOWNLOAD_SECONDS", 2 * 3600))


ALLOW_PRIVATE = os.environ.get("CLIPFORGE_ALLOW_PRIVATE_URLS") == "1"


def validate_url(url: str) -> str:
    """Accept only public http(s) links (blocks localhost / private networks unless allowed)."""
    url = (url or "").strip()
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise ValueError("Please paste a full link starting with http:// or https://")
    if not ALLOW_PRIVATE:
        try:
            addrs = {ai[4][0] for ai in socket.getaddrinfo(parsed.hostname, None)}
        except socket.gaierror:
            raise ValueError("Couldn't find that website. Check the link.")
        for a in addrs:
            ip = ipaddress.ip_address(a.split("%")[0])
            if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast:
                raise ValueError("That link points to a private or local address, which isn't allowed.")
    return url


def _base_opts() -> dict:
    return {
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        "ffmpeg_location": get_ffmpeg(),
        "socket_timeout": 30,
        "retries": 3,
    }


def fetch_info(url: str) -> dict:
    url = validate_url(url)
    with yt_dlp.YoutubeDL({**_base_opts(), "skip_download": True}) as ydl:
        info = ydl.extract_info(url, download=False)
    return {
        "title": info.get("title") or "Untitled",
        "uploader": info.get("uploader") or info.get("channel") or "",
        "duration": info.get("duration") or 0,
        "thumbnail": info.get("thumbnail"),
        "license": info.get("license"),  # e.g. "Creative Commons Attribution license (reuse allowed)"
        "webpage_url": info.get("webpage_url") or url,
    }


def download(job_id: str, url: str, quality: str, media_dir: Path, media_id: str) -> dict:
    """Download into media_dir/<media_id>/source.<ext>. Returns basic metadata."""
    url = validate_url(url)
    target_dir = media_dir / media_id
    target_dir.mkdir(parents=True, exist_ok=True)

    def hook(d: dict) -> None:
        if d.get("status") == "downloading":
            total = d.get("total_bytes") or d.get("total_bytes_estimate")
            done = d.get("downloaded_bytes") or 0
            if total:
                pct = min(90.0, done / total * 90.0)
                speed = d.get("_speed_str", "").strip()
                jobs.update(job_id, progress=pct, message=f"Downloading… {speed}".strip())
        elif d.get("status") == "finished":
            jobs.update(job_id, progress=92.0, message="Merging audio and video…")

    opts = {
        **_base_opts(),
        "format": QUALITY_FORMATS.get(quality, QUALITY_FORMATS["1080"]),
        "merge_output_format": "mp4",
        "outtmpl": str(target_dir / "source.%(ext)s"),
        "progress_hooks": [hook],
        "restrictfilenames": True,
    }

    with yt_dlp.YoutubeDL(opts) as ydl:
        pre = ydl.extract_info(url, download=False)
        if (pre.get("duration") or 0) > MAX_DURATION:
            raise ValueError(
                f"That video is longer than the {MAX_DURATION // 60}-minute limit set for this server."
            )
        info = ydl.extract_info(url, download=True)

    files = sorted(p for p in target_dir.glob("source.*") if p.suffix.lower() not in (".part", ".ytdl"))
    if not files:
        raise RuntimeError("Download finished but no video file was produced.")
    return {
        "file": files[0].name,
        "title": re.sub(r"\s+", " ", info.get("title") or "Imported video")[:140],
        "source_url": url,
        "uploader": info.get("uploader") or "",
        "license": info.get("license"),
    }
