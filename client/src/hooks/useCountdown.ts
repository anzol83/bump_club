import { useEffect, useState } from 'react';
import { useStore } from '../services/roomStore';

/** Whole seconds left until a server timestamp (corrected for clock offset), updated 4×/s. */
export function useCountdown(serverTime: number | null): number | null {
  const offset = useStore((s) => s.serverOffset);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (serverTime === null) return;
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, [serverTime]);
  if (serverTime === null) return null;
  return Math.max(0, Math.ceil((serverTime - (now + offset)) / 1000));
}
