import { Euler, type PerspectiveCamera, Vector3 } from 'three/webgpu';

import { cameraSettings } from './camera-settings';
import type { Input } from './input';
import type { Look } from './input';
import { type AirContext, verticalAir } from './wing-air';
import { pilotEye, type WingPose, type WingRig } from './wing-model';
import { symmetricControl, type WingInput, type WingState } from './wing-physics';
import type { WingType } from './wing-types';

/**
 * What every wing shares between the physics and the screen: the keys and the stick read as
 * brakes, bar and weight shift (`readWingInput`), the air at the wing (`wingLift`), the pose
 * for the model (`wingPose`) and the cameras (`wingCamera`).
 *
 * Keys under a wing: A / D the brake on that side (a turn; Shift + A / D deeper, into a
 * spiral if held), S both brakes (on a paraglider half first, deeper the longer you hold:
 * slow flight, then the flare, never quite to the stall; Shift + S all the way down, which
 * stalls it; on a canopy S is straight down, the flare), W the speed
 * bar (front risers on a canopy), Q / E weight shift left / right. Touch: the stick's x is
 * the brake on that side (full deflection deep) with some weight shift, back both brakes
 * (analog), forward the bar.
 */

/** The air a wing flies in: wind, temperature and what makes thermals. */
export interface WingAir {
  wind: Vector3;
  temperature: number | null;
  /** Direction to the sun (world), null with it down; how sunny (0..1). */
  sun: Vector3 | null;
  sunshine: number;
  /** A clock for the thermals' cycles (s). */
  time: number;
}

export function stillAir(): WingAir {
  return { wind: new Vector3(), temperature: null, sun: null, sunshine: 0, time: 0 };
}

/** Keyboard brakes: S's first stage, and how it deepens while held (per second, after a delay). */
export const KEY_BRAKE = {
  paraglider: { first: 0.55, after: 1, rate: 0.45, most: 0.85 },
  canopy: { first: 1, after: 0, rate: 0, most: 1 },
  /** A / D's inside brake, and with Shift. */
  turn: 0.65,
  deep: 1,
};

/** Reads `input` as wing controls. `held` is how long S has been held (s). */
export function readWingInput(input: Input, type: WingType, held: number): WingInput {
  const stage = type.kind === 'paraglider' ? KEY_BRAKE.paraglider : KEY_BRAKE.canopy;
  const deep = input.down('ShiftLeft') || input.down('ShiftRight');
  let sym = 0;
  if (input.down('KeyS'))
    sym = deep
      ? 1
      : Math.min(stage.most, stage.first + Math.max(0, held - stage.after) * stage.rate);
  // The stick: back is both brakes, analog.
  if (input.stickY < 0) sym = Math.max(sym, Math.min(1, -input.stickY));
  const bar = Math.max(input.down('KeyW') ? 1 : 0, Math.max(0, Math.min(1, input.stickY)));
  const keyInside = deep ? KEY_BRAKE.deep : KEY_BRAKE.turn;
  let leftTurn = input.down('KeyA') ? keyInside : 0;
  let rightTurn = input.down('KeyD') ? keyInside : 0;
  const stick = -input.stickX; // + left
  if (stick > 0) leftTurn = Math.max(leftTurn, stick ** 1.4);
  if (stick < 0) rightTurn = Math.max(rightTurn, (-stick) ** 1.4);
  let weightShift = (input.down('KeyQ') ? 1 : 0) - (input.down('KeyE') ? 1 : 0);
  if (weightShift === 0 && stick !== 0) weightShift = 0.5 * stick;
  return {
    left: Math.min(1, sym + leftTurn),
    right: Math.min(1, sym + rightTurn),
    bar: sym > 0 ? 0 : bar,
    weightShift,
    steer: input.turn,
  };
}

/** The wing's height over the pilot's feet, where its air is sampled. */
const wingHeight = (s: WingState) => s.type.look.hang + s.type.lineLength * 0.8;

/** Vertical air at the wing (ridge lift and thermals). */
export function wingLift(
  s: WingState,
  air: WingAir,
  ground: (x: number, z: number) => number,
): number {
  if (s.phase === 'ground') return 0;
  const p = s.position;
  const ctx: AirContext = {
    wind: air.wind,
    ground,
    sun: air.sun,
    sunshine: air.sunshine,
    time: air.time,
  };
  return verticalAir(p.x, p.y + wingHeight(s), p.z, ctx);
}

/** The model's pose from the flight state. */
export function wingPose(s: WingState, out: WingPose): WingPose {
  out.position.copy(s.position);
  out.heading = s.heading;
  out.linePitch = s.linePitch;
  out.lineRoll = s.lineRoll;
  out.bank = s.bank;
  out.left = s.left;
  out.right = s.right;
  out.bar = s.bar;
  out.weightShift = s.weightShift;
  out.stall = s.stallBlend;
  if (s.phase === 'ground') out.deploy = 1.6 + 0.4 * s.rise;
  else if (s.phase === 'opening') {
    const ls = s.type.opening.lineStretch;
    out.deploy = s.openTime < ls ? s.openTime / Math.max(0.05, ls) : 1 + s.inflation;
  } else out.deploy = 2;
  return out;
}

export function emptyPose(): WingPose {
  return {
    position: new Vector3(),
    heading: 0,
    linePitch: 0,
    lineRoll: 0,
    bank: 0,
    left: 0,
    right: 0,
    bar: 0,
    weightShift: 0,
    deploy: 2,
    stall: 0,
  };
}

/** A climb rate as a pilot's vario shows it: smoothed over ~0.6 s. */
export class Vario {
  value = 0;
  update(climb: number, dt: number): number {
    this.value += (climb - this.value) * Math.min(1, dt / 0.6);
    return this.value;
  }
}

const EULER = new Euler(0, 0, 0, 'YXZ');
const EYE = new Vector3();
const TARGET = new Vector3();

/**
 * First person: from the pilot's eyes (swinging with them, the roll and pitch of the lines
 * softened), free to look up at the wing. Chase: behind and a little above, aimed between
 * the pilot and the wing, so the swing shows against a steady frame.
 */
export function wingCamera(
  camera: PerspectiveCamera,
  rig: WingRig,
  s: WingState,
  look: Look,
  view: 'first-person' | 'chase',
  ground: (x: number, z: number) => number,
  chase: number,
  eye: Vector3,
): void {
  const p = s.position;
  if (view === 'first-person') {
    pilotEye(rig, eye, EYE);
    camera.position.copy(EYE);
    EULER.set(look.pitch - 0.6 * s.linePitch, look.yaw, 0.6 * s.lineRoll, 'YXZ');
    camera.quaternion.setFromEuler(EULER);
    return;
  }
  const distance = chase * cameraSettings.chaseDistance;
  const elevation = 0.2 - look.pitch;
  const back = distance * Math.cos(elevation);
  TARGET.set(p.x, p.y + rig.type.look.hang + 0.3 * rig.type.lineLength, p.z);
  const cam = camera.position;
  cam.set(
    TARGET.x + Math.sin(look.yaw) * back,
    TARGET.y + distance * Math.sin(elevation),
    TARGET.z + Math.cos(look.yaw) * back,
  );
  cam.y = Math.max(cam.y, ground(cam.x, cam.z) + 1);
  camera.lookAt(TARGET);
}

/** Brakes' mean for the pose's hands and flare readouts. */
export const brakes = (s: WingState) => Math.max(0, symmetricControl(s));
