/**
 * Private Video Transcriber (PVT) — background service worker (Phases 1-3).
 *
 * Responsibilities:
 *   - Receive and validate commands from the popup.
 *   - Own the transcription session state machine.
 *   - Validate the tab a session is started on.
 *   - Create / close the offscreen document and forward lifecycle commands to it.
 *   - Prevent duplicate sessions and recover cleanly after the worker is suspended.
 *
 * Chrome API decisions:
 *   - Manifest V3 service workers are suspended after ~30 s of inactivity, which
 *     wipes every global variable. The single source of truth for the session is
 *     therefore chrome.storage.session (in-memory, cleared when the browser
 *     closes, never written to disk, not synced). Globals below are only caches
 *     or per-wake helpers.
 *   - Audio capture in MV3 must run in a document (service workers have no DOM,
 *     no MediaStream and no AudioContext). The offscreen document hosts that work.
 *   - Phase 2: on Start the worker calls chrome.tabCapture.getMediaStreamId()
 *     (allowed only because the user clicked the toolbar icon on that tab,
 *     which grants activeTab) and passes the single-use id straight to the
 *     offscreen document, which captures, segments and stores the audio.
 *   - The worker also opens the local IndexedDB audio store (audio-store.js)
 *     to discard audio and to mark sessions interrupted by a browser shutdown.
 *   - Phase 3: the transcript is the product. Before capture starts the worker
 *     checks the local backend (127.0.0.1 only) and opens a backend session.
 *     During capture the offscreen engine uploads each finished segment and
 *     deletes it from IndexedDB once the backend has it on disk. After Stop the
 *     worker hands the session over (/stop) and shows transcription progress.
 *     Segments the backend could not take yet stay in the IndexedDB outbox and
 *     are retried here (flushOutbox), then deleted.
 */
'use strict';

importScripts('audio-store.js', 'backend-client.js', 'uploader.js');

/* ------------------------------------------------------------------------- */
/* Constants                                                                  */
/* ------------------------------------------------------------------------- */

const STATES = Object.freeze({
  IDLE: 'IDLE',
  READY: 'READY',
  STARTING: 'STARTING',
  RECORDING: 'RECORDING',
  PAUSED: 'PAUSED',
  STOPPING: 'STOPPING',
  COMPLETED: 'COMPLETED',
  ERROR: 'ERROR'
});

/** Allowed state transitions. Anything not listed here is rejected. */
const TRANSITIONS = Object.freeze({
  [STATES.IDLE]: [STATES.READY],
  [STATES.READY]: [STATES.STARTING, STATES.READY, STATES.IDLE],
  [STATES.STARTING]: [STATES.RECORDING, STATES.ERROR],
  [STATES.RECORDING]: [STATES.PAUSED, STATES.STOPPING, STATES.ERROR],
  [STATES.PAUSED]: [STATES.RECORDING, STATES.STOPPING, STATES.ERROR],
  [STATES.STOPPING]: [STATES.COMPLETED, STATES.ERROR],
  [STATES.COMPLETED]: [STATES.READY, STATES.IDLE],
  [STATES.ERROR]: [STATES.READY, STATES.IDLE]
});

/** States in which a session "exists" and blocks a new one. */
const ACTIVE_STATES = Object.freeze([
  STATES.STARTING,
  STATES.RECORDING,
  STATES.PAUSED,
  STATES.STOPPING
]);

/** Status of the audio pipeline, as reported by the capture engine. */
const CAPTURE_STATUS = Object.freeze({
  NOT_STARTED: 'NOT_STARTED',
  CAPTURING: 'CAPTURING',
  PAUSED: 'PAUSED',
  FINALIZING: 'FINALIZING',
  SAVED: 'SAVED', // stopped normally, every segment written
  INTERRUPTED: 'INTERRUPTED', // ended by an error; completed segments kept
  FAILED: 'FAILED' // never started or audio could not be saved
});

/** Error codes the offscreen engine may report asynchronously. */
const ENGINE_ERROR_CODES = Object.freeze([
  'TAB_CAPTURE_FAILED',
  'STREAM_ID_EXPIRED',
  'AUDIO_CONTEXT_FAILED',
  'AUDIO_WORKLET_FAILED',
  'STORAGE_FAILED',
  'AUDIO_TRACK_ENDED',
  'CHUNK_PROCESSING_FAILED'
]);

/** Where the transcript stands (Phase 3). */
const TRANSCRIPTION_STATUS = Object.freeze({
  NONE: 'NONE', // no session or capture never started
  LIVE: 'LIVE', // capturing; finished segments are transcribed as they arrive
  UPLOAD_PENDING: 'UPLOAD_PENDING', // some audio is still waiting in the local outbox
  TRANSCRIBING: 'TRANSCRIBING', // all audio handed over; backend finishing the transcript
  DONE: 'DONE', // transcript file written; temporary audio deleted
  FAILED: 'FAILED'
});

/** Last known backend health, cached in memory (popup refreshes it). */
let backendHealth = { status: 'UNKNOWN', model: null, checkedAt: 0 };

const STORAGE_KEY = 'pvtSession';
const OFFSCREEN_PATH = 'offscreen.html';
const OFFSCREEN_MESSAGE_TIMEOUT_MS = 5000;
const OFFSCREEN_START_TIMEOUT_MS = 15000;
// Stop waits for the final segment to be written to IndexedDB.
const OFFSCREEN_STOP_TIMEOUT_MS = 30000;

/** Fixed Phase 1 configuration (displayed in the popup, stored with the session). */
const DEFAULT_CONFIG = Object.freeze({
  outputFormat: 'markdown',
  timestampIntervalSec: 60,
  transcriptionMode: 'local-whisper',
  language: 'auto',
  backendUrl: 'http://127.0.0.1:8765'
});

/** Commands the popup may send. Each maps to its payload validator. */
const POPUP_COMMANDS = Object.freeze({
  GET_STATE: validateEmptyPayload,
  PREPARE: validateTabPayload,
  START: validateTabPayload,
  PAUSE: validateEmptyPayload,
  RESUME: validateEmptyPayload,
  STOP: validateEmptyPayload,
  RESET: validateEmptyPayload,
  DISCARD_AUDIO: validateSessionIdPayload,
  CHECK_BACKEND: validateEmptyPayload,
  REFRESH_TRANSCRIPTION: validateEmptyPayload,
  RETRY_UPLOAD: validateEmptyPayload
});

/** Events the offscreen document may send. */
const OFFSCREEN_EVENTS = Object.freeze({
  OFFSCREEN_ERROR: validateOffscreenErrorPayload,
  CAPTURE_PROGRESS: validateProgressPayload
});

/* ------------------------------------------------------------------------- */
/* Errors and logging                                                         */
/* ------------------------------------------------------------------------- */

class PvtError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PvtError';
    this.code = code;
  }
}

/**
 * Minimal logger. Only logs event names and non-sensitive fields (state names,
 * error codes, session ids). Never logs URLs, titles, cookies or page content.
 */
function log(level, event, details = {}) {
  const fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.info;
  fn(`[PVT][bg] ${event}`, details);
}

/* ------------------------------------------------------------------------- */
/* Persistent session state (chrome.storage.session)                         */
/* ------------------------------------------------------------------------- */

function createIdleSession() {
  return {
    state: STATES.IDLE,
    sessionId: null,
    tabId: null,
    domain: null, // hostname only: never the full URL (may contain tokens)
    startedAt: null,
    activeSince: null, // timestamp of the last start/resume, null while paused
    activeMs: 0, // accumulated active (non-paused) time
    completedAt: null,
    captureStatus: CAPTURE_STATUS.NOT_STARTED,
    capture: emptyCaptureStats(), // real numbers reported by the capture engine
    audioDiscarded: false,
    transcription: emptyTranscription(),
    lastError: null, // { code, message } — our own messages only
    config: { ...DEFAULT_CONFIG },
    updatedAt: Date.now()
  };
}

function emptyTranscription() {
  return {
    status: TRANSCRIPTION_STATUS.NONE,
    received: 0,
    transcribed: 0,
    failed: 0,
    expected: null,
    pendingUploads: 0,
    uploadedSegments: 0,
    language: null,
    transcriptFile: null,
    transcriptPath: null,
    error: null // { code, message }
  };
}

function emptyCaptureStats() {
  return {
    capturedSamples: 0,
    sampleRate: 16000,
    completedSegments: 0,
    savedSegments: 0,
    savedBytes: 0,
    currentSegmentSamples: 0,
    segmentSamples: 960000
  };
}

/** Copies only known numeric fields from an engine report. */
function sanitizeStats(stats, previous) {
  const base = { ...emptyCaptureStats(), ...(previous || {}) };
  if (!stats || typeof stats !== 'object') return base;
  for (const key of Object.keys(emptyCaptureStats())) {
    if (Number.isFinite(stats[key]) && stats[key] >= 0) base[key] = stats[key];
  }
  return base;
}

async function loadSession() {
  const stored = await chrome.storage.session.get(STORAGE_KEY);
  const session = stored[STORAGE_KEY];
  if (!session || !Object.prototype.hasOwnProperty.call(TRANSITIONS, session.state)) {
    return createIdleSession();
  }
  return session;
}

async function saveSession(session) {
  const next = { ...session, updatedAt: Date.now() };
  await chrome.storage.session.set({ [STORAGE_KEY]: next });
  return next;
}

function canTransition(from, to) {
  return Boolean(TRANSITIONS[from] && TRANSITIONS[from].includes(to));
}

/** Validates and persists a state change. Throws on an illegal transition. */
async function transition(session, to, patch = {}) {
  if (!canTransition(session.state, to)) {
    throw new PvtError('INVALID_TRANSITION', `Cannot move from ${session.state} to ${to}.`);
  }
  const next = await saveSession({ ...session, ...patch, state: to });
  log('info', 'state', { from: session.state, to, sessionId: next.sessionId });
  return next;
}

function elapsedMs(session, now = Date.now()) {
  return session.activeMs + (session.activeSince ? Math.max(0, now - session.activeSince) : 0);
}

/** Shape returned to the popup. Adds derived fields, never adds sensitive data. */
function publicView(session) {
  return {
    ...session,
    elapsedMs: elapsedMs(session),
    backendStatus: backendHealth.status,
    backendModel: backendHealth.model,
    backendModelState: backendHealth.modelState || null,
    isActive: ACTIVE_STATES.includes(session.state)
  };
}

/* ------------------------------------------------------------------------- */
/* Serialisation                                                              */
/* ------------------------------------------------------------------------- */

/**
 * Commands are async (storage + offscreen round trips). Without serialisation a
 * double click on "Start" could interleave two read-modify-write cycles and
 * create two sessions. Every state-changing operation runs through this queue.
 */
let queue = Promise.resolve();
function runExclusive(task) {
  const result = queue.then(() => task());
  queue = result.catch(() => undefined);
  return result;
}

/* ------------------------------------------------------------------------- */
/* Tab validation                                                             */
/* ------------------------------------------------------------------------- */

const BLOCKED_HOSTS = Object.freeze(['chromewebstore.google.com']);

/**
 * Checks the tab can be used for a session.
 *
 * The extension only has "activeTab", so tab.url/title are readable only after
 * the user clicked the toolbar icon on that tab. If the URL is missing we refuse
 * rather than guess. Only the hostname is kept.
 */
async function validateTab(tabId) {
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch (_err) {
    throw new PvtError('TAB_NOT_FOUND', 'The selected tab no longer exists.');
  }
  if (!tab.url) {
    throw new PvtError(
      'TAB_ACCESS_DENIED',
      'No access to this tab. Click the PVT toolbar icon while the video tab is active.'
    );
  }
  let url;
  try {
    url = new URL(tab.url);
  } catch (_err) {
    throw new PvtError('UNSUPPORTED_PAGE', 'This page cannot be used for transcription.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new PvtError('UNSUPPORTED_PAGE', 'Only regular web pages (http/https) can be used.');
  }
  if (
    BLOCKED_HOSTS.includes(url.hostname) ||
    (url.hostname === 'chrome.google.com' && url.pathname.startsWith('/webstore'))
  ) {
    throw new PvtError('UNSUPPORTED_PAGE', 'Chrome does not allow capturing this page.');
  }
  return { tabId: tab.id, domain: url.hostname, title: typeof tab.title === 'string' ? tab.title.slice(0, 200) : '', audible: Boolean(tab.audible) };
}

/** Capability check only. Phase 1 does not request a capture stream. */
function assertCaptureApiAvailable() {
  if (!chrome.tabCapture || typeof chrome.tabCapture.getMediaStreamId !== 'function') {
    throw new PvtError('CAPTURE_UNAVAILABLE', 'chrome.tabCapture is not available in this browser.');
  }
  if (!chrome.offscreen || typeof chrome.offscreen.createDocument !== 'function') {
    throw new PvtError('OFFSCREEN_UNAVAILABLE', 'chrome.offscreen is not available in this browser.');
  }
}

/* ------------------------------------------------------------------------- */
/* Offscreen document                                                         */
/* ------------------------------------------------------------------------- */

let creatingOffscreen = null; // de-duplicates concurrent createDocument calls

async function hasOffscreenDocument() {
  // runtime.getContexts (Chrome 116+) is the supported way to check whether the
  // single allowed offscreen document already exists.
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_PATH)]
  });
  return contexts.length > 0;
}

async function ensureOffscreenDocument() {
  if (await hasOffscreenDocument()) return;
  if (!creatingOffscreen) {
    // USER_MEDIA is the reason Chrome requires for consuming a tabCapture
    // stream in Phase 2. An extension can have only one offscreen document.
    creatingOffscreen = chrome.offscreen
      .createDocument({
        url: OFFSCREEN_PATH,
        reasons: [chrome.offscreen.Reason.USER_MEDIA],
        justification: 'Hosts the tab audio capture lifecycle for local transcription.'
      })
      .finally(() => {
        creatingOffscreen = null;
      });
  }
  await creatingOffscreen;
}

async function closeOffscreenDocument() {
  try {
    if (await hasOffscreenDocument()) await chrome.offscreen.closeDocument();
  } catch (err) {
    log('warn', 'offscreen-close-failed', { message: String(err && err.message) });
  }
}

/** Sends a command to the offscreen document and validates its reply. */
async function sendToOffscreen(type, payload = {}, timeoutMs = OFFSCREEN_MESSAGE_TIMEOUT_MS) {
  const request = chrome.runtime.sendMessage({ target: 'offscreen', type, payload });
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new PvtError('OFFSCREEN_TIMEOUT', 'The capture context did not respond.')),
      timeoutMs
    );
  });
  let response;
  try {
    response = await Promise.race([request, timeout]);
  } catch (err) {
    if (err instanceof PvtError) throw err;
    throw new PvtError('OFFSCREEN_UNREACHABLE', 'The capture context is not reachable.');
  } finally {
    clearTimeout(timer);
  }
  if (!response || typeof response !== 'object' || typeof response.ok !== 'boolean') {
    throw new PvtError('OFFSCREEN_BAD_RESPONSE', 'Invalid response from the capture context.');
  }
  if (!response.ok) {
    const e = response.error || {};
    throw new PvtError(
      typeof e.code === 'string' ? e.code : 'OFFSCREEN_ERROR',
      typeof e.message === 'string' ? e.message : 'The capture context reported an error.'
    );
  }
  return response;
}

/* ------------------------------------------------------------------------- */
/* Command handlers                                                           */
/* ------------------------------------------------------------------------- */

function rejectIfActive(session) {
  if (ACTIVE_STATES.includes(session.state)) {
    throw new PvtError(
      'SESSION_ALREADY_ACTIVE',
      `A session is already ${session.state.toLowerCase()}${session.domain ? ` on ${session.domain}` : ''}.`
    );
  }
}

async function handlePrepare({ tabId }) {
  const session = await loadSession();
  // Opening the popup never disturbs an active, completed or failed session.
  if (session.state !== STATES.IDLE && session.state !== STATES.READY) {
    return { session };
  }
  try {
    const tab = await validateTab(tabId);
    const next = await transition(session, STATES.READY, { tabId: tab.tabId, domain: tab.domain });
    return { session: next, tab: { audible: tab.audible } };
  } catch (err) {
    // An unusable tab is not a session error: drop back to IDLE and report it.
    const next = session.state === STATES.READY ? await transition(session, STATES.IDLE, createIdleSession()) : session;
    return { session: next, tabError: toErrorObject(err) };
  }
}

/**
 * Obtains a tab-capture stream id. It is short-lived and single-use, so it is
 * requested only after the offscreen document exists, immediately before the
 * offscreen document consumes it.
 */
async function getTabStreamId(tabId) {
  try {
    return await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
  } catch (err) {
    const msg = String((err && err.message) || '');
    if (/active stream/i.test(msg)) {
      throw new PvtError('TAB_CAPTURE_FAILED', 'This tab is already being captured (by PVT or another extension).');
    }
    if (/invoked|activeTab|Chrome pages/i.test(msg)) {
      throw new PvtError(
        'TAB_CAPTURE_FAILED',
        'Chrome has not authorised capture of this tab. Click the PVT toolbar icon on the video tab, then Start.'
      );
    }
    throw new PvtError('TAB_CAPTURE_FAILED', 'Chrome could not capture this tab.');
  }
}

async function handleStart({ tabId }) {
  let session = await loadSession();
  rejectIfActive(session);
  assertCaptureApiAvailable();

  const tab = await validateTab(tabId);
  const fresh = { ...createIdleSession(), state: session.state };
  session = await transition(session, STATES.READY, { ...fresh, tabId: tab.tabId, domain: tab.domain });

  const sessionId = crypto.randomUUID();
  session = await transition(session, STATES.STARTING, { sessionId });

  let backendSession = false;
  try {
    // The transcript is the product: refuse to record if nothing can transcribe it.
    await requireBackend();
    await self.PvtBackend.startSession({
      session_id: sessionId,
      title: tab.title,
      domain: tab.domain,
      language: session.config.language || 'auto',
      started_at: Date.now()
    }).catch((err) => {
      throw toPvtError(err);
    });
    backendSession = true;
    await ensureOffscreenDocument();
    const streamId = await getTabStreamId(tab.tabId);
    const reply = await sendToOffscreen(
      'OFFSCREEN_START',
      { sessionId, streamId, domain: tab.domain, token: await self.PvtBackend.getToken() },
      OFFSCREEN_START_TIMEOUT_MS
    );
    const now = Date.now();
    return {
      session: await transition(session, STATES.RECORDING, {
        startedAt: now,
        activeSince: now,
        activeMs: 0,
        captureStatus: CAPTURE_STATUS.CAPTURING,
        capture: sanitizeStats(reply.stats),
        transcription: { ...emptyTranscription(), status: TRANSCRIPTION_STATUS.LIVE }
      })
    };
  } catch (err) {
    await closeOffscreenDocument();
    if (backendSession) self.PvtBackend.discard(sessionId).catch(() => undefined);
    await transition(session, STATES.ERROR, {
      lastError: toErrorObject(err),
      activeSince: null,
      captureStatus: CAPTURE_STATUS.FAILED
    });
    throw err;
  }
}

async function handlePause() {
  const session = await loadSession();
  if (session.state === STATES.PAUSED) {
    throw new PvtError('ALREADY_PAUSED', 'The session is already paused.');
  }
  if (session.state !== STATES.RECORDING) {
    throw new PvtError('NO_ACTIVE_SESSION', 'There is no running session to pause.');
  }
  const reply = await guardedOffscreenCommand(session, 'OFFSCREEN_PAUSE');
  self.PvtBackend.pause(session.sessionId).catch(() => undefined);
  const now = Date.now();
  return {
    session: await transition(session, STATES.PAUSED, {
      activeMs: elapsedMs(session, now),
      activeSince: null,
      captureStatus: CAPTURE_STATUS.PAUSED,
      capture: sanitizeStats(reply.stats, session.capture)
    })
  };
}

async function handleResume() {
  const session = await loadSession();
  if (session.state === STATES.RECORDING) {
    throw new PvtError('NOT_PAUSED', 'The session is not paused.');
  }
  if (session.state !== STATES.PAUSED) {
    throw new PvtError('NO_ACTIVE_SESSION', 'There is no paused session to resume.');
  }
  const reply = await guardedOffscreenCommand(session, 'OFFSCREEN_RESUME');
  self.PvtBackend.resume(session.sessionId).catch(() => undefined);
  return {
    session: await transition(session, STATES.RECORDING, {
      activeSince: Date.now(),
      captureStatus: CAPTURE_STATUS.CAPTURING,
      capture: sanitizeStats(reply.stats, session.capture)
    })
  };
}

async function handleStop() {
  let session = await loadSession();
  if (session.state !== STATES.RECORDING && session.state !== STATES.PAUSED) {
    throw new PvtError('NO_ACTIVE_SESSION', 'There is no active session to stop.');
  }
  const now = Date.now();
  session = await transition(session, STATES.STOPPING, {
    activeMs: elapsedMs(session, now),
    activeSince: null,
    captureStatus: CAPTURE_STATUS.FINALIZING
  });
  let reply;
  try {
    // Resolves only after the final partial segment is written to IndexedDB.
    reply = await sendToOffscreen('OFFSCREEN_STOP', { sessionId: session.sessionId }, OFFSCREEN_STOP_TIMEOUT_MS);
  } catch (err) {
    await closeOffscreenDocument();
    const failed = await transition(session, STATES.ERROR, {
      lastError: toErrorObject(err),
      captureStatus: CAPTURE_STATUS.INTERRUPTED
    });
    await handOff(failed).catch(() => undefined); // segments already sent are still transcribed
    throw err;
  }
  await closeOffscreenDocument();
  session = await transition(session, STATES.COMPLETED, {
    completedAt: Date.now(),
    captureStatus: CAPTURE_STATUS.SAVED,
    capture: sanitizeStats(reply.stats, session.capture)
  });
  return { session: await handOff(session) };
}

async function handleReset() {
  const session = await loadSession();
  if (session.state === STATES.IDLE || session.state === STATES.READY) {
    return { session };
  }
  if (session.state !== STATES.COMPLETED && session.state !== STATES.ERROR) {
    throw new PvtError('SESSION_ALREADY_ACTIVE', 'Stop the active session before starting a new one.');
  }
  await closeOffscreenDocument();
  // Reset clears the popup only. Transcription continues in the backend, and
  // audio still waiting in the outbox keeps being retried (flushOutbox) until
  // the backend has it; the user can Discard instead.
  return { session: await transition(session, STATES.IDLE, createIdleSession()) };
}

/**
 * Cancels a finished session: deletes its temporary audio here (outbox) and in
 * the backend, and its partial text. A transcript that was already written is
 * not touched.
 */
async function handleDiscardAudio({ sessionId }) {
  const session = await loadSession();
  if (session.sessionId === sessionId && ACTIVE_STATES.includes(session.state)) {
    throw new PvtError('SESSION_ALREADY_ACTIVE', 'Stop the session before discarding its audio.');
  }
  try {
    await self.PvtAudioStore.deleteSession(sessionId);
  } catch (err) {
    throw new PvtError('STORAGE_FAILED', 'Could not delete the local audio.');
  }
  let backendDeleted = true;
  if (!(session.sessionId === sessionId && session.transcription && session.transcription.status === TRANSCRIPTION_STATUS.DONE)) {
    backendDeleted = await self.PvtBackend.discard(sessionId).then(
      () => true,
      () => false
    );
  }
  log('info', 'audio-discarded', { sessionId, backendDeleted });
  if (session.sessionId === sessionId) {
    const t = session.transcription || emptyTranscription();
    return {
      session: await saveSession({
        ...session,
        audioDiscarded: true,
        transcription:
          t.status === TRANSCRIPTION_STATUS.DONE
            ? t
            : {
                ...t,
                status: TRANSCRIPTION_STATUS.FAILED,
                pendingUploads: 0,
                error: backendDeleted
                  ? { code: 'DISCARDED', message: 'Discarded: temporary audio deleted, no transcript.' }
                  : { code: 'DISCARDED', message: 'Discarded here. Start the backend once so it can delete its copy too.' }
              }
      })
    };
  }
  return { session };
}

/* ------------------------------------------------------------------------- */
/* Backend hand-off and transcription status (Phase 3)                        */
/* ------------------------------------------------------------------------- */

function toPvtError(err) {
  if (err instanceof PvtError) return err;
  if (err && typeof err.code === 'string') return new PvtError(err.code, String(err.message || 'Backend error.').slice(0, 300));
  return new PvtError('BACKEND_ERROR', 'Unexpected backend error.');
}

async function checkBackend() {
  try {
    const h = await self.PvtBackend.health();
    const ok = h && h.status === 'ok';
    backendHealth = {
      status: !ok ? 'ERROR' : h.authorized ? 'CONNECTED' : 'UNAUTHORIZED',
      model: h && h.model && typeof h.model.model === 'string' ? h.model.model.slice(0, 40) : null,
      modelState: h && h.model && typeof h.model.state === 'string' ? h.model.state : null,
      checkedAt: Date.now()
    };
  } catch (_err) {
    backendHealth = { status: 'NOT_RUNNING', model: null, modelState: null, checkedAt: Date.now() };
  }
  return backendHealth;
}

async function requireBackend() {
  const h = await checkBackend();
  if (h.status === 'NOT_RUNNING') {
    throw new PvtError('BACKEND_UNAVAILABLE', 'The local transcription backend is not running. Start it (start-backend), then click Start again.');
  }
  if (h.status === 'UNAUTHORIZED') {
    throw new PvtError('BACKEND_UNAUTHORIZED', 'Backend token missing or wrong. Paste the token under Configuration.');
  }
  if (h.status !== 'CONNECTED') throw new PvtError('BACKEND_ERROR', 'The local backend is not healthy.');
}

/**
 * Uploads what is left in the outbox for one finished session; when nothing is
 * left, tells the backend the session is complete and deletes the local
 * session record. Returns { pending, stopped, error }.
 */
async function flushSession(sessionId, timeoutMs = 10000, fallback = null) {
  const store = self.PvtAudioStore;
  const record = await store.getSession(sessionId);
  if (!record) {
    // Already handed off (or the local record was lost): the hand-off may
    // still be due, and /stop is idempotent, so repeat it when we know the counts.
    if (!fallback) return { pending: 0, stopped: true, error: null };
    try {
      await self.PvtBackend.stop(sessionId, fallback.expected, fallback.seconds);
      return { pending: 0, stopped: true, error: null };
    } catch (e) {
      return { pending: 0, stopped: false, error: toErrorObject(toPvtError(e)) };
    }
  }
  const uploader = new self.PvtUploader.SegmentUploader({ sessionId });
  let pending;
  try {
    pending = await uploader.drain(timeoutMs);
  } finally {
    uploader.dispose();
  }
  const err = uploader.lastError;
  if (pending > 0) return { pending, stopped: false, error: err ? toErrorObject(toPvtError(err)) : null };
  try {
    await self.PvtBackend.stop(sessionId, record.segment_count, record.total_duration || 0);
  } catch (e) {
    // No audio is left here; if the backend permanently refuses this session
    // (unknown/invalid), the empty local record is useless: drop it.
    if (e && e.permanent) await store.deleteSession(sessionId).catch(() => undefined);
    return { pending: 0, stopped: false, error: toErrorObject(toPvtError(e)) };
  }
  await store.deleteSession(sessionId); // only the (now empty) session record remains
  log('info', 'handed-off', { sessionId, segments: record.segment_count });
  return { pending: 0, stopped: true, error: null };
}

/** Retries every finished session still in the outbox (oldest first). */
let flushing = null;
function flushOutbox(excludeId) {
  if (flushing) return flushing;
  flushing = (async () => {
    const sessions = await self.PvtAudioStore.listSessions();
    const results = {};
    for (const rec of sessions.sort((a, b) => (a.started_at || 0) - (b.started_at || 0))) {
      if (rec.session_id === excludeId || rec.status === 'recording') continue;
      results[rec.session_id] = await flushSession(rec.session_id).catch((e) => ({
        pending: -1,
        stopped: false,
        error: toErrorObject(toPvtError(e))
      }));
    }
    return results;
  })().finally(() => {
    flushing = null;
  });
  return flushing;
}

/** After capture ended (stop, error or tab close): hand the session to the backend. */
async function handOff(session) {
  if (!session.sessionId || session.captureStatus === CAPTURE_STATUS.FAILED) return session;
  // The engine already tried for 15 s; one quick attempt here, then the outbox retries.
  const c = session.capture || emptyCaptureStats();
  const fallback = { expected: c.savedSegments || 0, seconds: (c.capturedSamples || 0) / (c.sampleRate || 16000) };
  const r = await flushSession(session.sessionId, 3000, fallback).catch((e) => ({
    pending: -1,
    stopped: false,
    error: toErrorObject(toPvtError(e))
  }));
  const t = { ...(session.transcription || emptyTranscription()) };
  t.pendingUploads = Math.max(0, r.pending);
  t.uploadedSegments = Math.max(0, (c.savedSegments || 0) - t.pendingUploads);
  t.error = r.error;
  t.status = r.stopped ? TRANSCRIPTION_STATUS.TRANSCRIBING : TRANSCRIPTION_STATUS.UPLOAD_PENDING;
  return saveSession({ ...session, transcription: t });
}

/** Asks the backend how the transcript of the current session is going. */
async function refreshTranscription(session) {
  const t = { ...(session.transcription || emptyTranscription()) };
  if (!session.sessionId || t.status === TRANSCRIPTION_STATUS.NONE || t.status === TRANSCRIPTION_STATUS.DONE) return session;
  if (session.audioDiscarded) return session;
  if (t.status === TRANSCRIPTION_STATUS.UPLOAD_PENDING) {
    const c = session.capture || emptyCaptureStats();
    const fallback = { expected: c.savedSegments || 0, seconds: (c.capturedSamples || 0) / (c.sampleRate || 16000) };
    const r = await flushSession(session.sessionId, 3000, fallback).catch((e) => ({ pending: -1, stopped: false, error: toErrorObject(toPvtError(e)) }));
    t.pendingUploads = Math.max(0, r.pending);
    t.uploadedSegments = Math.max(0, (c.savedSegments || 0) - t.pendingUploads);
    t.error = r.error;
    if (!r.stopped) return saveSession({ ...session, transcription: t });
    t.status = TRANSCRIPTION_STATUS.TRANSCRIBING;
  }
  try {
    const st = await self.PvtBackend.status(session.sessionId);
    const num = (v) => (Number.isFinite(v) && v >= 0 ? v : 0);
    t.received = num(st.received ?? st.segments);
    t.transcribed = num(st.transcribed);
    t.failed = num(st.failed);
    t.expected = Number.isFinite(st.expected) ? st.expected : Number.isFinite(st.segments) ? st.segments : t.expected;
    t.language = typeof st.language === 'string' ? st.language.slice(0, 12) : t.language;
    t.error = null;
    if (st.status === 'done') {
      t.status = TRANSCRIPTION_STATUS.DONE;
      t.transcriptFile = typeof st.transcript_file === 'string' ? st.transcript_file.slice(0, 200) : null;
      t.transcriptPath = typeof st.transcript_path === 'string' ? st.transcript_path.slice(0, 500) : null;
      t.pendingUploads = 0;
    } else if (st.status === 'failed') {
      t.status = TRANSCRIPTION_STATUS.FAILED;
      t.error = { code: 'TRANSCRIPTION_FAILED', message: String(st.error || 'Transcription failed.').slice(0, 300) };
    }
  } catch (e) {
    t.error = toErrorObject(toPvtError(e));
  }
  return saveSession({ ...session, transcription: t });
}

async function handleRefreshTranscription() {
  await checkBackend();
  let session = await loadSession();
  if (ACTIVE_STATES.includes(session.state)) {
    // Live progress during capture: how far the backend has got.
    if (session.state === STATES.RECORDING || session.state === STATES.PAUSED) {
      session = await refreshTranscription(session);
    }
  } else {
    session = await refreshTranscription(session);
  }
  if (backendHealth.status === 'CONNECTED') {
    flushOutbox(ACTIVE_STATES.includes(session.state) ? session.sessionId : null).catch(() => undefined);
  }
  return { session };
}

async function handleRetryUpload() {
  const h = await checkBackend();
  let session = await loadSession();
  if (h.status !== 'CONNECTED') {
    await requireBackend(); // throws the precise reason
  }
  await flushOutbox(ACTIVE_STATES.includes(session.state) ? session.sessionId : null);
  session = await loadSession();
  if (session.transcription && session.transcription.status === TRANSCRIPTION_STATUS.UPLOAD_PENDING) {
    session = await refreshTranscription(session);
  }
  return { session };
}

/** Runs an offscreen command; on failure moves the session to ERROR. */
async function guardedOffscreenCommand(session, type) {
  try {
    return await sendToOffscreen(type, { sessionId: session.sessionId });
  } catch (err) {
    // The engine saves completed segments itself before reporting; ask it to
    // finish (best effort) so the open segment is kept too.
    await sendToOffscreen('OFFSCREEN_STOP', { sessionId: session.sessionId }, OFFSCREEN_STOP_TIMEOUT_MS).catch(
      () => undefined
    );
    await closeOffscreenDocument();
    const failed = await transition(session, STATES.ERROR, {
      lastError: toErrorObject(err),
      activeMs: elapsedMs(session),
      activeSince: null,
      captureStatus: CAPTURE_STATUS.INTERRUPTED
    });
    await handOff(failed).catch(() => undefined); // what was captured is still transcribed
    throw err;
  }
}

/** Asynchronous failure reported by the engine (after it saved what it could). */
async function handleOffscreenError({ sessionId, code, message }) {
  const session = await loadSession();
  if (!ACTIVE_STATES.includes(session.state) || session.sessionId !== sessionId) {
    return { session }; // stale report from an earlier session: ignore
  }
  await closeOffscreenDocument();
  const next = await transition(session, STATES.ERROR, {
    lastError: { code, message },
    activeMs: elapsedMs(session),
    activeSince: null,
    captureStatus: CAPTURE_STATUS.INTERRUPTED
  });
  // Whatever was captured before the failure is still transcribed.
  return { session: await handOff(next) };
}

/** Real capture numbers from the engine, used by the popup. */
async function handleCaptureProgress(stats) {
  const session = await loadSession();
  if (session.sessionId !== stats.sessionId || !ACTIVE_STATES.includes(session.state)) {
    return { session };
  }
  const t = { ...(session.transcription || emptyTranscription()) };
  if ('uploadedSegments' in stats) t.uploadedSegments = stats.uploadedSegments;
  if ('pendingUploads' in stats) t.pendingUploads = stats.pendingUploads;
  if ('uploadError' in stats) {
    t.error = stats.uploadError
      ? { code: stats.uploadError, message: 'Backend not reachable: segments are kept locally and retried.' }
      : null;
  }
  return { session: await saveSession({ ...session, capture: sanitizeStats(stats, session.capture), transcription: t }) };
}

/* ------------------------------------------------------------------------- */
/* Message validation and routing                                             */
/* ------------------------------------------------------------------------- */

function validateEmptyPayload(payload) {
  if (payload !== undefined && (typeof payload !== 'object' || payload === null || Object.keys(payload).length > 0)) {
    throw new PvtError('INVALID_PAYLOAD', 'This command takes no payload.');
  }
  return {};
}

function validateTabPayload(payload) {
  if (!payload || typeof payload !== 'object' || Object.keys(payload).length !== 1) {
    throw new PvtError('INVALID_PAYLOAD', 'Expected { tabId }.');
  }
  if (!Number.isInteger(payload.tabId) || payload.tabId < 0) {
    throw new PvtError('INVALID_PAYLOAD', 'tabId must be a non-negative integer.');
  }
  return { tabId: payload.tabId };
}

function validateOffscreenErrorPayload(payload) {
  if (
    !payload ||
    typeof payload.sessionId !== 'string' ||
    typeof payload.code !== 'string' ||
    typeof payload.message !== 'string'
  ) {
    throw new PvtError('INVALID_PAYLOAD', 'Malformed offscreen error report.');
  }
  return {
    sessionId: payload.sessionId,
    code: ENGINE_ERROR_CODES.includes(payload.code) ? payload.code : 'CHUNK_PROCESSING_FAILED',
    message: payload.message.slice(0, 300)
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function validateSessionIdPayload(payload) {
  if (!payload || typeof payload !== 'object' || Object.keys(payload).length !== 1 || !UUID_RE.test(payload.sessionId)) {
    throw new PvtError('INVALID_PAYLOAD', 'Expected { sessionId }.');
  }
  return { sessionId: payload.sessionId };
}

function validateProgressPayload(payload) {
  if (!payload || typeof payload !== 'object' || typeof payload.sessionId !== 'string') {
    throw new PvtError('INVALID_PAYLOAD', 'Malformed progress report.');
  }
  // Keep only valid numeric fields; invalid ones are dropped (not zeroed) so
  // they cannot overwrite the last good values.
  const stats = { sessionId: payload.sessionId };
  for (const key of Object.keys(emptyCaptureStats())) {
    if (Number.isFinite(payload[key]) && payload[key] >= 0) stats[key] = payload[key];
  }
  for (const key of ['uploadedSegments', 'pendingUploads']) {
    if (Number.isFinite(payload[key]) && payload[key] >= 0) stats[key] = payload[key];
  }
  if (typeof payload.uploadError === 'string' && /^[A-Z_]{3,40}$/.test(payload.uploadError)) stats.uploadError = payload.uploadError;
  else if (payload.uploadError === null) stats.uploadError = null;
  return stats;
}

const HANDLERS = Object.freeze({
  GET_STATE: async () => ({ session: await loadSession() }),
  PREPARE: handlePrepare,
  START: handleStart,
  PAUSE: handlePause,
  RESUME: handleResume,
  STOP: handleStop,
  RESET: handleReset,
  DISCARD_AUDIO: handleDiscardAudio,
  CHECK_BACKEND: async () => {
    await checkBackend();
    return { session: await loadSession() };
  },
  REFRESH_TRANSCRIPTION: handleRefreshTranscription,
  RETRY_UPLOAD: handleRetryUpload,
  OFFSCREEN_ERROR: handleOffscreenError,
  CAPTURE_PROGRESS: handleCaptureProgress
});

function toErrorObject(err) {
  if (err instanceof PvtError) return { code: err.code, message: err.message };
  return { code: 'INTERNAL_ERROR', message: 'Unexpected internal error.' };
}

/**
 * Strict validation: the sender must be this extension, the message must have
 * exactly { target, type, payload? }, the type must be on the allowlist for the
 * sending page, and the payload must pass its validator.
 */
function parseMessage(message, sender) {
  if (!sender || sender.id !== chrome.runtime.id) {
    throw new PvtError('FORBIDDEN_SENDER', 'Messages are accepted from this extension only.');
  }
  const allowedKeys = ['target', 'type', 'payload'];
  if (Object.keys(message).some((k) => !allowedKeys.includes(k)) || typeof message.type !== 'string') {
    throw new PvtError('INVALID_MESSAGE', 'Malformed message.');
  }
  const senderPath = typeof sender.url === 'string' ? sender.url.split(/[?#]/)[0] : '';
  const table =
    senderPath === chrome.runtime.getURL(OFFSCREEN_PATH)
      ? OFFSCREEN_EVENTS
      : senderPath === chrome.runtime.getURL('popup.html')
        ? POPUP_COMMANDS
        : null;
  if (!table) {
    throw new PvtError('FORBIDDEN_SENDER', 'Messages are accepted from this extension\'s pages only.');
  }
  if (!Object.prototype.hasOwnProperty.call(table, message.type)) {
    throw new PvtError('UNKNOWN_COMMAND', 'Unknown command.');
  }
  return { type: message.type, payload: table[message.type](message.payload) };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Only handle messages addressed to the background. Messages for the
  // offscreen document are broadcast to all extension pages too.
  if (!message || typeof message !== 'object' || message.target !== 'background') return false;

  let parsed;
  try {
    parsed = parseMessage(message, sender);
  } catch (err) {
    log('warn', 'rejected-message', { code: err.code });
    loadSession().then(
      (session) => sendResponse({ ok: false, error: toErrorObject(err), session: publicView(session) }),
      () => sendResponse({ ok: false, error: toErrorObject(err) })
    );
    return true;
  }

  const run = parsed.type === 'GET_STATE' ? () => HANDLERS.GET_STATE() : () => HANDLERS[parsed.type](parsed.payload);
  ready
    .then(() => runExclusive(run))
    .then(
      (result) => sendResponse({ ok: true, ...result, session: publicView(result.session) }),
      async (err) => {
        log(err instanceof PvtError ? 'warn' : 'error', 'command-failed', {
          type: parsed.type,
          code: err.code || 'INTERNAL_ERROR'
        });
        let session;
        try {
          session = publicView(await loadSession());
        } catch (_e) {
          session = undefined;
        }
        sendResponse({ ok: false, error: toErrorObject(err), session });
      }
    );
  return true; // keep the channel open for the async response
});

/* ------------------------------------------------------------------------- */
/* Interruption handling                                                      */
/* ------------------------------------------------------------------------- */

// The captured tab was closed: save the remaining audio, then end the session.
chrome.tabs.onRemoved.addListener((tabId) => {
  runExclusive(async () => {
    let session = await loadSession();
    if (session.tabId !== tabId) return;
    if (session.state === STATES.RECORDING || session.state === STATES.PAUSED) {
      session = await transition(session, STATES.STOPPING, {
        activeMs: elapsedMs(session),
        activeSince: null,
        captureStatus: CAPTURE_STATUS.FINALIZING
      });
      let reply = null;
      try {
        reply = await sendToOffscreen(
          'OFFSCREEN_STOP',
          { sessionId: session.sessionId, reason: 'TAB_CLOSED' },
          OFFSCREEN_STOP_TIMEOUT_MS
        );
      } catch (_err) {
        // The engine usually notices first (the track ends with the tab) and
        // has already saved the open segment; read its final numbers.
        reply = await sendToOffscreen('OFFSCREEN_STATUS', {})
          .then((r) => ({ stats: r.stats && r.stats.stats }))
          .catch(() => null);
      }
      await closeOffscreenDocument();
      const capture = sanitizeStats(reply && reply.stats, session.capture);
      const next = await transition(session, STATES.ERROR, {
        lastError: {
          code: 'TAB_CLOSED',
          message: `The video tab was closed. ${capture.savedSegments} segment(s) captured; the transcript is still produced.`
        },
        captureStatus: CAPTURE_STATUS.INTERRUPTED,
        capture
      });
      await handOff(next);
    } else if (ACTIVE_STATES.includes(session.state)) {
      // STARTING / STOPPING: the running command will fail or finish on its own.
    } else if (session.state === STATES.READY) {
      await transition(session, STATES.IDLE, createIdleSession());
    }
  }).catch((err) => log('error', 'tab-removed-handler-failed', { code: err.code }));
});

/** Asks the offscreen engine what it is doing (used after a worker restart). */
async function engineMatches(session) {
  try {
    const reply = await sendToOffscreen('OFFSCREEN_STATUS', {});
    const st = reply.stats || {};
    const expected = session.state === STATES.PAUSED ? 'paused' : 'recording';
    return st.sessionId === session.sessionId && st.phase === expected;
  } catch (_err) {
    return false;
  }
}

/**
 * Runs every time the worker starts (install, browser start, or wake-up after
 * suspension).
 *   - STARTING/STOPPING in storage: the previous worker died mid-operation.
 *   - RECORDING/PAUSED: the offscreen engine keeps running while the worker is
 *     suspended, so the session continues if the engine confirms it.
 *   - Sessions still marked "recording" in IndexedDB that are not the active
 *     one were cut off by a browser shutdown/crash: mark them interrupted
 *     (their completed segments are kept; the open in-memory segment is lost).
 */
async function recoverSession() {
  const session = await loadSession();
  if (session.state === STATES.STARTING || session.state === STATES.STOPPING) {
    if (session.state === STATES.STOPPING && (await hasOffscreenDocument())) {
      await sendToOffscreen('OFFSCREEN_STOP', { sessionId: session.sessionId }, OFFSCREEN_STOP_TIMEOUT_MS).catch(
        () => undefined
      );
    }
    await closeOffscreenDocument();
    await transition(session, STATES.ERROR, {
      lastError: { code: 'INTERRUPTED', message: 'The session was interrupted. Completed segments were kept.' },
      activeSince: null,
      captureStatus: CAPTURE_STATUS.INTERRUPTED
    });
  } else if (session.state === STATES.RECORDING || session.state === STATES.PAUSED) {
    if (!(await hasOffscreenDocument()) || !(await engineMatches(session))) {
      await closeOffscreenDocument();
      await transition(session, STATES.ERROR, {
        lastError: { code: 'CAPTURE_CONTEXT_LOST', message: 'The capture engine stopped unexpectedly.' },
        activeMs: elapsedMs(session),
        activeSince: null,
        captureStatus: CAPTURE_STATUS.INTERRUPTED
      });
    }
  }
  const current = await loadSession();
  const activeId = ACTIVE_STATES.includes(current.state) ? current.sessionId : null;
  try {
    const n = await self.PvtAudioStore.markOrphansInterrupted(activeId);
    if (n) log('info', 'orphan-sessions-marked', { count: n });
  } catch (_err) {
    log('warn', 'orphan-scan-failed', {});
  }
  // Interrupted sessions (worker died mid-operation) still get their transcript.
  if (current.state === STATES.ERROR && current.transcription && current.transcription.status === TRANSCRIPTION_STATUS.LIVE) {
    await handOff(current).catch(() => undefined);
  }
  // Hand over anything left in the outbox by an earlier crash or a backend outage.
  flushOutbox(activeId).catch(() => undefined);
}

const ready = runExclusive(recoverSession).catch((err) =>
  log('error', 'recovery-failed', { code: err.code || 'INTERNAL_ERROR' })
);
