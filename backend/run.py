"""Starts the Private Video Transcriber backend on 127.0.0.1.

    python backend/run.py            (from the project folder)

On first run it creates the access token (printed below, also in data/.pvt_token) and
downloads the Whisper model into models/ (one-time). Audio never leaves this computer.
"""

import ipaddress
import logging
import sys
from logging.handlers import RotatingFileHandler
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import uvicorn  # noqa: E402

from pvt_backend.app import create_app  # noqa: E402
from pvt_backend.config import ensure_token, load_settings  # noqa: E402


def main() -> None:
    settings = load_settings()
    if not ipaddress.ip_address(settings.host).is_loopback:
        sys.exit("Refusing to listen on a non-loopback address.")
    settings.ensure_dirs()
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
        handlers=[logging.StreamHandler(), RotatingFileHandler(settings.logs_dir / "backend.log", maxBytes=2_000_000, backupCount=3)],
    )
    token = ensure_token(settings)
    print("\n  Private Video Transcriber backend")
    print(f"  Listening on   http://{settings.host}:{settings.port}  (this computer only)")
    print(f"  Whisper model  {settings.model}  (stored in {settings.models_dir})")
    print(f"  Transcripts    {settings.transcripts_dir}")
    print(f"  Access token   {token}")
    print("  Paste the token into the PVT popup: Configuration > Backend token.\n")
    app = create_app(settings)
    uvicorn.run(app, host=settings.host, port=settings.port, log_level="warning", access_log=False)


if __name__ == "__main__":
    main()
