// The ragdoll on Rapier: eleven bodies (pelvis, chest, head, upper arms, forearms, thighs and
// shins, the boots and skis or the board rigid on the shins) joined with a human's limits
// (knees and elbows hinge one way, hips and shoulders swing in cones, the spine and neck
// twist a little), tumbling on a heightfield patch of the snow round it that's rebuilt as it
// slides. Fixed 1/120 s steps, so a crash plays the same from the same start.
import type RAPIER_NS from '@dimforge/rapier3d-compat';
import { Quaternion, Vector3 } from 'three/webgpu';

import {
  ANKLE_END,
  bootFrame,
  createRagdollPose,
  createRagdollJoints,
  ORIGIN,
  PARENT,
  PART,
  PART_COUNT,
  type RagdollPose,
  ragdollJoints,
  SIDE,
} from './ragdoll-pose';
import { ANKLE_IN_BOOT, FOREARM, SHIN, THIGH, UPPER_ARM } from './skeleton';

export type Rapier = typeof RAPIER_NS;
type World = RAPIER_NS.World;
type RigidBody = RAPIER_NS.RigidBody;
type Collider = RAPIER_NS.Collider;

export const RAGDOLL = {
  step: 1 / 120,
  /** Most steps a frame (a long frame is slowed down rather than stepped in one go). */
  maxSteps: 12,
  gravity: 9.81,
  /** The heightfield patch: samples a side and their spacing (m); rebuilt this far off centre. */
  patch: 33,
  cell: 0.75,
  rebuildAt: 6,
  /** Jacket on snow, and a ski or board's base. */
  friction: 0.55,
  skiFriction: 0.12,
  restitution: 0.05,
  linearDamping: 0.05,
  angularDamping: 0.6,
  /**
   * Self-arrest: after `arrestFrom` s of tumbling the skier digs in, the damping rising to
   * `arrestDamping` /s over `arrestOver` s, and, while the body is on the snow (pelvis within
   * `arrestNear` m of it), a braking deceleration up to `arrestDecel` m/s² (more than gravity
   * along a 35° slope): damping alone left a body sliding at ~1 m/s down 30°+ for ever.
   */
  arrestFrom: 1.4,
  arrestOver: 1.2,
  arrestDamping: 4,
  arrestDecel: 7,
  arrestNear: 0.6,
  /** Velocity change in a step over this (beyond gravity's) is an impact (m/s). */
  impact: 1.2,
};

/** Collision groups (membership << 16 | filter): body parts only touch the snow. */
const BODY_GROUPS = (0x0001 << 16) | 0x0002;
const SNOW_GROUPS = (0x0002 << 16) | 0x0001;

/** Masses (kg): ~80 kg with boots and skis. */
const MASS = [12, 26, 5, 2.4, 2.4, 1.9, 1.9, 9, 9, 6, 6];

/** Joint limits relative to the parent (rad): x flexes (+ forward), y twists, z swings out. */
interface Limits {
  x: [number, number];
  y: [number, number];
  z: [number, number];
}
const sym = (a: number): [number, number] => [-a, a];
/** Out to the side: + for a right limb, mirrored for a left one. */
const out = (side: number, inward: number, outward: number): [number, number] =>
  side > 0 ? [-inward, outward] : [-outward, inward];
function limitsFor(part: number): Limits | 'knee' | 'elbow' {
  const side = SIDE[part]!;
  switch (part) {
    case PART.chest:
      return { x: [-1.1, 0.45], y: sym(0.55), z: sym(0.5) };
    case PART.head:
      return { x: [-0.7, 0.6], y: sym(1.1), z: sym(0.5) };
    case PART.upperArmL:
    case PART.upperArmR:
      return { x: [-0.9, 2.6], y: sym(1.1), z: out(side, 0.35, 2.4) };
    case PART.thighL:
    case PART.thighR:
      return { x: [-0.45, 2.2], y: sym(0.6), z: out(side, 0.3, 1.0) };
    case PART.shinL:
    case PART.shinR:
      return 'knee';
    default:
      return 'elbow';
  }
}
/** Knees bend back (shin rotating -x off the thigh), elbows forward (+x). */
export const KNEE_RANGE: [number, number] = [-2.5, 0.02];
export const ELBOW_RANGE: [number, number] = [-0.02, 2.6];

export interface RagdollOptions {
  /** The snow's height (parks included). */
  height: (x: number, z: number) => number;
  /**
   * On a board: which shin is the lead one (the deck is rigid on it) and the deck's frame in
   * that boot's frame (position, orientation), plus its length and width (m).
   */
  board?: { lead: 0 | 1; position: Vector3; q: Quaternion; length: number; width: number };
  /** Ski length (m). */
  skiLength?: number;
}

/** A body part hitting something this step: which, and how hard (m/s of velocity change). */
export interface Impact {
  part: number;
  speed: number;
}

const tv = new Vector3();
const tv2 = new Vector3();
const tq = new Quaternion();
const joints = createRagdollJoints();

export class Ragdoll {
  readonly world: World;
  private readonly bodies: RigidBody[] = [];
  private terrain: Collider | null = null;
  private readonly centre = new Vector3(Infinity, 0, Infinity);
  private readonly heights: Float32Array;
  private accumulator = 0;
  /** Seconds of simulation so far. */
  time = 0;
  /** Impacts in the last `step` call (strongest per part). */
  readonly impacts: Impact[] = [];
  private readonly before: Vector3[] = Array.from({ length: PART_COUNT }, () => new Vector3());
  /** Wall-clock cost of the last `step` call (ms). */
  lastCost = 0;
  /** Fixed steps taken by the last `step`. */
  lastSteps = 0;

  constructor(
    private readonly R: Rapier,
    private readonly options: RagdollOptions,
  ) {
    const g = RAGDOLL.gravity;
    this.world = new R.World({ x: 0, y: -g, z: 0 });
    this.world.timestep = RAGDOLL.step;
    // Enough iterations that knees and elbows stay on their hinges through a hard impact
    // (8 let them bend 0.4 rad sideways for a frame); ~0.2 ms a step.
    this.world.numSolverIterations = 16;
    this.world.numInternalPgsIterations = 2;
    this.heights = new Float32Array(RAGDOLL.patch * RAGDOLL.patch);
  }

  /** Put the bodies at `pose`, moving with `velocity` plus a spin `spin` (rad/s, world) about the centre of mass. */
  seed(pose: RagdollPose, velocity: Vector3, spin: Vector3 = new Vector3()): void {
    const R = this.R;
    const world = this.world;
    ragdollJoints(pose, joints);
    this.updateTerrain(pose.pelvis, true);
    // The centre of mass, for the spin.
    const com = new Vector3();
    let mass = 0;
    for (let i = 0; i < PART_COUNT; i++) {
      com.addScaledVector(joints.origins[i]!, MASS[i]!);
      mass += MASS[i]!;
    }
    com.divideScalar(mass);
    const groups = BODY_GROUPS;
    const skiLength = this.options.skiLength ?? 1.78;
    const board = this.options.board;
    for (let i = 0; i < PART_COUNT; i++) {
      const p = joints.origins[i]!;
      const q = pose.q[i]!;
      const v = tv.copy(spin).cross(tv2.copy(p).sub(com)).add(velocity);
      const body = world.createRigidBody(
        R.RigidBodyDesc.dynamic()
          .setTranslation(p.x, p.y, p.z)
          .setRotation({ x: q.x, y: q.y, z: q.z, w: q.w })
          .setLinvel(v.x, v.y, v.z)
          .setAngvel({ x: spin.x, y: spin.y, z: spin.z })
          .setLinearDamping(RAGDOLL.linearDamping)
          .setAngularDamping(RAGDOLL.angularDamping)
          .setCcdEnabled(true)
          .setCanSleep(false),
      );
      const add = (
        desc: RAPIER_NS.ColliderDesc,
        mass: number,
        at: Vector3,
        rot?: Quaternion,
        friction = RAGDOLL.friction,
      ) => {
        desc
          .setTranslation(at.x, at.y, at.z)
          .setMass(mass)
          .setFriction(friction)
          .setRestitution(RAGDOLL.restitution)
          .setCollisionGroups(groups);
        if (rot) desc.setRotation({ x: rot.x, y: rot.y, z: rot.z, w: rot.w });
        world.createCollider(desc, body);
      };
      const m = MASS[i]!;
      switch (i) {
        case PART.pelvis:
          add(R.ColliderDesc.roundCuboid(0.11, 0.06, 0.07, 0.04), m, tv.set(0, -0.02, 0.01));
          break;
        case PART.chest:
          add(R.ColliderDesc.roundCuboid(0.12, 0.13, 0.06, 0.06), m, tv.set(0, 0.29, 0.0));
          break;
        case PART.head:
          add(R.ColliderDesc.ball(0.13), m, tv.set(0, 0.01, -0.01));
          break;
        case PART.upperArmL:
        case PART.upperArmR:
          add(R.ColliderDesc.capsule(UPPER_ARM / 2 - 0.06, 0.055), m, tv.set(0, -UPPER_ARM / 2, 0));
          break;
        case PART.forearmL:
        case PART.forearmR:
          add(
            R.ColliderDesc.capsule(FOREARM / 2 - 0.02, 0.05),
            m,
            tv.set(0, -FOREARM / 2 - 0.03, 0),
          );
          break;
        case PART.thighL:
        case PART.thighR:
          add(R.ColliderDesc.capsule(THIGH / 2 - 0.08, 0.08), m, tv.set(0, -THIGH / 2, 0));
          break;
        default: {
          // Shin, with the boot and the ski (or the board) rigid on it.
          add(
            R.ColliderDesc.capsule(SHIN / 2 - 0.08, 0.065),
            m * 0.35,
            tv.set(0, -SHIN / 2 + 0.03, 0),
          );
          const side = i - PART.shinL;
          // The boot's frame in the shin's: the ankle at the shin's end, leaning FOOT_LEAN.
          const bootQ = tq
            .copy(pose.q[i]!)
            .invert()
            .multiply(bootQuat(pose, side as 0 | 1));
          const inBoot = (x: number, y: number, z: number) =>
            new Vector3(x, y, z).sub(ANKLE_IN_BOOT).applyQuaternion(bootQ).add(ANKLE_END);
          add(R.ColliderDesc.cuboid(0.055, 0.09, 0.15), m * 0.3, inBoot(0, 0.1, 0.01), bootQ);
          if (board) {
            if (side === board.lead) {
              const at = board.position
                .clone()
                .add(new Vector3(0, 0.012, 0).applyQuaternion(board.q));
              const deckQ = bootQ.clone().multiply(board.q);
              const pos = inBoot(0, 0, 0).add(at.applyQuaternion(bootQ));
              add(
                R.ColliderDesc.cuboid(board.width / 2, 0.012, board.length / 2 - 0.05),
                m * 0.35 + 2,
                pos,
                deckQ,
                RAGDOLL.skiFriction,
              );
            }
          } else {
            add(
              R.ColliderDesc.cuboid(0.045, 0.012, skiLength / 2 - 0.08),
              m * 0.35,
              inBoot(0, 0.012, -0.06),
              bootQ,
              RAGDOLL.skiFriction,
            );
          }
        }
      }
      this.bodies.push(body);
    }
    // Joints, at each part's origin.
    // Spherical joints' per-axis limits aren't wrapped in the JS API; the raw set has them.
    const raw = (
      world.impulseJoints as unknown as {
        raw: { jointSetLimits(handle: number, axis: number, min: number, max: number): void };
      }
    ).raw;
    for (let i = 1; i < PART_COUNT; i++) {
      const parent = this.bodies[PARENT[i]!]!;
      const child = this.bodies[i]!;
      const a = ORIGIN[i]!;
      const limits = limitsFor(i);
      const anchor1 = { x: a.x, y: a.y, z: a.z };
      const anchor2 = { x: 0, y: 0, z: 0 };
      if (limits === 'knee' || limits === 'elbow') {
        const j = world.createImpulseJoint(
          R.JointData.revolute(anchor1, anchor2, { x: 1, y: 0, z: 0 }),
          parent,
          child,
          true,
        ) as RAPIER_NS.RevoluteImpulseJoint;
        const [lo, hi] = limits === 'knee' ? KNEE_RANGE : ELBOW_RANGE;
        j.setLimits(lo, hi);
        j.setContactsEnabled(false);
      } else {
        const j = world.createImpulseJoint(
          R.JointData.spherical(anchor1, anchor2),
          parent,
          child,
          true,
        );
        raw.jointSetLimits(j.handle, R.JointAxis.AngX, limits.x[0], limits.x[1]);
        raw.jointSetLimits(j.handle, R.JointAxis.AngY, limits.y[0], limits.y[1]);
        raw.jointSetLimits(j.handle, R.JointAxis.AngZ, limits.z[0], limits.z[1]);
        j.setContactsEnabled(false);
      }
    }
    // The hips' and shoulders' neighbours overlap where they join: no contacts there either.
    const noContact = (a: number, b: number) => {
      const j = world.createImpulseJoint(
        R.JointData.rope(10, { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }),
        this.bodies[a]!,
        this.bodies[b]!,
        true,
      );
      j.setContactsEnabled(false);
    };
    noContact(PART.chest, PART.thighL);
    noContact(PART.chest, PART.thighR);
    noContact(PART.pelvis, PART.upperArmL);
    noContact(PART.pelvis, PART.upperArmR);
    noContact(PART.chest, PART.head); // already jointed; harmless
    noContact(PART.thighL, PART.thighR);
    if (board) {
      // The back boot is strapped to the deck: a ball joint at its ankle.
      const back = 1 - board.lead;
      const lead = this.bodies[PART.shinL + board.lead]!;
      const ankle = joints.ankles[back]!;
      const local = tv.copy(ankle).sub(joints.origins[PART.shinL + board.lead]!);
      local.applyQuaternion(tq.copy(pose.q[PART.shinL + board.lead]!).invert());
      const j = world.createImpulseJoint(
        R.JointData.spherical({ x: local.x, y: local.y, z: local.z }, ANKLE_END),
        lead,
        this.bodies[PART.shinL + back]!,
        true,
      );
      j.setContactsEnabled(false);
    }
    for (let i = 0; i < PART_COUNT; i++) this.before[i]!.copy(this.bodies[i]!.linvel());
    this.time = 0;
    this.accumulator = 0;
  }

  /** Advance by `dt` in fixed steps. */
  step(dt: number): void {
    const start = performance.now();
    this.impacts.length = 0;
    this.accumulator += dt;
    let steps = 0;
    while (this.accumulator >= RAGDOLL.step - 1e-9 && steps < RAGDOLL.maxSteps) {
      this.accumulator -= RAGDOLL.step;
      this.fixedStep();
      steps++;
    }
    if (steps === RAGDOLL.maxSteps) this.accumulator = 0;
    this.lastCost = performance.now() - start;
    this.lastSteps = steps;
  }

  private fixedStep(): void {
    const t = this.time - RAGDOLL.arrestFrom;
    const arrest = t > 0 ? Math.min(1, t / RAGDOLL.arrestOver) : 0;
    for (const b of this.bodies) {
      b.setLinearDamping(RAGDOLL.linearDamping + arrest * RAGDOLL.arrestDamping);
      b.setAngularDamping(RAGDOLL.angularDamping + arrest * RAGDOLL.arrestDamping);
    }
    this.updateTerrain(tv.copy(this.bodies[0]!.translation() as Vector3), false);
    this.world.step();
    this.time += RAGDOLL.step;
    if (arrest > 0) this.brake(arrest * RAGDOLL.arrestDecel * RAGDOLL.step);
    const g = RAGDOLL.gravity * RAGDOLL.step;
    for (let i = 0; i < PART_COUNT; i++) {
      const v = this.bodies[i]!.linvel();
      const prev = this.before[i]!;
      const dv = Math.hypot(v.x - prev.x, v.y - prev.y + g, v.z - prev.z);
      if (dv > RAGDOLL.impact) {
        const known = this.impacts.find((k) => k.part === i);
        if (known) known.speed = Math.max(known.speed, dv);
        else this.impacts.push({ part: i, speed: dv });
      }
      prev.set(v.x, v.y, v.z);
    }
  }

  /** Take up to `dv` m/s off the whole body's velocity while it's lying on the snow. */
  private brake(dv: number): void {
    const p = this.bodies[0]!.translation();
    if (p.y - this.options.height(p.x, p.z) > RAGDOLL.arrestNear) return;
    let mass = 0;
    tv.set(0, 0, 0);
    for (let i = 0; i < PART_COUNT; i++) {
      const v = this.bodies[i]!.linvel();
      tv.x += v.x * MASS[i]!;
      tv.y += v.y * MASS[i]!;
      tv.z += v.z * MASS[i]!;
      mass += MASS[i]!;
    }
    tv.divideScalar(mass);
    const speed = tv.length();
    if (speed < 1e-4) return;
    tv.multiplyScalar(-Math.min(1, dv / speed));
    for (const b of this.bodies) {
      const v = b.linvel();
      b.setLinvel({ x: v.x + tv.x, y: v.y + tv.y, z: v.z + tv.z }, true);
    }
  }

  /** A heightfield patch of the snow round `at`, rebuilt once it's slid `rebuildAt` m off centre. */
  private updateTerrain(at: Vector3, force: boolean): void {
    const c = this.centre;
    if (
      !force &&
      Math.abs(at.x - c.x) < RAGDOLL.rebuildAt &&
      Math.abs(at.z - c.z) < RAGDOLL.rebuildAt
    )
      return;
    const n = RAGDOLL.patch;
    const cell = RAGDOLL.cell;
    const cx = Math.round(at.x / cell) * cell;
    const cz = Math.round(at.z / cell) * cell;
    c.set(cx, 0, cz);
    const half = ((n - 1) / 2) * cell;
    let base = Infinity;
    const h = this.heights;
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        // Column-major: row i runs along z, column j along x.
        const y = this.options.height(cx - half + j * cell, cz - half + i * cell);
        h[i + j * n] = y;
        if (y < base) base = y;
      }
    }
    for (let k = 0; k < h.length; k++) h[k] = h[k]! - base;
    if (this.terrain) this.world.removeCollider(this.terrain, false);
    const desc = this.R.ColliderDesc.heightfield(
      n - 1,
      n - 1,
      h,
      { x: 2 * half, y: 1, z: 2 * half },
      // Without this, skis catch on the edges between the patch's triangles even on a plane.
      this.R.HeightFieldFlags.FIX_INTERNAL_EDGES,
    )
      .setTranslation(cx, base, cz)
      .setFriction(RAGDOLL.friction)
      .setRestitution(RAGDOLL.restitution)
      .setCollisionGroups(SNOW_GROUPS);
    this.terrain = this.world.createCollider(desc);
  }

  /** The pose now: the pelvis body's place and every body's orientation. */
  read(out: RagdollPose): RagdollPose {
    const t = this.bodies[0]!.translation();
    out.pelvis.set(t.x, t.y, t.z);
    for (let i = 0; i < PART_COUNT; i++) {
      const r = this.bodies[i]!.rotation();
      out.q[i]!.set(r.x, r.y, r.z, r.w);
    }
    return out;
  }

  /** A part's linear velocity (world). */
  velocity(part: number, out: Vector3): Vector3 {
    const v = this.bodies[part]!.linvel();
    return out.set(v.x, v.y, v.z);
  }

  /** A part's origin (world). */
  position(part: number, out: Vector3): Vector3 {
    const t = this.bodies[part]!.translation();
    return out.set(t.x, t.y, t.z);
  }

  /** Fastest any part moves (m/s) and spins (rad/s). */
  motion(): { speed: number; spin: number } {
    let speed = 0;
    let spin = 0;
    for (const b of this.bodies) {
      const v = b.linvel();
      const w = b.angvel();
      speed = Math.max(speed, Math.hypot(v.x, v.y, v.z));
      spin = Math.max(spin, Math.hypot(w.x, w.y, w.z));
    }
    return { speed, spin };
  }

  /** Kinetic plus potential energy (J), for tests. */
  energy(): number {
    let e = 0;
    for (let i = 0; i < PART_COUNT; i++) {
      const b = this.bodies[i]!;
      const v = b.linvel();
      const w = b.angvel();
      const m = b.mass();
      const c = b.worldCom();
      // The angular part, roughly (a solid of the part's size spinning).
      const inertia = b.principalInertia();
      e += 0.5 * m * (v.x * v.x + v.y * v.y + v.z * v.z);
      e += 0.5 * ((inertia.x + inertia.y + inertia.z) / 3) * (w.x * w.x + w.y * w.y + w.z * w.z);
      e += m * RAGDOLL.gravity * c.y;
    }
    return e;
  }

  dispose(): void {
    this.world.free();
    this.bodies.length = 0;
    this.terrain = null;
  }
}

/** The boot's orientation on a shin in `pose` (world). */
function bootQuat(pose: RagdollPose, side: 0 | 1): Quaternion {
  const q = new Quaternion();
  bootFrame(pose, ragdollJoints(pose, createRagdollJoints()), side, q, new Vector3());
  return q;
}

let rapier: Rapier | null = null;
let loading: Promise<Rapier | null> | null = null;

/**
 * Load Rapier's WASM (once, lazily: nothing pays for it until the world's loaded). Resolves
 * to null if it can't be loaded, and crashes then stay scripted.
 */
export function loadRapier(): Promise<Rapier | null> {
  loading ??= import('@dimforge/rapier3d-compat')
    .then(async (m) => {
      const R = (m.default ?? m) as Rapier;
      await R.init();
      warmUp(R);
      rapier = R;
      return R;
    })
    .catch((e: unknown) => {
      console.warn('Ragdoll physics unavailable, crashes stay scripted:', e);
      return null;
    });
  return loading;
}

/**
 * Tumble a throwaway ragdoll for a few steps, so the WASM's first-use costs (~60 ms in
 * Chrome: compiling and growing memory) are paid at load, not on the frame you crash.
 */
function warmUp(R: Rapier): void {
  const start = performance.now();
  const r = new Ragdoll(R, { height: () => 0 });
  const pose = createRagdollPose();
  pose.pelvis.set(0, 1, 0);
  r.seed(pose, new Vector3(2, 0, -3), new Vector3(3, 0, 1));
  for (let i = 0; i < 6; i++) r.step(RAGDOLL.step * 2);
  r.dispose();
  warmUpCost = performance.now() - start;
}

/** How long the warm-up took (ms). */
export let warmUpCost = 0;

/** Rapier, if it's loaded. */
export function rapierReady(): Rapier | null {
  return rapier;
}

/** For tests: pretend it failed to load (or put it back). */
export function setRapierForTests(R: Rapier | null): void {
  rapier = R;
}
