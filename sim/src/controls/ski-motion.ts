/**
 * The skier's secondary motion: what the body does on top of the pose `ski-stance` asks for,
 * driven by the physics the controller already has. Pure and frame-rate independent, so it's
 * unit-tested like the stance; the controller folds the result into the stance it shows (and
 * sends), so remote players see all of it with no maths of their own.
 *
 * - **Absorption:** a damped spring on the load through the skis. More than 1 g along the
 *   slope normal (a compression, a landing) flexes the legs, less (a crest) extends them, and
 *   touchdown kicks the spring with the impact speed, so a landing sinks and comes back up.
 * - **Pole plants:** as a carved turn is released (the edge well past its peak), the pole on
 *   the side of the next turn plants: the hand reaches forward, the tip goes into the snow,
 *   then the body rides past it. Skating and climbing plant the poles alternately with the
 *   stride (the arm opposite the pushing leg), so the arms swing instead of hanging.
 * - **Counter-rotation:** carving, the chest turns toward the fall line (on the flat, toward
 *   the outside of the turn) while the skis come round underneath.
 * - **Springs:** the chest pitches with fore/aft acceleration (forward as you brake) and the
 *   poles swing like pendulums from the wrists, then both settle.
 */

export interface MotionState {
  /** Extra crouch from the legs absorbing load (spring position and rate). */
  absorb: number;
  absorbRate: number;
  /** Time into each side's carving pole plant (s; < 0 = none), left then right. */
  plantTime: [number, number];
  /** Pole-plant phase per side (0 = none, rising to 1 over the plant), as shown. */
  plant: [number, number];
  /** Largest edge of the turn in progress (rad) and its side. */
  edgePeak: number;
  edgeSign: number;
  /** Chest counter-rotation (rad, > 0 = turned left of the skis). */
  counter: number;
  /** Chest pitch spring (fore/aft lean added to the stance) and pole swing spring (rad). */
  pitch: number;
  pitchRate: number;
  swing: number;
  swingRate: number;
}

export type Activity = 'ski' | 'tuck' | 'plough' | 'skate' | 'climb' | 'pole' | 'board' | 'crash';

export interface MotionInput {
  /** What the skier is doing (see `ski-controls`). */
  activity: Activity;
  /** Speed over the snow (m/s). */
  speed: number;
  airborne: boolean;
  /** Load through the skis along the slope normal (g): 1 on a steady slope, 0 in the air. */
  load: number;
  /** Impact speed if you landed this step (m/s), else 0. */
  landingImpact: number;
  /** Edge angle from the balance line (rad, > 0 = on the left edges). */
  edge: number;
  /** Skating / climbing stride phase (rad), as in `Stance.skatePhase`. */
  skatePhase: number;
  /**
   * Where the fall line points relative to the skis, in the slope's plane (rad, > 0 = to the
   * left of the skis), and how steep the slope is (sin of its angle).
   */
  fallLine: number;
  steepness: number;
  /** Body lean into the turn (rad, > 0 left), as in `Stance.lean`. */
  lean: number;
  /** Upper body turned off the skis by the controls (S pivots; rad), as in `Stance.twist`. */
  twist: number;
  /** Acceleration along the skis (m/s², > 0 speeding up). */
  accelForward: number;
}

/** Legs: spring stiffness (rad/s), damping ratio, crouch per g of extra load, its range. */
export const ABSORB = { w: 10, zeta: 0.65, gain: 0.32, min: -0.12, max: 0.5, kick: 1.6 };
/** A carving pole plant: how long it lasts (s); the edge it needs to have reached (rad). */
export const PLANT = { time: 0.55, minPeak: 0.5, minSpeed: 4, minEdge: 0.4 };
/** The plant phase at which the tip reaches the snow (for the sound). */
export const PLANT_HIT = 0.35;
/** Counter-rotation: per rad of fall line off the skis, per rad of lean on the flat, at most. */
export const COUNTER = { fall: 0.4, lean: 0.45, max: 0.55, rate: 4, minSpeed: 3 };
/** Chest pitch per m/s² of braking, its spring; pole swing per m/s² and its spring. */
export const SWAY = {
  pitch: 0.035,
  pitchMax: 0.35,
  pitchW: 7,
  pitchZeta: 0.55,
  swing: 0.05,
  swingMax: 0.4,
  swingW: 6,
  swingZeta: 0.3,
};

export function initialMotion(): MotionState {
  return {
    absorb: 0,
    absorbRate: 0,
    plantTime: [-1, -1],
    plant: [0, 0],
    edgePeak: 0,
    edgeSign: 0,
    counter: 0,
    pitch: 0,
    pitchRate: 0,
    swing: 0,
    swingRate: 0,
  };
}

const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));
const smoothstep = (a: number, b: number, x: number) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

/** Advance a damped spring toward `target` (semi-implicit Euler, stable at frame rates). */
function spring(
  pos: number,
  rate: number,
  target: number,
  w: number,
  zeta: number,
  dt: number,
): [number, number] {
  // Sub-step long frames so a hitch never blows the spring up.
  const steps = Math.max(1, Math.ceil(dt / (1 / 120)));
  const h = dt / steps;
  for (let i = 0; i < steps; i++) {
    rate += (w * w * (target - pos) - 2 * zeta * w * rate) * h;
    pos += rate * h;
  }
  return [pos, rate];
}

export interface MotionEvents {
  /** A pole tip reached the snow this step (a carving plant, or a skating stride). */
  plant: boolean;
}

/** Advance the secondary motion by `dt` seconds. */
export function updateMotion(m: MotionState, input: MotionInput, dt: number): MotionEvents {
  const events: MotionEvents = { plant: false };
  if (dt <= 0) return events;
  const { activity, airborne } = input;
  const crashed = activity === 'crash';

  // Absorption: the legs flex with the load; in the air they hold the take-off tuck.
  const load = airborne || crashed ? 1 : input.load;
  const target = clamp((load - 1) * ABSORB.gain, ABSORB.min, ABSORB.max);
  if (input.landingImpact > 0) m.absorbRate += input.landingImpact * ABSORB.kick;
  [m.absorb, m.absorbRate] = spring(m.absorb, m.absorbRate, target, ABSORB.w, ABSORB.zeta, dt);

  // Pole plants.
  const before = [...m.plant];
  for (let i = 0; i < 2; i++) {
    if (m.plantTime[i]! >= 0) {
      m.plantTime[i]! += dt;
      if (m.plantTime[i]! > PLANT.time) m.plantTime[i] = -1;
    }
  }
  const carving = activity === 'ski' && !airborne && input.speed >= PLANT.minSpeed;
  if (!carving) {
    m.edgePeak = 0;
  } else if (Math.abs(input.edge) > PLANT.minEdge) {
    if (Math.sign(input.edge) !== m.edgeSign) m.edgePeak = 0;
    m.edgeSign = Math.sign(input.edge);
    m.edgePeak = Math.max(m.edgePeak, Math.abs(input.edge));
  } else if (m.edgePeak > PLANT.minPeak && Math.abs(input.edge) < 0.5 * m.edgePeak) {
    // Released: the next turn goes the other way, so plant that side's pole (left, index 0,
    // after a right turn).
    m.plantTime[m.edgeSign < 0 ? 0 : 1] = 0;
    m.plantTime[m.edgeSign < 0 ? 1 : 0] = -1;
    m.edgePeak = 0;
  }
  const phase = (t: number) => (t >= 0 ? Math.max(1e-3, t / PLANT.time) : 0);
  m.plant[0] = phase(m.plantTime[0]);
  m.plant[1] = phase(m.plantTime[1]);
  if ((activity === 'skate' || activity === 'climb') && !airborne) {
    // Arms swing with the stride: while the left ski pushes (the first half of the cycle,
    // see `targetStance`), the right pole plants and is pushed past, then the other way.
    const p = ((input.skatePhase % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
    const half = p < Math.PI ? 1 : 0;
    const t = Math.max(1e-3, (p % Math.PI) / Math.PI);
    m.plant[half] = t;
    m.plant[1 - half] = 0;
    m.plantTime[0] = m.plantTime[1] = -1;
  }
  for (let i = 0; i < 2; i++) {
    if (before[i]! < PLANT_HIT && m.plant[i]! >= PLANT_HIT) events.plant = true;
  }

  // Counter-rotation toward the fall line (or the outside of the turn on the flat), only
  // while carving at speed and not already turned by the controls (S pivots face downhill).
  let counter = 0;
  if (activity === 'ski' && !airborne && input.speed > COUNTER.minSpeed) {
    const w = smoothstep(0.05, 0.2, input.steepness);
    const fall = COUNTER.fall * wrap(input.fallLine);
    const flat = -COUNTER.lean * input.lean;
    const held = 1 - smoothstep(0.15, 0.5, Math.abs(input.twist));
    counter = clamp(w * fall + (1 - w) * flat, -COUNTER.max, COUNTER.max) * held;
    counter *= smoothstep(COUNTER.minSpeed, COUNTER.minSpeed + 3, input.speed);
  }
  m.counter += (counter - m.counter) * (1 - Math.exp(-COUNTER.rate * dt));

  // Springs: the chest pitches forward as you brake (and back as you speed up), the poles
  // swing forward as you brake; both settle with a little overshoot.
  const still = airborne || crashed || activity === 'pole' || activity === 'board';
  const a = still ? 0 : input.accelForward;
  const pitchTarget = clamp(-a * SWAY.pitch, -SWAY.pitchMax, SWAY.pitchMax);
  [m.pitch, m.pitchRate] = spring(
    m.pitch,
    m.pitchRate,
    pitchTarget,
    SWAY.pitchW,
    SWAY.pitchZeta,
    dt,
  );
  // (Braking, a < 0, swings the tips forward: less sweep back.)
  const swingTarget = clamp(a * SWAY.swing, -SWAY.swingMax, SWAY.swingMax);
  [m.swing, m.swingRate] = spring(
    m.swing,
    m.swingRate,
    swingTarget,
    SWAY.swingW,
    SWAY.swingZeta,
    dt,
  );
  return events;
}

function wrap(a: number): number {
  return Math.atan2(Math.sin(a), Math.cos(a));
}
