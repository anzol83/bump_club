import type { GameSocket } from '../services/socket';

const KEY_DIRS: Record<string, [number, number]> = {
  KeyW: [0, -1],
  ArrowUp: [0, -1],
  KeyS: [0, 1],
  ArrowDown: [0, 1],
  KeyA: [-1, 0],
  ArrowLeft: [-1, 0],
  KeyD: [1, 0],
  ArrowRight: [1, 0],
};
const DASH_KEYS = new Set(['Space', 'ShiftLeft', 'ShiftRight', 'KeyJ', 'KeyK', 'Enter']);

const SEND_INTERVAL_MS = 33; // ≤ 30 input packets per second
const HEARTBEAT_MS = 250; // resend held input so a reconnect never leaves us "stuck"

/**
 * Turns keyboard + touch joystick state into movement intents and sends them to the server.
 * Only the *direction* is sent — the server owns positions, speed and cooldowns.
 */
export class InputController {
  private keys = new Set<string>();
  private joy: [number, number] = [0, 0];
  private lastSent: [number, number] = [0, 0];
  private lastSentAt = 0;
  private pending: ReturnType<typeof setTimeout> | null = null;
  private heartbeat: ReturnType<typeof setInterval>;
  private enabled = true;
  /** An input change happened while offline and hasn't reached the server yet. */
  private owed = false;

  private lastDashAt = 0;

  constructor(
    private readonly socket: GameSocket,
    private readonly onDash: () => void,
    /** Optional: drop presses the server would certainly ignore (see dashGate.ts). */
    private readonly canDash?: (lastSentAt: number, now: number) => boolean,
  ) {
    window.addEventListener('keydown', this.handleKeyDown);
    window.addEventListener('keyup', this.handleKeyUp);
    window.addEventListener('blur', this.clear);
    document.addEventListener('visibilitychange', this.handleVisibility);
    this.heartbeat = setInterval(() => {
      if (this.owed || this.lastSent[0] !== 0 || this.lastSent[1] !== 0) this.send(true);
    }, HEARTBEAT_MS);
  }

  dispose(): void {
    window.removeEventListener('keydown', this.handleKeyDown);
    window.removeEventListener('keyup', this.handleKeyUp);
    window.removeEventListener('blur', this.clear);
    document.removeEventListener('visibilitychange', this.handleVisibility);
    clearInterval(this.heartbeat);
    if (this.pending) clearTimeout(this.pending);
    if (this.socket.connected) this.socket.emit('game:input', { x: 0, y: 0 });
  }

  setEnabled(on: boolean): void {
    this.enabled = on;
    if (!on) this.clear();
  }

  /** Touch joystick vector, magnitude 0..1. */
  setJoystick(x: number, y: number): void {
    this.joy = [x, y];
    this.schedule();
  }

  dash(): void {
    if (!this.enabled) return;
    const now = performance.now();
    if (this.canDash && !this.canDash(this.lastDashAt, now)) return;
    this.lastDashAt = now;
    if (this.socket.connected) this.socket.emit('game:dash'); // never queued: see send()
    this.onDash();
  }

  private handleKeyDown = (e: KeyboardEvent): void => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const target = e.target as HTMLElement | null;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;
    if (KEY_DIRS[e.code]) {
      e.preventDefault();
      this.keys.add(e.code);
      this.schedule();
    } else if (DASH_KEYS.has(e.code)) {
      // Don't steal Enter/Space from focused buttons (keyboard menu accessibility).
      if (target && target.tagName === 'BUTTON' && (e.code === 'Enter' || e.code === 'Space')) return;
      e.preventDefault();
      if (!e.repeat) this.dash();
    }
  };

  private handleKeyUp = (e: KeyboardEvent): void => {
    if (this.keys.delete(e.code)) this.schedule();
  };

  private handleVisibility = (): void => {
    if (document.hidden) this.clear();
  };

  private clear = (): void => {
    this.keys.clear();
    this.joy = [0, 0];
    this.schedule();
  };

  private vector(): [number, number] {
    if (!this.enabled) return [0, 0];
    let x = 0;
    let y = 0;
    for (const k of this.keys) {
      x += KEY_DIRS[k][0];
      y += KEY_DIRS[k][1];
    }
    if (x !== 0 || y !== 0) {
      const len = Math.hypot(x, y);
      return [x / len, y / len];
    }
    return this.joy;
  }

  private schedule(): void {
    const wait = SEND_INTERVAL_MS - (performance.now() - this.lastSentAt);
    if (wait <= 0) this.send(false);
    else if (!this.pending) this.pending = setTimeout(() => this.send(false), wait);
  }

  private send(force: boolean): void {
    if (this.pending) {
      clearTimeout(this.pending);
      this.pending = null;
    }
    // While the connection is down, send nothing rather than let socket.io queue it: the queued
    // backlog is flushed all at once on reconnect, the server's rate limit treats that as flooding
    // and drops the socket. After reconnecting, the heartbeat re-sends the current input.
    if (!this.socket.connected) {
      this.owed = true;
      return;
    }
    this.owed = false;
    const [x, y] = this.vector();
    const qx = Math.round(x * 100) / 100;
    const qy = Math.round(y * 100) / 100;
    if (!force && qx === this.lastSent[0] && qy === this.lastSent[1]) return;
    this.lastSent = [qx, qy];
    this.lastSentAt = performance.now();
    this.socket.emit('game:input', { x: qx, y: qy });
  }
}
