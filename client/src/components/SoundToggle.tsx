import { Volume2, VolumeX } from 'lucide-react';
import { useSound } from '../hooks/useSound';

export function SoundToggle({ className = '' }: { className?: string }) {
  const [on, setOn] = useSound();
  return (
    <button
      type="button"
      onClick={() => setOn(!on)}
      aria-pressed={on}
      aria-label={on ? 'Mute sound' : 'Unmute sound'}
      title={on ? 'Sound on' : 'Sound off'}
      className={`grid size-10 place-items-center rounded-full text-muted transition-colors hover:bg-surface hover:text-ink ${className}`}
    >
      {on ? <Volume2 size={18} /> : <VolumeX size={18} />}
    </button>
  );
}
