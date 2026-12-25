import { ARENA_START_RADIUS, COLORS, PLAYER_RADIUS } from './constants';
import { debugStats } from './debugStats';
import { gameFeed, type InterpPlayer, type InterpState } from './SnapshotBuffer';
import { traceShape } from './shapes';
import { sfx } from '../services/audio';
import type { GameEvent, PlayerShape } from '../types/protocol';

export interface PlayerInfo {
  name: string;
  color: string;
  shape: PlayerShape;
}

export interface HudRefs {
  timer: HTMLElement | null;
  mode: HTMLElement | null;
  alive: HTMLElement | null;
  countdown: HTMLElement | null;
  dashButton: HTMLElement | null;
}

export interface Insets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

import type { ToastKind } from '../services/toasts';
export type { ToastKind };

interface Ring {
  x: number;
  y: number;
  r0: number;
  r1: number;
  t0: number;
  life: number;
  color: string;
  width: number;
}
interface Particle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  t0: number;
  life: number;
  color: string;
  size: number;
}
interface Ghost {
  x: number;
  y: number;
  angle: number;
  info: PlayerInfo;
  t0: number;
}
interface TrailPoint {
  x: number;
  y: number;
  a: number;
  t: number;
}

/** Draw at most ~60 times a second, whatever the display's refresh rate (60/90/120/144 Hz). */
const FRAME_INTERVAL_MS = 1000 / 60;
/** rAF timestamps jitter by a fraction of a ms; without slack a 60 Hz display would drop to 30 fps. */
const FRAME_SLACK_MS = 1;
/** After the round stops being live, keep drawing this long so knockout effects and ghosts finish. */
const SETTLE_MS = 1000;

/**
 * Owns the canvas: interpolation sampling, effects, sounds and drawing.
 * Lives outside React so the 60fps loop never triggers re-renders.
 */
export class GameClient {
  private ctx: CanvasRenderingContext2D;
  /** Pending requestAnimationFrame id, 0 when no frame is scheduled. At most one is ever pending. */
  private raf = 0;
  /** Live (countdown/playing): draw continuously. Not live: settle for SETTLE_MS, draw a final frame, stop. */
  private live = true;
  private stopAt = Infinity;
  private disposed = false;
  /** Timestamp the 60 fps cap measures from (advanced in whole frame steps to avoid drift). */
  private lastDrawAt = -Infinity;
  private dpr = 1;
  private width = 0;
  private height = 0;
  private cx = 0;
  private cy = 0;
  private scale = 1;
  /** Arena radius at match start — 1v1 arenas are smaller, so the view zooms in to fit. */
  private startRadius = ARENA_START_RADIUS;
  private lastModeText = '';
  private insets: Insets = { top: 0, right: 0, bottom: 0, left: 0 };
  private players = new Map<string, PlayerInfo>();
  private rings: Ring[] = [];
  private particles: Particle[] = [];
  private ghosts: Ghost[] = [];
  private flashes = new Map<string, number>();
  private trails = new Map<string, TrailPoint[]>();
  private shake = 0;
  private lastFrame = performance.now();
  private lastCountdownText = '';
  private goUntil = 0;
  private lastTimerText = '';
  private lastAliveText = '';
  private lastCooldown = -1;
  private unsubEvents: () => void;
  private resizeObs: ResizeObserver;
  private lastState: InterpState | null = null;
  private fontFamily = getComputedStyle(document.body).fontFamily || 'sans-serif';
  private labelFontPx = -1;
  private labelFont = '';

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly myId: string,
    private readonly hud: HudRefs,
    private readonly opts: { reducedMotion: boolean; onToast: (text: string, kind: ToastKind) => void },
  ) {
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('Canvas 2D not supported');
    this.ctx = ctx;
    this.resizeObs = new ResizeObserver(() => this.resize());
    this.resizeObs.observe(canvas.parentElement ?? canvas);
    this.resize();
    // Sounds/feedback tied to *our* inputs play instantly; world effects wait for the interpolated view.
    this.unsubEvents = gameFeed.onEvent((e) => this.onImmediateEvent(e));
    this.schedule();
  }

  dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.resizeObs.disconnect();
    this.unsubEvents();
  }

  /**
   * Live = a countdown or a round is on screen, so draw continuously. When the round stops being
   * live (between-round results, paused, final results), keep drawing for SETTLE_MS so the last
   * knockout's effects play out, draw one final frame, then stop asking for animation frames.
   * Only drawing stops: sockets, room state and round transitions don't run in this loop.
   */
  setLive(live: boolean): void {
    if (this.disposed) return;
    this.live = live;
    if (live) {
      this.stopAt = Infinity;
      this.schedule();
    } else if (this.stopAt === Infinity) {
      this.stopAt = performance.now() + SETTLE_MS;
      this.schedule();
    }
  }

  /** True while an animation frame is pending (for tests and debugging). */
  get isRendering(): boolean {
    return this.raf !== 0;
  }

  /** Ask for a frame. Never creates a second loop: if one is already pending, this does nothing. */
  private schedule(): void {
    if (this.disposed || this.raf !== 0) return;
    this.raf = requestAnimationFrame(this.frame);
  }

  /** Static screen changed size or layout: draw it once more (the loop stays stopped afterwards). */
  private redrawIfStopped(): void {
    if (!this.live && this.raf === 0 && !this.disposed) {
      this.stopAt = performance.now();
      this.lastDrawAt = -Infinity;
      this.schedule();
    }
  }

  setPlayers(list: Array<{ id: string } & PlayerInfo>): void {
    for (const p of list) this.players.set(p.id, { name: p.name, color: p.color, shape: p.shape });
  }

  setInsets(insets: Insets): void {
    this.insets = insets;
    this.layout();
    this.redrawIfStopped();
  }

  /** Optimistic local feedback when we press dash and our cooldown looks ready. */
  localDashFeedback(): void {
    const me = this.lastState?.players.find((p) => p.i === this.myId);
    if (me && me.e && me.c <= 0.02 && this.lastState?.ph === 'playing') sfx.dash();
  }

  myCooldown(): number {
    return this.lastState?.players.find((p) => p.i === this.myId)?.c ?? 0;
  }

  // ---------- layout ----------

  private resize(): void {
    const host = this.canvas.parentElement ?? this.canvas;
    const rect = host.getBoundingClientRect();
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.width = Math.max(1, Math.round(rect.width));
    this.height = Math.max(1, Math.round(rect.height));
    this.canvas.width = Math.round(this.width * this.dpr);
    this.canvas.height = Math.round(this.height * this.dpr);
    this.canvas.style.width = `${this.width}px`;
    this.canvas.style.height = `${this.height}px`;
    this.layout();
    // Resizing clears the canvas, so a stopped (static) screen needs one fresh frame.
    this.redrawIfStopped();
  }

  private layout(): void {
    const { top, right, bottom, left } = this.insets;
    const w = Math.max(100, this.width - left - right);
    const h = Math.max(100, this.height - top - bottom);
    const size = Math.min(w, h);
    this.cx = left + w / 2;
    this.cy = top + h / 2;
    this.scale = size / 2 / (this.startRadius + 28);
  }

  // ---------- events ----------

  private onImmediateEvent(e: GameEvent): void {
    if (e.type === 'countdown') sfx.countdown();
    if (e.type === 'start') {
      sfx.go();
      this.goUntil = performance.now() + 800;
    }
    if (e.type === 'shrink') {
      sfx.warning();
      this.opts.onToast(e.seconds > 0 ? `Arena shrinking in ${e.seconds}s` : 'Arena shrinking', 'warn');
    }
    if (e.type === 'winner') sfx.winner();
  }

  private onTimedEvent(e: GameEvent, now: number): void {
    switch (e.type) {
      case 'hit': {
        const color = this.players.get(e.by)?.color ?? COLORS.ink;
        const p = Math.min(1, e.power / 1200);
        this.rings.push({ x: e.x, y: e.y, r0: 10, r1: 70 + p * 60, t0: now, life: 380, color, width: 4 });
        this.rings.push({ x: e.x, y: e.y, r0: 4, r1: 40, t0: now, life: 220, color: COLORS.ink, width: 2 });
        this.burst(e.x, e.y, color, this.opts.reducedMotion ? 6 : 16, 280 + p * 260);
        this.flashes.set(e.target, now + 140);
        if (!this.opts.reducedMotion) this.shake = Math.max(this.shake, 4 + p * 9 * (e.target === this.myId || e.by === this.myId ? 1.4 : 0.7));
        sfx.hit(e.power);
        break;
      }
      case 'bump':
        this.rings.push({ x: e.x, y: e.y, r0: 6, r1: 34, t0: now, life: 240, color: COLORS.muted, width: 2 });
        sfx.bump();
        break;
      case 'eliminated': {
        const info = this.players.get(e.id);
        if (info) {
          const last = this.lastState?.players.find((p) => p.i === e.id);
          this.ghosts.push({ x: e.x, y: e.y, angle: last?.a ?? 0, info, t0: now });
          this.burst(e.x, e.y, info.color, this.opts.reducedMotion ? 8 : 24, 380);
          this.rings.push({ x: e.x, y: e.y, r0: 10, r1: 110, t0: now, life: 520, color: COLORS.danger, width: 3 });
        }
        if (!this.opts.reducedMotion) this.shake = Math.max(this.shake, e.id === this.myId ? 14 : 6);
        sfx.eliminated();
        const name = info?.name ?? 'Someone';
        const byName = e.by ? (this.players.get(e.by)?.name ?? 'Someone') : null;
        const left = `${e.remaining} left`;
        if (e.by === this.myId) {
          // Server credited this knockout to us — that is our point.
          sfx.point();
          this.opts.onToast(`You bumped out ${name} · +1 point`, 'point');
        } else if (e.id === this.myId) {
          this.opts.onToast(byName ? `${byName} bumped you out · ${left}` : `You fell out · ${left}`, 'ko');
        } else if (e.reason === 'left') {
          this.opts.onToast(`${name} left · ${left}`, 'ko');
        } else {
          this.opts.onToast(byName ? `${byName} bumped out ${name} · ${left}` : `${name} fell out · no point · ${left}`, 'ko');
        }
        break;
      }
      default:
        break;
    }
  }

  private burst(x: number, y: number, color: string, count: number, speed: number): void {
    const now = performance.now();
    for (let i = 0; i < count; i++) {
      const a = Math.random() * Math.PI * 2;
      const s = speed * (0.35 + Math.random() * 0.65);
      this.particles.push({ x, y, vx: Math.cos(a) * s, vy: Math.sin(a) * s, t0: now, life: 380 + Math.random() * 260, color, size: 2 + Math.random() * 3 });
    }
    if (this.particles.length > 400) this.particles.splice(0, this.particles.length - 400);
  }

  // ---------- frame ----------

  private frame = (now: number): void => {
    this.raf = 0;
    if (this.disposed) return;
    // Settled after the round ended: draw this final frame and don't ask for another.
    const finalFrame = !this.live && now >= this.stopAt;
    if (!finalFrame) this.schedule();

    // 60 fps cap: on 90/120/144 Hz displays, skip callbacks that come too soon after the last draw.
    const since = now - this.lastDrawAt;
    if (!finalFrame && since < FRAME_INTERVAL_MS - FRAME_SLACK_MS) return;
    // Step the reference in whole frame intervals so 90 Hz still averages 60 draws/s; resync after a long gap.
    this.lastDrawAt =
      since > FRAME_INTERVAL_MS * 4 ? now : this.lastDrawAt + FRAME_INTERVAL_MS * Math.max(1, Math.floor((since + FRAME_SLACK_MS) / FRAME_INTERVAL_MS));

    // dt is the real time since the previous *drawn* frame, so effects move at the same speed at any cap.
    const dt = Math.min(0.05, (now - this.lastFrame) / 1000);
    this.lastFrame = now;

    for (const e of gameFeed.drainEvents(now)) this.onTimedEvent(e, now);
    const state = gameFeed.sample(now);
    if (state) {
      this.lastState = state;
      if (state.r0 > 0 && state.r0 !== this.startRadius) {
        this.startRadius = state.r0;
        this.layout();
      }
    }

    this.updateHud(state, now);
    const drawStart = debugStats.enabled ? performance.now() : 0;
    this.draw(state, now, dt);
    if (debugStats.enabled && state?.ph === 'playing') {
      debugStats.frame(now, performance.now() - drawStart, state.players.some((p) => p.stale));
    }
  };

  private updateHud(state: InterpState | null, now: number): void {
    if (!state) return;
    // Countdown / "BUMP!" overlay
    let cd = '';
    if (state.ph === 'countdown' && state.el < 0) cd = String(Math.max(1, Math.ceil(-state.el / 1000)));
    else if (now < this.goUntil) cd = 'BUMP!';
    if (cd !== this.lastCountdownText && this.hud.countdown) {
      this.lastCountdownText = cd;
      this.hud.countdown.textContent = cd;
      this.hud.countdown.dataset.visible = cd ? 'true' : 'false';
      // restart the pop animation
      this.hud.countdown.style.animation = 'none';
      void this.hud.countdown.offsetWidth;
      this.hud.countdown.style.animation = '';
    }

    const modeText = state.m === 'duel' ? '1v1' : 'FFA';
    if (modeText !== this.lastModeText && this.hud.mode) {
      this.lastModeText = modeText;
      this.hud.mode.textContent = modeText;
      this.hud.mode.title = state.m === 'duel' ? '1v1 duel' : 'Free-for-all';
    }

    const secs = Math.max(0, Math.floor(state.el / 1000));
    const timer = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
    if (timer !== this.lastTimerText && this.hud.timer) {
      this.lastTimerText = timer;
      this.hud.timer.textContent = timer;
    }

    let alive = 0;
    for (const p of state.players) if (p.e) alive++;
    const aliveText = `${alive}/${state.players.length}`;
    if (aliveText !== this.lastAliveText && this.hud.alive) {
      this.lastAliveText = aliveText;
      this.hud.alive.textContent = aliveText;
    }

    const me = state.players.find((p) => p.i === this.myId);
    const c = me ? Math.round(me.c * 50) / 50 : 0;
    if (c !== this.lastCooldown && this.hud.dashButton) {
      this.lastCooldown = c;
      this.hud.dashButton.style.setProperty('--cd', String(c));
      this.hud.dashButton.dataset.ready = c <= 0 ? 'true' : 'false';
    }
  }

  // World → screen (CSS px). Two scalar helpers instead of a returned tuple: no per-call allocation.
  private sx(x: number): number {
    return this.cx + x * this.scale;
  }
  private sy(y: number): number {
    return this.cy + y * this.scale;
  }

  private draw(state: InterpState | null, now: number, dt: number): void {
    const { ctx } = this;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = COLORS.bg;
    ctx.fillRect(0, 0, this.width, this.height);

    if (this.shake > 0.1) {
      ctx.translate((Math.random() - 0.5) * this.shake, (Math.random() - 0.5) * this.shake);
      this.shake *= Math.exp(-12 * dt);
    } else this.shake = 0;

    const r = state?.r ?? this.startRadius;
    const tr = state?.tr ?? r;
    this.drawArena(r, tr, now);
    if (!state) return;

    const s = this.scale;
    const pr = PLAYER_RADIUS * s;

    // Trails (dash afterimages)
    for (const p of state.players) {
      let trail = this.trails.get(p.i);
      if (!trail) this.trails.set(p.i, (trail = []));
      if (p.e && (p.d || p.k) && !this.opts.reducedMotion) trail.push({ x: p.x, y: p.y, a: p.a, t: now });
      while (trail.length && now - trail[0].t > 160) trail.shift();
      const info = this.players.get(p.i);
      if (!info) continue;
      for (const pt of trail) {
        const age = (now - pt.t) / 160;
        const sx = this.sx(pt.x);
        const sy = this.sy(pt.y);
        ctx.globalAlpha = (1 - age) * 0.28;
        ctx.fillStyle = info.color;
        traceShape(ctx, info.shape, sx, sy, pr * (1 - age * 0.3), pt.a);
        ctx.fill();
      }
      ctx.globalAlpha = 1;
    }

    // Shadows
    ctx.fillStyle = 'rgba(0,0,0,0.35)';
    for (const p of state.players) {
      if (!p.e) continue;
      const sx = this.sx(p.x);
      const sy = this.sy(p.y);
      ctx.beginPath();
      ctx.ellipse(sx, sy + pr * 0.55, pr * 0.95, pr * 0.42, 0, 0, Math.PI * 2);
      ctx.fill();
    }

    // Draw others first, local player on top (two passes instead of copying + sorting every frame)
    let mine: InterpPlayer | null = null;
    for (const p of state.players) {
      if (p.i === this.myId) mine = p;
      else if (p.e) this.drawPlayer(p, now, pr);
    }
    if (mine?.e) this.drawPlayer(mine, now, pr);

    this.drawGhosts(now, pr);
    this.drawEffects(now, dt);

    // Name labels on top of everything
    const fontPx = Math.max(10, Math.min(13, 13 * s * 1.6));
    if (fontPx !== this.labelFontPx) {
      this.labelFontPx = fontPx;
      this.labelFont = `600 ${fontPx}px ${this.fontFamily}`;
    }
    ctx.font = this.labelFont;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    for (const p of state.players) {
      if (!p.e) continue;
      const info = this.players.get(p.i);
      if (!info) continue;
      const sx = this.sx(p.x);
      const sy = this.sy(p.y);
      const mine = p.i === this.myId;
      const label = mine ? 'YOU' : info.name;
      ctx.globalAlpha = p.dc ? 0.5 : 1;
      ctx.fillStyle = mine ? COLORS.accent : 'rgba(244,245,239,0.78)';
      ctx.fillText(p.dc ? `${label} · offline` : label, sx, sy - pr * 1.35);
    }
    ctx.globalAlpha = 1;
  }

  private drawArena(r: number, tr: number, now: number): void {
    const { ctx } = this;
    const s = this.scale;
    const [cx, cy] = [this.cx, this.cy];
    const shrinking = r < this.startRadius - 0.5 || tr < r - 0.5;

    // Original footprint, so players can see how much has gone.
    if (r < this.startRadius - 1) {
      ctx.strokeStyle = 'rgba(59,68,62,0.55)';
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 8]);
      ctx.beginPath();
      ctx.arc(cx, cy, this.startRadius * s, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Floor
    const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, Math.max(1, r * s));
    grad.addColorStop(0, '#202723');
    grad.addColorStop(1, COLORS.surface);
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(cx, cy, Math.max(0, r * s), 0, Math.PI * 2);
    ctx.fill();

    // Subtle floor markings
    ctx.strokeStyle = 'rgba(244,245,239,0.035)';
    ctx.lineWidth = 1;
    for (const f of [0.33, 0.66]) {
      ctx.beginPath();
      ctx.arc(cx, cy, this.startRadius * f * s, 0, Math.PI * 2);
      if (this.startRadius * f < r) ctx.stroke();
    }
    ctx.fillStyle = 'rgba(244,245,239,0.06)';
    ctx.beginPath();
    ctx.arc(cx, cy, 3, 0, Math.PI * 2);
    ctx.fill();

    // Danger band between the target radius and the current edge
    if (tr < r - 0.5) {
      const pulse = this.opts.reducedMotion ? 0.5 : 0.5 + 0.5 * Math.sin(now / 180);
      ctx.fillStyle = `rgba(255,85,85,${0.06 + pulse * 0.06})`;
      ctx.beginPath();
      ctx.arc(cx, cy, r * s, 0, Math.PI * 2);
      ctx.arc(cx, cy, Math.max(0, tr * s), 0, Math.PI * 2, true);
      ctx.fill();
      ctx.strokeStyle = `rgba(255,85,85,${0.45 + pulse * 0.35})`;
      ctx.lineWidth = 1.5;
      ctx.setLineDash([6, 6]);
      ctx.beginPath();
      ctx.arc(cx, cy, Math.max(0, tr * s), 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Edge
    ctx.strokeStyle = shrinking ? COLORS.danger : COLORS.line;
    ctx.globalAlpha = shrinking ? 0.85 : 1;
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(cx, cy, Math.max(0, r * s), 0, Math.PI * 2);
    ctx.stroke();
    ctx.globalAlpha = 1;
  }

  private drawPlayer(p: InterpPlayer, now: number, pr: number): void {
    const info = this.players.get(p.i);
    if (!info) return;
    const { ctx } = this;
    const sx = this.sx(p.x);
    const sy = this.sy(p.y);
    const mine = p.i === this.myId;
    const flashing = (this.flashes.get(p.i) ?? 0) > now;

    ctx.save();
    ctx.globalAlpha = p.dc ? 0.45 : 1;

    // Local player marker + dash cooldown ring
    if (mine) {
      ctx.strokeStyle = 'rgba(217,255,99,0.18)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(sx, sy, pr * 1.55, 0, Math.PI * 2);
      ctx.stroke();
      const ready = 1 - p.c;
      ctx.strokeStyle = p.c <= 0.01 ? COLORS.accent : 'rgba(217,255,99,0.55)';
      ctx.lineWidth = 3;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.arc(sx, sy, pr * 1.55, -Math.PI / 2, -Math.PI / 2 + ready * Math.PI * 2);
      ctx.stroke();
      ctx.lineCap = 'butt';
    }

    ctx.translate(sx, sy);
    let angle = p.a;
    if (p.k && !this.opts.reducedMotion) angle += Math.sin(now / 25) * 0.18;
    ctx.rotate(angle);
    if (p.d) ctx.scale(1.16, 0.86); // squash & stretch while dashing

    traceShape(ctx, info.shape, 0, 0, pr, 0);
    ctx.fillStyle = flashing ? COLORS.ink : info.color;
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = p.k ? COLORS.ink : 'rgba(17,20,19,0.55)';
    ctx.stroke();

    // Eyes looking forward
    const ex = pr * 0.42;
    const ey = pr * 0.26;
    const er = Math.max(1.5, pr * 0.15);
    ctx.fillStyle = COLORS.bg;
    for (let side = -1; side <= 1; side += 2) {
      ctx.beginPath();
      if (p.k) {
        // dizzy "x" eyes while knocked
        ctx.strokeStyle = COLORS.bg;
        ctx.lineWidth = Math.max(1.5, pr * 0.08);
        ctx.moveTo(ex - er, side * ey - er);
        ctx.lineTo(ex + er, side * ey + er);
        ctx.moveTo(ex + er, side * ey - er);
        ctx.lineTo(ex - er, side * ey + er);
        ctx.stroke();
      } else {
        ctx.arc(ex, side * ey, er, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.restore();
  }

  private drawGhosts(now: number, pr: number): void {
    const { ctx } = this;
    // Expired entries are dropped in place while drawing (no new array per frame).
    const ghosts = this.ghosts;
    let kept = 0;
    for (let i = 0; i < ghosts.length; i++) {
      const g = ghosts[i];
      if (now - g.t0 >= 650) continue;
      ghosts[kept++] = g;
      const t = (now - g.t0) / 650;
      const sx = this.sx(g.x);
      const sy = this.sy(g.y);
      ctx.globalAlpha = 1 - t;
      ctx.fillStyle = g.info.color;
      traceShape(ctx, g.info.shape, sx, sy, pr * (1 - t * 0.85), g.angle + (this.opts.reducedMotion ? 0 : t * 6));
      ctx.fill();
      ctx.globalAlpha = 1;
    }
    ghosts.length = kept;
  }

  private drawEffects(now: number, dt: number): void {
    const { ctx } = this;
    const s = this.scale;
    const rings = this.rings;
    let kept = 0;
    for (let i = 0; i < rings.length; i++) {
      const r = rings[i];
      if (now - r.t0 >= r.life) continue;
      rings[kept++] = r;
      const t = (now - r.t0) / r.life;
      const ease = 1 - (1 - t) * (1 - t);
      const sx = this.sx(r.x);
      const sy = this.sy(r.y);
      ctx.globalAlpha = 1 - t;
      ctx.strokeStyle = r.color;
      ctx.lineWidth = r.width * (1 - t * 0.6);
      ctx.beginPath();
      ctx.arc(sx, sy, (r.r0 + (r.r1 - r.r0) * ease) * s, 0, Math.PI * 2);
      ctx.stroke();
    }
    rings.length = kept;
    const particles = this.particles;
    kept = 0;
    const damp = Math.exp(-5 * dt);
    for (let i = 0; i < particles.length; i++) {
      const p = particles[i];
      if (now - p.t0 >= p.life) continue;
      particles[kept++] = p;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.vx *= damp;
      p.vy *= damp;
      const t = (now - p.t0) / p.life;
      const sx = this.sx(p.x);
      const sy = this.sy(p.y);
      ctx.globalAlpha = 1 - t;
      ctx.fillStyle = p.color;
      ctx.fillRect(sx - p.size / 2, sy - p.size / 2, p.size, p.size);
    }
    particles.length = kept;
    ctx.globalAlpha = 1;
    for (const [id, until] of this.flashes) if (until < now) this.flashes.delete(id);
  }
}
