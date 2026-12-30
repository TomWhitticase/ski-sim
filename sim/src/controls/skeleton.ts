// The code-built skier's skeleton: bone lengths and where the joints sit, shared by the
// posed model (`ski-model.ts`) and the ragdoll (`ragdoll-pose.ts`, `ragdoll-physics.ts`).
import { Vector3 } from 'three/webgpu';

export const THIGH = 0.43;
export const SHIN = 0.42;
export const UPPER_ARM = 0.3;
export const FOREARM = 0.28;
/** Ankle joint above the base of the ski, inside the boot. */
export const ANKLE_HEIGHT = 0.2;
/** The ankle in the ski's (boot's) frame. */
export const ANKLE_IN_BOOT = new Vector3(0, ANKLE_HEIGHT, 0.03);
/** The head's centre on the chest (chest frame; the chest pivots at the pelvis). */
export const HEAD_POSITION = new Vector3(0, 0.67, -0.01);
/** Shoulder joints on the chest (x is ± by side). */
export const SHOULDER = new Vector3(0.2, 0.44, 0);
/** Hip joints on the pelvis (x is ± by side). */
export const HIP = new Vector3(0.095, -0.03, 0);
/** Where the fist sits on the pole grip (pole frame). */
export const FIST = new Vector3(0, 0.03, -0.006);
/** A bare hand's palm, this far on from where the arm reaches (m). */
export const PALM_REACH = 0.03;
/** Pole grip to tip (m). */
export const POLE_TIP = 1.15;
