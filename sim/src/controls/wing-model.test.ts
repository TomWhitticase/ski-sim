import { Box3, Mesh, Vector3 } from 'three/webgpu';
import { describe, expect, it } from 'vitest';

import { gliderStance } from './glider-controls';
import { emptyPose } from './wing-controls';
import { canopyPoint, createWingRig, poseWing, type WingRig } from './wing-model';
import { PARAGLIDER, SPORT_CANOPY, type WingType } from './wing-types';

const FLYING = { left: 0, right: 0, bar: 0, inflation: 1, stall: 0 };

function canopyBox(rig: WingRig): Box3 {
  rig.root.updateMatrixWorld(true);
  return new Box3().setFromObject(rig.canopy);
}

describe('the shared wing model', () => {
  for (const type of [PARAGLIDER, SPORT_CANOPY] as WingType[]) {
    it(`${type.name}: spans its projected span, arched, on lines over the pilot`, () => {
      const rig = createWingRig(type);
      const pose = emptyPose();
      poseWing(rig, pose, gliderStance());
      const box = canopyBox(rig);
      const size = box.getSize(new Vector3());
      expect(size.x).toBeGreaterThan(0.9 * type.look.span);
      expect(size.x).toBeLessThan(1.05 * type.look.span);
      // The arc: the tips hang well below the centre.
      const centre = canopyPoint(type.look, FLYING, 0, 0.3, 1, 0.5);
      const tip = canopyPoint(type.look, FLYING, 1, 0.3, 1, 0.5);
      expect(centre.y - tip.y).toBeGreaterThan(
        (type.kind === 'paraglider' ? 0.12 : 0.08) * type.look.span,
      );
      // On top of its lines, above the pilot's head.
      expect(box.min.y).toBeGreaterThan(type.lineLength * 0.6);
      // A few draw calls: canopy, lines, risers, gear, plus the pilot and (canopy) its chute and slider.
      let meshes = 0;
      rig.root.traverse((o) => {
        if (o instanceof Mesh && !rig.pilot.root.getObjectById(o.id)) meshes++;
      });
      expect(meshes).toBeLessThanOrEqual(type.kind === 'canopy' ? 5 : 3);
    });
  }

  it('the brakes pull the trailing edge down, more toward the tips; the bar lowers the nose', () => {
    const look = PARAGLIDER.look;
    const braked = { ...FLYING, left: 1, right: 1 };
    const te = (shape: typeof FLYING, s: number) => canopyPoint(look, shape, s, 1, 0, 0.5).y;
    const dropTip = te(FLYING, 0.8) - te(braked, 0.8);
    const dropMiddle = te(FLYING, 0) - te(braked, 0);
    expect(dropTip).toBeGreaterThan(0.25);
    expect(dropTip).toBeGreaterThan(2 * dropMiddle);
    // One brake: only that side.
    const left = { ...FLYING, left: 1 };
    expect(te(FLYING, -0.8) - te(left, -0.8)).toBeGreaterThan(0.25);
    expect(Math.abs(te(FLYING, 0.8) - te(left, 0.8))).toBeLessThan(0.01);
    const nose = (shape: typeof FLYING) => canopyPoint(look, shape, 0, 0.02, 0, 0.5).y;
    expect(nose({ ...FLYING, bar: 1 })).toBeLessThan(nose(FLYING));
  });

  it('a deploying canopy starts packed and grows to its span', () => {
    const rig = createWingRig(SPORT_CANOPY);
    const pose = emptyPose();
    pose.deploy = 0;
    poseWing(rig, pose, null);
    expect(rig.pilotChute!.visible).toBe(false); // packed in its pouch in freefall
    pose.deploy = 0.1; // just pulled: the pilot chute out, the canopy still in its bag
    poseWing(rig, pose, null);
    expect(rig.wing.visible).toBe(false);
    expect(rig.pilotChute!.visible).toBe(true);
    pose.deploy = 1.2;
    poseWing(rig, pose, null);
    const half = canopyBox(rig).getSize(new Vector3()).x;
    pose.deploy = 2;
    poseWing(rig, pose, null);
    const full = canopyBox(rig).getSize(new Vector3()).x;
    expect(half).toBeLessThan(0.6 * full);
  });

  it('the lines tilt the pilot under the wing: wing ahead in a surge, out to the side in a turn', () => {
    const rig = createWingRig(PARAGLIDER);
    const pose = emptyPose();
    pose.linePitch = 0.3;
    poseWing(rig, pose, null);
    rig.root.updateMatrixWorld(true);
    const wing = rig.wing.getWorldPosition(new Vector3());
    expect(wing.z).toBeLessThan(-1); // ahead (north) of the pilot
    pose.linePitch = 0;
    pose.lineRoll = 0.4;
    poseWing(rig, pose, null);
    rig.root.updateMatrixWorld(true);
    expect(rig.wing.getWorldPosition(new Vector3()).x).toBeLessThan(-1); // to the left (west)
  });
});
