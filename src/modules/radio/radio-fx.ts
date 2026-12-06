/**
 * The «radio voice»: what a transmission sounds like through a real walkie-talkie. Speech is squeezed into the
 * 300–3000 Hz band a radio carries, given a little nasal presence, driven into a soft clipper (the compressed, slightly
 * gritty sound of a hand-held set) and laid over a faint hiss. The same chain runs in the panel (WebAudio) and in the
 * team app (native, Android); this copy serves the recordings, which stay raw in the database and are filtered only
 * when played back with ?fx=radio.
 */

export const RADIO_FX = {
  highpassHz: 300,
  lowpassHz: 3000,
  presenceHz: 1800,
  presenceDb: 4,
  /** Input gain into the tanh clipper: higher is grittier and more compressed. */
  drive: 2.5,
  /** White-noise level (full scale = 1) added before the filters, so the hiss comes out band-limited like a radio's. */
  hiss: 0.006,
} as const;

type Biquad = { b0: number; b1: number; b2: number; a1: number; a2: number; z1: number; z2: number };

/** RBJ audio-EQ-cookbook coefficients, normalised by a0. */
export function biquad(type: 'lowpass' | 'highpass' | 'peaking', frequency: number, q: number, sampleRate: number, gainDb = 0): Biquad {
  const w0 = (2 * Math.PI * Math.min(frequency, sampleRate * 0.45)) / sampleRate;
  const cos = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  let b0: number, b1: number, b2: number, a0: number, a1: number, a2: number;
  if (type === 'lowpass') {
    b0 = (1 - cos) / 2;
    b1 = 1 - cos;
    b2 = (1 - cos) / 2;
    a0 = 1 + alpha;
    a1 = -2 * cos;
    a2 = 1 - alpha;
  } else if (type === 'highpass') {
    b0 = (1 + cos) / 2;
    b1 = -(1 + cos);
    b2 = (1 + cos) / 2;
    a0 = 1 + alpha;
    a1 = -2 * cos;
    a2 = 1 - alpha;
  } else {
    const a = Math.pow(10, gainDb / 40);
    b0 = 1 + alpha * a;
    b1 = -2 * cos;
    b2 = 1 - alpha * a;
    a0 = 1 + alpha / a;
    a1 = -2 * cos;
    a2 = 1 - alpha / a;
  }
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0, z1: 0, z2: 0 };
}

/** One sample through a biquad (transposed direct form II). */
function step(f: Biquad, x: number): number {
  const y = f.b0 * x + f.z1;
  f.z1 = f.b1 * x - f.a1 * y + f.z2;
  f.z2 = f.b2 * x - f.a2 * y;
  return y;
}

/** The filter chain in order: two high-passes and two low-passes give the steep edges of a radio's audio band. */
export function radioChain(sampleRate: number): Biquad[] {
  const q = Math.SQRT1_2;
  return [
    biquad('highpass', RADIO_FX.highpassHz, q, sampleRate),
    biquad('highpass', RADIO_FX.highpassHz, q, sampleRate),
    biquad('peaking', RADIO_FX.presenceHz, 1, sampleRate, RADIO_FX.presenceDb),
    biquad('lowpass', RADIO_FX.lowpassHz, q, sampleRate),
    biquad('lowpass', RADIO_FX.lowpassHz, q, sampleRate),
  ];
}

/** tanh soft clip, scaled so full scale in stays full scale out. */
export function softClip(x: number, drive: number = RADIO_FX.drive): number {
  return Math.tanh(drive * x) / Math.tanh(drive);
}

/**
 * Runs the radio voice over mono samples in [-1, 1]. Deterministic: the hiss comes from a seeded generator, so the same
 * recording always sounds the same.
 */
export function radioVoice(input: Float32Array, sampleRate: number, seed = 0x2545f491): Float32Array {
  const chain = radioChain(sampleRate);
  const out = new Float32Array(input.length);
  let rng = seed >>> 0 || 1;
  for (let i = 0; i < input.length; i++) {
    // xorshift32: cheap, repeatable white noise.
    rng ^= rng << 13;
    rng >>>= 0;
    rng ^= rng >>> 17;
    rng ^= rng << 5;
    rng >>>= 0;
    const noise = (rng / 0xffffffff) * 2 - 1;
    let x = input[i] + noise * RADIO_FX.hiss;
    for (const f of chain) x = step(f, x);
    out[i] = Math.max(-1, Math.min(1, softClip(x)));
  }
  return out;
}

export interface Pcm16 {
  sampleRate: number;
  channels: number;
  samples: Int16Array;
}

/** Reads a 16-bit PCM WAV (any chunk layout). Returns null for anything else, which is then served as it is. */
export function parseWav(buffer: Buffer): Pcm16 | null {
  if (buffer.length < 44 || buffer.toString('latin1', 0, 4) !== 'RIFF' || buffer.toString('latin1', 8, 12) !== 'WAVE') return null;
  let offset = 12;
  let format: { audioFormat: number; channels: number; sampleRate: number; bits: number } | null = null;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('latin1', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === 'fmt ' && body + 16 <= buffer.length) {
      format = { audioFormat: buffer.readUInt16LE(body), channels: buffer.readUInt16LE(body + 2), sampleRate: buffer.readUInt32LE(body + 4), bits: buffer.readUInt16LE(body + 14) };
    } else if (id === 'data') {
      if (!format || format.audioFormat !== 1 || format.bits !== 16 || format.channels < 1) return null;
      const end = Math.min(buffer.length, body + size);
      const count = Math.floor((end - body) / 2);
      const samples = new Int16Array(count);
      for (let i = 0; i < count; i++) samples[i] = buffer.readInt16LE(body + i * 2);
      return { sampleRate: format.sampleRate, channels: format.channels, samples };
    }
    offset = body + size + (size % 2);
  }
  return null;
}

/** A 16-bit PCM WAV around the samples. */
export function encodeWav({ sampleRate, channels, samples }: Pcm16): Buffer {
  const data = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) data.writeInt16LE(samples[i], i * 2);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8, 'latin1');
  header.write('fmt ', 12, 'latin1');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'latin1');
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

/** A recording with the radio voice on it (mixed down to mono). Anything that is not 16-bit PCM WAV comes back unchanged. */
export function radioFxWav(buffer: Buffer): Buffer {
  const pcm = parseWav(buffer);
  if (!pcm || pcm.samples.length === 0) return buffer;
  const frames = Math.floor(pcm.samples.length / pcm.channels);
  const mono = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let c = 0; c < pcm.channels; c++) sum += pcm.samples[i * pcm.channels + c];
    mono[i] = sum / pcm.channels / 32768;
  }
  const voiced = radioVoice(mono, pcm.sampleRate);
  const samples = new Int16Array(frames);
  for (let i = 0; i < frames; i++) samples[i] = Math.round(voiced[i] * 32767);
  return encodeWav({ sampleRate: pcm.sampleRate, channels: 1, samples });
}
