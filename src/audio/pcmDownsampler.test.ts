import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PcmDownsampler } from './pcmDownsampler.ts';

describe('PcmDownsampler', () => {
  it('downsamples 48 kHz to 16 kHz in exact 100 ms chunks across uneven input blocks', () => {
    const ds = new PcmDownsampler(48000, 16000, 1600);
    const chunks: Int16Array[] = [];
    // 1 second of input delivered in 128-sample render quanta (like an AudioWorklet).
    const block = new Float32Array(128).fill(0.5);
    for (let i = 0; i < 48000 / 128; i++) ds.push(block, (pcm) => chunks.push(pcm));
    assert.equal(chunks.length, 10);
    assert.ok(chunks.every((c) => c.length === 1600));
    assert.equal(chunks[0][0], Math.trunc(0.5 * 0x7fff));
  });

  it('handles non-integer ratios (44.1 kHz) without drift', () => {
    const ds = new PcmDownsampler(44100, 16000, 1600);
    let samples = 0;
    const block = new Float32Array(128);
    for (let i = 0; i < Math.ceil((44100 * 10) / 128); i++) ds.push(block, (pcm) => (samples += pcm.length));
    // 10 s of audio ≈ 160,000 output samples (within one chunk of rounding).
    assert.ok(Math.abs(samples - 160000) <= 1600, `got ${samples}`);
  });

  it('clips, reports RMS, and flushes partial chunks', () => {
    const ds = new PcmDownsampler(16000, 16000, 4);
    const out: Array<{ pcm: Int16Array; rms: number }> = [];
    ds.push(new Float32Array([2, -2, 0, 0, 1]), (pcm, rms) => out.push({ pcm, rms }));
    assert.equal(out.length, 1);
    assert.deepEqual(Array.from(out[0].pcm), [0x7fff, -0x8000, 0, 0]);
    assert.ok(Math.abs(out[0].rms - Math.SQRT1_2) < 1e-9);
    ds.flush((pcm, rms) => out.push({ pcm, rms }));
    assert.equal(out[1].pcm.length, 1);
    assert.equal(out[1].rms, 1);
  });
});
