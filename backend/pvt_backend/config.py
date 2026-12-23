"""Settings for the local backend. Values can be overridden with PVT_* environment variables."""

from __future__ import annotations

import os
import secrets
from dataclasses import dataclass, field
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[2]


@dataclass
class Settings:
    root: Path = PROJECT_ROOT
    host: str = "127.0.0.1"  # loopback only; run.py refuses anything else
    port: int = 8765  # must match the extension's host permission
    model: str = "small"  # tiny | base | small | medium | large-v3 | distil-large-v3 ...
    device: str = "auto"  # auto | cpu | cuda
    compute_type: str = "default"  # default | int8 | float16 | int8_float16 ...
    beam_size: int = 5
    diarization: str = "basic"  # basic | off
    vad: bool = False  # PVT_VAD=1: faster-whisper voice-activity filter
    chapters: str = "basic"  # basic | off | ollama:<model>  (Ollama must run locally)
    abandoned_hours: float = 24.0  # unstopped session with no activity -> finalised
    max_segment_bytes: int = 4 * 1024 * 1024
    max_transcription_attempts: int = 2
    extra: dict = field(default_factory=dict)

    @property
    def models_dir(self) -> Path:
        return self.root / "models"

    @property
    def temp_dir(self) -> Path:
        return self.root / "data" / "temporary_audio"

    @property
    def transcripts_dir(self) -> Path:
        return Path(r"C:\Users\jagadish\OneDrive\Documents\Transcripts")

    @property
    def logs_dir(self) -> Path:
        return self.root / "logs"

    @property
    def token_file(self) -> Path:
        return self.root / "data" / ".pvt_token"

    def ensure_dirs(self) -> None:
        for d in (self.models_dir, self.temp_dir, self.transcripts_dir, self.logs_dir):
            d.mkdir(parents=True, exist_ok=True)


def load_settings(root: Path | None = None) -> Settings:
    s = Settings(root=Path(root) if root else Path(os.environ.get("PVT_ROOT", PROJECT_ROOT)))
    s.port = int(os.environ.get("PVT_PORT", s.port))
    s.model = os.environ.get("PVT_MODEL", s.model)
    s.device = os.environ.get("PVT_DEVICE", s.device)
    s.compute_type = os.environ.get("PVT_COMPUTE_TYPE", s.compute_type)
    s.diarization = os.environ.get("PVT_DIARIZATION", s.diarization)
    s.chapters = os.environ.get("PVT_CHAPTERS", s.chapters)
    s.vad = os.environ.get("PVT_VAD", "0") in ("1", "true", "yes")
    s.abandoned_hours = float(os.environ.get("PVT_ABANDONED_HOURS", s.abandoned_hours))
    return s


def ensure_token(settings: Settings) -> str:
    """Returns the access token, creating it on first run (readable by this user only)."""
    path = settings.token_file
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists():
        token = path.read_text(encoding="utf-8").strip()
        if len(token) >= 24:
            return token
    token = secrets.token_urlsafe(24)
    path.write_text(token, encoding="utf-8")
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass
    return token
