/**
 * The drone's set speed on keys: X faster, Z slower (the touch Faster / Slower buttons
 * hold the same keys). A tap nudges it one step; held, it keeps going after a short
 * pause, geometrically, so the huge 2-1500 m/s range is crossed in a few seconds while
 * the slow end still changes gently.
 */
export const DRONE_SPEED_KEYS = { faster: 'KeyX', slower: 'KeyZ' } as const;

export const DRONE_SPEED_RAMP = {
  /** One tap: × this (or ÷). */
  tap: 1.15,
  /** Held this long (s) before it starts ramping, so a tap stays a single step. */
  delay: 0.3,
  /** Ramping: × this per second at first... */
  rate: 1.6,
  /** ...rising to this per second after `rateRamp` s more of holding. */
  maxRate: 3,
  rateRamp: 1.5,
};

export interface DroneSpeedInput {
  /** -1 slower, +1 faster, 0 neither (or both). */
  direction: number;
  /** The key went down since the last frame. */
  pressed: boolean;
}

/** The speed after `dt` (s) of input; `held` is how long the key has been down (s). */
export function stepDroneSpeed(
  speed: number,
  input: DroneSpeedInput,
  held: number,
  dt: number,
  min: number,
  max: number,
): number {
  const r = DRONE_SPEED_RAMP;
  let next = speed;
  if (input.direction !== 0) {
    if (input.pressed) next *= Math.pow(r.tap, input.direction);
    const ramping = held + dt - Math.max(held, r.delay);
    if (ramping > 0) {
      const t = Math.min(1, Math.max(0, held - r.delay) / r.rateRamp);
      const rate = r.rate + (r.maxRate - r.rate) * t;
      next *= Math.pow(rate, input.direction * ramping);
    }
  }
  return Math.min(Math.max(next, min), max);
}
