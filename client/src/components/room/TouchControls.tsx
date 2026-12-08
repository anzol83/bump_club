import { useEffect, useRef, type CSSProperties, type RefObject } from 'react';

interface Props {
  layout: 'portrait' | 'landscape';
  insets: { top: number; right: number; bottom: number; left: number };
  onMove: (x: number, y: number) => void;
  onDash: () => void;
  dashRef: RefObject<HTMLButtonElement | null>;
}

const RADIUS = 58; // joystick travel in px
const DEADZONE = 0.12;

/**
 * Floating virtual joystick (left) + large BUMP button (right).
 * Uses pointer events so joystick and button work simultaneously with multi-touch.
 */
export function TouchControls({ layout, insets, onMove, onDash, dashRef }: Props) {
  const zone = useRef<HTMLDivElement>(null);
  const base = useRef<HTMLDivElement>(null);
  const knob = useRef<HTMLDivElement>(null);
  const active = useRef<{ id: number; ox: number; oy: number } | null>(null);
  const moveRef = useRef(onMove);
  moveRef.current = onMove;

  const zoneStyle: CSSProperties =
    layout === 'portrait'
      ? { left: 0, bottom: 0, width: '58%', height: insets.bottom }
      : { left: 0, top: insets.top, bottom: 0, width: Math.max(insets.left, 160) };
  const dashStyle: CSSProperties =
    layout === 'portrait'
      ? { right: 'max(22px, env(safe-area-inset-right))', bottom: `max(${Math.max(28, insets.bottom / 2 - 52)}px, env(safe-area-inset-bottom))` }
      : { right: 'max(26px, env(safe-area-inset-right))', bottom: 'max(36px, env(safe-area-inset-bottom))' };

  const restPosition = () => {
    const el = zone.current;
    if (!el) return { x: 0, y: 0 };
    const r = el.getBoundingClientRect();
    return { x: r.width * (layout === 'portrait' ? 0.42 : 0.5), y: r.height - Math.max(96, r.height * 0.42) };
  };

  const place = (x: number, y: number, kx: number, ky: number, engaged: boolean) => {
    if (base.current) {
      base.current.style.transform = `translate(${x - RADIUS - 14}px, ${y - RADIUS - 14}px)`;
      base.current.style.opacity = engaged ? '1' : '0.55';
    }
    if (knob.current) knob.current.style.transform = `translate(${x + kx - 30}px, ${y + ky - 30}px)`;
  };

  useEffect(() => {
    const reset = () => {
      const p = restPosition();
      place(p.x, p.y, 0, 0, false);
    };
    reset();
    window.addEventListener('resize', reset);
    return () => window.removeEventListener('resize', reset);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layout, insets.bottom, insets.left]);

  useEffect(() => () => moveRef.current(0, 0), []);

  const local = (e: React.PointerEvent) => {
    const r = zone.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top, w: r.width, h: r.height };
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (active.current) return;
    e.preventDefault();
    zone.current!.setPointerCapture(e.pointerId);
    const p = local(e);
    // Clamp the origin so the whole stick stays on screen.
    const ox = Math.min(Math.max(p.x, RADIUS + 16), p.w - RADIUS - 16);
    const oy = Math.min(Math.max(p.y, RADIUS + 16), p.h - RADIUS - 16);
    active.current = { id: e.pointerId, ox, oy };
    update(p.x - ox, p.y - oy);
  };

  const update = (dx: number, dy: number) => {
    const a = active.current!;
    const d = Math.hypot(dx, dy);
    const k = d > RADIUS ? RADIUS / d : 1;
    const kx = dx * k;
    const ky = dy * k;
    place(a.ox, a.oy, kx, ky, true);
    let vx = kx / RADIUS;
    let vy = ky / RADIUS;
    const mag = Math.hypot(vx, vy);
    if (mag < DEADZONE) {
      vx = 0;
      vy = 0;
    } else {
      // Rescale so movement starts smoothly just outside the deadzone, and reaches full speed a bit early.
      const scaled = Math.min(1, ((mag - DEADZONE) / (1 - DEADZONE)) * 1.15);
      vx = (vx / mag) * scaled;
      vy = (vy / mag) * scaled;
    }
    moveRef.current(vx, vy);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const a = active.current;
    if (!a || a.id !== e.pointerId) return;
    const p = local(e);
    update(p.x - a.ox, p.y - a.oy);
  };

  const end = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!active.current || active.current.id !== e.pointerId) return;
    active.current = null;
    moveRef.current(0, 0);
    const p = restPosition();
    place(p.x, p.y, 0, 0, false);
  };

  return (
    <>
      <div
        ref={zone}
        className="absolute z-10 touch-none"
        style={zoneStyle}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={end}
        onPointerCancel={end}
        aria-label="Movement joystick"
        role="application"
      >
        <div ref={base} className="pointer-events-none absolute top-0 left-0 rounded-full border-2 border-line bg-surface/50 transition-opacity" style={{ width: (RADIUS + 14) * 2, height: (RADIUS + 14) * 2 }} />
        <div ref={knob} className="pointer-events-none absolute top-0 left-0 size-[60px] rounded-full border border-ink/20 bg-ink/85 shadow-lg" />
      </div>

      <button
        ref={dashRef}
        type="button"
        aria-label="Dash / bump"
        className="dash-btn absolute z-10 grid size-[104px] touch-none place-items-center rounded-full text-sm font-black tracking-[0.12em] select-none"
        style={dashStyle}
        onPointerDown={(e) => {
          e.preventDefault();
          onDash();
        }}
        onContextMenu={(e) => e.preventDefault()}
      >
        <span className="relative">BUMP</span>
      </button>
    </>
  );
}
