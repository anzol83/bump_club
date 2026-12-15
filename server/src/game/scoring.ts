import { PLACEMENT_POINTS, POINTS_PER_ELIMINATION } from './constants';

/**
 * BUMP CLUB scoring, per round:
 *
 *   Round points   = placement points + elimination points
 *   placement      = +3 for 1st (last one standing), +2 for 2nd, 0 for 3rd and below
 *   eliminations   = +1 for every credited knockout
 *   Session points = sum of all round points
 *
 * Only the server calls these. Clients receive the numbers and display them.
 */
export function placementPointsFor(placement: number, left = false): number {
  if (left) return 0; // left the room mid-round: no placement reward
  return PLACEMENT_POINTS[placement] ?? 0;
}

export function eliminationPointsFor(knockouts: number): number {
  return Math.max(0, Math.floor(knockouts)) * POINTS_PER_ELIMINATION;
}

export function roundPointsFor(placement: number, knockouts: number, left = false): number {
  return placementPointsFor(placement, left) + eliminationPointsFor(knockouts);
}
