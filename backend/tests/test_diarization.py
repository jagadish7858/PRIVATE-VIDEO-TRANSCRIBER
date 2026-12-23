"""Speaker labelling on real synthesized voices (two different flite voices)."""
import shutil
import subprocess
import wave

import numpy as np
import pytest

from pvt_backend.diarization import assign_speakers, embed

pytestmark = pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg with flite needed to synthesize voices")
LINES = ["The cell membrane controls what enters the cell.", "Could you explain osmosis again please?", "Osmosis is the movement of water across a membrane.",
         "So it moves from low to high concentration?", "Exactly, toward the higher solute concentration.", "Thank you, that makes sense now.",
         "Next we will look at active transport.", "Does that need energy from the cell?"]


def synth(text, voice, tmp_path):
    out = tmp_path / f"{abs(hash((text, voice)))}.wav"
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", f"flite=text='{text}':voice={voice}", "-ar", "16000", "-ac", "1", str(out)], check=True)
    with wave.open(str(out)) as w:
        return np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(np.float32) / 32768


def pieces_for(voices, tmp_path):
    pieces = []
    for text, v in zip(LINES, voices):
        a = synth(text, v, tmp_path)
        pieces.append({"start": 0, "end": len(a) / 16000, "text": text, "embedding": embed(a, 0, len(a) / 16000), "voice": v})
    return pieces


def test_two_voices_are_separated(tmp_path):
    voices = ["slt", "rms"] * 4
    pieces = pieces_for(voices, tmp_path)
    assert assign_speakers(pieces) == 2
    first = {p["voice"]: p["speaker"] for p in pieces[:2]}
    assert all(p["speaker"] == first[p["voice"]] for p in pieces)


def test_single_voice_is_one_speaker(tmp_path):
    pieces = pieces_for(["slt"] * 8, tmp_path)
    assert assign_speakers(pieces) == 1
    assert {p["speaker"] for p in pieces} == {1}


def test_embed_rejects_silence_and_short_audio():
    assert embed(np.zeros(16000 * 2, dtype=np.float32), 0, 2) is None
    assert embed(np.random.randn(1000).astype(np.float32), 0, 0.05) is None


def test_too_few_pieces_gives_one_speaker(tmp_path):
    pieces = pieces_for(["slt", "rms", "slt", "rms", "slt"], tmp_path)
    assert assign_speakers(pieces) == 1
