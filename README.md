# Private Video Transcriber (PVT)

**Turn videos you can access in Chrome into structured Markdown transcripts — processed locally on your computer and ready to use as learning material.**

## About the Project

Private Video Transcriber (PVT) is a locally run transcription tool that I designed and developed to make learning from online video content easier.

PVT combines a Chrome extension with a local Python backend. While a video is playing in a Chrome tab, the extension captures its audio and sends it to the backend running on the same computer. The backend uses Whisper through faster-whisper to convert the audio into text and produces an organized Markdown transcript.

The generated transcript can be kept as a personal study resource or uploaded manually to Google NotebookLM, where it can be used to ask questions, explore concepts, and revise the video content.

PVT can work with private videos when the user is authorized to access them and the browser allows their audio to be captured. It does not bypass DRM or access restrictions.

## Key Features

- **Chrome Extension:** Start, pause, resume, and stop transcription from the Chrome toolbar.
- **Private Video Support:** Transcribe supported videos playing in browser tabs, including private content you are authorized to view.
- **Local AI Transcription:** Uses Whisper through faster-whisper on your own computer instead of sending audio to a cloud transcription service.
- **Minute-by-Minute Timestamps:** Adds timestamp markers at one-minute intervals.
- **Chapter Organization:** Creates topic-based chapter headings to make long transcripts easier to navigate.
- **Speaker Labels:** Adds approximate speaker labels when multiple voices can be distinguished.
- **Markdown Output:** Saves transcripts as readable, portable `.md` files.
- **Video Metadata:** Includes information such as the title, source hostname, recording date, duration, language, and transcription model.
- **Temporary Audio Cleanup:** Removes temporary audio after it has been transcribed and the text is safely stored.
- **Local Backend:** Communicates with a FastAPI service listening on `127.0.0.1:8765`.

## How It Works

1. Open a video in Google Chrome.
2. Start the local PVT backend.
3. Open the PVT Chrome extension on the video tab.
4. Select **Start Transcription**.
5. Watch the video normally while PVT captures supported tab audio.
6. Use **Pause** or **Resume** when needed.
7. Select **Stop & Save** when you finish.
8. The backend transcribes the captured audio and creates a Markdown file in `data/transcripts/`.
9. Open the transcript or upload it to NotebookLM as a learning source.

## Learning with NotebookLM

PVT helps convert video lessons and other accessible video content into material that can be reused for study.

After PVT generates a Markdown transcript, upload the `.md` file to **Google NotebookLM**. You can then use NotebookLM to:

- Ask questions about the video.
- Get explanations of difficult concepts.
- Summarize long lessons.
- Identify important topics and key points.
- Prepare revision notes.
- Explore the content without repeatedly searching through the video.

**Integration note:** The NotebookLM workflow currently uses a manual upload of the generated Markdown file. PVT does not automatically send transcripts to NotebookLM or use a NotebookLM API.

## What the Transcript Contains

A generated transcript is organized to make it easy to read and navigate. Depending on the video and transcription results, it can include:

- Video title and source hostname.
- Recording date, duration, detected language, and model information.
- A contents section with links to generated chapters.
- Topic-based chapter headings.
- Timestamp markers at one-minute intervals.
- Speaker labels when multiple voices are detected.
- Paragraphs organized around pauses and speaker changes.

Example of the transcript structure:

```markdown
# Lecture: Introduction to Machine Learning

- **Source:** example.edu
- **Duration:** 00:42:10
- **Language:** en

## Contents
1. [Introduction](#ch-1) — 00:00:00
2. [Supervised Learning](#ch-2) — 00:12:00

## 1. Introduction

**[[00:00:00]](#t-00-00-00)**

**Speaker 1:** Welcome to the introduction to machine learning...

**[[00:01:00]](#t-00-01-00)**

The next part of the lesson...
```

## Architecture

PVT has two main components:

### 1. Chrome Extension

The extension interacts with the active Chrome tab, captures supported tab audio, manages the recording session, and transfers audio segments to the local backend.

### 2. Python Backend

The backend receives audio segments, stores them temporarily, runs speech recognition with faster-whisper, organizes the recognized text, and writes the final Markdown transcript.

### Processing Flow

```text
Video playing in Chrome
        |
        v
PVT Chrome Extension
        |
        v
Tab audio capture
        |
        v
Audio segments
        |
        v
Local FastAPI Backend
        |
        v
faster-whisper transcription
        |
        v
Speaker labels and chapter organization
        |
        v
Markdown transcript
        |
        v
data/transcripts/
        |
        v
Manual upload to NotebookLM
```

## Technology Stack

| Component | Technology |
|---|---|
| Browser extension | Chrome Extension Manifest V3 |
| Extension interface | HTML, CSS, JavaScript |
| Backend | Python, FastAPI |
| Speech recognition | Whisper |
| Transcription engine | faster-whisper |
| API communication | HTTP on localhost |
| Local backend address | `127.0.0.1:8765` |
| Transcript format | Markdown |
| Learning workflow | Google NotebookLM (manual upload) |

## Project Structure

```text
PRIVATE-VIDEO-TRANSCRIBER/
|
|-- backend/
|   |-- pvt_backend/
|   |-- tests/
|   |-- start-backend.bat
|   |-- start-backend.sh
|   |-- requirements.txt
|
|-- extension/
|   |-- manifest.json
|   |-- popup.html
|   |-- popup.js
|   |-- uploader.js
|   |-- backend-client.js
|
|-- data/
|   |-- temporary_audio/
|   |-- transcripts/
|
|-- logs/
|-- models/
|-- README.md
```

## Installation and Usage

### Requirements

- Windows, macOS, or Linux.
- Google Chrome.
- Python 3.10 or newer.
- Internet access for the initial dependency and Whisper model download.

### Start the Backend

1. Open the project folder.
2. Start the backend using the provided startup script:
   - **Windows:** run `backend\\start-backend.bat`.
   - **macOS/Linux:** run `backend/start-backend.sh`.
3. On the first run, the backend creates its virtual environment, installs dependencies, and downloads the selected Whisper model.
4. Keep the backend terminal window running while using the extension.
5. Copy the access token printed by the backend.

### Load the Chrome Extension

1. Open `chrome://extensions` in Chrome.
2. Enable **Developer mode**.
3. Select **Load unpacked**.
4. Choose the project's `extension/` folder.
5. Open the PVT extension popup.
6. Expand **Configuration**, enter the backend token, and save it.
7. Confirm that the backend status shows as connected.

### Transcribe a Video

1. Open a video in Chrome.
2. Select the PVT extension icon on that tab.
3. Select **Start Transcription**.
4. Pause or resume the capture when required.
5. Select **Stop & Save** to finish.
6. Wait for the saved transcript confirmation.
7. Find the Markdown file in `data/transcripts/`.

## Privacy and Security

PVT is designed around local processing and temporary audio storage.

- The backend listens on `127.0.0.1`, so it is intended to run on the same computer as the extension.
- Audio is processed locally by the configured Whisper model.
- The extension sends audio to the local backend, not to a cloud transcription service.
- Temporary audio segments are deleted after successful transcription and text storage.
- The temporary session folder is removed after transcript finalization.
- The backend uses a token to authorize extension requests.
- The backend validates incoming audio and restricts requests from ordinary web pages.
- PVT does not read website cookies or passwords.
- PVT does not bypass DRM, authentication, or other access restrictions.

Only transcribe content you are authorized to access and process. Browser and video-platform restrictions may prevent audio capture for some protected players.

## Audio Handling

Audio is temporary rather than the final output of the project.

1. Captured audio segments are temporarily held by the extension until the backend confirms receipt.
2. The backend stores received segments in `data/temporary_audio/`.
3. Each segment is transcribed and its text is saved.
4. The corresponding audio file is deleted after successful text storage.
5. After the transcript is generated, the temporary session folder is deleted.

The Markdown transcript is the retained output. If transcription fails for a segment, the transcript can indicate that the segment was unavailable; the project does not keep failed audio indefinitely.

## Configuration

The backend supports environment variables for configuring transcription:

| Variable | Default | Purpose |
|---|---|---|
| `PVT_MODEL` | `small` | Whisper model selection |
| `PVT_DEVICE` | `auto` | Processing device, such as CPU or CUDA |
| `PVT_COMPUTE_TYPE` | `default` | Model computation type |
| `PVT_DIARIZATION` | `basic` | Speaker-label behavior |
| `PVT_CHAPTERS` | `basic` | Chapter generation behavior |
| `PVT_VAD` | `0` | Voice-activity detection setting |
| `PVT_PORT` | `8765` | Local backend port |

## Known Limitations

- Audio capture depends on Chrome and the video player allowing tab audio capture. Some DRM-protected players may block it.
- Timestamps follow the recording timeline, not necessarily the video's own timeline. Paused time is excluded.
- Speaker labels are approximate and may not distinguish similar voices accurately.
- Transcription accuracy depends on audio quality, language, accents, background noise, and the selected Whisper model.
- Processing time depends on the video duration, model size, and computer hardware.
- PVT handles one capture session at a time.
- NotebookLM use requires manually uploading the generated transcript.

## Future Improvements

- More accurate speaker diarization.
- Improved chapter titles and topic detection.
- Better support for additional languages.
- More flexible transcript formatting.
- Additional export options for personal knowledge management.
- A smoother workflow for organizing transcripts and study materials.

## Author

**Jagadish P**  
Artificial Intelligence and Data Science Engineering Student

**Project:** Private Video Transcriber (PVT)

**GitHub Repository:** [PRIVATE-VIDEO-TRANSCRIBER](https://github.com/jagadish7858/PRIVATE-VIDEO-TRANSCRIBER)

---

*Built to make video learning easier to capture, organize, and revisit.*
