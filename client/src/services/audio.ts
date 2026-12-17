/**
 * All game audio is synthesised in the browser with the Web Audio API — no audio files, no licensed or
 * copyrighted music. Two independent channels:
 *
 *   • Sound effects — short tones/noise bursts (unchanged from v1), gated by `settings.sfx`.
 *   • Music        — an original looping chiptune generated live by a small step sequencer,
 *                    gated by `settings.music` and only while a room screen wants it.
 *
 * Browser autoplay rules: nothing is created until the first user gesture (tap/click/key).
 * A single AudioContext and at most one music loop exist at any time.
 */
import { getSettings, subscribeSettings } from './settings';

let ctx: AudioContext | null = null;
let sfxBus: GainNode | null = null;
let musicWanted = false;
let music: MusicLoop | null = null;

const stats = { sfxPlayed: 0, musicStarts: 0, musicStops: 0, resumes: 0, suspends: 0 };

const hasWindow = typeof window !== 'undefined';

/**
 * Outside a room the context is only kept awake briefly after an unlock or a sound (a settings
 * toggle's click, say), then suspended so the audio thread stops rendering silence.
 */
const IDLE_GRACE_MS = 2000;
/** After leaving a room: long enough for the music's 80 ms fade-out and a Leave click to finish. */
const LEAVE_GRACE_MS = 400;
/** A sound asked for while a resume is in flight is queued (it plays the moment the context runs) only this soon after the resume began. */
const RESUME_QUEUE_MS = 300;

/** Keep the context running until this time even outside a room (performance.now() ms). */
let holdUntil = 0;
/** State the most recently issued resume()/suspend() leads to, while it is in flight; null when settled. */
let target: 'running' | 'suspended' | null = null;
let opSeq = 0;
let opStartedAt = 0;
let idleTimer: ReturnType<typeof setTimeout> | null = null;

function AudioCtor(): typeof AudioContext | undefined {
  if (!hasWindow) return undefined;
  return window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
}

function pageHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

const now = () => performance.now();

// ---------------------------------------------------------------------------------------------
// Context lifecycle
// ---------------------------------------------------------------------------------------------

/**
 * Create/resume the AudioContext. Must run inside a user gesture the first time (browser autoplay
 * policy). Safe to call repeatedly. Does nothing while both music and sound effects are off.
 */
export function unlockAudio(): void {
  const s = getSettings();
  if (!s.sfx && !s.music) return;
  try {
    if (!ctx || ctx.state === 'closed') {
      const AC = AudioCtor();
      if (!AC) return;
      ctx = new AC();
      sfxBus = ctx.createGain();
      sfxBus.gain.value = 0.35;
      sfxBus.connect(ctx.destination);
      ctx.onstatechange = () => reconcileMusic();
      target = null;
    }
  } catch {
    ctx = null;
    sfxBus = null;
    return;
  }
  // A gesture outside a room (e.g. a settings toggle) keeps audio awake long enough for its own sound.
  holdUntil = Math.max(holdUntil, now() + IDLE_GRACE_MS);
  syncContext(); // resume() is issued synchronously, i.e. still inside the gesture (iOS needs that)
}

/** Room screens call this on mount (true) and unmount (false). Music only ever plays inside a room. */
export function setMusicWanted(on: boolean): void {
  if (musicWanted && !on) holdUntil = Math.max(holdUntil, now() + LEAVE_GRACE_MS);
  musicWanted = on;
  syncContext();
}

/** Should the context be running right now? In a room, or briefly after a gesture/sound elsewhere; never while hidden or with all audio off. */
function contextWanted(): boolean {
  const s = getSettings();
  return (s.sfx || s.music) && !pageHidden() && (musicWanted || now() < holdUntil);
}

/**
 * Bring the context to the state it should be in. Each call issues at most one resume()/suspend(),
 * and only when the state the last issued call leads to differs from what is wanted. Web Audio
 * runs these calls in the order they were made, so the last one wins and there is nothing to race.
 */
function syncContext(): void {
  reconcileMusic(); // stop the loop first when leaving, hiding or switching music off
  const c = ctx;
  if (!c || c.state === 'closed') return;
  const effective = target ?? (c.state === 'running' ? 'running' : 'suspended');
  const want = contextWanted();
  if (want && effective !== 'running') issue(c, 'running');
  else if (!want && effective === 'running') issue(c, 'suspended');
  armIdleTimer();
}

function issue(c: AudioContext, to: 'running' | 'suspended'): void {
  const seq = ++opSeq;
  target = to;
  opStartedAt = now();
  let p: Promise<void>;
  try {
    if (to === 'running') {
      stats.resumes++;
      p = c.resume();
    } else {
      stats.suspends++;
      p = c.suspend();
    }
  } catch (e) {
    p = Promise.reject(e);
  }
  const settle = (ok: boolean) => {
    if (seq !== opSeq || c !== ctx) return; // a later call superseded this one
    target = null;
    // A resume the browser refused (e.g. needs a fresh gesture): drop sounds queued behind it so they
    // can't all play late. The next gesture, visibility change or room entry tries again.
    if (!ok && to === 'running') dropQueuedSfx(c);
    reconcileMusic();
    armIdleTimer();
  };
  p.then(
    () => settle(true),
    () => settle(false),
  );
}

function dropQueuedSfx(c: AudioContext): void {
  try {
    sfxBus?.disconnect();
    sfxBus = c.createGain();
    sfxBus.gain.value = 0.35;
    sfxBus.connect(c.destination);
  } catch {
    /* context unusable; unlockAudio() will replace it */
  }
}

/** Outside a room, re-check once the hold expires so the context gets suspended. */
function armIdleTimer(): void {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null;
  if (!ctx || musicWanted || target === 'suspended') return;
  const wait = holdUntil - now();
  if (wait > 0) idleTimer = setTimeout(syncContext, wait + 20);
}

/** Start or stop the loop so it matches: wanted by a screen, enabled in settings, page visible, context running. */
function reconcileMusic(): void {
  const shouldPlay = musicWanted && getSettings().music && !pageHidden() && !!ctx && ctx.state === 'running' && target !== 'suspended';
  if (shouldPlay && !music) {
    music = new MusicLoop(ctx!);
    music.start();
    stats.musicStarts++;
  } else if (!shouldPlay && music) {
    music.stop();
    music = null;
    stats.musicStops++;
  }
}

if (hasWindow && typeof window.addEventListener === 'function') {
  // Any first interaction anywhere unlocks audio (e.g. someone who refreshed straight into a room);
  // inside a room any tap/key also wakes a context the browser suspended (iOS interruptions).
  // Outside a room, taps don't wake it: the buttons that make sounds unlock it themselves.
  const onGesture = () => {
    if (!ctx || (musicWanted && ctx.state !== 'running')) unlockAudio();
  };
  window.addEventListener('pointerdown', onGesture, { capture: true, passive: true });
  window.addEventListener('keydown', onGesture, { capture: true });
  document.addEventListener('visibilitychange', syncContext);
  // Settings changes apply at once. (Creating the context happens in the click handlers, never from
  // here, so a settings change can't create an AudioContext outside a user gesture.)
  subscribeSettings(() => syncContext());
}

/** Read-only counters for tests and debugging. */
export function audioDebug(): { context: AudioContextState | 'none'; musicPlaying: boolean; musicWanted: boolean; sfxPlayed: number; musicStarts: number; musicStops: number; resumes: number; suspends: number } {
  return { context: ctx?.state ?? 'none', musicPlaying: !!music, musicWanted, ...stats };
}

// ---------------------------------------------------------------------------------------------
// Sound effects
// ---------------------------------------------------------------------------------------------

function sfxReady(): AudioContext | null {
  if (!getSettings().sfx || !ctx || !sfxBus) return null;
  const running = ctx.state === 'running' && target !== 'suspended';
  // Just unlocked by this same click: schedule now, it sounds as soon as resume() completes.
  const resuming = target === 'running' && now() - opStartedAt < RESUME_QUEUE_MS;
  if (!running && !resuming) return null;
  if (!musicWanted) {
    holdUntil = Math.max(holdUntil, now() + IDLE_GRACE_MS);
    armIdleTimer();
  }
  return ctx;
}

function tone(freq: number, duration: number, opts: { type?: OscillatorType; gain?: number; to?: number; delay?: number } = {}): void {
  const ac = sfxReady();
  if (!ac || !sfxBus) return;
  stats.sfxPlayed++;
  const t0 = ac.currentTime + (opts.delay ?? 0);
  const osc = ac.createOscillator();
  const g = ac.createGain();
  osc.type = opts.type ?? 'sine';
  osc.frequency.setValueAtTime(freq, t0);
  if (opts.to) osc.frequency.exponentialRampToValueAtTime(Math.max(20, opts.to), t0 + duration);
  g.gain.setValueAtTime(0.0001, t0);
  g.gain.exponentialRampToValueAtTime(opts.gain ?? 0.5, t0 + 0.012);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);
  osc.connect(g).connect(sfxBus);
  osc.start(t0);
  osc.stop(t0 + duration + 0.05);
}

let noiseBuffer: AudioBuffer | null = null;
function getNoise(ac: AudioContext): AudioBuffer {
  if (!noiseBuffer || noiseBuffer.sampleRate !== ac.sampleRate) {
    noiseBuffer = ac.createBuffer(1, Math.floor(ac.sampleRate * 0.5), ac.sampleRate);
    const data = noiseBuffer.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
  }
  return noiseBuffer;
}

function noise(duration: number, opts: { gain?: number; freq?: number; to?: number; q?: number } = {}): void {
  const ac = sfxReady();
  if (!ac || !sfxBus) return;
  stats.sfxPlayed++;
  const t0 = ac.currentTime;
  const src = ac.createBufferSource();
  src.buffer = getNoise(ac);
  const filter = ac.createBiquadFilter();
  filter.type = 'bandpass';
  filter.Q.value = opts.q ?? 1.2;
  filter.frequency.setValueAtTime(opts.freq ?? 1200, t0);
  if (opts.to) filter.frequency.exponentialRampToValueAtTime(opts.to, t0 + duration);
  const g = ac.createGain();
  g.gain.setValueAtTime(opts.gain ?? 0.5, t0);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);
  src.connect(filter).connect(g).connect(sfxBus);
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
  /** You scored: short rising blip. */
  point: () => {
    tone(880, 0.09, { type: 'square', gain: 0.14 });
    tone(1320, 0.14, { type: 'square', gain: 0.14, delay: 0.07 });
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

// ---------------------------------------------------------------------------------------------
// Music — original 4-bar loop, generated note by note (A minor: Am – F – C – G), 118 BPM.
// ---------------------------------------------------------------------------------------------

const BPM = 118;
const STEP = 60 / BPM / 4; // one 16th note, seconds
const LOOKAHEAD_S = 0.2;
const TICK_MS = 50;
const MUSIC_VOLUME = 0.2;

const midi = (n: number) => 440 * Math.pow(2, (n - 69) / 12);
// Chord roots (MIDI) per bar and the three chord tones used by the arpeggio.
const BARS: Array<{ root: number; tones: [number, number, number] }> = [
  { root: 45, tones: [69, 72, 76] }, // Am
  { root: 41, tones: [65, 69, 72] }, // F
  { root: 48, tones: [67, 72, 76] }, // C
  { root: 43, tones: [67, 71, 74] }, // G
];
const BASS_STEPS = new Set([0, 3, 6, 8, 11, 14]);
const ARP_ORDER = [0, 1, 2, 1];

class MusicLoop {
  private readonly bus: GainNode;
  private timer: ReturnType<typeof setInterval> | null = null;
  private step = 0;
  private nextTime = 0;

  constructor(private readonly ac: AudioContext) {
    this.bus = ac.createGain();
    this.bus.gain.setValueAtTime(0.0001, ac.currentTime);
    this.bus.gain.exponentialRampToValueAtTime(MUSIC_VOLUME, ac.currentTime + 0.6); // fade in
    this.bus.connect(ac.destination);
  }

  start(): void {
    this.nextTime = this.ac.currentTime + 0.08;
    this.timer = setInterval(() => this.schedule(), TICK_MS);
    this.schedule();
  }

  /** Fade out quickly, stop the scheduler and release the output node. Idempotent. */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    const t = this.ac.currentTime;
    try {
      this.bus.gain.cancelScheduledValues(t);
      this.bus.gain.setValueAtTime(Math.max(0.0001, this.bus.gain.value), t);
      this.bus.gain.exponentialRampToValueAtTime(0.0001, t + 0.08);
    } catch {
      /* context closing */
    }
    const bus = this.bus;
    setTimeout(() => bus.disconnect(), 200);
  }

  private schedule(): void {
    while (this.nextTime < this.ac.currentTime + LOOKAHEAD_S) {
      this.playStep(this.step, this.nextTime);
      this.step = (this.step + 1) % 64;
      this.nextTime += STEP;
    }
  }

  private playStep(step: number, t: number): void {
    const bar = BARS[Math.floor(step / 16)];
    const s = step % 16;
    if (s % 4 === 0) this.kick(t);
    if (s === 4 || s === 12) this.snare(t);
    if (s % 2 === 0) this.hat(t, s % 4 === 2 ? 0.06 : 0.03);
    if (BASS_STEPS.has(s)) this.note(midi(bar.root + (s === 14 ? 12 : 0)), t, STEP * 1.6, 'triangle', 0.5);
    if (s % 2 === 0) this.note(midi(bar.tones[ARP_ORDER[(s / 2) % 4]]), t, STEP * 0.9, 'square', 0.07, 2400);
    if (s === 0 || s === 10) this.note(midi(bar.tones[2] + 12), t, STEP * 3, 'sine', 0.08);
  }

  private note(freq: number, t: number, dur: number, type: OscillatorType, gain: number, lowpass?: number): void {
    const osc = this.ac.createOscillator();
    const g = this.ac.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(gain, t + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    if (lowpass) {
      const f = this.ac.createBiquadFilter();
      f.type = 'lowpass';
      f.frequency.value = lowpass;
      osc.connect(f).connect(g);
    } else {
      osc.connect(g);
    }
    g.connect(this.bus);
    osc.start(t);
    osc.stop(t + dur + 0.02);
  }

  private kick(t: number): void {
    const osc = this.ac.createOscillator();
    const g = this.ac.createGain();
    osc.frequency.setValueAtTime(140, t);
    osc.frequency.exponentialRampToValueAtTime(45, t + 0.12);
    g.gain.setValueAtTime(0.7, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.16);
    osc.connect(g).connect(this.bus);
    osc.start(t);
    osc.stop(t + 0.18);
  }

  private noiseHit(t: number, dur: number, gain: number, type: BiquadFilterType, freq: number): void {
    const src = this.ac.createBufferSource();
    src.buffer = getNoise(this.ac);
    const f = this.ac.createBiquadFilter();
    f.type = type;
    f.frequency.value = freq;
    const g = this.ac.createGain();
    g.gain.setValueAtTime(gain, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(f).connect(g).connect(this.bus);
    src.start(t);
    src.stop(t + dur + 0.02);
  }

  private snare(t: number): void {
    this.noiseHit(t, 0.12, 0.22, 'bandpass', 1800);
  }

  private hat(t: number, gain: number): void {
    this.noiseHit(t, 0.04, gain, 'highpass', 7000);
  }
}
