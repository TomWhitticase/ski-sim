// A crash on the ragdoll: the body tumbles on the snow with the crash's momentum until it
// comes to rest (or digs in), then gets up: rolls onto its back or front, lying along the
// fall line, plants (sits up, or pushes up on its hands), crouches over the skis and stands,
// facing downhill, blending into the live standing pose at the end.
import { Vector3 } from 'three/webgpu';

import { type Rapier, Ragdoll, type RagdollOptions } from './ragdoll-physics';
import {
  blendRagdollPose,
  copyRagdollPose,
  createRagdollJoints,
  createRagdollPose,
  GET_UP_KEYS,
  type GetUpSide,
  getUpFeet,
  getUpSide,
  keepAboveSnow,
  keyPose,
  PART,
  type RagdollPose,
  ragdollJoints,
} from './ragdoll-pose';

export const CRASH = {
  /** At rest: every part slower than this (m/s) and spinning slower than this (rad/s)... */
  restSpeed: 0.45,
  restSpin: 1.6,
  /** ...for this long (s). */
  restFor: 0.3,
  /** Never tumbling longer than this (s). */
  maxTumble: 4,
  /** The crash's start speed is capped (m/s): forgiving, and no ragdoll launched across a valley. */
  maxSpeed: 16,
  maxSpin: 9,
  /** The get-up: roll, plant, crouch and stand (s each). */
  getUp: [0.45, 0.5, 0.4, 0.45],
};

export type CrashPhase = 'tumble' | 'getup' | 'done';

const smooth = (t: number) => {
  const x = Math.min(1, Math.max(0, t));
  return x * x * (3 - 2 * x);
};

const tv = new Vector3();

export class RagdollCrash {
  readonly ragdoll: Ragdoll;
  phase: CrashPhase = 'tumble';
  /** What to draw. */
  readonly pose = createRagdollPose();
  /** Where the feet are (on the snow under the pelvis; at the end, between the boots). */
  readonly feet = new Vector3();
  readonly velocity = new Vector3();
  /** Facing downhill at the end (Look.yaw convention). */
  yaw = 0;
  side: GetUpSide = 'back';
  private still = 0;
  private getUpTime = 0;
  private readonly rest = createRagdollPose();
  private readonly keys: RagdollPose[] = [
    createRagdollPose(),
    createRagdollPose(),
    createRagdollPose(),
  ];
  private readonly standing = createRagdollPose();
  private readonly normal = new Vector3(0, 1, 0);
  /** Strongest impact this frame (m/s), 0 if none. */
  impact = 0;
  /** Time since the crash started (s). */
  time = 0;
  private readonly joints = createRagdollJoints();

  constructor(
    R: Rapier,
    private readonly options: RagdollOptions & {
      /** The snow's normal at a point. */
      normal: (x: number, z: number, out: Vector3) => Vector3;
    },
    seed: RagdollPose,
    velocity: Vector3,
    spin: Vector3,
    /** Which way the body faces now (Look.yaw), for getting up on the flat. */
    private readonly heading: number,
  ) {
    this.ragdoll = new Ragdoll(R, options);
    const v = velocity.clone().clampLength(0, CRASH.maxSpeed);
    this.ragdoll.seed(seed, v, spin.clone().clampLength(0, CRASH.maxSpin));
    copyRagdollPose(seed, this.pose);
    this.feet.set(seed.pelvis.x, options.height(seed.pelvis.x, seed.pelvis.z), seed.pelvis.z);
    this.velocity.copy(v);
  }

  /**
   * Advance. `stand` poses the live standing skier at `feet` facing `yaw` into its argument
   * (called only for the get-up's last part).
   */
  update(dt: number, stand: (feet: Vector3, yaw: number, out: RagdollPose) => void): void {
    this.time += dt;
    this.impact = 0;
    if (this.phase === 'tumble') {
      this.ragdoll.step(dt);
      for (const k of this.ragdoll.impacts) this.impact = Math.max(this.impact, k.speed);
      this.ragdoll.read(this.pose);
      const p = this.pose.pelvis;
      this.feet.set(p.x, this.options.height(p.x, p.z), p.z);
      this.ragdoll.velocity(PART.pelvis, this.velocity);
      const { speed, spin } = this.ragdoll.motion();
      this.still = speed < CRASH.restSpeed && spin < CRASH.restSpin ? this.still + dt : 0;
      if (this.still >= CRASH.restFor || this.ragdoll.time >= CRASH.maxTumble) this.startGetUp();
      return;
    }
    if (this.phase === 'done') return;
    this.velocity.set(0, 0, 0);
    this.getUpTime += dt;
    const [roll, plant, crouch, up] = CRASH.getUp as [number, number, number, number];
    let t = this.getUpTime;
    const keys = this.keys;
    if (t < roll) blendRagdollPose(this.rest, keys[0]!, smooth(t / roll), this.pose);
    else if ((t -= roll) < plant)
      blendRagdollPose(keys[0]!, keys[1]!, smooth(t / plant), this.pose);
    else if ((t -= plant) < crouch)
      blendRagdollPose(keys[1]!, keys[2]!, smooth(t / crouch), this.pose);
    else if ((t -= crouch) < up) {
      stand(this.feet, this.yaw, this.standing);
      blendRagdollPose(keys[2]!, this.standing, smooth(t / up), this.pose);
    } else {
      stand(this.feet, this.yaw, this.pose);
      this.phase = 'done';
      return;
    }
    keepAboveSnow(this.pose, this.options.height);
  }

  /** How far into the get-up (s; 0 while tumbling). */
  get getUpElapsed(): number {
    return this.getUpTime;
  }

  /** Total length of the get-up (s). */
  static get getUpLength(): number {
    return CRASH.getUp.reduce((a, b) => a + b, 0);
  }

  /** Lying still (or dug in): work out how to get up, then let go of the physics. */
  private startGetUp(): void {
    this.phase = 'getup';
    this.getUpTime = 0;
    copyRagdollPose(this.pose, this.rest);
    this.side = getUpSide(this.rest);
    const p = this.rest.pelvis;
    const n = this.options.normal(p.x, p.z, this.normal);
    // Downhill; on the flat, whichever way the body lies along.
    const steep = Math.hypot(n.x, n.z);
    if (steep > 0.03) this.yaw = Math.atan2(-n.x, -n.z);
    else {
      ragdollJoints(this.rest, this.joints);
      const head = this.joints.origins[PART.head]!;
      const along = tv.copy(head).sub(p);
      // On the back the head's behind you; on the front, ahead.
      const sign = this.side === 'back' ? -1 : 1;
      this.yaw =
        along.lengthSq() > 1e-4 ? Math.atan2(-sign * along.x, -sign * along.z) : this.heading;
    }
    getUpFeet(p, this.side, this.yaw, n, this.feet);
    this.feet.y = this.options.height(this.feet.x, this.feet.z);
    this.options.normal(this.feet.x, this.feet.z, this.normal);
    const frame = { feet: this.feet, yaw: this.yaw, normal: this.normal };
    const specs = GET_UP_KEYS[this.side];
    for (let k = 0; k < 3; k++) {
      keyPose(specs[k]!, frame, this.keys[k]!, k === 0 ? p : undefined);
      keepAboveSnow(this.keys[k]!, this.options.height);
    }
    this.ragdoll.dispose();
  }

  dispose(): void {
    if (this.phase === 'tumble') this.ragdoll.dispose();
    this.phase = 'done';
  }
}

/** The world spin of a skier rotating about `axis` at `rate` (rad/s). */
export function spinAbout(axis: Vector3, rate: number, out = new Vector3()): Vector3 {
  return out.copy(axis).normalize().multiplyScalar(rate);
}
