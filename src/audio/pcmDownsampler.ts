/**
 * Streaming Float32 → 16-bit PCM downsampler used by the capture worklet (and
 * the main-thread fallback). Averages each output window (a cheap low-pass)
 * and emits fixed-size chunks with their RMS level.
 *
 * Kept free of DOM/Worklet globals so it can be unit-tested in Node.
 */
export type PcmEmit = (pcm: Int16Array, rms: number) => void;

export class PcmDownsampler {
  private readonly ratio: number;
  private readonly chunkSamples: number;
  private out: Int16Array;
  private outIdx = 0;
  private acc = 0;
  private count = 0;
  private consumed = 0;
  private nextBoundary: number;
  private sumSquares = 0;

  constructor(inputRate: number, targetRate = 16000, chunkSamples = 1600) {
    // Upsampling is never needed for speech capture; pass lower rates through.
    this.ratio = Math.max(1, inputRate / targetRate);
    this.chunkSamples = chunkSamples;
    this.out = new Int16Array(chunkSamples);
    this.nextBoundary = this.ratio;
  }

  push(input: Float32Array, emit: PcmEmit): void {
    for (let i = 0; i < input.length; i++) {
      this.acc += input[i];
      this.count += 1;
      this.consumed += 1;
      if (this.consumed >= this.nextBoundary) {
        this.writeSample(this.acc / this.count, emit);
        this.acc = 0;
        this.count = 0;
        this.nextBoundary += this.ratio;
      }
    }
  }

  /** Emits any buffered partial chunk (e.g. on stop). */
  flush(emit: PcmEmit): void {
    if (this.outIdx === 0) return;
    const pcm = this.out.slice(0, this.outIdx);
    emit(pcm, Math.sqrt(this.sumSquares / this.outIdx));
    this.reset();
  }

  private writeSample(value: number, emit: PcmEmit): void {
    const s = value < -1 ? -1 : value > 1 ? 1 : value;
    this.sumSquares += s * s;
    this.out[this.outIdx++] = s < 0 ? s * 0x8000 : s * 0x7fff;
    if (this.outIdx === this.chunkSamples) {
      const pcm = this.out;
      const rms = Math.sqrt(this.sumSquares / this.chunkSamples);
      this.out = new Int16Array(this.chunkSamples); // previous buffer is handed off (transferable)
      this.outIdx = 0;
      this.sumSquares = 0;
      emit(pcm, rms);
    }
  }

  private reset(): void {
    this.out = new Int16Array(this.chunkSamples);
    this.outIdx = 0;
    this.sumSquares = 0;
  }
}
