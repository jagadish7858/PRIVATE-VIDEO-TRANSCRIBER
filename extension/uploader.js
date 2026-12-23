/**
 * Private Video Transcriber (PVT) — segment uploader (Phase 3).
 *
 * Moves finished segments from the local IndexedDB outbox to the local backend,
 * strictly in order, one at a time. A segment is deleted from IndexedDB only
 * after the backend answered "stored" (it fsync'ed the WAV to disk). Uploads are
 * idempotent per segment index, so a retry after a lost response is harmless.
 * While the backend is unreachable, uploads are retried with back-off (2 s .. 30 s)
 * and capture continues unaffected.
 */
'use strict';

(function initPvtUploader(global) {
  class SegmentUploader {
    constructor({ sessionId, onChange }) {
      this.sessionId = sessionId;
      this.onChange = onChange || (() => undefined);
      this.uploaded = 0;
      this.lastError = null;
      this.running = null;
      this.again = false;
      this.retryTimer = null;
      this.backoff = 2000;
      this.disposed = false;
    }

    /** Starts (or re-triggers) the upload loop. Resolves when the loop pauses. */
    kick() {
      if (this.disposed) return Promise.resolve();
      if (this.running) {
        this.again = true;
        return this.running;
      }
      this.running = this.loop().finally(() => {
        this.running = null;
        if (this.again) {
          this.again = false;
          this.kick();
        }
      });
      return this.running;
    }

    async loop() {
      const store = global.PvtAudioStore;
      for (;;) {
        const pending = await store.listSegments(this.sessionId);
        if (pending.length === 0) {
          this.lastError = null;
          return;
        }
        for (const seg of pending) {
          if (this.disposed) return;
          try {
            const r = await global.PvtBackend.uploadSegment(this.sessionId, seg.metadata, seg.blob);
            if (!r || r.stored !== true || r.segment_index !== seg.segment_index) {
              throw new global.PvtBackend.BackendError('UPLOAD_NOT_CONFIRMED', 'The backend did not confirm the segment was saved.');
            }
          } catch (err) {
            this.lastError = err;
            if (!err.permanent) this.scheduleRetry();
            this.onChange();
            return;
          }
          await store.deleteSegment(this.sessionId, seg.segment_index); // backend has it on disk
          this.uploaded++;
          this.backoff = 2000;
          this.lastError = null;
          this.onChange();
        }
      }
    }

    scheduleRetry() {
      if (this.disposed || this.retryTimer) return;
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        this.kick();
      }, this.backoff);
      this.backoff = Math.min(30000, this.backoff * 2);
    }

    /** Uploads everything pending, waiting up to timeoutMs. Returns how many are still pending. */
    async drain(timeoutMs) {
      const end = Date.now() + timeoutMs;
      for (;;) {
        await this.kick();
        const left = await global.PvtAudioStore.countSegments(this.sessionId);
        if (left === 0) return 0;
        const fatal = this.lastError && (this.lastError.permanent || this.lastError.code === 'BACKEND_UNAUTHORIZED');
        if (fatal || Date.now() >= end) return left;
        await new Promise((r) => setTimeout(r, Math.min(1000, Math.max(0, end - Date.now()))));
      }
    }

    dispose() {
      this.disposed = true;
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  global.PvtUploader = { SegmentUploader };
})(typeof self !== 'undefined' ? self : globalThis);
