import { describe, expect, it } from 'vitest';

import {
  canLaunchGlider,
  GLIDER_LAUNCH_CLEARANCE,
  GLIDER_LAUNCH_MIN_SLOPE,
  GLIDER_LAUNCH_MIN_SPEED,
} from './glider-controls';

describe('canLaunchGlider', () => {
  it('refuses a near-stop launch off the snow', () => {
    // The reported bug: deploy from a standstill on the flat → silent re-land.
    expect(canLaunchGlider(0.6, 0)).toBe(false);
    expect(canLaunchGlider(0.6, GLIDER_LAUNCH_MIN_SPEED - 0.1)).toBe(false);
  });

  it('allows a launch with enough forward speed', () => {
    expect(canLaunchGlider(0.6, GLIDER_LAUNCH_MIN_SPEED)).toBe(true);
    expect(canLaunchGlider(0.6, 12)).toBe(true); // skiing it up
  });

  it('allows a slow deploy when clear of the ground (from the drone or off a jump)', () => {
    expect(canLaunchGlider(GLIDER_LAUNCH_CLEARANCE + 0.1, 0)).toBe(true);
    expect(canLaunchGlider(8, 0)).toBe(true);
  });

  it('refuses just below the clearance at a standstill', () => {
    expect(canLaunchGlider(GLIDER_LAUNCH_CLEARANCE - 0.1, 0)).toBe(false);
  });

  it('allows a standing launch on a slope steep enough to run the wing up', () => {
    expect(canLaunchGlider(0.6, 0, GLIDER_LAUNCH_MIN_SLOPE)).toBe(true);
    expect(canLaunchGlider(0.6, 0, GLIDER_LAUNCH_MIN_SLOPE - 1)).toBe(false);
  });
});
