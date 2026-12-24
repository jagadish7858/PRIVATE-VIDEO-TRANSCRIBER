<<<<<<< HEAD
# Private Video Transcriber (PVT)

A personal study tool. It listens to the audio of a video playing in a Chrome tab,
transcribes it **on your own computer** with Whisper, and saves a readable **Markdown
transcript**. The transcript is the only thing that is kept. The audio is temporary and is
deleted as soon as it has been transcribed.

> **Current status: Phase 3. End-to-end local transcription.**
> Click **Start Transcription** on a video tab, watch as usual, and click **Stop & Save**.
> A few seconds to minutes later (depending on length and your CPU), a `.md` file appears in
> `data/transcripts/`. Nothing leaves your computer.

---

## 1. Quick start

**One-time setup**

1. Install Python 3.10 or newer.
2. Start the backend:
   - **Windows:** double-click `backend\start-backend.bat`.
   - **macOS/Linux:** `backend/start-backend.sh`.

   The first run creates `backend/.venv`, installs the packages, downloads the Whisper model
   (`small`, about 460 MB) into `models/`, and prints an **access token**. The download is
   the only time the backend contacts the internet, and it fetches the model only. No audio
   is uploaded.
3. Load the extension: open `chrome://extensions`, turn on **Developer mode**, click **Load
   unpacked**, and choose the `extension/` folder. If PVT is already loaded, press its
   reload icon.
4. Open the PVT popup, expand **Configuration**, paste the token into **Backend token**, and
   click **Save**. The Backend row should show **Connected · small**.

**Every time**

1. Start the backend (step 2 above) and leave its window open.
2. Play the video. Click the PVT toolbar icon **on that tab**, then **Start Transcription**.
   You keep hearing the video normally.
3. Use **Pause** / **Resume** as you need. Paused time is left out of the transcript.
4. Click **Stop & Save**. The popup shows *Transcribing · x of y*, then *Saved · file name*.
   **Copy file path** copies where the transcript was saved.

You can close the popup at any time. Capture and transcription keep running.

## 2. What you get: the transcript

Saved as `data/transcripts/YYYY-MM-DD_HHMM_<video title>.md`. Titles in Tamil, Hindi and
other languages are kept in the file name.

```markdown
---
title: "Lecture 4: Thermodynamics"
source: "www.example.edu"
recorded: "2026-12-16T21:09:00+05:30"
duration: "00:42:10"
language: "en"
transcription: "faster-whisper small (local)"
speakers: "2"
---

# Lecture 4: Thermodynamics
- **Source:** www.example.edu · **Duration:** 00:42:10 · …

## Contents
1. [Heat engines and efficiency](#ch-1) — 00:00:00
2. [Entropy](#ch-2) — 00:14:00

## 1. Heat engines and efficiency

**[[00:00:00]](#t-00-00-00)**

**Speaker 1:** Today we look at …

**[[00:01:00]](#t-00-01-00)**
…
```

- **1-minute timestamps.** One marker per minute of captured audio. Each is a link to itself,
  so you can share or bookmark a moment (`file.md#t-00-14-00`).
- **Chapters.** Chosen automatically where the topic changes, at least 3 minutes apart, and
  named from their key words. If you run [Ollama](https://ollama.com) locally, set
  `PVT_CHAPTERS=ollama:<model>` for better titles. It is only ever called on `127.0.0.1`.
- **Speaker labels.** Added only when the audio clearly has more than one voice (see the
  limitations).
- **Readable paragraphs.** Split on speaker changes, pauses longer than 2 s, and about 600
  characters at a sentence end.
- **Metadata.** Title, website (hostname only, never the full URL), date, duration,
  language and model.
- Minutes with no speech show *(no speech)*. A minute that could not be transcribed shows
  *[Transcription unavailable for …]* rather than disappearing silently.

## 3. Architecture

```
 Chrome extension (extension/)                                     Local backend (backend/, 127.0.0.1:8765)
 ─────────────────────────────                                     ───────────────────────────────────────
 popup ──► service worker: checks /health, opens /session/start
           tabCapture stream id ──► offscreen document
                                     tab audio ──► speakers (you keep hearing it)
                                               └─► AudioWorklet: mono, 16 kHz
                                                   60 s WAV segments
                                                   IndexedDB OUTBOX ──upload──► POST /session/{id}/audio
                                                   (deleted once the            WAV fsync'ed to data/temporary_audio/
                                                    backend has it)               │ queue
                                                                                faster-whisper (models/)
 Stop ──► service worker: uploads anything left, POST /stop                     text committed to session.json
          popup polls /status every 3 s                                         → WAV deleted
                                                                                all minutes done →
                                                                                  speaker labels, chapters,
                                                                                  Markdown → data/transcripts/
                                                                                  → temporary folder deleted
```

The Phase 2 capture engine (stream id, AudioWorklet resampler, sample-exact 60 s WAV
segments, pause/resume, error handling) is reused unchanged. Phase 3 added these pieces:

| File | Role |
|---|---|
| `extension/backend-client.js` | The extension's only network code. Requests go to `http://127.0.0.1:8765` with the token and without cookies. |
| `extension/uploader.js` | Uploads segments in order, one at a time, and deletes each from IndexedDB only after the backend replies `stored: true`. It retries with back-off (2 s … 30 s). |
| `backend/pvt_backend/app.py` | FastAPI routes, token check, Origin guard (only `chrome-extension://` pages or no Origin). |
| `backend/pvt_backend/storage.py` | Atomic (`fsync` + rename) writes, idempotent segment storage, deletion. |
| `backend/pvt_backend/service.py` | Transcription queue, retries, crash recovery, finalisation, abandoned-session sweeper. |
| `backend/pvt_backend/transcriber.py` | faster-whisper. The previous minute's text is the prompt; language is detected once and then fixed. |
| `backend/pvt_backend/diarization.py` | Basic speaker labels from voice features (k-means and silhouette). |
| `backend/pvt_backend/chapters.py` | Topic-shift chapters (TF-IDF, TextTiling-style); optional local Ollama titles. |
| `backend/pvt_backend/markdown.py` | Writes the Markdown described above. |

The Phase 2 **Recordings** page (play/save/discard audio) has been **removed**: there is no
audio-management UI.

### Backend API (127.0.0.1 only, header `X-PVT-Token`)

| Method | Path | Purpose |
|---|---|---|
| GET | `/health` | Up, model state; `authorized` tells the popup whether the token is right |
| POST | `/session/start` | `{ session_id, title, domain, language, started_at }` |
| POST | `/session/{id}/audio` | One WAV segment + `segment_index`, `start_time`, `end_time`, `discontinuities` (idempotent) |
| POST | `/session/{id}/pause` · `/resume` | Recorded as events |
| POST | `/session/{id}/stop` | `{ expected_segments, captured_seconds }` (idempotent) |
| GET | `/session/{id}/status` | received / transcribed / failed / expected, or the finished file |
| GET | `/session/{id}/export` | The Markdown text |
| DELETE | `/session/{id}` | Cancel: deletes temporary audio and partial text |

## 4. Where audio lives, and when it is deleted

Audio is never stored permanently. Each 60 s segment moves through these steps:

1. **Extension outbox (IndexedDB).** The segment is written here first so a crash or a
   backend hiccup cannot lose it.
2. **Upload.** As soon as the backend has written the WAV to disk and `fsync`ed it, it
   replies `stored: true`, and **the extension deletes its copy**.
3. **Backend temporary folder** `data/temporary_audio/<session>/segment_000N.wav`. It is
   transcribed. The text is committed to `session.json` (fsync), and then **the WAV is
   deleted**.
4. When every minute is done, the Markdown file is written and **the whole temporary
   session folder is deleted**.

So at any moment, at most a few minutes of audio exist, and only until their text is safe.

| Situation | What happens |
|---|---|
| Backend not running when you click Start | Start is refused (`BACKEND_UNAVAILABLE`). Nothing is captured that could not be transcribed. |
| Wrong or missing token | Start is refused (`BACKEND_UNAUTHORIZED`). Paste the token under Configuration. |
| Backend stops during capture | Capture continues. Segments wait in the outbox. The popup shows *Backend not running · audio kept here until sent*. When the backend is back, the popup (while open), **Retry upload**, or the next browser start sends them. |
| Backend crashes or the PC restarts while transcribing | On restart the backend re-queues every minute that has audio but no text, then finishes. |
| Browser crashes while capturing | Finished minutes are already uploaded or in the outbox; on next start they are handed over and transcribed. The open, unfinished minute (held in memory) is lost. |
| Video tab closed during capture | The captured part is still transcribed. |
| A minute fails to transcribe twice | Its audio is deleted anyway and the transcript marks the gap. Audio is never kept indefinitely. |
| Session abandoned (e.g. backend wiped, never stopped) | After 24 h the sweeper writes whatever text exists and deletes the audio. |
| **Discard** (popup, while waiting or transcribing) | Deletes the audio in the outbox and in the backend; no transcript. A finished transcript is never deleted by PVT. |

## 5. Permissions and security

| Permission | Why |
|---|---|
| `activeTab` | Clicking the toolbar icon on the video tab authorises capture of that tab only. |
| `tabCapture` | Stream id for the selected tab, requested only on **Start**. |
| `offscreen` | Holds the MediaStream, AudioContext and AudioWorklet. |
| `storage` | Session state (`chrome.storage.session`, memory only) and the backend token (`chrome.storage.local`, this device only). |
| host `http://127.0.0.1:8765/*` | **New and the only host.** Lets the extension talk to its own backend on this computer. |

`downloads` is **not** needed: the backend writes the file directly. CSP is
`connect-src 'self' http://127.0.0.1:8765`, so the extension cannot reach any other address.

The backend:
- Listens on **127.0.0.1 only**. `run.py` refuses any non-loopback address.
- Requires the token on every call except `/health`, and compares it in constant time.
- Refuses requests from web pages (Origin guard), so a website you visit cannot use it.
- Validates every WAV (PCM16 mono 16 kHz), size limits, and UUID session ids.
- Logs events, codes and counts only. It never logs audio, transcript text, titles or the
  token. Logs are in `logs/backend.log`, rotated.

PVT does not use cloud APIs, does not upload audio, does not read cookies or passwords, does
not interact with the website, and does not bypass DRM.

## 6. Settings (environment variables for the backend)

| Variable | Default | Meaning |
|---|---|---|
| `PVT_MODEL` | `small` | Whisper model: `tiny`, `base`, `small`, `medium`, `large-v3` … (bigger = better and slower) |
| `PVT_DEVICE` | `auto` | `cpu` or `cuda` |
| `PVT_COMPUTE_TYPE` | `default` | e.g. `int8` for faster CPU |
| `PVT_DIARIZATION` | `basic` | `off` to never add speaker labels |
| `PVT_CHAPTERS` | `basic` | `off`, or `ollama:<model>` (local Ollama) |
| `PVT_VAD` | `0` | `1` turns on faster-whisper's voice-activity filter (see limitations) |
| `PVT_PORT` | `8765` | Must stay 8765 unless the extension manifest is changed too |

## 7. Folder structure

```
PRIVATE-VIDEO-TRANSCRIBER/
├── extension/          the Chrome extension (load this folder)
├── backend/            run.py, start-backend.bat/.sh, requirements.txt, pvt_backend/, tests/
├── models/             Whisper model, downloaded on first run
├── data/transcripts/   ← your transcripts
├── data/temporary_audio/   short-lived audio, emptied automatically
├── data/.pvt_token     backend access token (created on first run)
├── logs/               backend.log
└── README.md
```

## 8. Testing (developers)

- Backend: `cd backend && .venv/bin/python -m pytest -q`
- Extension unit tests and real-Chrome tests live in the separate test bundle (see the
  Phase 3 report). Real tab capture is tested headful under Xvfb.

## 9. Known limitations

- **Timestamps follow the recording**, not the video's own clock. Paused time is excluded.
  If you seek within the video, the transcript continues on the recording timeline.
- **Clickable timestamps** jump within the Markdown file. They cannot jump to that moment in
  the video, because PVT does not read or control the website.
- **Speaker labels are approximate.** They come from simple voice features, not a trained
  diarization model. Similar voices may be merged, music or noise may be labelled as a
  speaker, and short recordings (fewer than about 8 spoken passages) get no labels.
- **Sentences across minute boundaries.** Audio is cut every 60 s, so a word spoken exactly
  at the cut may be split or lost. The previous minute's text is passed as context to
  limit this.
- **Speed.** `small` on a typical laptop CPU transcribes faster than real time, so a long
  lecture finishes a few minutes after Stop. A GPU or `PVT_COMPUTE_TYPE=int8` is faster.
  `medium`/`large-v3` are more accurate but slower.
- **Voice-activity filter is off by default.** In testing, faster-whisper's filter merged a
  whole minute into one block and caused repeated sentences. Whisper's own silence
  detection is used instead, and verbatim repetition loops are removed after
  transcription.
- Chrome may refuse capture of DRM-protected players. PVT does not work around this.
- One capture at a time. The open minute is lost if the browser crashes.
- The **Recorded** time uses the backend computer's local time zone.

## 10. Manual test

1. Start the backend; paste the token; Backend shows **Connected**.
2. Play a video with speech, click the PVT icon on that tab, **Start Transcription**. You
   still hear it. After a minute, *Segments* shows `1 captured · 1 sent`.
3. **Pause** for a while, **Resume**, then **Stop & Save**.
4. Wait for *Saved · …md*. Open the file from `data/transcripts/`. Check the title, the
   minute markers, the paragraphs and the text.
5. Check that `data/temporary_audio/` is empty.
6. Outage check: stop the backend window during a capture → Stop → popup says the audio is
   kept here → start the backend → the transcript appears (or press **Retry upload**).
=======
# PRIVATE-VIDEO-TRANSCRIBER
>>>>>>> 787d5a2667d470837e02bbbc95c7c97dc17f089f
