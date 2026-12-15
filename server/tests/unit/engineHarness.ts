/** Small harness for driving a real GameEngine deterministically in unit tests. */
import { GameEngine, type EngineParticipant } from '../../src/game/GameEngine';
import { COUNTDOWN_SECONDS, TICK_DT, TICK_RATE } from '../../src/game/constants';
import type { GameEvent, MatchResults } from '../../src/types/protocol';

export interface Harness {
  engine: GameEngine;
  events: GameEvent[];
  results: MatchResults | null;
  now: number;
  step(n?: number): void;
  /** Step until `cond()` is true (max `maxTicks`). Returns whether it became true. */
  until(cond: () => boolean, maxTicks?: number): boolean;
  place(id: string, x: number, y: number): void;
  eliminations(): Array<Extract<GameEvent, { type: 'eliminated' }>>;
}

export function makeMatch(names: string[]): Harness {
  const participants: EngineParticipant[] = names.map((n, i) => ({ id: n, name: n, color: '#fff', shape: 'circle' }));
  const h = {
    events: [] as GameEvent[],
    results: null as MatchResults | null,
    now: 1_000_000,
  } as Harness;
  h.engine = new GameEngine(participants, {
    onEvent: (e) => h.events.push(e),
    onFinished: (r) => (h.results = r),
  });
  h.step = (n = 1) => {
    for (let i = 0; i < n; i++) {
      h.now += TICK_DT * 1000;
      h.engine.step(h.now);
    }
  };
  h.until = (cond, maxTicks = TICK_RATE * 5) => {
    for (let i = 0; i < maxTicks; i++) {
      if (cond()) return true;
      h.step();
    }
    return cond();
  };
  h.place = (id, x, y) => {
    const p = h.engine.players.get(id)!;
    p.x = x;
    p.y = y;
    p.vx = 0;
    p.vy = 0;
  };
  h.eliminations = () => h.events.filter((e): e is Extract<GameEvent, { type: 'eliminated' }> => e.type === 'eliminated');
  // Run the countdown so the match is live.
  h.step(COUNTDOWN_SECONDS * TICK_RATE + 2);
  if (!h.engine.isPlaying) throw new Error('engine did not start');
  // Park everyone safely near the centre, spread apart, so nothing happens by accident.
  names.forEach((n, i) => h.place(n, -200 + i * 90, -150));
  return h;
}

/** Make `attacker` dash straight right into `target` placed near the right edge of the arena. */
export function dashKnockOut(h: Harness, attacker: string, target: string, y = 0): void {
  const r = h.engine.arena.radius;
  h.place(target, r - 70, y);
  h.place(attacker, r - 140, y);
  h.engine.setInput(attacker, 1, 0);
  h.engine.requestDash(attacker);
}
