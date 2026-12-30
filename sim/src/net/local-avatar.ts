import { Matrix4, Quaternion, Vector3 } from 'three/webgpu';

import type { AircraftControls } from '../controls/aircraft-controls';
import { AIRCRAFT_TYPES } from '../controls/aircraft-types';
import type { FlyControls } from '../controls/fly-controls';
import type { GliderControls } from '../controls/glider-controls';
import type { PassengerControls } from '../controls/passenger-controls';
import type { SkierModel } from '../controls/ski-model';
import type { SkiControls } from '../controls/ski-controls';
import type { SkydiveControls } from '../controls/skydive-controls';
import type { SnowmobileControls } from '../controls/snowmobile-controls';
import type { RideControls } from '../lifts/ride';
import { emptyPose, wingPose } from '../controls/wing-controls';
import type { WingRig } from '../controls/wing-model';
import type { WingState } from '../controls/wing-physics';
import {
  type AvatarMode,
  Flag,
  type PlayerState,
  ragdollToSlots,
  SLOT,
  stanceToSlots,
} from './codec';

export interface AvatarSources {
  fly: FlyControls;
  ski: SkiControls;
  glider: GliderControls;
  ride: RideControls;
  sled: SnowmobileControls;
  plane: AircraftControls;
  heli: AircraftControls;
  skydiver: SkydiveControls;
  passenger: PassengerControls;
}

const UP = new Vector3(0, 1, 0);
const q = new Quaternion();
const gripInverse = new Matrix4();
const gripQ = new Quaternion();
const local = new Vector3();
const wingShown = emptyPose();

/**
 * Flying out of body: the frozen skier is the avatar (standing still, so it isn't
 * extrapolated away), and `SLOT.spirit` says where you are, for a see-through flyer.
 */
export function addSpirit(out: PlayerState, fly: FlyControls): void {
  out.flags |= Flag.Spirit;
  const pose = out.pose;
  for (let k = 0; k < 3; k++) pose[SLOT.velocity + k] = 0;
  pose[SLOT.spirit] = fly.position.x - pose[SLOT.position]!;
  pose[SLOT.spirit + 1] = fly.position.y - pose[SLOT.position + 1]!;
  pose[SLOT.spirit + 2] = fly.position.z - pose[SLOT.position + 2]!;
  pose[SLOT.spirit + 3] = fly.look.yaw;
}

/** Your own avatar as remote players should see it: what each mode's model is showing. */
export function sampleAvatar(mode: AvatarMode, src: AvatarSources, out: PlayerState): void {
  const pose = out.pose;
  out.mode = mode;
  out.flags = 0;
  pose.fill(0);
  const put = (slot: number, v: { x: number; y: number; z: number }) => {
    pose[slot] = v.x;
    pose[slot + 1] = v.y;
    pose[slot + 2] = v.z;
  };
  const putRotation = (r: Quaternion) => {
    pose.set([r.x, r.y, r.z, r.w], SLOT.rotation);
  };
  const putModel = (model: SkierModel) => {
    if (model.lastStance) out.flags |= stanceToSlots(model.lastStance, pose);
    put(SLOT.up, model.lastUp);
    if (model.isStowed) out.flags |= Flag.Stowed;
  };
  /**
   * Under a wing: the lines' orientation (world), how deployed it is, its bank relative to
   * the lines, the brakes, bar, weight shift and a stall, and the heading.
   */
  const putWing = (rig: WingRig, s: WingState) => {
    rig.hang.getWorldQuaternion(q);
    putRotation(q);
    const shown = wingPose(s, wingShown);
    pose[SLOT.extra] = shown.deploy;
    pose[SLOT.extra + 1] = s.bank - s.lineRoll;
    pose[SLOT.carrier] = Math.round(s.weightShift * 10) + 10;
    pose[SLOT.carrier + 1] = s.stallBlend > 0.5 ? 1 : 0;
    pose[SLOT.carrier + 3] = s.left;
    pose[SLOT.carrier + 4] = s.right;
    pose[SLOT.carrier + 5] = s.bar;
    pose[SLOT.spirit + 3] = s.heading;
  };

  if (mode === 'ski' || mode === 'ride') {
    // The skier's root: on the slope, mid-flip or sat on a chair.
    const root = src.ski.skier;
    put(SLOT.position, root.position);
    put(SLOT.velocity, mode === 'ski' ? src.ski.velocity : src.ride.velocity);
    putRotation(root.quaternion);
    const ragdoll = mode === 'ski' ? src.ski.model.lastRagdoll : null;
    if (ragdoll)
      out.flags |= ragdollToSlots(ragdoll, pose); // tumbling or getting up
    else putModel(src.ski.model);
    if (src.ski.isSnowboard) out.flags |= Flag.Snowboard;
    if (mode === 'ride' && src.ride.onCarrier) {
      // Where you sit on the carrier, so others draw you on theirs (not interpolated).
      const ride = src.ride;
      out.flags |= Flag.OnCarrier;
      pose[SLOT.carrier] = ride.line;
      pose[SLOT.carrier + 1] = ride.carrier;
      pose[SLOT.carrier + 2] = ride.seat;
      gripInverse.copy(ride.gripMatrix).invert();
      put(SLOT.carrier + 3, local.copy(root.position).applyMatrix4(gripInverse));
      gripQ.setFromRotationMatrix(ride.gripMatrix).invert();
      putRotation(gripQ.multiply(root.quaternion));
    }
  } else if (mode === 'glide') {
    const g = src.glider;
    put(SLOT.position, g.position);
    put(SLOT.velocity, g.velocity);
    putModel(g.pilot);
    putWing(g.rig, g.state);
  } else if (mode === 'sled') {
    const s = src.sled;
    put(SLOT.position, s.parts.root.position);
    put(SLOT.velocity, s.velocity);
    putRotation(s.parts.root.quaternion);
    putModel(s.rider);
    pose[SLOT.extra] = s.steer;
    pose[SLOT.extra + 1] = s.parts.body.position.y;
  } else if (mode === 'plane' || mode === 'heli') {
    const a = mode === 'plane' ? src.plane : src.heli;
    put(SLOT.position, a.root.position);
    put(SLOT.velocity, a.velocity);
    putRotation(a.root.quaternion);
    putModel(a.pilot);
    pose[SLOT.extra] = a.rpm;
    pose[SLOT.extra + 1] = a.kind === 'plane' ? a.flaps : a.load;
    pose[SLOT.carrier] = AIRCRAFT_TYPES.indexOf(a.type);
  } else if (mode === 'passenger') {
    // Where the aircraft is (as drawn here), and which seat of whose: receivers sit you in
    // their own copy of it.
    const r = src.passenger;
    const ride = r.ride;
    put(SLOT.position, r.position);
    put(SLOT.velocity, r.velocity);
    if (r.model.root.parent?.parent) putRotation(r.model.root.parent.parent.quaternion);
    putModel(r.model);
    out.flags |= Flag.Stowed;
    if (ride) {
      pose[SLOT.carrier] = ride.owner;
      pose[SLOT.carrier + 1] = AIRCRAFT_TYPES.indexOf(ride.type);
      pose[SLOT.carrier + 2] = ride.seat;
    }
  } else if (mode === 'freefall' || mode === 'canopy') {
    const d = src.skydiver;
    put(SLOT.position, d.position);
    put(SLOT.velocity, d.velocity);
    putModel(d.pilot);
    if (d.state.canopy) putWing(d.rig, d.state.canopy);
    else {
      // Freefall: the body's orientation (pitched belly down, head down, banked in a turn).
      d.rig.pivot.getWorldQuaternion(q);
      putRotation(q);
      pose[SLOT.extra] = 0;
      pose[SLOT.spirit + 3] = d.bodyHeading;
    }
  } else {
    const f = src.fly;
    put(SLOT.position, f.position);
    put(SLOT.velocity, f.currentVelocity);
    putRotation(q.setFromAxisAngle(UP, f.look.yaw));
  }
}
