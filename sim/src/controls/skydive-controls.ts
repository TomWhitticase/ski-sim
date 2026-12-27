import { Euler, type PerspectiveCamera, Quaternion, Vector3 } from 'three/webgpu';

import { FLY } from '../config';
import type { Pose } from '../nav/pose';
import { cameraSettings } from './camera-settings';
import type { Bounds } from './fly-controls';
import { type Input, Look } from './input';
import { EYE_HEIGHT } from './ski-controls';
import { initialStance, type Stance } from './ski-stance';
import {
  createSkydiveState,
  inflation,
  openCanopy,
  type SkydiveState,
  stepSkydive,
} from './skydive-physics';
import {
  emptyPose,
  readWingInput,
  stillAir,
  type WingAir,
  wingCamera,
  wingLift,
  wingPose,
} from './wing-controls';
import {
  createWingRig,
  pilotEye,
  poseWing,
  toggleGrip,
  type WingPose,
  type WingRig,
} from './wing-model';
import { glideRatio, stallWarning } from './wing-physics';
import { SPORT_CANOPY } from './wing-types';

/** Chase camera distance behind (m): close in freefall, further out under canopy. */
const CHASE = { freefall: 6.5, canopy: 11 };
/** The eyes (pilot frame), hanging upright under the canopy. */
const EYE = new Vector3(0, 1.62, -0.08);

/** A skydiver, their container and canopy (local and remote players share it). */
export type SkydiveRig = WingRig;

export function createSkydiveRig(): SkydiveRig {
  return createWingRig(SPORT_CANOPY);
}

const E = new Euler(0, 0, 0, 'YXZ');
const TURN = new Quaternion();

/**
 * The body's turn about its centre of mass (freefall: pitched belly down, head down or
 * into a track and banked into a turn), easing upright as the canopy loads up.
 */
export function bodyTurn(pitch: number, roll: number, open: number, out = TURN): Quaternion {
  const up = Math.min(1, open * 1.4);
  return out.setFromEuler(E.set(pitch * (1 - up), 0, roll * (1 - up), 'YXZ'));
}

/** The skydiver's arms (grip, skier frame) for each body position; legs as when skiing. */
function pose(stance: Stance, s: SkydiveState, rig: SkydiveRig): void {
  const open = inflation(s);
  const lerp = (a: number[], b: number[], t: number) => a.map((v, i) => v + (b[i]! - v) * t);
  // Belly: arms out to the sides at shoulder height, a little back (the arch).
  let hand = [0.62, 1.52, 0.08];
  hand = lerp(hand, [0.3, 0.95, 0.18], s.track); // tracking: arms back by the hips
  hand = lerp(hand, [0.72, 1.6, 0.02], s.flare * (s.canopy ? 0 : 1)); // flared: spread wide
  hand = lerp(hand, [0.42, 1.72, -0.1], s.headDown); // head down: out for balance
  // Under canopy: hands up on the toggles, pulled down by the brakes.
  const c = s.canopy;
  const toggles = toggleGrip(rig.toggles, c?.left ?? 0, c?.right ?? 0);
  const t = toggles.grip;
  hand = lerp(hand, [t.x, t.y, t.z], open);
  stance.grip = { x: hand[0]!, y: hand[1]!, z: hand[2]! };
  stance.lean = toggles.lean * open;
  // Knees bent a touch in the arch.
  stance.crouch = 0.15 * (1 - open) * (1 - s.track);
}

/**
 * Skydiving: freefall from an aircraft, then the canopy. Freefall: A/D turn, W tracks, S
 * flares (spread out), E head down and Q back to belly, Space opens the canopy. Under it,
 * the wing's keys (`wing-controls.ts`): A / D toggles, S both (the flare), W front risers,
 * Q / E weight shift. Mouse looks round. Touching down hands you to ski mode.
 */
export class SkydiveControls {
  readonly look = new Look(FLY.mouseSensitivity);
  readonly rig = createSkydiveRig();
  readonly root = this.rig.root;
  readonly pilot = this.rig.pilot;
  view: 'first-person' | 'chase' = 'chase';
  readonly state: SkydiveState = createSkydiveState();
  /** The air: wind (world m/s), temperature (°C or null), sun for thermals. */
  air: WingAir = stillAir();
  private readonly stance = initialStance();
  private readonly wingPose: WingPose = emptyPose();
  private headDown = 0;
  private bodyPitch = -Math.PI / 2;
  private brakeHeld = 0;
  private readonly euler = new Euler(0, 0, 0, 'YXZ');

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

  get speed(): number {
    return this.state.velocity.length();
  }

  get heading(): number {
    return this.look.heading;
  }

  get pitchDegrees(): number {
    return this.look.pitchDegrees;
  }

  /** Under an open (or opening) canopy. */
  get canopyOut(): boolean {
    return this.state.canopy !== null;
  }

  /** Canopy inflation 0..1. */
  get open(): number {
    return inflation(this.state);
  }

  get bank(): number {
    return this.state.canopy?.bank ?? 0;
  }

  /** Which way the body faces (Look convention). */
  get bodyHeading(): number {
    return this.state.heading;
  }

  /** Height above the ground (m). */
  get agl(): number {
    const p = this.state.position;
    return p.y - this.groundHeight(p.x, p.z);
  }

  get airspeed(): number {
    return this.state.canopy?.airspeed ?? this.state.velocity.clone().sub(this.air.wind).length();
  }

  get groundSpeed(): number {
    return Math.hypot(this.state.velocity.x, this.state.velocity.z);
  }

  get glide(): number {
    return this.state.canopy ? glideRatio(this.state.canopy) : 0;
  }

  get stallWarning(): boolean {
    return this.state.canopy ? stallWarning(this.state.canopy) : false;
  }

  setActive(active: boolean): void {
    this.root.visible = active;
    this.pilot.setFlyingDrone(false);
    this.setView(this.view);
  }

  setView(view: 'first-person' | 'chase'): void {
    this.view = view;
    this.pilot.setFirstPerson(view === 'first-person' && this.root.visible);
  }

  /** Teleport: falling from the pose, belly to earth. */
  place(pose: Pose): void {
    const at = new Vector3(pose.east, pose.altitude - EYE_HEIGHT, -pose.north);
    this.jump(at, new Vector3(), (-pose.heading * Math.PI) / 180);
  }

  /** Out of the door at `at` (feet), carrying `velocity`, facing `heading` (Look yaw). */
  jump(at: Vector3, velocity: Vector3, heading: number): void {
    const s = this.state;
    s.position.copy(at);
    s.velocity.copy(velocity);
    s.heading = heading;
    s.headDown = 0;
    s.track = 0;
    s.flare = 0;
    s.turnRate = 0;
    s.roll = 0;
    s.canopy = null;
    s.aad = false;
    s.landed = null;
    this.headDown = 0;
    this.brakeHeld = 0;
    // Leaving the door upright, the body rolls belly-down into the airflow.
    this.bodyPitch = 0;
    this.look.yaw = heading;
    this.look.pitch = -0.35;
    this.update(0, null);
  }

  /** Pull: the canopy starts to open. */
  pull(): void {
    openCanopy(this.state);
  }

  /** Step; returns the landing (sink, crash) in the frame you touch down, else null. */
  update(dt: number, input: Input | null): SkydiveState['landed'] {
    const s = this.state;
    if (input) {
      this.look.apply(input);
      if (!s.canopy) {
        if (input.wasPressed('KeyE')) this.headDown = 1;
        if (input.wasPressed('KeyQ')) this.headDown = 0;
      }
      if (input.wasPressed('Space')) this.pull();
      this.brakeHeld = input.down('KeyS') ? this.brakeHeld + dt : 0;
      const headingBefore = s.heading;
      const lift = s.canopy ? wingLift(s.canopy, this.air, this.groundHeight) : 0;
      stepSkydive(
        s,
        {
          turn: input.turn,
          track: input.down('KeyW') || input.stickY > 0.5,
          flare: input.down('KeyS') || input.stickY < -0.5,
          headDown: this.headDown,
          wing: s.canopy ? readWingInput(input, SPORT_CANOPY, this.brakeHeld) : undefined,
        },
        dt,
        this.groundHeight,
        this.air.wind,
        this.air.temperature,
        lift,
      );
      // The view turns with you, so steering feels natural; mouse look is on top.
      this.look.yaw += s.heading - headingBefore;
      const p = s.position;
      p.x = Math.min(Math.max(p.x, this.bounds.minX), this.bounds.maxX);
      p.z = Math.min(Math.max(p.z, this.bounds.minZ), this.bounds.maxZ);
      if (s.canopy) s.canopy.position.copy(p);
    }
    // Belly to earth, tipped head down or into a track; upright under the canopy. The body
    // overshoots a little as it settles (a damped swing, not a lerp).
    const target = -Math.PI / 2 - 0.2 * s.track - (Math.PI / 2) * s.headDown;
    this.bodyPitch += (target - this.bodyPitch) * Math.min(1, 3 * dt);
    this.updateView();
    return s.landed;
  }

  /** The avatar mode others see. */
  get avatarMode(): 'freefall' | 'canopy' {
    return this.canopyOut ? 'canopy' : 'freefall';
  }

  /** Body pitch drawn (rad). */
  get pitch(): number {
    return this.bodyPitch * (1 - Math.min(1, this.open * 1.4));
  }

  private updateView(): void {
    const s = this.state;
    pose(this.stance, s, this.rig);
    this.pilot.apply(this.stance);
    const c = s.canopy;
    const wp = this.wingPose;
    if (c) wingPose(c, wp);
    else {
      Object.assign(wp, emptyPose(), { position: wp.position });
      wp.position.copy(s.position);
      wp.heading = s.heading;
      wp.deploy = 0;
    }
    poseWing(this.rig, wp, this.stance, bodyTurn(this.bodyPitch, s.roll, this.open));
    this.root.updateMatrixWorld(true);
    const p = s.position;
    if (c && this.open > 0.6) {
      wingCamera(
        this.camera,
        this.rig,
        c,
        this.look,
        this.view,
        this.groundHeight,
        CHASE.canopy,
        EYE,
      );
      return;
    }
    if (this.view === 'first-person') {
      // From the head, wherever the body points.
      pilotEye(this.rig, EYE, this.camera.position);
      this.euler.set(this.look.pitch, this.look.yaw, 0, 'YXZ');
      this.camera.quaternion.setFromEuler(this.euler);
    } else {
      const chase = CHASE.freefall * cameraSettings.chaseDistance;
      const elevation = 0.25 - this.look.pitch;
      const back = chase * Math.cos(elevation);
      const target = new Vector3(p.x, p.y + 1 + 1.5 * this.open, p.z);
      const cam = this.camera.position;
      cam.set(
        target.x + Math.sin(this.look.yaw) * back,
        target.y + chase * Math.sin(elevation),
        target.z + Math.cos(this.look.yaw) * back,
      );
      cam.y = Math.max(cam.y, this.groundHeight(cam.x, cam.z) + 1);
      this.camera.lookAt(target);
    }
  }
}
