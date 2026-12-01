@echo off
setlocal
cd /d "%~dp0"

where python >nul 2>nul
if errorlevel 1 (
  echo Python 3.10+ is required. Install it from https://www.python.org/downloads/ and tick "Add python.exe to PATH".
  pause
  exit /b 1
)

if not exist .venv (
  echo Creating virtual environment...
  python -m venv .venv
)
call .venv\Scripts\activate.bat

echo Installing dependencies (first run takes a minute)...
python -m pip install -q --upgrade pip
python -m pip install -q -r requirements.txt
if errorlevel 1 (
  echo Install failed. Check your internet connection or proxy settings.
  pause
  exit /b 1
)

echo.
echo ClipForge is starting at http://localhost:8000   (press Ctrl+C to stop)
start "" http://localhost:8000
python -m uvicorn backend.main:app --host 127.0.0.1 --port 8000
pause
