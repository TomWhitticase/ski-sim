import { maxCarve, edgeForCurvature } from './ski-physics';
import type { SkiHandling } from './ski-setup';

/**
 * How A/D, the mouse and the touch stick steer the skis. Pure, so tests and measurement
 * scripts drive the physics exactly as the game does.
 *
 * - **Carving** (default): where you look is where you want to go. The skis are tipped onto
 *   an edge toward it and the sidecut bends them round (`SkiIntent.carve`), so a turn takes
 *   commitment: the edge builds over ~0.3 s and the radius comes from the ski. Asking for a
 *   tighter turn than the edge can carve at this speed (a quick flick of the mouse, A/D at
 *   low speed) also pivots the skis, which is a skid: spray and lost speed. A/D swing the
 *   view no faster than the skis can carve cleanly once you're moving.
 * - **Arcade** (today's steering before carving): the skis point where you look, A/D swing
 *   them at a fixed rate, and the path is pulled round after them, which at speed is a skid.
 */
export type SteeringMode = 'carve' | 'arcade';

export const STEER = {
  /** Arcade A/D turn rate (rad/s), and the carving one at a standstill. */
  turnRate: 1.8,
  /**
   * Carving: the path should close the gap to where you look in about this long (s). The
   * gap a steady A/D carve runs ahead by is `keyCarve`·this; it finishes when you let go.
   */
  settle: 0.35,
  /** Past what the edge can carve, the skis pivot to close the rest of the gap this fast (s). */
  pivotSettle: 0.12,
  /** Fastest the skis pivot (rad/s, × the skis' `pivotRate`). */
  pivotMax: 3.5,
  /** A/D swing the view at this share of the tightest clean carve's turn rate. */
  keyCarve: 0.9,
  /**
   * At walking pace a carve barely turns, so A/D steer (pivot) at `turnRate`, fading out
   * between these speeds (m/s); above them A/D turn only as fast as the skis carve.
   */
  keyPivotFrom: 3,
  keyPivotTo: 9,
  /**
   * A/D always turn at least this fast (rad/s): on skis that can barely carve at this speed
   * (a soft noodle chattering at its top speed, dull edges) the rest is a skid.
   */
  keyMinRate: 0.5,
};

/** Rate A/D (or the stick, at full deflection) swing the view (rad/s). */
export function keyTurnRate(
  mode: SteeringMode,
  speed: number,
  ski: SkiHandling,
  groomed = true,
): number {
  const arcade = STEER.turnRate * ski.turnRate;
  if (mode === 'arcade') return arcade;
  const carve = STEER.keyCarve * speed * maxCarve(ski, groomed, speed).curvature;
  const low = Math.min(
    1,
    Math.max(0, (STEER.keyPivotTo - speed) / (STEER.keyPivotTo - STEER.keyPivotFrom)),
  );
  return Math.max(carve, arcade * low, Math.min(arcade, STEER.keyMinRate));
}

/**
 * Carving intent toward a gap of `gap` rad between where you look and where the skis point
 * (> 0 = look is to the left), at `speed` m/s along the skis: the edge to tip onto, and a
 * pivot for whatever the tightest clean carve can't close (the skid). `skid` is that part of
 * the gap (rad, signed like it).
 */
export function carveIntent(
  gap: number,
  speed: number,
  ski: SkiHandling,
  groomed = true,
): { edge: number; pivot: number; skid: number } {
  const v = Math.max(speed, 0);
  const sign = Math.sign(gap);
  const want = Math.abs(gap) / STEER.settle; // turn rate that closes the gap (rad/s)
  const best = maxCarve(ski, groomed, v);
  const edge = v > 0.5 ? edgeForCurvature(Math.min(want / v, best.curvature), ski, v) : 0;
  // Whatever's beyond the tightest carve: the gap a full carve would leave, closed by pivoting.
  const excess = Math.max(0, Math.abs(gap) - v * best.curvature * STEER.settle);
  const pivot = Math.min(STEER.pivotMax * ski.pivotRate, excess / STEER.pivotSettle);
  return { edge: sign * edge, pivot: sign * pivot, skid: sign * excess };
}

export const STEERING_KEY = 'ski-sim.steering';

export function loadSteering(storage: Pick<Storage, 'getItem'>): SteeringMode {
  try {
    return storage.getItem(STEERING_KEY) === 'arcade' ? 'arcade' : 'carve';
  } catch {
    return 'carve';
  }
}

export function saveSteering(storage: Pick<Storage, 'setItem'>, mode: SteeringMode): void {
  storage.setItem(STEERING_KEY, mode);
}
