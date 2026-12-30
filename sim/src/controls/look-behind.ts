import { Quaternion, Vector3 } from 'three/webgpu';

/**
 * Holding R looks behind you (`LOOK_BEHIND_KEY`, not a toggle): applied to the camera
 * after the mode's controller has placed it, so nothing the controllers keep (the mouse
 * look, the chase yaw) changes, and letting go is the normal view again at once.
 *
 * First person turns the view half round where it is. Third person swings the camera half
 * round the vertical through the player (every chase camera looks at a point on it), so it
 * sits in front looking back at you; it's kept clear of the ground there. Pure, so
 * unit-tested.
 */
export const LOOK_BEHIND_KEY = 'KeyR';

/** Least height of a swung chase camera over the ground (m). */
export const LOOK_BEHIND_CLEARANCE = 0.6;

const HALF_TURN = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), Math.PI);

export interface LookCamera {
  position: Vector3;
  quaternion: Quaternion;
}

/**
 * Turn `camera` to look behind. `pivot` is the player (world x/z; y is ignored) for a chase
 * camera, or null in first person. `ground` (world x, z → height) keeps a swung camera out
 * of the snow.
 */
export function lookBehind(
  camera: LookCamera,
  pivot: { x: number; z: number } | null,
  ground?: (x: number, z: number) => number,
): void {
  camera.quaternion.premultiply(HALF_TURN);
  if (!pivot) return;
  const p = camera.position;
  p.x = 2 * pivot.x - p.x;
  p.z = 2 * pivot.z - p.z;
  if (ground) p.y = Math.max(p.y, ground(p.x, p.z) + LOOK_BEHIND_CLEARANCE);
}
