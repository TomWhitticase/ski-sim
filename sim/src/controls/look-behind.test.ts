import { Quaternion, Vector3 } from 'three/webgpu';
import { describe, expect, it } from 'vitest';

import { LOOK_BEHIND_CLEARANCE, lookBehind } from './look-behind';

const forward = (q: Quaternion) => new Vector3(0, 0, -1).applyQuaternion(q);

describe('lookBehind', () => {
  it('turns a first-person view half round in place', () => {
    const camera = { position: new Vector3(3, 10, 4), quaternion: new Quaternion() };
    lookBehind(camera, null);
    expect(camera.position.toArray()).toEqual([3, 10, 4]);
    const f = forward(camera.quaternion);
    expect(f.z).toBeCloseTo(1, 6); // was -z
    expect(f.x).toBeCloseTo(0, 6);
  });

  it('keeps the pitch of a first-person view', () => {
    const q = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), -0.3); // looking down
    const camera = { position: new Vector3(), quaternion: q };
    lookBehind(camera, null);
    expect(forward(camera.quaternion).y).toBeCloseTo(Math.sin(-0.3), 6);
  });

  it('swings a chase camera in front of the player, still looking at them', () => {
    const player = new Vector3(10, 0, 20);
    const camera = { position: new Vector3(10, 2, 25), quaternion: new Quaternion() };
    // Behind (+z) looking at the player's middle.
    const look = new Vector3(10, 1, 20).sub(camera.position).normalize();
    camera.quaternion.setFromUnitVectors(new Vector3(0, 0, -1), look);
    lookBehind(camera, player);
    expect(camera.position.x).toBeCloseTo(10, 6);
    expect(camera.position.z).toBeCloseTo(15, 6);
    const toPlayer = new Vector3(10, 1, 20).sub(camera.position).normalize();
    expect(forward(camera.quaternion).dot(toPlayer)).toBeCloseTo(1, 6);
  });

  it('keeps a swung camera out of the snow in front', () => {
    const camera = { position: new Vector3(0, 2, 5), quaternion: new Quaternion() };
    lookBehind(camera, { x: 0, z: 0 }, (_x, z) => (z < 0 ? 4 : 0)); // the slope rises ahead
    expect(camera.position.y).toBeCloseTo(4 + LOOK_BEHIND_CLEARANCE, 6);
  });
});
