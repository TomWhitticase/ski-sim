import { Euler, type PerspectiveCamera, Quaternion, Vector3 } from 'three/webgpu';

import { FLY } from '../config';
import type { AircraftParts } from './aircraft-model';
import type { AircraftType } from './aircraft-types';
import { cameraSettings } from './camera-settings';
import { type Input, Look } from './input';
import { SkierModel } from './ski-model';
import { initialStance } from './ski-stance';

/** Which aircraft you're riding in and where: its owner's player number, type and seat. */
export interface PassengerSeat {
  owner: number;
  type: AircraftType;
  /** Passenger seat, 0 beside the pilot first (`AircraftParts.seats`). */
  seat: number;
}

const UP = new Vector3(0, 1, 0);
const CHASE = { plane: { distance: 21, height: 4.5 }, heli: { distance: 17, height: 4 } };
const EYE = new Vector3();
const EULER = new Euler(0, 0, 0, 'YXZ');
const QT = new Quaternion();
const TMP = new Vector3();

/**
 * Riding in someone else's plane or helicopter: you sit in a passenger seat of the copy of
 * it this browser draws (so you move exactly with it, like a lift rider on a carrier), and
 * look about: from your seat in first person, or orbiting it from outside. You fly
 * nothing; you can get out on the ground or jump out (skydive) in the air.
 */
export class PassengerControls {
  readonly look = new Look(FLY.mouseSensitivity);
  readonly model = new SkierModel();
  private readonly stance = initialStance();
  ride: PassengerSeat | null = null;
  private parts: AircraftParts | null = null;
  private view: 'first-person' | 'chase' = 'chase';
  private readonly last = new Vector3();
  private hasLast = false;
  readonly velocity = new Vector3();
  readonly position = new Vector3();

  constructor(private readonly camera: PerspectiveCamera) {
    this.model.setStowed(true);
    this.model.root.visible = false;
  }

  setView(view: 'first-person' | 'chase'): void {
    this.view = view;
    this.model.setFirstPerson(view === 'first-person', true);
  }

  /** Take a seat (the model's put in it on the next `update`). */
  board(ride: PassengerSeat, yaw: number): void {
    this.ride = ride;
    this.hasLast = false;
    this.velocity.set(0, 0, 0);
    this.look.yaw = 0;
    this.look.pitch = 0;
    this.chaseYaw = yaw;
  }

  /** Move to another seat (someone with a lower player number took yours). */
  moveTo(seat: number): void {
    if (this.ride) this.ride = { ...this.ride, seat };
  }

  leave(): void {
    this.ride = null;
    this.model.root.removeFromParent();
    this.model.root.visible = false;
    this.parts = null;
  }

  private chaseYaw = 0;

  get heading(): number {
    return ((((-this.worldYaw * 180) / Math.PI) % 360) + 360) % 360;
  }

  get pitchDegrees(): number {
    return (this.look.pitch * 180) / Math.PI;
  }

  private worldYaw = 0;

  /** Teleports and restores don't move a passenger (the aircraft carries you). */
  place(): void {}

  /** The frame's look input (the seat and camera follow in `place`, once aircraft are drawn). */
  update(_dt: number, input: Input): boolean {
    this.look.apply(input, 1.3);
    return false;
  }

  /**
   * Sit in `parts` (the aircraft as drawn this frame, already placed) and move the camera.
   * Returns false when the aircraft isn't there (the caller lets you out).
   */
  sit(dt: number, parts: AircraftParts | null): boolean {
    const ride = this.ride;
    if (!ride || !parts) return false;
    const seat = parts.seats[ride.seat] ?? parts.seats[0]!;
    if (this.model.root.parent !== seat) {
      this.model.root.removeFromParent();
      seat.add(this.model.root);
    }
    this.parts = parts;
    this.model.root.visible = true;
    // Sat back with feet forward, hands in the lap.
    const p = parts.pilot;
    this.stance.left.x = -0.16;
    this.stance.right.x = 0.16;
    this.stance.left.z = this.stance.right.z = p.feet - 0.05;
    this.stance.sit = { amount: 1, height: p.hipHeight, back: p.hipBack };
    this.stance.grip = undefined;
    this.model.apply(this.stance, UP);
    const root = parts.root;
    root.updateMatrixWorld(true);
    this.position.copy(root.position);
    if (dt > 0 && this.hasLast) {
      TMP.copy(root.position).sub(this.last).divideScalar(dt);
      this.velocity.lerp(TMP, Math.min(1, dt * 8));
    }
    this.last.copy(root.position);
    this.hasLast = true;
    this.worldYaw = EULER.setFromQuaternion(root.quaternion, 'YXZ').y + this.look.yaw;
    if (this.view === 'first-person') {
      // At your head in the seat, looking about from the aircraft's frame.
      this.look.yaw = Math.max(-2.6, Math.min(2.6, this.look.yaw));
      EYE.copy(seat.position);
      EYE.y += p.hipHeight + 0.7;
      EYE.z += p.hipBack - 0.04;
      this.camera.position.copy(EYE).applyMatrix4(root.matrixWorld);
      EULER.set(this.look.pitch - parts.lookDown, this.look.yaw, 0, 'YXZ');
      this.camera.quaternion.copy(root.quaternion).multiply(QT.setFromEuler(EULER));
    } else {
      // Behind the aircraft, swinging round after it, the mouse orbiting on top.
      const kind = ride.type.kind;
      const chase = CHASE[kind];
      const v = this.velocity;
      const yawNow = EULER.setFromQuaternion(root.quaternion, 'YXZ').y;
      const target = Math.hypot(v.x, v.z) > 15 ? Math.atan2(-v.x, -v.z) : yawNow;
      let d = target - this.chaseYaw;
      d = Math.atan2(Math.sin(d), Math.cos(d));
      this.chaseYaw += dt > 0 ? d * Math.min(1, 2 * dt) : d;
      const yaw = this.chaseYaw + this.look.yaw;
      const distance = chase.distance * cameraSettings.chaseDistance;
      const elevation = Math.atan2(chase.height, chase.distance) - this.look.pitch;
      const at = root.position;
      this.camera.position.set(
        at.x + Math.sin(yaw) * Math.cos(elevation) * distance,
        at.y + 2 + Math.sin(elevation) * distance,
        at.z + Math.cos(yaw) * Math.cos(elevation) * distance,
      );
      this.camera.lookAt(at.x, at.y + 2, at.z);
    }
    return true;
  }

  /**
   * Where you step out: beside your seat's door, on the ground (`feet`), with the
   * aircraft's velocity (and a 2 m/s push out of the door, for jumping out in the air).
   */
  door(): { at: Vector3; velocity: Vector3; heading: number } {
    const parts = this.parts;
    const ride = this.ride;
    const heading = EULER.setFromQuaternion(parts?.root.quaternion ?? QT.identity(), 'YXZ').y;
    if (!parts || !ride)
      return { at: this.position.clone(), velocity: this.velocity.clone(), heading };
    const seat = parts.seats[ride.seat] ?? parts.seats[0]!;
    const side = seat.position.x < 0 ? -1 : 1;
    const out = ride.type.kind === 'plane' ? 1.8 : 2.0;
    const at = TMP.set(side * out, seat.position.y, seat.position.z)
      .applyMatrix4(parts.root.matrixWorld)
      .clone();
    const push = new Vector3(side * 2, 0, 0).applyQuaternion(parts.root.quaternion);
    return { at, velocity: this.velocity.clone().add(push), heading };
  }
}
