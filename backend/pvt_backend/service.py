"""Transcription pipeline: ordered queue -> Whisper -> commit text -> delete audio -> Markdown.

Order of operations for every segment (the safety contract):
    1. WAV received and fsync'ed            -> extension may delete its own copy
    2. Whisper transcribes it
    3. text (+ voice fingerprints) committed atomically to session.json
    4. only now the WAV is deleted
After Stop, once every expected segment is transcribed (or failed after retries):
    5. speakers + chapters computed, Markdown written atomically to data/transcripts/
    6. the session's temporary folder (and any remaining audio) is removed
A crash at any point is recovered on the next start: unprocessed WAVs are re-queued.
"""

from __future__ import annotations

import logging
import queue
import threading
import time
import wave
from pathlib import Path

import numpy as np

from . import diarization
from .config import Settings
from .markdown import render, transcript_filename
from .storage import SessionStore, StorageError, _fsync_write
from .transcriber import Transcriber

log = logging.getLogger("pvt.service")
PROMPT_CHARS = 200


def read_wav(path: Path) -> np.ndarray:
    with wave.open(str(path)) as w:
        return np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(np.float32) / 32768.0


class TranscriptionService:
    def __init__(self, settings: Settings, store: SessionStore, transcriber: Transcriber):
        self.settings = settings
        self.store = store
        self.transcriber = transcriber
        self.q: "queue.Queue[tuple[str, int] | None]" = queue.Queue()
        self.thread: threading.Thread | None = None
        self.busy = threading.Event()
        self._stop = threading.Event()
        self._finalize_lock = threading.Lock()

    # ---------------------------------------------------------------- control
    def start(self) -> None:
        self.recover()
        self.thread = threading.Thread(target=self._run, name="pvt-transcriber", daemon=True)
        self.thread.start()
        threading.Thread(target=self._sweeper, name="pvt-sweeper", daemon=True).start()

    def shutdown(self) -> None:
        self._stop.set()
        self.q.put(None)

    def enqueue(self, session_id: str, index: int) -> None:
        self.q.put((session_id, index))

    def wait_idle(self, timeout: float = 30.0) -> bool:
        """Test helper: waits until the queue is empty and nothing is running."""
        end = time.time() + timeout
        while time.time() < end:
            if self.q.unfinished_tasks == 0 and not self.busy.is_set():
                return True
            time.sleep(0.02)
        return False

    # ------------------------------------------------------------------ worker
    def _run(self) -> None:
        while not self._stop.is_set():
            item = self.q.get()
            try:
                if item is None:
                    return
                self.busy.set()
                self._process(*item)
            except Exception:  # noqa: BLE001 - keep the worker alive
                log.exception("unexpected worker error")
            finally:
                self.busy.clear()
                self.q.task_done()

    def _process(self, session_id: str, index: int) -> None:
        session = self.store.load(session_id)
        if session is None:
            return  # discarded meanwhile
        seg = session["segments"].get(str(index))
        if seg is None or seg["status"] != "received":
            return
        wav = self.store.wav_path(session_id, index)
        if not wav.exists():
            self._mark_failed(session_id, index, "Audio file missing.")
            return
        prompt = self._previous_text(session, index)
        language = session.get("language") if session.get("language") else (
            None if session.get("language_requested") in (None, "", "auto") else session["language_requested"]
        )
        try:
            result = self.transcriber.transcribe(wav, language, prompt)
        except Exception as exc:  # noqa: BLE001
            attempts = seg["attempts"] + 1
            log.warning("transcription failed (session=%s seg=%d attempt=%d): %s", session_id[:8], index, attempts, type(exc).__name__)
            if attempts >= self.settings.max_transcription_attempts:
                self._mark_failed(session_id, index, f"{type(exc).__name__}")
            else:
                self.store.update(session_id, lambda s: s["segments"][str(index)].__setitem__("attempts", attempts))
                time.sleep(1.0)
                self.enqueue(session_id, index)
            return

        audio = read_wav(wav) if self.settings.diarization != "off" else None
        pieces = []
        for p in result.pieces:
            piece = {"start": round(seg["start_time"] + p.start, 3), "end": round(seg["start_time"] + p.end, 3), "text": p.text}
            if audio is not None:
                emb = diarization.embed(audio, p.start, p.end)
                if emb is not None:
                    piece["embedding"] = emb
            pieces.append(piece)

        def commit(s: dict) -> None:
            item = s["segments"][str(index)]
            item.update(status="transcribed", pieces=pieces, attempts=item["attempts"] + 1, error=None)
            if not s.get("language") and result.language and (result.language_probability >= 0.6 or pieces):
                s["language"] = result.language  # detected once, then fixed for consistency
            if s["status"] == "recording" and s["stopped"]:
                s["status"] = "transcribing"

        try:
            self.store.update(session_id, commit)  # 3. text committed (atomic)
        except StorageError:
            return  # session discarded while transcribing
        self.store.delete_wav(session_id, index)  # 4. audio deleted only now
        log.info("segment transcribed (session=%s seg=%d pieces=%d)", session_id[:8], index, len(pieces))
        self.maybe_finalize(session_id)

    def _previous_text(self, session: dict, index: int) -> str | None:
        prev = session["segments"].get(str(index - 1))
        if not prev or prev["status"] != "transcribed" or not prev["pieces"]:
            return None
        return " ".join(p["text"] for p in prev["pieces"])[-PROMPT_CHARS:]

    def _mark_failed(self, session_id: str, index: int, reason: str) -> None:
        def f(s):
            s["segments"][str(index)].update(status="failed", error=reason)

        self.store.update(session_id, f)
        self.store.delete_wav(session_id, index)  # do not keep audio we cannot use
        self.maybe_finalize(session_id)

    # --------------------------------------------------------------- finalise
    def is_complete(self, session: dict) -> bool:
        if not session["stopped"]:
            return False
        expected = session["expected_segments"] or 0
        segs = session["segments"]
        have = [segs.get(str(i)) for i in range(1, expected + 1)]
        return all(x is not None and x["status"] in ("transcribed", "failed") for x in have)

    def maybe_finalize(self, session_id: str) -> None:
        with self._finalize_lock:  # API thread (stop) and worker may both get here
            session = self.store.load(session_id)
            if session is None or session["status"] in ("finalizing", "done") or not self.is_complete(session):
                return
            self.finalize(session_id)

    def finalize(self, session_id: str) -> Path | None:
        session = self.store.update(session_id, lambda s: s.__setitem__("status", "finalizing"))
        try:
            pieces = [p for k in sorted(session["segments"], key=int) for p in session["segments"][k]["pieces"]]
            speakers = diarization.assign_speakers(pieces) if self.settings.diarization != "off" else 1
            markdown = render(session, self.transcriber.name, self.settings.chapters, speakers)
            path = self._unique_path(transcript_filename(session))
            _fsync_write(path, markdown.encode("utf-8"))
        except Exception as exc:  # noqa: BLE001
            log.exception("finalize failed")
            self.store.update(session_id, lambda s: s.update(status="failed", error=f"Could not write transcript: {type(exc).__name__}"))
            return None
        transcribed = sum(1 for s in session["segments"].values() if s["status"] == "transcribed")
        failed = sum(1 for s in session["segments"].values() if s["status"] == "failed")
        self.store.record_finished(
            session_id,
            {
                "status": "done",
                "transcript_file": path.name,
                "transcript_path": str(path),
                "finished_at": time.time(),
                "segments": len(session["segments"]),
                "transcribed": transcribed,
                "failed": failed,
                "language": session.get("language"),
                "speakers": speakers,
            },
        )
        self.store.delete_session_dir(session_id)  # 6. all temporary data removed
        log.info("transcript written (session=%s file=%s)", session_id[:8], path.name)
        return path

    def _unique_path(self, name: str) -> Path:
        base = self.settings.transcripts_dir / name
        if not base.exists():
            return base
        stem, suffix = base.stem, base.suffix
        i = 2
        while (self.settings.transcripts_dir / f"{stem}_{i}{suffix}").exists():
            i += 1
        return self.settings.transcripts_dir / f"{stem}_{i}{suffix}"

    # ---------------------------------------------------------------- recovery
    def recover(self) -> None:
        """Re-queues audio that was received but not transcribed before a crash/restart."""
        for sid in self.store.list_active_ids():
            try:
                session = self.store.load(sid)
            except Exception:  # noqa: BLE001 - corrupt file: leave it for inspection
                log.warning("unreadable session %s", sid[:8])
                continue
            if session is None:
                continue
            if session["status"] == "finalizing":
                self.store.update(sid, lambda s: s.__setitem__("status", "transcribing"))
            for key in sorted(session["segments"], key=int):
                if session["segments"][key]["status"] == "received":
                    self.enqueue(sid, int(key))
            self.maybe_finalize(sid)

    def _sweeper(self) -> None:
        """Finalises sessions abandoned without Stop (e.g. browser crash) after a while."""
        while not self._stop.wait(600):
            self.sweep()

    def sweep(self, now: float | None = None) -> None:
        now = now or time.time()
        for sid in self.store.list_active_ids():
            session = self.store.load(sid)
            if not session:
                continue
            if session["stopped"]:
                # Stopped but some expected audio never arrived: give up on it after an hour.
                if not self.is_complete(session) and now - session["updated_at"] > 3600 and self.q.unfinished_tasks == 0:
                    def mark_missing(s):
                        for i in range(1, (s["expected_segments"] or 0) + 1):
                            s["segments"].setdefault(str(i), {"index": i, "start_time": (i - 1) * 60.0, "end_time": i * 60.0, "duration": 0.0,
                                                              "discontinuities": [], "status": "failed", "attempts": 0, "pieces": [], "error": "Audio never received."})
                    self.store.update(sid, mark_missing)
                    self.maybe_finalize(sid)
                continue
            if now - session["updated_at"] > self.settings.abandoned_hours * 3600:
                log.info("finalising abandoned session %s", sid[:8])
                self.stop(sid, expected=len(session["segments"]), captured_seconds=None, reason="abandoned")

    # ------------------------------------------------------------------- stop
    def stop(self, session_id: str, expected: int, captured_seconds: float | None, reason: str = "user") -> dict:
        def f(s):
            s["stopped"] = True
            s["expected_segments"] = max(int(expected), len(s["segments"]) if reason == "abandoned" else int(expected))
            if captured_seconds is not None:
                s["captured_seconds"] = float(captured_seconds)
            s["events"].append({"type": "stop", "reason": reason, "at": time.time()})
            if s["status"] == "recording":
                s["status"] = "transcribing"

        session = self.store.update(session_id, f)
        self.maybe_finalize(session_id)
        return session
