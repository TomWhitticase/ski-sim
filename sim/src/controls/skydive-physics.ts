import { Vector3 } from 'three/webgpu';

import { airDensity, RHO0 } from './aircraft-types';
import {
  createWingState,
  deployWing,
  NO_INPUT,
  stepWing,
  symmetricControl,
  type WingInput,
  type WingState,
} from './wing-physics';
import { SPORT_CANOPY, type WingType } from './wing-types';

/**
 * A skydiver in freefall as a point mass whose body position sets the drag, then under the
 * canopy, which is the shared ram-air wing (`wing-physics.ts`, `SPORT_CANOPY`): the pull
 * deploys it (pilot chute, bag, line stretch, the slider coming down, ~3 s and a 3–4 g
 * shock) and from then on it's flown like the paraglider. Freefall, real numbers:
 * - belly to earth: terminal ~195 km/h at sea level (faster in thin air: drag goes with
 *   density); head down ~290 km/h; flaring (S, arms and legs spread) ~170 km/h
 * - tracking (W): arms back, legs straight; the body flies like a poor wing, gliding
 *   about 1:1 (as fast forward as down), at ~210 km/h overall
 * - A/D turn on the spot (~100°/s, building over ~0.3 s), the body banking into it; the
 *   wind carries you with it
 * Forgiving: an AAD-style automatic opening at 300 m above the ground if you haven't.
 * World axes: x east, y up, z south; `heading` in Look terms (0 north, + left).
 */
export const SKYDIVE = {
  gravity: 9.81,
  /** Terminal speeds at sea level (m/s): belly, head down, flared. */
  bellySpeed: 195 / 3.6,
  headDownSpeed: 290 / 3.6,
  flareSpeed: 170 / 3.6,
  /** Tracking: total speed (m/s) and glide (forward over down). */
  trackSpeed: 210 / 3.6,
  trackGlide: 1,
  turnRate: 1.75,
  /** How fast a turn builds (1/s), and the body's bank into it at full rate (rad). */
  turnBuild: 3.5,
  turnBank: 0.35,
  /** How fast the body changes position (1/s). */
  postureRate: 2.5,
  /** Automatic opening height above the ground (m). */
  aadHeight: 300,
  maxStep: 1 / 120,
};

export interface SkydiveInput {
  /** -1..1: + turns left (A). */
  turn: number;
  /** W: track. */
  track: boolean;
  /** S: flare (spread out and slow). */
  flare: boolean;
  /** -1..1: head down (+) or back to belly; held. */
  headDown: number;
  /** Under the canopy: brakes, front risers, weight shift (else from `turn` and `flare`). */
  wing?: WingInput;
}

export interface SkydiveState {
  position: Vector3;
  velocity: Vector3;
  heading: number;
  /** Turn rate (rad/s) and the body's roll into it (rad, + left). */
  turnRate: number;
  roll: number;
  /** Body position blends, 0..1: head down, tracking, flared (under canopy: the brakes). */
  headDown: number;
  track: number;
  flare: number;
  /** The canopy (the shared wing), null in freefall. */
  canopy: WingState | null;
  /** The opening was automatic. */
  aad: boolean;
  /** Set in the step it touched the ground: how fast down (m/s), and whether that's a crash. */
  landed: { sink: number; crash: boolean } | null;
  /** Load this step (g): the opening shock. */
  g: number;
}

export function createSkydiveState(): SkydiveState {
  return {
    position: new Vector3(),
    velocity: new Vector3(),
    heading: 0,
    turnRate: 0,
    roll: 0,
    headDown: 0,
    track: 0,
    flare: 0,
    canopy: null,
    aad: false,
    landed: null,
    g: 0,
  };
}

/** How open the canopy is, 0..1 (0 in freefall and until line stretch). */
export function inflation(s: SkydiveState): number {
  const c = s.canopy;
  if (!c) return 0;
  return c.phase === 'opening' ? c.inflation : 1;
}

/** Drag constant (1/m, at sea level) for a terminal speed: g / v². */
const k = (terminal: number) => SKYDIVE.gravity / (terminal * terminal);

const AIR = new Vector3();
const FORWARD = new Vector3();
const LIFT = new Vector3();
const STILL = new Vector3();

/** Pull: start opening the canopy (nothing if it's already out). */
export function openCanopy(
  s: SkydiveState,
  automatic = false,
  type: WingType = SPORT_CANOPY,
): void {
  if (s.canopy) return;
  const wing = createWingState(type);
  deployWing(wing, s.position, s.velocity, s.heading);
  s.canopy = wing;
  s.aad = automatic;
}

/** The canopy's controls from the freefall keys (A/D a toggle, S both). */
function wingInput(input: SkydiveInput): WingInput {
  if (input.wing) return input.wing;
  const flare = input.flare ? 1 : 0;
  return {
    ...NO_INPUT,
    left: Math.min(1, flare + Math.max(0, input.turn) * 0.65),
    right: Math.min(1, flare + Math.max(0, -input.turn) * 0.65),
  };
}

/**
 * Advance the skydiver. `groundHeight(x, z)`; `wind` the air's motion (world m/s);
 * `temperature` (°C) or null for the standard atmosphere; `lift` rising air under canopy.
 */
export function stepSkydive(
  s: SkydiveState,
  input: SkydiveInput,
  dt: number,
  groundHeight: (x: number, z: number) => number,
  wind: Vector3 = STILL,
  temperature: number | null = null,
  lift = 0,
): void {
  s.landed = null;
  let left = dt;
  while (left > 1e-6 && !s.landed) {
    const h = Math.min(left, SKYDIVE.maxStep);
    if (s.canopy) canopyStep(s, input, h, groundHeight, wind, temperature, lift);
    else freefallStep(s, input, h, groundHeight, wind, temperature);
    left -= h;
  }
}

function canopyStep(
  s: SkydiveState,
  input: SkydiveInput,
  h: number,
  groundHeight: (x: number, z: number) => number,
  wind: Vector3,
  temperature: number | null,
  lift: number,
): void {
  const c = s.canopy!;
  stepWing(c, wingInput(input), h, { ground: groundHeight, wind, temperature, lift });
  s.position.copy(c.position);
  s.velocity.copy(c.velocity);
  s.heading = c.heading;
  s.g = c.g;
  s.flare = Math.max(0, symmetricControl(c));
  // The body comes upright under the canopy.
  const settle = Math.min(1, 3 * h);
  s.headDown *= 1 - settle;
  s.track *= 1 - settle;
  s.roll *= 1 - settle;
  s.turnRate = 0;
  if (c.landed) s.landed = { sink: c.landed.sink, crash: c.landed.crash };
}

function freefallStep(
  s: SkydiveState,
  input: SkydiveInput,
  h: number,
  groundHeight: (x: number, z: number) => number,
  wind: Vector3,
  temperature: number | null,
): void {
  const p = s.position;
  const v = s.velocity;
  const g = SKYDIVE.gravity;
  const sigma = airDensity(p.y, temperature) / RHO0;
  const before = v.clone();
  if (p.y - groundHeight(p.x, p.z) < SKYDIVE.aadHeight) {
    openCanopy(s, true);
    return;
  }
  FORWARD.set(-Math.sin(s.heading), 0, -Math.cos(s.heading));
  AIR.copy(v).sub(wind);
  // Body position follows the input.
  const rate = Math.min(1, SKYDIVE.postureRate * h);
  s.headDown += ((input.headDown > 0 ? 1 : 0) - s.headDown) * rate;
  s.track += ((input.track ? 1 : 0) - s.track) * rate;
  s.flare += ((input.flare ? 1 : 0) - s.flare) * rate;
  // Turns build and stop over a moment (the body's inertia), banking into them.
  const turnTarget = input.turn * SKYDIVE.turnRate * (1 - 0.6 * s.headDown);
  s.turnRate += (turnTarget - s.turnRate) * Math.min(1, SKYDIVE.turnBuild * h);
  s.heading += s.turnRate * h;
  const rollTarget = (s.turnRate / SKYDIVE.turnRate) * SKYDIVE.turnBank * (1 - s.headDown);
  s.roll += (rollTarget - s.roll) * Math.min(1, 4 * h);
  // Drag from the blend of positions; tracking adds lift forward.
  const belly = k(SKYDIVE.bellySpeed);
  const terminalTrack = k(SKYDIVE.trackSpeed) / Math.SQRT2;
  let drag = belly;
  drag += (k(SKYDIVE.flareSpeed) - belly) * s.flare * (1 - s.headDown);
  drag += (terminalTrack - drag) * s.track * (1 - s.headDown);
  drag += (k(SKYDIVE.headDownSpeed) - drag) * s.headDown;
  const speed = AIR.length();
  v.addScaledVector(AIR, -drag * sigma * speed * h);
  // Lift square to the airflow, in the vertical plane of the heading: up and forward.
  if (speed > 1 && s.track > 0.01) {
    const dir = AIR.clone().divideScalar(speed);
    LIFT.copy(FORWARD).addScaledVector(dir, -FORWARD.dot(dir)).normalize();
    // Up-forward side of the airflow (the body's belly faces down).
    if (LIFT.y < 0) LIFT.negate();
    const lift = drag * SKYDIVE.trackGlide * s.track * (1 - s.headDown);
    v.addScaledVector(LIFT, lift * sigma * speed * speed * h);
  }
  v.y -= g * h;
  s.g =
    before
      .sub(v)
      .add(new Vector3(0, -g * h, 0))
      .length() /
    h /
    g;
  p.addScaledVector(v, h);
  const ground = groundHeight(p.x, p.z);
  if (p.y <= ground) {
    // No canopy: always a crash.
    s.landed = { sink: Math.max(0, -v.y), crash: true };
    p.y = ground;
  }
}
