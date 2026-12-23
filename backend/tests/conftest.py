import io
import sys
import uuid
import wave
from pathlib import Path

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from pvt_backend.config import Settings  # noqa: E402
from pvt_backend.transcriber import Piece, Transcription  # noqa: E402


class FakeTranscriber:
    """Deterministic stand-in for Whisper used by tests (records what it was asked)."""

    name = "fake-whisper"

    def __init__(self, texts=None, fail_times=0):
        self.calls = []
        self.texts = texts or {}
        self.fail_times = fail_times

    def status(self):
        return {"engine": "fake", "model": "fake", "state": "ready", "error": None, "device": "cpu"}

    def transcribe(self, wav_path, language, prompt):
        self.calls.append({"path": Path(wav_path).name, "language": language, "prompt": prompt, "existed": Path(wav_path).exists()})
        if self.fail_times > 0:
            self.fail_times -= 1
            raise RuntimeError("simulated failure")
        n = int(Path(wav_path).stem.split("_")[1])
        texts = self.texts.get(n, [f"Sentence one of part {n}.", f"Sentence two of part {n}."])
        with wave.open(str(wav_path)) as w:
            dur = w.getnframes() / 16000.0
        step = dur / max(1, len(texts))
        return Transcription("en", 0.99, [Piece(i * step, (i + 1) * step - 0.1, t) for i, t in enumerate(texts)])


def make_wav(seconds=2.0, freq=220.0, rate=16000, channels=1):
    t = np.arange(int(seconds * rate)) / rate
    x = (0.3 * np.sin(2 * np.pi * freq * t) * 32767).astype(np.int16)
    if channels == 2:
        x = np.repeat(x, 2)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(channels)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(x.tobytes())
    return buf.getvalue()


@pytest.fixture
def settings(tmp_path):
    s = Settings(root=tmp_path)
    s.ensure_dirs()
    return s


@pytest.fixture
def new_id():
    return lambda: str(uuid.uuid4())
