import { describe, expect, it } from 'vitest';

import { ABSORB, initialMotion, type MotionInput, PLANT, updateMotion } from './ski-motion';

const base = (over: Partial<MotionInput> = {}): MotionInput => ({
  activity: 'ski',
  speed: 12,
  airborne: false,
  load: 1,
  landingImpact: 0,
  edge: 0,
  skatePhase: 0,
  fallLine: 0,
  steepness: 0.3,
  lean: 0,
  twist: 0,
  accelForward: 0,
  ...over,
});
const DT = 1 / 60;
const run = (m: ReturnType<typeof initialMotion>, s: number, input: MotionInput) => {
  let plants = 0;
  for (let i = 0; i < Math.round(s / DT); i++) if (updateMotion(m, input, DT).plant) plants++;
  return plants;
};

describe('absorption', () => {
  it('stays at rest under a steady 1 g', () => {
    const m = initialMotion();
    run(m, 2, base());
    expect(Math.abs(m.absorb)).toBeLessThan(1e-6);
  });

  it('sinks on landing and comes back up within half a second', () => {
    const m = initialMotion();
    updateMotion(m, base({ landingImpact: 5 }), DT);
    let deepest = 0;
    let t = 0;
    for (; t < 1; t += DT) {
      updateMotion(m, base(), DT);
      deepest = Math.max(deepest, m.absorb);
    }
    expect(deepest).toBeGreaterThan(0.2);
    expect(deepest).toBeLessThan(0.8);
    expect(Math.abs(m.absorb)).toBeLessThan(0.02);
  });

  it('flexes in a compression and extends over a crest, within limits', () => {
    const m = initialMotion();
    run(m, 1, base({ load: 3 }));
    expect(m.absorb).toBeCloseTo(ABSORB.max, 2);
    run(m, 1, base({ load: 0.2 }));
    expect(m.absorb).toBeCloseTo(ABSORB.min, 2);
  });

  it('is frame-rate independent', () => {
    const a = initialMotion();
    const b = initialMotion();
    updateMotion(a, base({ landingImpact: 4 }), 1 / 30);
    updateMotion(b, base({ landingImpact: 4 }), 1 / 120);
    updateMotion(b, base(), 1 / 120);
    updateMotion(b, base(), 1 / 120);
    updateMotion(b, base(), 1 / 120);
    for (let i = 0; i < 9; i++) updateMotion(a, base(), 1 / 30);
    for (let i = 0; i < 36; i++) updateMotion(b, base(), 1 / 120);
    expect(a.absorb).toBeCloseTo(b.absorb, 1);
  });
});

describe('pole plants', () => {
  it('plants the new inside pole as a right turn is released into a left one', () => {
    const m = initialMotion();
    run(m, 0.6, base({ edge: -0.8 })); // right turn: on the right edges
    expect(m.plant).toEqual([0, 0]);
    const plants = run(m, 0.25, base({ edge: -0.2 })); // released
    expect(m.plant[0]).toBeGreaterThan(0); // left pole
    expect(m.plant[1]).toBe(0);
    expect(plants).toBe(1);
    run(m, PLANT.time, base({ edge: 0.6 }));
    expect(m.plant).toEqual([0, 0]); // over
  });

  it('does not plant on gentle wiggles, slowly, in the air or tucked', () => {
    for (const over of [
      { edge: 0.35 },
      { speed: 2 },
      { airborne: true },
      { activity: 'tuck' as const },
    ]) {
      const m = initialMotion();
      run(m, 0.5, base({ ...over, edge: over.edge ?? 0.8 }));
      run(m, 0.3, base({ ...over, edge: 0 }));
      expect(m.plant).toEqual([0, 0]);
    }
  });

  it('swings the arms alternately with a skating stride', () => {
    const m = initialMotion();
    updateMotion(m, base({ activity: 'skate', skatePhase: 1 }), DT);
    expect(m.plant[1]).toBeGreaterThan(0); // left ski pushing: right pole
    expect(m.plant[0]).toBe(0);
    updateMotion(m, base({ activity: 'skate', skatePhase: 4 }), DT);
    expect(m.plant[0]).toBeGreaterThan(0);
    expect(m.plant[1]).toBe(0);
  });
});

describe('counter-rotation', () => {
  it('turns the chest toward the fall line while carving across it', () => {
    const m = initialMotion();
    run(m, 1.5, base({ fallLine: 0.9, edge: 0.5, lean: 0.4 })); // fall line to the left
    expect(m.counter).toBeGreaterThan(0.25);
    expect(m.counter).toBeLessThanOrEqual(0.55);
  });

  it('on the flat, turns the chest to the outside of the turn', () => {
    const m = initialMotion();
    run(m, 1.5, base({ steepness: 0, lean: 0.8, edge: 0.9 })); // turning left
    expect(m.counter).toBeLessThan(-0.25);
  });

  it('leaves it to the controls in a pivot, and eases off when stopped', () => {
    const m = initialMotion();
    run(m, 1.5, base({ fallLine: 1.2, twist: 1 }));
    expect(Math.abs(m.counter)).toBeLessThan(0.02);
    run(m, 1, base({ fallLine: 1.2 }));
    run(m, 1.5, base({ fallLine: 1.2, speed: 0 }));
    expect(Math.abs(m.counter)).toBeLessThan(0.02);
  });
});

describe('springs', () => {
  it('pitches the chest forward and swings the poles forward as you brake, then settles', () => {
    const m = initialMotion();
    run(m, 0.4, base({ accelForward: -6 }));
    expect(m.pitch).toBeGreaterThan(0.1);
    expect(m.swing).toBeLessThan(-0.1);
    run(m, 2, base());
    expect(Math.abs(m.pitch)).toBeLessThan(0.01);
    expect(Math.abs(m.swing)).toBeLessThan(0.02);
  });
});
