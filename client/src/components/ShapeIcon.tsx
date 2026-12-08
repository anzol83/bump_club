import { shapeSvgPath } from '../game/shapes';
import type { PlayerShape } from '../types/protocol';

export function ShapeIcon({ shape, color, size = 24, className }: { shape: PlayerShape; color: string; size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" className={className} aria-hidden="true">
      <path d={shapeSvgPath(shape)} fill={color} />
      <circle cx="9.6" cy="10" r="1.3" fill="#111413" />
      <circle cx="14.4" cy="10" r="1.3" fill="#111413" />
    </svg>
  );
}
