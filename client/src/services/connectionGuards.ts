import type { GameSocket } from './socket';

/**
 * Connection guards for flaky (mobile) networks: requests that are only ever sent over a live
 * connection, and a quick check of the connection after time away. Takes the socket as a
 * parameter so it can be tested without a real server.
 */

export const NO_RESPONSE = 'Server did not respond — check your connection';
export const REQUEST_TIMEOUT_MS = 8000;

/** Away at least this long → verify the connection on return. */
export const LINK_CHECK_AFTER_HIDDEN_MS = 3000;
/** No answer to the check within this → treat the connection as dead and reconnect. */
export const LINK_CHECK_TIMEOUT_MS = 3000;
/**
 * At most one check per this interval, however many 'online' / visibility events arrive. Keeps us
 * far inside the server's ping rate limit (burst 5, refill 2/s): a rate-limited ping is never
 * answered, and an unanswered check must only ever mean a dead link.
 */
export const LINK_CHECK_MIN_INTERVAL_MS = 5000;

type Failure = { ok: false; error: string };

/** Resolves true once the socket is connected, false if that takes longer than `ms`. Settles once. */
export function waitForConnection(socket: GameSocket, ms: number): Promise<boolean> {
  if (socket.connected) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off('connect', onConnect);
      resolve(ok);
    };
    const onConnect = () => finish(true);
    const timer = setTimeout(() => finish(false), ms);
    socket.on('connect', onConnect);
    // A no-op while socket.io is already connecting or reconnecting.
    if (!socket.active) socket.connect();
  });
}

/**
 * Send a request and wait for the server's answer, giving up after `timeoutMs` in total.
 * It is only ever sent over a live connection: while the connection is down we wait for it instead
 * of letting socket.io queue the request, because a queued request is still delivered after we've
 * told the player it failed (e.g. seating a "phantom" player who already saw "Server did not respond").
 * Settles exactly once (answer or timeout, whichever comes first) and leaves no timer behind.
 */
export async function sendRequest<T extends { ok: boolean }>(
  socket: GameSocket,
  send: (socket: GameSocket, ack: (r: T) => void) => void,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<T | Failure> {
  const deadline = Date.now() + timeoutMs;
  if (!(await waitForConnection(socket, timeoutMs))) return { ok: false, error: NO_RESPONSE };
  const wait = Math.max(2000, deadline - Date.now());
  return new Promise((resolve) => {
    let settled = false;
    const finish = (r: T | Failure) => {
      if (settled) return; // a late answer after the timeout (or vice versa) is ignored
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => finish({ ok: false, error: NO_RESPONSE }), wait);
    send(socket, finish);
  });
}

/**
 * Switching tabs never leaves the room, but a phone may suspend the page long enough for the
 * connection to drop: when the page is visible again (or the device is back online), reconnect
 * straight away instead of waiting for the next back-off attempt. The connection can also have died
 * silently (network switch while in the background): it still looks connected until the heartbeat
 * times out (up to ~18 s). So after time away, or when the device comes back online, check it with
 * a quick ping and drop it if there is no answer; socket.io then reconnects at once and the seat is
 * reclaimed as usual by the store's 'connect' handler.
 *
 * Loop-safe: socket.connect() is a no-op while already connecting/reconnecting; one check at a
 * time and at most one per LINK_CHECK_MIN_INTERVAL_MS; a failed check closes only the connection it
 * checked, never a newer one socket.io has opened since.
 */
export function installLinkCheck(socket: GameSocket): () => void {
  let hiddenAt = 0;
  let probing = false;
  let lastCheckAt = -Infinity;

  const checkLink = () => {
    if (!socket.connected) {
      socket.connect();
      return;
    }
    const now = Date.now();
    if (probing || now - lastCheckAt < LINK_CHECK_MIN_INTERVAL_MS) return;
    probing = true;
    lastCheckAt = now;
    const engine = socket.io.engine; // the connection being checked
    socket.timeout(LINK_CHECK_TIMEOUT_MS).emit('net:ping', (err) => {
      probing = false;
      if (err && socket.connected && socket.io.engine === engine) engine.close();
    });
  };

  const onVisibility = () => {
    if (document.visibilityState === 'hidden') {
      hiddenAt = Date.now();
      return;
    }
    const away = hiddenAt ? Date.now() - hiddenAt : 0;
    hiddenAt = 0;
    if (!socket.connected) socket.connect();
    else if (away >= LINK_CHECK_AFTER_HIDDEN_MS) checkLink();
  };

  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('online', checkLink);
  return () => {
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('online', checkLink);
  };
}
