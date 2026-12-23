"""FastAPI application: the local HTTP API used by the extension.

Security:
    * bound to 127.0.0.1 only (see run.py);
    * every endpoint except /health requires the X-PVT-Token header (token created on first
      run in data/.pvt_token and pasted once into the extension);
    * requests carrying an Origin header that is not a chrome-extension:// origin are refused,
      so ordinary web pages cannot drive the backend;
    * no CORS headers are sent: browsers never expose responses to web pages;
    * logs contain ids, counts and error types only, never transcript text or audio.
"""

from __future__ import annotations

import hmac
import json
import logging
import threading
from contextlib import asynccontextmanager

from fastapi import Depends, FastAPI, File, Form, Header, HTTPException, Request, UploadFile
from fastapi.responses import JSONResponse, PlainTextResponse
from pydantic import BaseModel, Field

from . import __version__
from .config import Settings, ensure_token
from .service import TranscriptionService
from .storage import SESSION_ID_RE, SessionStore, StorageError
from .transcriber import FasterWhisperTranscriber, Transcriber

log = logging.getLogger("pvt.api")


class StartBody(BaseModel):
    session_id: str
    title: str = ""
    domain: str = ""
    language: str = "auto"
    started_at: float | None = None  # ms since epoch


class StopBody(BaseModel):
    expected_segments: int = Field(ge=0, le=100000)
    captured_seconds: float | None = Field(default=None, ge=0)


def create_app(settings: Settings, transcriber: Transcriber | None = None, preload_model: bool = True) -> FastAPI:
    settings.ensure_dirs()
    token = ensure_token(settings)
    store = SessionStore(settings)
    engine = transcriber or FasterWhisperTranscriber(
        settings.model, settings.models_dir, settings.device, settings.compute_type, settings.beam_size, settings.vad
    )
    service = TranscriptionService(settings, store, engine)

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        service.start()
        if preload_model and hasattr(engine, "load"):
            # Load (and on first run download) the model in the background; /health reports progress.
            threading.Thread(target=lambda: _safe(engine.load), name="pvt-model-load", daemon=True).start()
        yield
        service.shutdown()

    app = FastAPI(title="Private Video Transcriber backend", version=__version__, lifespan=lifespan, docs_url=None, redoc_url=None)
    app.state.settings, app.state.store, app.state.service, app.state.token = settings, store, service, token

    @app.middleware("http")
    async def origin_guard(request: Request, call_next):
        origin = request.headers.get("origin")
        if origin and not origin.startswith("chrome-extension://"):
            return JSONResponse({"error": {"code": "FORBIDDEN_ORIGIN", "message": "Origin not allowed."}}, status_code=403)
        return await call_next(request)

    @app.exception_handler(StorageError)
    async def storage_error(_request: Request, exc: StorageError):
        return JSONResponse({"error": {"code": exc.code, "message": str(exc)}}, status_code=exc.status)

    def authorized(x_pvt_token: str | None) -> bool:
        return bool(x_pvt_token) and hmac.compare_digest(x_pvt_token, token)

    def require_token(x_pvt_token: str | None = Header(default=None)) -> None:
        if not authorized(x_pvt_token):
            raise HTTPException(status_code=401, detail={"code": "UNAUTHORIZED", "message": "Missing or wrong access token."})

    def check_id(session_id: str) -> str:
        if not SESSION_ID_RE.match(session_id):
            raise HTTPException(status_code=400, detail={"code": "INVALID_SESSION_ID", "message": "Invalid session id."})
        return session_id

    # ----------------------------------------------------------------- routes
    @app.get("/health")
    def health(x_pvt_token: str | None = Header(default=None)):
        ok = authorized(x_pvt_token)
        body = {"status": "ok", "version": __version__, "authorized": ok, "model": engine.status()}
        if ok:
            body["transcripts_dir"] = str(settings.transcripts_dir)
            body["queue"] = service.q.unfinished_tasks
        return body

    @app.post("/session/start", status_code=201, dependencies=[Depends(require_token)])
    def start(body: StartBody):
        check_id(body.session_id)
        s = store.create(body.session_id, body.title, body.domain, body.language, body.started_at)
        log.info("session started %s", body.session_id[:8])
        return {"id": s["id"], "status": s["status"]}

    @app.post("/session/{session_id}/audio", dependencies=[Depends(require_token)])
    async def audio(
        session_id: str,
        file: UploadFile = File(...),
        segment_index: int = Form(..., ge=1, le=100000),
        start_time: float = Form(..., ge=0),
        end_time: float = Form(..., ge=0),
        discontinuities: str = Form("[]"),
    ):
        check_id(session_id)
        data = await file.read(settings.max_segment_bytes + 1)
        try:
            disc = json.loads(discontinuities)
            if not isinstance(disc, list):
                disc = []
        except json.JSONDecodeError:
            disc = []
        duplicate, _ = store.store_segment(
            session_id, segment_index, data, {"start_time": start_time, "end_time": end_time, "discontinuities": disc}
        )
        if not duplicate:
            service.enqueue(session_id, segment_index)
        # Reaching here means the WAV is safely on disk: the extension may delete its copy.
        return {"stored": True, "duplicate": duplicate, "segment_index": segment_index}

    @app.get("/session/{session_id}/status", dependencies=[Depends(require_token)])
    def status(session_id: str):
        check_id(session_id)
        s = store.load(session_id)
        if s is None:
            done = store.index().get(session_id)
            if done:
                return {"id": session_id, **done}
            raise HTTPException(status_code=404, detail={"code": "UNKNOWN_SESSION", "message": "Unknown session."})
        segs = s["segments"].values()
        transcribed = [x for x in segs if x["status"] == "transcribed"]
        last_text = ""
        for x in sorted(transcribed, key=lambda x: x["index"], reverse=True):
            if x["pieces"]:
                last_text = x["pieces"][-1]["text"]
                break
        return {
            "id": session_id,
            "status": s["status"],
            "received": len(s["segments"]),
            "transcribed": len(transcribed),
            "failed": sum(1 for x in segs if x["status"] == "failed"),
            "expected": s["expected_segments"],
            "language": s.get("language"),
            "preview": last_text[-160:],
            "error": s.get("error"),
        }

    @app.post("/session/{session_id}/pause", dependencies=[Depends(require_token)])
    def pause(session_id: str):
        check_id(session_id)
        store.update(session_id, lambda s: s["events"].append({"type": "pause"}))
        return {"ok": True}

    @app.post("/session/{session_id}/resume", dependencies=[Depends(require_token)])
    def resume(session_id: str):
        check_id(session_id)
        store.update(session_id, lambda s: s["events"].append({"type": "resume"}))
        return {"ok": True}

    @app.post("/session/{session_id}/stop", dependencies=[Depends(require_token)])
    def stop(session_id: str, body: StopBody):
        check_id(session_id)
        if store.load(session_id) is None and session_id in store.index():
            return {"id": session_id, "status": "done"}
        s = service.stop(session_id, body.expected_segments, body.captured_seconds)
        log.info("session stopped %s expected=%d", session_id[:8], body.expected_segments)
        return {"id": session_id, "status": s["status"]}

    @app.get("/session/{session_id}/export", dependencies=[Depends(require_token)])
    def export(session_id: str):
        check_id(session_id)
        done = store.index().get(session_id)
        if not done:
            raise HTTPException(status_code=409, detail={"code": "NOT_READY", "message": "Transcript not finished yet."})
        path = settings.transcripts_dir / done["transcript_file"]
        if not path.exists():
            raise HTTPException(status_code=410, detail={"code": "GONE", "message": "Transcript file was moved or deleted."})
        return PlainTextResponse(path.read_text(encoding="utf-8"), media_type="text/markdown; charset=utf-8")

    @app.delete("/session/{session_id}", dependencies=[Depends(require_token)])
    def discard(session_id: str):
        """Cancels a session and deletes its temporary audio and partial text."""
        check_id(session_id)
        store.delete_session_dir(session_id)
        log.info("session discarded %s", session_id[:8])
        return {"ok": True}

    return app


def _safe(fn):
    try:
        fn()
    except Exception:  # noqa: BLE001 - surfaced through /health
        pass
