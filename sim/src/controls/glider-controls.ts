import { cameraSettings } from './camera-settings';
import {
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  DoubleSide,
  Euler,
  Group,
  LineBasicNodeMaterial,
  LineSegments,
  Mesh,
  MeshStandardNodeMaterial,
  type PerspectiveCamera,
  Vector3,
} from 'three/webgpu';

import { FLY } from '../config';
import type { Pose } from '../nav/pose';
import type { Bounds } from './fly-controls';
import { type Input, Look } from './input';
import { SkierModel } from './ski-model';
import { EYE_HEIGHT } from './ski-controls';
import { type GliderState, stepGlider } from './glider-physics';
import { initialStance, type Stance } from './ski-stance';

/** A wing's shape: span and chord (m), height over the pilot's feet, arc (rad), cells. */
export interface WingSpec {
  span: number;
  chord: number;
  height: number;
  arc: number;
  cells: number;
  thickness: number;
  /** Chord at the tips as a share of the middle's lost (0 = rectangular). */
  taper: number;
  /** Cells per colour band, and the colours. */
  band: number;
  colours: [number, number, number][];
  /** Where the risers clip in above the feet (m). */
  hang: number;
}

/** Wing: an arched canopy ~10 m across, ~7 m above the pilot. */
const CELL_COLOURS: [number, number, number][] = [
  [0.95, 0.42, 0.08], // orange
  [0.97, 0.97, 0.98], // white
  [0.04, 0.45, 0.52], // teal (matches the jacket)
];
const WING: WingSpec = {
  span: 10.5,
  chord: 2.6,
  height: 7,
  arc: 0.85,
  cells: 28,
  thickness: 0.18,
  taper: 0.45,
  band: 3,
  colours: CELL_COLOURS,
  hang: 1.02, // risers clip in at the harness's carabiners, by the seated pilot's chest
};
/**
 * The pilot sits in the harness (hips this high over the boots, legs forward) with a hand on
 * each brake toggle: up by the risers in trim, pulled down by the brakes (S) and on the inside
 * of a turn (`Stance.lean`). No poles: they're stowed for the flight.
 */
export const HARNESS = {
  hipHeight: 0.62,
  hipBack: 0.06,
  feetForward: 0.3,
  /** Toggle grip in trim (right hand; the left mirrors it), and how far full brakes pull it. */
  toggle: { x: 0.32, y: 1.3, z: -0.1 },
  brakePull: 0.4,
};
const CHASE_DISTANCE = 13;
/** Seconds after launch before touching the snow counts as landing. */
const LAUNCH_GRACE = 1.2;

/**
 * You can't inflate a wing standing still on the flat: it just sinks back onto the snow.
 * A launch needs either forward speed (running/skiing it up) or clear air under you
 * (deploying from the drone or off a jump). Below both, refuse with a notice rather than
 * silently re-landing.
 */
export const GLIDER_LAUNCH_MIN_SPEED = 5; // m/s (~18 km/h) ground speed to launch off the snow
export const GLIDER_LAUNCH_CLEARANCE = 3; // m above the ground past which you're airborne

/** Whether a wing will stay up if deployed here (height above the ground, horizontal speed). */
export function canLaunchGlider(heightAboveGround: number, horizontalSpeed: number): boolean {
  return heightAboveGround > GLIDER_LAUNCH_CLEARANCE || horizontalSpeed >= GLIDER_LAUNCH_MIN_SPEED;
}

/** Point on the wing's arc at spanwise s ∈ [-1, 1], in the pilot's frame. */
function wingPoint(spec: WingSpec, s: number, chordFrac: number): Vector3 {
  const radius = spec.span / 2 / Math.sin(spec.arc);
  const theta = s * spec.arc;
  const chord = spec.chord * (1 - spec.taper * s * s); // tapered tips
  return new Vector3(
    radius * Math.sin(theta),
    spec.height - radius * (1 - Math.cos(theta)),
    -chord * 0.45 + chord * chordFrac, // leading edge forward (-z)
  );
}

/** The canopy (vertex-coloured cells) and its lines down to the risers. */
export function createWing(WING: WingSpec): Group {
  const positions: number[] = [];
  const colours: number[] = [];
  const index: number[] = [];
  const rows = 6; // along the chord
  for (let c = 0; c < WING.cells; c++) {
    const n = WING.colours.length;
    const colour = WING.colours[Math.floor(((c + 1) % (n * WING.band)) / WING.band)]!;
    const s0 = -1 + (2 * c) / WING.cells;
    const s1 = -1 + (2 * (c + 1)) / WING.cells;
    for (const top of [true, false]) {
      const start = positions.length / 3;
      for (let r = 0; r <= rows; r++) {
        const f = r / rows;
        // Airfoil-ish: top surface bulges, thickest near the front third.
        const bulge = top ? WING.thickness * Math.sin(Math.PI * Math.min(1, f * 1.4)) : 0;
        for (const s of [s0, s1]) {
          const p = wingPoint(WING, s, f);
          p.y += bulge;
          positions.push(p.x, p.y, p.z);
          const shade = top ? 1 : 0.75;
          colours.push(colour[0] * shade, colour[1] * shade, colour[2] * shade);
        }
      }
      for (let r = 0; r < rows; r++) {
        const a = start + r * 2;
        if (top) index.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
        else index.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
      }
    }
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(new Float32Array(positions), 3));
  geometry.setAttribute('color', new BufferAttribute(new Float32Array(colours), 3));
  geometry.setIndex(index);
  geometry.computeVertexNormals();
  const canopy = new Mesh(
    geometry,
    new MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.6, side: DoubleSide }),
  );
  canopy.castShadow = true;

  // Lines: from the wing's underside, cascading down to a riser at each shoulder.
  const line: number[] = [];
  for (let i = 0; i <= 10; i++) {
    const s = -0.95 + (1.9 * i) / 10;
    for (const f of [0.15, 0.5, 0.85]) {
      const p = wingPoint(WING, s, f);
      const riser = new Vector3(Math.sign(s || 1) * 0.22, WING.hang, 0);
      line.push(p.x, p.y, p.z, riser.x, riser.y, riser.z);
    }
  }
  const lineGeometry = new BufferGeometry();
  lineGeometry.setAttribute('position', new BufferAttribute(new Float32Array(line), 3));
  const lines = new LineSegments(lineGeometry, new LineBasicNodeMaterial({ color: 0x2b2d31 }));

  const wing = new Group();
  wing.add(canopy, lines);
  return wing;
}

/**
 * Paragliding: A/D bank and turn, W speed bar, S brakes, mouse looks around freely.
 * Touching the ground hands you back to ski mode.
 */
/** Pilot hanging under a wing; `poseGlider` places and banks it. */
export interface GliderRig {
  root: Group;
  swing: Group;
  pilot: SkierModel;
}

export function createGliderRig(): GliderRig {
  const root = new Group();
  root.name = 'glider';
  const swing = new Group();
  const pilot = new SkierModel();
  pilot.setPoleless(true);
  swing.add(pilot.root, createWing(WING), createHarness());
  root.add(swing);
  return { root, swing, pilot };
}

/** Pilot's feet at `position`, wing heading `heading` (rad), swung out by `bank`. */
export function poseGlider(rig: GliderRig, position: Vector3, heading: number, bank: number): void {
  // Pilot and wing swing out together around the wing in a turn.
  rig.root.position.copy(position);
  rig.root.rotation.set(0, heading, 0);
  rig.swing.position.set(0, WING.height, 0);
  rig.swing.rotation.set(0, 0, bank);
  rig.swing.children.forEach((c) => c.position.set(0, -WING.height, 0));
}

/** The harness the pilot sits in: a seat board under the hips and a back up to the shoulders. */
function createHarness(): Group {
  const harness = new Group();
  harness.name = 'harness';
  const webbing = new MeshStandardNodeMaterial({ color: 0x1d2024, roughness: 0.8 });
  const H = HARNESS;
  const seat = new Mesh(new BoxGeometry(0.36, 0.05, 0.4), webbing);
  seat.position.set(0, H.hipHeight - 0.13, H.hipBack - 0.02);
  const back = new Mesh(new BoxGeometry(0.38, 0.5, 0.06), webbing);
  back.position.set(0, H.hipHeight + 0.12, H.hipBack + 0.2);
  back.rotation.x = -0.12;
  for (const m of [seat, back]) {
    m.castShadow = true;
    harness.add(m);
  }
  return harness;
}

/**
 * Seated in the harness with the hands on the brake toggles: `brake` 0–1 pulls both down,
 * `turn` (-1 right … 1 left) the inside one.
 */
export function gliderStance(stance = initialStance(), brake = 0, turn = 0): Stance {
  const H = HARNESS;
  stance.crouch = 0;
  stance.left.x = -0.12;
  stance.right.x = 0.12;
  stance.left.z = stance.right.z = -H.feetForward;
  stance.sit = { amount: 1, height: H.hipHeight, back: H.hipBack };
  stance.grip = { x: H.toggle.x, y: H.toggle.y - H.brakePull * brake, z: H.toggle.z };
  stance.lean = turn;
  return stance;
}

export class GliderControls {
  readonly look = new Look(FLY.mouseSensitivity);
  private readonly rig = createGliderRig();
  readonly root = this.rig.root;
  readonly pilot = this.rig.pilot;
  view: 'first-person' | 'chase' = 'first-person';

  private readonly stance = gliderStance();
  private readonly state: GliderState = {
    position: new Vector3(),
    velocity: new Vector3(),
    heading: 0,
    bank: 0,
  };
  private readonly euler = new Euler(0, 0, 0, 'YXZ');
  /** Seconds since launch: touching the snow while the wing inflates isn't a landing. */
  private airTime = 0;
  /** Where the hands are on the toggles: brakes 0–1, and the turn (-1 … 1). */
  private brakeHand = 0;
  private turnHand = 0;

  constructor(
    private readonly camera: PerspectiveCamera,
    private readonly groundHeight: (x: number, z: number) => number,
    private readonly bounds: Bounds,
  ) {
    this.root.visible = false;
  }

  get position(): Vector3 {
    return this.state.position;
  }

  get velocity(): Vector3 {
    return this.state.velocity;
  }

  get heading(): number {
    return this.look.heading;
  }

  get pitchDegrees(): number {
    return this.look.pitchDegrees;
  }

  get speed(): number {
    return this.state.velocity.length();
  }

  /** How far the pilot and wing swing out in a turn (rad). */
  get bank(): number {
    return this.state.bank;
  }

  setActive(active: boolean): void {
    this.root.visible = active;
    if (active) this.pilot.setFlyingDrone(false);
  }

  /** Out of body (flying the drone): the wing and pilot hang where you left them, drawn whole. */
  showFrozen(): void {
    this.root.visible = true;
    this.pilot.setFirstPerson(false);
    this.pilot.setFlyingDrone(true);
  }

  setView(view: 'first-person' | 'chase'): void {
    this.view = view;
    this.pilot.setFirstPerson(view === 'first-person', true);
  }

  /** Teleport: hang at the pose (eye altitude) with no momentum. */
  place(pose: Pose): void {
    const feet = new Vector3(pose.east, pose.altitude - EYE_HEIGHT, -pose.north);
    this.launch(feet, new Vector3(), (-pose.heading * Math.PI) / 180, (pose.pitch * Math.PI) / 180);
  }

  /** Deploy at `feet` carrying `velocity`; the wing points along your travel if moving. */
  launch(feet: Vector3, velocity: Vector3, lookYaw: number, lookPitch: number): void {
    this.state.position.copy(feet);
    this.state.velocity.copy(velocity);
    // Launching off the snow: the wing lifts you clear rather than "landing" at once.
    const ground = this.groundHeight(feet.x, feet.z);
    if (this.state.position.y < ground + 0.6) {
      this.state.position.y = ground + 0.6;
      this.state.velocity.y = Math.max(this.state.velocity.y, 1);
    }
    this.airTime = 0;
    this.state.bank = 0;
    const horizontal = Math.hypot(velocity.x, velocity.z);
    this.state.heading = horizontal > 1 ? Math.atan2(-velocity.x, -velocity.z) : lookYaw;
    this.look.yaw = lookYaw;
    this.look.pitch = lookPitch;
    this.updateView();
  }

  /** Returns true when you've touched down. */
  update(dt: number, input: Input): boolean {
    const headingBefore = this.state.heading;
    this.look.apply(input);
    const turn = input.turn;
    this.airTime += dt;
    const brake = input.down('KeyS');
    const touched = stepGlider(
      this.state,
      { turn, bar: input.down('KeyW'), brake },
      dt,
      this.groundHeight,
    );
    // The hands follow the controls onto the toggles, smoothly.
    const k = 1 - Math.exp(-8 * dt);
    this.brakeHand += ((brake ? 1 : 0) - this.brakeHand) * k;
    this.turnHand += (turn - this.turnHand) * k;
    gliderStance(this.stance, this.brakeHand, this.turnHand);
    const landed = touched && this.airTime > LAUNCH_GRACE;
    if (touched && !landed) {
      // Still inflating: skim the snow and keep going.
      const p = this.state.position;
      p.y = this.groundHeight(p.x, p.z) + 0.3;
      this.state.velocity.y = Math.max(this.state.velocity.y, 0.5);
    }
    // The view turns with the wing, so steering feels natural; mouse look is on top.
    this.look.yaw += this.state.heading - headingBefore;

    const p = this.state.position;
    p.x = Math.min(Math.max(p.x, this.bounds.minX), this.bounds.maxX);
    p.z = Math.min(Math.max(p.z, this.bounds.minZ), this.bounds.maxZ);
    this.updateView();
    return landed;
  }

  private updateView(): void {
    const p = this.state.position;
    poseGlider(this.rig, p, this.state.heading, this.state.bank);
    this.pilot.apply(this.stance);

    if (this.view === 'first-person') {
      // Eye, rotated with the swing of the bank.
      const eye = new Vector3(0, EYE_HEIGHT - 0.3 - WING.height, 0)
        .applyEuler(new Euler(0, 0, this.state.bank))
        .add(new Vector3(0, WING.height, 0))
        .applyEuler(new Euler(0, this.state.heading, 0))
        .add(p);
      this.camera.position.copy(eye);
      this.euler.set(this.look.pitch, this.look.yaw, this.state.bank * 0.6);
      this.camera.quaternion.setFromEuler(this.euler);
    } else {
      const chase = CHASE_DISTANCE * cameraSettings.chaseDistance;
      const elevation = 0.2 - this.look.pitch;
      const back = chase * Math.cos(elevation);
      const target = new Vector3(p.x, p.y + 3, p.z);
      const cam = this.camera.position;
      cam.set(
        target.x + Math.sin(this.look.yaw) * back,
        target.y + chase * Math.sin(elevation),
        target.z + Math.cos(this.look.yaw) * back,
      );
      cam.y = Math.max(cam.y, this.groundHeight(cam.x, cam.z) + 1);
      this.camera.lookAt(target);
    }
  }
}
