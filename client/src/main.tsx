import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/geist';
import './index.css';
import App from './App';
import { initRoomStore } from './services/roomStore';
import { gameFeed } from './game/SnapshotBuffer';

initRoomStore();

// Read-only debug hook (handy for automated tests and support): latest server snapshot.
(window as unknown as { __bumpclub: unknown }).__bumpclub = { snapshot: () => gameFeed.latest };

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
