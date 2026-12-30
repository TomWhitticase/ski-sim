import { Euler, type PerspectiveCamera, Quaternion, Vector3 } from 'three/webgpu';
import { cameraSettings } from './camera-settings';

import { FLY } from '../config';
import type { Pose } from '../nav/pose';
import type { Bounds } from './fly-controls';
import { type Input, Look } from './input';
import { SkierModel } from './ski-model';
import {
  doublePoling,
  type Landing,
  SKI,
  type SkiState,
  type SkiTerrain,
  slopePitch,
  stepSki,
  surfaceNormal,
} from './ski-physics';
import { DEFAULT_HANDLING, type SkiSetup, skiHandling } from './ski-setup';
import {
  type BoardSetup,
  boardHandling,
  boardPushes,
  catchesEdge,
  DEFAULT_BOARD_SETUP,
  type Discipline,
  ridingSwitch,
  switchHandling,
} from './discipline';
import { type BoardGeometry, boardFeet, boardGeometry } from './board-stance';
import { initialStance, type Stance, updateStance } from './ski-stance';
import { type Activity, initialMotion, updateMotion } from './ski-motion';
import { carveIntent, keyTurnRate, STEER, type SteeringMode } from './ski-steering';
import type { SnowContact } from '../fx/intensity';
import { RagdollCrash } from './ragdoll-crash';
import { rapierReady } from './ragdoll-physics';
import {
  createRagdollJoints,
  createRagdollPose,
  PART,
  type RagdollPose,
  ragdollJoints,
} from './ragdoll-pose';

export const EYE_HEIGHT = 1.7;
/** How far the eye drops in a full tuck (m). */
const CROUCH_DROP = 0.6;
/** Slower than this, skating strides are really steps, so they sound like steps (m/s). */
const WALK_MAX = 2.5;
const TURN_RATE = STEER.turnRate; // rad/s with A/D (arcade steering)
/** Carving only on slopes up to this steep; on a halfpipe's walls the skis are swung. */
const CARVE_MAX_SLOPE = Math.cos((40 * Math.PI) / 180);
/** How fast A/D swing the skis while S holds the upper body (rad/s). */
const PIVOT_RATE = 3.5;
/** How quickly the skis swing back under you when S is released (1/s). */
const REALIGN_RATE = 6;
/** Slower than this a touch hockey stop stops following the path round (m/s). */
const HOCKEY_TRACK_MIN = 1.5;
/** Most the skis can be twisted away from where you face (rad). */
const MAX_TWIST = (110 * Math.PI) / 180;
const CHASE_DISTANCE = 4.5;
const UP = new Vector3(0, 1, 0);
const FORWARD = new Vector3(0, 0, -1);
/** Flips turn about the centre of mass, this far up the body from the feet (m). */
const COM_HEIGHT = 0.9;
/** Crashed in first person, the eye drops this close to the snow (m). */
const CRASH_EYE = 0.45;
/** After touchdown, how quickly what's left of the flip (an off landing) settles (1/s). */
const SETTLE_RATE = 12;
/** Largest acceleration the body leans against (m/s²); filters landing spikes. */
const MAX_BALANCE_ACCEL = 1.3 * SKI.gravity;
/** How quickly the body's balance follows changes in acceleration (1/s). */
const BALANCE_RATE = 6;
const ZERO = new Vector3();
/** A crash's tumble: the feet trip and the body pitches over the way it was going (rad/s per m/s). */
const TRIP_SPIN = 0.45;
/** Catching an edge slams you over onto it (rad/s per m/s, and at least). */
const EDGE_SLAM = 0.7;
const EDGE_SLAM_MIN = 3;
/** First person in a tumble: how much of the head's turning the view takes. */
const RAGDOLL_VIEW = 0.55;
/** The torso this close to the snow (m) presses a mark into it. */
const BODY_MARK_GAP = 0.24;
const RIDING_STANCE = initialStance();
const RIDING_FEET = { left: { ...RIDING_STANCE.left }, right: { ...RIDING_STANCE.right } };
/**
 * Camera motion (Options → Camera, `cameraSettings.cameraMotion`, off by default): the chase
 * camera is pushed against the skier's acceleration (m per m/s², at most `maxLag` m) and eases
 * back at `follow` /s; it rolls `roll` × the body's lean, and shakes up to `shake` m from
 * `shakeFrom` to `shakeFull` m/s. All scaled by the setting.
 */
export const CAMERA_MOTION = {
  accelLag: 0.09,
  maxLag: 1.2,
  follow: 4,
  roll: 0.12,
  shake: 0.012,
  shakeFrom: 12,
  shakeFull: 32,
};

export type SkiCamera = 'first-person' | 'chase';

/**
 * Ski mode: mouse looks and steers, A/D also turn. With carving steering (default) you look
 * where you want to go and the skis are edged round on their sidecut (`ski-steering.ts`);
 * with arcade steering the skis point where you look. Either way
 * W skates, Ctrl toggles a tuck, Shift snowploughs, Space jumps, V swaps camera.
 * Holding S locks the upper body to where you face and lets A/D swing just the skis,
 * e.g. sideways across your path for a hockey stop. [ and ] lean forward and back; in
 * the air they flip you (front flip / backflip).
 */
export class SkiControls {
  readonly look = new Look(FLY.mouseSensitivity);
  readonly model = new SkierModel();
  readonly skier = this.model.root;
  private readonly stance = initialStance();
  view: SkiCamera = 'first-person';
  /** How the current skis handle (see `setSetup`). */
  private handling = DEFAULT_HANDLING;
  /** Ski or snowboard (see `setDiscipline`). A board gates off poling and the plough. */
  private discipline: Discipline = 'ski';
  /** Handling for whichever discipline is active. */
  private skiHandlingValue = DEFAULT_HANDLING;
  private boardHandlingValue = boardHandling(DEFAULT_BOARD_SETUP);
  private boardGeo: BoardGeometry = boardGeometry(DEFAULT_BOARD_SETUP);
  /** On a board, W is pushing with the back foot out of its binding (see `boardPushes`). */
  pushing = false;
  /** Carving (edge and sidecut turn you) or arcade (skis point where you look). */
  steering: SteeringMode = 'carve';

  private readonly state: SkiState = {
    position: new Vector3(),
    velocity: new Vector3(),
    yaw: 0,
    airborne: false,
  };
  private readonly euler = new Euler(0, 0, 0, 'YXZ');
  private readonly normal = new Vector3();
  private readonly q = new Quaternion();
  private readonly qYaw = new Quaternion();
  private readonly qFlip = new Quaternion();
  /** The skier's orientation on the slope, before any flip or crash. */
  private readonly grounded = new Quaternion();
  private readonly axis = new Vector3();
  private readonly com = new Vector3();
  /**
   * Visible flip: the skis' pitch relative to the slope below (rad, > 0 = rotating back).
   * Whatever's left at touchdown settles out over a few frames.
   */
  private flip = 0;
  /** Ctrl toggles the tuck; skating, ploughing or a crash stand you back up. */
  tucked = false;
  /** W double-poles rather than skates (see `SKI.poleMinSpeed`). */
  private poling = false;
  /** Smoothed rate the direction of travel is turning (rad/s, > 0 = left). */
  private turnRate = 0;
  private travelYaw = 0;
  /** Direction the skis point (Look.yaw convention); can differ from the view while S is held. */
  private skiYaw = 0;
  private readonly prevVelocity = new Vector3();
  /** Smoothed acceleration of the skier (m/s², world). */
  private readonly accel = new Vector3();
  /** Direction the body balances along, in the skier's slope-aligned frame. */
  private readonly bodyUp = new Vector3(0, 1, 0);
  private readonly inverse = new Quaternion();
  /** What the skis are doing to the snow this frame (for spray, trails and sound). */
  readonly contact: SnowContact = { speed: 0, sideslip: 0, edge: 0, onSnow: false, groomed: true };
  /** Impact speed (m/s) if you landed this frame, else 0. */
  landingImpact = 0;
  /** A foot stepped this frame (walking, climbing or slow skating). */
  footstep = false;
  /** Poles planted this frame. */
  polePlant = false;
  /** Caught an edge this frame (snowboard): triggered a crash. */
  caughtEdge = false;
  /** The ragdoll crash under way (null: skiing, or the scripted crash if Rapier isn't loaded). */
  private crash: RagdollCrash | null = null;
  /** Tests: catch an edge on the next frame riding a board on the snow (the real path). */
  forceEdgeCatch = false;
  /** Strongest body impact this frame in a ragdoll crash (m/s), else 0. */
  ragdollImpact = 0;
  private readonly crashJoints = createRagdollJoints();
  private readonly viewQ = new Quaternion();
  /** Riding switch (snowboard travelling tail-first): less stable this frame. */
  switchRiding = false;
  /** How the touchdown went, if you landed this frame (flips counted). */
  landing: Landing | null = null;
  /** The last landing that came out of the air (for tests and the HUD). */
  lastLanding: Landing | null = null;
  /** Secondary motion (absorption, pole plants, counter-rotation, springs; `ski-motion.ts`). */
  readonly motion = initialMotion();
  /** What the model shows (and others see): the stance with the motion folded in. */
  private readonly shown: Stance = { ...initialStance(), plant: [0, 0], counter: 0 };
  /** Camera motion: the chase camera's smoothed offset, this frame's dt, and its clock. */
  private readonly camOffset = new Vector3();
  private camDt = 0;
  private camTime = 0;
  private readonly rawAccel = new Vector3();
  private readonly forward = new Vector3();

  constructor(
    private readonly camera: PerspectiveCamera,
    private readonly terrain: SkiTerrain,
    private readonly bounds: Bounds,
  ) {
    this.skier.visible = false;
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

  get velocity(): Vector3 {
    return this.state.velocity;
  }

  /** Where the skis are (the camera may be behind, in chase view). */
  get feet(): Vector3 {
    return this.state.position;
  }

  /** Walking uphill (W on a slope too steep to skate). */
  get climbing(): boolean {
    return this.state.climbing ?? false;
  }

  get airborne(): boolean {
    return this.state.airborne;
  }

  /** Sliding a snow park rail. */
  get onRail(): boolean {
    return this.state.rail ?? false;
  }

  /** Down in the snow after a botched landing. */
  get crashed(): boolean {
    return (this.state.crash ?? 0) > 0 || this.crash !== null;
  }

  /** In a ragdoll crash (tumbling or getting up), not the scripted fallback. */
  get ragdolling(): boolean {
    return this.crash !== null;
  }

  /** The ragdoll crash under way, if any (for tests and the HUD). */
  get ragdoll(): RagdollCrash | null {
    return this.crash;
  }

  /**
   * Tumble (a hard landing from the air, thrown out of a crashed aircraft), then stand up,
   * like a botched flip. `velocity` is the body's (default: the skier's) and `spin` any
   * extra rotation (rad/s, world).
   */
  tumble(velocity?: Vector3, spin?: Vector3): void {
    if (velocity) this.state.velocity.copy(velocity);
    this.state.crash = SKI.crashTime;
    this.startCrash(this.state.velocity, spin);
  }

  /**
   * Put the skier at a pose whose altitude is eye height. If that's above the snow you
   * start in the air and fall (keeping `velocity`, e.g. momentum carried over from flying);
   * below it, you're placed on the surface.
   */
  place(pose: Pose, velocity?: Vector3): void {
    const p = this.state.position;
    p.set(pose.east, 0, -pose.north);
    const ground = this.terrain.height(p.x, p.z);
    p.y = Math.max(ground, pose.altitude - EYE_HEIGHT);
    this.state.airborne = p.y > ground + SKI.airThreshold;
    this.state.velocity.copy(velocity ?? ZERO);
    if (!this.state.airborne) {
      // On the snow: keep only the motion along the slope.
      surfaceNormal(this.terrain, p.x, p.z, this.normal);
      this.state.velocity.addScaledVector(this.normal, -this.state.velocity.dot(this.normal));
    }
    this.look.heading = pose.heading;
    this.look.pitchDegrees = Math.min(pose.pitch, 10);
    this.skiYaw = this.look.yaw;
    this.state.yaw = this.skiYaw;
    surfaceNormal(this.terrain, p.x, p.z, this.normal);
    this.state.pitch = slopePitch(this.skiYaw, this.normal);
    this.state.takeoffPitch = this.state.pitch;
    this.state.pitchRate = 0;
    this.state.crash = 0;
    this.endCrash();
    this.state.edge = 0;
    this.flip = 0;
    this.tucked = false;
    this.prevVelocity.copy(this.state.velocity);
    this.accel.set(0, 0, 0);
    Object.assign(this.motion, initialMotion());
    this.camOffset.set(0, 0, 0);
    this.updateCamera();
  }

  /** Change skis: handling and the visible skis follow the setup. */
  setSetup(setup: SkiSetup): void {
    this.skiHandlingValue = skiHandling(setup);
    this.model.setSkiSetup(setup);
    if (this.discipline === 'ski') this.handling = this.skiHandlingValue;
  }

  /** Ski or snowboard. Flips the handling and the body/board model together. */
  setDiscipline(discipline: Discipline, board: BoardSetup = DEFAULT_BOARD_SETUP): void {
    this.discipline = discipline;
    this.boardHandlingValue = boardHandling(board);
    this.handling = discipline === 'snowboard' ? this.boardHandlingValue : this.skiHandlingValue;
    this.model.setSnowboard(discipline === 'snowboard', board.stance === 'regular');
    this.model.setBoardSetup(board);
    this.boardGeo = boardGeometry(board);
  }

  /** Change the board's geometry/stance (handling and the deck follow). */
  setBoardSetup(board: BoardSetup): void {
    this.boardHandlingValue = boardHandling(board);
    if (this.discipline === 'snowboard') this.handling = this.boardHandlingValue;
    this.model.setBoardSetup(board);
    this.boardGeo = boardGeometry(board);
  }

  get isSnowboard(): boolean {
    return this.discipline === 'snowboard';
  }

  setActive(active: boolean): void {
    this.skier.visible = active;
    if (active) this.model.setFlyingDrone(false);
    this.model.setOpacity(1);
    this.model.setStowed(false);
    this.applyView();
  }

  /**
   * Out of body (flying the drone): the skier stays where you left it, standing with the
   * drone's controller and drawn whole whatever the view, while you fly the drone.
   */
  showFrozen(): void {
    if (this.crash) {
      // Mid-crash: back on your feet where you lie, holding the controller.
      const c = this.crash;
      if (c.phase === 'tumble') c.yaw = this.look.yaw;
      this.finishCrash(c);
      this.updateCamera();
    }
    this.skier.visible = true;
    this.model.setFirstPerson(false);
    this.model.setFlyingDrone(true);
  }

  setView(view: SkiCamera): void {
    this.view = view;
    this.applyView();
  }

  groundAt(x: number, z: number): number {
    return this.terrain.height(x, z);
  }

  /**
   * Pose the skier riding a lift: `crouch` ~0.6 seated on a chair, ~0.15 standing.
   * In a cabin the skis and poles are stowed, and `sit` seats you on a bench.
   */
  /** Pose the skier on a lift. `sit`: on a chair or bench; `stowed`: skis in a cabin rack. */
  showRiding(
    feet: Vector3,
    yaw: number,
    crouch: number,
    { sit, stowed = false }: { sit?: Stance['sit']; stowed?: boolean } = {},
  ): void {
    this.skier.visible = true;
    this.model.setOpacity(1);
    this.model.setFirstPerson(this.view === 'first-person', (sit?.amount ?? 0) > 0.5);
    this.model.setStowed(stowed);
    this.skier.position.copy(feet);
    this.skier.quaternion.setFromAxisAngle(UP, yaw);
    RIDING_STANCE.crouch = crouch;
    // Seated, the poles hang down beside the skis; standing, they trail behind.
    const seated = (sit?.amount ?? 0) > 0.5;
    RIDING_STANCE.poleSweep = seated ? -0.25 : crouch > 0.5 ? 1.1 : 0.4;
    RIDING_STANCE.sit = sit;
    // Standing on a board in the loading zone: feet on its bindings. Seated or in a cabin the
    // boots are side by side (the board hangs off the lead one, or is stowed).
    const onBoard = this.discipline === 'snowboard' && !sit && !stowed;
    const stand = onBoard ? boardFeet(this.boardGeo, 0, false, 0) : RIDING_FEET;
    Object.assign(RIDING_STANCE.left, stand.left);
    Object.assign(RIDING_STANCE.right, stand.right);
    this.model.apply(RIDING_STANCE, UP);
  }

  /** World positions of the two skis (after this frame's pose). */
  skiPositions(left: Vector3, right: Vector3): void {
    this.skier.updateMatrixWorld(true);
    this.model.skiPosition('left', left);
    this.model.skiPosition('right', right);
  }

  /** First person shows only your skis and boots below you; chase shows the whole skier. */
  private applyView(): void {
    this.model.setFirstPerson(this.view === 'first-person');
  }

  update(dt: number, input: Input): void {
    this.look.apply(input, (80 * Math.PI) / 180);
    if (this.crash) {
      this.updateCrash(dt);
      return;
    }
    const crashedBefore = this.crashed;
    const turn = input.turn;
    const pivot = input.down('KeyS');
    // Carving steering, on the snow and off the walls (in the air, on a rail, climbing or
    // walking the skis are swung where you look, as with arcade steering). S and the touch
    // hockey stop swing the skis themselves either way.
    const feet = this.state.position;
    surfaceNormal(this.terrain, feet.x, feet.z, this.normal);
    const groomed = this.terrain.groomed?.(feet.x, feet.z) ?? true;
    const speedNow = this.state.velocity.length();
    const carving =
      this.steering === 'carve' &&
      !pivot &&
      input.hockey === 0 &&
      !this.crashed &&
      !this.state.airborne &&
      !this.state.rail &&
      !this.state.climbing &&
      this.normal.y > CARVE_MAX_SLOPE &&
      !(this.terrain.paved?.(feet.x, feet.z) ?? false);
    // Q / E lean forward / back (flips in the air); E at a lift boards it instead (main).
    // [ and ] still work, and the touch buttons send them.
    const leanForward = input.down('KeyQ') || input.down('BracketLeft');
    const leanBack = input.down('KeyE') || input.down('BracketRight');
    const lean = (leanForward ? 1 : 0) - (leanBack ? 1 : 0);
    if (this.crashed) {
      // Down in the snow: no steering. The physics swings you round to face downhill,
      // and your view follows so you get up looking down the slope.
      this.look.yaw += wrapAngle(this.state.yaw - this.look.yaw) * Math.min(1, dt * 4);
    } else if (input.hockey !== 0) {
      // Touch's hockey stop: the skis swing at S + A/D's rate to square across the path
      // (not the view, which may be off it) and stay there as gravity bends it, so they
      // never swing past and carve you round backwards (holding S + A/D can).
      const v = this.state.velocity;
      if (Math.hypot(v.x, v.z) > HOCKEY_TRACK_MIN) {
        const across = Math.atan2(-v.x, -v.z) + (input.hockey * Math.PI) / 2;
        const step = PIVOT_RATE * this.handling.pivotRate * dt;
        const d = wrapAngle(across - this.skiYaw);
        this.skiYaw += Math.max(-step, Math.min(step, d));
        // Past the most you can twist, the body comes round with the skis.
        const twist = wrapAngle(this.skiYaw - this.look.yaw);
        if (Math.abs(twist) > MAX_TWIST) this.look.yaw += twist - Math.sign(twist) * MAX_TWIST;
      }
    } else if (pivot) {
      // Upper body stays put; only the skis swing.
      const twist = wrapAngle(
        this.skiYaw + turn * PIVOT_RATE * this.handling.pivotRate * dt - this.look.yaw,
      );
      this.skiYaw = this.look.yaw + Math.max(-MAX_TWIST, Math.min(MAX_TWIST, twist));
    } else if (carving) {
      // Look where you want to go: A/D swing the view no faster than the skis can carve,
      // and the physics edges the skis round toward it (below).
      this.look.yaw += turn * keyTurnRate('carve', speedNow, this.handling, groomed) * dt;
    } else {
      this.look.yaw += turn * TURN_RATE * this.handling.turnRate * dt;
      const twist = wrapAngle(this.skiYaw - this.look.yaw);
      this.skiYaw = this.look.yaw + twist * Math.exp(-REALIGN_RATE * dt);
    }
    if (!this.crashed) this.state.yaw = this.skiYaw;
    // While carving, the gap to where you look is turn still to come, not a twist: the body
    // stays square to the skis except for the part being pivoted round (`skid`).
    const steer = carving
      ? carveIntent(wrapAngle(this.look.yaw - this.skiYaw), speedNow, this.handling, groomed)
      : undefined;

    const plough = input.down('ShiftLeft', 'ShiftRight');
    if (input.wasPressed('ControlLeft', 'ControlRight')) this.tucked = !this.tucked;
    if (
      plough ||
      input.wasPressed('KeyW', 'ShiftLeft', 'ShiftRight') ||
      input.down('KeyW') ||
      this.crashed
    ) {
      this.tucked = false;
    }
    const tuck = this.tucked;
    const forward = input.down('KeyW') && !plough;
    const flatSpeed = Math.hypot(this.state.velocity.x, this.state.velocity.z);
    // A board has no poles: W pushes with the back foot out of its binding, at low speed and
    // where it's too flat to glide; otherwise the foot stays strapped in and W does nothing.
    const board = this.discipline === 'snowboard';
    this.poling = board ? false : doublePoling(flatSpeed, this.poling);
    this.pushing =
      board &&
      forward &&
      !this.state.airborne &&
      !this.crashed &&
      boardPushes(flatSpeed, -(this.state.pitch ?? 0), this.pushing);
    const skate = board ? this.pushing : forward && (!this.poling || this.climbing);
    const pole = forward && !skate;
    const wasAirborne = this.state.airborne;
    const fallSpeed = -this.state.velocity.y;
    // What the crash, if this step brings one, carries into the ragdoll.
    const before = this.crashVelocity.copy(this.state.velocity);
    const pitchRate = this.state.pitchRate ?? 0;
    // Riding switch (a board going tail-first) is less stable: penalise the handling this
    // frame. Only the physics feels it; steering (turn / pivot above) is unchanged.
    this.switchRiding =
      this.discipline === 'snowboard' &&
      !this.state.airborne &&
      ridingSwitch(this.skiYaw, this.state.velocity.x, this.state.velocity.z);
    const handling = this.switchRiding ? switchHandling(this.handling) : this.handling;
    stepSki(
      this.state,
      {
        tuck,
        push: skate,
        pole,
        brake: plough,
        jump: input.wasPressed('Space') && !this.state.airborne,
        ollie: this.discipline === 'snowboard',
        lean,
        carve: steer,
      },
      dt,
      this.terrain,
      handling,
    );

    if (this.crashed || steer) this.skiYaw = this.state.yaw;
    if (!this.state.airborne) {
      // Ease the body and view down onto the slope rather than snapping.
      this.flip = Math.abs(this.flip) < 1e-3 ? 0 : this.flip * Math.exp(-SETTLE_RATE * dt);
    }
    this.landing = this.state.landing ?? null;
    if (this.landing) this.lastLanding = this.landing;

    const p = this.state.position;
    this.terrain.collide?.(p, this.state.velocity);
    p.x = Math.min(Math.max(p.x, this.bounds.minX), this.bounds.maxX);
    p.z = Math.min(Math.max(p.z, this.bounds.minZ), this.bounds.maxZ);

    // Edging follows how sharply the path is actually curving, not where you look.
    const v = this.state.velocity;
    const speed = Math.hypot(v.x, v.z);
    if (speed > 0.5 && dt > 0) {
      const yaw = Math.atan2(-v.x, -v.z);
      let d = yaw - this.travelYaw;
      d = Math.atan2(Math.sin(d), Math.cos(d));
      this.travelYaw = yaw;
      this.turnRate += (d / dt - this.turnRate) * Math.min(1, dt * 6);
    } else {
      this.turnRate *= Math.exp(-dt * 6);
    }
    // Sideways slide relative to the skis (m/s, > 0 = sliding toward the skis' right).
    const sideslip = v.x * Math.cos(this.skiYaw) - v.z * Math.sin(this.skiYaw);

    // Load through the skis in g along the slope normal: 1 on a steady slope, more in a
    // compression or on landing, less over a crest. The legs flex with it (`ski-motion`).
    let load = 1;
    if (dt > 0 && !this.state.airborne) {
      this.rawAccel.copy(v).sub(this.prevVelocity).divideScalar(dt);
      load = (this.rawAccel.dot(this.normal) + SKI.gravity * this.normal.y) / SKI.gravity;
    }
    // Balance: the body lines up with the force the snow pushes back with, which is
    // gravity plus the acceleration. Standing on a side slope you stay vertical (so you
    // tilt uphill relative to the snow); carving you lean into the turn; in a hockey
    // stop you lean back against the mountain. In the air there's nothing to push on.
    if (dt > 0) {
      const raw = this.state.airborne
        ? ZERO
        : this.prevVelocity
            .sub(v)
            .multiplyScalar(-1 / dt)
            .clampLength(0, MAX_BALANCE_ACCEL);
      this.accel.lerp(raw, 1 - Math.exp(-BALANCE_RATE * dt));
    }
    this.prevVelocity.copy(v);
    this.orient();
    // Relative to the skis on the slope; a flip turns the whole body, balance and all.
    this.inverse.copy(this.grounded).invert();
    this.bodyUp
      .set(this.accel.x, this.accel.y + SKI.gravity, this.accel.z)
      .normalize()
      .applyQuaternion(this.inverse);
    // Edge angle: how far the balance line tips across the skis from the slope normal.
    const balanceEdge = Math.atan2(-this.bodyUp.x, this.bodyUp.y);

    // Catching an edge (snowboard): committing the downhill edge into a fast sideways slide
    // throws you. Gated behind the same forgiveness as a ski crash — it takes a genuine
    // mistake at speed, and tumbles you to a stop exactly like a botched landing.
    if (
      this.discipline === 'snowboard' &&
      !this.state.airborne &&
      !this.onRail &&
      !this.crashed &&
      (catchesEdge(speed, sideslip, balanceEdge) || this.forceEdgeCatch)
    ) {
      this.forceEdgeCatch = false;
      this.state.crash = SKI.crashTime;
      this.state.velocity.multiplyScalar(0.5);
      this.caughtEdge = true;
    } else {
      this.caughtEdge = false;
    }
    if (!crashedBefore && (this.state.crash ?? 0) > 0) {
      // A crash: tumble on the ragdoll with the momentum it had. A botched flip keeps its
      // rotation; a caught edge slams you over onto the edge it caught.
      const spin = this.crashSpin.set(0, 0, 0);
      if (this.caughtEdge) {
        const across = Math.min(Math.abs(sideslip), speed);
        const side = this.axis.set(Math.cos(this.skiYaw), 0, -Math.sin(this.skiYaw));
        side.multiplyScalar(Math.sign(sideslip) || 1);
        spin.crossVectors(UP, side).multiplyScalar(Math.max(EDGE_SLAM_MIN, EDGE_SLAM * across));
        before.multiplyScalar(0.9);
      } else {
        this.axis.set(Math.cos(this.skiYaw), 0, -Math.sin(this.skiYaw));
        spin.copy(this.axis).multiplyScalar(pitchRate);
        before.multiplyScalar(0.85);
      }
      if (this.startCrash(before, spin)) {
        this.updateCrash(0);
        return;
      }
    }

    this.landingImpact = wasAirborne && !this.state.airborne ? Math.max(0, fallSpeed) : 0;
    Object.assign(this.contact, {
      speed,
      sideslip,
      edge: balanceEdge,
      // A rail is steel: no spray, trail or snow scrape.
      onSnow: !this.state.airborne && !this.state.rail,
      groomed: this.terrain.groomed?.(p.x, p.z) ?? true,
    });
    const events = updateStance(
      this.stance,
      {
        speed,
        sideslip,
        twist: steer ? steer.skid : wrapAngle(this.look.yaw - this.skiYaw),
        turnRate: this.turnRate,
        balanceEdge,
        plough,
        skate,
        pole,
        climb: this.state.climbing ?? false,
        tuck,
        airborne: this.state.airborne,
        foreAft: this.crashed ? 0 : lean,
        crashed: this.crashed,
        edgeRate: this.handling.edgeRate,
        board: board ? this.boardGeo : undefined,
      },
      dt,
    );
    // Secondary motion: the legs absorb, poles plant at the edge change (and swing with a
    // skating stride), the chest counter-rotates toward the fall line, and springs settle.
    const activity: Activity = this.crashed
      ? 'crash'
      : board
        ? 'board'
        : this.climbing
          ? 'climb'
          : skate
            ? 'skate'
            : pole
              ? 'pole'
              : plough
                ? 'plough'
                : tuck
                  ? 'tuck'
                  : 'ski';
    const n = this.normal;
    this.forward.set(-Math.sin(this.skiYaw), 0, -Math.cos(this.skiYaw));
    const moved = updateMotion(
      this.motion,
      {
        activity,
        speed,
        airborne: this.state.airborne,
        load,
        landingImpact: this.landingImpact,
        edge: balanceEdge,
        skatePhase: this.stance.skatePhase,
        // Downhill is along the slope normal's horizontal part.
        fallLine: Math.atan2(-n.x, -n.z) - this.skiYaw,
        steepness: Math.hypot(n.x, n.z),
        lean: this.stance.lean,
        twist: this.stance.twist,
        accelForward: this.accel.dot(this.forward),
      },
      dt,
    );
    // Every push on a board is a foot on the snow.
    this.footstep = events.step && (board || this.climbing || speed < WALK_MAX);
    // Double-poling, and a carving plant's tip into the snow (skating strides are steps).
    this.polePlant = events.plant || (moved.plant && activity === 'ski');
    this.camDt = dt;
    this.updateCamera();
    this.camDt = 0;
  }

  /**
   * The stance the model shows, which is also what others see: the controller's, with the
   * secondary motion folded in (absorption into the crouch, the chest's sway into the lean
   * fore and aft, the poles' swing, plants and counter-rotation). A board shows its own.
   */
  private shownStance(): Stance {
    const s = this.stance;
    if (this.discipline === 'snowboard') return s;
    const m = this.motion;
    const shown = Object.assign(this.shown, s);
    shown.crouch = Math.max(0, Math.min(1, s.crouch + m.absorb));
    shown.foreAft = Math.max(-1, Math.min(1, s.foreAft + m.pitch));
    shown.poleSweep = s.poleSweep + m.swing;
    shown.plant = m.plant;
    shown.counter = m.counter;
    return shown;
  }

  private readonly crashVelocity = new Vector3();
  private readonly crashSpin = new Vector3();
  private readonly standing: Stance = initialStance();

  /**
   * Start a ragdoll crash from the pose the model shows, moving at `velocity`, plus a trip
   * (the feet stop and the body pitches over the way it was going) and `spin`. False if
   * Rapier isn't loaded: the crash is then the scripted one.
   */
  private startCrash(velocity: Vector3, spin = ZERO): boolean {
    const R = rapierReady();
    if (!R || this.crash) return !!this.crash;
    const seed = this.model.readRagdoll(createRagdollPose());
    const flat = Math.hypot(velocity.x, velocity.z);
    const trip = new Vector3();
    if (flat > 0.5) {
      trip.set(velocity.x / flat, 0, velocity.z / flat);
      trip.crossVectors(UP, trip).multiplyScalar(TRIP_SPIN * flat);
    }
    trip.add(spin);
    const terrain = this.terrain;
    try {
      this.crash = new RagdollCrash(
        R,
        {
          height: (x, z) => terrain.height(x, z),
          normal: (x, z, out) => surfaceNormal(terrain, x, z, out),
          board:
            this.discipline === 'snowboard'
              ? { lead: this.model.boardLead, ...this.model.boardInBoot() }
              : undefined,
        },
        seed,
        velocity,
        trip,
        this.look.yaw,
      );
    } catch (e) {
      console.warn('Ragdoll crash failed, falling back to the scripted one:', e);
      this.crash = null;
      return false;
    }
    this.tucked = false;
    this.flip = 0;
    this.viewQ.copy(this.camera.quaternion);
    return true;
  }

  /** A frame of the ragdoll crash: the tumble, then the get-up, then back to skiing. */
  private updateCrash(dt: number): void {
    const c = this.crash!;
    c.update(dt, (feet, yaw, out) => this.standingPose(feet, yaw, out));
    this.ragdollImpact = c.impact;
    const s = this.state;
    s.position.copy(c.feet);
    s.velocity.copy(c.velocity);
    s.airborne = false;
    s.crash = SKI.crashTime;
    s.landing = undefined;
    this.landing = null;
    this.landingImpact = 0;
    this.footstep = false;
    this.polePlant = false;
    this.caughtEdge = false;
    this.switchRiding = false;
    if (c.phase !== 'tumble') {
      // Getting up: the view comes round to face downhill with the body.
      this.look.yaw += wrapAngle(c.yaw - this.look.yaw) * Math.min(1, dt * 4);
    }
    if (c.phase === 'done') {
      this.finishCrash(c);
      this.camDt = dt;
      this.updateCamera();
      this.camDt = 0;
      return;
    }
    // Sliding on the snow: a scrape (sound, spray), and a mark where the torso drags.
    const speed = c.velocity.length();
    const touching = c.phase === 'tumble' && this.bodyContact(this.markAt) < BODY_MARK_GAP;
    Object.assign(this.contact, {
      speed,
      sideslip: touching ? speed : 0,
      edge: 0,
      onSnow: touching,
      groomed: this.terrain.groomed?.(s.position.x, s.position.z) ?? true,
    });
    this.model.applyRagdoll(c.pose);
    this.ragdollCamera(dt);
  }

  private readonly markAt = new Vector3();

  /**
   * Where the torso is nearest the snow (between the pelvis and the chest), on the snow, and
   * how far above it (m): a crash's body mark.
   */
  bodyContact(out: Vector3): number {
    const c = this.crash;
    if (!c) return Infinity;
    const chest = this.forward
      .set(0, 0.28, 0)
      .applyQuaternion(c.pose.q[PART.chest]!)
      .add(c.pose.pelvis);
    const a = c.pose.pelvis;
    const ha = a.y - this.terrain.height(a.x, a.z);
    const hb = chest.y - this.terrain.height(chest.x, chest.z);
    out.copy(ha < hb ? a : chest);
    out.y = this.terrain.height(out.x, out.z);
    return Math.min(ha, hb) - 0.15;
  }

  /** The live standing pose at `feet`, facing `yaw`: where a get-up ends. */
  private standingPose(feet: Vector3, yaw: number, out: RagdollPose): void {
    this.state.position.copy(feet);
    this.skiYaw = yaw;
    this.standStance();
    surfaceNormal(this.terrain, feet.x, feet.z, this.normal);
    this.q.setFromUnitVectors(UP, this.normal);
    this.qYaw.setFromAxisAngle(UP, yaw);
    this.skier.position.copy(feet);
    this.skier.quaternion.copy(this.q).multiply(this.qYaw);
    this.inverse.copy(this.skier.quaternion).invert();
    this.bodyUp.set(0, 1, 0).applyQuaternion(this.inverse);
    this.model.apply(this.standing, this.bodyUp);
    this.model.readRagdoll(out);
  }

  /** Standing still on the skis (or the board). */
  private standStance(): Stance {
    const st = Object.assign(this.standing, initialStance());
    if (this.discipline === 'snowboard') {
      const feet = boardFeet(this.boardGeo, 0, false, 0);
      st.left = feet.left;
      st.right = feet.right;
    }
    return st;
  }

  /** Up and facing downhill: skiing again, standing still. */
  private finishCrash(c: RagdollCrash): void {
    this.crash = null;
    c.dispose();
    const s = this.state;
    s.position.copy(c.feet);
    s.velocity.set(0, 0, 0);
    s.yaw = c.yaw;
    this.skiYaw = c.yaw;
    this.look.yaw = c.yaw;
    s.crash = 0;
    surfaceNormal(this.terrain, c.feet.x, c.feet.z, this.normal);
    s.pitch = slopePitch(c.yaw, this.normal);
    s.takeoffPitch = s.pitch;
    s.pitchRate = 0;
    s.edge = 0;
    this.flip = 0;
    const st = this.standStance();
    Object.assign(this.stance, st, { left: { ...st.left }, right: { ...st.right } });
    Object.assign(this.motion, initialMotion());
    this.prevVelocity.set(0, 0, 0);
    this.accel.set(0, 0, 0);
    this.bodyUp.set(0, 1, 0);
    this.ragdollImpact = 0;
    Object.assign(this.contact, { speed: 0, sideslip: 0, edge: 0, onSnow: true });
  }

  /** Stop any ragdoll crash now (a teleport, a new mode). */
  private endCrash(): void {
    this.crash?.dispose();
    this.crash = null;
  }

  /**
   * The camera in a ragdoll crash. Chase: orbiting the pelvis. First person: at the head,
   * taking some of its turning (all of it would be sickening), smoothed.
   */
  private ragdollCamera(dt: number): void {
    const c = this.crash!;
    const pelvis = c.pose.pelvis;
    this.com.copy(pelvis);
    if (this.view === 'first-person') {
      const j = ragdollJoints(c.pose, this.crashJoints);
      const headQ = c.pose.q[PART.head]!;
      this.camera.position.set(0, 0.05, -0.08).applyQuaternion(headQ).add(j.origins[PART.head]!);
      this.euler.set(this.look.pitch, this.look.yaw, 0);
      const target = this.q.setFromEuler(this.euler).slerp(headQ, RAGDOLL_VIEW);
      this.viewQ.slerp(target, dt > 0 ? 1 - Math.exp(-10 * dt) : 1);
      this.camera.quaternion.copy(this.viewQ);
    } else {
      const chase = CHASE_DISTANCE * cameraSettings.chaseDistance;
      const elevation = 0.25 - this.look.pitch;
      const back = chase * Math.cos(elevation);
      const cam = this.camera.position;
      cam.set(
        pelvis.x + Math.sin(this.look.yaw) * back,
        pelvis.y + 0.3 + chase * Math.sin(elevation),
        pelvis.z + Math.cos(this.look.yaw) * back,
      );
      cam.y = Math.max(cam.y, this.terrain.height(cam.x, cam.z) + 1);
      this.camera.lookAt(pelvis);
      this.viewQ.copy(this.camera.quaternion);
    }
  }

  private updateCamera(): void {
    const p = this.state.position;
    const eye = EYE_HEIGHT - CROUCH_DROP * this.stance.crouch;

    this.orient();
    // Down in the snow, the view drops and rolls with the tumble, then you stand back up.
    const down = this.crashDown();
    if (this.view === 'first-person') {
      // Head follows the body's lean a little, and bobs with skating strides.
      const bob = Math.abs(Math.sin(this.stance.skatePhase)) * 0.04 * (1 - this.stance.crouch);
      const height = eye - bob + (CRASH_EYE - eye) * down;
      this.euler.set(
        this.look.pitch - 0.08 * this.stance.foreAft - 0.3 * down,
        this.look.yaw,
        this.stance.lean * 0.3 + 1.1 * down,
      );
      this.camera.quaternion.setFromEuler(this.euler);
      if (this.flip !== 0) {
        // Mid-flip the head swings round the centre of mass, and the view turns with it.
        this.qFlip.setFromAxisAngle(this.axis, this.flip);
        this.camera.position
          .set(0, height - COM_HEIGHT, 0)
          .applyQuaternion(this.qFlip)
          .add(this.com);
        this.camera.quaternion.premultiply(this.qFlip);
      } else {
        this.camera.position.set(p.x, p.y + height, p.z);
      }
    } else {
      // Orbit behind the skier; looking down raises the camera.
      const chase = CHASE_DISTANCE * cameraSettings.chaseDistance;
      const elevation = 0.25 - this.look.pitch;
      const back = chase * Math.cos(elevation);
      const cam = this.camera.position;
      cam.set(
        p.x + Math.sin(this.look.yaw) * back,
        p.y + 1.2 + chase * Math.sin(elevation),
        p.z + Math.cos(this.look.yaw) * back,
      );
      const motion = cameraSettings.cameraMotion;
      if (motion > 0) {
        // The camera is pushed against the skier's acceleration and eases back, so it drops
        // back as you speed up, swings wide in a turn and closes in as you brake; it rolls a
        // little into the lean, and shakes faintly at speed.
        const M = CAMERA_MOTION;
        const dt = this.camDt;
        const target = this.accel
          .clone()
          .multiplyScalar(-M.accelLag * motion)
          .clampLength(0, M.maxLag * motion);
        if (dt > 0) this.camOffset.lerp(target, 1 - Math.exp(-M.follow * dt));
        this.camTime += dt;
        cam.add(this.camOffset);
        const speed = this.state.velocity.length();
        const t = this.camTime;
        const shake =
          M.shake *
          motion *
          Math.max(0, Math.min(1, (speed - M.shakeFrom) / (M.shakeFull - M.shakeFrom)));
        cam.x += shake * Math.sin(t * 71);
        cam.y += shake * Math.sin(t * 89 + 1);
      } else {
        this.camOffset.set(0, 0, 0);
      }
      cam.y = Math.max(cam.y, this.terrain.height(cam.x, cam.z) + 1);
      // Watch the centre of mass, so a flip spins in place in the middle of the view.
      this.camera.lookAt(this.com);
      if (motion > 0) this.camera.rotateZ(this.stance.lean * CAMERA_MOTION.roll * motion);
    }

    this.model.apply(this.shownStance(), this.bodyUp);
  }

  /** How far into lying in the snow a crash is: 0 skiing, 1 sprawled. */
  private crashDown(): number {
    const left = this.state.crash ?? 0;
    if (left <= 0) return 0;
    const since = SKI.crashTime - left;
    // Hit the deck in ~0.2 s, stay down, get up over the last ~0.5 s.
    return Math.min(1, since / 0.2, left / 0.5);
  }

  /**
   * Skis flat on the slope, pointing where the skis point. In the air the whole skier
   * also turns about the centre of mass by the flip (the skis' pitch off the slope below).
   * Crashed, the skier tips over onto their side and tumbles.
   */
  private orient(): void {
    const p = this.state.position;
    surfaceNormal(this.terrain, p.x, p.z, this.normal);
    this.q.setFromUnitVectors(UP, this.normal);
    this.qYaw.setFromAxisAngle(UP, this.skiYaw);
    this.skier.position.copy(p);
    this.skier.quaternion.copy(this.q).multiply(this.qYaw);
    this.grounded.copy(this.skier.quaternion);
    if (this.state.airborne) {
      // Wrapped: a completed rotation looks the same as none, so on touchdown only the
      // landing error is left to settle out (not a whole turn spun back the other way).
      this.flip = wrapAngle((this.state.pitch ?? 0) - slopePitch(this.skiYaw, this.normal));
    }
    this.com.set(0, COM_HEIGHT, 0).applyQuaternion(this.skier.quaternion).add(p);
    if (this.flip !== 0) {
      // About the skier's right-hand side: positive lifts the tips (backflip).
      this.axis.set(Math.cos(this.skiYaw), 0, -Math.sin(this.skiYaw));
      this.qFlip.setFromAxisAngle(this.axis, this.flip);
      this.skier.quaternion.premultiply(this.qFlip);
      this.skier.position.set(0, -COM_HEIGHT, 0).applyQuaternion(this.skier.quaternion);
      this.skier.position.add(this.com);
    }
    const down = this.crashDown();
    if (down > 0) {
      // Over onto the left side, with a cartwheel in the first moments of the slide.
      const since = SKI.crashTime - (this.state.crash ?? 0);
      const tumble = since < 0.6 ? 2 * Math.PI * Math.sqrt(since / 0.6) : 0;
      this.qFlip.setFromAxisAngle(FORWARD, down * (Math.PI / 2 - 0.15) + tumble);
      this.skier.quaternion.multiply(this.qFlip);
    }
  }
}

function wrapAngle(a: number): number {
  return Math.atan2(Math.sin(a), Math.cos(a));
}
