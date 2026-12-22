import { writeFileSync } from 'node:fs';

import { Vector3 } from 'three/webgpu';
import { describe, it } from 'vitest';

import { sprayRate, trailWidth } from '../fx/intensity';
import { SKI, type SkiIntent, type SkiState, type SkiTerrain, stepSki } from './ski-physics';
import { SKI_PRESETS, type SkiHandling, skiHandling } from './ski-setup';
import { carveIntent, keyTurnRate, STEER, type SteeringMode } from './ski-steering';

// Steering measurements (issue #26): not a test. `MEASURE=<out.json> pnpm vitest run
// src/controls/steering-measure.test.ts` drives the physics with the same steering the game
// uses (ski-controls.ts) and writes the numbers. Arcade is the steering from before carving.
const OUT = process.env.MEASURE;

const idle: SkiIntent = { tuck: false, push: false, brake: false, jump: false };
const DT = 1 / 60;
const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));

interface Sim {
  state: SkiState;
  look: number;
  terrain: SkiTerrain;
  ski: SkiHandling;
  mode: SteeringMode;
}

function start(terrain: SkiTerrain, ski: SkiHandling, mode: SteeringMode, yaw: number, v: number) {
  const state: SkiState = {
    position: new Vector3(0, terrain.height(0, 0), 0),
    velocity: new Vector3(-Math.sin(yaw) * v, 0, -Math.cos(yaw) * v),
    yaw,
    airborne: false,
  };
  return { state, look: yaw, terrain, ski, mode } satisfies Sim;
}

/** One frame of ski-controls' steering (no S, no touch hockey), then the physics. */
function frame(s: Sim, turn: number, extra: Partial<SkiIntent> = {}) {
  const { state, ski } = s;
  const along = state.velocity.length();
  if (s.mode === 'arcade') {
    s.look += turn * STEER.turnRate * ski.turnRate * DT;
    state.yaw = s.look;
    stepSki(state, { ...idle, ...extra }, DT, s.terrain, ski);
  } else {
    s.look += turn * keyTurnRate('carve', along, ski) * DT;
    const carve = carveIntent(wrap(s.look - state.yaw), along, ski);
    stepSki(state, { ...idle, ...extra, carve }, DT, s.terrain, ski);
  }
}

const heading = (v: Vector3) => Math.atan2(-v.x, -v.z);
const slip = (s: SkiState) => s.velocity.x * Math.cos(s.yaw) - s.velocity.z * Math.sin(s.yaw);

/** Hold A on a flat groomed plane from `v` m/s until the path has turned 90°. */
function turn90(ski: SkiHandling, mode: SteeringMode, v: number) {
  const flat: SkiTerrain = { height: () => 2000 };
  const s = start(flat, ski, mode, 0, v);
  const h0 = heading(s.state.velocity);
  let turned = 0;
  let prev = h0;
  let t = 0;
  let dist = 0;
  let slipSum = 0;
  let slipMax = 0;
  let angleSum = 0;
  let spray = 0;
  let width = 0;
  while (turned < Math.PI / 2 && t < 15) {
    const p0 = s.state.position.clone();
    const v0 = s.state.velocity.clone();
    frame(s, 1);
    t += DT;
    dist += s.state.position.distanceTo(p0);
    const hdg = heading(s.state.velocity);
    turned += wrap(hdg - prev);
    prev = hdg;
    const sp = s.state.velocity.length();
    const sl = Math.abs(slip(s.state));
    slipSum += sl;
    slipMax = Math.max(slipMax, sl);
    angleSum += Math.asin(Math.min(1, sl / Math.max(sp, 1e-6)));
    const lateral = v0.sub(s.state.velocity).length() / DT; // rough
    const contact = {
      speed: sp,
      sideslip: sl,
      edge: Math.atan2(Math.min(lateral, 1.3 * SKI.gravity), SKI.gravity),
      onSnow: true,
      groomed: true,
    };
    spray += sprayRate(contact) * DT;
    width += trailWidth(contact);
  }
  const n = Math.round(t / DT);
  // The same time in a straight line, for the loss the turn itself costs.
  const straight = start(flat, ski, mode, 0, v);
  for (let i = 0; i < n; i++) frame(straight, 0);
  const vEnd = s.state.velocity.length();
  return {
    time: +t.toFixed(2),
    radius: +(dist / Math.max(turned, 1e-6)).toFixed(1),
    slipMean: +(slipSum / n).toFixed(2),
    slipMax: +slipMax.toFixed(2),
    slipAngle: +(((angleSum / n) * 180) / Math.PI).toFixed(1),
    lossPct: +((100 * (v - vEnd)) / v).toFixed(1),
    turnLossPct: +((100 * (straight.state.velocity.length() - vEnd)) / v).toFixed(1),
    spray: Math.round(spray),
    trail: +(width / n).toFixed(2),
  };
}

/**
 * Linked A/D turns down a groomed 17° slope (Loze) from 12 m/s straight down the fall line:
 * D for half a beat, then A and D for a beat each (the report's 0.9 s), for 12 s.
 */
function linked(ski: SkiHandling, mode: SteeringMode, beat = 0.9) {
  const grade = Math.tan((17 * Math.PI) / 180);
  const slope: SkiTerrain = { height: (_x, z) => 2000 - z * grade };
  const s = start(slope, ski, mode, Math.PI, 12); // fall line is +z (yaw π)
  let t = 0;
  let slipSum = 0;
  let slipMax = 0;
  let speedSum = 0;
  let n = 0;
  const z0 = s.state.position.z;
  while (t < 12) {
    const phase = Math.floor((t + beat / 2) / beat) % 2;
    frame(s, phase === 0 ? -1 : 1);
    t += DT;
    n++;
    const sl = Math.abs(slip(s.state));
    slipSum += sl;
    slipMax = Math.max(slipMax, sl);
    speedSum += s.state.velocity.length();
  }
  return {
    slipMean: +(slipSum / n).toFixed(2),
    slipMax: +slipMax.toFixed(2),
    speedMean: +(speedSum / n).toFixed(1),
    speedEnd: +s.state.velocity.length().toFixed(1),
    downhill: +(s.state.position.z - z0).toFixed(0),
  };
}

/** Carving: the view flicked `deg` to the left at `v` m/s on the flat (the mouse). */
function flick(ski: SkiHandling, deg: number, v: number) {
  const flat: SkiTerrain = { height: () => 2000 };
  const s = start(flat, ski, 'carve', 0, v);
  s.look += (deg * Math.PI) / 180;
  let slipMax = 0;
  let slipSum = 0;
  let t = 0;
  for (; t < 1.5; t += DT) {
    frame(s, 0);
    const sl = Math.abs(slip(s.state));
    slipMax = Math.max(slipMax, sl);
    slipSum += sl;
  }
  const straight = start(flat, ski, 'carve', 0, v);
  for (let i = 0; i < 90; i++) frame(straight, 0);
  return {
    slipMax: +slipMax.toFixed(2),
    slipMean: +(slipSum / 90).toFixed(2),
    turned: +((heading(s.state.velocity) * 180) / Math.PI).toFixed(0),
    turnLossPct: +(
      (100 * (straight.state.velocity.length() - s.state.velocity.length())) /
      v
    ).toFixed(1),
  };
}

describe.skipIf(!OUT)('steering measurements', () => {
  it('measures', () => {
    const presets = ['all-mountain', 'slalom', 'gs', 'freeride'] as const;
    const rows: Record<string, unknown>[] = [];
    for (const id of presets) {
      const ski = skiHandling(SKI_PRESETS[id].setup);
      for (const mode of ['arcade', 'carve'] as const) {
        for (const v of [8, 12, 18]) rows.push({ preset: id, mode, v, ...turn90(ski, mode, v) });
        rows.push({ preset: id, mode, v: 'linked', ...linked(ski, mode) });
      }
    }
    const ski = skiHandling(SKI_PRESETS['all-mountain'].setup);
    for (const deg of [15, 40, 80])
      for (const v of [8, 12, 18])
        rows.push({ preset: 'all-mountain', mode: 'carve', flick: deg, v, ...flick(ski, deg, v) });
    writeFileSync(OUT!, JSON.stringify(rows, null, 1));
    console.table(rows);
  });
});
