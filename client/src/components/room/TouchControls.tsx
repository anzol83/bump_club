import { useEffect, useRef, type CSSProperties, type RefObject } from 'react';
import { clampOrigin, joystickVector, type JoystickGeometry } from '../../game/joystick';
import type { SafeArea } from '../../hooks/useSafeArea';
import type { JoystickSize } from '../../services/settings';

interface Props {
  layout: 'portrait' | 'landscape';
  insets: { top: number; right: number; bottom: number; left: number };
  safe: SafeArea;
  size: JoystickSize;
  geometry: JoystickGeometry;
  /** 0.3–1, from settings. */
  opacity: number;
  onMove: (x: number, y: number) => void;
  onDash: () => void;
  dashRef: RefObject<HTMLButtonElement | null>;
}

/**
 * Floating virtual joystick (left) + large BUMP button (right).
 * Uses pointer events so joystick and button work simultaneously with multi-touch.
 * The joystick's size/opacity come from settings; size only changes on-screen geometry — the
 * movement vector is always offset ÷ travel, so gameplay is identical at every size.
 */
export function TouchControls({ layout, insets, safe, size, geometry, opacity, onMove, onDash, dashRef }: Props) {
  const zone = useRef<HTMLDivElement>(null);
  const base = useRef<HTMLDivElement>(null);
  const knob = useRef<HTMLDivElement>(null);
  const active = useRef<{ id: number; ox: number; oy: number } | null>(null);
  const moveRef = useRef(onMove);
  moveRef.current = onMove;
  const geo = useRef(geometry);
  geo.current = geometry;
  const alpha = useRef(opacity);
  alpha.current = opacity;

  const zoneStyle: CSSProperties =
    layout === 'portrait'
      ? { left: 0, bottom: 0, width: '58%', height: insets.bottom }
      : { left: 0, top: insets.top, bottom: 0, width: Math.max(insets.left, 160) };
  const dashStyle: CSSProperties =
    layout === 'portrait'
      ? { right: 'max(22px, env(safe-area-inset-right))', bottom: `max(${Math.max(28, insets.bottom / 2 - 52)}px, env(safe-area-inset-bottom))` }
      : { right: 'max(26px, env(safe-area-inset-right))', bottom: 'max(36px, env(safe-area-inset-bottom))' };

  /** Usable height of the zone (keeps the ring above the home indicator). */
  const usable = (h: number) => Math.max(geo.current.ring, h - safe.bottom);

  const restPosition = () => {
    const el = zone.current;
    if (!el) return { x: 0, y: 0 };
    const r = el.getBoundingClientRect();
    const half = geo.current.ring / 2;
    const want = { x: r.width * (layout === 'portrait' ? 0.42 : 0.5), y: r.height - Math.max(half + 24, r.height * 0.42) };
    return clampOrigin(want.x, want.y, r.width, usable(r.height), geo.current, safe.left);
  };

  const place = (x: number, y: number, kx: number, ky: number, engaged: boolean) => {
    const g = geo.current;
    if (base.current) {
      base.current.style.transform = `translate(${x - g.ring / 2}px, ${y - g.ring / 2}px)`;
      base.current.style.opacity = String((engaged ? 1 : 0.55) * alpha.current);
    }
    if (knob.current) {
      knob.current.style.transform = `translate(${x + kx - g.knob / 2}px, ${y + ky - g.knob / 2}px)`;
      knob.current.style.opacity = String(alpha.current);
    }
  };

  // Re-place whenever layout, size or opacity changes, so settings apply immediately mid-match.
  useEffect(() => {
    const reset = () => {
      if (active.current) return;
      const p = restPosition();
      place(p.x, p.y, 0, 0, false);
    };
    reset();
    window.addEventListener('resize', reset);
    return () => window.removeEventListener('resize', reset);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layout, insets.bottom, insets.left, insets.top, geometry.travel, opacity, safe.left, safe.bottom]);

  useEffect(() => () => moveRef.current(0, 0), []);

  const local = (e: React.PointerEvent) => {
    const r = zone.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top, w: r.width, h: r.height };
  };

  const update = (dx: number, dy: number) => {
    const a = active.current!;
    const { kx, ky, vx, vy } = joystickVector(dx, dy, geo.current.travel);
    place(a.ox, a.oy, kx, ky, true);
    moveRef.current(vx, vy);
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (active.current) return;
    e.preventDefault();
    zone.current!.setPointerCapture(e.pointerId);
    const p = local(e);
    // Clamp the origin so the whole stick stays on screen and clear of the notch / home bar.
    const o = clampOrigin(p.x, p.y, p.w, usable(p.h), geo.current, safe.left);
    active.current = { id: e.pointerId, ox: o.x, oy: o.y };
    update(p.x - o.x, p.y - o.y);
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
        data-testid="joystick-zone"
        data-size={size}
      >
        <div
          ref={base}
          data-testid="joystick-ring"
          className="pointer-events-none absolute top-0 left-0 rounded-full border-2 border-line bg-surface/50 transition-opacity"
          style={{ width: geometry.ring, height: geometry.ring }}
        />
        <div
          ref={knob}
          data-testid="joystick-knob"
          className="pointer-events-none absolute top-0 left-0 rounded-full border border-ink/20 bg-ink/85 shadow-lg"
          style={{ width: geometry.knob, height: geometry.knob }}
        />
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
