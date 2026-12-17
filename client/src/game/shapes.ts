import type { PlayerShape } from '../types/protocol';

const vertexCache = new Map<PlayerShape, ReadonlyArray<readonly [number, number]> | null>();

/**
 * Unit-radius polygon vertices for each character shape (null = circle). Angle 0 points "forward".
 * Computed once per shape and shared (the renderer asks for them for every player, every frame).
 */
export function shapeVertices(shape: PlayerShape): ReadonlyArray<readonly [number, number]> | null {
  let v = vertexCache.get(shape);
  if (v === undefined) {
    v = buildVertices(shape);
    vertexCache.set(shape, v);
  }
  return v;
}

function buildVertices(shape: PlayerShape): Array<[number, number]> | null {
  const poly = (n: number, rot = 0, r = 1) =>
    Array.from({ length: n }, (_, i) => {
      const a = rot + (i / n) * Math.PI * 2;
      return [Math.cos(a) * r, Math.sin(a) * r] as [number, number];
    });
  switch (shape) {
    case 'circle':
      return null;
    case 'square':
      return poly(4, Math.PI / 4, 1.05);
    case 'triangle':
      return poly(3, 0, 1.18);
    case 'diamond':
      return poly(4, 0, 1.12);
    case 'hexagon':
      return poly(6, 0, 1.04);
    case 'pentagon':
      return poly(5, 0, 1.06);
    case 'octagon':
      return poly(8, Math.PI / 8, 1.02);
    case 'star': {
      const pts: Array<[number, number]> = [];
      for (let i = 0; i < 10; i++) {
        const r = i % 2 === 0 ? 1.2 : 0.62;
        const a = (i / 10) * Math.PI * 2;
        pts.push([Math.cos(a) * r, Math.sin(a) * r]);
      }
      return pts;
    }
  }
}

/** Trace a character shape onto a canvas path (caller fills / strokes). */
export function traceShape(ctx: CanvasRenderingContext2D, shape: PlayerShape, x: number, y: number, r: number, angle: number): void {
  const verts = shapeVertices(shape);
  ctx.beginPath();
  if (!verts) {
    ctx.arc(x, y, r, 0, Math.PI * 2);
    return;
  }
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  for (let i = 0; i < verts.length; i++) {
    const vx = verts[i][0];
    const vy = verts[i][1];
    const px = x + (vx * cos - vy * sin) * r;
    const py = y + (vx * sin + vy * cos) * r;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
}

/** SVG path data for UI icons (24×24 viewBox, centred). */
export function shapeSvgPath(shape: PlayerShape, r = 9): string {
  const verts = shapeVertices(shape);
  if (!verts) return `M ${12 - r} 12 a ${r} ${r} 0 1 0 ${r * 2} 0 a ${r} ${r} 0 1 0 ${-r * 2} 0`;
  // Point "up" in the UI.
  const rot = -Math.PI / 2;
  return (
    verts
      .map(([vx, vy], i) => {
        const px = 12 + (vx * Math.cos(rot) - vy * Math.sin(rot)) * r;
        const py = 12 + (vx * Math.sin(rot) + vy * Math.cos(rot)) * r;
        return `${i === 0 ? 'M' : 'L'} ${px.toFixed(2)} ${py.toFixed(2)}`;
      })
      .join(' ') + ' Z'
  );
}
