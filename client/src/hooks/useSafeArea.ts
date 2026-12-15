import { useEffect, useState } from 'react';

export interface SafeArea {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

const ZERO: SafeArea = { top: 0, right: 0, bottom: 0, left: 0 };

/** Reads the device safe-area insets (notch, home indicator) as numbers, updating on rotation. */
export function useSafeArea(): SafeArea {
  const [area, setArea] = useState<SafeArea>(ZERO);
  useEffect(() => {
    const probe = document.createElement('div');
    probe.setAttribute('aria-hidden', 'true');
    probe.style.cssText =
      'position:fixed;inset:0;visibility:hidden;pointer-events:none;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);';
    document.body.appendChild(probe);
    const read = () => {
      const cs = getComputedStyle(probe);
      const next = {
        top: parseFloat(cs.paddingTop) || 0,
        right: parseFloat(cs.paddingRight) || 0,
        bottom: parseFloat(cs.paddingBottom) || 0,
        left: parseFloat(cs.paddingLeft) || 0,
      };
      setArea((prev) => (prev.top === next.top && prev.right === next.right && prev.bottom === next.bottom && prev.left === next.left ? prev : next));
    };
    read();
    window.addEventListener('resize', read);
    window.addEventListener('orientationchange', read);
    return () => {
      window.removeEventListener('resize', read);
      window.removeEventListener('orientationchange', read);
      probe.remove();
    };
  }, []);
  return area;
}
