/**
 * Private Video Transcriber (PVT) — popup controller (Phases 1-3).
 *
 * The popup is stateless: it is destroyed every time it closes. It reads the
 * session from the service worker (and live updates from chrome.storage.session)
 * and sends user commands. All decisions about state live in background.js.
 *
 * Chrome API decisions:
 *   - Tab title/URL are read with chrome.tabs.query. This works because the
 *     "activeTab" permission is granted when the user clicks the toolbar icon;
 *     no "tabs" or host permission is requested.
 *   - "Video status" uses tab.audible, which needs no extra permission and no
 *     script injection into the page.
 *   - All text is written with textContent (never innerHTML) because tab titles
 *     are untrusted page content.
 *   - Phase 2: every capture number shown (duration, segments, bytes) comes from
 *     the capture engine via the service worker. The popup never estimates or
 *     simulates them.
 *   - Phase 3: the popup shows how far the transcript is (polled from the local
 *     backend through the service worker every 3 s while open) and where the
 *     Markdown file was saved. There is no audio player: audio is temporary.
 *     The backend token is saved here to chrome.storage.local (this device only).
 */
'use strict';

const STORAGE_KEY = 'pvtSession';
const POLL_MS = 3000;

const els = {
  tabTitle: document.getElementById('tab-title'),
  tabDomain: document.getElementById('tab-domain'),
  videoStatus: document.getElementById('video-status'),
  start: document.getElementById('btn-start'),
  pause: document.getElementById('btn-pause'),
  resume: document.getElementById('btn-resume'),
  stop: document.getElementById('btn-stop'),
  reset: document.getElementById('btn-reset'),
  message: document.getElementById('message'),
  backendStatus: document.getElementById('backend-status'),
  sessionStatus: document.getElementById('session-status'),
  captureStatus: document.getElementById('capture-status'),
  capturedDuration: document.getElementById('captured-duration'),
  segmentCount: document.getElementById('segment-count'),
  storageStatus: document.getElementById('storage-status'),
  segmentText: document.getElementById('segment-progress-text'),
  segmentBar: document.getElementById('segment-progress-bar'),
  segmentProgress: document.getElementById('segment-progress'),
  transcriptStatus: document.getElementById('transcript-status'),
  retry: document.getElementById('btn-retry'),
  copyPath: document.getElementById('btn-copy-path'),
  discard: document.getElementById('btn-discard'),
  tokenForm: document.getElementById('token-form'),
  tokenInput: document.getElementById('token-input')
};

const view = {
  tab: null, // the active tab when the popup opened
  tabError: null, // why this tab cannot be used, if it cannot
  session: null, // last session snapshot from the background
  busy: false, // a command is in flight
  confirmDiscard: false // two-step confirmation for Discard audio
};

/* ------------------------------------------------------------------------- */
/* Messaging                                                                  */
/* ------------------------------------------------------------------------- */

async function send(type, payload) {
  const message = payload === undefined ? { target: 'background', type } : { target: 'background', type, payload };
  try {
    const response = await chrome.runtime.sendMessage(message);
    if (!response || typeof response.ok !== 'boolean') {
      return { ok: false, error: { code: 'NO_RESPONSE', message: 'The extension did not respond.' } };
    }
    return response;
  } catch (_err) {
    return { ok: false, error: { code: 'UNREACHABLE', message: 'The extension background is not reachable.' } };
  }
}

/* ------------------------------------------------------------------------- */
/* Rendering                                                                  */
/* ------------------------------------------------------------------------- */

function formatDuration(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = String(Math.floor(total / 3600)).padStart(2, '0');
  const m = String(Math.floor((total % 3600) / 60)).padStart(2, '0');
  const s = String(total % 60).padStart(2, '0');
  return `${h}:${m}:${s}`;
}

function formatShort(seconds) {
  const total = Math.max(0, Math.floor(seconds));
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

function showMessage(text, kind = 'muted') {
  if (!text) {
    els.message.hidden = true;
    els.message.textContent = '';
    return;
  }
  els.message.hidden = false;
  els.message.dataset.kind = kind;
  els.message.textContent = text;
}

function renderTab() {
  const tab = view.tab;
  if (!tab) {
    els.tabTitle.textContent = 'No active tab';
    els.tabDomain.textContent = '—';
    els.videoStatus.textContent = '—';
    return;
  }
  els.tabTitle.textContent = tab.title || 'Unavailable';
  els.tabTitle.title = tab.title || '';
  let domain = 'Unavailable';
  if (tab.url) {
    try {
      const url = new URL(tab.url);
      domain = url.hostname || url.protocol.replace(':', '');
    } catch (_e) {
      /* keep "Unavailable" */
    }
  }
  els.tabDomain.textContent = domain;
  if (tab.mutedInfo && tab.mutedInfo.muted) {
    els.videoStatus.textContent = 'Tab muted';
  } else {
    els.videoStatus.textContent = tab.audible ? 'Audio playing' : 'No audio detected';
  }
}

const CAPTURE_LABELS = Object.freeze({
  NOT_STARTED: 'Not started',
  CAPTURING: 'Capturing tab audio',
  PAUSED: 'Paused (not capturing)',
  FINALIZING: 'Finishing last segment…',
  SAVED: 'Stopped · all audio captured',
  INTERRUPTED: 'Interrupted · captured part kept',
  FAILED: 'Failed'
});

const BACKEND_LABELS = Object.freeze({
  CONNECTED: ['Connected', 'pill-ok'],
  UNAUTHORIZED: ['Token needed', 'pill-warn'],
  NOT_RUNNING: ['Not running', 'pill-bad'],
  ERROR: ['Error', 'pill-bad'],
  UNKNOWN: ['Checking…', 'pill-muted']
});

function renderBackend(s) {
  const [label, cls] = BACKEND_LABELS[s.backendStatus] || BACKEND_LABELS.UNKNOWN;
  let text = label;
  if (s.backendStatus === 'CONNECTED' && s.backendModel) {
    text += ` · ${s.backendModel}${s.backendModelState && s.backendModelState !== 'ready' ? ` (${s.backendModelState})` : ''}`;
  }
  els.backendStatus.textContent = text;
  els.backendStatus.className = `pill ${cls}`;
}

function transcriptText(t) {
  const n = (v) => (Number.isFinite(v) ? v : 0);
  switch (t.status) {
    case 'LIVE':
      return `Live · ${n(t.transcribed)} of ${n(t.uploadedSegments) || n(t.received)} min transcribed`;
    case 'UPLOAD_PENDING':
      return `Waiting for backend · ${n(t.pendingUploads)} segment(s) queued`;
    case 'TRANSCRIBING': {
      const total = Number.isFinite(t.expected) ? t.expected : n(t.received);
      return `Transcribing · ${n(t.transcribed) + n(t.failed)} of ${total}`;
    }
    case 'DONE':
      return `Saved · ${t.transcriptFile || 'transcript.md'}`;
    case 'FAILED':
      return (t.error && t.error.message) || 'Failed';
    default:
      return '—';
  }
}

function renderCapture(s) {
  const c = s.capture || {};
  const rate = c.sampleRate || 16000;
  const segSamples = c.segmentSamples || rate * 60;
  els.captureStatus.textContent = CAPTURE_LABELS[s.captureStatus] || s.captureStatus || '—';
  els.capturedDuration.textContent = formatDuration(((c.capturedSamples || 0) / rate) * 1000);
  const t = s.transcription || {};
  const saved = c.savedSegments || 0;
  const sent = t.uploadedSegments || 0;
  els.segmentCount.textContent = saved ? `${saved} captured · ${Math.min(sent, saved)} sent` : '0';
  const pending = t.pendingUploads || 0;
  if (s.audioDiscarded) els.storageStatus.textContent = 'Discarded';
  else if (pending > 0) els.storageStatus.textContent = `${pending} segment(s) waiting locally`;
  else if (t.status === 'DONE') els.storageStatus.textContent = 'Deleted';
  else if (saved > 0) els.storageStatus.textContent = 'With backend until transcribed';
  else els.storageStatus.textContent = 'None';
  // The segment bar only matters while capturing; hiding it keeps the popup under 600 px.
  els.segmentProgress.hidden = !['RECORDING', 'PAUSED', 'STOPPING'].includes(s.state);
  const current = (c.currentSegmentSamples || 0) / rate;
  els.segmentText.textContent = `${formatShort(current)} / ${formatShort(segSamples / rate)}`;
  els.segmentBar.style.width = `${Math.min(100, ((c.currentSegmentSamples || 0) / segSamples) * 100).toFixed(1)}%`;
}

function renderSession() {
  const s = view.session;
  if (!s) return;

  els.sessionStatus.textContent = s.state;
  els.sessionStatus.dataset.state = s.state;
  renderBackend(s);
  renderCapture(s);
  const t = s.transcription || {};
  els.transcriptStatus.textContent = transcriptText(t);
  els.transcriptStatus.title = t.status === 'DONE' && t.transcriptPath ? t.transcriptPath : els.transcriptStatus.textContent;

  const sameTab = view.tab && s.tabId === view.tab.id;
  const active = ['STARTING', 'RECORDING', 'PAUSED', 'STOPPING'].includes(s.state);
  const tabUsable = view.tab && !view.tabError;
  const finished = s.state === 'COMPLETED' || s.state === 'ERROR';
  const tStatus = (s.transcription && s.transcription.status) || 'NONE';
  const cancellable = Boolean(s.sessionId) && !s.audioDiscarded && ['UPLOAD_PENDING', 'TRANSCRIBING'].includes(tStatus);

  // Button availability mirrors the background state machine. The background
  // still validates every command; this only prevents obviously invalid clicks.
  els.start.disabled = view.busy || active || !tabUsable;
  els.pause.disabled = view.busy || s.state !== 'RECORDING';
  els.resume.disabled = view.busy || s.state !== 'PAUSED';
  els.stop.disabled = view.busy || !(s.state === 'RECORDING' || s.state === 'PAUSED');
  els.reset.hidden = !finished;
  els.reset.disabled = view.busy;
  els.discard.hidden = !(finished && cancellable);
  els.discard.disabled = view.busy;
  els.discard.textContent = view.confirmDiscard ? 'Confirm: delete audio, no transcript' : 'Discard';
  els.retry.hidden = !(finished && tStatus === 'UPLOAD_PENDING');
  els.retry.disabled = view.busy;
  els.copyPath.hidden = !(tStatus === 'DONE' && s.transcription.transcriptPath);

  // Contextual message (errors from commands are shown by runCommand instead).
  const c = s.capture || {};
  const savedText = `${c.savedSegments || 0} segment(s), ${formatDuration(((c.capturedSamples || 0) / (c.sampleRate || 16000)) * 1000)}`;
  if (s.state === 'ERROR' && s.lastError) {
    showMessage(`Session error: ${s.lastError.message}`, 'error');
  } else if (active && !sameTab) {
    showMessage(`A session is running on another tab${s.domain ? ` (${s.domain})` : ''}.`, 'info');
  } else if (s.state === 'STARTING') {
    showMessage('Starting capture…', 'info');
  } else if (s.state === 'RECORDING') {
    showMessage(
      t.error ? `${t.error.message}` : 'Capturing and transcribing locally. Keep the video tab open.',
      t.error ? 'error' : 'info'
    );
  } else if (s.state === 'PAUSED') {
    showMessage('Paused: the video plays, audio is not recorded.', 'info');
  } else if (s.state === 'STOPPING') {
    showMessage('Finishing the last segment and handing it to the backend…', 'info');
  } else if (s.state === 'COMPLETED') {
    if (s.audioDiscarded) showMessage('Session discarded. No transcript was made.', 'info');
    else if (t.status === 'DONE') showMessage('Transcript saved. Temporary audio deleted.', 'info');
    else if (t.status === 'UPLOAD_PENDING')
      showMessage(
        `${t.error && t.error.code === 'BACKEND_UNAUTHORIZED' ? 'Backend token needed' : t.error && t.error.code !== 'BACKEND_UNAVAILABLE' ? t.error.message : 'Backend not running'} · audio kept here until sent.`,
        'error'
      );
    else if (t.status === 'FAILED') showMessage(`Transcription failed: ${(t.error && t.error.message) || 'unknown error'}`, 'error');
    else showMessage(`Captured ${savedText}. Transcribing on this computer; you can close this popup.`, 'info');
  } else if (view.tabError) {
    showMessage(view.tabError.message, 'error');
  } else {
    showMessage('');
  }
}

/* ------------------------------------------------------------------------- */
/* Commands                                                                   */
/* ------------------------------------------------------------------------- */

async function runCommand(type, payload) {
  if (view.busy) return; // ignore double clicks while a command is in flight
  view.busy = true;
  renderSession();
  const response = await send(type, payload);
  view.busy = false;
  if (response.session) view.session = response.session;
  renderSession();
  if (!response.ok) showMessage(response.error.message, 'error');
}

els.start.addEventListener('click', () => {
  if (view.tab) runCommand('START', { tabId: view.tab.id });
});
els.pause.addEventListener('click', () => runCommand('PAUSE'));
els.resume.addEventListener('click', () => runCommand('RESUME'));
els.stop.addEventListener('click', () => runCommand('STOP'));
els.reset.addEventListener('click', async () => {
  view.confirmDiscard = false;
  await runCommand('RESET');
  if (view.tab && view.session && view.session.state === 'IDLE') await prepare();
});
els.discard.addEventListener('click', async () => {
  if (!view.session || !view.session.sessionId) return;
  if (!view.confirmDiscard) {
    view.confirmDiscard = true; // destructive: require a second click
    renderSession();
    return;
  }
  view.confirmDiscard = false;
  await runCommand('DISCARD_AUDIO', { sessionId: view.session.sessionId });
});
els.retry.addEventListener('click', () => runCommand('RETRY_UPLOAD'));
els.copyPath.addEventListener('click', async () => {
  const p = view.session && view.session.transcription && view.session.transcription.transcriptPath;
  if (!p) return;
  try {
    await navigator.clipboard.writeText(p);
    showMessage('File path copied.', 'info');
  } catch (_e) {
    showMessage(p, 'info');
  }
});
els.tokenForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    await self.PvtBackend.setToken(els.tokenInput.value);
    els.tokenInput.value = '';
    const r = await send('CHECK_BACKEND');
    if (r.session) view.session = r.session;
    renderSession();
    showMessage(r.session && r.session.backendStatus === 'CONNECTED' ? 'Token saved. Backend connected.' : 'Token saved, but the backend did not accept it.', r.session && r.session.backendStatus === 'CONNECTED' ? 'info' : 'error');
  } catch (err) {
    showMessage(err.message || 'Could not save the token.', 'error');
  }
});

/** While the popup is open: refresh backend and transcript progress. */
async function poll() {
  if (!view.busy) {
    const r = await send('REFRESH_TRANSCRIPTION');
    if (r.session && !view.busy) {
      view.session = r.session;
      renderSession();
    }
  }
  setTimeout(poll, POLL_MS);
}

/* ------------------------------------------------------------------------- */
/* Live updates and startup                                                   */
/* ------------------------------------------------------------------------- */

// The background persists every state change to chrome.storage.session, so the
// popup can follow changes it did not cause (e.g. the video tab was closed).
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'session' || !changes[STORAGE_KEY]) return;
  const next = changes[STORAGE_KEY].newValue;
  if (!next) return;
  view.session = { ...(view.session || {}), ...next };
  renderSession();
});

async function prepare() {
  const response = await send('PREPARE', { tabId: view.tab.id });
  if (response.session) view.session = response.session;
  view.tabError = response.tabError || (response.ok ? null : response.error);
  renderSession();
}

async function init() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    view.tab = tab || null;
  } catch (_err) {
    view.tab = null;
  }
  renderTab();

  if (view.tab && Number.isInteger(view.tab.id)) {
    await prepare();
  } else {
    view.tabError = { code: 'NO_TAB', message: 'No active tab found.' };
    const response = await send('GET_STATE');
    if (response.session) view.session = response.session;
    renderSession();
  }
  const token = await self.PvtBackend.getToken().catch(() => '');
  els.tokenInput.placeholder = token ? 'Saved ✓ (paste to replace)' : 'Paste from the backend window';
  poll();
}

init();
