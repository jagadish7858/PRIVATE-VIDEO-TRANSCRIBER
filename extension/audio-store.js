/**
 * Private Video Transcriber (PVT) — local audio store (Phase 2).
 *
 * IndexedDB database private to this extension's origin
 * (chrome-extension://<id>). Nothing here leaves the computer.
 *
 * Why IndexedDB: it stores binary Blobs efficiently on disk, survives service
 * worker suspension and browser restarts, and is shared by the offscreen
 * document (writer), the service worker (cleanup) and the recordings page
 * (reader). chrome.storage.local is not used for audio (JSON-only, small quota).
 *
 * Schema (version 1):
 *   sessions  keyPath "session_id"
 *   segments  keyPath ["session_id", "segment_index"]   <- duplicate-proof key
 *             index  "by_session" on "session_id"
 *
 * Phase 3 role: a temporary OUTBOX, not an archive. Each finished segment is
 * written here first (so a backend hiccup or a crash cannot lose it), uploaded
 * to the local backend, and deleted as soon as the backend confirms it is safely
 * on disk. Retention policy: "delete-after-upload". Segments only stay here
 * while the backend is unreachable; the user can retry or discard them.
 */
'use strict';

(function initPvtAudioStore(global) {
  const DB_NAME = 'pvt-audio';
  const DB_VERSION = 1;
  const RETENTION_POLICY = 'delete-after-upload';

  class StoreError extends Error {
    constructor(code, message) {
      super(message);
      this.code = code;
    }
  }

  let dbPromise = null;

  function open() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('sessions')) db.createObjectStore('sessions', { keyPath: 'session_id' });
        if (!db.objectStoreNames.contains('segments')) {
          const seg = db.createObjectStore('segments', { keyPath: ['session_id', 'segment_index'] });
          seg.createIndex('by_session', 'session_id', { unique: false });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => db.close();
        resolve(db);
      };
      req.onerror = () => reject(new StoreError('STORAGE_FAILED', `Cannot open local audio database: ${req.error && req.error.name}`));
      req.onblocked = () => reject(new StoreError('STORAGE_FAILED', 'Local audio database is blocked.'));
    });
    dbPromise.catch(() => {
      dbPromise = null;
    });
    return dbPromise;
  }

  /** Runs `body(stores)` inside one transaction; resolves when it commits. */
  async function tx(storeNames, mode, body) {
    const db = await open();
    return new Promise((resolve, reject) => {
      let result;
      let t;
      try {
        t = db.transaction(storeNames, mode);
      } catch (err) {
        reject(new StoreError('STORAGE_FAILED', `Transaction failed: ${err.name}`));
        return;
      }
      const stores = {};
      for (const name of [].concat(storeNames)) stores[name] = t.objectStore(name);
      t.oncomplete = () => resolve(result);
      t.onabort = () => {
        const err = t.error;
        if (err && err.name === 'ConstraintError') reject(new StoreError('DUPLICATE_SEGMENT', 'Segment already stored.'));
        else if (err && err.name === 'QuotaExceededError') reject(new StoreError('STORAGE_FAILED', 'Local storage is full.'));
        else reject(new StoreError('STORAGE_FAILED', `Storage transaction aborted: ${err ? err.name : 'unknown'}`));
      };
      Promise.resolve()
        .then(() => body(stores, t))
        .then((r) => {
          result = r;
        })
        .catch((err) => {
          try {
            t.abort();
          } catch (_e) {
            /* already finished */
          }
          reject(err instanceof StoreError ? err : new StoreError('STORAGE_FAILED', String(err && err.message)));
        });
    });
  }

  const req2p = (req) =>
    new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });

  async function createSession({ session_id, domain, sample_rate, channels, format, segment_seconds }) {
    const record = {
      session_id,
      domain: domain || null, // hostname only
      created_at: Date.now(),
      ended_at: null,
      status: 'recording', // recording | completed | interrupted
      end_reason: null,
      segment_count: 0,
      total_samples: 0,
      total_duration: 0,
      total_bytes: 0,
      sample_rate,
      channels,
      format,
      segment_seconds,
      retention: RETENTION_POLICY
    };
    await tx('sessions', 'readwrite', (s) => {
      s.sessions.add(record);
    });
    return record;
  }

  /**
   * Stores one segment and updates the session totals atomically.
   * `add` (not `put`) on the compound key makes a duplicate a hard error.
   */
  async function putSegment(metadata, wav) {
    const blob = new Blob([wav], { type: 'audio/wav' });
    return tx(['segments', 'sessions'], 'readwrite', async (s) => {
      const session = await req2p(s.sessions.get(metadata.session_id));
      if (!session) throw new StoreError('STORAGE_FAILED', 'Unknown session for segment.');
      if (metadata.segment_index !== session.segment_count + 1) {
        throw new StoreError(
          metadata.segment_index <= session.segment_count ? 'DUPLICATE_SEGMENT' : 'SEGMENT_OUT_OF_ORDER',
          `Unexpected segment index ${metadata.segment_index}.`
        );
      }
      s.segments.add({
        session_id: metadata.session_id,
        segment_index: metadata.segment_index,
        metadata,
        blob
      });
      session.segment_count = metadata.segment_index;
      session.total_samples += metadata.sample_count;
      session.total_duration = session.total_samples / metadata.sample_rate;
      session.total_bytes += metadata.byte_length;
      s.sessions.put(session);
    });
  }

  async function updateSession(sessionId, patch) {
    return tx('sessions', 'readwrite', async (s) => {
      const session = await req2p(s.sessions.get(sessionId));
      if (!session) return null;
      const next = { ...session, ...patch, session_id: sessionId };
      s.sessions.put(next);
      return next;
    });
  }

  async function getSession(sessionId) {
    return tx('sessions', 'readonly', (s) => req2p(s.sessions.get(sessionId)));
  }

  async function listSessions() {
    const all = await tx('sessions', 'readonly', (s) => req2p(s.sessions.getAll()));
    return all.sort((a, b) => b.created_at - a.created_at);
  }

  const sessionRange = (id) => IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]);

  /** Segments of a session in index order, including their Blobs. */
  async function listSegments(sessionId) {
    return tx('segments', 'readonly', (s) => req2p(s.segments.getAll(sessionRange(sessionId))));
  }

  async function getSegment(sessionId, index) {
    return tx('segments', 'readonly', (s) => req2p(s.segments.get([sessionId, index])));
  }

  /** Removes one segment after the backend confirmed it stored it. */
  async function deleteSegment(sessionId, index) {
    await tx('segments', 'readwrite', (s) => {
      s.segments.delete([sessionId, index]);
    });
  }

  async function countSegments(sessionId) {
    return tx('segments', 'readonly', (s) => req2p(s.segments.count(sessionRange(sessionId))));
  }

  async function deleteSession(sessionId) {
    await tx(['segments', 'sessions'], 'readwrite', (s) => {
      s.segments.delete(sessionRange(sessionId));
      s.sessions.delete(sessionId);
    });
  }

  /**
   * Marks sessions still flagged "recording" as interrupted (browser shutdown
   * or crash). Their completed segments are kept; the unfinished in-memory
   * segment was lost with the process.
   */
  async function markOrphansInterrupted(activeSessionId) {
    return tx('sessions', 'readwrite', async (s) => {
      const all = await req2p(s.sessions.getAll());
      let count = 0;
      for (const session of all) {
        if (session.status === 'recording' && session.session_id !== activeSessionId) {
          session.status = 'interrupted';
          session.end_reason = session.end_reason || 'BROWSER_INTERRUPTED';
          session.ended_at = session.ended_at || Date.now();
          s.sessions.put(session);
          count++;
        }
      }
      return count;
    });
  }

  global.PvtAudioStore = {
    DB_NAME,
    RETENTION_POLICY,
    StoreError,
    open,
    createSession,
    putSegment,
    updateSession,
    getSession,
    listSessions,
    listSegments,
    getSegment,
    deleteSession,
    deleteSegment,
    countSegments,
    markOrphansInterrupted
  };
})(typeof self !== 'undefined' ? self : globalThis);
