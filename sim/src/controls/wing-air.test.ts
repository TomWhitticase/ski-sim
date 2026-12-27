import { Vector3 } from 'three/webgpu';
import { describe, expect, it } from 'vitest';

import {
  type AirContext,
  ridgeLift,
  RIDGE,
  THERMAL,
  thermalLift,
  thermalOf,
  verticalAir,
} from './wing-air';
import { createWingState, flyWing, NO_INPUT, stepWing } from './wing-physics';
import { PARAGLIDER } from './wing-types';

/** A long 30° slope rising to the east, flat on top past x = 600 m (a ridge's crest). */
const SLOPE = Math.tan((30 * Math.PI) / 180);
const ridge = (x: number) => Math.min(Math.max(x, 0), 600) * SLOPE;
const ctx = (wind: Vector3, extra: Partial<AirContext> = {}): AirContext => ({
  wind,
  ground: (x) => ridge(x),
  sun: null,
  sunshine: 0,
  time: 0,
  ...extra,
});

describe('ridge lift', () => {
  it('rises at wind × slope on the windward face, fading with height', () => {
    const c = ctx(new Vector3(8, 0, 0)); // 8 m/s from the west, into the slope
    const low = ridgeLift(300, ridge(300) + 20, 0, c);
    // Air moving 8 m/s up a 30° face rises at ~8 · tan 30° (4.6 m/s) at the surface.
    expect(low).toBeGreaterThan(3);
    expect(low).toBeLessThanOrEqual(RIDGE.max);
    const high = ridgeLift(300, ridge(300) + 300, 0, c);
    expect(high).toBeGreaterThan(0.3);
    expect(high).toBeLessThan(0.4 * low);
    // Twice the wind, (up to the cap) twice the lift.
    const weak = ridgeLift(300, ridge(300) + 120, 0, ctx(new Vector3(4, 0, 0)));
    const strong = ridgeLift(300, ridge(300) + 120, 0, ctx(new Vector3(8, 0, 0)));
    expect(strong / weak).toBeGreaterThan(1.7);
    expect(strong / weak).toBeLessThan(2.3);
  });

  it('sinks in the lee, nothing over the flat, nothing in still air', () => {
    const lee = ridgeLift(300, ridge(300) + 20, 0, ctx(new Vector3(-8, 0, 0)));
    expect(lee).toBeLessThan(-1);
    expect(Math.abs(ridgeLift(-800, 20, 0, ctx(new Vector3(8, 0, 0))))).toBeLessThan(0.05);
    expect(ridgeLift(300, ridge(300) + 20, 0, ctx(new Vector3()))).toBe(0);
    // Wind along the ridge doesn't climb it.
    expect(Math.abs(ridgeLift(300, ridge(300) + 20, 0, ctx(new Vector3(0, 0, 8))))).toBeLessThan(
      0.05,
    );
  });

  it('lets a paraglider soar: in 25 km/h into the slope it holds its height for a minute', () => {
    const wind = new Vector3(7, 0, 0);
    const c = ctx(wind);
    const s = createWingState(PARAGLIDER);
    // 60 m over the middle of the face, flying north along it (crabbing into the wind).
    const start = ridge(300) + 60;
    flyWing(s, new Vector3(300, start, 0), new Vector3(0, -1.1, -10.5), 0);
    let lowest = Infinity;
    for (let t = 0; t < 60; t += 1 / 60) {
      // Keep the wing on the face: crab into the wind (west, left) when drifting up it.
      const off = s.position.x - 300;
      const turn = Math.max(-0.4, Math.min(0.4, off * 0.01));
      const lift = verticalAir(s.position.x, s.position.y + 7, s.position.z, c);
      stepWing(
        s,
        { ...NO_INPUT, left: Math.max(0, turn) + 0.15, right: Math.max(0, -turn) + 0.15 },
        1 / 60,
        { ground: c.ground, wind, temperature: null, lift },
      );
      lowest = Math.min(lowest, s.position.y - ridge(s.position.x));
      if (s.landed) break;
    }
    expect(s.landed).toBeNull();
    expect(lowest).toBeGreaterThan(15);
    // Without the lift it would have sunk ~66 m.
    expect(s.position.y - ridge(s.position.x)).toBeGreaterThan(40);
  });
});

describe('thermals (synthetic)', () => {
  const sunny = (time: number): AirContext =>
    ctx(new Vector3(), {
      ground: () => 0,
      sun: new Vector3(0, 0.6, 0.8).normalize(),
      sunshine: 1,
      time,
    });

  it('need the sun, are deterministic, and come and go over minutes', () => {
    expect(thermalLift(0, 200, 0, ctx(new Vector3()))).toBe(0);
    let found = 0;
    for (let i = 0; i < 10; i++)
      for (let j = 0; j < 10; j++) if (thermalOf(i, j, sunny(100))) found++;
    // Some cells active, not all.
    expect(found).toBeGreaterThan(20);
    expect(found).toBeLessThan(100);
    const a = thermalOf(3, 4, sunny(100));
    const b = thermalOf(3, 4, sunny(100));
    expect(a).toEqual(b);
    // Over a whole cycle each cell spends time off.
    let off = 0;
    for (let t = 0; t < THERMAL.life + THERMAL.rest; t += 10) if (!thermalOf(3, 4, sunny(t))) off++;
    expect(off).toBeGreaterThan(5);
  });

  it('rise in a core of a few m/s with sink round it', () => {
    const c = sunny(200);
    let t = null;
    for (let i = 0; i < 20 && !t; i++) t = thermalOf(i, 2, c);
    expect(t).not.toBeNull();
    const core = thermalLift(t!.x, 300, t!.z, c);
    expect(core).toBeGreaterThan(0.5);
    expect(core).toBeLessThan(4.5);
    const radius = THERMAL.radius + THERMAL.spread * 300;
    expect(thermalLift(t!.x + 2 * radius, 300, t!.z, c)).toBeLessThan(0);
  });
});
