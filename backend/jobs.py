"""Tiny in-memory job store. Fine for a single-process self-hosted tool."""
from __future__ import annotations

import threading
import time
import uuid
from typing import Any, Callable, Dict, Optional

_lock = threading.Lock()
_jobs: Dict[str, dict] = {}


def create(kind: str) -> str:
    job_id = uuid.uuid4().hex[:12]
    with _lock:
        _jobs[job_id] = {
            "id": job_id,
            "kind": kind,
            "status": "queued",
            "progress": 0.0,
            "message": "Queued",
            "result": None,
            "created": time.time(),
        }
    return job_id


def update(job_id: str, **fields: Any) -> None:
    with _lock:
        if job_id in _jobs:
            _jobs[job_id].update(fields)


def get(job_id: str) -> Optional[dict]:
    with _lock:
        job = _jobs.get(job_id)
        return dict(job) if job else None


def start(kind: str, target: Callable[[str], Any]) -> str:
    """Run target(job_id) in a thread; exceptions become an error status."""
    job_id = create(kind)

    def runner() -> None:
        update(job_id, status="running", message="Working…")
        try:
            result = target(job_id)
            update(job_id, status="done", progress=100.0, message="Done", result=result)
        except Exception as exc:  # noqa: BLE001
            update(job_id, status="error", message=str(exc)[:1500])

    threading.Thread(target=runner, daemon=True).start()
    return job_id
