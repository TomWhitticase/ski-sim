/**
 * Rising and sinking air for wings, from the terrain and the sun. Pure.
 *
 * - **Ridge lift**: wind blowing against a slope is pushed up it. The air's vertical speed is
 *   the wind's component up the slope (wind · ∇ground), taken over the ridge's scale (the
 *   gradient averaged over 40 m and 160 m, a little upwind, where the air starts to rise),
 *   fading with height above the ground over `RIDGE.depth`. The lee side sinks (weaker:
 *   the rotor's average). Real ground, real wind (the weather's gusting wind).
 * - **Thermals** (synthetic: no data, so recorded as such in CLAUDE.md): one candidate per
 *   `THERMAL.cell` square, placed and timed by a hash of the cell, triggered where the slope
 *   faces the sun (its insolation, `n · sun`), as strong as the sunshine (daylight and clear
 *   sky) allows, cycling on and off over ~10 minutes. A Gaussian core with a ring of sink,
 *   widening with height, leaning downwind, topping out at `THERMAL.top` above its source.
 */
import { Vector3 } from 'three/webgpu';

export interface AirContext {
  /** Horizontal wind (world m/s: x east, z south). */
  wind: Vector3;
  ground: (x: number, z: number) => number;
  /** Direction to the sun (world, unit), or null with the sun down. */
  sun: Vector3 | null;
  /** 0..1: how sunny it is (daylight × clear sky). Thermals scale with it. */
  sunshine: number;
  /** Seconds (any clock that runs with the sim: thermals cycle on it). */
  time: number;
}

export const RIDGE = {
  /** Height above the ground over which ridge lift fades by 1/e (m). */
  depth: 170,
  /** The lee side's sink as a share of the windward lift. */
  lee: 0.5,
  /** Cap (m/s). */
  max: 5,
};

export const THERMAL = {
  /** One candidate thermal per square this size (m). */
  cell: 650,
  /** Core strength in full sun on a slope square to it (m/s). Winter alpine: modest. */
  strength: 2.6,
  /** Core radius at the ground, and how it widens with height (m, m per m). */
  radius: 45,
  spread: 0.08,
  /** Tops out this high above its source (m). */
  top: 1300,
  /** On for this long, then off (s), each cell its own phase. */
  life: 420,
  rest: 240,
  /** Climb rate the column leans downwind at (m/s). */
  lean: 2,
};

const fract = (v: number) => v - Math.floor(v);
/** Deterministic 0..1 from two integers and a salt. */
export function hash2(i: number, j: number, salt = 0): number {
  return fract(Math.sin(i * 127.1 + j * 311.7 + salt * 74.7) * 43758.5453);
}

/** Ground gradient (dh/dx, dh/dz) over ±d (m). */
function gradient(ground: AirContext['ground'], x: number, z: number, d: number) {
  return {
    x: (ground(x + d, z) - ground(x - d, z)) / (2 * d),
    z: (ground(x, z + d) - ground(x, z - d)) / (2 * d),
  };
}

/** Vertical air speed from wind against the terrain (m/s, + up). */
export function ridgeLift(x: number, y: number, z: number, ctx: AirContext): number {
  const w = ctx.wind;
  const speed = Math.hypot(w.x, w.z);
  if (speed < 0.3) return 0;
  const agl = Math.max(0, y - ctx.ground(x, z));
  // A little upwind: the air starts rising before it reaches the slope under you.
  const ahead = Math.min(120, 20 + 0.4 * agl) / speed;
  const sx = x - w.x * ahead;
  const sz = z - w.z * ahead;
  const fine = gradient(ctx.ground, sx, sz, 40);
  const broad = gradient(ctx.ground, sx, sz, 160);
  const gx = 0.5 * (fine.x + broad.x);
  const gz = 0.5 * (fine.z + broad.z);
  // Moving with the wind over rising ground, the air rises at wind · gradient.
  let up = w.x * gx + w.z * gz;
  if (up < 0) up *= RIDGE.lee;
  up *= Math.exp(-agl / RIDGE.depth);
  return Math.max(-RIDGE.max, Math.min(RIDGE.max, up));
}

/** One thermal: where it rises from, how strong it is now (m/s), and its source height. */
export interface Thermal {
  x: number;
  z: number;
  base: number;
  strength: number;
}

/** The thermal of cell (i, j) now, or null when it's off or the sun isn't on its slope. */
export function thermalOf(i: number, j: number, ctx: AirContext): Thermal | null {
  const sun = ctx.sun;
  if (!sun || sun.y <= 0.05 || ctx.sunshine <= 0) return null;
  const T = THERMAL;
  const period = T.life + T.rest;
  const phase = fract(ctx.time / period + hash2(i, j, 3));
  const on = phase * period;
  if (on > T.life) return null;
  // Builds over the first minute, fades over the last.
  const cycle = Math.min(1, on / 60, (T.life - on) / 60);
  const x = (i + 0.15 + 0.7 * hash2(i, j, 1)) * T.cell;
  const z = (j + 0.15 + 0.7 * hash2(i, j, 2)) * T.cell;
  const g = gradient(ctx.ground, x, z, 30);
  // Unit normal (x east, y up, z south): (-dh/dx, 1, -dh/dz) normalised.
  const n = 1 / Math.sqrt(g.x * g.x + g.z * g.z + 1);
  const insolation = Math.max(0, (-g.x * sun.x + sun.y - g.z * sun.z) * n);
  const strength = T.strength * ctx.sunshine * insolation * cycle * (0.55 + 0.9 * hash2(i, j, 4));
  if (strength < 0.2) return null;
  return { x, z, base: ctx.ground(x, z), strength };
}

/** Vertical air speed in thermals (m/s, + up; the sink round each is negative). */
export function thermalLift(x: number, y: number, z: number, ctx: AirContext): number {
  if (!ctx.sun || ctx.sunshine <= 0) return 0;
  const T = THERMAL;
  const ci = Math.floor(x / T.cell);
  const cj = Math.floor(z / T.cell);
  let up = 0;
  for (let i = ci - 1; i <= ci + 1; i++) {
    for (let j = cj - 1; j <= cj + 1; j++) {
      const t = thermalOf(i, j, ctx);
      if (!t) continue;
      const h = y - t.base;
      if (h < 0 || h > T.top) continue;
      // The column leans downwind as it rises.
      const lean = h / T.lean;
      const dx = x - (t.x + ctx.wind.x * lean);
      const dz = z - (t.z + ctx.wind.z * lean);
      const r = Math.sqrt(dx * dx + dz * dz);
      const radius = T.radius + T.spread * h;
      if (r > 3.5 * radius) continue;
      // Weak near the ground (still gathering), fading out at the top.
      const height = Math.min(1, h / 60) * Math.min(1, (T.top - h) / 250);
      const core = Math.exp(-((r / radius) ** 2));
      const ring = 0.3 * Math.exp(-(((r - 2 * radius) / radius) ** 2));
      up += t.strength * height * (core - ring);
    }
  }
  return up;
}

/** All the vertical air at a point (m/s, + up). */
export function verticalAir(x: number, y: number, z: number, ctx: AirContext): number {
  return ridgeLift(x, y, z, ctx) + thermalLift(x, y, z, ctx);
}
