import { WifiOff } from 'lucide-react';
import { useStore } from '../../services/roomStore';

export function ConnectionBanner() {
  const connection = useStore((s) => s.connection);
  if (connection === 'connected') return null;
  return (
    <div role="status" className="fixed inset-x-0 top-0 z-40 flex justify-center p-2">
      <p className="flex items-center gap-2 rounded-md bg-danger px-3 py-1.5 text-xs font-bold text-bg shadow-lg">
        <WifiOff size={14} aria-hidden="true" />
        {connection === 'reconnecting' ? 'Connection lost — reconnecting. Your seat is held for 5 minutes.' : 'Connecting to server…'}
      </p>
    </div>
  );
}
