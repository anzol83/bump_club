import { useSyncExternalStore } from 'react';

/** Short-lived notifications shared by every screen (lobby, match, results). */
export type ToastKind = 'info' | 'warn' | 'ko' | 'point';

export interface Toast {
  id: number;
  text: string;
  kind: ToastKind;
}

const MAX_VISIBLE = 3;
const LIFETIME_MS = 2800;

let toasts: Toast[] = [];
let nextId = 0;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

export function pushToast(text: string, kind: ToastKind = 'info'): void {
  // Same message twice in a row (e.g. a flapping connection) is shown once.
  if (toasts.at(-1)?.text === text) return;
  const id = ++nextId;
  toasts = [...toasts.slice(-(MAX_VISIBLE - 1)), { id, text, kind }];
  emit();
  setTimeout(() => {
    toasts = toasts.filter((t) => t.id !== id);
    emit();
  }, LIFETIME_MS);
}

export function clearToasts(): void {
  toasts = [];
  emit();
}

export function useToasts(): Toast[] {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => toasts,
    () => toasts,
  );
}
