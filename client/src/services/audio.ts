/**
 * Tiny synthesised sound effects — no audio files, no copyrighted music.
 * The AudioContext is created lazily on the first user gesture (browser autoplay rules).
 */
const STORAGE_KEY = 'bump-club:sound';

let ctx: AudioContext | null = null;
let master: GainNode | null = null;
let enabled = readEnabled();
const listeners = new Set<(on: boolean) => void>();

function readEnabled(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) !== 'off';
  } catch {
    return true;
  }
}

export function isSoundEnabled(): boolean {
  return enabled;
}

export function setSoundEnabled(on: boolean): void {
  enabled = on;
  try {
    localStorage.setItem(STORAGE_KEY, on ? 'on' : 'off');
  } catch {
    /* ignore */
  }
  if (on) unlockAudio();
  listeners.forEach((l) => l(on));
}

export function onSoundChange(fn: (on: boolean) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Call from a click/tap handler so later sounds are allowed to play. */
export function unlockAudio(): void {
  if (!enabled) return;
  try {
    if (!ctx) {
      const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!AC) return;
      ctx = new AC();
      master = ctx.createGain();
      master.gain.value = 0.35;
      master.connect(ctx.destination);
    }
    if (ctx.state === 'suspended') void ctx.resume();
  } catch {
    ctx = null;
  }
}

function ready(): AudioContext | null {
  if (!enabled || !ctx || !master || ctx.state !== 'running') return null;
  return ctx;
}

function tone(freq: number, duration: number, opts: { type?: OscillatorType; gain?: number; to?: number; delay?: number } = {}): void {
  const ac = ready();
  if (!ac || !master) return;
  const t0 = ac.currentTime + (opts.delay ?? 0);
  const osc = ac.createOscillator();
  const g = ac.createGain();
  osc.type = opts.type ?? 'sine';
  osc.frequency.setValueAtTime(freq, t0);
  if (opts.to) osc.frequency.exponentialRampToValueAtTime(Math.max(20, opts.to), t0 + duration);
  g.gain.setValueAtTime(0.0001, t0);
  g.gain.exponentialRampToValueAtTime(opts.gain ?? 0.5, t0 + 0.012);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);
  osc.connect(g).connect(master);
  osc.start(t0);
  osc.stop(t0 + duration + 0.05);
}

let noiseBuffer: AudioBuffer | null = null;
function noise(duration: number, opts: { gain?: number; freq?: number; to?: number; q?: number } = {}): void {
  const ac = ready();
  if (!ac || !master) return;
  if (!noiseBuffer) {
    noiseBuffer = ac.createBuffer(1, ac.sampleRate * 0.5, ac.sampleRate);
    const data = noiseBuffer.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
  }
  const t0 = ac.currentTime;
  const src = ac.createBufferSource();
  src.buffer = noiseBuffer;
  const filter = ac.createBiquadFilter();
  filter.type = 'bandpass';
  filter.Q.value = opts.q ?? 1.2;
  filter.frequency.setValueAtTime(opts.freq ?? 1200, t0);
  if (opts.to) filter.frequency.exponentialRampToValueAtTime(opts.to, t0 + duration);
  const g = ac.createGain();
  g.gain.setValueAtTime(opts.gain ?? 0.5, t0);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);
  src.connect(filter).connect(g).connect(master);
  src.start(t0);
  src.stop(t0 + duration + 0.05);
}

// Throttle collision sounds so a pile-up doesn't become noise.
let lastHit = 0;

export const sfx = {
  countdown: () => tone(520, 0.16, { type: 'square', gain: 0.18 }),
  go: () => {
    tone(780, 0.12, { type: 'square', gain: 0.2 });
    tone(1040, 0.22, { type: 'square', gain: 0.18, delay: 0.08 });
  },
  dash: () => noise(0.18, { gain: 0.35, freq: 600, to: 3200, q: 0.8 }),
  hit: (power: number) => {
    const now = performance.now();
    if (now - lastHit < 60) return;
    lastHit = now;
    const p = Math.min(1, power / 1200);
    tone(180 - p * 70, 0.18, { type: 'triangle', gain: 0.5 + p * 0.3, to: 55 });
    noise(0.08, { gain: 0.3 + p * 0.3, freq: 2200, q: 0.6 });
  },
  bump: () => tone(240, 0.08, { type: 'sine', gain: 0.18, to: 140 }),
  eliminated: () => {
    tone(520, 0.45, { type: 'sawtooth', gain: 0.16, to: 90 });
    noise(0.3, { gain: 0.2, freq: 900, to: 200 });
  },
  warning: () => {
    tone(330, 0.18, { type: 'square', gain: 0.12 });
    tone(330, 0.18, { type: 'square', gain: 0.12, delay: 0.26 });
  },
  winner: () => {
    [523, 659, 784, 1046].forEach((f, i) => tone(f, 0.28, { type: 'triangle', gain: 0.28, delay: i * 0.11 }));
  },
  click: () => tone(880, 0.05, { type: 'sine', gain: 0.12 }),
};
