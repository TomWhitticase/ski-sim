// A ragdoll's pose: the pelvis's position and the world orientation of each of the skier's
// eleven body parts (pelvis, chest, head, upper arms, forearms, thighs, shins with the boot
// and ski, or the board, rigid on them). Pure: forward kinematics to the joints, the pose
// read back off the posed model, blending, the relative rotations sent to other players, the
// get-up's key poses and which way up the skier lies. The physics is `ragdoll-physics.ts`.
import { Matrix4, Quaternion, Vector3 } from 'three/webgpu';

import {
  ANKLE_IN_BOOT,
  FOREARM,
  HEAD_POSITION,
  HIP,
  SHIN,
  SHOULDER,
  THIGH,
  UPPER_ARM,
} from './skeleton';

export const PART = {
  pelvis: 0,
  chest: 1,
  head: 2,
  upperArmL: 3,
  upperArmR: 4,
  forearmL: 5,
  forearmR: 6,
  thighL: 7,
  thighR: 8,
  shinL: 9,
  shinR: 10,
} as const;
export const PART_COUNT = 11;
/** Each part's parent (the pelvis is the root). */
export const PARENT = [-1, 0, 1, 1, 1, 3, 4, 0, 0, 7, 8] as const;
/** Which side a limb is on (-1 left, 1 right, 0 the trunk). */
export const SIDE = [0, 0, 0, -1, 1, -1, 1, -1, 1, -1, 1] as const;
/**
 * Where each part's origin (the joint it hangs from) is in its parent's frame. At rest every
 * part is aligned with its parent (standing straight, arms hanging, -z forward, +x right),
 * so a joint's rotation is the part's orientation relative to its parent's.
 */
export const ORIGIN: readonly Vector3[] = [
  new Vector3(),
  new Vector3(), // the chest pivots at the pelvis, as in the posed model
  HEAD_POSITION.clone(),
  new Vector3(-SHOULDER.x, SHOULDER.y, SHOULDER.z),
  new Vector3(SHOULDER.x, SHOULDER.y, SHOULDER.z),
  new Vector3(0, -UPPER_ARM, 0),
  new Vector3(0, -UPPER_ARM, 0),
  new Vector3(-HIP.x, HIP.y, HIP.z),
  new Vector3(HIP.x, HIP.y, HIP.z),
  new Vector3(0, -THIGH, 0),
  new Vector3(0, -THIGH, 0),
];
/** The far end of each limb's last part: the hand on a forearm, the ankle on a shin. */
export const HAND_END = new Vector3(0, -FOREARM, 0);
export const ANKLE_END = new Vector3(0, -SHIN, 0);
/**
 * The boot (and ski) is rigid on the shin, which leans forward in it by this much (rad), as a
 * stiff ski boot holds it. `bootQ = shinQ · FOOT_REL`.
 */
export const FOOT_LEAN = 0.3;
const X = new Vector3(1, 0, 0);
const Y = new Vector3(0, 1, 0);
const Z = new Vector3(0, 0, 1);
export const FOOT_REL = new Quaternion().setFromAxisAngle(X, FOOT_LEAN);
/** A pole in the fist: square to the forearm, swept back a little (forearm frame). */
export const POLE_REL = new Quaternion().setFromAxisAngle(X, -Math.PI / 2 + 0.35);

export interface RagdollPose {
  /** The pelvis joint (world m). */
  pelvis: Vector3;
  /** Each part's orientation (world), by `PART`. */
  q: Quaternion[];
}

export function createRagdollPose(): RagdollPose {
  return { pelvis: new Vector3(), q: Array.from({ length: PART_COUNT }, () => new Quaternion()) };
}

export function copyRagdollPose(from: RagdollPose, to: RagdollPose): RagdollPose {
  to.pelvis.copy(from.pelvis);
  for (let i = 0; i < PART_COUNT; i++) to.q[i]!.copy(from.q[i]!);
  return to;
}

/** Blend at `t` (0 = a, 1 = b): the pelvis along a line, every part the short way round. */
export function blendRagdollPose(
  a: RagdollPose,
  b: RagdollPose,
  t: number,
  out: RagdollPose,
): RagdollPose {
  out.pelvis.lerpVectors(a.pelvis, b.pelvis, t);
  for (let i = 0; i < PART_COUNT; i++) out.q[i]!.slerpQuaternions(a.q[i]!, b.q[i]!, t);
  return out;
}

/** Where every joint is (world), by forward kinematics from the pelvis. */
export interface RagdollJoints {
  /** Each part's origin (its joint), by `PART`. */
  origins: Vector3[];
  hands: Vector3[];
  ankles: Vector3[];
}

export function createRagdollJoints(): RagdollJoints {
  const v = (n: number) => Array.from({ length: n }, () => new Vector3());
  return { origins: v(PART_COUNT), hands: v(2), ankles: v(2) };
}

const tmp = new Vector3();
const tmp2 = new Vector3();
const tq = new Quaternion();
const tq2 = new Quaternion();
const basis = new Matrix4();

export function ragdollJoints(pose: RagdollPose, out: RagdollJoints): RagdollJoints {
  const o = out.origins;
  o[0]!.copy(pose.pelvis);
  for (let i = 1; i < PART_COUNT; i++) {
    const p = PARENT[i]!;
    o[i]!.copy(ORIGIN[i]!).applyQuaternion(pose.q[p]!).add(o[p]!);
  }
  for (let s = 0; s < 2; s++) {
    out.hands[s]!.copy(HAND_END)
      .applyQuaternion(pose.q[PART.forearmL + s]!)
      .add(o[PART.forearmL + s]!);
    out.ankles[s]!.copy(ANKLE_END)
      .applyQuaternion(pose.q[PART.shinL + s]!)
      .add(o[PART.shinL + s]!);
  }
  return out;
}

/** The boot's (ski rig's) orientation and position on a shin (world). */
export function bootFrame(
  pose: RagdollPose,
  joints: RagdollJoints,
  side: 0 | 1,
  q: Quaternion,
  position: Vector3,
): void {
  q.copy(pose.q[PART.shinL + side]!).multiply(FOOT_REL);
  position.copy(ANKLE_IN_BOOT).applyQuaternion(q).negate().add(joints.ankles[side]!);
}

/** The joints of the posed model (its root's frame), as `SkierModel.joints` holds them. */
export interface PosedJoints {
  pelvis: Vector3;
  pelvisQ: Quaternion;
  chestQ: Quaternion;
  hips: Vector3[];
  knees: Vector3[];
  ankles: Vector3[];
  shoulders: Vector3[];
  elbows: Vector3[];
  palms: Vector3[];
}

/**
 * Build the orientation whose -y runs `from` → `to` and whose x is as near `hinge` as it can
 * be (a limb segment, its hinge across it).
 */
function segment(from: Vector3, to: Vector3, hinge: Vector3, out: Quaternion): Quaternion {
  const y = tmp.copy(from).sub(to).normalize();
  const x = tmp2.copy(hinge).addScaledVector(y, -hinge.dot(y));
  if (x.lengthSq() < 1e-8) x.set(1, 0, 0).addScaledVector(y, -y.x);
  x.normalize();
  const z = new Vector3().crossVectors(x, y);
  basis.makeBasis(x, y, z);
  return out.setFromRotationMatrix(basis);
}

/**
 * The ragdoll pose the posed model is showing: `joints` and `headQ` (the head's orientation)
 * and `bootQ` (each ski rig's) in the root's frame, placed by the root's world transform.
 * The thighs and upper arms take their hinge from the knee's and elbow's bend; each shin is
 * the boot's lean turned onto the real knee-to-ankle line, so the skis come out as they were.
 */
export function poseFromJoints(
  rootPosition: Vector3,
  rootQ: Quaternion,
  joints: PosedJoints,
  headQ: Quaternion,
  bootQ: Quaternion[],
  out: RagdollPose,
): RagdollPose {
  out.pelvis.copy(joints.pelvis).applyQuaternion(rootQ).add(rootPosition);
  out.q[PART.pelvis]!.copy(rootQ).multiply(joints.pelvisQ);
  out.q[PART.chest]!.copy(rootQ).multiply(joints.chestQ);
  out.q[PART.head]!.copy(rootQ).multiply(headQ);
  const pelvisX = new Vector3(1, 0, 0).applyQuaternion(joints.pelvisQ);
  const chestX = new Vector3(1, 0, 0).applyQuaternion(joints.chestQ);
  const hinge = new Vector3();
  const d1 = new Vector3();
  const d2 = new Vector3();
  for (let s = 0; s < 2; s++) {
    // Leg: the knee's hinge is square to the plane of the bend (toward +x when it bends
    // forward), biased by the pelvis's x so a straight leg keeps one.
    const hip = joints.hips[s]!;
    const knee = joints.knees[s]!;
    const ankle = joints.ankles[s]!;
    d1.copy(knee).sub(hip);
    d2.copy(ankle).sub(knee);
    hinge.crossVectors(d2, d1).addScaledVector(pelvisX, 0.05);
    segment(hip, knee, hinge, tq);
    out.q[PART.thighL + s]!.copy(rootQ).multiply(tq);
    // Shin: the boot's lean, turned onto the real shin.
    tq.copy(bootQ[s]!).multiply(tq2.copy(FOOT_REL).invert());
    const leanY = new Vector3(0, 1, 0).applyQuaternion(tq);
    const shinY = d2.clone().negate().normalize();
    tq2.setFromUnitVectors(leanY, shinY);
    out.q[PART.shinL + s]!.copy(rootQ).multiply(tq2.multiply(tq));
    // Arm: the elbow bends forward about +x.
    const shoulder = joints.shoulders[s]!;
    const elbow = joints.elbows[s]!;
    const palm = joints.palms[s]!;
    d1.copy(elbow).sub(shoulder);
    d2.copy(palm).sub(elbow);
    hinge.crossVectors(d1, d2).addScaledVector(chestX, 0.05);
    segment(shoulder, elbow, hinge, tq);
    out.q[PART.upperArmL + s]!.copy(rootQ).multiply(tq);
    segment(elbow, palm, hinge, tq);
    out.q[PART.forearmL + s]!.copy(rootQ).multiply(tq);
  }
  return out;
}

/** Values sent for a pose besides the pelvis's position and orientation. */
export const RELATIVE_VALUES = (PART_COUNT - 1) * 3;

/**
 * Each part's rotation relative to its parent as a rotation vector (axis × angle, rad):
 * what other players are sent. Within a human's joint limits, so it's never near ±π.
 */
export function relativeRotations(pose: RagdollPose, out: Float32Array | number[]): void {
  for (let i = 1; i < PART_COUNT; i++) {
    tq.copy(pose.q[PARENT[i]!]!).invert().multiply(pose.q[i]!);
    if (tq.w < 0) tq.set(-tq.x, -tq.y, -tq.z, -tq.w);
    const s = Math.sqrt(tq.x * tq.x + tq.y * tq.y + tq.z * tq.z);
    const angle = 2 * Math.atan2(s, tq.w);
    const k = s > 1e-9 ? angle / s : 2;
    const o = (i - 1) * 3;
    out[o] = tq.x * k;
    out[o + 1] = tq.y * k;
    out[o + 2] = tq.z * k;
  }
}

/** The pose back from the pelvis's place and orientation and `relativeRotations`. */
export function fromRelative(
  pelvis: Vector3,
  pelvisQ: Quaternion,
  rel: ArrayLike<number>,
  out: RagdollPose,
): RagdollPose {
  out.pelvis.copy(pelvis);
  out.q[0]!.copy(pelvisQ).normalize();
  for (let i = 1; i < PART_COUNT; i++) {
    const o = (i - 1) * 3;
    tmp.set(rel[o]!, rel[o + 1]!, rel[o + 2]!);
    const angle = tmp.length();
    if (angle > 1e-9) tq.setFromAxisAngle(tmp.divideScalar(angle), angle);
    else tq.identity();
    out.q[i]!.copy(out.q[PARENT[i]!]!).multiply(tq);
  }
  return out;
}

/** Lying on the back (chest facing the sky) or the front, to get up from. */
export type GetUpSide = 'back' | 'front';

export function getUpSide(pose: RagdollPose): GetUpSide {
  // The chest's forward (-z) pointing down is face down. Ties (on the side) go to the back.
  const facing = tmp.set(0, 0, -1).applyQuaternion(pose.q[PART.chest]!).y;
  return facing < -0.15 ? 'front' : 'back';
}

/**
 * A key pose of the get-up, by joint angles (rad) in a frame on the slope facing downhill:
 * the pelvis's pitch (+ tips back: π/2 lies on the back, head uphill; -π/2 on the front,
 * head downhill), the waist and neck (- bends forward), the hips (+ flexes), knees (+ bends;
 * with the skis on the snow it's worked out so they lie flat), shoulders (+ forward, and out
 * to the side) and elbows (+ bends). `feet`: skis flat on the snow; otherwise the pelvis is
 * `height` above it.
 */
export interface KeySpec {
  pelvisPitch: number;
  waist: number;
  neck: number;
  hip: number;
  hipOut: number;
  knee: number;
  shoulder: number;
  shoulderOut: number;
  elbow: number;
  feet: boolean;
  height: number;
}

export const GET_UP_KEYS: Record<GetUpSide, KeySpec[]> = {
  // On the back, head uphill: sit up with the skis below, hands planted behind the hips, then
  // up over the boots into a crouch.
  back: [
    {
      pelvisPitch: 1.45,
      waist: -0.15,
      neck: -0.45,
      hip: 0.25,
      hipOut: 0.12,
      knee: 0.35,
      shoulder: 0.35,
      shoulderOut: 0.7,
      elbow: 0.4,
      feet: false,
      height: 0.13,
    },
    {
      pelvisPitch: 0.65,
      waist: -0.7,
      neck: -0.2,
      hip: 1.55,
      hipOut: 0.15,
      knee: 0,
      shoulder: -0.55,
      shoulderOut: 0.35,
      elbow: 0.15,
      feet: true,
      height: 0,
    },
    {
      pelvisPitch: -0.25,
      waist: -0.55,
      neck: 0.25,
      hip: 1.45,
      hipOut: 0.08,
      knee: 0,
      shoulder: 0.65,
      shoulderOut: 0.25,
      elbow: 0.7,
      feet: true,
      height: 0,
    },
  ],
  // On the front, head downhill: push up on the hands into a squat over the skis, hands
  // still on the snow ahead, then up into a crouch.
  front: [
    {
      pelvisPitch: -1.48,
      waist: 0.1,
      neck: 0.5,
      hip: 0.1,
      hipOut: 0.1,
      knee: 0.5,
      shoulder: 0.9,
      shoulderOut: 0.55,
      elbow: 1.5,
      feet: false,
      height: 0.14,
    },
    {
      pelvisPitch: -0.95,
      waist: -0.55,
      neck: 0.55,
      hip: 2.05,
      hipOut: 0.2,
      knee: 0,
      shoulder: 1.35,
      shoulderOut: 0.2,
      elbow: 0.1,
      feet: true,
      height: 0,
    },
    {
      pelvisPitch: -0.25,
      waist: -0.55,
      neck: 0.25,
      hip: 1.45,
      hipOut: 0.08,
      knee: 0,
      shoulder: 0.65,
      shoulderOut: 0.25,
      elbow: 0.7,
      feet: true,
      height: 0,
    },
  ],
};

/** The slope frame a get-up happens in: where the skis end up, facing downhill. */
export interface GetUpFrame {
  /** Between the boots, on the snow (world). */
  feet: Vector3;
  /** Facing downhill (Look.yaw convention: 0 faces -z). */
  yaw: number;
  /** The snow's normal there. */
  normal: Vector3;
}

const keyJoints = createRagdollJoints();
const frameQ = new Quaternion();

/**
 * A key pose in `frame`: posed about the pelvis, then put down with the boots between
 * `frame.feet` (skis flat on the snow) or, lying, the pelvis `height` over the snow above it,
 * offset along the frame so the body lies where `lyingAt` says (the rest pose's pelvis).
 */
export function keyPose(
  spec: KeySpec,
  frame: GetUpFrame,
  out: RagdollPose,
  lyingAt?: Vector3,
): RagdollPose {
  frameQ.setFromUnitVectors(Y, frame.normal).multiply(tq.setFromAxisAngle(Y, frame.yaw));
  const q = out.q;
  const rx = (a: number) => tq2.setFromAxisAngle(X, a);
  const rz = (a: number) => new Quaternion().setFromAxisAngle(Z, a);
  q[PART.pelvis]!.copy(frameQ).multiply(rx(spec.pelvisPitch));
  q[PART.chest]!.copy(q[PART.pelvis]!).multiply(rx(spec.waist));
  q[PART.head]!.copy(q[PART.chest]!).multiply(rx(spec.neck));
  // With the skis flat on the snow the boot sets the knee: the shin leans FOOT_LEAN forward
  // of square to the ski.
  const knee = spec.feet ? spec.pelvisPitch + spec.hip + FOOT_LEAN : spec.knee;
  for (let s = 0; s < 2; s++) {
    const side = s === 0 ? -1 : 1;
    q[PART.thighL + s]!.copy(q[PART.pelvis]!)
      .multiply(rz(side * spec.hipOut))
      .multiply(rx(spec.hip));
    q[PART.shinL + s]!.copy(q[PART.thighL + s]!)
      .multiply(rx(-knee))
      .multiply(rz(-side * spec.hipOut));
    q[PART.upperArmL + s]!.copy(q[PART.chest]!)
      .multiply(rz(side * spec.shoulderOut))
      .multiply(rx(spec.shoulder));
    q[PART.forearmL + s]!.copy(q[PART.upperArmL + s]!).multiply(rx(spec.elbow));
  }
  out.pelvis.set(0, 0, 0);
  ragdollJoints(out, keyJoints);
  const inv = tq.copy(frameQ).invert();
  if (spec.feet) {
    // The ski bases' middle, between the boots, on the snow at `frame.feet`.
    const base = new Vector3();
    for (let s = 0; s < 2; s++) {
      bootFrame(out, keyJoints, s as 0 | 1, tq2, tmp);
      base.add(tmp);
    }
    base.multiplyScalar(0.5);
    out.pelvis.copy(frame.feet).sub(base);
  } else {
    const at = lyingAt ?? frame.feet;
    // Along the frame: keep the pelvis where it lies, `height` up off the snow under it.
    const local = tmp.copy(at).sub(frame.feet).applyQuaternion(inv);
    local.y = spec.height;
    out.pelvis.copy(local.applyQuaternion(frameQ)).add(frame.feet);
  }
  return out;
}

/**
 * Where the feet go in a get-up from `rest` (world pelvis), lying on `side`: so the lying key
 * pose's pelvis is where the rest pose's is (head uphill on the back, downhill on the front).
 */
export function getUpFeet(
  rest: Vector3,
  side: GetUpSide,
  yaw: number,
  normal: Vector3,
  out: Vector3,
): Vector3 {
  const frame: GetUpFrame = { feet: new Vector3(), yaw, normal };
  const pose = createRagdollPose();
  // The second key has the skis down: its pelvis-to-feet offset, once the lying pelvis is put
  // where the body lies, says where the feet go.
  keyPose(GET_UP_KEYS[side][1]!, frame, pose);
  const offset = pose.pelvis.clone(); // pelvis relative to the feet at the origin
  frameQ.setFromUnitVectors(Y, normal).multiply(tq.setFromAxisAngle(Y, yaw));
  const along = offset.applyQuaternion(tq.copy(frameQ).invert());
  along.y = 0;
  // Half way between: the lying pose reaches further from the feet than the sitting one.
  along.multiplyScalar(side === 'back' ? 1.4 : 1.2);
  return out.copy(rest).sub(along.applyQuaternion(frameQ));
}

/**
 * Lift the whole pose so no joint is below the snow (`height`): blends between key poses,
 * and between the tumble and the first, can pass through it.
 */
export function keepAboveSnow(
  pose: RagdollPose,
  height: (x: number, z: number) => number,
  clearance = 0.06,
): number {
  ragdollJoints(pose, keyJoints);
  let lift = 0;
  const check = (p: Vector3, r: number) => {
    const d = height(p.x, p.z) + r - p.y;
    if (d > lift) lift = d;
  };
  for (const p of keyJoints.origins) check(p, clearance);
  for (const p of keyJoints.hands) check(p, clearance * 0.6);
  for (let s = 0; s < 2; s++) {
    bootFrame(pose, keyJoints, s as 0 | 1, tq2, tmp);
    check(tmp, 0);
  }
  pose.pelvis.y += lift;
  return lift;
}
