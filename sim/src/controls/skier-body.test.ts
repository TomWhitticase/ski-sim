import { Group, Quaternion, Vector3 } from 'three/webgpu';
import { describe, expect, it } from 'vitest';

import { BODY, BONE_NAMES, type BodyPose, SkierBody } from './skier-body';

/** The joints where the geometry was built: limbs hanging straight down. */
function restPose(): BodyPose {
  const sides = [-1, 1];
  const hips = sides.map((s) => new Vector3(s * BODY.hip.x, BODY.hip.y, 0));
  const knees = hips.map((h) => h.clone().setY(h.y - BODY.thigh));
  const shoulders = sides.map((s) => new Vector3(s * BODY.shoulder.x, BODY.shoulder.y, 0));
  const elbows = shoulders.map((h) => h.clone().setY(h.y - BODY.upperArm));
  return {
    pelvis: new Vector3(),
    pelvisQ: new Quaternion(),
    chestQ: new Quaternion(),
    hips,
    knees,
    ankles: knees.map((k) => k.clone().setY(k.y - BODY.shin)),
    shoulders,
    elbows,
    palms: elbows.map((e) => e.clone().setY(e.y - BODY.forearm)),
    hands: [null, null],
  };
}

describe('SkierBody', () => {
  const root = new Group();
  const body = new SkierBody(root);
  const meshes = [body.upper, body.forearms, body.legs];

  it('weights every vertex to at most four real bones, summing to 1', () => {
    for (const mesh of meshes) {
      const index = mesh.geometry.getAttribute('skinIndex');
      const weight = mesh.geometry.getAttribute('skinWeight');
      expect(index.count).toBeGreaterThan(100);
      for (let i = 0; i < index.count; i++) {
        let sum = 0;
        for (let k = 0; k < 4; k++) {
          const w = weight.getComponent(i, k);
          expect(w).toBeGreaterThanOrEqual(0);
          if (w > 0) expect(index.getComponent(i, k)).toBeLessThan(BONE_NAMES.length);
          sum += w;
        }
        expect(sum).toBeCloseTo(1, 5);
      }
    }
  });

  it('is three draw calls on one skeleton, a few thousand triangles in all', () => {
    let triangles = 0;
    for (const mesh of meshes) {
      expect(mesh.skeleton).toBe(body.skeleton);
      triangles += mesh.geometry.getIndex()!.count / 3;
    }
    expect(body.skeleton.bones).toHaveLength(BONE_NAMES.length);
    expect(triangles).toBeLessThan(12000);
  });

  it('posed at the rest joints, reproduces the geometry exactly (bind and pose agree)', () => {
    body.pose(restPose());
    root.updateMatrixWorld(true);
    const v = new Vector3();
    for (const mesh of meshes) {
      const p = mesh.geometry.getAttribute('position');
      let worst = 0;
      for (let i = 0; i < p.count; i++) {
        mesh.getVertexPosition(i, v);
        worst = Math.max(worst, v.distanceTo(new Vector3().fromBufferAttribute(p, i)));
      }
      expect(worst).toBeLessThan(1e-5);
    }
  });

  it('moves rigidly with the whole body (pelvis, chest and limbs turned together)', () => {
    // Knees and elbows a little bent, so each limb's hinge is defined.
    const bent = () => {
      const pose = restPose();
      pose.knees.forEach((k) => (k.z -= 0.06));
      pose.elbows.forEach((e) => (e.z += 0.06));
      return pose;
    };
    const skinnedAll = () => {
      root.updateMatrixWorld(true);
      return meshes.flatMap((mesh) =>
        Array.from({ length: mesh.geometry.getAttribute('position').count }, (_, i) =>
          mesh.getVertexPosition(i, new Vector3()),
        ),
      );
    };
    body.pose(bent());
    const before = skinnedAll();
    const pose = bent();
    const q = new Quaternion().setFromAxisAngle(new Vector3(0.3, 1, 0.2).normalize(), 0.8);
    const t = new Vector3(0.4, 1.1, -0.2);
    const move = (p: Vector3) => p.applyQuaternion(q).add(t);
    for (const list of [
      pose.hips,
      pose.knees,
      pose.ankles,
      pose.shoulders,
      pose.elbows,
      pose.palms,
    ])
      list.forEach(move);
    move(pose.pelvis);
    pose.pelvisQ.copy(q);
    pose.chestQ.copy(q);
    body.pose(pose);
    const after = skinnedAll();
    let worst = 0;
    before.forEach((p, i) => (worst = Math.max(worst, move(p).distanceTo(after[i]!))));
    expect(worst).toBeLessThan(1e-4);
  });
});
