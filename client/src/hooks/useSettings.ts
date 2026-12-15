import { useSyncExternalStore } from 'react';
import { getSettings, subscribeSettings, type Settings } from '../services/settings';

/** Current player settings; re-renders when any setting changes (in this tab or another one). */
export function useSettings(): Settings {
  return useSyncExternalStore(subscribeSettings, getSettings, getSettings);
}
