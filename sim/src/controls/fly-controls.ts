import { Euler, type PerspectiveCamera, Vector3 } from 'three/webgpu';

import { FLY } from '../config';
import type { Pose } from '../nav/pose';
import { cameraSettings } from './camera-settings';
import { Drone } from './drone-model';
import { DRONE_SPEED_KEYS, stepDroneSpeed } from './drone-speed';
import { type Input, Look } from './input';

export interface Bounds {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

/** Third person: the camera this far behind the drone along the look (m, × the setting)... */
const CHASE_BACK = 2.1;
/** ...and this far above it, so the drone sits below the middle of the view. */
const CHASE_UP = 0.55;
/** The chase camera keeps this clear of the snow (m); the boom shortens to stay out of it. */
const CHASE_CLEARANCE = 0.4;
/** Samples along the boom checked against the terrain. */
const BOOM_SAMPLES = 8;
/** Shortest the boom gets when the terrain closes in (fraction of its length). */
const BOOM_MIN = 0.25;

/**
 * Minecraft-style creative flight: WASD moves horizontally relative to where you face
 * (pitch doesn't affect it), Space rises, Shift descends, mouse looks around.
 * X / Z change the drone speed (`drone-speed.ts`). First person, you're the drone's
 * camera; third person (V), a chase camera follows your own drone (`Drone`, as other
 * players see it). The skier you flew out of stays where you left it (see main.ts).
 */
export class FlyControls {
  readonly look = new Look(FLY.mouseSensitivity);
  speed = FLY.speed;
  view: 'first-person' | 'chase' = 'first-person';
  /** Your own drone, drawn in third person. */
  readonly drone = new Drone();

  /** Where you are (the drone's eye); the camera sits here in first person. */
  readonly position = new Vector3();
  private readonly velocity = new Vector3();
  private readonly target = new Vector3();
  private readonly euler = new Euler(0, 0, 0, 'YXZ');
  private readonly boom = new Vector3();
  private readonly probe = new Vector3();
  private active = false;
  /** How long the speed key has been held (s), and which way. */
  private speedHeld = 0;
  private speedDirection = 0;

  constructor(
    private readonly camera: PerspectiveCamera,
    private readonly groundHeight: (x: number, z: number) => number,
    private readonly bounds: Bounds,
  ) {
    // Not 'drone': that's other players' (remote-players.ts), found by name in tests.
    this.drone.root.name = 'own-drone';
  }

  /** Current flight velocity (m/s, world axes). */
  get currentVelocity(): Vector3 {
    return this.velocity;
  }

  get heading(): number {
    return this.look.heading;
  }

  get pitchDegrees(): number {
    return this.look.pitchDegrees;
  }

  /** Flying the drone now (its model shows in third person). */
  setActive(on: boolean): void {
    if (on === this.active) return;
    this.active = on;
    if (on) this.applyView(0);
    else this.drone.hide();
  }

  setView(view: 'first-person' | 'chase'): void {
    this.view = view;
    if (this.active) this.applyView(0);
  }

  /** Put the camera at a pose with no momentum. */
  place(pose: Pose): void {
    this.position.set(pose.east, pose.altitude, -pose.north);
    this.look.heading = pose.heading;
    this.look.pitchDegrees = pose.pitch;
    this.velocity.set(0, 0, 0);
    this.drone.hide(); // a jump, not a burst of speed
    this.applyView(0);
  }

  update(dt: number, input: Input): void {
    this.look.apply(input);
    this.updateSpeed(dt, input);

    const forward = input.forward;
    const strafe = -input.turn;
    const lift = (input.down('Space') ? 1 : 0) - (input.down('ShiftLeft', 'ShiftRight') ? 1 : 0);

    const yaw = this.look.yaw;
    const sin = Math.sin(yaw);
    const cos = Math.cos(yaw);
    // Facing (-sin, -cos) in x/z; right is (cos, -sin).
    this.target.set(-sin * forward + cos * strafe, 0, -cos * forward - sin * strafe);
    if (this.target.lengthSq() > 1) this.target.normalize();
    this.target.y = lift;
    this.target.multiplyScalar(this.speed);

    this.velocity.lerp(this.target, 1 - Math.exp(-FLY.responsiveness * dt));
    const pos = this.position;
    pos.addScaledVector(this.velocity, dt);

    pos.x = Math.min(Math.max(pos.x, this.bounds.minX), this.bounds.maxX);
    pos.z = Math.min(Math.max(pos.z, this.bounds.minZ), this.bounds.maxZ);
    const floor = this.groundHeight(pos.x, pos.z) + FLY.minHeightAboveGround;
    if (pos.y < floor) {
      pos.y = floor;
      if (this.velocity.y < 0) this.velocity.y = 0;
    }
    this.applyView(dt);
  }

  /** X faster, Z slower: a tap is a step, holding ramps (`stepDroneSpeed`). */
  private updateSpeed(dt: number, input: Input): void {
    const { faster, slower } = DRONE_SPEED_KEYS;
    const up = input.down(faster) || input.wasPressed(faster);
    const down = input.down(slower) || input.wasPressed(slower);
    const direction = (up ? 1 : 0) - (down ? 1 : 0);
    // A new press (or a switch from one key to the other) is a tap's step.
    const pressed =
      direction !== 0 &&
      (direction !== this.speedDirection || input.wasPressed(direction > 0 ? faster : slower));
    if (pressed) this.speedHeld = 0;
    this.speed = stepDroneSpeed(
      this.speed,
      { direction, pressed },
      this.speedHeld,
      dt,
      FLY.minSpeed,
      FLY.maxSpeed,
    );
    this.speedDirection = direction;
    this.speedHeld = direction === 0 ? 0 : this.speedHeld + dt;
  }

  private applyView(dt: number): void {
    const cam = this.camera;
    this.euler.set(this.look.pitch, this.look.yaw, 0);
    cam.quaternion.setFromEuler(this.euler);
    if (this.view === 'first-person' || !this.active) {
      this.drone.hide();
      cam.position.copy(this.position);
      return;
    }
    this.drone.update(dt, this.position, this.look.yaw, this.velocity);
    // Back along the look and a little up, the boom pulled in where the terrain would
    // come between the drone and the camera (a slope behind, looking up from low down).
    const scale = cameraSettings.chaseDistance;
    const boom = this.boom
      .set(0, 0, 1)
      .applyQuaternion(cam.quaternion)
      .multiplyScalar(CHASE_BACK * scale);
    boom.y += CHASE_UP * scale;
    const from = this.drone.root.position;
    let reach = 1;
    for (let i = 1; i <= BOOM_SAMPLES; i++) {
      const f = i / BOOM_SAMPLES;
      const p = this.probe.copy(from).addScaledVector(boom, f);
      if (p.y < this.groundHeight(p.x, p.z) + CHASE_CLEARANCE) {
        reach = Math.max(BOOM_MIN, (i - 1) / BOOM_SAMPLES);
        break;
      }
    }
    cam.position.copy(from).addScaledVector(boom, reach);
    const floor = this.groundHeight(cam.position.x, cam.position.z) + CHASE_CLEARANCE;
    if (cam.position.y < floor) cam.position.y = floor;
  }
}
