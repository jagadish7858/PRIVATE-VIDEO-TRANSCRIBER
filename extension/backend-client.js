/**
 * Private Video Transcriber (PVT) — client for the local backend (Phase 3).
 *
 * The ONLY network destination of the extension: http://127.0.0.1:8765 (this
 * computer). It is the single origin listed in host_permissions and in the CSP
 * connect-src. Requests carry the access token the backend printed on first run
 * (stored in chrome.storage.local, never sent anywhere else). No cookies.
 * Shared by the service worker, the offscreen document and the popup.
 */
'use strict';

(function initPvtBackend(global) {
  const BASE = 'http://127.0.0.1:8765';
  const TOKEN_KEY = 'pvtBackendToken';

  class BackendError extends Error {
    constructor(code, message, status = 0) {
      super(message);
      this.code = code;
      this.status = status;
    }
    /** 4xx other than auth/rate limits will not succeed on retry. */
    get permanent() {
      return this.status >= 400 && this.status < 500 && ![401, 408, 429].includes(this.status);
    }
  }

  // Offscreen documents cannot use chrome.storage: the service worker hands the
  // token to the capture engine in memory (OFFSCREEN_START), never to disk/logs.
  let memoryToken = null;
  function useToken(token) {
    memoryToken = typeof token === 'string' ? token : null;
  }

  async function getToken() {
    if (memoryToken !== null) return memoryToken;
    if (!(global.chrome && chrome.storage && chrome.storage.local)) return '';
    const r = await chrome.storage.local.get(TOKEN_KEY);
    return typeof r[TOKEN_KEY] === 'string' ? r[TOKEN_KEY] : '';
  }

  async function setToken(token) {
    const clean = String(token || '').trim();
    if (clean && !/^[A-Za-z0-9_-]{24,128}$/.test(clean)) throw new BackendError('INVALID_TOKEN', 'That does not look like a PVT backend token.');
    await chrome.storage.local.set({ [TOKEN_KEY]: clean });
  }

  async function request(method, path, { json, form, timeoutMs = 15000 } = {}) {
    const headers = { 'X-PVT-Token': await getToken() };
    let body;
    if (json !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(json);
    } else if (form) {
      body = form;
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let res;
    try {
      res = await fetch(BASE + path, { method, headers, body, signal: ctrl.signal, cache: 'no-store', credentials: 'omit' });
    } catch (_err) {
      throw new BackendError('BACKEND_UNAVAILABLE', 'The local transcription backend is not running. Start it with start-backend.');
    } finally {
      clearTimeout(timer);
    }
    const isJson = (res.headers.get('content-type') || '').includes('application/json');
    const data = isJson ? await res.json().catch(() => null) : await res.text();
    if (res.status === 401) {
      throw new BackendError('BACKEND_UNAUTHORIZED', 'Backend token missing or wrong. Paste it under Configuration.', 401);
    }
    if (!res.ok) {
      const d = (data && (data.error || data.detail)) || {};
      throw new BackendError(d.code || 'BACKEND_ERROR', d.message || `Backend error (${res.status}).`, res.status);
    }
    return data;
  }

  const enc = encodeURIComponent;

  global.PvtBackend = {
    BASE,
    TOKEN_KEY,
    BackendError,
    getToken,
    setToken,
    useToken,
    health: () => request('GET', '/health', { timeoutMs: 4000 }),
    startSession: (p) => request('POST', '/session/start', { json: p }),
    uploadSegment(sessionId, m, blob) {
      const form = new FormData();
      form.append('file', blob, m.file_name);
      form.append('segment_index', String(m.segment_index));
      form.append('start_time', String(m.start_time));
      form.append('end_time', String(m.end_time));
      form.append('discontinuities', JSON.stringify(m.discontinuities || []));
      return request('POST', `/session/${enc(sessionId)}/audio`, { form, timeoutMs: 30000 });
    },
    status: (id) => request('GET', `/session/${enc(id)}/status`, { timeoutMs: 5000 }),
    pause: (id) => request('POST', `/session/${enc(id)}/pause`, { timeoutMs: 4000 }),
    resume: (id) => request('POST', `/session/${enc(id)}/resume`, { timeoutMs: 4000 }),
    stop: (id, expected, capturedSeconds) =>
      request('POST', `/session/${enc(id)}/stop`, { json: { expected_segments: expected, captured_seconds: capturedSeconds } }),
    exportMarkdown: (id) => request('GET', `/session/${enc(id)}/export`, { timeoutMs: 15000 }),
    discard: (id) => request('DELETE', `/session/${enc(id)}`, { timeoutMs: 8000 })
  };
})(typeof self !== 'undefined' ? self : globalThis);
