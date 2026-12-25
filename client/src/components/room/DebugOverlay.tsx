import { useEffect, useState } from 'react';
import { debugStats, type DebugSummary } from '../../game/debugStats';
import { getSocket } from '../../services/socket';

/**
 * ?debug=1 performance readout (see game/debugStats.ts): frame rate, dropped and frozen frames,
 * snapshot timing, buffer, round trip. Read it on a real device to see what a player sees.
 */
export function DebugOverlay({ top }: { top: number }) {
  const [s, setS] = useState<DebugSummary>(() => debugStats.summary());

  useEffect(() => {
    const socket = getSocket();
    const ping = () => {
      if (!socket.connected) return;
      const sent = performance.now();
      // Within the server's ping limit (5 burst, 2/s): one every 2 s.
      socket.timeout(2000).emit('net:ping', (err: Error | null) => {
        if (!err) debugStats.rttMs = performance.now() - sent;
      });
    };
    const refresh = () => {
      debugStats.transport = (socket.io.engine as { transport?: { name?: string } } | undefined)?.transport?.name ?? null;
      setS(debugStats.summary());
    };
    ping();
    const p = setInterval(ping, 2000);
    const r = setInterval(refresh, 500);
    return () => {
      clearInterval(p);
      clearInterval(r);
    };
  }, []);

  const v = (n: number | null, unit = 'ms') => (n === null ? '—' : `${n}${unit}`);
  const rows: [string, string, boolean][] = [
    ['fps', `${s.fps}`, s.fps > 0 && s.fps < 50],
    ['frame p95', v(s.frameP95Ms), s.frameP95Ms > 25],
    ['dropped', `${s.longFramesPct}%`, s.longFramesPct > 5],
    ['draw p95', v(s.drawP95Ms), s.drawP95Ms > 12],
    ['frozen', `${s.staleFramesPct}%`, s.staleFramesPct > 2],
    ['snap gap', `${v(s.snapGapLastMs)} · p95 ${v(s.snapGapP95Ms)} · max ${v(s.snapGapMaxMs)}`, (s.snapGapMaxMs ?? 0) > 100],
    ['buffer', v(s.bufferAheadMs), (s.bufferAheadMs ?? 1) < 0],
    ['rtt', v(s.rttMs), (s.rttMs ?? 0) > 200],
    ['link', s.transport ?? '—', s.transport === 'polling'],
  ];
  return (
    <div
      className="pointer-events-none absolute left-2 z-30 rounded-md bg-black/75 px-2 py-1.5 font-mono text-[11px] leading-[1.35] text-white"
      style={{ top }}
      data-testid="debug-overlay"
      aria-hidden="true"
    >
      {rows.map(([k, val, bad]) => (
        <div key={k} className="flex gap-2">
          <span className="w-16 text-white/60">{k}</span>
          <span className={bad ? 'text-[#ff8a7a]' : ''}>{val}</span>
        </div>
      ))}
    </div>
  );
}
