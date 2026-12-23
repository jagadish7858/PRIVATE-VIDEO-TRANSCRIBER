"""Speech-to-text engines.

`FasterWhisperTranscriber` runs Whisper locally through faster-whisper (CTranslate2).
The model is downloaded once into the project's models/ folder on first use (a model
download, never an audio upload); after that it works fully offline.
"""

from __future__ import annotations

import logging
import re
import threading
import wave

import numpy as np
from dataclasses import dataclass, field
from pathlib import Path
from typing import Protocol

log = logging.getLogger("pvt.transcriber")


@dataclass
class Piece:
    start: float  # seconds, relative to the start of the segment
    end: float
    text: str


@dataclass
class Transcription:
    language: str | None
    language_probability: float
    pieces: list[Piece] = field(default_factory=list)


class Transcriber(Protocol):
    name: str

    def status(self) -> dict: ...

    def transcribe(self, wav_path: Path, language: str | None, prompt: str | None) -> Transcription: ...


class FasterWhisperTranscriber:
    def __init__(self, model: str, models_dir: Path, device: str = "cpu", compute_type: str = "int8", beam_size: int = 5, vad: bool = False):
        self.model_name = model
        self.models_dir = Path(models_dir)
        self.device = "cpu"
        self.compute_type = "int8"
        self.beam_size = beam_size
        self.vad = vad
        self.name = f"faster-whisper {model}"
        self._model = None
        self._state = "not_loaded"  # not_loaded | loading | ready | error
        self._error: str | None = None
        self._lock = threading.Lock()

    def status(self) -> dict:
        return {"engine": "faster-whisper", "model": self.model_name, "state": self._state, "error": self._error, "device": self.device}

    def load(self) -> None:
        with self._lock:
            if self._model is not None:
                return
            self._state = "loading"
            try:
                from faster_whisper import WhisperModel  # imported lazily: heavy

                self._model = WhisperModel(
                    self.model_name,
                    device=self.device,
                    compute_type=self.compute_type,
                    download_root=str(self.models_dir),
                )
                self._state = "ready"
                self._error = None
                log.info("model loaded: %s (device=%s)", self.model_name, self.device)
            except Exception as exc:  # noqa: BLE001 - reported via /health
                self._state = "error"
                self._error = f"{type(exc).__name__}: {exc}"[:300]
                log.error("model load failed: %s", self._error)
                raise

    def transcribe(self, wav_path: Path, language: str | None, prompt: str | None) -> Transcription:
        self.load()
        # Decode the WAV ourselves (validated PCM16 mono 16 kHz) instead of letting
        # faster-whisper call PyAV: avoids a version clash between faster-whisper
        # and newer PyAV releases ("unexpected keyword argument metadata_errors").
        with wave.open(str(wav_path), "rb") as w:
            if w.getsampwidth() != 2 or w.getnchannels() != 1 or w.getframerate() != 16000:
                raise ValueError("expected PCM16 mono 16 kHz WAV")
            audio = np.frombuffer(w.readframes(w.getnframes()), dtype="<i2").astype(np.float32) / 32768.0
        segments, info = self._model.transcribe(
            audio,
            language=language,
            initial_prompt=prompt or None,
            beam_size=self.beam_size,
            # VAD off by default: in tests, faster-whisper's VAD merged a whole minute of
            # speech into one chunk, which produced a repetition loop and one 60 s
            # timestamp. Whisper's own no-speech detection handles silence. PVT_VAD=1
            # turns it back on (with chunks capped at 25 s).
            vad_filter=self.vad,
            vad_parameters={"min_silence_duration_ms": 500, "max_speech_duration_s": 25} if self.vad else None,
            # False: Whisper otherwise tends to loop ("X. X. X. ...") on a word cut at
            # the 60 s boundary. Continuity across segments comes from initial_prompt.
            condition_on_previous_text=False,
        )
        pieces = [Piece(float(s.start), float(s.end), s.text.strip()) for s in segments if s.text.strip()]
        return Transcription(info.language, float(info.language_probability), collapse_repeats(pieces))


def collapse_repeats(pieces: list[Piece]) -> list[Piece]:
    """Removes Whisper's repetition loops: a sentence immediately repeated verbatim
    is merged into the previous piece (its time span is extended). Real speech
    rarely repeats a whole sentence word for word back to back."""
    out: list[Piece] = []
    norm = lambda t: " ".join(t.lower().split()).strip(" .,!?")  # noqa: E731
    pieces = [Piece(p.start, p.end, _collapse_sentences(p.text)) for p in pieces]
    for p in pieces:
        if out and norm(p.text) and norm(p.text) == norm(out[-1].text):
            out[-1] = Piece(out[-1].start, max(out[-1].end, p.end), out[-1].text)
            continue
        out.append(p)
    return out


def _collapse_sentences(text: str) -> str:
    """Within one piece, removes Whisper's repetition loops: a run of 1-4 clauses
    that repeats the run immediately before it ("A. A." or "A, B, A, B") is kept
    once. Only runs of at least 3 words count, so short natural repeats stay."""
    parts = [p for p in re.split(r"(?<=[.!?,;])\s+", text.strip()) if p]
    norm = lambda t: " ".join(t.lower().split()).strip(" .,!?;")  # noqa: E731
    out: list[str] = []
    for part in parts:
        out.append(part)
        changed = True
        while changed:
            changed = False
            for k in range(1, 5):
                if len(out) >= 2 * k:
                    a, b = out[-2 * k : -k], out[-k:]
                    if [norm(x) for x in a] == [norm(x) for x in b] and sum(len(norm(x).split()) for x in b) >= 3:
                        del out[-k:]
                        changed = True
                        break
    return " ".join(out)
