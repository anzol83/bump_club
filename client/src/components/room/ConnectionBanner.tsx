import { WifiOff } from 'lucide-react';
import { useStore } from '../../services/roomStore';

export function ConnectionBanner() {
  const connection = useStore((s) => s.connection);
  if (connection === 'connected') return null;
  return (
    <div role="status" className="fixed inset-x-0 top-0 z-40 flex justify-center p-2">
      <p className="flex items-center gap-2 rounded-full border border-danger/40 bg-bg/95 px-4 py-2 text-xs font-semibold text-ink shadow-lg">
        <WifiOff size={14} className="text-danger" aria-hidden="true" />
        {connection === 'reconnecting' ? 'Connection lost — reconnecting…' : 'Connecting to server…'}
      </p>
    </div>
  );
}
