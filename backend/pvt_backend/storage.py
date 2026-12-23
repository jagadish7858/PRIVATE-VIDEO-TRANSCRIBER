"""Session persistence and temporary audio handling.

Layout (all local):
    data/temporary_audio/<session_id>/session.json      session state + transcript pieces
    data/temporary_audio/<session_id>/segment_0001.wav  temporary audio, deleted after transcription
    data/transcripts/<date>_<title>.md                  final transcript (the only permanent output)
    data/transcripts/.pvt_sessions.json                 small index: session id -> transcript file

Safety rules implemented here:
    * every write is atomic (temp file + fsync + os.replace), so a crash never leaves a
      half-written session.json or WAV;
    * a WAV is acknowledged to the extension only after it is fsync'ed to disk;
    * a WAV is deleted only after its transcription has been committed to session.json.
"""

from __future__ import annotations

import io
import json
import os
import re
import shutil
import threading
import time
import uuid
import wave
from pathlib import Path
from typing import Any

from .config import Settings

SESSION_ID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")


class StorageError(Exception):
    def __init__(self, code: str, message: str, status: int = 400):
        super().__init__(message)
        self.code = code
        self.status = status


def _fsync_write(path: Path, data: bytes) -> None:
    tmp = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
    with open(tmp, "wb") as fh:
        fh.write(data)
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(tmp, path)


def validate_wav(data: bytes) -> dict:
    """Checks the segment is PCM 16-bit mono 16 kHz WAV and returns its properties."""
    if len(data) < 44 or data[:4] != b"RIFF" or data[8:12] != b"WAVE":
        raise StorageError("INVALID_AUDIO", "Not a WAV file.")
    try:
        with wave.open(io.BytesIO(data)) as w:
            props = {
                "channels": w.getnchannels(),
                "sample_width": w.getsampwidth(),
                "sample_rate": w.getframerate(),
                "frames": w.getnframes(),
            }
    except (wave.Error, EOFError) as exc:
        raise StorageError("INVALID_AUDIO", f"Unreadable WAV: {exc}") from exc
    if props["channels"] != 1 or props["sample_width"] != 2 or props["sample_rate"] != 16000:
        raise StorageError("INVALID_AUDIO", "Expected 16-bit mono 16 kHz PCM WAV.")
    if props["frames"] == 0:
        raise StorageError("INVALID_AUDIO", "Empty audio segment.")
    return props


class SessionStore:
    def __init__(self, settings: Settings):
        self.settings = settings
        self.lock = threading.RLock()
        settings.ensure_dirs()

    # ------------------------------------------------------------------ paths
    def session_dir(self, session_id: str) -> Path:
        if not SESSION_ID_RE.match(session_id or ""):
            raise StorageError("INVALID_SESSION_ID", "Invalid session id.")
        return self.settings.temp_dir / session_id

    def wav_path(self, session_id: str, index: int) -> Path:
        return self.session_dir(session_id) / f"segment_{index:04d}.wav"

    # --------------------------------------------------------------- sessions
    def create(self, session_id: str, title: str, domain: str, language: str, started_at: float | None) -> dict:
        with self.lock:
            existing = self.load(session_id)
            if existing:
                return existing
            done = self.index().get(session_id)
            if done:
                raise StorageError("SESSION_FINISHED", "This session is already finished.", 409)
            d = self.session_dir(session_id)
            d.mkdir(parents=True, exist_ok=True)
            now = time.time()
            session = {
                "id": session_id,
                "title": (title or "").strip()[:300] or "Untitled video",
                "domain": (domain or "")[:255],
                "language_requested": language or "auto",
                "language": None,
                "started_at": (started_at / 1000.0) if started_at else now,
                "created_at": now,
                "updated_at": now,
                "status": "recording",  # recording | transcribing | finalizing | done | failed
                "stopped": False,
                "expected_segments": None,
                "captured_seconds": None,
                "events": [],
                "segments": {},  # "1": {...}
                "transcript_file": None,
                "error": None,
            }
            self.save(session)
            return session

    def load(self, session_id: str) -> dict | None:
        path = self.session_dir(session_id) / "session.json"
        if not path.exists():
            return None
        with self.lock:
            return json.loads(path.read_text(encoding="utf-8"))

    def save(self, session: dict) -> None:
        with self.lock:
            session["updated_at"] = time.time()
            path = self.session_dir(session["id"]) / "session.json"
            _fsync_write(path, json.dumps(session, ensure_ascii=False).encode("utf-8"))

    def update(self, session_id: str, fn) -> dict:
        with self.lock:
            session = self.load(session_id)
            if session is None:
                raise StorageError("UNKNOWN_SESSION", "Unknown session.", 404)
            fn(session)
            self.save(session)
            return session

    def list_active_ids(self) -> list[str]:
        if not self.settings.temp_dir.exists():
            return []
        return sorted(p.name for p in self.settings.temp_dir.iterdir() if p.is_dir() and SESSION_ID_RE.match(p.name))

    # ------------------------------------------------------------------ audio
    def store_segment(self, session_id: str, index: int, data: bytes, meta: dict[str, Any]) -> tuple[bool, dict]:
        """Persists one segment. Returns (duplicate, session). Idempotent per index."""
        if len(data) > self.settings.max_segment_bytes:
            raise StorageError("AUDIO_TOO_LARGE", "Audio segment too large.", 413)
        props = validate_wav(data)
        with self.lock:
            session = self.load(session_id)
            if session is None:
                raise StorageError("UNKNOWN_SESSION", "Unknown session.", 404)
            if session["stopped"] and session["expected_segments"] is not None and index > session["expected_segments"]:
                raise StorageError("SESSION_STOPPED", "Session already stopped.", 409)
            key = str(index)
            if key in session["segments"]:
                return True, session  # already stored (retry after a lost response)
            _fsync_write(self.wav_path(session_id, index), data)
            session["segments"][key] = {
                "index": index,
                "start_time": float(meta.get("start_time", 0.0)),
                "end_time": float(meta.get("end_time", 0.0)),
                "duration": props["frames"] / 16000.0,
                "discontinuities": [float(x) for x in meta.get("discontinuities", [])][:100],
                "status": "received",  # received | transcribed | failed
                "attempts": 0,
                "pieces": [],
                "error": None,
            }
            self.save(session)
            return False, session

    def delete_wav(self, session_id: str, index: int) -> None:
        try:
            self.wav_path(session_id, index).unlink()
        except FileNotFoundError:
            pass

    def delete_session_dir(self, session_id: str) -> None:
        with self.lock:
            shutil.rmtree(self.session_dir(session_id), ignore_errors=True)

    def audio_files(self, session_id: str) -> list[Path]:
        d = self.session_dir(session_id)
        return sorted(d.glob("segment_*.wav")) if d.exists() else []

    # ----------------------------------------------------------------- index
    @property
    def index_path(self) -> Path:
        return self.settings.transcripts_dir / ".pvt_sessions.json"

    def index(self) -> dict:
        try:
            return json.loads(self.index_path.read_text(encoding="utf-8"))
        except (FileNotFoundError, json.JSONDecodeError):
            return {}

    def record_finished(self, session_id: str, record: dict) -> None:
        with self.lock:
            idx = self.index()
            idx[session_id] = record
            # keep the index small: last 500 sessions
            if len(idx) > 500:
                for k in sorted(idx, key=lambda k: idx[k].get("finished_at", 0))[: len(idx) - 500]:
                    idx.pop(k, None)
            _fsync_write(self.index_path, json.dumps(idx, ensure_ascii=False, indent=1).encode("utf-8"))

    def forget(self, session_id: str) -> None:
        with self.lock:
            idx = self.index()
            if idx.pop(session_id, None) is not None:
                _fsync_write(self.index_path, json.dumps(idx, ensure_ascii=False, indent=1).encode("utf-8"))
