import { useEffect, useRef } from 'react';
import { traceShape } from '../game/shapes';
import { useReducedMotion } from '../hooks/useMediaQuery';
import type { PlayerShape } from '../types/protocol';

/** Purely decorative attract-mode arena on the homepage. Not multiplayer — just a looping demo. */
const BOTS: Array<{ color: string; shape: PlayerShape }> = [
  { color: '#D9FF63', shape: 'circle' },
  { color: '#5CC8FF', shape: 'square' },
  { color: '#FF6FB5', shape: 'triangle' },
  { color: '#FF9F43', shape: 'diamond' },
  { color: '#A98BFF', shape: 'hexagon' },
];

interface Bot {
  x: number;
  y: number;
  vx: number;
  vy: number;
  a: number;
  dash: number;
  cool: number;
  alpha: number;
  color: string;
  shape: PlayerShape;
}

export function ArenaPreview() {
  const ref = useRef<HTMLCanvasElement>(null);
  const reduced = useReducedMotion();

  useEffect(() => {
    const canvas = ref.current!;
    const ctx = canvas.getContext('2d')!;
    const R = 1; // arena radius in normalised units
    const PR = 0.075;
    const bots: Bot[] = BOTS.map((b, i) => {
      const t = (i / BOTS.length) * Math.PI * 2;
      return { x: Math.cos(t) * 0.5, y: Math.sin(t) * 0.5, vx: 0, vy: 0, a: t + Math.PI, dash: 0, cool: 0.5 + i * 0.4, alpha: 1, ...b };
    });
    const rings: Array<{ x: number; y: number; t: number; c: string }> = [];
    /** Pending animation frame, 0 when none. There is only ever one loop per mounted preview. */
    let raf = 0;
    let disposed = false;
    let last = performance.now();
    let visible = true;
    let size = 0;
    const dpr = Math.min(2, window.devicePixelRatio || 1);

    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      size = rect.width;
      canvas.width = rect.width * dpr;
      canvas.height = rect.height * dpr;
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(canvas);
    // Start the loop only if it isn't already running (the first visibility callback used to start a
    // second loop next to the initial one, and only one of them was ever cancelled).
    const start = () => {
      if (raf !== 0 || disposed || reduced) return;
      last = performance.now();
      raf = requestAnimationFrame(loop);
    };
    const stop = () => {
      if (raf !== 0) cancelAnimationFrame(raf);
      raf = 0;
    };
    const io = new IntersectionObserver(([e]) => {
      visible = e.isIntersecting;
      if (visible) start();
      else stop();
    });
    io.observe(canvas);

    function step(dt: number) {
      for (const b of bots) {
        b.cool -= dt;
        b.dash = Math.max(0, b.dash - dt);
        // Pick a target and drift / dash towards it.
        const target = bots.filter((o) => o !== b && o.alpha > 0.9).sort((p, q) => Math.hypot(p.x - b.x, p.y - b.y) - Math.hypot(q.x - b.x, q.y - b.y))[0];
        let ax = -b.x * 0.6;
        let ay = -b.y * 0.6;
        if (target) {
          const dx = target.x - b.x;
          const dy = target.y - b.y;
          const d = Math.hypot(dx, dy) || 1;
          ax += (dx / d) * 0.9;
          ay += (dy / d) * 0.9;
          if (b.cool <= 0 && d < 0.45) {
            b.vx += (dx / d) * 1.6;
            b.vy += (dy / d) * 1.6;
            b.dash = 0.2;
            b.cool = 1.6 + Math.random() * 1.4;
          }
        }
        b.vx += ax * dt;
        b.vy += ay * dt;
        const damp = Math.exp(-(b.dash > 0 ? 2 : 4.5) * dt);
        b.vx *= damp;
        b.vy *= damp;
        b.x += b.vx * dt;
        b.y += b.vy * dt;
        if (Math.hypot(b.vx, b.vy) > 0.05) b.a = Math.atan2(b.vy, b.vx);
        if (Math.hypot(b.x, b.y) > R) {
          rings.push({ x: b.x, y: b.y, t: 0, c: '#FF5555' });
          const t = Math.random() * Math.PI * 2;
          b.x = Math.cos(t) * 0.2;
          b.y = Math.sin(t) * 0.2;
          b.vx = b.vy = 0;
          b.alpha = 0;
        }
        b.alpha = Math.min(1, b.alpha + dt * 1.5);
      }
      for (let i = 0; i < bots.length; i++)
        for (let j = i + 1; j < bots.length; j++) {
          const a = bots[i];
          const c = bots[j];
          const dx = c.x - a.x;
          const dy = c.y - a.y;
          const d = Math.hypot(dx, dy) || 0.0001;
          if (d < PR * 2) {
            const nx = dx / d;
            const ny = dy / d;
            const o = PR * 2 - d;
            a.x -= nx * o * 0.5;
            a.y -= ny * o * 0.5;
            c.x += nx * o * 0.5;
            c.y += ny * o * 0.5;
            const k = a.dash > 0 ? 1.4 : c.dash > 0 ? -1.4 : 0;
            if (k) {
              c.vx += nx * Math.max(0, k);
              c.vy += ny * Math.max(0, k);
              a.vx -= nx * Math.max(0, -k);
              a.vy -= ny * Math.max(0, -k);
              a.dash = c.dash = 0;
              rings.push({ x: (a.x + c.x) / 2, y: (a.y + c.y) / 2, t: 0, c: '#F4F5EF' });
            } else {
              const rel = (a.vx - c.vx) * nx + (a.vy - c.vy) * ny;
              if (rel > 0) {
                a.vx -= rel * nx * 0.7;
                a.vy -= rel * ny * 0.7;
                c.vx += rel * nx * 0.7;
                c.vy += rel * ny * 0.7;
              }
            }
          }
        }
      for (const r of rings) r.t += dt;
      while (rings.length && rings[0].t > 0.5) rings.shift();
    }

    function draw() {
      const s = (size / 2) * 0.9;
      const c = size / 2;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, size, size);
      ctx.fillStyle = '#1C221F';
      ctx.beginPath();
      ctx.arc(c, c, s, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#3B443E';
      ctx.lineWidth = 2;
      ctx.stroke();
      for (const r of rings) {
        ctx.globalAlpha = 1 - r.t / 0.5;
        ctx.strokeStyle = r.c;
        ctx.beginPath();
        ctx.arc(c + r.x * s, c + r.y * s, (0.05 + r.t * 0.4) * s, 0, Math.PI * 2);
        ctx.stroke();
      }
      for (const b of bots) {
        ctx.globalAlpha = b.alpha;
        ctx.fillStyle = b.color;
        traceShape(ctx, b.shape, c + b.x * s, c + b.y * s, PR * s, b.a);
        ctx.fill();
        ctx.fillStyle = '#111413';
        for (const side of [-1, 1]) {
          const ex = c + (b.x + Math.cos(b.a) * PR * 0.42 - Math.sin(b.a) * side * PR * 0.26) * s;
          const ey = c + (b.y + Math.sin(b.a) * PR * 0.42 + Math.cos(b.a) * side * PR * 0.26) * s;
          ctx.beginPath();
          ctx.arc(ex, ey, PR * 0.15 * s, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      ctx.globalAlpha = 1;
    }

    function loop(now: number) {
      raf = 0;
      if (!visible || disposed) return;
      const dt = Math.min(0.033, (now - last) / 1000);
      last = now;
      step(dt);
      draw();
      raf = requestAnimationFrame(loop);
    }

    if (reduced) draw();
    else start();
    return () => {
      disposed = true;
      stop();
      ro.disconnect();
      io.disconnect();
    };
  }, [reduced]);

  return <canvas ref={ref} className="aspect-square w-full" aria-hidden="true" />;
}
