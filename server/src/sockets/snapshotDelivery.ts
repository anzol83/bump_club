import type { IO } from '../types/io';
import { counters } from '../metrics';
import type { Snapshot } from '../types/protocol';

/**
 * Send a game snapshot to everyone in a room without ever losing it to a game event, and without
 * letting a slow connection build up a backlog of stale snapshots.
 *
 * Why not `volatile`: socket.io discards a volatile packet whenever the connection's transport is
 * busy, and it is busy right after any other message, e.g. the hit/bump/dash/knockout events the
 * physics step sends just before the snapshot of the same tick. Those snapshots were silently lost
 * for everyone in the room during fights.
 *
 * Instead, per player (Engine.IO semantics, engine.io/build/socket.js):
 *  - transport free (`conn.transport.writable`): sent immediately, as before;
 *  - transport busy and nothing of ours waiting: the snapshot waits in that connection's write
 *    buffer and goes out with the next flush (normally milliseconds later), and is counted;
 *  - transport busy and a snapshot already waiting: this player is skipped for this tick.
 * The count is reset by the connection's 'drain' event, which Engine.IO emits right after a flush
 * has handed the whole write buffer (including every waiting snapshot) to the transport.
 *
 * `force` is for the round start/end snapshots, which should arrive even if a regular one is
 * already waiting: they may add one more. So a player never has more than MAX_WAITING snapshots
 * waiting (at most one of them regular), however long their connection stays stalled.
 */
export const MAX_WAITING = 2;

export function sendSnapshot(io: IO, roomCode: string, snapshot: Snapshot, opts: { force?: boolean } = {}): void {
  const ids = io.sockets.adapter.rooms.get(roomCode);
  if (!ids || ids.size === 0) return;
  const limit = opts.force ? MAX_WAITING : 1;
  const skip: string[] = [];
  for (const id of ids) {
    const socket = io.sockets.sockets.get(id);
    if (!socket) continue;
    const conn = socket.conn;
    // A closing connection ignores new packets; never count a snapshot that will not be queued.
    if (conn.readyState !== 'open') {
      skip.push(id);
      continue;
    }
    if (conn.transport.writable) continue; // goes out immediately
    const waiting = socket.data.snapshotsWaiting ?? 0;
    if (waiting >= limit) {
      skip.push(id);
      counters.snapshotBacklogSkips++;
      continue;
    }
    socket.data.snapshotsWaiting = waiting + 1; // this snapshot will wait in Engine.IO's write buffer
    if (waiting === 0) {
      conn.once('drain', () => {
        socket.data.snapshotsWaiting = 0; // the whole write buffer was handed to the transport
      });
    }
  }
  // One encode for everyone, as before; skipped players are simply left out.
  (skip.length ? io.to(roomCode).except(skip) : io.to(roomCode)).emit('game:snapshot', snapshot);
  counters.snapshotDeliveries += ids.size - skip.length;
}
