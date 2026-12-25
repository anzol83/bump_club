import 'dotenv/config';
import cors from 'cors';
import express from 'express';
import { createServer } from 'node:http';
import { Server } from 'socket.io';
import { config } from './config';
import { RoomManager } from './rooms/RoomManager';
import { createStore } from './rooms/SessionStore';
import { reportError } from './errors';
import { ServerMetrics, detailsAllowed } from './metrics';
import { ClientLimits } from './sockets/clientLimits';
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
const clientLimits = new ClientLimits(config.clientLimits);
registerSocketHandlers(io, rooms, {
  clientLimits,
  idleSocketMs: config.idleSocketMs,
  trustProxyHops: config.clientLimits.trustProxyHops,
  clientIpHeader: config.clientLimits.clientIpHeader,
});
const metrics = new ServerMetrics({
  rooms: () => rooms.stats(),
  sockets: () => io.engine.clientsCount,
  clients: () => clientLimits.stats(),
});
const stopMetrics = metrics.startLogging(config.metricsLogMs);

app.get('/', (_req, res) => {
  res.type('text/plain').send('BUMP CLUB game server is running.');
});

app.get('/health', (req, res) => {
  const basic = { ok: true, rooms: rooms.count, sockets: io.engine.clientsCount, uptime: Math.round(process.uptime()) };
  if (req.query.details === undefined) return res.json(basic);
  if (!detailsAllowed(req.get('authorization'), config.metricsToken)) return res.status(401).json({ ok: false });
  // `now`: live room/socket figures; `lastInterval`: the most recent [metrics] line (null before the first).
  res.set('Cache-Control', 'no-store');
  res.json({ ...basic, now: { rooms: rooms.stats(), clients: clientLimits.stats() }, lastInterval: metrics.latest });
});

async function boot() {
  const restored = await rooms.restore();
  rooms.start();
  httpServer.listen(config.port, () => {
    console.log(`[bump-club] server listening on :${config.port}`);
    console.log(`[bump-club] session store: ${store.kind}${restored ? ` (restored ${restored} room${restored === 1 ? '' : 's'})` : ''}`);
  console.log(`[bump-club] allowed origins: ${config.clientOrigins.join(', ')}`);
    console.log(`[bump-club] min players to start: ${config.minPlayers}`);
    console.log(
      `[bump-club] metrics: ${config.metricsLogMs ? `logged every ${config.metricsLogMs / 1000}s` : 'log off'}, health details ${config.metricsToken ? 'on (token)' : 'off'}`,
    );
    if (config.metricsToken && config.metricsToken.length < 32) {
      console.warn('[bump-club] WARNING: METRICS_TOKEN is shorter than 32 characters; use a long random value');
    }
    const cl = config.clientLimits;
    console.log(
      cl.enabled
        ? `[bump-club] per-client limits: ${cl.maxRoomsHeld} rooms held, ${cl.maxCreatesPerMinute} creations/min, ${cl.maxIdleConnections} idle connections (${cl.maxConnections} total); client IP from ${cl.clientIpHeader || '(no header)'}, else X-Forwarded-For with ${cl.trustProxyHops} proxy hops`
        : '[bump-club] per-client limits: off',
    );
  });
}
void boot();

let shuttingDown = false;
async function shutdown(signal: string, exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[bump-club] ${signal} received, saving sessions and shutting down`);
  setTimeout(() => process.exit(exitCode), 4000).unref();
  // Save before closing sockets, so disconnect handling doesn't overwrite the snapshot.
  await rooms.persistNow();
  rooms.stop();
  stopMetrics();
  io.close();
  httpServer.close(() => process.exit(exitCode));
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
// Last resort for an error no room or handler guard caught (e.g. inside a timer). Carrying on after
// an unknown error isn't safe, so: log it, save sessions, exit with an error. The host restarts the
// server; players reconnect by themselves and resume their seats from the saved sessions.
process.on('uncaughtException', (e) => {
  reportError('process (uncaught exception)', e);
  void shutdown('uncaughtException', 1);
});
process.on('unhandledRejection', (e) => reportError('process (unhandled promise rejection)', e));
