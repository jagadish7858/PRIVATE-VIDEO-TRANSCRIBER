/**
 * Private Video Transcriber (PVT) — offscreen capture engine (Phase 2, uploads added in Phase 3).
 *
 * Why an offscreen document: MV3 service workers have no DOM, MediaStream or
 * AudioContext. The service worker obtains a single-use tab-capture stream id
 * (after the user clicked Start) and hands it to this document, which turns it
 * into a MediaStream with getUserMedia().
 *
 * Audio graph:
 *
 *   tab MediaStream (audio only)
 *        |
 *   MediaStreamAudioSourceNode ──────────────────────────► AudioContext.destination
 *        |                          (playback: capturing a tab mutes its normal
 *        |                           output, so we route it back to the speakers)
 *        ├──► AnalyserNode (playback level, diagnostics only)
 *        |
 *        └──► AudioWorkletNode "pvt-capture-processor" (audio thread)
 *                 mono downmix + resample to 16 kHz, 0.25 s batches
 *                      | port.postMessage (transferred buffers)
 *                 SegmentAssembler (chunk-manager.js): 60 s WAV segments
 *                      |
 *                 PvtAudioStore (audio-store.js): IndexedDB outbox, local only
 *                      |
 *                 SegmentUploader (uploader.js) ──► local backend 127.0.0.1:8765
 *                      (segment deleted from IndexedDB once the backend has it)
 *
 * Playback is a direct branch from the source, independent of processing, so
 * pausing capture or a processing failure never silences the video.
 */
'use strict';

const TARGET_SAMPLE_RATE = 16000;
const SEGMENT_SECONDS = 60;
const WORKLET_BATCH = 4000; // 0.25 s at 16 kHz
const WORKLET_ACK_TIMEOUT_MS = 4000;
const PROGRESS_INTERVAL_MS = 1000; // UI refresh only; NOT used for audio timing
const UPLOAD_DRAIN_MS = 15000; // on stop: time allowed to hand the last segments to the backend

/** Error codes the engine may report (mirrored in background.js). */
const CODES = Object.freeze({
  TAB_CAPTURE_FAILED: 'TAB_CAPTURE_FAILED',
  STREAM_ID_EXPIRED: 'STREAM_ID_EXPIRED',
  AUDIO_CONTEXT_FAILED: 'AUDIO_CONTEXT_FAILED',
  AUDIO_WORKLET_FAILED: 'AUDIO_WORKLET_FAILED',
  STORAGE_FAILED: 'STORAGE_FAILED',
  AUDIO_TRACK_ENDED: 'AUDIO_TRACK_ENDED',
  CHUNK_PROCESSING_FAILED: 'CHUNK_PROCESSING_FAILED'
});

class EngineError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function log(event, details = {}) {
  // Never logs audio content, URLs or titles: only event names, codes, counts.
  console.info(`[PVT][offscreen] ${event}`, details);
}

/** Maps getUserMedia failures to user-meaningful codes. */
function mapCaptureError(err) {
  const name = err && err.name;
  const msg = String((err && err.message) || '');
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return new EngineError(CODES.TAB_CAPTURE_FAILED, 'Chrome refused tab audio capture (permission denied).');
  }
  if (name === 'NotReadableError' || name === 'OverconstrainedError') {
    return new EngineError(CODES.TAB_CAPTURE_FAILED, 'The tab audio could not be captured.');
  }
  // Chrome reports an unknown, already-used or expired stream id as
  // AbortError / "Error starting tab capture" / InvalidStateError.
  if (name === 'AbortError' || name === 'InvalidStateError' || name === 'NotFoundError' || /tab capture/i.test(msg)) {
    return new EngineError(CODES.STREAM_ID_EXPIRED, 'The capture authorisation expired or was already used. Please click Start again.');
  }
  return new EngineError(CODES.TAB_CAPTURE_FAILED, `Tab capture failed (${name || 'unknown error'}).`);
}

class CaptureEngine {
  constructor() {
    this.reset();
  }

  reset() {
    this.phase = 'idle'; // idle | starting | recording | paused | finishing | stopped | failed
    this.sessionId = null;
    this.stream = null;
    this.ctx = null;
    this.source = null;
    this.analyser = null;
    this.workletNode = null;
    this.assembler = null;
    this.pendingAcks = new Map();
    this.ackId = 0;
    this.progressTimer = null;
    this.finishing = null; // promise shared by stop() and failure handling
    this.failureCode = null;
    if (this.uploader) this.uploader.dispose();
    this.uploader = null;
    this.pendingUploads = 0;
  }

  stats() {
    if (!this.assembler) return null;
    const a = this.assembler.stats();
    const uploaded = this.uploader ? this.uploader.uploaded : 0;
    const err = this.uploader && this.uploader.lastError;
    return {
      ...a,
      phase: this.phase,
      uploadedSegments: uploaded,
      pendingUploads: Math.max(0, a.savedSegments - uploaded),
      uploadError: err ? err.code || 'BACKEND_ERROR' : null
    };
  }

  /* ----------------------------------------------------------------------- */
  /* START                                                                    */
  /* ----------------------------------------------------------------------- */

  async start({ sessionId, streamId, domain }) {
    if (this.phase === 'starting' || this.phase === 'recording' || this.phase === 'paused' || this.phase === 'finishing') {
      throw new EngineError('CAPTURE_BUSY', 'A capture session is already active.');
    }
    this.reset();
    this.phase = 'starting';
    this.sessionId = sessionId;
    try {
      // 1. Consume the single-use stream id immediately. Audio only.
      try {
        this.stream = await navigator.mediaDevices.getUserMedia({
          audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
          video: false
        });
      } catch (err) {
        throw mapCaptureError(err);
      }
      const track = this.stream.getAudioTracks()[0];
      if (!track) throw new EngineError(CODES.TAB_CAPTURE_FAILED, 'The captured tab has no audio track.');
      track.addEventListener('ended', () => this.fail(CODES.AUDIO_TRACK_ENDED, 'The tab audio stream ended (tab closed, navigated or capture revoked).'));

      // 2. AudioContext at the device's native rate (best playback quality);
      //    resampling to 16 kHz happens in the worklet.
      try {
        this.ctx = new AudioContext({ latencyHint: 'playback' });
        if (this.ctx.state !== 'running') await this.ctx.resume();
      } catch (err) {
        throw new EngineError(CODES.AUDIO_CONTEXT_FAILED, `Audio engine could not start (${err && err.name}).`);
      }
      if (this.ctx.state !== 'running') {
        throw new EngineError(CODES.AUDIO_CONTEXT_FAILED, `Audio engine is ${this.ctx.state}, not running.`);
      }
      this.ctx.onstatechange = () => {
        if (this.ctx && this.ctx.state === 'closed' && (this.phase === 'recording' || this.phase === 'paused')) {
          this.fail(CODES.AUDIO_CONTEXT_FAILED, 'The audio engine closed unexpectedly.');
        }
      };

      // 3. Playback branch first: the user keeps hearing the video no matter
      //    what happens to the processing branch.
      this.source = this.ctx.createMediaStreamSource(this.stream);
      this.source.connect(this.ctx.destination);
      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 2048;
      this.source.connect(this.analyser);

      // 4. Processing branch: AudioWorklet.
      try {
        await this.ctx.audioWorklet.addModule('audio-worklet.js');
        this.workletNode = new AudioWorkletNode(this.ctx, 'pvt-capture-processor', {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [1],
          processorOptions: { targetRate: TARGET_SAMPLE_RATE, batchSize: WORKLET_BATCH }
        });
      } catch (err) {
        throw new EngineError(CODES.AUDIO_WORKLET_FAILED, `Audio processor could not load (${err && err.name}).`);
      }
      this.workletNode.onprocessorerror = () => this.fail(CODES.AUDIO_WORKLET_FAILED, 'The audio processor crashed.');
      this.workletNode.port.onmessage = (event) => this.onWorkletMessage(event.data);
      this.source.connect(this.workletNode);
      // The worklet writes nothing to its output (silence); connecting it keeps
      // the node in the rendering graph so process() is called every quantum.
      this.workletNode.connect(this.ctx.destination);

      // 5. Local storage and segmenter.
      try {
        await self.PvtAudioStore.createSession({
          session_id: sessionId,
          domain,
          sample_rate: TARGET_SAMPLE_RATE,
          channels: 1,
          format: 'wav',
          segment_seconds: SEGMENT_SECONDS
        });
      } catch (err) {
        throw new EngineError(CODES.STORAGE_FAILED, `Local audio storage is unavailable (${err && err.message}).`);
      }
      this.uploader = new self.PvtUploader.SegmentUploader({ sessionId, onChange: () => this.reportProgress() });
      this.assembler = new self.PvtChunks.SegmentAssembler({
        sessionId,
        sampleRate: TARGET_SAMPLE_RATE,
        segmentSeconds: SEGMENT_SECONDS,
        onSegment: async ({ metadata, wav }) => {
          await self.PvtAudioStore.putSegment(metadata, wav);
          log('segment-saved', { index: metadata.segment_index, duration: metadata.duration });
          this.reportProgress();
          if (this.uploader) this.uploader.kick(); // async; capture never waits for the backend
        },
        onError: (err) => this.fail(err.code || CODES.STORAGE_FAILED, err.message)
      });

      // 6. Begin accepting audio.
      await this.command('start');
      this.phase = 'recording';
      this.progressTimer = setInterval(() => this.reportProgress(), PROGRESS_INTERVAL_MS);
      log('capture-started', { sessionId, contextRate: this.ctx.sampleRate, targetRate: TARGET_SAMPLE_RATE });
      return this.stats();
    } catch (err) {
      const e = err instanceof EngineError ? err : new EngineError(CODES.TAB_CAPTURE_FAILED, 'Capture could not start.');
      log('start-failed', { code: e.code });
      await this.markSession('interrupted', e.code).catch(() => undefined);
      await this.release();
      this.phase = 'failed';
      throw e;
    }
  }

  /* ----------------------------------------------------------------------- */
  /* Worklet communication                                                     */
  /* ----------------------------------------------------------------------- */

  onWorkletMessage(msg) {
    if (!msg) return;
    if (msg.type === 'audio') {
      if (!this.assembler || this.phase === 'failed' || this.phase === 'stopped') return;
      try {
        this.assembler.append(msg.samples, msg.seq);
      } catch (err) {
        this.fail(err.code || CODES.CHUNK_PROCESSING_FAILED, err.message);
      }
    } else if (msg.type === 'ack') {
      const pending = this.pendingAcks.get(msg.id);
      if (pending) {
        this.pendingAcks.delete(msg.id);
        clearTimeout(pending.timer);
        pending.resolve(msg);
      }
    }
  }

  /** Sends a command to the worklet and resolves when it is acknowledged. */
  command(type) {
    if (!this.workletNode) return Promise.reject(new EngineError(CODES.AUDIO_WORKLET_FAILED, 'Audio processor is not running.'));
    const id = ++this.ackId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingAcks.delete(id);
        reject(new EngineError(CODES.AUDIO_WORKLET_FAILED, `Audio processor did not respond to ${type}.`));
      }, WORKLET_ACK_TIMEOUT_MS);
      this.pendingAcks.set(id, { resolve, reject, timer });
      this.workletNode.port.postMessage({ type, id });
    });
  }

  /* ----------------------------------------------------------------------- */
  /* PAUSE / RESUME                                                           */
  /* ----------------------------------------------------------------------- */

  requireSession(sessionId) {
    if (sessionId !== this.sessionId) throw new EngineError('SESSION_MISMATCH', 'Command does not match the active capture session.');
  }

  async pause({ sessionId }) {
    this.requireSession(sessionId);
    if (this.phase !== 'recording') throw new EngineError('INVALID_STATE', 'Capture is not running.');
    // The worklet drains its resampler and posts the remaining samples before
    // the ack, so every sample captured before the pause lands in the segment.
    await this.command('pause');
    this.assembler.markDiscontinuity();
    this.phase = 'paused';
    this.reportProgress();
    return this.stats();
  }

  async resume({ sessionId }) {
    this.requireSession(sessionId);
    if (this.phase !== 'paused') throw new EngineError('INVALID_STATE', 'Capture is not paused.');
    await this.command('resume');
    this.phase = 'recording';
    this.reportProgress();
    return this.stats();
  }

  /* ----------------------------------------------------------------------- */
  /* STOP and failure                                                         */
  /* ----------------------------------------------------------------------- */

  async stop({ sessionId, reason }) {
    this.requireSession(sessionId);
    if (this.finishing) {
      // Stop arrived while a stop or a failure was already being handled.
      const result = await this.finishing;
      if (this.failureCode) throw new EngineError(this.failureCode, 'Capture ended with an error; completed segments were kept.');
      return result;
    }
    if (this.phase !== 'recording' && this.phase !== 'paused') {
      throw new EngineError('INVALID_STATE', 'No capture to stop.');
    }
    this.finishing = this.finish(reason === 'TAB_CLOSED' ? 'TAB_CLOSED' : null);
    return this.finishing;
  }

  /**
   * Flushes the worklet, saves the final partial segment, records the session
   * outcome and releases every resource. Resolves only after all audio has
   * been written (or rejects with STORAGE_FAILED).
   */
  async finish(errorCode) {
    this.phase = 'finishing';
    clearInterval(this.progressTimer);
    this.progressTimer = null;
    let flushError = null;
    try {
      await this.command('flush');
    } catch (err) {
      flushError = err; // worklet dead: save what already reached the assembler
    }
    let stats;
    try {
      stats = await this.assembler.finish();
    } catch (err) {
      await this.markSession('interrupted', CODES.STORAGE_FAILED).catch(() => undefined);
      await this.release();
      this.phase = 'failed';
      throw new EngineError(CODES.STORAGE_FAILED, err.message);
    }
    const status = errorCode || flushError ? 'interrupted' : 'completed';
    await this.markSession(status, errorCode || (flushError && flushError.code) || 'USER_STOPPED').catch(() => undefined);
    await this.release();
    // Hand the remaining segments to the backend. Whatever cannot be uploaded
    // now stays in the IndexedDB outbox; the service worker retries later.
    let pending = 0;
    try {
      pending = await this.uploader.drain(UPLOAD_DRAIN_MS);
    } catch (_err) {
      pending = await self.PvtAudioStore.countSegments(this.sessionId).catch(() => stats.savedSegments);
    }
    this.uploader.dispose();
    this.phase = errorCode ? 'failed' : 'stopped';
    log('capture-finished', { status, segments: stats.savedSegments, samples: stats.capturedSamples, pendingUploads: pending });
    return { ...this.stats(), phase: this.phase, pendingUploads: pending, flushError: flushError ? flushError.code : null };
  }

  /** Unexpected failure while capturing: save what we can, then tell the worker. */
  fail(code, message) {
    if (this.phase !== 'recording' && this.phase !== 'paused') return; // start/finish handle their own errors
    log('capture-failed', { code });
    const sessionId = this.sessionId;
    this.failureCode = code;
    const canSave = code !== CODES.STORAGE_FAILED && code !== CODES.CHUNK_PROCESSING_FAILED;
    this.finishing = (canSave ? this.finish(code) : this.abort(code)).then(
      () => this.stats(),
      () => this.stats()
    );
    this.finishing.then(() => reportError(sessionId, code, message));
  }

  async abort(code) {
    this.phase = 'finishing';
    clearInterval(this.progressTimer);
    this.progressTimer = null;
    await this.markSession('interrupted', code).catch(() => undefined);
    await this.release();
    if (this.uploader) await this.uploader.drain(UPLOAD_DRAIN_MS).catch(() => undefined); // keep what was saved
    this.phase = 'failed';
  }

  async markSession(status, reason) {
    if (!this.sessionId) return;
    const s = this.assembler ? this.assembler.stats() : null;
    await self.PvtAudioStore.updateSession(this.sessionId, {
      status,
      end_reason: reason,
      ended_at: Date.now(),
      ...(s ? { captured_samples: s.capturedSamples } : {})
    });
  }

  /** Releases all media resources. Safe to call repeatedly. */
  async release() {
    clearInterval(this.progressTimer);
    this.progressTimer = null;
    for (const p of this.pendingAcks.values()) {
      clearTimeout(p.timer);
      p.reject(new EngineError(CODES.AUDIO_WORKLET_FAILED, 'Released.'));
    }
    this.pendingAcks.clear();
    if (this.workletNode) {
      try {
        this.workletNode.port.postMessage({ type: 'shutdown', id: 0 });
        this.workletNode.port.onmessage = null;
        this.workletNode.port.close();
        this.workletNode.disconnect();
      } catch (_e) {
        /* already disconnected */
      }
      this.workletNode = null;
    }
    for (const node of [this.source, this.analyser]) {
      try {
        if (node) node.disconnect();
      } catch (_e) {
        /* ignore */
      }
    }
    this.source = null;
    this.analyser = null;
    if (this.stream) {
      for (const track of this.stream.getTracks()) track.stop();
      this.stream = null;
    }
    if (this.ctx) {
      const ctx = this.ctx;
      this.ctx = null;
      ctx.onstatechange = null;
      await ctx.close().catch(() => undefined);
    }
  }

  /** Diagnostics for tests: RMS level on the playback branch. */
  playbackLevel() {
    if (!this.analyser) return null;
    const buf = new Float32Array(this.analyser.fftSize);
    this.analyser.getFloatTimeDomainData(buf);
    let sum = 0;
    for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
    return Math.sqrt(sum / buf.length);
  }

  status() {
    return {
      phase: this.phase,
      sessionId: this.sessionId,
      contextState: this.ctx ? this.ctx.state : null,
      tracksLive: this.stream ? this.stream.getTracks().filter((t) => t.readyState === 'live').length : 0,
      stats: this.stats()
    };
  }

  reportProgress() {
    if (!this.assembler || !this.sessionId) return;
    chrome.runtime
      .sendMessage({
        target: 'background',
        type: 'CAPTURE_PROGRESS',
        payload: { sessionId: this.sessionId, ...this.stats() }
      })
      .catch(() => undefined);
  }
}

const engine = new CaptureEngine();
self.pvtEngine = engine; // reachable only from this extension page (diagnostics/tests)

/* ------------------------------------------------------------------------- */
/* Messaging                                                                  */
/* ------------------------------------------------------------------------- */

function reportError(sessionId, code, message) {
  if (!sessionId) return;
  chrome.runtime
    .sendMessage({ target: 'background', type: 'OFFSCREEN_ERROR', payload: { sessionId, code, message } })
    .catch(() => undefined);
}

const COMMANDS = Object.freeze({
  OFFSCREEN_START: (p) => {
    if (typeof p.sessionId !== 'string' || typeof p.streamId !== 'string' || !p.streamId) {
      throw new EngineError('INVALID_PAYLOAD', 'sessionId and streamId are required.');
    }
    // Offscreen documents have no chrome.storage; the worker passes the backend token in memory.
    self.PvtBackend.useToken(typeof p.token === 'string' ? p.token.slice(0, 128) : '');
    return engine.start({ sessionId: p.sessionId, streamId: p.streamId, domain: typeof p.domain === 'string' ? p.domain : null });
  },
  OFFSCREEN_PAUSE: (p) => engine.pause(p),
  OFFSCREEN_RESUME: (p) => engine.resume(p),
  OFFSCREEN_STOP: (p) => engine.stop(p),
  OFFSCREEN_STATUS: () => engine.status()
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object' || message.target !== 'offscreen') return false;
  // Only the extension's own service worker may drive the capture engine.
  if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('background.js')) {
    sendResponse({ ok: false, error: { code: 'FORBIDDEN_SENDER', message: 'Sender not allowed.' } });
    return false;
  }
  const handler = Object.prototype.hasOwnProperty.call(COMMANDS, message.type) ? COMMANDS[message.type] : null;
  if (!handler) {
    sendResponse({ ok: false, error: { code: 'UNKNOWN_COMMAND', message: 'Unknown offscreen command.' } });
    return false;
  }
  const payload = message.payload && typeof message.payload === 'object' ? message.payload : {};
  Promise.resolve()
    .then(() => handler(payload))
    .then(
      (stats) => sendResponse({ ok: true, phase: engine.phase, stats }),
      (err) =>
        sendResponse({
          ok: false,
          error: {
            code: err instanceof EngineError ? err.code : 'OFFSCREEN_INTERNAL_ERROR',
            message: err instanceof EngineError ? err.message : 'Unexpected error in capture context.'
          }
        })
    );
  return true; // async response
});

self.addEventListener('error', () => engine.fail(CODES.CHUNK_PROCESSING_FAILED, 'Unexpected error in capture context.'));
self.addEventListener('unhandledrejection', () => engine.fail(CODES.CHUNK_PROCESSING_FAILED, 'Unexpected async error in capture context.'));
self.addEventListener('pagehide', () => {
  engine.release();
});
