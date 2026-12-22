import { describe, expect, it } from 'vitest';

import { FLY } from '../config';
import { DRONE_SPEED_RAMP, stepDroneSpeed } from './drone-speed';

const { minSpeed: MIN, maxSpeed: MAX } = FLY;

/** Hold a key (+1 faster, -1 slower) for `seconds` at 60 fps from `speed`. */
function hold(speed: number, direction: number, seconds: number): number {
  const dt = 1 / 60;
  let held = 0;
  for (let t = 0; t < seconds - 1e-9; t += dt) {
    speed = stepDroneSpeed(speed, { direction, pressed: held === 0 }, held, dt, MIN, MAX);
    held += dt;
  }
  return speed;
}

describe('drone speed on keys', () => {
  it('a tap is one step either way', () => {
    expect(hold(60, 1, 0.1)).toBeCloseTo(60 * DRONE_SPEED_RAMP.tap, 6);
    expect(hold(60, -1, 0.1)).toBeCloseTo(60 / DRONE_SPEED_RAMP.tap, 6);
  });

  it('does nothing with no key, or both', () => {
    expect(stepDroneSpeed(60, { direction: 0, pressed: false }, 0, 1 / 60, MIN, MAX)).toBe(60);
    expect(stepDroneSpeed(60, { direction: 0, pressed: true }, 2, 1 / 60, MIN, MAX)).toBe(60);
  });

  it('waits a moment before ramping, then ramps geometrically and smoothly', () => {
    const atDelay = hold(60, 1, DRONE_SPEED_RAMP.delay);
    expect(atDelay).toBeCloseTo(60 * DRONE_SPEED_RAMP.tap, 4);
    // No frame jumps by more than a few percent once it's ramping.
    const dt = 1 / 60;
    let speed = 60;
    let held = 0;
    let worst = 1;
    for (let i = 0; i < 300; i++) {
      const next = stepDroneSpeed(speed, { direction: 1, pressed: i === 0 }, held, dt, MIN, MAX);
      if (i > 0) worst = Math.max(worst, next / speed);
      speed = next;
      held += dt;
    }
    expect(worst).toBeGreaterThan(1);
    expect(worst).toBeLessThan(1.025);
  });

  it('crosses the whole range in a few seconds held, and stops at its ends', () => {
    const up = hold(MIN, 1, 8);
    expect(up).toBe(MAX);
    expect(hold(MIN, 1, 3)).toBeLessThan(MAX); // but not in an instant
    expect(hold(MAX, -1, 8)).toBe(MIN);
    expect(hold(MAX, 1, 1)).toBe(MAX);
    expect(hold(MIN, -1, 1)).toBe(MIN);
  });

  it('is symmetric: up for a while then down as long comes back', () => {
    expect(hold(hold(60, 1, 2), -1, 2)).toBeCloseTo(60, 6);
  });
});
