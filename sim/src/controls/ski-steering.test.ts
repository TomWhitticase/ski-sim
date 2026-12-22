import { Vector3 } from 'three/webgpu';
import { describe, expect, it } from 'vitest';

import {
  carveAccel,
  carveCurvature,
  maxCarve,
  SKI,
  type SkiIntent,
  type SkiState,
  type SkiTerrain,
  stepSki,
} from './ski-physics';
import { DEFAULT_HANDLING, SKI_PRESETS, type SkiHandling, skiHandling } from './ski-setup';
import {
  carveIntent,
  keyTurnRate,
  loadSteering,
  saveSteering,
  STEER,
  STEERING_KEY,
  type SteeringMode,
} from './ski-steering';

const RAD = Math.PI / 180;
const DT = 1 / 60;
const idle: SkiIntent = { tuck: false, push: false, brake: false, jump: false };
const flat: SkiTerrain = { height: () => 2000 };
const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));
const preset = (id: keyof typeof SKI_PRESETS) => skiHandling(SKI_PRESETS[id].setup);

/** Plane falling away to the south (+z) at `degrees`; yaw π points down it. */
function slope(degrees: number): SkiTerrain {
  const grade = Math.tan(degrees * RAD);
  return { height: (_x, z) => 2000 - z * grade };
}

/** Moving at `speed` along `yaw` (Look.yaw: 0 north, + left), skis along it. */
function skier(terrain: SkiTerrain, yaw: number, speed: number, edge = 0): SkiState {
  const state: SkiState = {
    position: new Vector3(0, terrain.height(0, 0), 0),
    velocity: new Vector3(-Math.sin(yaw) * speed, 0, -Math.cos(yaw) * speed),
    yaw,
    airborne: false,
    edge,
  };
  // Into the slope's plane.
  stepSki(state, { ...idle, carve: { edge, pivot: 0 } }, 1e-4, terrain);
  return state;
}

const heading = (v: Vector3) => Math.atan2(-v.x, -v.z);
/** Sliding sideways relative to the skis (m/s). */
const slip = (s: SkiState) => s.velocity.x * Math.cos(s.yaw) - s.velocity.z * Math.sin(s.yaw);

/** Hold an edge for `seconds`; the path's mean radius, worst slip, and the speed left. */
function holdEdge(state: SkiState, edge: number, seconds: number, ski = DEFAULT_HANDLING) {
  let dist = 0;
  let turned = 0;
  let worst = 0;
  for (let t = 0; t < seconds; t += DT) {
    const p = state.position.clone();
    const h = heading(state.velocity);
    stepSki(state, { ...idle, carve: { edge, pivot: 0 } }, DT, flat, ski);
    dist += state.position.distanceTo(p);
    turned += wrap(heading(state.velocity) - h);
    worst = Math.max(worst, Math.abs(slip(state)));
  }
  return { radius: dist / Math.abs(turned), worst, speed: state.velocity.length(), turned };
}

/** Coast straight for `seconds` (the loss a turn is compared with). */
function straight(speed: number, seconds: number, ski = DEFAULT_HANDLING) {
  const state = skier(flat, 0, speed);
  for (let t = 0; t < seconds; t += DT) stepSki(state, idle, DT, flat, ski);
  return state.velocity.length();
}

/** The game's steering (ski-controls), one frame: A/D `turn`, then the physics. */
function steer(
  state: SkiState,
  look: { yaw: number },
  turn: number,
  terrain: SkiTerrain,
  ski: SkiHandling = DEFAULT_HANDLING,
  mode: SteeringMode = 'carve',
) {
  const speed = state.velocity.length();
  look.yaw += turn * keyTurnRate(mode, speed, ski) * DT;
  if (mode === 'arcade') {
    state.yaw = look.yaw;
    stepSki(state, idle, DT, terrain, ski);
  } else {
    const carve = carveIntent(wrap(look.yaw - state.yaw), speed, ski);
    stepSki(state, { ...idle, carve }, DT, terrain, ski);
  }
}

describe('carving physics', () => {
  it('carves an arc of sidecut · cos(edge) with almost no slip', () => {
    for (const [id, deg] of [
      ['all-mountain', 40],
      ['slalom', 50],
      ['gs', 30],
    ] as const) {
      const ski = preset(id);
      const sidecut = SKI_PRESETS[id].setup.radius;
      const edge = deg * RAD;
      const r = holdEdge(skier(flat, 0, 10, edge), edge, 1, ski);
      expect(r.radius, id).toBeCloseTo(sidecut * Math.cos(edge), 0);
      expect(r.worst, id).toBeLessThan(0.05); // slip angle well under 1°
    }
    // A 15 m ski at 50° carves ~10 m (the report's example).
    const ski = { ...DEFAULT_HANDLING, sidecutRadius: 15 };
    const r = holdEdge(skier(flat, 0, 9, 50 * RAD), 50 * RAD, 1, ski);
    expect(r.radius).toBeGreaterThan(9.4);
    expect(r.radius).toBeLessThan(9.9);
  });

  it('a gentle edge carves a long arc; the curvature ramps in below edgeEngage', () => {
    const r10 = holdEdge(skier(flat, 0, 12, 10 * RAD), 10 * RAD, 1);
    const r30 = holdEdge(skier(flat, 0, 12, 30 * RAD), 30 * RAD, 1);
    expect(r10.radius).toBeGreaterThan(2 * r30.radius);
    expect(Math.abs(carveCurvature(0, DEFAULT_HANDLING, 10))).toBe(0);
  });

  it('a clean carve keeps its speed; the same turn skidded scrubs it', () => {
    const edge = 40 * RAD;
    const carved = holdEdge(skier(flat, 0, 12, edge), edge, 1);
    expect(carved.speed).toBeCloseTo(straight(12, 1), 2);
    // Same skis, swung round by pivoting with no edge (a skidded turn): far slower.
    const s = skier(flat, 0, 12);
    for (let t = 0; t < 1; t += DT)
      stepSki(s, { ...idle, carve: { edge: 0, pivot: 1.2 } }, DT, flat);
    expect(Math.abs(heading(s.velocity))).toBeGreaterThan(0.5); // it did turn
    expect(s.velocity.length()).toBeLessThan(carved.speed - 1.5);
  });

  it('asking more than the edge holds at speed breaks loose into a skid', () => {
    const edge = SKI.maxEdge; // an 8.5 m arc at 20 m/s would need ~4.8 g
    const r = holdEdge(skier(flat, 0, 20, edge), edge, 0.6);
    expect(r.worst).toBeGreaterThan(3); // sliding sideways
    expect(r.speed).toBeLessThan(straight(20, 0.6) - 1); // and scrubbing speed
    // The skis come round on their arc faster than the path can follow.
    expect(r.radius).toBeGreaterThan(17 * Math.cos(SKI.maxEdge) + 1);
  });

  it('builds the edge over time instead of snapping onto it', () => {
    const s = skier(flat, 0, 10);
    const want = 50 * RAD;
    for (let t = 0; t < 0.1; t += DT)
      stepSki(s, { ...idle, carve: { edge: want, pivot: 0 } }, DT, flat);
    expect(s.edge!).toBeGreaterThan(0.1);
    expect(s.edge!).toBeLessThan(0.35);
    for (let t = 0; t < 0.4; t += DT)
      stepSki(s, { ...idle, carve: { edge: want, pivot: 0 } }, DT, flat);
    expect(s.edge!).toBeCloseTo(want, 5);
    // Narrow skis roll edge to edge quicker.
    const narrow = skier(flat, 0, 10);
    const quick = { ...DEFAULT_HANDLING, edgeRate: 1.3 };
    stepSki(narrow, { ...idle, carve: { edge: want, pivot: 0 } }, 0.1, flat, quick);
    const wide = skier(flat, 0, 10);
    stepSki(wide, { ...idle, carve: { edge: want, pivot: 0 } }, 0.1, flat);
    expect(narrow.edge!).toBeGreaterThan(wide.edge!);
  });

  it('holds a traverse on its edges instead of slipping down the hill', () => {
    const t = slope(25);
    const s = skier(t, Math.PI / 2, 10); // across the slope
    let worst = 0;
    for (let i = 0; i < 120; i++) {
      stepSki(s, { ...idle, carve: { edge: 0, pivot: 0 } }, DT, t);
      worst = Math.max(worst, Math.abs(slip(s)));
    }
    expect(worst).toBeLessThan(0.3);
  });

  it('hockey stop: skis swung across the path still stop you', () => {
    const t = slope(15);
    const s = skier(t, Math.PI, 15);
    s.yaw = Math.PI / 2; // skis across the fall line (S + A swings them there)
    for (let i = 0; i < 4 * 60; i++)
      stepSki(s, { ...idle, brake: true, carve: { edge: 0, pivot: 0 } }, DT, t);
    expect(s.velocity.length()).toBeLessThan(1);
    // Without the brake too: from 54 km/h, down to a crawl within 2 s.
    const h = skier(t, Math.PI, 15);
    h.yaw = Math.PI / 2;
    for (let i = 0; i < 2 * 60; i++) stepSki(h, { ...idle, carve: { edge: 0, pivot: 0 } }, DT, t);
    expect(h.velocity.length()).toBeLessThan(4);
  });

  it('skating and climbing are unchanged by carving steering', () => {
    const pushes = (carve?: SkiIntent['carve']) => {
      const s = skier(flat, 0, 0);
      for (let i = 0; i < 300; i++) stepSki(s, { ...idle, push: true, carve }, DT, flat);
      return s.velocity.length();
    };
    expect(pushes({ edge: 0, pivot: 0 })).toBeCloseTo(pushes(), 5);
    const climb = (carve?: SkiIntent['carve']) => {
      const t = slope(30);
      const s = skier(t, 0, 0); // facing uphill
      for (let i = 0; i < 300; i++) stepSki(s, { ...idle, push: true, carve }, DT, t);
      return { z: s.position.z, climbing: s.climbing };
    };
    expect(climb({ edge: 0, pivot: 0 })).toEqual(climb());
    expect(climb().climbing).toBe(true);
  });

  it('an airborne skier has no edge', () => {
    const s = skier(flat, 0, 10, 0.5);
    stepSki(s, { ...idle, jump: true, carve: { edge: 0.5, pivot: 0 } }, DT, flat);
    stepSki(s, { ...idle, carve: { edge: 0.5, pivot: 0 } }, DT, flat);
    expect(s.airborne).toBe(true);
    expect(s.edge).toBe(0);
  });
});

describe('carving steering', () => {
  it('holding A carves cleanly at speed (slip angle under 5°) and keeps the speed', () => {
    for (const v of [8, 12, 18]) {
      const s = skier(flat, 0, v);
      const look = { yaw: 0 };
      let worst = 0;
      let t = 0;
      while (heading(s.velocity) < Math.PI / 2 && t < 6) {
        steer(s, look, 1, flat);
        t += DT;
        worst = Math.max(worst, Math.abs(slip(s)) / s.velocity.length());
      }
      expect(Math.asin(worst), `${v} m/s`).toBeLessThan(5 * RAD);
      expect(s.velocity.length(), `${v} m/s`).toBeGreaterThan(straight(v, t) - 0.1);
    }
  });

  it("arcade's A/D at the same speeds skid (what carving replaces)", () => {
    const s = skier(flat, 0, 12);
    const look = { yaw: 0 };
    let worst = 0;
    for (let i = 0; i < 60; i++) {
      steer(s, look, 1, flat, DEFAULT_HANDLING, 'arcade');
      worst = Math.max(worst, Math.abs(slip(s)));
    }
    expect(worst).toBeGreaterThan(4);
  });

  it('a quick flick of the view skids round; a slow sweep carves', () => {
    const run = (sweep: number) => {
      const s = skier(flat, 0, 15);
      const look = { yaw: 0 };
      let worst = 0;
      for (let t = 0; t < 2.5; t += DT) {
        look.yaw = Math.min(80 * RAD, look.yaw + (80 * RAD * DT) / sweep);
        steer(s, look, 0, flat);
        worst = Math.max(worst, Math.abs(slip(s)));
      }
      return { worst, speed: s.velocity.length(), turned: heading(s.velocity) };
    };
    const flick = run(DT);
    const sweep = run(1.5);
    expect(flick.turned).toBeGreaterThan(70 * RAD);
    expect(sweep.turned).toBeGreaterThan(70 * RAD);
    expect(flick.worst).toBeGreaterThan(3);
    expect(sweep.worst).toBeLessThan(0.5);
    expect(flick.speed).toBeLessThan(sweep.speed - 0.5);
  });

  it('linked turns down a slope stay carved', () => {
    const t = slope(17);
    const s = skier(t, Math.PI, 10);
    const look = { yaw: Math.PI };
    let worst = 0;
    for (let i = 0; i < 6 * 60; i++) {
      steer(s, look, Math.floor(i / 72) % 2 ? 1 : -1, t); // 1.2 s a side
      worst = Math.max(worst, Math.asin(Math.min(1, Math.abs(slip(s)) / s.velocity.length())));
    }
    expect(worst).toBeLessThan(5 * RAD);
  });

  it('A/D turn as fast as a clean carve at speed, and steer on the spot at a standstill', () => {
    const ski = DEFAULT_HANDLING;
    expect(keyTurnRate('carve', 0, ski)).toBeCloseTo(STEER.turnRate, 5);
    expect(keyTurnRate('arcade', 15, ski)).toBeCloseTo(STEER.turnRate, 5);
    for (const v of [12, 18]) {
      expect(keyTurnRate('carve', v, ski)).toBeCloseTo(
        STEER.keyCarve * v * maxCarve(ski, true, v).curvature,
        5,
      );
    }
    // Standing still, looking round pivots the skis round after you.
    const turn = carveIntent(1, 0, ski);
    expect(turn.edge).toBe(0);
    expect(turn.pivot).toBeCloseTo(STEER.pivotMax, 5);
  });

  it('a slalom ski carves tighter at low speed than a GS ski; the GS ski holds more at speed', () => {
    const tightest = (id: keyof typeof SKI_PRESETS, v: number) =>
      1 / maxCarve(preset(id), true, v).curvature;
    expect(tightest('slalom', 8)).toBeLessThan(0.6 * tightest('gs', 8));
    expect(tightest('gs', 18)).toBeLessThan(tightest('all-mountain', 18));
    expect(tightest('park', 18)).toBeGreaterThan(1.3 * tightest('all-mountain', 18));
    // Soft snow holds less than hard snow on a narrow race ski.
    expect(carveAccel(preset('slalom'), false, 12)).toBeLessThan(
      carveAccel(preset('slalom'), true, 12),
    );
  });

  it('is saved, carving by default', () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    };
    expect(loadSteering(storage)).toBe('carve');
    saveSteering(storage, 'arcade');
    expect(store.get(STEERING_KEY)).toBe('arcade');
    expect(loadSteering(storage)).toBe('arcade');
  });
});
