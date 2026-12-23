#!/usr/bin/env sh
# Private Video Transcriber - start the local backend (macOS / Linux)
cd "$(dirname "$0")" || exit 1
if [ ! -d .venv ]; then
  echo "Creating Python environment (first run only)..."
  python3 -m venv .venv && .venv/bin/pip install --upgrade pip && .venv/bin/pip install -r requirements.txt || exit 1
fi
exec .venv/bin/python run.py
