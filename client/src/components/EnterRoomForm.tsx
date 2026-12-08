import { ArrowRight, LoaderCircle } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { Button } from './Button';
import { unlockAudio } from '../services/audio';

const NAME_KEY = 'bump-club:name';
const NAME_RE = /^[\p{L}\p{N} _.'!?-]{1,16}$/u;
const CODE_ALPHABET = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/;

export function savedName(): string {
  try {
    return localStorage.getItem(NAME_KEY) ?? '';
  } catch {
    return '';
  }
}

export function validateName(name: string): string | null {
  const n = name.replace(/\s+/g, ' ').trim();
  if (!n) return 'Pick a name first';
  if (n.length > 16) return 'Keep it to 16 characters';
  if (!NAME_RE.test(n)) return 'Letters, numbers and spaces only';
  return null;
}

export function normaliseCode(raw: string): string {
  // Accept pasted invite links as well as bare codes.
  const fromUrl = raw.match(/room\/([A-Za-z0-9]{6})/);
  return (fromUrl ? fromUrl[1] : raw)
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 6);
}

interface Props {
  mode: 'create' | 'join';
  /** Pre-filled & locked room code (invite links). */
  fixedCode?: string;
  submitLabel: string;
  onSubmit: (values: { name: string; code: string }) => Promise<string | null>;
}

export function EnterRoomForm({ mode, fixedCode, submitLabel, onSubmit }: Props) {
  const [name, setName] = useState(savedName);
  const [code, setCode] = useState(fixedCode ?? '');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const needsCode = mode === 'join' && !fixedCode;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    unlockAudio();
    const nameError = validateName(name);
    if (nameError) return setError(nameError);
    const finalCode = fixedCode ?? normaliseCode(code);
    if (mode === 'join' && !CODE_ALPHABET.test(finalCode)) return setError('Room codes are 6 characters, like K7P2QX');
    const clean = name.replace(/\s+/g, ' ').trim();
    try {
      localStorage.setItem(NAME_KEY, clean);
    } catch {
      /* ignore */
    }
    setBusy(true);
    setError(null);
    const err = await onSubmit({ name: clean, code: finalCode });
    setBusy(false);
    if (err) setError(err);
  }

  return (
    <form onSubmit={submit} noValidate className="space-y-4">
      {needsCode && (
        <label className="block">
          <span className="mb-1.5 block text-xs font-semibold tracking-[0.12em] text-muted uppercase">Room code</span>
          <input
            value={code}
            onChange={(e) => setCode(normaliseCode(e.target.value))}
            inputMode="text"
            autoCapitalize="characters"
            autoComplete="off"
            spellCheck={false}
            placeholder="K7P2QX"
            aria-invalid={!!error}
            className="h-14 w-full rounded-2xl border border-line bg-bg px-4 font-mono text-2xl font-bold tracking-[0.35em] text-ink uppercase placeholder:text-line focus:border-accent focus:outline-none"
          />
        </label>
      )}
      <label className="block">
        <span className="mb-1.5 block text-xs font-semibold tracking-[0.12em] text-muted uppercase">Your name</span>
        <input
          value={name}
          onChange={(e) => setName(e.target.value.slice(0, 16))}
          maxLength={16}
          autoComplete="nickname"
          placeholder="e.g. Bumpy"
          aria-invalid={!!error}
          className="h-14 w-full rounded-2xl border border-line bg-bg px-4 text-lg font-semibold text-ink placeholder:text-muted/50 focus:border-accent focus:outline-none"
        />
      </label>
      <p role="alert" aria-live="polite" className={`min-h-5 text-sm ${error ? 'text-danger' : 'text-transparent'}`}>
        {error ?? '.'}
      </p>
      <Button type="submit" size="lg" className="w-full" disabled={busy}>
        {busy ? <LoaderCircle size={18} className="animate-spin" /> : null}
        {submitLabel}
        {!busy && <ArrowRight size={18} />}
      </Button>
    </form>
  );
}
