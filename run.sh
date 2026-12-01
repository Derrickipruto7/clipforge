#!/usr/bin/env bash
set -e
cd "$(dirname "$0")"

PY=$(command -v python3 || command -v python || true)
if [ -z "$PY" ]; then
  echo "Python 3.10+ is required: https://www.python.org/downloads/"
  exit 1
fi

if [ ! -d .venv ]; then
  echo "Creating virtual environment..."
  "$PY" -m venv .venv
fi
# shellcheck disable=SC1091
source .venv/bin/activate

echo "Installing dependencies (first run takes a minute)..."
python -m pip install -q --upgrade pip
python -m pip install -q -r requirements.txt

echo
echo "ClipForge is starting at http://localhost:8000   (Ctrl+C to stop)"
( sleep 2; (command -v xdg-open >/dev/null && xdg-open http://localhost:8000) || (command -v open >/dev/null && open http://localhost:8000) || true ) >/dev/null 2>&1 &
exec python -m uvicorn backend.main:app --host 127.0.0.1 --port 8000
