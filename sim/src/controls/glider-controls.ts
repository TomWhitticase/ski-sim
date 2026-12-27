import { type PerspectiveCamera, Vector3 } from 'three/webgpu';

import { FLY } from '../config';
import type { Pose } from '../nav/pose';
import type { Bounds } from './fly-controls';
import { type Input, Look } from './input';
import { EYE_HEIGHT } from './ski-controls';
import { initialStance, type Stance } from './ski-stance';
import {
  emptyPose,
  readWingInput,
  stillAir,
  Vario,
  type WingAir,
  wingCamera,
  wingLift,
  wingPose,
} from './wing-controls';
import { createWingRig, poseWing, toggleGrip, type WingPose, type WingRig } from './wing-model';
import {
  createWingState,
  deployWing,
  flyWing,
  glideRatio,
  layOutWing,
  stallWarning,
  stepWing,
  type WingState,
} from './wing-physics';
import { PARAGLIDER } from './wing-types';

/**
 * The pilot sits in the harness (hips this high over the boots, legs forward) with a hand on
 * each brake toggle: up by the risers in trim, pulled down by the brakes. No poles: they're
 * stowed for the flight.
 */
export const HARNESS = {
  hipHeight: 0.62,
  hipBack: 0.06,
  feetForward: 0.3,
};
const CHASE_DISTANCE = 13;
/** The seated pilot's eyes (pilot frame). */
const EYE = new Vector3(0, EYE_HEIGHT - 0.3, -0.05);

/**
 * You can't inflate a wing standing still on the flat: it just lies there. A launch needs
 * forward speed (skiing it up), a slope to ski down while it comes up, or clear air under
 * you (deploying from the drone or off a jump). Below all three, refuse with a notice.
 */
export const GLIDER_LAUNCH_MIN_SPEED = 5; // m/s (~18 km/h) ground speed to launch off the snow
export const GLIDER_LAUNCH_CLEARANCE = 3; // m above the ground past which you deploy in the air
export const GLIDER_LAUNCH_MIN_SLOPE = 10; // degrees: steep enough to ski the wing up from a stop

/** Whether a wing can be launched here (height above the ground, horizontal speed, slope °). */
export function canLaunchGlider(
  heightAboveGround: number,
  horizontalSpeed: number,
  slope = 0,
): boolean {
  return (
    heightAboveGround > GLIDER_LAUNCH_CLEARANCE ||
    horizontalSpeed >= GLIDER_LAUNCH_MIN_SPEED ||
    slope >= GLIDER_LAUNCH_MIN_SLOPE
  );
}

/** A paraglider and its pilot (local and remote players share it). */
export type GliderRig = WingRig;

export function createGliderRig(): GliderRig {
  const rig = createWingRig(PARAGLIDER);
  rig.pilot.setPoleless(true);
  return rig;
}

/**
 * Seated in the harness with the hands on the brake toggles, each pulled down by its brake
 * (0..1): `lean` carries the difference (the deeper hand lower), `grip` the shallower.
 */
export function gliderStance(stance = initialStance(), left = 0, right = 0): Stance {
  const H = HARNESS;
  stance.crouch = 0;
  stance.left.x = -0.12;
  stance.right.x = 0.12;
  stance.left.z = stance.right.z = -H.feetForward;
  stance.sit = { amount: 1, height: H.hipHeight, back: H.hipBack };
  const hands = toggleGrip({ x: 0.32, y: 1.3, z: -0.1, pull: 0.4 }, left, right);
  stance.grip = hands.grip;
  stance.lean = hands.lean;
  return stance;
}

/**
 * Paragliding (P): the shared wing (`wing-physics.ts`) with the EN-B's numbers. On the snow
 * it's a forward launch: the wing comes up behind you as you ski, and lifts you off once
 * it's overhead and flying; in the air it opens in about a second. Touching down hands you
 * back to ski mode (`landing` says how hard).
 */
export class GliderControls {
  readonly look = new Look(FLY.mouseSensitivity);
  readonly rig = createGliderRig();
  readonly root = this.rig.root;
  readonly pilot = this.rig.pilot;
  view: 'first-person' | 'chase' = 'first-person';
  readonly state: WingState = createWingState(PARAGLIDER);
  /** The air (main.ts sets it each frame from the weather and the sun). */
  air: WingAir = stillAir();
  /** The last touchdown (sink square to the ground, a crash), set when `update` lands. */
  landing: WingState['landed'] = null;
  readonly vario = new Vario();

  private readonly stance = gliderStance();
  private readonly pose: WingPose = emptyPose();
  private brakeHeld = 0;

  constructor(
    private readonly camera: PerspectiveCamera,
    private readonly groundHeight: (x: number, z: number) => number,
    private readonly bounds: Bounds,
  ) {
    this.root.visible = false;
  }

  get position(): Vector3 {
    return this.state.position;
  }

  get velocity(): Vector3 {
    return this.state.velocity;
  }

  get heading(): number {
    return this.look.heading;
  }

  get pitchDegrees(): number {
    return this.look.pitchDegrees;
  }

  get speed(): number {
    return this.state.velocity.length();
  }

  get airspeed(): number {
    return this.state.airspeed;
  }

  get groundSpeed(): number {
    return Math.hypot(this.state.velocity.x, this.state.velocity.z);
  }

  /** How far the wing is banked (rad, + left). */
  get bank(): number {
    return this.state.bank;
  }

  get agl(): number {
    const p = this.state.position;
    return p.y - this.groundHeight(p.x, p.z);
  }

  get glide(): number {
    return glideRatio(this.state);
  }

  get stallWarning(): boolean {
    return stallWarning(this.state);
  }

  /** Still running it up on the snow. */
  get launching(): boolean {
    return this.state.phase === 'ground';
  }

  /** The launch gave up (too slow, too flat). */
  get aborted(): boolean {
    return this.state.aborted;
  }

  setActive(active: boolean): void {
    this.root.visible = active;
    if (active) this.pilot.setFlyingDrone(false);
  }

  /** Out of body (flying the drone): the wing and pilot hang where you left them, drawn whole. */
  showFrozen(): void {
    this.root.visible = true;
    this.pilot.setFirstPerson(false);
    this.pilot.setFlyingDrone(true);
  }

  setView(view: 'first-person' | 'chase'): void {
    this.view = view;
    this.pilot.setFirstPerson(view === 'first-person', true);
  }

  /** Teleport: flying at the pose (eye altitude), trimmed. */
  place(pose: Pose): void {
    const feet = new Vector3(pose.east, pose.altitude - EYE_HEIGHT, -pose.north);
    const yaw = (-pose.heading * Math.PI) / 180;
    const trim = PARAGLIDER.polar.find((p) => p.control === 0)!;
    flyWing(
      this.state,
      feet,
      new Vector3(-Math.sin(yaw) * trim.speed, -trim.sink, -Math.cos(yaw) * trim.speed),
      yaw,
    );
    this.look.yaw = yaw;
    this.look.pitch = (pose.pitch * Math.PI) / 180;
    this.landing = null;
    this.updateView();
  }

  /**
   * Deploy at `feet` carrying `velocity`: on the snow, the wing laid out behind you to run it
   * up (facing your travel, or the way you look); in the air, opening over you.
   */
  launch(feet: Vector3, velocity: Vector3, lookYaw: number, lookPitch: number): void {
    const horizontal = Math.hypot(velocity.x, velocity.z);
    const heading = horizontal > 1 ? Math.atan2(-velocity.x, -velocity.z) : lookYaw;
    const ground = this.groundHeight(feet.x, feet.z);
    if (feet.y - ground <= GLIDER_LAUNCH_CLEARANCE) {
      layOutWing(this.state, new Vector3(feet.x, ground, feet.z), velocity, heading);
      // Already flying along: it comes up fast.
      this.state.rise = Math.min(0.5, horizontal / 30);
    } else {
      deployWing(this.state, feet, velocity, heading);
    }
    this.look.yaw = lookYaw;
    this.look.pitch = lookPitch;
    this.landing = null;
    this.brakeHeld = 0;
    this.vario.value = velocity.y;
    this.updateView();
  }

  /** Returns true when you've touched down (or the launch gave up). */
  update(dt: number, input: Input): boolean {
    const s = this.state;
    const headingBefore = s.heading;
    this.look.apply(input);
    this.brakeHeld = input.down('KeyS') ? this.brakeHeld + dt : 0;
    const controls = readWingInput(input, s.type, this.brakeHeld);
    stepWing(s, controls, dt, {
      ground: this.groundHeight,
      wind: this.air.wind,
      temperature: this.air.temperature,
      lift: wingLift(s, this.air, this.groundHeight),
    });
    this.vario.update(s.velocity.y, dt);
    this.landing = s.landed;
    // The view turns with the wing, so steering feels natural; mouse look is on top.
    this.look.yaw += s.heading - headingBefore;
    const p = s.position;
    p.x = Math.min(Math.max(p.x, this.bounds.minX), this.bounds.maxX);
    p.z = Math.min(Math.max(p.z, this.bounds.minZ), this.bounds.maxZ);
    this.updateView();
    return !!s.landed || s.aborted;
  }

  private updateView(): void {
    const s = this.state;
    gliderStance(this.stance, s.left, s.right);
    this.pilot.apply(this.stance);
    poseWing(this.rig, wingPose(s, this.pose), this.stance);
    wingCamera(
      this.camera,
      this.rig,
      s,
      this.look,
      this.view,
      this.groundHeight,
      CHASE_DISTANCE,
      EYE,
    );
  }
}
