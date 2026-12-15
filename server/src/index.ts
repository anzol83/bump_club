import 'dotenv/config';
import cors from 'cors';
import express from 'express';
import { createServer } from 'node:http';
import { Server } from 'socket.io';
import { config } from './config';
import { RoomManager } from './rooms/RoomManager';
import { createStore } from './rooms/SessionStore';
import { registerSocketHandlers } from './sockets/socketHandlers';
import type { IO } from './types/io';

const allowAll = config.clientOrigins.includes('*');
const originCheck = (origin: string | undefined, cb: (err: Error | null, ok?: boolean) => void) => {
  // Non-browser clients (health checks, curl) send no Origin header.
  if (!origin || allowAll || config.clientOrigins.includes(origin.replace(/\/$/, ''))) return cb(null, true);
  cb(new Error(`Origin ${origin} not allowed by CLIENT_URL`));
};

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(cors({ origin: originCheck }));

const httpServer = createServer(app);
const io: IO = new Server(httpServer, {
  cors: { origin: originCheck, methods: ['GET', 'POST'] },
  maxHttpBufferSize: 4 * 1024, // our client messages are tiny
  pingInterval: 10_000,
  pingTimeout: 8_000,
});

const store = createStore(config);
const rooms = new RoomManager(io, config.minPlayers, config.maxRooms, config, store);
registerSocketHandlers(io, rooms);

app.get('/', (_req, res) => {
  res.type('text/plain').send('BUMP CLUB game server is running.');
});

app.get('/health', (_req, res) => {
  res.json({ ok: true, rooms: rooms.count, sockets: io.engine.clientsCount, uptime: Math.round(process.uptime()) });
});

async function boot() {
  const restored = await rooms.restore();
  rooms.start();
  httpServer.listen(config.port, () => {
    console.log(`[bump-club] server listening on :${config.port}`);
    console.log(`[bump-club] session store: ${store.kind}${restored ? ` (restored ${restored} room${restored === 1 ? '' : 's'})` : ''}`);
  console.log(`[bump-club] allowed origins: ${config.clientOrigins.join(', ')}`);
    console.log(`[bump-club] min players to start: ${config.minPlayers}`);
  });
}
void boot();

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[bump-club] ${signal} received, saving sessions and shutting down`);
  setTimeout(() => process.exit(0), 4000).unref();
  // Save before closing sockets, so disconnect handling doesn't overwrite the snapshot.
  await rooms.persistNow();
  rooms.stop();
  io.close();
  httpServer.close(() => process.exit(0));
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
