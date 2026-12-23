/**
 * Private Video Transcriber (PVT) — chunk manager (Phase 2).
 *
 * Turns the ordered stream of 16 kHz mono Float32 batches coming from the
 * AudioWorklet into independently decodable ~60 s WAV segments.
 *
 *   - Segment boundaries are decided by sample counts only (60 s = 960 000
 *     samples at 16 kHz), never by timers.
 *   - Each segment is written straight into a pre-allocated WAV buffer
 *     (44-byte header + 16-bit PCM), so only ONE segment is ever held in memory.
 *   - Batches carry a sequence number; a gap or reordering is a hard error
 *     (CHUNK_PROCESSING_FAILED) rather than silently corrupt audio.
 *   - Segments are handed to `onSegment` one at a time, in order; the next
 *     write starts only after the previous one finished.
 *
 * Format: WAV / PCM signed 16-bit little-endian / mono / 16 000 Hz — the
 * native input format of Whisper and faster-whisper (no re-decoding needed).
 */
'use strict';

const WAV_HEADER_BYTES = 44;

class ChunkError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** Writes a canonical 44-byte PCM WAV header into `view`. */
function writeWavHeader(view, sampleCount, sampleRate, channels = 1, bitsPerSample = 16) {
  const blockAlign = (channels * bitsPerSample) / 8;
  const dataBytes = sampleCount * blockAlign;
  const ascii = (offset, s) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };
  ascii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, 16, true); // fmt chunk size
  view.setUint16(20, 1, true); // audio format: PCM
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true); // byte rate
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  ascii(36, 'data');
  view.setUint32(40, dataBytes, true);
}

/** Standalone encoder (used by tests and as a reference implementation). */
function encodeWav(int16Samples, sampleRate) {
  const buffer = new ArrayBuffer(WAV_HEADER_BYTES + int16Samples.length * 2);
  const view = new DataView(buffer);
  writeWavHeader(view, int16Samples.length, sampleRate);
  for (let i = 0; i < int16Samples.length; i++) view.setInt16(WAV_HEADER_BYTES + i * 2, int16Samples[i], true);
  return buffer;
}

class SegmentAssembler {
  /**
   * @param {object} opts
   * @param {string} opts.sessionId
   * @param {number} [opts.sampleRate=16000]
   * @param {number} [opts.segmentSeconds=60]
   * @param {(segment: {metadata: object, wav: ArrayBuffer}) => Promise<void>} opts.onSegment
   * @param {(err: Error) => void} [opts.onError]
   */
  constructor({ sessionId, sampleRate = 16000, segmentSeconds = 60, onSegment, onError }) {
    if (typeof onSegment !== 'function') throw new TypeError('onSegment is required');
    this.sessionId = sessionId;
    this.sampleRate = sampleRate;
    this.segmentSamples = Math.round(sampleRate * segmentSeconds);
    this.onSegment = onSegment;
    this.onError = onError || (() => undefined);
    this.nextIndex = 1; // segment_0001, segment_0002, ...
    this.segmentStartSample = 0; // position of the open segment on the capture timeline
    this.fill = 0; // samples in the open segment
    this.expectedSeq = 0;
    this.discontinuities = []; // seconds into the open segment where capture was paused/resumed
    this.completedSegments = 0; // finalised (queued or saved)
    this.savedSegments = 0; // confirmed written to storage
    this.savedBytes = 0;
    this.writeChain = Promise.resolve();
    this.failure = null;
    this.closed = false;
    this.allocate();
  }

  allocate() {
    this.wavBuffer = new ArrayBuffer(WAV_HEADER_BYTES + this.segmentSamples * 2);
    this.pcm = new Int16Array(this.wavBuffer, WAV_HEADER_BYTES, this.segmentSamples);
  }

  /** Total samples captured so far (completed segments + open segment). */
  get capturedSamples() {
    return this.segmentStartSample + this.fill;
  }

  /** Appends one ordered batch of Float32 samples in [-1, 1]. */
  append(samples, seq) {
    if (this.closed) throw new ChunkError('CHUNK_PROCESSING_FAILED', 'Audio arrived after the session was closed.');
    if (this.failure) throw this.failure;
    if (seq !== this.expectedSeq) {
      throw new ChunkError(
        'CHUNK_PROCESSING_FAILED',
        `Audio batch out of order (expected ${this.expectedSeq}, got ${seq}).`
      );
    }
    this.expectedSeq++;
    let offset = 0;
    while (offset < samples.length) {
      const n = Math.min(samples.length - offset, this.segmentSamples - this.fill);
      const pcm = this.pcm;
      let w = this.fill;
      for (let i = offset, end = offset + n; i < end; i++) {
        let s = samples[i];
        if (s > 1) s = 1;
        else if (s < -1) s = -1;
        else if (s !== s) s = 0; // NaN guard
        pcm[w++] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
      }
      this.fill = w;
      offset += n;
      if (this.fill === this.segmentSamples) this.finalizeSegment();
    }
  }

  /** Records that capture was paused at the current position (resume continues the same segment). */
  markDiscontinuity() {
    const at = this.fill / this.sampleRate;
    const last = this.discontinuities[this.discontinuities.length - 1];
    if (last !== at) this.discontinuities.push(at);
  }

  finalizeSegment() {
    if (this.fill === 0) return;
    const samples = this.fill;
    writeWavHeader(new DataView(this.wavBuffer), samples, this.sampleRate);
    const byteLength = WAV_HEADER_BYTES + samples * 2;
    // Full segment: hand over the whole buffer (no copy). Partial: trim once.
    const wav = byteLength === this.wavBuffer.byteLength ? this.wavBuffer : this.wavBuffer.slice(0, byteLength);
    const start = this.segmentStartSample / this.sampleRate;
    const metadata = {
      session_id: this.sessionId,
      segment_index: this.nextIndex,
      file_name: `segment_${String(this.nextIndex).padStart(4, '0')}.wav`,
      start_time: start,
      end_time: (this.segmentStartSample + samples) / this.sampleRate,
      duration: samples / this.sampleRate,
      sample_count: samples,
      sample_rate: this.sampleRate,
      channels: 1,
      bits_per_sample: 16,
      format: 'wav',
      byte_length: byteLength,
      discontinuities: this.discontinuities.slice(),
      created_at: Date.now()
    };
    this.nextIndex++;
    this.completedSegments++;
    this.segmentStartSample += samples;
    this.fill = 0;
    this.discontinuities = [];
    this.allocate();

    this.writeChain = this.writeChain.then(async () => {
      if (this.failure) return;
      try {
        await this.onSegment({ metadata, wav });
        this.savedSegments++;
        this.savedBytes += byteLength;
      } catch (err) {
        this.failure = new ChunkError('STORAGE_FAILED', `Could not save ${metadata.file_name}: ${err && err.message}`);
        this.onError(this.failure);
      }
    });
  }

  /** Finalises the last (possibly partial) segment and waits for all writes. */
  async finish() {
    if (!this.closed) {
      this.closed = true;
      this.finalizeSegment();
    }
    await this.writeChain;
    if (this.failure) throw this.failure;
    return this.stats();
  }

  stats() {
    return {
      capturedSamples: this.capturedSamples,
      sampleRate: this.sampleRate,
      completedSegments: this.completedSegments,
      savedSegments: this.savedSegments,
      savedBytes: this.savedBytes,
      currentSegmentSamples: this.fill,
      segmentSamples: this.segmentSamples
    };
  }
}

const PvtChunks = { SegmentAssembler, ChunkError, encodeWav, writeWavHeader, WAV_HEADER_BYTES };
if (typeof self !== 'undefined') self.PvtChunks = PvtChunks;
if (typeof module !== 'undefined' && module.exports) module.exports = PvtChunks;
