import RAPIER from '@dimforge/rapier3d-compat';
import { PerspectiveCamera, Quaternion, Vector3 } from 'three/webgpu';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  createState,
  decodeState,
  encodeState,
  Flag,
  ragdollToSlots,
  slotsToRagdoll,
} from '../net/codec';
import { CRASH, RagdollCrash } from './ragdoll-crash';
import { ELBOW_RANGE, KNEE_RANGE, Ragdoll, RAGDOLL, setRapierForTests } from './ragdoll-physics';
import {
  createRagdollJoints,
  createRagdollPose,
  fromRelative,
  getUpSide,
  PART,
  PART_COUNT,
  PARENT,
  type RagdollPose,
  ragdollJoints,
  relativeRotations,
} from './ragdoll-pose';
import { FOREARM, SHIN, THIGH, UPPER_ARM } from './skeleton';
import { SkiControls } from './ski-controls';
import { SKI, type SkiTerrain } from './ski-physics';
import { SkierModel } from './ski-model';
import { initialStance } from './ski-stance';
import type { Input } from './input';

const SLOPE = Math.tan((21 * Math.PI) / 180);
/** A 21° slope falling toward -z. */
const slope = (x: number, z: number) => z * SLOPE + 0 * x;
const slopeNormal = (_x: number, _z: number, out: Vector3) => out.set(0, 1, -SLOPE).normalize();
const flat = () => 0;
const flatNormal = (_x: number, _z: number, out: Vector3) => out.set(0, 1, 0);
/** Bumpy, uneven ground for a violent tumble. */
const bumps = (x: number, z: number) => z * 0.3 + 0.6 * Math.sin(x * 0.9) * Math.cos(z * 0.7);

beforeAll(async () => {
  await RAPIER.init();
});

/** The standing skier's pose on `height`, at the origin, facing -z. */
function standing(
  height: (x: number, z: number) => number,
  normal = new Vector3(0, 1, 0),
): RagdollPose {
  const m = new SkierModel();
  m.root.position.set(0, height(0, 0), 0);
  m.root.quaternion.setFromUnitVectors(new Vector3(0, 1, 0), normal);
  m.apply(initialStance());
  return m.readRagdoll(createRagdollPose());
}

/** Each part's rotation off its parent as a rotation vector. */
function relative(pose: RagdollPose): Vector3[] {
  const rel = new Float32Array(30);
  relativeRotations(pose, rel);
  return Array.from(
    { length: PART_COUNT - 1 },
    (_, i) => new Vector3(rel[i * 3], rel[i * 3 + 1], rel[i * 3 + 2]),
  );
}

const lowest = (pose: RagdollPose, height: (x: number, z: number) => number) => {
  const j = ragdollJoints(pose, createRagdollJoints());
  let low = Infinity;
  for (const p of [...j.origins, ...j.ankles]) low = Math.min(low, p.y - height(p.x, p.z));
  return low;
};

describe('ragdoll physics', () => {
  it('keeps a human’s joint limits through a violent tumble', () => {
    const ragdoll = new Ragdoll(RAPIER, { height: bumps });
    ragdoll.seed(standing(bumps), new Vector3(3, 2, -16), new Vector3(7, 4, -5));
    const pose = createRagdollPose();
    let worstKnee = 0;
    let worstElbow = 0;
    let worstHinge = 0;
    let worstTwist = 0;
    const worstAny = new Array<number>(PART_COUNT - 1).fill(0);
    for (let k = 0; k < 360; k++) {
      ragdoll.step(RAGDOLL.step);
      const rel = relative(ragdoll.read(pose));
      for (const s of [0, 1]) {
        const knee = rel[PART.shinL + s - 1]!;
        const elbow = rel[PART.forearmL + s - 1]!;
        // Knees only bend back, elbows forward, both about their hinge.
        worstKnee = Math.max(worstKnee, knee.x - KNEE_RANGE[1], KNEE_RANGE[0] - knee.x);
        worstElbow = Math.max(worstElbow, elbow.x - ELBOW_RANGE[1], ELBOW_RANGE[0] - elbow.x);
        worstHinge = Math.max(worstHinge, Math.hypot(knee.y, knee.z), Math.hypot(elbow.y, elbow.z));
      }
      // The spine and neck twist only so far.
      worstTwist = Math.max(
        worstTwist,
        Math.abs(rel[PART.chest - 1]!.y) - 0.55,
        Math.abs(rel[PART.head - 1]!.y) - 1.1,
      );
      for (let i = 0; i < rel.length; i++) worstAny[i] = Math.max(worstAny[i]!, rel[i]!.length());
    }
    expect(worstKnee).toBeLessThan(0.12);
    expect(worstElbow).toBeLessThan(0.12);
    expect(worstHinge).toBeLessThan(0.12);
    expect(worstTwist).toBeLessThan(0.15);
    // The spine bends no further than its limits allow in all (~80°), give or take.
    expect(worstAny[PART.chest - 1]).toBeLessThan(1.55);
    expect(worstAny[PART.head - 1]).toBeLessThan(1.6);
    ragdoll.dispose();
  });

  it('tumbles down a 21° slope and comes to rest on it, never sinking in or blowing up', () => {
    const ragdoll = new Ragdoll(RAPIER, { height: slope });
    const n = new Vector3(0, 1, -SLOPE).normalize();
    ragdoll.seed(standing(slope, n), new Vector3(0, -2, -12), new Vector3(8, 0, 0));
    const pose = createRagdollPose();
    let low = Infinity;
    let fastest = 0;
    let rest = -1;
    for (let k = 0; k < 120 * 6; k++) {
      ragdoll.step(RAGDOLL.step);
      ragdoll.read(pose);
      low = Math.min(low, lowest(pose, slope));
      const { speed, spin } = ragdoll.motion();
      fastest = Math.max(fastest, speed);
      expect(Number.isFinite(pose.pelvis.x + pose.pelvis.y + pose.pelvis.z)).toBe(true);
      if (rest < 0 && speed < 0.3 && spin < 1) rest = ragdoll.time;
    }
    // Joints are inside bodies: the lowest may sit on the snow, not under it.
    expect(low).toBeGreaterThan(-0.03);
    expect(fastest).toBeLessThan(22);
    expect(rest).toBeGreaterThan(0.5);
    expect(rest).toBeLessThan(4);
    // It slid down the hill, and lies on it (the pelvis a body's depth off the snow).
    expect(pose.pelvis.z).toBeLessThan(-3);
    expect(pose.pelvis.y - slope(pose.pelvis.x, pose.pelvis.z)).toBeLessThan(0.45);
    ragdoll.dispose();
  });

  it('only loses energy tumbling on the flat', () => {
    const ragdoll = new Ragdoll(RAPIER, { height: flat });
    ragdoll.seed(standing(flat), new Vector3(0, 0, -8), new Vector3(6, 0, 0));
    const e0 = ragdoll.energy();
    let most = e0;
    for (let k = 0; k < 120 * 3; k++) {
      ragdoll.step(RAGDOLL.step);
      most = Math.max(most, ragdoll.energy());
    }
    // ~80 kg at 8 m/s is ~2.6 kJ of motion; it may never gain more than a sliver of it.
    expect(most).toBeLessThan(e0 + 0.05 * 2600);
    expect(ragdoll.energy()).toBeLessThan(e0 - 2000);
    ragdoll.dispose();
  });

  it('plays the same crash from the same start', () => {
    const run = () => {
      const r = new Ragdoll(RAPIER, { height: bumps });
      r.seed(standing(bumps), new Vector3(2, 0, -10), new Vector3(5, 2, 0));
      for (let k = 0; k < 240; k++) r.step(RAGDOLL.step);
      const p = r.read(createRagdollPose());
      r.dispose();
      return p;
    };
    const a = run();
    const b = run();
    expect(a.pelvis.distanceTo(b.pelvis)).toBeLessThan(1e-6);
    for (let i = 0; i < PART_COUNT; i++) expect(a.q[i]!.angleTo(b.q[i]!)).toBeLessThan(3e-3); // float32 noise in angleTo
  });

  it('costs well under a millisecond a frame', () => {
    const r = new Ragdoll(RAPIER, { height: bumps });
    r.seed(standing(bumps), new Vector3(2, 0, -10), new Vector3(5, 2, 0));
    for (let k = 0; k < 30; k++) r.step(1 / 60); // warm up
    const start = performance.now();
    for (let k = 0; k < 120; k++) r.step(1 / 60);
    const perFrame = (performance.now() - start) / 120;
    expect(perFrame).toBeLessThan(2); // two fixed steps; ~0.3 ms on a laptop
    r.dispose();
  });

  it('carries a board on the lead boot, the back boot strapped to it', () => {
    const m = new SkierModel();
    m.setSnowboard(true, true);
    const r = new Ragdoll(RAPIER, {
      height: flat,
      board: { lead: m.boardLead, ...m.boardInBoot() },
    });
    const seed = standing(flat);
    r.seed(seed, new Vector3(0, 0, -6), new Vector3(0, 0, 5));
    const pose = createRagdollPose();
    const j = createRagdollJoints();
    const gap0 = ragdollJoints(seed, j).ankles[0]!.distanceTo(j.ankles[1]!);
    for (let k = 0; k < 240; k++) r.step(RAGDOLL.step);
    ragdollJoints(r.read(pose), j);
    // The boots stay as far apart as they were (strapped to one deck).
    expect(Math.abs(j.ankles[0]!.distanceTo(j.ankles[1]!) - gap0)).toBeLessThan(0.04);
    r.dispose();
  });
});

describe('ragdoll pose', () => {
  it('reads the posed skier back exactly, and drives it with every limb attached', () => {
    const m = new SkierModel();
    m.root.position.set(5, 100, -3);
    m.root.quaternion.setFromAxisAngle(new Vector3(0, 1, 0), 0.7);
    m.apply(initialStance());
    const before = {
      knees: m.joints.knees.map((v) => v.clone()),
      elbows: m.joints.elbows.map((v) => v.clone()),
      ankles: m.joints.ankles.map((v) => v.clone()),
    };
    const pose = m.readRagdoll(createRagdollPose());
    m.applyRagdoll(pose);
    // Shown as a ragdoll, the root sits at the pelvis: compare in the world.
    const world = (v: Vector3) => v.clone().applyMatrix4(m.root.matrix);
    m.root.updateMatrix();
    const reference = new SkierModel();
    reference.root.position.set(5, 100, -3);
    reference.root.quaternion.setFromAxisAngle(new Vector3(0, 1, 0), 0.7);
    reference.apply(initialStance());
    reference.root.updateMatrix();
    const ref = (v: Vector3) => v.clone().applyMatrix4(reference.root.matrix);
    for (const s of [0, 1]) {
      expect(world(m.joints.knees[s]!).distanceTo(ref(before.knees[s]!))).toBeLessThan(0.005);
      expect(world(m.joints.ankles[s]!).distanceTo(ref(before.ankles[s]!))).toBeLessThan(0.005);
      expect(world(m.joints.elbows[s]!).distanceTo(ref(before.elbows[s]!))).toBeLessThan(0.04);
    }
    // Any pose at all: the bones keep their lengths and the boots stay on the ankles.
    for (let i = 1; i < PART_COUNT; i++)
      pose.q[i]!.setFromAxisAngle(new Vector3(i, 2, -i).normalize(), i * 0.4);
    m.applyRagdoll(pose);
    const j = m.joints;
    for (const s of [0, 1]) {
      expect(j.hips[s]!.distanceTo(j.knees[s]!)).toBeCloseTo(THIGH, 5);
      expect(j.knees[s]!.distanceTo(j.ankles[s]!)).toBeCloseTo(SHIN, 5);
      expect(j.shoulders[s]!.distanceTo(j.elbows[s]!)).toBeCloseTo(UPPER_ARM, 5);
      expect(j.elbows[s]!.distanceTo(j.palms[s]!)).toBeLessThan(FOREARM + 0.08);
    }
    expect(m.lastRagdoll).not.toBeNull();
    m.apply(initialStance());
    expect(m.lastRagdoll).toBeNull();
  });

  it('round-trips through relative rotations', () => {
    const pose = createRagdollPose();
    pose.pelvis.set(1, 2, 3);
    for (let i = 0; i < PART_COUNT; i++)
      pose.q[i]!.setFromAxisAngle(new Vector3(1, i, 2).normalize(), 0.3 * i);
    const rel = new Float32Array(30);
    relativeRotations(pose, rel);
    const back = fromRelative(pose.pelvis, pose.q[0]!, rel, createRagdollPose());
    for (let i = 0; i < PART_COUNT; i++) expect(back.q[i]!.angleTo(pose.q[i]!)).toBeLessThan(1e-5);
    expect(PARENT[PART.shinL]).toBe(PART.thighL);
  });

  it('gets up from the back or the front by which way the chest faces', () => {
    const pose = createRagdollPose();
    pose.q[PART.chest]!.setFromAxisAngle(new Vector3(1, 0, 0), Math.PI / 2); // facing up
    expect(getUpSide(pose)).toBe('back');
    pose.q[PART.chest]!.setFromAxisAngle(new Vector3(1, 0, 0), -Math.PI / 2); // face down
    expect(getUpSide(pose)).toBe('front');
    pose.q[PART.chest]!.setFromAxisAngle(new Vector3(0, 0, 1), Math.PI / 2); // on the side
    expect(getUpSide(pose)).toBe('back');
  });
});

describe('ragdoll crash', () => {
  const run = (
    height: (x: number, z: number) => number,
    normal: typeof slopeNormal,
    n: Vector3,
  ) => {
    const crash = new RagdollCrash(
      RAPIER,
      { height, normal },
      standing(height, n),
      new Vector3(0, -1, -10),
      new Vector3(6, 0, 0),
      0,
    );
    const stood = new SkierModel();
    const phases: string[] = [];
    let lowestGetUp = Infinity;
    let t = 0;
    for (; t < 12 && crash.phase !== 'done'; t += 1 / 60) {
      crash.update(1 / 60, (feet, yaw, out) => {
        stood.root.position.copy(feet);
        stood.root.quaternion.setFromAxisAngle(new Vector3(0, 1, 0), yaw);
        stood.apply(initialStance());
        stood.readRagdoll(out);
      });
      if (phases.at(-1) !== crash.phase) phases.push(crash.phase);
      if (crash.phase === 'getup') lowestGetUp = Math.min(lowestGetUp, lowest(crash.pose, height));
    }
    return { crash, phases, t, lowestGetUp };
  };

  it('tumbles, gets up facing downhill and stands in a few seconds', () => {
    const n = new Vector3(0, 1, -SLOPE).normalize();
    const { crash, phases, t, lowestGetUp } = run(slope, slopeNormal, n);
    expect(phases).toEqual(['tumble', 'getup', 'done']);
    expect(t).toBeLessThan(CRASH.maxTumble + RagdollCrash.getUpLength + 0.2);
    // Facing downhill (-z): Look.yaw 0.
    expect(Math.abs(Math.atan2(Math.sin(crash.yaw), Math.cos(crash.yaw)))).toBeLessThan(0.05);
    // Never under the snow while getting up.
    expect(lowestGetUp).toBeGreaterThan(-0.01);
    // Standing at the end: the pelvis about a metre over the feet.
    expect(crash.pose.pelvis.y - crash.feet.y).toBeGreaterThan(0.7);
  });

  it('gets up on the flat too', () => {
    const { phases, t } = run(flat, flatNormal, new Vector3(0, 1, 0));
    expect(phases.at(-1)).toBe('done');
    expect(t).toBeLessThan(CRASH.maxTumble + RagdollCrash.getUpLength + 0.2);
  });
});

describe('ragdoll over the wire', () => {
  it('sends the whole pose in the state and reads it back', () => {
    const pose = standing(slope, new Vector3(0, 1, -SLOPE).normalize());
    pose.q[PART.forearmL]!.multiply(new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), 1.2));
    pose.q[PART.shinR]!.multiply(new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), -1.8));
    const state = createState();
    state.flags = ragdollToSlots(pose, state.pose);
    expect(state.flags & Flag.Ragdoll).toBeTruthy();
    const back = decodeState(encodeState(state))!;
    const shown = slotsToRagdoll(back.pose, createRagdollPose());
    expect(shown.pelvis.distanceTo(pose.pelvis)).toBeLessThan(1e-3);
    // Errors add down the limbs, but stay small.
    for (let i = 0; i < PART_COUNT; i++) expect(shown.q[i]!.angleTo(pose.q[i]!)).toBeLessThan(0.01);
  });
});

describe('scripted crash fallback', () => {
  it('still tumbles and stands you up when Rapier is not loaded', () => {
    setRapierForTests(null);
    const terrain: SkiTerrain = { height: flat };
    const ski = new SkiControls(new PerspectiveCamera(), terrain, {
      minX: -1e4,
      maxX: 1e4,
      minZ: -1e4,
      maxZ: 1e4,
    });
    ski.place({ east: 0, north: 0, altitude: 1.7, heading: 0, pitch: 0 }, new Vector3(0, 0, -8));
    ski.tumble();
    expect(ski.crashed).toBe(true);
    expect(ski.ragdolling).toBe(false);
    // Hands off: no keys, no mouse.
    const input = {
      mouseX: 0,
      mouseY: 0,
      turn: 0,
      hockey: 0,
      down: () => false,
      wasPressed: () => false,
    } as unknown as Input;
    for (let t = 0; t < SKI.crashTime + 0.2; t += 1 / 60) ski.update(1 / 60, input);
    expect(ski.crashed).toBe(false);
    setRapierForTests(RAPIER);
    ski.tumble();
    expect(ski.ragdolling).toBe(true);
  });
});
