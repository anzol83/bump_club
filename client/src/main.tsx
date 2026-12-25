import { StrictMode } from 'react';
import { debugStats } from './game/debugStats';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/geist';
import './index.css';
import App from './App';
import { getStoreState, initRoomStore } from './services/roomStore';
import { gameFeed } from './game/SnapshotBuffer';
import { audioDebug } from './services/audio';

initRoomStore();

// Read-only debug hooks (handy for automated tests and support): latest server snapshot, audio state.
(window as unknown as { __bumpclub: unknown }).__bumpclub = {
  snapshot: () => gameFeed.latest,
  audio: audioDebug,
  room: () => getStoreState().room,
  debug: () => (debugStats.enabled ? debugStats.summary() : null),
};

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
