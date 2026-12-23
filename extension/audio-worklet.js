/**
 * Private Video Transcriber (PVT) — AudioWorklet processor (Phase 2).
 *
 * Runs on the real-time audio rendering thread, so heavy work never blocks the
 * offscreen document's main thread or the browser UI.
 *
 * Pipeline per 128-frame render quantum:
 *   input (N channels @ AudioContext rate) -> mono downmix -> band-limited
 *   resampler -> 16 kHz Float32 batches -> postMessage (buffer transferred, no copy)
 *
 * Timing is derived only from processed sample counts; no timers are involved.
 *
 * Commands (port messages from the offscreen document), each acknowledged in
 * order on the same port, so acks arrive after every audio batch they cover:
 *   start / resume : accept audio into the pipeline
 *   pause / flush  : stop accepting audio, drain the resampler, post the
 *                    remaining samples, then ack
 *   shutdown       : stop processing permanently (process() returns false)
 */
'use strict';

/**
 * Streaming windowed-sinc resampler (Kaiser-like Blackman window).
 *
 * Proper resampling, not sample dropping: every output sample is a low-pass
 * filtered interpolation of the input, with the cut-off below the output
 * Nyquist frequency so content above 8 kHz cannot alias into speech band.
 * Works for integer (48000 -> 16000) and fractional (44100 -> 16000) ratios.
 */
class StreamingResampler {
  constructor(inRate, outRate, zeroCrossings = 12, tableResolution = 256) {
    if (!(inRate > 0) || !(outRate > 0)) throw new RangeError('Invalid sample rates');
    this.inRate = inRate;
    this.outRate = outRate;
    this.ratio = inRate / outRate; // input samples per output sample
    // Cut-off as a fraction of the input sample rate (cycles/sample). 0.92 of
    // the lower Nyquist leaves room for the filter's transition band.
    this.fc = 0.5 * Math.min(1, outRate / inRate) * 0.92;
    this.half = Math.ceil(zeroCrossings / (2 * this.fc)); // half-width in input samples
    this.res = tableResolution;
    this.table = StreamingResampler.buildKernel(this.fc, this.half, this.res);
    this.buf = new Float32Array(Math.max(4096, this.half * 8));
    this.reset();
  }

  static buildKernel(fc, half, res) {
    const n = half * res + 2;
    const table = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const x = i / res; // distance in input samples
      if (x > half) {
        table[i] = 0;
        continue;
      }
      const u = 2 * fc * x;
      const sinc = u === 0 ? 1 : Math.sin(Math.PI * u) / (Math.PI * u);
      const w = 0.42 + 0.5 * Math.cos((Math.PI * x) / half) + 0.08 * Math.cos((2 * Math.PI * x) / half); // Blackman
      table[i] = 2 * fc * sinc * w;
    }
    return table;
  }

  reset() {
    this.len = 0; // valid samples in buf
    this.base = 0; // absolute input index of buf[0]
    this.totalIn = 0; // input samples pushed since reset
    this.nextOut = 0; // index of the next output sample
  }

  kernel(dist) {
    const d = dist < 0 ? -dist : dist;
    const pos = d * this.res;
    const i = pos | 0;
    const frac = pos - i;
    const t = this.table;
    return t[i] + (t[i + 1] - t[i]) * frac;
  }

  /** Appends input samples and emits every output sample that is now computable. */
  push(input, length, emit) {
    this.ensureCapacity(length);
    this.buf.set(length === input.length ? input : input.subarray(0, length), this.len);
    this.len += length;
    this.totalIn += length;
    this.produce(this.totalIn - 1 - this.half, emit);
    this.compact();
  }

  /** Drains all remaining output (zero-padded tail) and resets for a new stretch. */
  flush(emit) {
    const expected = Math.floor(this.totalIn / this.ratio);
    this.produce(Infinity, emit, expected);
    this.reset();
  }

  produce(maxCenter, emit, limit = Infinity) {
    const buf = this.buf;
    const end = this.base + this.len; // exclusive absolute index
    while (this.nextOut < limit) {
      const center = this.nextOut * this.ratio;
      if (center > maxCenter) break;
      const lo = Math.ceil(center - this.half);
      const hi = Math.floor(center + this.half);
      let acc = 0;
      for (let k = lo; k <= hi; k++) {
        if (k < this.base || k >= end) continue; // before stream start / zero padding
        acc += buf[k - this.base] * this.kernel(k - center);
      }
      emit(acc);
      this.nextOut++;
    }
  }

  compact() {
    const keepFrom = Math.floor(this.nextOut * this.ratio - this.half) - 1;
    const drop = keepFrom - this.base;
    if (drop > 0 && drop > this.buf.length / 2) {
      this.buf.copyWithin(0, drop, this.len);
      this.len -= drop;
      this.base += drop;
    }
  }

  ensureCapacity(extra) {
    if (this.len + extra <= this.buf.length) return;
    const next = new Float32Array(Math.max(this.buf.length * 2, this.len + extra));
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }
}

const ProcessorBase = typeof AudioWorkletProcessor !== 'undefined' ? AudioWorkletProcessor : class {};

class PvtCaptureProcessor extends ProcessorBase {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.targetRate = opts.targetRate || 16000;
    this.batchSize = opts.batchSize || 4000; // 0.25 s at 16 kHz
    // `sampleRate` is a global of AudioWorkletGlobalScope (the context rate).
    this.resampler = new StreamingResampler(sampleRate, this.targetRate);
    this.mono = new Float32Array(128);
    this.batch = new Float32Array(this.batchSize);
    this.batchLen = 0;
    this.seq = 0;
    this.recording = false;
    this.alive = true;
    this.emit = (s) => {
      this.batch[this.batchLen++] = s;
      if (this.batchLen === this.batchSize) this.postBatch();
    };
    this.port.onmessage = (event) => this.onCommand(event.data);
  }

  postBatch() {
    if (this.batchLen === 0) return;
    // A full batch is transferred as-is (zero copy); a partial one is trimmed.
    const out = this.batchLen === this.batchSize ? this.batch : this.batch.slice(0, this.batchLen);
    this.port.postMessage({ type: 'audio', seq: this.seq++, samples: out }, [out.buffer]);
    this.batch = new Float32Array(this.batchSize);
    this.batchLen = 0;
  }

  drain() {
    this.resampler.flush(this.emit);
    this.postBatch();
  }

  onCommand(cmd) {
    if (!cmd || typeof cmd.type !== 'string') return;
    switch (cmd.type) {
      case 'start':
      case 'resume':
        this.recording = true;
        break;
      case 'pause':
      case 'flush':
        if (this.recording) this.drain();
        this.recording = false;
        break;
      case 'shutdown':
        this.recording = false;
        this.alive = false;
        break;
      default:
        return;
    }
    this.port.postMessage({ type: 'ack', id: cmd.id, seq: this.seq });
  }

  process(inputs) {
    if (!this.alive) return false;
    if (!this.recording) return true;
    const input = inputs[0];
    const frames = input && input.length ? input[0].length : 128;
    const mono = this.mono.length === frames ? this.mono : (this.mono = new Float32Array(frames));
    if (!input || input.length === 0) {
      mono.fill(0); // no channel data this quantum: keep the timeline with silence
    } else if (input.length === 1) {
      mono.set(input[0]);
    } else {
      const n = input.length;
      for (let i = 0; i < frames; i++) {
        let s = 0;
        for (let c = 0; c < n; c++) s += input[c][i];
        mono[i] = s / n;
      }
    }
    this.resampler.push(mono, frames, this.emit);
    return true;
  }
}

if (typeof registerProcessor === 'function') {
  registerProcessor('pvt-capture-processor', PvtCaptureProcessor);
}
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { StreamingResampler, PvtCaptureProcessor };
}
