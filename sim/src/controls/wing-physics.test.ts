import { Vector3 } from 'three/webgpu';
import { describe, expect, it } from 'vitest';

import {
  createWingState,
  deployWing,
  flyWing,
  layOutWing,
  NO_INPUT,
  stallWarning,
  stepWing,
  type WingEnv,
  type WingInput,
  type WingState,
} from './wing-physics';
import { PARAGLIDER, SPORT_CANOPY, stallSpeed, type WingType } from './wing-types';

const DT = 1 / 60;
const STILL = new Vector3();
const flat = () => 0;
const env = (ground: WingEnv['ground'] = flat, wind = STILL, lift = 0): WingEnv => ({
  ground,
  wind,
  temperature: null,
  lift,
});
const input = (o: Partial<WingInput> = {}): WingInput => ({ ...NO_INPUT, ...o });
const brakes = (b: number) => input({ left: b, right: b });
const kmh = (v: number) => v * 3.6;
const horizontal = (s: WingState) => Math.hypot(s.velocity.x, s.velocity.z);

/** Trimmed at `altitude`, heading north. */
function flying(type: WingType, altitude = 3000): WingState {
  const s = createWingState(type);
  const trim = type.polar.find((p) => p.control === 0)!;
  flyWing(s, new Vector3(0, altitude, 0), new Vector3(0, -trim.sink, -trim.speed), 0);
  return s;
}

function run(
  s: WingState,
  i: WingInput | ((s: WingState, t: number) => WingInput),
  seconds: number,
  e = env(),
) {
  for (let t = 0; t < seconds && !s.landed; t += DT) {
    stepWing(s, typeof i === 'function' ? i(s, t) : i, DT, e);
  }
}

/** Mean horizontal speed and sink over `seconds` once settled (sea level: polars are at sea level). */
function settled(type: WingType, i: WingInput, seconds = 20) {
  const s = flying(type, 2500);
  run(s, i, 12);
  // Measure near sea level: the published figures are indicated (sea-level) speeds.
  s.position.y = 1200;
  run(s, i, 3);
  let speed = 0;
  let sink = 0;
  let n = 0;
  for (let t = 0; t < seconds; t += DT) {
    stepWing(s, i, DT, env());
    speed += horizontal(s);
    sink += -s.velocity.y;
    n++;
  }
  const density = Math.sqrt(1.225 / 1.09); // ~1,200 m: true airspeed over indicated
  return { speed: speed / n / density, sink: sink / n / density, s };
}

describe('the paraglider (EN-B, 24 m², AR 5.6)', () => {
  it('trims at ~38 km/h and 1.1 m/s, a glide of ~9.5', () => {
    const { speed, sink } = settled(PARAGLIDER, NO_INPUT);
    expect(kmh(speed)).toBeGreaterThan(36.5);
    expect(kmh(speed)).toBeLessThan(39.5);
    expect(sink).toBeGreaterThan(1.0);
    expect(sink).toBeLessThan(1.2);
    expect(speed / sink).toBeGreaterThan(9);
    expect(speed / sink).toBeLessThan(10.2);
  });

  it('sinks least (~1.0 m/s) on a third of brake, at ~32 km/h', () => {
    const { speed, sink } = settled(PARAGLIDER, brakes(0.3));
    expect(sink).toBeGreaterThan(0.9);
    expect(sink).toBeLessThan(1.08);
    expect(kmh(speed)).toBeLessThan(34);
  });

  it('goes ~50 km/h on full bar, sinking ~2 m/s', () => {
    const { speed, sink } = settled(PARAGLIDER, input({ bar: 1 }));
    expect(kmh(speed)).toBeGreaterThan(49);
    expect(kmh(speed)).toBeLessThan(55);
    expect(sink).toBeGreaterThan(1.7);
    expect(sink).toBeLessThan(2.3);
  });

  it('stalls ~1.5 s after the brakes go past ~90 %, warns first, and recovers when let up', () => {
    expect(kmh(stallSpeed(PARAGLIDER))).toBeCloseTo(22, 0);
    const s = flying(PARAGLIDER);
    run(s, NO_INPUT, 6);
    let warned = -1;
    let stalled = -1;
    run(
      s,
      (st, t) => {
        if (warned < 0 && stallWarning(st)) warned = t;
        if (stalled < 0 && st.stalled) stalled = t;
        return brakes(1);
      },
      6,
    );
    expect(stalled).toBeGreaterThan(1);
    expect(warned).toBeGreaterThanOrEqual(0);
    expect(warned).toBeLessThan(stalled);
    // Stalled: barely forward, falling fast.
    expect(kmh(horizontal(s))).toBeLessThan(15);
    expect(-s.velocity.y).toBeGreaterThan(5);
    // Hands up: it surges and flies again within a few seconds.
    run(s, NO_INPUT, 6);
    expect(s.stalled).toBe(false);
    expect(kmh(horizontal(s))).toBeGreaterThan(33);
    expect(-s.velocity.y).toBeLessThan(2);
  });

  it('turns on one brake: it banks over a moment (not instantly), ~20 s a circle', () => {
    const s = flying(PARAGLIDER);
    run(s, NO_INPUT, 6);
    const h0 = s.heading;
    run(s, input({ left: 0.65 }), 0.25);
    const early = s.bank;
    run(s, input({ left: 0.65 }), 6);
    expect(early).toBeLessThan(0.5 * s.bank); // the bank builds
    expect(s.bank).toBeGreaterThan(0.3);
    expect(s.bank).toBeLessThan(0.7);
    const before = s.heading;
    run(s, input({ left: 0.65 }), 5);
    const rate = (s.heading - before) / 5;
    expect(s.heading - h0).toBeGreaterThan(0);
    expect((2 * Math.PI) / rate).toBeGreaterThan(9);
    expect((2 * Math.PI) / rate).toBeLessThan(25);
    // Weight shift alone turns it too, more gently.
    const w = flying(PARAGLIDER);
    run(w, NO_INPUT, 6);
    const wh = w.heading;
    run(w, input({ weightShift: 1 }), 8);
    expect(w.heading - wh).toBeGreaterThan(0.5);
    expect(w.bank).toBeLessThan(s.bank);
  });

  it('spirals on a held deep brake: sink past 8 m/s at over 2.5 g', () => {
    const s = flying(PARAGLIDER);
    run(s, NO_INPUT, 6);
    run(s, input({ left: 1 }), 12);
    expect(s.spiral).toBeGreaterThan(0.5);
    expect(-s.velocity.y).toBeGreaterThan(8);
    expect(s.g).toBeGreaterThan(2.5);
    // Let go: it winds out and flies straight again.
    run(s, NO_INPUT, 15);
    expect(s.spiral).toBeLessThan(0.1);
    expect(-s.velocity.y).toBeLessThan(2);
  });

  it('swings the pilot forward when the brakes go on, back when they come off', () => {
    const s = flying(PARAGLIDER);
    run(s, NO_INPUT, 8);
    let ahead = 0;
    run(s, (st) => ((ahead = Math.max(ahead, -st.linePitch)), brakes(0.6)), 1.5);
    // Braking slows the wing first: the pilot swings ahead of it (the lines tip back).
    expect(ahead).toBeGreaterThan(0.05);
    let surge = 0;
    run(s, (st) => ((surge = Math.max(surge, st.linePitch)), NO_INPUT), 2.5);
    expect(surge).toBeGreaterThan(0.05); // the wing surges ahead
  });

  it('a flare at a metre or two halves the speed over the ground and softens touchdown', () => {
    const land = (flare: boolean) => {
      const s = flying(PARAGLIDER, 40);
      run(s, NO_INPUT, 6);
      let held = 0;
      run(
        s,
        (st) => {
          const agl = st.position.y;
          if (!flare || agl > 1.5) return NO_INPUT;
          held += DT;
          return brakes(Math.min(1, 0.55 + Math.max(0, held - 1.2) * 0.4));
        },
        60,
      );
      return s;
    };
    const plain = land(false);
    const flared = land(true);
    expect(plain.landed).not.toBeNull();
    expect(flared.landed).not.toBeNull();
    expect(plain.landed!.crash).toBe(false);
    expect(flared.landed!.crash).toBe(false);
    expect(kmh(horizontal(flared))).toBeLessThan(0.7 * kmh(horizontal(plain)));
    expect(flared.landed!.flared).toBe(true);
  });

  it('flared too high it stalls in: a hard landing', () => {
    const s = flying(PARAGLIDER, 25);
    run(s, NO_INPUT, 3);
    run(s, (st) => (st.position.y < 12 ? brakes(1) : NO_INPUT), 60);
    expect(s.landed?.crash).toBe(true);
    expect(s.landed!.sink).toBeGreaterThan(PARAGLIDER.hardLanding);
  });

  it('launches forward down a 20° slope in ~5 s; refuses on the flat', () => {
    const slope = Math.tan((20 * Math.PI) / 180);
    const hill = (_x: number, z: number) => z * slope; // falls toward north (-z)
    const s = createWingState(PARAGLIDER);
    layOutWing(s, new Vector3(0, 0, 0), new Vector3(), 0);
    let off = -1;
    run(
      s,
      (st, t) => {
        if (off < 0 && st.phase !== 'ground') off = t;
        return NO_INPUT;
      },
      15,
      env(hill),
    );
    expect(off).toBeGreaterThan(2);
    expect(off).toBeLessThan(8);
    expect(s.rise).toBeGreaterThan(0.95);
    // On the flat from a standstill, the wing never comes up.
    const f = createWingState(PARAGLIDER);
    layOutWing(f, new Vector3(), new Vector3(), 0);
    run(f, NO_INPUT, 8);
    expect(f.aborted).toBe(true);
  });

  it('flies through the wind: ground speed falls into it and rises downwind, airspeed the same', () => {
    const into = flying(PARAGLIDER);
    const wind = new Vector3(0, 0, 6); // from the north, 6 m/s
    run(into, NO_INPUT, 15, env(flat, wind));
    expect(into.airspeed * 3.6).toBeGreaterThan(36);
    expect(horizontal(into)).toBeCloseTo(into.airspeed - 6, 0);
    const down = flying(PARAGLIDER);
    down.heading = Math.PI;
    down.velocity.set(0, -1.1, 10.5);
    run(down, NO_INPUT, 15, env(flat, wind));
    expect(horizontal(down)).toBeCloseTo(down.airspeed + 6, 0);
  });

  it('climbs in rising air faster than it sinks', () => {
    const s = flying(PARAGLIDER);
    run(s, NO_INPUT, 6);
    const y0 = s.position.y;
    run(s, NO_INPUT, 10, env(flat, STILL, 2));
    expect(s.position.y - y0).toBeGreaterThan(5);
  });
});

describe('the sport canopy (170 ft², 9 cells)', () => {
  it('flies ~40 km/h at ~5 m/s down', () => {
    const { speed, sink } = settled(SPORT_CANOPY, NO_INPUT);
    expect(kmh(speed)).toBeGreaterThan(37);
    expect(kmh(speed)).toBeLessThan(43);
    expect(sink).toBeGreaterThan(4.5);
    expect(sink).toBeLessThan(5.5);
  });

  it('opens from terminal in ~3 s with a 3–4 g shock, then flies', () => {
    const s = createWingState(SPORT_CANOPY);
    deployWing(s, new Vector3(0, 1500, 0), new Vector3(0, -54, -3), 0);
    let peak = 0;
    let at = 0;
    let flew = -1;
    run(
      s,
      (st, t) => {
        if (st.g > peak) {
          peak = st.g;
          at = t;
        }
        if (flew < 0 && st.phase === 'flying') flew = t;
        return NO_INPUT;
      },
      8,
    );
    expect(peak).toBeGreaterThan(2.5);
    expect(peak).toBeLessThan(5);
    expect(at).toBeGreaterThan(1);
    expect(flew).toBeGreaterThan(2.2);
    expect(flew).toBeLessThan(4.5);
    expect(-s.velocity.y).toBeLessThan(8);
  });

  it('flares from ~3 m to land at under 2.5 m/s down (~5 unflared)', () => {
    const land = (flare: boolean) => {
      const s = flying(SPORT_CANOPY, 60);
      run(s, NO_INPUT, 5);
      run(s, (st) => (flare && st.position.y < 3.5 ? brakes(1) : NO_INPUT), 30);
      return s.landed!;
    };
    const plain = land(false);
    const flared = land(true);
    expect(plain.sink).toBeGreaterThan(4);
    expect(flared.sink).toBeLessThan(2.5);
    expect(flared.crash).toBe(false);
  });

  it('turns faster than the paraglider on a toggle', () => {
    const rate = (type: WingType) => {
      const s = flying(type);
      run(s, NO_INPUT, 6);
      run(s, input({ left: 0.65 }), 4);
      const h = s.heading;
      run(s, input({ left: 0.65 }), 2);
      return (s.heading - h) / 2;
    };
    expect(rate(SPORT_CANOPY)).toBeGreaterThan(1.3 * rate(PARAGLIDER));
  });
});
