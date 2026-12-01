"""FFmpeg helpers: locate binary, probe media, build the export command, run it."""
from __future__ import annotations

import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import Callable, List, Optional

from pydantic import BaseModel, Field

FONT_SOURCE = Path(
    os.environ.get(
        "CLIPFORGE_FONT",
        Path(__file__).resolve().parent.parent / "frontend" / "assets" / "DejaVuSans-Bold.ttf",
    )
)

ASPECTS = {
    "9:16": (1080, 1920),
    "1:1": (1080, 1080),
    "4:5": (1080, 1350),
    "16:9": (1920, 1080),
}

PRESETS = {
    "high": {"crf": 18, "preset": "medium", "scale": 1.0},
    "balanced": {"crf": 23, "preset": "veryfast", "scale": 1.0},
    "small": {"crf": 28, "preset": "veryfast", "scale": 0.667},
}

LOOKS = {
    "none": [],
    "vivid": ["eq=saturation=1.4:contrast=1.1"],
    "cinematic": ["eq=contrast=1.15:saturation=0.9", "vignette=PI/5"],
    "bw": ["hue=s=0"],
    "warm": ["colorbalance=rm=0.12:bm=-0.12", "eq=saturation=1.15"],
}

_HEX = re.compile(r"^#[0-9a-fA-F]{6}$")


def get_ffmpeg() -> str:
    """System ffmpeg if present, otherwise the static binary from imageio-ffmpeg."""
    found = shutil.which("ffmpeg")
    if found:
        return found
    try:
        import imageio_ffmpeg  # type: ignore

        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception as exc:  # pragma: no cover
        raise RuntimeError(
            "FFmpeg not found. Install it (https://ffmpeg.org) or `pip install imageio-ffmpeg`."
        ) from exc


# --------------------------------------------------------------------------- probe
_DUR = re.compile(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)")
_VID = re.compile(r"Stream #\S+.*?Video:.*?(\d{2,5})x(\d{2,5})")
_AUD = re.compile(r"Stream #\S+.*?Audio:")


def probe(path: Path) -> dict:
    """Return duration, width, height, has_audio by parsing `ffmpeg -i` output."""
    proc = subprocess.run(
        [get_ffmpeg(), "-hide_banner", "-i", str(path)],
        capture_output=True,
        text=True,
        errors="replace",
    )
    text = proc.stderr
    d = _DUR.search(text)
    v = _VID.search(text)
    if not d or not v:
        raise ValueError("That file doesn't look like a playable video.")
    duration = int(d.group(1)) * 3600 + int(d.group(2)) * 60 + float(d.group(3))
    return {
        "duration": round(duration, 3),
        "width": int(v.group(1)),
        "height": int(v.group(2)),
        "has_audio": bool(_AUD.search(text)),
    }


# --------------------------------------------------------------------------- request model
class TextItem(BaseModel):
    text: str = Field(max_length=500)
    start: float = 0.0  # seconds on the OUTPUT timeline
    end: float = 5.0
    x: float = Field(0.5, ge=0, le=1)  # 0..1 of free horizontal space
    y: float = Field(0.8, ge=0, le=1)
    size: int = Field(64, ge=8, le=300)  # px on a canvas whose short side is 1080
    color: str = "#ffffff"
    bg: Optional[str] = None
    bg_opacity: float = Field(0.55, ge=0, le=1)


class ExportRequest(BaseModel):
    media_id: str
    start: float = 0.0
    end: Optional[float] = None
    aspect: str = "9:16"
    fit: str = "blur"  # fill | blur | fit
    pan: float = Field(0.5, ge=0, le=1)
    speed: float = Field(1.0, ge=0.25, le=4.0)
    volume: float = Field(1.0, ge=0, le=2.0)
    fade: float = Field(0.0, ge=0, le=3.0)
    look: str = "none"
    preset: str = "balanced"
    credit: Optional[str] = Field(None, max_length=120)
    texts: List[TextItem] = Field(default_factory=list, max_length=30)


def _color(value: Optional[str], default: str) -> str:
    return "0x" + (value if value and _HEX.match(value) else default)[1:]


def _even(n: float) -> int:
    return max(2, int(round(n / 2.0)) * 2)


def _atempo(speed: float) -> List[str]:
    parts: List[str] = []
    s = speed
    while s > 2.0:
        parts.append("atempo=2.0")
        s /= 2.0
    while s < 0.5:
        parts.append("atempo=0.5")
        s /= 0.5
    parts.append(f"atempo={s:.4f}")
    return parts


def build_command(
    req: ExportRequest,
    info: dict,
    media_path: Path,
    out_path: Path,
    workdir: Path,
    ffmpeg: str = "ffmpeg",
) -> tuple[list[str], float]:
    """Build the ffmpeg argv. Returns (argv, output_duration_seconds).

    Text and the font are referenced by RELATIVE names, so run ffmpeg with cwd=workdir.
    That sidesteps every filtergraph path-escaping problem (Windows drive colons etc.).
    """
    if req.aspect not in ASPECTS:
        raise ValueError(f"Unknown aspect {req.aspect}")
    if req.fit not in ("fill", "blur", "fit"):
        raise ValueError(f"Unknown fit {req.fit}")
    preset = PRESETS.get(req.preset, PRESETS["balanced"])

    total = float(info["duration"])
    start = min(max(0.0, req.start), max(0.0, total - 0.1))
    end = total if req.end is None else min(max(req.end, start + 0.1), total)
    dur_in = end - start
    dur_out = dur_in / req.speed

    bw, bh = ASPECTS[req.aspect]
    W, H = _even(bw * preset["scale"]), _even(bh * preset["scale"])

    # ---- video base layout
    if req.fit == "blur":
        base = (
            f"[0:v]split=2[bg][fg];"
            f"[bg]scale={W}:{H}:force_original_aspect_ratio=increase,crop={W}:{H},boxblur=30:3[b];"
            f"[fg]scale={W}:{H}:force_original_aspect_ratio=decrease[f];"
            f"[b][f]overlay=(W-w)/2:(H-h)/2,setsar=1[v0]"
        )
    elif req.fit == "fill":
        base = (
            f"[0:v]scale={W}:{H}:force_original_aspect_ratio=increase,"
            f"crop={W}:{H}:(iw-ow)*{req.pan:.4f}:(ih-oh)/2,setsar=1[v0]"
        )
    else:
        base = (
            f"[0:v]scale={W}:{H}:force_original_aspect_ratio=decrease,"
            f"pad={W}:{H}:(ow-iw)/2:(oh-ih)/2:black,setsar=1[v0]"
        )

    chain: List[str] = []
    if abs(req.speed - 1.0) > 1e-3:
        chain.append(f"setpts=PTS/{req.speed:.4f}")
    chain += LOOKS.get(req.look, [])
    if req.fade > 0:
        f = min(req.fade, dur_out / 2)
        chain.append(f"fade=t=in:st=0:d={f:.2f}")
        chain.append(f"fade=t=out:st={max(0.0, dur_out - f):.2f}:d={f:.2f}")

    # ---- text overlays (+ attribution credit)
    workdir.mkdir(parents=True, exist_ok=True)
    font_dst = workdir / "font.ttf"
    if not font_dst.exists():
        shutil.copyfile(FONT_SOURCE, font_dst)

    items = list(req.texts)
    if req.credit:
        items.append(
            TextItem(text=req.credit, start=0, end=dur_out, x=0.04, y=0.975, size=28, color="#ffffff")
        )
    scale = min(W, H) / 1080.0  # text size is defined on a canvas whose short side is 1080px
    for i, t in enumerate(items):
        if not t.text.strip():
            continue
        name = f"t{i}.txt"
        (workdir / name).write_text(t.text, encoding="utf-8")
        a = max(0.0, t.start)
        b = max(a + 0.05, min(t.end, dur_out + 0.01))
        size = max(8, int(t.size * scale))
        parts = [
            "fontfile=font.ttf",
            f"textfile={name}",
            f"fontsize={size}",
            f"fontcolor={_color(t.color, '#ffffff')}",
            f"x=(w-text_w)*{t.x:.4f}",
            f"y=(h-text_h)*{t.y:.4f}",
        ]
        if t.bg:
            parts += [
                "box=1",
                f"boxcolor={_color(t.bg, '#000000')}@{t.bg_opacity:.2f}",
                f"boxborderw={max(6, size // 4)}",
            ]
        else:
            parts += [f"borderw={max(2, size // 20)}", "bordercolor=black@0.85"]
        parts.append(f"enable='between(t,{a:.3f},{b:.3f})'")
        chain.append("drawtext=" + ":".join(parts))

    chain.append("format=yuv420p")
    graph = base + ";[v0]" + ",".join(chain) + "[vout]"

    # ---- audio
    maps = ["-map", "[vout]"]
    if info.get("has_audio"):
        a_chain = []
        if abs(req.speed - 1.0) > 1e-3:
            a_chain += _atempo(req.speed)
        if abs(req.volume - 1.0) > 1e-3:
            a_chain.append(f"volume={req.volume:.3f}")
        if req.fade > 0:
            f = min(req.fade, dur_out / 2)
            a_chain.append(f"afade=t=in:st=0:d={f:.2f}")
            a_chain.append(f"afade=t=out:st={max(0.0, dur_out - f):.2f}:d={f:.2f}")
        graph += ";[0:a]" + (",".join(a_chain) if a_chain else "anull") + "[aout]"
        maps += ["-map", "[aout]"]

    argv = [
        ffmpeg, "-hide_banner", "-y", "-nostdin",
        "-ss", f"{start:.3f}", "-t", f"{dur_in:.3f}", "-i", str(media_path),
        "-filter_complex", graph,
        *maps,
        "-c:v", "libx264", "-preset", preset["preset"], "-crf", str(preset["crf"]),
        "-pix_fmt", "yuv420p", "-movflags", "+faststart",
    ]
    if info.get("has_audio"):
        argv += ["-c:a", "aac", "-b:a", "160k"]
    argv += ["-progress", "pipe:1", "-nostats", str(out_path)]
    return argv, dur_out


def run_export(
    argv: list[str],
    workdir: Path,
    dur_out: float,
    on_progress: Callable[[float], None],
) -> None:
    """Run ffmpeg, streaming `-progress` output to a callback (0..100)."""
    proc = subprocess.Popen(
        argv,
        cwd=str(workdir),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        errors="replace",
    )
    assert proc.stdout is not None
    err_tail: list[str] = []

    import threading

    def drain_err() -> None:
        assert proc.stderr is not None
        for line in proc.stderr:
            err_tail.append(line)
            del err_tail[:-40]

    th = threading.Thread(target=drain_err, daemon=True)
    th.start()
    for line in proc.stdout:
        line = line.strip()
        if line.startswith("out_time_us=") or line.startswith("out_time_ms="):
            try:
                us = int(line.split("=", 1)[1])
                on_progress(min(99.0, us / 1_000_000 / max(dur_out, 0.1) * 100))
            except ValueError:
                pass
    code = proc.wait()
    th.join(timeout=2)
    if code != 0:
        raise RuntimeError("FFmpeg failed:\n" + "".join(err_tail[-12:]))
