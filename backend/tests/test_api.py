"""API + pipeline tests with a fake Whisper engine (real HTTP layer, real disk I/O)."""
import json
import time

import pytest
from fastapi.testclient import TestClient

from conftest import FakeTranscriber, make_wav
from pvt_backend.app import create_app
from pvt_backend.config import ensure_token


@pytest.fixture
def ctx(settings):
    fake = FakeTranscriber()
    app = create_app(settings, transcriber=fake, preload_model=False)
    with TestClient(app) as client:
        token = ensure_token(settings)
        client.headers["X-PVT-Token"] = token
        yield client, fake, settings, app


def upload(client, sid, index, seconds=2.0, start=None, **extra):
    start = (index - 1) * 60.0 if start is None else start
    return client.post(
        f"/session/{sid}/audio",
        files={"file": (f"segment_{index:04d}.wav", make_wav(seconds), "audio/wav")},
        data={"segment_index": index, "start_time": start, "end_time": start + seconds, **extra},
    )


def wait_done(client, sid, timeout=20):
    end = time.time() + timeout
    while time.time() < end:
        r = client.get(f"/session/{sid}/status").json()
        if r.get("status") in ("done", "failed"):
            return r
        time.sleep(0.05)
    raise AssertionError("not finished")


def test_health_reports_authorization_and_hides_paths_without_token(ctx):
    client, *_ = ctx
    r = client.get("/health", headers={"X-PVT-Token": "wrong"})
    assert r.status_code == 200 and r.json()["authorized"] is False and "transcripts_dir" not in r.json()
    assert client.get("/health").json()["authorized"] is True


def test_token_required_everywhere(ctx, new_id):
    client, *_ = ctx
    sid = new_id()
    for method, path in [("post", "/session/start"), ("get", f"/session/{sid}/status"), ("post", f"/session/{sid}/stop"), ("delete", f"/session/{sid}")]:
        r = getattr(client, method)(path, headers={"X-PVT-Token": ""})
        assert r.status_code == 401, path


def test_web_page_origins_are_refused(ctx, new_id):
    client, *_ = ctx
    r = client.post("/session/start", json={"session_id": new_id()}, headers={"Origin": "https://evil.example"})
    assert r.status_code == 403
    r = client.post("/session/start", json={"session_id": new_id()}, headers={"Origin": "chrome-extension://abc"})
    assert r.status_code == 201


def test_invalid_session_id_rejected(ctx):
    client, *_ = ctx
    assert client.post("/session/start", json={"session_id": "../../etc"}).status_code == 400
    assert client.get("/session/..%2F..%2Fx/status").status_code in (400, 404)


def test_full_flow_transcribes_deletes_audio_and_writes_markdown(ctx, new_id):
    client, fake, settings, app = ctx
    sid = new_id()
    assert client.post("/session/start", json={"session_id": sid, "title": "Lecture 4: Cell Biology", "domain": "learn.example.com"}).status_code == 201
    for i in (1, 2, 3):
        r = upload(client, sid, i, seconds=2.0 if i < 3 else 1.0)
        assert r.status_code == 200 and r.json() == {"stored": True, "duplicate": False, "segment_index": i}
    app.state.service.wait_idle()
    tmp = settings.temp_dir / sid
    assert not list(tmp.glob("*.wav")), "audio deleted right after each transcription"
    assert all(c["existed"] for c in fake.calls)
    st = client.get(f"/session/{sid}/status").json()
    assert st["status"] == "recording" and st["transcribed"] == 3 and st["preview"]
    r = client.post(f"/session/{sid}/stop", json={"expected_segments": 3, "captured_seconds": 125.0})
    assert r.status_code == 200
    done = wait_done(client, sid)
    assert done["status"] == "done" and done["transcribed"] == 3 and done["failed"] == 0
    assert not tmp.exists(), "temporary folder removed after the transcript was written"
    md = (settings.transcripts_dir / done["transcript_file"]).read_text(encoding="utf-8")
    assert "# Lecture 4: Cell Biology" in md and "learn.example.com" in md
    assert '<a id="t-00-01-00"></a>**[[00:01:00]](#t-00-01-00)**' in md and "[[00:02:00]]" in md
    assert "Sentence one of part 2." in md
    assert md.index("part 1") < md.index("part 2") < md.index("part 3")
    assert client.get(f"/session/{sid}/export").text == md
    assert done["transcript_file"].endswith("_Lecture-4-Cell-Biology.md")


def test_ordering_and_context_prompt(ctx, new_id):
    client, fake, settings, app = ctx
    sid = new_id()
    client.post("/session/start", json={"session_id": sid})
    for i in (1, 2):
        upload(client, sid, i)
    app.state.service.wait_idle()
    assert [c["path"] for c in fake.calls] == ["segment_0001.wav", "segment_0002.wav"]
    assert fake.calls[0]["prompt"] is None and "part 1" in fake.calls[1]["prompt"]
    assert fake.calls[1]["language"] == "en", "language detected on the first segment is reused"


def test_duplicate_upload_is_idempotent(ctx, new_id):
    client, fake, settings, app = ctx
    sid = new_id()
    client.post("/session/start", json={"session_id": sid})
    assert upload(client, sid, 1).json()["duplicate"] is False
    assert upload(client, sid, 1).json()["duplicate"] is True
    app.state.service.wait_idle()
    assert len(fake.calls) == 1


@pytest.mark.parametrize("bad", [b"not a wav", "stereo", "44k"])
def test_invalid_audio_rejected(ctx, new_id, bad):
    client, *_ = ctx
    sid = new_id()
    client.post("/session/start", json={"session_id": sid})
    data = bad if isinstance(bad, bytes) else make_wav(1.0, channels=2) if bad == "stereo" else make_wav(1.0, rate=44100)
    r = client.post(f"/session/{sid}/audio", files={"file": ("x.wav", data)}, data={"segment_index": 1, "start_time": 0, "end_time": 1})
    assert r.status_code == 400 and r.json()["error"]["code"] == "INVALID_AUDIO"


def test_upload_to_unknown_session_404(ctx, new_id):
    client, *_ = ctx
    assert upload(client, new_id(), 1).status_code == 404


def test_retry_then_success(settings, new_id):
    fake = FakeTranscriber(fail_times=1)
    app = create_app(settings, transcriber=fake, preload_model=False)
    with TestClient(app, headers={"X-PVT-Token": ensure_token(settings)}) as client:
        sid = new_id()
        client.post("/session/start", json={"session_id": sid})
        upload(client, sid, 1)
        time.sleep(1.5)
        app.state.service.wait_idle()
        client.post(f"/session/{sid}/stop", json={"expected_segments": 1})
        assert wait_done(client, sid)["transcribed"] == 1


def test_permanent_failure_marks_gap_deletes_audio_and_still_writes_transcript(settings, new_id):
    fake = FakeTranscriber(fail_times=99)
    settings.max_transcription_attempts = 2
    app = create_app(settings, transcriber=fake, preload_model=False)
    with TestClient(app, headers={"X-PVT-Token": ensure_token(settings)}) as client:
        sid = new_id()
        client.post("/session/start", json={"session_id": sid})
        upload(client, sid, 1)
        client.post(f"/session/{sid}/stop", json={"expected_segments": 1})
        done = wait_done(client, sid)
        assert done["failed"] == 1
        md = (settings.transcripts_dir / done["transcript_file"]).read_text()
        assert "Transcription unavailable for 00:00:00" in md
        assert not (settings.temp_dir / sid).exists()


def test_discard_deletes_everything(ctx, new_id):
    client, fake, settings, app = ctx
    sid = new_id()
    client.post("/session/start", json={"session_id": sid})
    upload(client, sid, 1)
    assert client.delete(f"/session/{sid}").json() == {"ok": True}
    assert not (settings.temp_dir / sid).exists()
    assert client.get(f"/session/{sid}/status").status_code == 404


def test_crash_recovery_requeues_untranscribed_audio(settings, new_id):
    sid = new_id()
    # 1st process: audio arrives but the transcriber never runs (simulated crash)
    blocked = FakeTranscriber()
    app1 = create_app(settings, transcriber=blocked, preload_model=False)
    app1.state.service.start = lambda: None  # worker not started -> nothing transcribed
    with TestClient(app1, headers={"X-PVT-Token": ensure_token(settings)}) as c1:
        c1.post("/session/start", json={"session_id": sid})
        upload(c1, sid, 1)
        upload(c1, sid, 2)
        c1.post(f"/session/{sid}/stop", json={"expected_segments": 2})
    assert len(list((settings.temp_dir / sid).glob("*.wav"))) == 2
    # 2nd process: recovery picks the audio up, finishes and cleans up
    fake = FakeTranscriber()
    app2 = create_app(settings, transcriber=fake, preload_model=False)
    with TestClient(app2, headers={"X-PVT-Token": ensure_token(settings)}) as c2:
        done = wait_done(c2, sid)
        assert done["transcribed"] == 2 and [c["path"] for c in fake.calls] == ["segment_0001.wav", "segment_0002.wav"]
        assert not (settings.temp_dir / sid).exists()


def test_abandoned_session_is_finalised_by_sweep(ctx, new_id):
    client, fake, settings, app = ctx
    sid = new_id()
    client.post("/session/start", json={"session_id": sid})
    upload(client, sid, 1)
    app.state.service.wait_idle()
    app.state.service.sweep(now=time.time() + settings.abandoned_hours * 3600 + 10)
    assert wait_done(client, sid)["status"] == "done"


def test_stop_is_idempotent_after_done(ctx, new_id):
    client, fake, settings, app = ctx
    sid = new_id()
    client.post("/session/start", json={"session_id": sid})
    upload(client, sid, 1)
    client.post(f"/session/{sid}/stop", json={"expected_segments": 1})
    wait_done(client, sid)
    assert client.post(f"/session/{sid}/stop", json={"expected_segments": 1}).json()["status"] == "done"


def test_token_file_created_once(settings):
    a = ensure_token(settings)
    assert a == ensure_token(settings) and len(a) >= 24
