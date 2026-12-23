@echo off
REM Private Video Transcriber - start the local backend (Windows)
cd /d "%~dp0"
if not exist .venv (
  echo Creating Python environment (first run only)...
  py -3 -m venv .venv || python -m venv .venv
  .venv\Scripts\python -m pip install --upgrade pip
  .venv\Scripts\python -m pip install -r requirements.txt
)
.venv\Scripts\python run.py
pause
