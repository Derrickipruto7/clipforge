"""Unit + smoke tests. The smoke test needs ffmpeg with libx264 and drawtext."""
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from backend.ffmpeg_utils import (  # noqa: E402
    ExportRequest,
    TextItem,
    build_command,
    get_ffmpeg,
    probe,
    run_export,
)

INFO = {"duration": 20.0, "width": 1280, "height": 720, "has_audio": True}


def make(tmp_path, **kw):
    req = ExportRequest(media_id="abcdef123456", **kw)
    return build_command(req, INFO, Path("in.mp4"), Path("out.mp4"), tmp_path / "w", "ffmpeg")


def graph_of(argv):
    return argv[argv.index("-filter_complex") + 1]


def test_trim_and_speed_duration(tmp_path):
    argv, dur = make(tmp_path, start=2, end=12, speed=2.0)
    assert dur == pytest.approx(5.0)
    assert argv[argv.index("-ss") + 1] == "2.000"
    assert argv[argv.index("-t") + 1] == "10.000"
    assert "atempo=2.0000" in graph_of(argv)


def test_blur_layout_9x16(tmp_path):
    g = graph_of(make(tmp_path, aspect="9:16", fit="blur")[0])
    assert "boxblur" in g and "1080:1920" in g


def test_text_uses_relative_files_and_escapes_nothing(tmp_path):
    t = TextItem(text="Hello: world, it's 100%", start=0, end=3)
    argv, _ = make(tmp_path, texts=[t])
    g = graph_of(argv)
    assert "textfile=t0.txt" in g and "fontfile=font.ttf" in g
    assert (tmp_path / "w" / "t0.txt").read_text(encoding="utf-8") == "Hello: world, it's 100%"
    assert "Hello" not in g  # user text never enters the filtergraph


def test_credit_burned_in(tmp_path):
    argv, _ = make(tmp_path, credit="Video: Someone / CC BY")
    assert (tmp_path / "w" / "t0.txt").read_text(encoding="utf-8").startswith("Video: Someone")


def test_no_audio_has_no_audio_map(tmp_path):
    req = ExportRequest(media_id="abcdef123456")
    argv, _ = build_command(req, {**INFO, "has_audio": False}, Path("in.mp4"), Path("o.mp4"), tmp_path, "ffmpeg")
    assert "[aout]" not in " ".join(argv)


def test_bad_aspect_rejected(tmp_path):
    with pytest.raises(ValueError):
        make(tmp_path, aspect="3:2")


def test_url_validation_blocks_private_and_bad_schemes():
    from backend.downloader import validate_url

    for bad in ["javascript:alert(1)", "file:///etc/passwd", "http://127.0.0.1/x", "http://localhost:8000/", "http://192.168.1.5/v.mp4", "ftp://example.com/a"]:
        with pytest.raises(ValueError):
            validate_url(bad)


@pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg not installed")
def test_real_export_roundtrip(tmp_path):
    ff = get_ffmpeg()
    src = tmp_path / "src.mp4"
    subprocess.run(
        [ff, "-y", "-f", "lavfi", "-i", "testsrc=size=1280x720:rate=25:duration=6",
         "-f", "lavfi", "-i", "sine=frequency=440:duration=6",
         "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(src)],
        check=True, capture_output=True,
    )
    info = probe(src)
    assert info["has_audio"] and info["width"] == 1280 and 5.5 < info["duration"] < 6.5

    req = ExportRequest(
        media_id="abcdef123456", start=1, end=5, aspect="9:16", fit="blur", speed=1.5,
        fade=0.4, look="cinematic", preset="small",
        texts=[TextItem(text="Hello, Shorts!\nSecond line", start=0, end=2, y=0.2, bg="#000000")],
        credit="Credit: test",
    )
    out = tmp_path / "out.mp4"
    argv, dur = build_command(req, info, src, out, tmp_path / "work", ff)
    seen = []
    run_export(argv, tmp_path / "work", dur, seen.append)
    res = probe(out)
    assert res["has_audio"]
    assert (res["width"], res["height"]) == (722, 1284) or res["height"] > res["width"]
    assert res["duration"] == pytest.approx(dur, abs=0.4)
