import { Vector3 } from 'three/webgpu';

import { airDensity } from './aircraft-types';
import {
  polarCoefficients,
  stalledCoefficients,
  stallSpeed,
  RHO0,
  type WingType,
} from './wing-types';

/**
 * One flight model for every ram-air wing (the paraglider and the skydiving canopy): a
 * pilot hanging under a wing, from the published polar of each (`wing-types.ts`). Pure.
 *
 * - **Aerodynamics**: lift and drag from coefficients worked out of the polar at the brake
 *   or bar setting (`control`: -1 full bar … 0 trim … 1 full brakes), on the projected area,
 *   at the air's density, through the air: the weather's wind, and rising or sinking air
 *   (`WingEnv.lift`: ridge lift and thermals, `wing-air.ts`). Speed, sink, zooms, dives and
 *   the flare all follow from the forces: nothing is set to a target speed.
 * - **Pendulum**: the lines point along the wing's aerodynamic force (a light wing), and the
 *   pilot swings into that line as a damped pendulum (`pendulum`), so braking swings you
 *   forward under the wing, letting off surges it ahead and a turn swings you out, with an
 *   oscillation in roll. Where the wing sits over you changes its angle of attack
 *   (`PITCH_COUPLING`): the pendulum flare and the dive after a surge.
 * - **Steering**: the hands travel at a finite rate (`hands`). One brake deeper than the
 *   other yaws the wing toward it at once (`yawLead`) and first rolls it a touch the other
 *   way (`adverse`), then banks it (second order: `frequency`, `damping`); weight shift banks
 *   it with no adverse roll. The path turns because the lift is banked.
 * - **Spiral**: a deep one-sided brake held past ~0.8 of the steady bank winds it in toward
 *   `spiral.bank` (~70°): the load factor climbs past 3 g and the sink past 10 m/s; let go
 *   and it unwinds (EN-B: no stable spiral).
 * - **Stall and spin**: both brakes past `stall.control` held for `stall.delay` stalls it
 *   (the wing falls behind, sink ~7 m/s, nearly no forward speed); a stall with one brake
 *   much deeper, or one brake deep near the stall, spins it. Hands up recovers: the wing
 *   surges ahead and dives. Warned before it happens (`stallWarning`).
 * - **Launch** (paraglider): on the snow the wing lies behind you and rises as the air
 *   flows over it (`launch`), dragging back as it comes up; once it's overhead it lifts you
 *   off when its lift carries your weight. In the air it deploys in ~1 s (`opening`).
 * - **Opening** (canopy): pilot chute, bag, line stretch, then inflation as the slider comes
 *   down, the drag area growing into the shock; then it flies.
 * - **Landing**: touching the ground faster than `hardLanding` square to it is a tumble.
 *
 * World axes: x east, y up, z south; `heading` in Look terms (0 north, + left).
 */
export type WingPhase = 'ground' | 'opening' | 'flying';

export interface WingInput {
  /** Brake hand targets, 0 (up) … 1 (fully down). */
  left: number;
  right: number;
  /** Speed bar (front risers on a canopy), 0..1. */
  bar: number;
  /** Weight shift, -1 (right) … 1 (left). */
  weightShift: number;
  /** On the ground, steering the run (-1 right … 1 left). */
  steer: number;
}

export const NO_INPUT: WingInput = { left: 0, right: 0, bar: 0, weightShift: 0, steer: 0 };

export interface WingEnv {
  ground: (x: number, z: number) => number;
  /** The air's horizontal motion (world m/s). */
  wind: Vector3;
  /** °C, or null for the standard atmosphere. */
  temperature: number | null;
  /** Vertical air speed at the wing (m/s, + up): ridge lift and thermals. */
  lift: number;
}

export interface WingState {
  type: WingType;
  phase: WingPhase;
  /** The pilot's feet. */
  position: Vector3;
  velocity: Vector3;
  /** Which way the wing faces (Look convention). */
  heading: number;
  /** Wing bank (rad, + left) and its rate. */
  bank: number;
  bankRate: number;
  /** The wing yawed off the airflow (rad, + left). */
  slip: number;
  /**
   * The lines from the pilot's carabiners to the wing, from vertical in the heading frame
   * (rad): pitch + = wing ahead of the pilot, roll + = wing to the pilot's left.
   */
  linePitch: number;
  linePitchRate: number;
  lineRoll: number;
  lineRollRate: number;
  /** Where the hands are: brakes 0..1, speed bar 0..1, weight shift -1..1. */
  left: number;
  right: number;
  bar: number;
  weightShift: number;
  /** Launching: the wing coming up from the snow behind (0) to overhead (1). */
  rise: number;
  /** Seconds since the pull (opening). */
  openTime: number;
  /** 0..1 how full the wing is (1 flying). */
  inflation: number;
  stallTime: number;
  stalled: boolean;
  /** Spinning: 1 to the left, -1 right, 0 not. */
  spin: number;
  /** 0..1 how far into a spiral dive. */
  spiral: number;
  /** Stalled or spinning, blended (0..1), for the coefficients and the wing's look. */
  stallBlend: number;
  /** Last step's: true airspeed (m/s), load factor (g), vertical air (m/s). */
  airspeed: number;
  g: number;
  lift: number;
  /** Set in the step it touched down while flying: sink square to the ground, crash, flared. */
  landed: { sink: number; crash: boolean; flared: boolean; stalled: boolean } | null;
  /** Launching, the wing never came up (too slow, too flat): give up. */
  aborted: boolean;
  /** Seconds the launch run has been stuck. */
  stuck: number;
  /** Last step's brake asymmetry (for the adverse roll), and flight-path angle (rad). */
  asym: number;
  path: number;
  pathRate: number;
  /** The control setting the wing has settled to (lagging the hands). */
  trim: number;
}

export function createWingState(type: WingType): WingState {
  return {
    type,
    phase: 'flying',
    position: new Vector3(),
    velocity: new Vector3(),
    heading: 0,
    bank: 0,
    bankRate: 0,
    slip: 0,
    linePitch: 0,
    linePitchRate: 0,
    lineRoll: 0,
    lineRollRate: 0,
    left: 0,
    right: 0,
    bar: 0,
    weightShift: 0,
    rise: 1,
    openTime: 0,
    inflation: 1,
    stallTime: 0,
    stalled: false,
    spin: 0,
    spiral: 0,
    stallBlend: 0,
    airspeed: 0,
    g: 1,
    lift: 0,
    landed: null,
    aborted: false,
    stuck: 0,
    asym: 0,
    path: NaN,
    pathRate: 0,
    trim: 0,
  };
}

const G = 9.81;
const MAX_STEP = 1 / 120;
/** Control shift per radian of the wing ahead of (or behind) the pilot. */
export const PITCH_COUPLING = 0.15;
/**
 * Pitch damping: a path curving up loses a little angle of attack (control per rad/s of
 * flight-path rate). The pendulum's stability on a real wing; without it the phugoid (the
 * slow swap of speed and height) would barely settle.
 */
/** The setting the path hold aims for lags the hands by this (s). */
const TRIM_LAG = 2.5;
export const PATH_HOLD = 2;
export const PATH_DAMPING = 0;
/** Snow under skis while launching (friction coefficient). */
const SNOW_FRICTION = 0.06;
/** A launch run slower than this for `STUCK_TIME` with the wing still down gives up. */
const STUCK_SPEED = 0.8;
const STUCK_TIME = 3;
/** On the ground, steering the run (rad/s at full). */
const GROUND_TURN = 0.7;
/** The wing lines up with the airflow (1/s). */
const WEATHERVANE = 5;
/** The slider slows the opening when the load passes this (g). */
const OPENING_LOAD = 4;

const coefficients = new WeakMap<WingType, { control: number; cl: number; cd: number }[]>();
const stalledCache = new WeakMap<WingType, { cl: number; cd: number }>();

/** The polar's straight glide path at a control setting (rad, negative: down). */
export function glidePath(type: WingType, control: number): number {
  const polar = type.polar;
  if (control <= polar[0]!.control) return -Math.atan2(polar[0]!.sink, polar[0]!.speed);
  for (let i = 1; i < polar.length; i++) {
    const b = polar[i]!;
    if (control <= b.control) {
      const a = polar[i - 1]!;
      const t = (control - a.control) / (b.control - a.control);
      return -Math.atan2(a.sink + (b.sink - a.sink) * t, a.speed + (b.speed - a.speed) * t);
    }
  }
  const last = polar[polar.length - 1]!;
  return -Math.atan2(last.sink, last.speed);
}

/** Lift and drag coefficients at a control setting (clamped to the polar's ends). */
export function wingCoefficients(type: WingType, control: number): { cl: number; cd: number } {
  let table = coefficients.get(type);
  if (!table) {
    table = polarCoefficients(type);
    coefficients.set(type, table);
  }
  if (control <= table[0]!.control) return table[0]!;
  for (let i = 1; i < table.length; i++) {
    const b = table[i]!;
    if (control <= b.control) {
      const a = table[i - 1]!;
      const t = (control - a.control) / (b.control - a.control);
      return { cl: a.cl + (b.cl - a.cl) * t, cd: a.cd + (b.cd - a.cd) * t };
    }
  }
  return table[table.length - 1]!;
}

function stalledCoefficientsOf(type: WingType) {
  let c = stalledCache.get(type);
  if (!c) {
    c = stalledCoefficients(type);
    stalledCache.set(type, c);
  }
  return c;
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const smooth = (t: number) => {
  const x = clamp(t, 0, 1);
  return x * x * (3 - 2 * x);
};
const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));

/** Symmetric control: the brakes' mean minus the bar. */
export function symmetricControl(s: WingState): number {
  return (s.left + s.right) / 2 - s.bar;
}

/** Stall speed at this density and load (m/s), for the warning. */
export function stallSpeedNow(s: WingState, density: number): number {
  return stallSpeed(s.type) * Math.sqrt((RHO0 / density) * Math.max(1, s.g));
}

/** Stalled, spinning, or deep on the brakes and about to. */
export function stallWarning(s: WingState): boolean {
  if (s.phase !== 'flying') return false;
  if (s.stalled || s.spin !== 0) return true;
  const sym = symmetricControl(s);
  return (
    sym > 0.7 &&
    (s.stallTime > 0.25 * s.type.stall.delay ||
      s.airspeed < 1.08 * stallSpeedNow(s, airDensity(s.position.y)))
  );
}

/** Glide ratio over the air (forward / down), Infinity climbing. */
export function glideRatio(s: WingState): number {
  const air = Math.hypot(s.velocity.x, s.velocity.z);
  const down = -s.velocity.y;
  return down > 0.05 ? air / down : Infinity;
}

/** Start flying in the air at `at` (feet) with `velocity`: from a pull, or a deployment. */
export function deployWing(s: WingState, at: Vector3, velocity: Vector3, heading: number): void {
  reset(s, at, velocity, heading);
  s.phase = 'opening';
  s.openTime = 0;
  s.inflation = 0;
  s.rise = 1;
  // The lines start out along the airflow (the pilot chute and bag stream behind you).
  const speed = velocity.length();
  if (speed > 1) {
    const fwd = -(Math.sin(heading) * velocity.x + Math.cos(heading) * velocity.z) / speed;
    s.linePitch = Math.atan2(-fwd, -velocity.y / speed);
  }
}

/** Launch off the snow: the wing laid out behind you, coming up as you run. */
export function layOutWing(s: WingState, feet: Vector3, velocity: Vector3, heading: number): void {
  reset(s, feet, velocity, heading);
  s.phase = 'ground';
  s.rise = 0;
  s.inflation = 1;
  s.linePitch = -Math.PI / 2 + 0.25;
}

/** Already flying (tests, teleports): trimmed, wings level. */
export function flyWing(s: WingState, at: Vector3, velocity: Vector3, heading: number): void {
  reset(s, at, velocity, heading);
  s.phase = 'flying';
  s.inflation = 1;
  s.rise = 1;
}

function reset(s: WingState, at: Vector3, velocity: Vector3, heading: number): void {
  s.position.copy(at);
  s.velocity.copy(velocity);
  s.heading = heading;
  s.bank = s.bankRate = s.slip = 0;
  s.linePitch = s.linePitchRate = s.lineRoll = s.lineRollRate = 0;
  s.left = s.right = s.bar = s.weightShift = 0;
  s.stallTime = 0;
  s.stalled = false;
  s.spin = 0;
  s.spiral = 0;
  s.stallBlend = 0;
  s.landed = null;
  s.aborted = false;
  s.stuck = 0;
  s.asym = 0;
  s.path = NaN;
  s.pathRate = 0;
  s.trim = 0;
  s.g = 1;
  s.openTime = 0;
}

/** Advance the wing by `dt` (substeps of 1/120 s); stops in the step it touches down. */
export function stepWing(s: WingState, input: WingInput, dt: number, env: WingEnv): void {
  s.landed = null;
  s.lift = env.lift;
  let left = dt;
  while (left > 1e-6 && !s.landed && !s.aborted) {
    const h = Math.min(left, MAX_STEP);
    hands(s, input, h);
    if (s.phase === 'ground') groundStep(s, input, h, env);
    else airStep(s, h, env);
    left -= h;
  }
}

function hands(s: WingState, input: WingInput, h: number): void {
  const rate = h / s.type.hands;
  const move = (from: number, to: number) => from + clamp(to - from, -rate, rate);
  s.left = move(s.left, clamp(input.left, 0, 1));
  s.right = move(s.right, clamp(input.right, 0, 1));
  s.bar = move(s.bar, clamp(input.bar, 0, 1));
  s.weightShift = move(s.weightShift, clamp(input.weightShift, -1, 1));
}

const AIR = new Vector3();
const DIR = new Vector3();
const FWD = new Vector3();
const RIGHT = new Vector3();
const SPAN = new Vector3();
const LIFT = new Vector3();
const FORCE = new Vector3();
const DRAG = new Vector3();
const UP = new Vector3(0, 1, 0);

function axes(heading: number): void {
  FWD.set(-Math.sin(heading), 0, -Math.cos(heading));
  RIGHT.set(Math.cos(heading), 0, -Math.sin(heading));
}

/**
 * The wing's aerodynamic force (N) into FORCE: lift ⟂ the airflow and span, drag along it,
 * from coefficients `cl`, `cd` on the projected area. Returns the airspeed.
 */
function aeroForce(s: WingState, cl: number, cd: number, rho: number, env: WingEnv): number {
  AIR.copy(s.velocity).sub(env.wind);
  AIR.y -= env.lift;
  const speed = AIR.length();
  FORCE.set(0, 0, 0);
  if (speed < 1e-3) return 0;
  DIR.copy(AIR).divideScalar(speed);
  SPAN.copy(RIGHT).multiplyScalar(Math.cos(s.bank)).addScaledVector(UP, Math.sin(s.bank));
  LIFT.crossVectors(SPAN, DIR);
  const l = LIFT.length();
  if (l < 1e-3) LIFT.copy(UP);
  else LIFT.divideScalar(l);
  const q = 0.5 * rho * speed * speed * s.type.area;
  FORCE.copy(LIFT)
    .multiplyScalar(q * cl)
    .addScaledVector(DIR, -q * cd);
  return speed;
}

/** The pilot swings toward the line of the wing's force: a damped pendulum, pitch and roll. */
function swing(s: WingState, h: number): void {
  const fu = FORCE.y;
  if (FORCE.lengthSq() < 1) return;
  const pitchTarget = Math.atan2(FORCE.dot(FWD), Math.max(fu, 1e-3));
  const rollTarget = Math.atan2(-FORCE.dot(RIGHT), Math.max(fu, 1e-3));
  const w = s.type.pendulum.frequency;
  const z = s.type.pendulum.damping;
  s.linePitchRate += (w * w * (pitchTarget - s.linePitch) - 2 * z * w * s.linePitchRate) * h;
  s.linePitch += s.linePitchRate * h;
  // Roll swings a little quicker (the lines' spread gives it a shorter arm).
  const wr = w * 1.25;
  s.lineRollRate += (wr * wr * (rollTarget - s.lineRoll) - 2 * z * wr * s.lineRollRate) * h;
  s.lineRoll += s.lineRollRate * h;
}

function airStep(s: WingState, h: number, env: WingEnv): void {
  const type = s.type;
  const p = s.position;
  const v = s.velocity;
  const rho = airDensity(p.y, env.temperature);
  axes(s.heading);
  const sym = symmetricControl(s);
  const asym = s.left - s.right;
  const asymRate = (asym - s.asym) / h;
  s.asym = asym;

  // Opening: inflation from line stretch to fully open.
  let flying = 1;
  if (s.phase === 'opening') {
    s.openTime += h;
    const o = type.opening;
    if (s.openTime >= o.lineStretch) {
      // The slider holds the canopy back while the load is high (that's what it's for), so
      // a fast pull opens slower rather than harder.
      const reef = clamp((OPENING_LOAD - s.g) / 1.2, 0.12, 1);
      s.inflation = Math.min(1, s.inflation + (reef * h) / Math.max(0.05, o.full - o.lineStretch));
    }
    flying = smooth((s.inflation - 0.7) / 0.3);
    if (s.inflation >= 1) {
      s.phase = 'flying';
      flying = 1;
    }
  }

  // Stall: deep on both brakes for long enough; hands up reflies with a surge.
  if (!s.stalled) {
    if (sym >= type.stall.control && flying === 1) s.stallTime += h;
    else s.stallTime = Math.max(0, s.stallTime - 2 * h);
    if (s.stallTime > type.stall.delay) s.stalled = true;
  } else if (sym < type.stall.recover) {
    s.stalled = false;
    s.stallTime = 0;
    s.linePitchRate += 1.2; // the wing shoots forward
  }
  // Spin: one side stalled.
  const nearStall = s.stalled || (sym > 0.55 && s.airspeed < 1.1 * stallSpeedNow(s, rho));
  if (s.spin === 0) {
    if (flying === 1 && nearStall && Math.abs(asym) >= type.spin.asymmetry)
      s.spin = Math.sign(asym);
  } else if (Math.abs(asym) < 0.35 && (!s.stalled || sym < type.stall.recover)) {
    s.spin = 0;
    s.linePitchRate += 0.8;
  }
  const stalledNow = s.stalled || s.spin !== 0 ? 1 : 0;
  s.stallBlend += (stalledNow - s.stallBlend) * Math.min(1, 3 * h);

  // Coefficients: the polar at the control, shifted by where the wing sits over the pilot.
  AIR.copy(v).sub(env.wind);
  AIR.y -= env.lift;
  const path = Math.atan2(AIR.y, Math.hypot(AIR.x, AIR.z));
  const raw = Number.isNaN(s.path) ? 0 : clamp((path - s.path) / h, -3, 3);
  s.path = path;
  s.pathRate += (raw - s.pathRate) * Math.min(1, h / 0.2);
  const pathRate = s.pathRate;
  // The steady path for this setting: steeper banked (load n = 1/cos bank) and in a spiral.
  const n = 1 / Math.max(0.2, Math.cos(s.bank));
  // Against the setting the wing has settled to (`trim`, lagging the hands), so a flare
  // isn't held down to deep brakes' steep glide before it has happened.
  s.trim += (sym - s.trim) * Math.min(1, h / TRIM_LAG);
  const eq = Math.atan(Math.tan(glidePath(type, s.trim)) * n * (1 + type.spiral.drag * s.spiral));
  const hold = PATH_HOLD * (1 - s.stallBlend);
  const control =
    sym -
    PITCH_COUPLING * s.linePitch -
    PATH_DAMPING * pathRate -
    hold * clamp(path - eq, -0.5, 0.5);
  const c = wingCoefficients(type, control);
  let cl = c.cl;
  let cd = c.cd;
  if (s.stallBlend > 0) {
    const st = stalledCoefficientsOf(type);
    cl += (st.cl - cl) * s.stallBlend;
    cd += (st.cd - cd) * s.stallBlend;
  }
  cd *= 1 + type.spiral.drag * s.spiral;
  if (s.spin !== 0) {
    // Spinning: little lift, the sink of the spin.
    const sink = type.spin.sink;
    const spinCd = (2 * type.mass * G) / (rho * sink * sink * type.area);
    cd += (spinCd - cd) * s.stallBlend;
    cl *= 1 - 0.7 * s.stallBlend;
  }

  let speed: number;
  if (flying < 1) {
    // Opening: the body's and pilot chute's drag, then the canopy's as it bites.
    const o = type.opening;
    const chute = o.pilotChuteDrag * smooth(s.openTime / Math.max(0.05, o.pilotChute));
    const area = o.bodyDrag + chute + o.canopyDrag * s.inflation ** 1.5;
    AIR.copy(v).sub(env.wind);
    AIR.y -= env.lift;
    speed = AIR.length();
    // ½ρv²·area against the airflow (AIR is the air velocity, so one factor of speed).
    DRAG.copy(AIR).multiplyScalar(-0.5 * rho * speed * area);
    aeroForce(s, cl, cd, rho, env);
    FORCE.multiplyScalar(flying).addScaledVector(DRAG, 1 - flying);
  } else {
    speed = aeroForce(s, cl, cd, rho, env);
  }
  s.airspeed = speed;
  s.g = FORCE.length() / (type.mass * G);

  // Steering: the bank, from the brakes and weight shift.
  const r = type.roll;
  const ws = s.weightShift;
  let bankTarget = clamp(asym, -1, 1) * r.maxBank + ws * r.weightShiftBank;
  // A brake going on rolls the wing the other way for a moment (less with weight shift).
  bankTarget -= r.adverse * clamp(asymRate, -3, 3) * (1 - 0.6 * Math.abs(ws));
  const side = Math.sign(asym || s.bank);
  bankTarget += side * s.spiral * (type.spiral.bank - r.maxBank);
  if (s.stalled) bankTarget = 0;
  if (s.spin !== 0) bankTarget = 0.3 * s.spin;
  bankTarget *= flying;
  s.bankRate +=
    (r.frequency * r.frequency * (bankTarget - s.bank) - 2 * r.damping * r.frequency * s.bankRate) *
    h;
  s.bank += s.bankRate * h;

  // Spiral: winds in on a deep one-sided brake past most of the steady bank.
  const spiralling =
    Math.abs(asym) >= type.spiral.onset &&
    Math.abs(s.bank) > 0.8 * r.maxBank &&
    Math.sign(asym) === Math.sign(s.bank) &&
    !s.stalled &&
    s.spin === 0;
  s.spiral = clamp(s.spiral + (spiralling ? type.spiral.windIn : -type.spiral.windOut) * h, 0, 1);

  // Heading: the wing weathervanes into the airflow, yawed toward the deeper brake; spinning,
  // it rotates on the spot.
  if (s.spin !== 0) {
    s.heading += s.spin * type.spin.rate * s.stallBlend * h;
  } else {
    const slipTarget = r.yawLead * clamp(asym, -1, 1);
    s.slip += (slipTarget - s.slip) * Math.min(1, h / 0.25);
    const horizontal = Math.hypot(AIR.x, AIR.z);
    if (horizontal > 1) {
      const track = Math.atan2(-AIR.x, -AIR.z);
      const k = Math.min(1, WEATHERVANE * h * Math.min(1, horizontal / 4));
      s.heading += wrap(track + s.slip - s.heading) * k;
    }
  }

  swing(s, h);
  v.addScaledVector(FORCE, h / type.mass);
  v.y -= G * h;
  p.addScaledVector(v, h);

  const ground = env.ground(p.x, p.z);
  if (p.y <= ground) {
    // Square to the ground (a downhill landing is softer than an uphill one).
    const d = 1;
    const gx = (env.ground(p.x + d, p.z) - env.ground(p.x - d, p.z)) / (2 * d);
    const gz = (env.ground(p.x, p.z + d) - env.ground(p.x, p.z - d)) / (2 * d);
    const n = 1 / Math.sqrt(gx * gx + gz * gz + 1);
    const sink = Math.max(0, -(-gx * v.x + v.y - gz * v.z) * n);
    s.landed = {
      sink,
      crash: sink > type.hardLanding,
      flared: symmetricControl(s) > 0.4,
      stalled: s.stalled,
    };
    p.y = ground;
  }
}

function groundStep(s: WingState, input: WingInput, h: number, env: WingEnv): void {
  const type = s.type;
  const launch = type.launch;
  const p = s.position;
  const v = s.velocity;
  if (!launch) {
    s.aborted = true;
    return;
  }
  const rho = airDensity(p.y, env.temperature);
  s.heading += clamp(input.steer, -1, 1) * GROUND_TURN * Math.min(1, v.length() / 3) * h;
  axes(s.heading);
  // The slope along the run (dh per metre along the heading) and the surface direction.
  const gx = (env.ground(p.x + 1, p.z) - env.ground(p.x - 1, p.z)) / 2;
  const gz = (env.ground(p.x, p.z + 1) - env.ground(p.x, p.z - 1)) / 2;
  const grade = gx * FWD.x + gz * FWD.z;
  const len = Math.sqrt(1 + grade * grade);
  const along = FWD.clone().setY(grade).divideScalar(len);
  let speed = v.dot(along);

  // The wing comes up as the air flows over it; with too little it sinks back.
  AIR.copy(v).sub(env.wind);
  const airAlong = AIR.dot(FWD);
  const rate = clamp((airAlong - launch.inflate) / (launch.rise - launch.inflate), -0.4, 1.8);
  s.rise = clamp(s.rise + (rate / launch.riseTime) * h, 0, 1);
  s.linePitch = (-Math.PI / 2 + 0.25) * (1 - smooth(s.rise));
  s.linePitchRate = 0;

  // Its pull: drag while coming up (worst halfway), then its lift and drag overhead.
  const sym = symmetricControl(s);
  const c = wingCoefficients(type, sym);
  const up = smooth((s.rise - 0.6) / 0.4);
  const cdRise = launch.drag * Math.sin(Math.PI * Math.min(1, s.rise)) + c.cd * up;
  s.bank = 0;
  aeroForce(s, c.cl * up * up, cdRise, rho, env);
  const airspeed = AIR.length();
  s.airspeed = airspeed;
  const normal = type.mass * G * (1 / len) - FORCE.y;
  const friction = SNOW_FRICTION * Math.max(0, normal);
  const accel =
    (-G * grade) / len + (FORCE.dot(along) - friction * Math.sign(speed || 1)) / type.mass;
  speed += accel * h;
  if (speed < 0 && s.rise < 0.05) speed = Math.max(speed, -0.5);
  v.copy(along).multiplyScalar(speed);
  p.addScaledVector(v, h);
  p.y = env.ground(p.x, p.z);
  s.g = 1;

  // Off: the wing overhead carries your weight.
  if (s.rise >= 0.98 && FORCE.y >= type.mass * G * 0.97) {
    s.phase = 'flying';
    s.rise = 1;
    s.linePitch = 0;
    v.y = Math.max(v.y, 0.3);
    p.y += 0.05;
  }
  // Stuck on the flat: the wing won't come up.
  if (Math.abs(speed) < STUCK_SPEED && airAlong < launch.inflate && s.rise < 0.6) s.stuck += h;
  else s.stuck = 0;
  if (s.stuck > STUCK_TIME) s.aborted = true;
}
