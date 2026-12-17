/**
 * Minimal browser stand-ins (localStorage, window events, document visibility, Web Audio) so the
 * client's audio + settings modules can be tested in Node. Import this BEFORE the module under test.
 */
export class MemoryStorage {
  data = new Map<string, string>();
  getItem(k: string) {
    return this.data.has(k) ? this.data.get(k)! : null;
  }
  setItem(k: string, v: string) {
    this.data.set(k, String(v));
  }
  removeItem(k: string) {
    this.data.delete(k);
  }
  clear() {
    this.data.clear();
  }
}

class FakeParam {
  value = 0;
  setValueAtTime(v: number) {
    this.value = v;
    return this;
  }
  exponentialRampToValueAtTime(v: number) {
    this.value = v;
    return this;
  }
  linearRampToValueAtTime(v: number) {
    this.value = v;
    return this;
  }
  cancelScheduledValues() {
    return this;
  }
}

export const audioLog = { contexts: 0, oscillators: 0, sources: 0, disconnects: 0, destinationLinks: 0 };

class FakeNode {
  connectedTo: unknown = null;
  constructor(readonly ctx: FakeAudioContext) {}
  connect<T>(n: T): T {
    this.connectedTo = n;
    if (n === (this.ctx.destination as unknown)) audioLog.destinationLinks++;
    return n;
  }
  disconnect() {
    this.connectedTo = null;
    audioLog.disconnects++;
  }
}
class FakeGain extends FakeNode {
  gain = new FakeParam();
}
class FakeOsc extends FakeNode {
  type = 'sine';
  frequency = new FakeParam();
  start() {}
  stop() {}
}
class FakeFilter extends FakeNode {
  type = 'lowpass';
  frequency = new FakeParam();
  Q = new FakeParam();
}
class FakeSource extends FakeNode {
  buffer: unknown = null;
  start() {}
  stop() {}
}

export class FakeAudioContext {
  static instances: FakeAudioContext[] = [];
  /**
   * Test knobs. delayMs > 0 makes resume()/suspend() settle asynchronously (like real browsers),
   * applying the state change when they settle; rejectResume makes resume() fail (autoplay refusal).
   */
  static delayMs = 0;
  static rejectResume = false;
  state: AudioContextState = 'suspended';
  ops: string[] = [];
  sampleRate = 8000;
  destination = { kind: 'destination' };
  onstatechange: (() => void) | null = null;
  private readonly t0 = performance.now();
  constructor() {
    audioLog.contexts++;
    FakeAudioContext.instances.push(this);
  }
  get currentTime() {
    return (performance.now() - this.t0) / 1000;
  }
  resume() {
    this.ops.push('resume');
    if (FakeAudioContext.rejectResume) return Promise.reject(new Error('NotAllowedError'));
    return this.settle('running');
  }
  suspend() {
    this.ops.push('suspend');
    return this.settle('suspended');
  }
  private settle(to: AudioContextState): Promise<void> {
    const apply = () => {
      if (this.state === to) return;
      this.state = to;
      this.onstatechange?.();
    };
    if (FakeAudioContext.delayMs <= 0) {
      apply();
      return Promise.resolve();
    }
    return new Promise((r) => setTimeout(() => (apply(), r()), FakeAudioContext.delayMs));
  }
  createGain() {
    return new FakeGain(this);
  }
  createOscillator() {
    audioLog.oscillators++;
    return new FakeOsc(this);
  }
  createBiquadFilter() {
    return new FakeFilter(this);
  }
  createBufferSource() {
    audioLog.sources++;
    return new FakeSource(this);
  }
  createBuffer(_c: number, len: number, rate: number) {
    const data = new Float32Array(len);
    return { sampleRate: rate, getChannelData: () => data };
  }
}

const target = new EventTarget();
export const fakeDocument = Object.assign(new EventTarget(), { visibilityState: 'visible' as DocumentVisibilityState });

export function setHidden(hidden: boolean): void {
  fakeDocument.visibilityState = hidden ? 'hidden' : 'visible';
  fakeDocument.dispatchEvent(new Event('visibilitychange'));
}

export function gesture(): void {
  target.dispatchEvent(new Event('pointerdown'));
}

export const storage = new MemoryStorage();

const g = globalThis as Record<string, unknown>;
g.localStorage = storage;
g.document = fakeDocument;
g.window = Object.assign(g, {
  AudioContext: FakeAudioContext,
  addEventListener: target.addEventListener.bind(target),
  removeEventListener: target.removeEventListener.bind(target),
  dispatchEvent: target.dispatchEvent.bind(target),
});
