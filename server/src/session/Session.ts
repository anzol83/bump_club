import { SESSION_ROUND_OPTIONS, type MatchResults, type PlayerShape, type RoundSummary, type SessionRounds, type Standing } from '../types/protocol';

/**
 * A multi-round session: the scoreboard and nothing else. Pure logic (no timers, no sockets), so it is
 * easy to test and to snapshot. The Room drives it.
 *
 * Integrity rules enforced here:
 *  - rounds are recorded strictly in order (1, 2, 3, …) — a duplicate or out-of-order round is ignored
 *  - a round can only be recorded once, so points can never be awarded twice
 *  - once started, the length cannot change
 */
export interface SessionPlayer {
  id: string;
  name: string;
  color: string;
  shape: PlayerShape;
  slot: number;
}

interface Record_ extends SessionPlayer {
  points: number;
  placementPoints: number;
  knockouts: number;
  firsts: number;
  seconds: number;
  roundsPlayed: number;
  hitsLanded: number;
  dashes: number;
  survivedMs: number;
  left: boolean;
}

export interface SessionJSON {
  rounds: SessionRounds;
  started: boolean;
  completedRounds: number;
  records: Record_[];
  lastRound: RoundSummary | null;
}

export const DEFAULT_ROUNDS: SessionRounds = 10;

export function isSessionRounds(n: unknown): n is SessionRounds {
  return typeof n === 'number' && (SESSION_ROUND_OPTIONS as readonly number[]).includes(n);
}

export class Session {
  private _rounds: SessionRounds = DEFAULT_ROUNDS;
  private _started = false;
  private _completed = 0;
  private readonly records = new Map<string, Record_>();
  lastRound: RoundSummary | null = null;

  get rounds(): SessionRounds {
    return this._rounds;
  }
  get started(): boolean {
    return this._started;
  }
  /** Rounds fully played and scored. */
  get completedRounds(): number {
    return this._completed;
  }
  get isComplete(): boolean {
    return this._started && this._completed >= this._rounds;
  }
  /** The round that is next to be played (1-based). */
  get nextRound(): number {
    return this._completed + 1;
  }

  /** Lobby only. Returns false if the value is not 10/20/30 or the session already started. */
  configure(rounds: unknown): boolean {
    if (this._started || !isSessionRounds(rounds)) return false;
    this._rounds = rounds;
    return true;
  }

  /** Begin a fresh session with these players. Scores always start at zero. */
  start(players: SessionPlayer[]): void {
    this.records.clear();
    this.lastRound = null;
    this._completed = 0;
    this._started = true;
    for (const p of players) this.addPlayer(p);
  }

  /** Back to the lobby: keep the chosen length, drop all scores. */
  reset(): void {
    this.records.clear();
    this.lastRound = null;
    this._completed = 0;
    this._started = false;
  }

  addPlayer(p: SessionPlayer): void {
    if (this.records.has(p.id)) return;
    this.records.set(p.id, {
      ...p,
      points: 0,
      placementPoints: 0,
      knockouts: 0,
      firsts: 0,
      seconds: 0,
      roundsPlayed: 0,
      hitsLanded: 0,
      dashes: 0,
      survivedMs: 0,
      left: false,
    });
  }

  has(id: string): boolean {
    return this.records.has(id);
  }

  /** A name already on this session's board (case-insensitive), including players who left. */
  hasName(name: string): boolean {
    const lower = name.toLocaleLowerCase();
    for (const r of this.records.values()) if (r.name.toLocaleLowerCase() === lower) return true;
    return false;
  }

  /** Seat gone for good: points stay on the board, marked as left. */
  markLeft(id: string): void {
    const r = this.records.get(id);
    if (r) r.left = true;
  }

  /**
   * Score one finished round. `round` must be exactly the next round; anything else (a duplicate
   * finish, a stale timer) is rejected and nothing changes.
   */
  recordRound(round: number, results: MatchResults): RoundSummary | null {
    if (!this._started || round !== this._completed + 1 || round > this._rounds) return null;
    for (const s of results.stats) {
      const r = this.records.get(s.id);
      if (!r) continue;
      r.placementPoints += s.placementPoints;
      r.knockouts += s.knockouts;
      r.points += s.placementPoints + s.knockouts;
      if (s.placement === 1 && s.placementPoints > 0) r.firsts++;
      if (s.placement === 2 && s.placementPoints > 0) r.seconds++;
      r.roundsPlayed++;
      r.hitsLanded += s.hitsLanded;
      r.dashes += s.dashes;
      r.survivedMs += s.survivedMs;
    }
    this._completed = round;
    this.lastRound = {
      round,
      winnerId: results.winnerId,
      lines: [...results.stats]
        .sort((a, b) => a.placement - b.placement)
        .map((s) => ({
          id: s.id,
          placement: s.placement,
          placementPoints: s.placementPoints,
          knockouts: s.knockouts,
          points: s.placementPoints + s.knockouts,
          sessionPoints: this.records.get(s.id)?.points ?? 0,
        })),
    };
    return this.lastRound;
  }

  /**
   * Standings. Order: points → most 1st places → most eliminations → most 2nd places → join slot → id.
   * Tie-breaks only order players; they never add points.
   */
  standings(): Standing[] {
    const rows = [...this.records.values()].sort(
      (a, b) =>
        b.points - a.points ||
        b.firsts - a.firsts ||
        b.knockouts - a.knockouts ||
        b.seconds - a.seconds ||
        a.slot - b.slot ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
    return rows.map((r, i) => ({
      id: r.id,
      name: r.name,
      color: r.color,
      shape: r.shape,
      rank: i + 1,
      points: r.points,
      placementPoints: r.placementPoints,
      knockouts: r.knockouts,
      firsts: r.firsts,
      seconds: r.seconds,
      roundsPlayed: r.roundsPlayed,
      hitsLanded: r.hitsLanded,
      dashes: r.dashes,
      survivedMs: r.survivedMs,
      left: r.left,
    }));
  }

  toJSON(): SessionJSON {
    return {
      rounds: this._rounds,
      started: this._started,
      completedRounds: this._completed,
      records: [...this.records.values()].map((r) => ({ ...r })),
      lastRound: this.lastRound,
    };
  }

  static fromJSON(j: SessionJSON): Session {
    const s = new Session();
    s._rounds = isSessionRounds(j.rounds) ? j.rounds : DEFAULT_ROUNDS;
    s._started = !!j.started;
    s._completed = Math.max(0, Math.min(s._rounds, Math.floor(Number(j.completedRounds) || 0)));
    for (const r of j.records ?? []) s.records.set(r.id, { ...r });
    s.lastRound = j.lastRound ?? null;
    return s;
  }
}
