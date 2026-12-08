import { useEffect, useState } from 'react';
import { useMediaQuery } from './useMediaQuery';

// Phones/tablets (incl. iPadOS, which reports a desktop UA but has multi-touch).
const MOBILE_UA =
  typeof navigator !== 'undefined' &&
  (/Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1));

/**
 * True on touch-first devices. Also flips to true the first time a touch happens,
 * so tablets / hybrid laptops get the on-screen controls as soon as they are used.
 */
export function useTouchDevice(): boolean {
  const coarsePrimary = useMediaQuery('(pointer: coarse)');
  const coarseAny = useMediaQuery('(any-pointer: coarse)');
  const noHover = useMediaQuery('(hover: none)');
  const coarse = coarsePrimary || (coarseAny && noHover) || (noHover && navigator.maxTouchPoints > 0) || MOBILE_UA;
  const [touched, setTouched] = useState(false);
  useEffect(() => {
    if (coarse || touched) return;
    const onTouch = () => setTouched(true);
    window.addEventListener('touchstart', onTouch, { once: true, passive: true });
    return () => window.removeEventListener('touchstart', onTouch);
  }, [coarse, touched]);
  return coarse || touched;
}
