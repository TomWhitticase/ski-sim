import {
  Euler,
  Group,
  Matrix4,
  type PerspectiveCamera,
  Quaternion,
  type Scene,
  Vector3,
} from 'three/webgpu';

import { type AircraftParts, animateAircraft, createAircraft } from '../controls/aircraft-model';
import { AIRCRAFT_TYPES, type AircraftType, H125, PC6 } from '../controls/aircraft-types';
import { Drone } from '../controls/drone-model';
import type { FxSource } from '../fx/aircraft-fx';
import { createGliderRig, type GliderRig } from '../controls/glider-controls';
import { DEFAULT_OUTFIT, type Outfit, outfitsEqual } from '../controls/outfit';
import { SkierModel } from '../controls/ski-model';
import { createSkydiveRig, type SkydiveRig } from '../controls/skydive-controls';
import type { Stance } from '../controls/ski-stance';
import { emptyPose } from '../controls/wing-controls';
import { poseWing, type WingRig } from '../controls/wing-model';
import { initialStance } from '../controls/ski-stance';
import { createSnowmobile, type SnowmobileParts } from '../controls/snowmobile-model';
import { createState, Flag, SLOT, slotsToRagdoll, slotsToStance } from './codec';
import { blendRagdollPose, copyRagdollPose, createRagdollPose } from '../controls/ragdoll-pose';
import type { Player } from './session';

/** Name tags hide beyond this (m). */
const TAG_DISTANCE = 4000;
/** Tag height above the feet (m); a pilot's goes above the wing. */
const TAG_HEIGHT = 2.4;
const GLIDER_TAG_HEIGHT = 9;
const AIRCRAFT_TAG_HEIGHT = 4.5;
const OCCLUSION_SAMPLES = 32;
/** Into and out of a ragdoll crash, the pose blends over this long (s). */
const RAGDOLL_IN = 0.15;
const RAGDOLL_OUT = 0.3;
const smooth = (t: number) => t * t * (3 - 2 * t);
const grip = new Matrix4();
const gripQ = new Quaternion();

/** A carrier's grip (world) on this lift system, false if there's no such carrier. */
export type CarrierFrame = (line: number, carrier: number, out: Matrix4) => boolean;

/** Tag and minimap colours, by player number. */
export const PLAYER_COLOURS = [
  '#e8402f',
  '#1c7ed6',
  '#2f9e44',
  '#f59f00',
  '#ae3ec9',
  '#0c8599',
  '#e64980',
  '#5c940d',
  '#d9480f',
  '#3b5bdb',
  '#099268',
  '#c2255c',
  '#7048e8',
  '#f08c00',
  '#1098ad',
  '#495057',
];

export const playerColour = (player: number) => PLAYER_COLOURS[player % PLAYER_COLOURS.length]!;

/** One remote player: models built on first use for each mode, and a floating name tag. */
class RemoteAvatar {
  readonly root = new Group();
  readonly state = createState();
  readonly tag: HTMLElement;
  private readonly stance = initialStance();
  private skier?: SkierModel;
  private glider?: GliderRig;
  private readonly wing = emptyPose();
  private sled?: { parts: SnowmobileParts; rider: SkierModel };
  private drone?: Drone;
  private aircraft?: { parts: AircraftParts; pilot: SkierModel; type: AircraftType };
  private skydiver?: SkydiveRig;
  private time = 0;
  private readonly up = new Vector3();
  private readonly position = new Vector3();
  private readonly velocity = new Vector3();
  private readonly rotation = new Quaternion();
  private readonly euler = new Euler(0, 0, 0, 'YXZ');
  private readonly spirit = new Vector3();
  /** Anchor for the tag (world). */
  readonly head = new Vector3();
  visible = false;
  occluded = false;
  /** What they wear (from the roster). */
  private outfit: Outfit = DEFAULT_OUTFIT;

  constructor(
    readonly player: number,
    name: string,
    tags: HTMLElement,
  ) {
    this.root.name = `player-${player}`;
    this.tag = document.createElement('div');
    this.tag.className = 'label label-player';
    this.tag.style.setProperty('--player', playerColour(player));
    this.tag.innerHTML = '<span class="label-name"></span>';
    this.tag.hidden = true;
    tags.append(this.tag);
    this.rename(name);
  }

  get name(): string {
    return this.tag.querySelector('.label-name')!.textContent ?? '';
  }

  rename(name: string): void {
    const el = this.tag.querySelector('.label-name')!;
    if (el.textContent !== name) el.textContent = name;
  }

  /** Their outfit, on every model built for them (and the ones built later). */
  dress(outfit: Outfit): void {
    if (outfitsEqual(outfit, this.outfit)) return;
    this.outfit = outfit;
    for (const m of this.wearers()) m.setOutfit(outfit);
  }

  private wearers(): SkierModel[] {
    return [
      this.skier,
      this.glider?.pilot,
      this.sled?.rider,
      this.aircraft?.pilot,
      this.skydiver?.pilot,
    ].filter((m): m is SkierModel => !!m);
  }

  /** Their skier's body and the garments it shows (for tests). */
  get worn(): { body: string; garments: string[] } {
    const human = this.skier?.human;
    return {
      body: human?.kind ?? 'classic',
      garments: human?.isReady ? human.visibleMeshes().map((m) => m.name) : [],
    };
  }

  /** A new model in their colour and outfit. */
  private wear(model: SkierModel): SkierModel {
    model.setOutfit(this.outfit);
    model.setJacket(playerColour(this.player));
    return model;
  }

  /** Pose whichever model this mode uses from `this.state`; hide the rest. */
  pose(
    dt: number,
    groundHeight: (x: number, z: number) => number,
    carrierFrame: CarrierFrame,
  ): void {
    const { pose, mode, flags } = this.state;
    this.position.fromArray(pose, SLOT.position);
    this.velocity.fromArray(pose, SLOT.velocity);
    this.rotation.fromArray(pose, SLOT.rotation);
    const c = SLOT.carrier;
    if (flags & Flag.OnCarrier) {
      if (carrierFrame(pose[c]!, pose[c + 1]!, grip)) {
        // On our own copy of their carrier, so they move exactly with it.
        this.position.fromArray(pose, c + 3).applyMatrix4(grip);
        this.position.toArray(pose, SLOT.position);
        this.rotation.premultiply(gripQ.setFromRotationMatrix(grip));
      } else {
        this.rotation.identity(); // not a lift we know: their interpolated position
      }
    }
    this.up.fromArray(pose, SLOT.up);
    if (this.up.lengthSq() < 0.5) this.up.set(0, 1, 0);
    else this.up.normalize();
    slotsToStance(pose, flags, this.stance);
    if (mode === 'ski') {
      // Extrapolated past the last packet, don't sink into the slope.
      this.position.y = Math.max(this.position.y, groundHeight(this.position.x, this.position.z));
    }

    const skier =
      mode === 'ski' || mode === 'ride' || mode === 'passenger'
        ? (this.skier ??= this.addSkier())
        : null;
    const glider = mode === 'glide' ? (this.glider ??= this.addGlider()) : null;
    const sled = mode === 'sled' ? (this.sled ??= this.addSled()) : null;
    const flying = mode === 'plane' || mode === 'heli';
    const type = flying
      ? (AIRCRAFT_TYPES[pose[SLOT.carrier]!] ?? (mode === 'plane' ? PC6 : H125))
      : null;
    if (type && this.aircraft?.type !== type) {
      this.aircraft?.parts.root.removeFromParent();
      this.aircraft = this.addAircraft(type);
    }
    const aircraft = type ? this.aircraft! : null;
    const diving =
      mode === 'freefall' || mode === 'canopy' ? (this.skydiver ??= this.addSkydiver()) : null;
    this.time += dt;
    // Flying: their drone. Out of body, their skier stands holding its controller.
    const spirit = (flags & Flag.Spirit) !== 0;
    const drone = mode === 'fly' || spirit ? (this.drone ??= this.addDrone()) : null;
    if (this.skier) this.skier.root.visible = !!skier;
    if (this.glider) this.glider.root.visible = !!glider;
    if (this.sled) this.sled.parts.root.visible = !!sled;
    if (this.aircraft) this.aircraft.parts.root.visible = !!aircraft;
    if (this.skydiver) this.skydiver.root.visible = !!diving;
    if (drone && spirit) {
      // Only its position is sent; the drone works out its velocity (to tilt) from that.
      this.spirit.fromArray(pose, SLOT.spirit).add(this.position);
      drone.update(dt, this.spirit, pose[SLOT.spirit + 3]!);
    } else if (drone) {
      const yaw = this.euler.setFromQuaternion(this.rotation, 'YXZ').y;
      drone.update(dt, this.position, yaw, this.velocity);
    } else {
      this.drone?.hide();
    }

    let tagHeight = TAG_HEIGHT;
    if (skier && mode === 'passenger') {
      // Seated by `seat`, once every aircraft has been placed this frame.
      skier.setSnowboard(false);
      skier.setStowed(true);
      skier.setFlyingDrone(false);
      tagHeight = AIRCRAFT_TAG_HEIGHT;
    } else if (skier) {
      skier.root.position.copy(this.position);
      skier.root.quaternion.copy(this.rotation);
      skier.setSnowboard((flags & Flag.Snowboard) !== 0);
      skier.setStowed((flags & Flag.Stowed) !== 0);
      skier.setFlyingDrone(spirit);
      this.poseSkier(skier, (flags & Flag.Ragdoll) !== 0, dt);
    } else if (glider) {
      this.poseWing(glider, this.stance);
      glider.pilot.setFlyingDrone(spirit);
      glider.pilot.apply(this.stance, this.up);
      tagHeight = GLIDER_TAG_HEIGHT;
    } else if (sled) {
      const { parts, rider } = sled;
      parts.root.position.copy(this.position);
      parts.root.quaternion.copy(this.rotation);
      const steer = pose[SLOT.extra]!;
      parts.bars.rotation.y = steer * 0.8;
      for (const ski of parts.skis) ski.rotation.y = steer;
      parts.body.position.y = pose[SLOT.extra + 1]!;
      rider.setFlyingDrone(spirit);
      rider.apply(this.stance, this.up);
    } else if (diving) {
      diving.pilot.apply(this.stance, this.up);
      if (mode === 'canopy') this.poseWing(diving, this.stance);
      else {
        // Freefall: their body's orientation as sent, the canopy still packed.
        const wp = this.wing;
        Object.assign(wp, emptyPose(), { position: wp.position });
        wp.position.copy(this.position);
        wp.deploy = 0;
        poseWing(diving, wp, this.stance);
        diving.root.rotation.set(0, 0, 0);
        diving.pivot.quaternion.copy(this.rotation);
      }
      tagHeight = mode === 'canopy' ? 6.5 : TAG_HEIGHT;
    } else if (aircraft) {
      const { parts, pilot } = aircraft;
      parts.root.position.copy(this.position);
      parts.root.quaternion.copy(this.rotation);
      animateAircraft(parts, aircraft.type, pose[SLOT.extra]!, this.time, dt, true);
      pilot.setFlyingDrone(spirit);
      pilot.apply(this.stance, this.up);
      tagHeight = AIRCRAFT_TAG_HEIGHT;
    } else {
      tagHeight = 0.5; // just above the drone
    }
    this.head.copy(this.position);
    this.head.y += tagHeight;
  }

  private readonly ragdollTarget = createRagdollPose();
  private readonly ragdollFrom = createRagdollPose();
  private readonly ragdollShown = createRagdollPose();
  private readonly ragdollLive = createRagdollPose();
  private wasRagdoll = false;
  /** Shown tumbling in a ragdoll crash: the pelvis as drawn here, else null (tests). */
  get tumbling(): { x: number; y: number; z: number } | null {
    if (!this.wasRagdoll) return null;
    const p = this.ragdollShown.pelvis;
    return { x: p.x, y: p.y, z: p.z };
  }
  /** How far into (tumbling) or out of (skiing again) a ragdoll crash the blend is (0–1). */
  private ragdollBlend = 1;

  /**
   * Their skier from the stance, or tumbling as sent in a ragdoll crash, blending briefly
   * into and out of it.
   */
  private poseSkier(skier: SkierModel, ragdoll: boolean, dt: number): void {
    if (ragdoll) {
      slotsToRagdoll(this.state.pose, this.ragdollTarget);
      if (!this.wasRagdoll) {
        skier.readRagdoll(this.ragdollFrom);
        this.ragdollBlend = 0;
      }
      this.ragdollBlend = Math.min(1, this.ragdollBlend + dt / RAGDOLL_IN);
      blendRagdollPose(
        this.ragdollFrom,
        this.ragdollTarget,
        smooth(this.ragdollBlend),
        this.ragdollShown,
      );
      skier.applyRagdoll(this.ragdollShown);
    } else {
      if (this.wasRagdoll) {
        copyRagdollPose(this.ragdollShown, this.ragdollFrom);
        this.ragdollBlend = 0;
      }
      skier.apply(this.stance, this.up);
      if (this.ragdollBlend < 1) {
        this.ragdollBlend = Math.min(1, this.ragdollBlend + dt / RAGDOLL_OUT);
        skier.readRagdoll(this.ragdollLive);
        blendRagdollPose(
          this.ragdollFrom,
          this.ragdollLive,
          smooth(this.ragdollBlend),
          this.ragdollShown,
        );
        skier.applyRagdoll(this.ragdollShown);
      }
    }
    this.wasRagdoll = ragdoll;
  }

  /**
   * Under a wing: the lines as sent (`rotation`, world), the wing's bank on them, its
   * brakes, bar and weight shift, how deployed it is.
   */
  private poseWing(rig: WingRig, stance: Stance): void {
    const pose = this.state.pose;
    const wp = this.wing;
    wp.position.copy(this.position);
    wp.heading = 0;
    wp.linePitch = 0;
    wp.lineRoll = 0;
    wp.bank = pose[SLOT.extra + 1]!;
    wp.deploy = pose[SLOT.extra]!;
    wp.weightShift = (pose[SLOT.carrier]! - 10) / 10;
    wp.stall = pose[SLOT.carrier + 1]! > 0 ? 1 : 0;
    wp.left = pose[SLOT.carrier + 3]!;
    wp.right = pose[SLOT.carrier + 4]!;
    wp.bar = pose[SLOT.carrier + 5]!;
    poseWing(rig, wp, stance);
    // The lines' world orientation (heading included) on the hang point.
    rig.root.rotation.set(0, 0, 0);
    rig.hang.quaternion.copy(this.rotation);
  }

  /**
   * A passenger: sit in the seat they say of whichever copy of that aircraft this browser
   * draws (`parts`), so they move exactly with it. Hidden if it isn't here.
   */
  seat(parts: AircraftParts | null): void {
    const skier = this.skier;
    if (!skier) return;
    const pose = this.state.pose;
    const seat = parts?.seats[pose[SLOT.carrier + 2]!] ?? null;
    skier.root.visible = !!seat;
    if (!seat || !parts) return;
    parts.root.updateMatrixWorld(true);
    seat.matrixWorld.decompose(skier.root.position, skier.root.quaternion, this.spirit);
    skier.root.scale.set(1, 1, 1);
    skier.apply(this.stance, this.up.set(0, 1, 0));
    this.head.copy(skier.root.position);
    this.head.y += 1.6;
  }

  /** Where their skier is drawn (world), for tests. */
  get skierAt(): Vector3 | null {
    return this.skier?.root.visible ? this.skier.root.position : null;
  }

  /** The aircraft they're flying as drawn here, if it's this type. */
  flying(type: string): AircraftParts | null {
    const a = this.aircraft;
    return a?.parts.root.visible && a.type.id === type ? a.parts : null;
  }

  private addSkier(): SkierModel {
    const skier = this.wear(new SkierModel());
    this.root.add(skier.root);
    return skier;
  }

  private addGlider(): GliderRig {
    const rig = createGliderRig();
    this.wear(rig.pilot);
    this.root.add(rig.root);
    return rig;
  }

  private addSled(): { parts: SnowmobileParts; rider: SkierModel } {
    const parts = createSnowmobile();
    const rider = this.wear(new SkierModel());
    rider.setStowed(true);
    parts.seat.add(rider.root);
    this.root.add(parts.root);
    return { parts, rider };
  }

  private addSkydiver(): SkydiveRig {
    const rig = createSkydiveRig();
    this.wear(rig.pilot);
    this.root.add(rig.root);
    return rig;
  }

  private addAircraft(type: AircraftType): {
    parts: AircraftParts;
    pilot: SkierModel;
    type: AircraftType;
  } {
    const parts = createAircraft(type);
    const pilot = this.wear(new SkierModel());
    pilot.setStowed(true);
    parts.seat.add(pilot.root);
    this.root.add(parts.root);
    return { parts, pilot, type };
  }

  /** Their aircraft for the effects (glows, blown snow), while they're flying one. */
  get fx(): FxSource | null {
    const a = this.aircraft;
    if (!a?.parts.root.visible) return null;
    const p = this.state.pose;
    return {
      parts: a.parts,
      type: a.type,
      rpm: p[SLOT.extra]!,
      load: a.type.kind === 'heli' ? p[SLOT.extra + 1]! : Math.min(1, p[SLOT.extra]!),
      lightsOn: true,
      velocity: this.velocity,
      impact: 0,
      time: this.time,
    };
  }

  /** Their plane or helicopter, while they're flying one: its kind, revs and power. */
  get flyingAircraft(): { root: Group; kind: 'plane' | 'heli'; rpm: number; load: number } | null {
    const a = this.aircraft;
    if (!a?.parts.root.visible) return null;
    const p = this.state.pose;
    return {
      root: a.parts.root,
      kind: a.type.kind,
      rpm: p[SLOT.extra]!,
      load: a.type.kind === 'heli' ? p[SLOT.extra + 1]! : Math.min(1, this.velocity.length() / 60),
    };
  }

  private addDrone(): Drone {
    const drone = new Drone();
    this.root.add(drone.root);
    return drone;
  }

  /** Their drone, while they're flying one (and drawn). */
  get flyingDrone(): Drone | null {
    return this.drone?.root.visible ? this.drone : null;
  }

  dispose(): void {
    this.root.removeFromParent();
    this.tag.remove();
  }
}

/**
 * Everyone else in the room, drawn where they were ~100 ms ago (interpolated, or carried
 * on along their velocity if packets are late), with a name tag and a minimap dot.
 */
export class RemotePlayers {
  private readonly avatars = new Map<number, RemoteAvatar>();
  private readonly projected = new Vector3();
  private cursor = 0;

  constructor(
    private readonly scene: Scene,
    private readonly tags: HTMLElement,
    private readonly groundHeight: (x: number, z: number) => number,
    private readonly carrierFrame: CarrierFrame,
    /** An aircraft that isn't another player's flying one: yours, or one left about. */
    private readonly aircraftOf: (owner: number, type: string) => AircraftParts | null = () => null,
  ) {}

  /** A player's aircraft of this type as drawn here: flown by them, or left about. */
  aircraft(owner: number, type: string): AircraftParts | null {
    const a = this.avatars.get(owner);
    return (a?.visible ? a.flying(type) : null) ?? this.aircraftOf(owner, type);
  }

  /** Passengers in an aircraft (its owner and type): their seats and player numbers. */
  passengersIn(owner: number, type: string): { player: number; seat: number }[] {
    const out: { player: number; seat: number }[] = [];
    for (const a of this.avatars.values()) {
      const p = a.state.pose;
      if (!a.visible || a.state.mode !== 'passenger' || p[SLOT.carrier] !== owner) continue;
      if (AIRCRAFT_TYPES[p[SLOT.carrier + 1]!]?.id !== type) continue;
      out.push({ player: a.player, seat: p[SLOT.carrier + 2]! });
    }
    return out;
  }

  /** Others flying a plane or helicopter: who, which type, where and how fast. */
  pilots(): { player: number; type: string; at: Vector3; speed: number }[] {
    const out: { player: number; type: string; at: Vector3; speed: number }[] = [];
    for (const a of this.avatars.values()) {
      const air = a.visible ? a.flyingAircraft : null;
      if (!air) continue;
      const type = AIRCRAFT_TYPES[a.state.pose[SLOT.carrier]!];
      if (!type) continue;
      const v = a.state.pose;
      const speed = Math.hypot(v[SLOT.velocity]!, v[SLOT.velocity + 1]!, v[SLOT.velocity + 2]!);
      out.push({ player: a.player, type: type.id, at: air.root.position, speed });
    }
    return out;
  }

  /** Positions for the minimap and world map: (east, north), colour and name. */
  get dots(): { east: number; north: number; colour: string; name: string }[] {
    const out: { east: number; north: number; colour: string; name: string }[] = [];
    for (const a of this.avatars.values()) {
      if (!a.visible) continue;
      const p = a.state.pose;
      out.push({ east: p[0]!, north: -p[2]!, colour: playerColour(a.player), name: a.name });
    }
    return out;
  }

  /** What each player is doing (ski, glide, sled...), for tests. */
  get modes(): string[] {
    return [...this.avatars.values()].filter((a) => a.visible).map((a) => a.state.mode);
  }

  /** Seen players tumbling in a ragdoll crash, with their pelvis as drawn here (tests). */
  get ragdolls(): { player: number; pelvis: { x: number; y: number; z: number } }[] {
    const out: { player: number; pelvis: { x: number; y: number; z: number } }[] = [];
    for (const a of this.avatars.values()) {
      const p = a.visible ? a.tumbling : null;
      if (p) out.push({ player: a.player, pelvis: p });
    }
    return out;
  }

  /** What each seen player's skier wears as drawn here (body, garments shown), for tests. */
  get worn(): { player: number; body: string; garments: string[] }[] {
    return [...this.avatars.values()]
      .filter((a) => a.visible)
      .map((a) => ({ player: a.player, ...a.worn }));
  }

  /** Passengers and where their seated skier is drawn (world), for tests. */
  get seated(): { player: number; at: number[] }[] {
    return [...this.avatars.values()]
      .filter((a) => a.visible && a.state.mode === 'passenger' && a.skierAt)
      .map((a) => ({ player: a.player, at: a.skierAt!.toArray() }));
  }

  /** What a player is doing (avatar mode; 'fly' out of body too), if they've been seen. */
  modeOf(player: number): string | null {
    const a = this.avatars.get(player);
    if (!a?.visible) return null;
    return (a.state.flags & Flag.Spirit) !== 0 ? 'fly' : a.state.mode;
  }

  /** The nearest drone someone else is flying: how far it is from `from` (m) and its speed. */
  nearestDrone(from: Vector3): { distance: number; speed: number } | null {
    let best: { distance: number; speed: number } | null = null;
    for (const a of this.avatars.values()) {
      const drone = a.visible ? a.flyingDrone : null;
      if (!drone) continue;
      const distance = drone.root.position.distanceTo(from);
      if (!best || distance < best.distance) best = { distance, speed: drone.speed };
    }
    return best;
  }

  /** The nearest plane or helicopter someone else is flying: distance from `from` (m), kind, revs, load. */
  nearestAircraft(
    from: Vector3,
  ): { distance: number; kind: 'plane' | 'heli'; rpm: number; load: number } | null {
    let best: { distance: number; kind: 'plane' | 'heli'; rpm: number; load: number } | null = null;
    for (const a of this.avatars.values()) {
      const air = a.visible ? a.flyingAircraft : null;
      if (!air) continue;
      const distance = air.root.position.distanceTo(from);
      if (!best || distance < best.distance)
        best = { distance, kind: air.kind, rpm: air.rpm, load: air.load };
    }
    return best;
  }

  /** Everyone's aircraft, for the effects round them. */
  aircraftFx(): FxSource[] {
    const out: FxSource[] = [];
    for (const a of this.avatars.values()) {
      const f = a.visible ? a.fx : null;
      if (f) out.push(f);
    }
    return out;
  }

  /** Where a player is (world), if they've been seen. */
  positionOf(player: number): Vector3 | null {
    const a = this.avatars.get(player);
    return a?.visible ? new Vector3().fromArray(a.state.pose, SLOT.position) : null;
  }

  update(players: Map<number, Player>, dt: number, now: number, camera: PerspectiveCamera): void {
    for (const [n, avatar] of this.avatars) {
      if (!players.has(n)) {
        avatar.dispose();
        this.avatars.delete(n);
      }
    }
    for (const p of players.values()) {
      let avatar = this.avatars.get(p.player);
      if (!avatar) {
        avatar = new RemoteAvatar(p.player, p.name, this.tags);
        this.avatars.set(p.player, avatar);
        this.scene.add(avatar.root);
      }
      avatar.rename(p.name);
      avatar.dress(p.outfit);
      avatar.visible = p.interp.sample(now, avatar.state);
      avatar.root.visible = avatar.visible;
      if (avatar.visible) avatar.pose(dt, this.groundHeight, this.carrierFrame);
    }
    // Passengers after everyone's aircraft is where it is this frame.
    for (const a of this.avatars.values()) {
      if (!a.visible || a.state.mode !== 'passenger') continue;
      const p = a.state.pose;
      const type = AIRCRAFT_TYPES[p[SLOT.carrier + 1]!];
      a.seat(type ? this.aircraft(p[SLOT.carrier]!, type.id) : null);
    }
    this.updateTags(camera);
  }

  clear(): void {
    for (const a of this.avatars.values()) a.dispose();
    this.avatars.clear();
  }

  private updateTags(camera: PerspectiveCamera): void {
    camera.updateMatrixWorld(); // this frame's view (tags are placed before the render)
    const list = [...this.avatars.values()];
    // One terrain-occlusion check per frame, round robin.
    if (list.length) {
      const a = list[this.cursor++ % list.length]!;
      a.occluded = this.isOccluded(camera.position, a.head);
    }
    const width = this.tags.clientWidth;
    const height = this.tags.clientHeight;
    for (const a of list) {
      let show = a.visible && !a.occluded;
      const distance = a.head.distanceTo(camera.position);
      if (show && distance > TAG_DISTANCE) show = false;
      if (show) {
        const view = this.projected.copy(a.head).applyMatrix4(camera.matrixWorldInverse);
        if (view.z > -camera.near) show = false;
        else {
          const p = view.applyMatrix4(camera.projectionMatrix);
          const x = (p.x * 0.5 + 0.5) * width;
          const y = (-p.y * 0.5 + 0.5) * height;
          show = p.x > -1.1 && p.x < 1.1 && p.y > -1.1 && p.y < 1.1;
          a.tag.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px) translate(-50%, -100%)`;
        }
      }
      if (a.tag.hidden === show) a.tag.hidden = !show;
    }
  }

  private isOccluded(eye: Vector3, target: Vector3): boolean {
    for (let i = 1; i < OCCLUSION_SAMPLES; i++) {
      const t = i / OCCLUSION_SAMPLES;
      const x = eye.x + (target.x - eye.x) * t;
      const y = eye.y + (target.y - eye.y) * t;
      const z = eye.z + (target.z - eye.z) * t;
      if (this.groundHeight(x, z) > y + 1) return true;
    }
    return false;
  }
}
