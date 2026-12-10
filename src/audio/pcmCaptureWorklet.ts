/**
 * AudioWorklet processor: runs on the audio rendering thread, so capture,
 * resampling and PCM conversion never block the UI thread. Posts 100 ms
 * Int16 PCM chunks (transferred, zero-copy) plus an RMS level.
 */
import { PcmDownsampler } from './pcmDownsampler';

// Minimal AudioWorkletGlobalScope typings (not part of lib.dom).
declare const sampleRate: number;
declare function registerProcessor(name: string, ctor: unknown): void;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor(options?: unknown);
}

interface CaptureOptions {
  processorOptions?: { targetRate?: number; chunkSamples?: number };
}

class PcmCaptureProcessor extends AudioWorkletProcessor {
  private readonly downsampler: PcmDownsampler;

  constructor(options?: CaptureOptions) {
    super();
    const opts = options?.processorOptions ?? {};
    this.downsampler = new PcmDownsampler(sampleRate, opts.targetRate ?? 16000, opts.chunkSamples ?? 1600);
  }

  process(inputs: Float32Array[][]): boolean {
    const channel = inputs[0]?.[0];
    if (channel && channel.length > 0) {
      this.downsampler.push(channel, (pcm, rms) => {
        this.port.postMessage({ pcm: pcm.buffer, rms }, [pcm.buffer]);
      });
    }
    return true; // keep alive while the graph is connected
  }
}

registerProcessor('pcm-capture', PcmCaptureProcessor);
