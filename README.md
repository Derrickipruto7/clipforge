# ClipForge

A self-hosted web editor for turning videos into Shorts, Reels and clips. Paste a link (or upload a file), trim it on a timeline, reframe it to vertical, add text, and export a ready-to-post MP4.

**Import → Edit → Export.** No sign-up, no watermark, runs on your own machine.

## Features

- **Import by link** with [yt-dlp](https://github.com/yt-dlp/yt-dlp) (YouTube and the many other sites yt-dlp supports), or **upload** MP4 / MOV / MKV / WEBM.
- **Trim** with draggable handles on a thumbnail timeline, plus *Set start / Set end* at the playhead.
- **Formats:** 9:16 (Shorts / Reels / TikTok), 1:1, 4:5, 16:9. Fit modes: blurred background, fill & crop (with left/right pan), or letterbox.
- **Text overlays:** drag them in the preview, resize and retime them on the timeline, styles for Bold, Highlight, Boxed and Minimal.
- **Looks:** Vivid, Cinematic, Warm, B&W. **Fade** in/out, **speed** 0.5×–2×, **volume**.
- **Credit line:** optional attribution burned into the bottom corner of the export.
- **Export presets:** Balanced, High, Small. Live progress bar, preview, one-click download.
- Undo / redo, autosave per video, keyboard shortcuts (`Space`, `I`, `O`, arrows, `Ctrl+Z`).
- Length badges that show whether the clip fits Shorts, Reels and TikTok limits.

## Quick start

You need **Python 3.10+**. FFmpeg is optional: if it isn't installed, ClipForge uses a bundled static build (via `imageio-ffmpeg`).

**Windows:** double-click `run.bat`
**macOS / Linux:** `./run.sh`

Both scripts create a virtual environment, install the dependencies and start the app at <http://localhost:8000>.

Manual setup:

```bash
python -m venv .venv
source .venv/bin/activate        # Windows: .venv\Scripts\activate
pip install -r requirements.txt
uvicorn backend.main:app --port 8000
```

### Docker

```bash
docker compose up --build
# then open http://localhost:8000
```

Edits and downloads are stored in `./data` (auto-cleaned after 48 hours).

## A note on downloading videos

Downloading is done by yt-dlp, which fetches the video the same way a browser would.

- Downloading from YouTube is against YouTube's Terms of Service unless the platform offers a download for that video, and reusing someone else's video can infringe copyright. ClipForge makes you confirm that you own the video or have permission to reuse it (for example Creative Commons) before it downloads anything, and shows the license when the site reports one.
- Use it for your own content, licensed content, or content you have permission to use, and credit the creator (the *Credit* field does this for you).
- You are responsible for how you use it. If you deploy it publicly, think hard about the legal and hosting-provider risks of offering a downloader to other people. Many hosts ban it. Running it locally for your own videos is the safest setup.

**If a link stops working:** sites change often. Run `pip install -U yt-dlp`. YouTube may also need a JavaScript runtime installed (Deno or Node.js) for yt-dlp to solve its challenges; see the [yt-dlp docs](https://github.com/yt-dlp/yt-dlp/wiki/EJS).

## Configuration (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `CLIPFORGE_DATA` | `./data` | Where uploads, downloads and exports are stored |
| `CLIPFORGE_MAX_UPLOAD_MB` | `2048` | Max upload size |
| `CLIPFORGE_MAX_DOWNLOAD_SECONDS` | `7200` | Longest video that can be downloaded by link |
| `CLIPFORGE_KEEP_HOURS` | `48` | Files older than this are deleted at startup |
| `CLIPFORGE_ALLOW_PRIVATE_URLS` | off | Set to `1` to allow links to localhost / private networks (blocked by default) |
| `CLIPFORGE_FONT` | bundled DejaVu Sans Bold | Font file used for burned-in text |

## How it works

```
frontend/   plain HTML + CSS + JS (no build step)
backend/
  main.py          FastAPI: upload, import, export jobs, downloads, serves the frontend
  downloader.py    yt-dlp wrapper (metadata + download with progress)
  ffmpeg_utils.py  probe, builds the FFmpeg filter graph, runs it with progress
  jobs.py          small in-memory job store
tests/      unit tests for the filter builder + a real FFmpeg export
```

The preview in the browser mirrors the export, and the final render is done by FFmpeg (libx264 + AAC). User text never goes into the filter graph. It is written to temp files, which avoids escaping bugs and injection.

## Tests

```bash
pip install pytest httpx
pytest -q
```

## Roadmap ideas

- Auto-captions (Whisper) with word-by-word highlight
- Background music track and audio mixer
- Multiple clips / split & merge on one timeline
- Smart reframe that follows the speaker
- Per-text animations (pop, slide, typewriter)
- Queue + worker for multi-user hosting

## License

MIT. See `LICENSE`. The bundled font (DejaVu Sans Bold) is under its own free license.
