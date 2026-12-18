import {
  attribute,
  cameraPosition,
  cross,
  length,
  positionGeometry,
  smoothstep,
  uniform,
  uv,
  vec3,
} from 'three/tsl';
import {
  AdditiveBlending,
  InstancedBufferAttribute,
  InstancedBufferGeometry,
  Mesh,
  MeshBasicNodeMaterial,
  PlaneGeometry,
  type Scene,
  SpotLight,
  Vector3,
} from 'three/webgpu';

import {
  type AircraftParts,
  beaconOn,
  setLandingLight,
  strobeOn,
} from '../controls/aircraft-model';
import type { AircraftType } from '../controls/aircraft-types';
import type { Surface } from '../controls/plane-physics';

/** An aircraft to draw effects for: yours, a parked one or another player's. */
export interface FxSource {
  parts: AircraftParts;
  type: AircraftType;
  /** Prop or rotor revs, 0..1, and the engine's load (0..1). */
  rpm: number;
  load: number;
  /** Lights on (running, crewed). */
  lightsOn: boolean;
  /** World velocity (m/s). */
  velocity: Vector3;
  /** Touchdown sink rate this frame (m/s), 0 otherwise. */
  impact: number;
  /** For the flashing lights' phase. */
  time: number;
}

/** What's under an aircraft: its height and surface at (x, z) world. */
export interface FxGround {
  height(x: number, z: number): number;
  surface(x: number, z: number): Surface;
}

/** How much snow a surface gives up to a rotor's or prop's blast. */
/** (A ploughed pad or runway still has loose snow on it, blown off in a wisp.) */
export const SURFACE_SNOW: Record<Surface, number> = { paved: 0.25, groomed: 0.7, powder: 1 };

/**
 * Snow a helicopter's downwash raises (puffs per second): with the rotor turning and
 * working, strongest on the snow under it, fading out by 2.5 rotor radii up (about
 * where the wake stops reaching the ground in a hover). Pure, for the tests.
 */
export function downwashRate(
  rotorRadius: number,
  hubHeight: number,
  rpm: number,
  load: number,
  surface: Surface,
): number {
  const reach = 2.5 * rotorRadius;
  if (rpm < 0.3 || hubHeight > reach) return 0;
  const near = (1 - Math.max(0, hubHeight) / reach) ** 2;
  const work = Math.min(1, Math.max(0.25, load * 1.3));
  return 180 * rpm * work * near * SURFACE_SNOW[surface];
}

/**
 * Snow a plane's propeller blows back off the snow (puffs per second): on the ground or
 * within a few metres of it, growing with power. None off a cleared runway's tarmac.
 */
export function propWashRate(height: number, rpm: number, load: number, surface: Surface): number {
  if (rpm < 0.5 || height > 4) return 0;
  return 55 * load * (1 - height / 4) * SURFACE_SNOW[surface] * (surface === 'paved' ? 0 : 1);
}

/** Glow sprite size (m) for a lamp `distance` m away: never under a few pixels. */
export function glowSize(distance: number, kind: 'nav' | 'strobe' | 'beacon' | 'landing'): number {
  const base = kind === 'landing' ? 2.2 : kind === 'strobe' ? 1.6 : 1.0;
  return Math.max(base, distance * (kind === 'landing' ? 0.014 : 0.008));
}

/** Most lamps drawn at once, and snow puffs alive at once. */
const MAX_GLOWS = 96;
const MAX_PUFFS = 420;

/**
 * Night glows round aircraft lamps: soft additive sprites that stay a few pixels wide at
 * any distance, so navigation lights, strobes, beacons and landing lights read from afar
 * after dark (by day they're just the small lamps on the model). One draw call.
 */
class Glows {
  readonly mesh: Mesh;
  private readonly at = new Float32Array(MAX_GLOWS * 4);
  private readonly colour = new Float32Array(MAX_GLOWS * 4);
  private readonly atAttr: InstancedBufferAttribute;
  private readonly colourAttr: InstancedBufferAttribute;
  private readonly geometry = new InstancedBufferGeometry();
  private readonly p = new Vector3();

  constructor() {
    const quad = new PlaneGeometry(1, 1);
    const g = this.geometry;
    g.index = quad.index;
    g.setAttribute('position', quad.getAttribute('position'));
    g.setAttribute('uv', quad.getAttribute('uv'));
    this.atAttr = new InstancedBufferAttribute(this.at, 4);
    this.colourAttr = new InstancedBufferAttribute(this.colour, 4);
    g.setAttribute('glowAt', this.atAttr);
    g.setAttribute('glowColour', this.colourAttr);
    g.instanceCount = 0;
    const material = new MeshBasicNodeMaterial({
      transparent: true,
      depthWrite: false,
      blending: AdditiveBlending,
    });
    const at = attribute('glowAt', 'vec4');
    const colour = attribute('glowColour', 'vec4');
    const centre = at.xyz;
    const toCamera = cameraPosition.sub(centre).normalize();
    const right = cross(vec3(0, 1, 0), toCamera).normalize();
    const up = cross(toCamera, right);
    const p = positionGeometry;
    // A touch toward the camera, so the lamp's own housing doesn't cut the glow.
    material.positionNode = centre
      .add(toCamera.mul(0.3))
      .add(right.mul(p.x.mul(at.w)))
      .add(up.mul(p.y.mul(at.w)));
    const r = length(uv().sub(0.5).mul(2));
    const shape = smoothstep(1, 0, r).pow(2.2);
    material.colorNode = colour.rgb;
    material.opacityNode = shape.mul(colour.a);
    this.mesh = new Mesh(g, material);
    this.mesh.name = 'aircraft-glows';
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 3;
  }

  update(sources: FxSource[], camera: Vector3, darkness: number): void {
    let n = 0;
    if (darkness > 0.02) {
      for (const s of sources) {
        if (!s.lightsOn) continue;
        s.parts.root.updateWorldMatrix(true, false);
        for (const g of s.parts.glowPoints) {
          if (n >= MAX_GLOWS) break;
          const on =
            g.kind === 'strobe' ? strobeOn(s.time) : g.kind === 'beacon' ? beaconOn(s.time) : true;
          if (!on) continue;
          const p = this.p.copy(g.at).applyMatrix4(s.parts.root.matrixWorld);
          const d = p.distanceTo(camera);
          this.at.set([p.x, p.y, p.z, glowSize(d, g.kind)], n * 4);
          const bright = g.kind === 'strobe' ? 1.6 : g.kind === 'landing' ? 1.4 : 1;
          this.colour.set([...g.colour, Math.min(1, darkness * 1.2) * bright], n * 4);
          n++;
        }
      }
    }
    this.geometry.instanceCount = n;
    this.mesh.visible = n > 0;
    if (n > 0) {
      this.atAttr.needsUpdate = true;
      this.colourAttr.needsUpdate = true;
    }
  }
}

/**
 * Snow blown up by aircraft: a pool of soft billboard puffs moved on the CPU (a few
 * hundred at most), spreading, slowing in the air, drifting with the wind and fading.
 * One draw call. Lit by the day's light (`brightness`), so it doesn't glow at night.
 */
class SnowCloud {
  readonly mesh: Mesh;
  private readonly pos = new Float32Array(MAX_PUFFS * 3);
  private readonly vel = new Float32Array(MAX_PUFFS * 3);
  private readonly age = new Float32Array(MAX_PUFFS);
  private readonly life = new Float32Array(MAX_PUFFS);
  private readonly grow = new Float32Array(MAX_PUFFS * 2);
  private readonly inst = new Float32Array(MAX_PUFFS * 4);
  private readonly fade = new Float32Array(MAX_PUFFS);
  private readonly instAttr: InstancedBufferAttribute;
  private readonly fadeAttr: InstancedBufferAttribute;
  private readonly geometry = new InstancedBufferGeometry();
  private readonly brightness = uniform(1);
  private next = 0;
  private alive = 0;
  private seed = 12345;

  constructor() {
    const quad = new PlaneGeometry(1, 1);
    const g = this.geometry;
    g.index = quad.index;
    g.setAttribute('position', quad.getAttribute('position'));
    g.setAttribute('uv', quad.getAttribute('uv'));
    this.instAttr = new InstancedBufferAttribute(this.inst, 4);
    this.fadeAttr = new InstancedBufferAttribute(this.fade, 1);
    g.setAttribute('puff', this.instAttr);
    g.setAttribute('puffFade', this.fadeAttr);
    g.instanceCount = MAX_PUFFS;
    this.age.fill(1e9);
    this.life.fill(1);
    const material = new MeshBasicNodeMaterial({ transparent: true, depthWrite: false });
    const puff = attribute('puff', 'vec4');
    const centre = puff.xyz;
    const toCamera = cameraPosition.sub(centre).normalize();
    const right = cross(vec3(0, 1, 0), toCamera).normalize();
    const up = cross(toCamera, right);
    const p = positionGeometry;
    material.positionNode = centre.add(right.mul(p.x.mul(puff.w))).add(up.mul(p.y.mul(puff.w)));
    const shape = smoothstep(1, 0.1, length(uv().sub(0.5).mul(2)));
    material.colorNode = vec3(0.93, 0.95, 0.98).mul(this.brightness);
    material.opacityNode = shape.mul(attribute('puffFade', 'float')).mul(0.55);
    this.mesh = new Mesh(g, material);
    this.mesh.name = 'aircraft-snow';
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 2;
    this.mesh.visible = false;
  }

  random(): number {
    this.seed = (this.seed * 16807) % 2147483647;
    return this.seed / 2147483647;
  }

  /** A puff at `at` moving `v` (m/s), living `life` s, growing from `size0` to `size1` m. */
  emit(at: Vector3, v: Vector3, life: number, size0: number, size1: number): void {
    const i = this.next;
    this.next = (this.next + 1) % MAX_PUFFS;
    this.pos.set([at.x, at.y, at.z], i * 3);
    this.vel.set([v.x, v.y, v.z], i * 3);
    this.age[i] = 0;
    this.life[i] = life;
    this.grow[i * 2] = size0;
    this.grow[i * 2 + 1] = size1;
  }

  update(dt: number, wind: Vector3, brightness: number): void {
    this.brightness.value = brightness;
    let alive = 0;
    const drag = Math.exp(-1.6 * dt);
    for (let i = 0; i < MAX_PUFFS; i++) {
      const a = (this.age[i]! += dt);
      const t = a / this.life[i]!;
      if (t >= 1) {
        if (this.fade[i] !== 0) this.fade[i] = 0;
        this.inst[i * 4 + 3] = 0;
        continue;
      }
      alive++;
      for (let k = 0; k < 3; k++) {
        const w = k === 0 ? wind.x : k === 1 ? 0 : wind.z;
        // The air slows a puff toward the wind; light snow settles slowly.
        this.vel[i * 3 + k] = w + (this.vel[i * 3 + k]! - w) * drag - (k === 1 ? 0.4 * dt : 0);
        this.pos[i * 3 + k]! += this.vel[i * 3 + k]! * dt;
      }
      const size = this.grow[i * 2]! + (this.grow[i * 2 + 1]! - this.grow[i * 2]!) * Math.sqrt(t);
      this.inst.set([this.pos[i * 3]!, this.pos[i * 3 + 1]!, this.pos[i * 3 + 2]!, size], i * 4);
      // In quickly, thinning out.
      this.fade[i] = Math.min(1, t / 0.08) * (1 - t) ** 1.5;
    }
    this.alive = alive;
    this.mesh.visible = alive > 0;
    if (alive > 0 || this.mesh.visible) {
      this.instAttr.needsUpdate = true;
      this.fadeAttr.needsUpdate = true;
    }
  }

  get count(): number {
    return this.alive;
  }
}

/** The landing light beam: evenly lit to its range, fading there (as the sled's headlight). */
const BEAM = { intensity: 40, range: 260, angle: 0.32, penumbra: 0.6 };

const A = new Vector3();
const B = new Vector3();
const V = new Vector3();
const DOWN = new Vector3();

/**
 * The effects round aircraft: night glows on their lamps, your own landing light beam
 * after dark, and snow blown up by a helicopter's downwash, a propeller's blast on the
 * snow and touchdowns. Add `meshes` and `beam` (with its target) to the scene once.
 */
export class AircraftFx {
  private readonly glows = new Glows();
  private readonly snow = new SnowCloud();
  /**
   * One beam for whichever aircraft you're flying: always in the scene, switched by
   * intensity (adding or removing a light recompiles every lit material).
   */
  readonly beam = new SpotLight(0xfff6e8, 0, BEAM.range, BEAM.angle, BEAM.penumbra, 0);
  private readonly carry = new Map<AircraftParts, number>();

  constructor(scene: Scene) {
    scene.add(this.glows.mesh, this.snow.mesh, this.beam, this.beam.target);
  }

  /** Snow puffs alive (for tests). */
  get puffs(): number {
    return this.snow.count;
  }

  /**
   * Call every frame. `own` is the aircraft you're flying (its beam), `sources` every
   * aircraft to draw effects for, `darkness` 0 day … 1 night, `daylight` the light level
   * for the snow's colour.
   */
  update(
    dt: number,
    own: FxSource | null,
    sources: FxSource[],
    camera: Vector3,
    darkness: number,
    daylight: number,
    wind: Vector3,
    ground: FxGround,
  ): void {
    this.glows.update(sources, camera, darkness);
    const lit = darkness > 0.05;
    for (const s of sources) setLandingLight(s.parts, s.lightsOn && lit);
    if (own && own.lightsOn && lit) {
      own.parts.root.updateWorldMatrix(true, false);
      const m = own.parts.root.matrixWorld;
      this.beam.position.copy(own.parts.beam.from).applyMatrix4(m);
      this.beam.target.position.copy(own.parts.beam.to).applyMatrix4(m);
      this.beam.target.updateMatrixWorld();
      this.beam.intensity = BEAM.intensity * darkness;
    } else this.beam.intensity = 0;
    for (const s of sources) this.emit(dt, s, ground);
    this.snow.update(dt, wind, 0.1 + 0.9 * daylight);
  }

  /** Puffs from one aircraft this frame (fractions carry over between frames). */
  private emit(dt: number, s: FxSource, ground: FxGround): void {
    const root = s.parts.root;
    const at = root.position;
    const h = ground.height(at.x, at.z);
    const surface = ground.surface(at.x, at.z);
    let rate: number;
    let burst = 0;
    const t = s.type;
    if (t.kind === 'heli') {
      rate = downwashRate(t.rotorRadius, at.y + t.ground.hub - h, s.rpm, s.load, surface);
    } else {
      rate = propWashRate(at.y - h, s.rpm, s.load, surface);
      // Rolling fast on snow, the wheels throw a little up too.
      const speed = Math.hypot(s.velocity.x, s.velocity.z);
      if (at.y - h < 0.5 && surface !== 'paved') rate += Math.max(0, speed - 6) * 1.2;
    }
    if (s.impact > 0.8 && surface !== 'paved') burst = Math.min(30, 8 * s.impact);
    const owed = (this.carry.get(s.parts) ?? 0) + rate * dt;
    let n = Math.floor(owed);
    this.carry.set(s.parts, owed - n);
    n = Math.min(n + Math.round(burst), 40);
    if (n <= 0) return;
    root.updateWorldMatrix(true, false);
    const r = this.snow;
    for (let i = 0; i < n; i++) {
      if (t.kind === 'heli') {
        // A ring under the disc, blown outward and up: the downwash's snow cloud.
        const a = r.random() * Math.PI * 2;
        const rad = t.rotorRadius * (0.4 + 0.8 * r.random());
        A.set(at.x + Math.cos(a) * rad, 0, at.z + Math.sin(a) * rad);
        A.y = ground.height(A.x, A.z) + 0.4;
        const out = (5 + 8 * r.random()) * Math.min(1.4, 0.5 + s.load);
        V.set(Math.cos(a) * out, 1 + 2.5 * r.random(), Math.sin(a) * out);
        r.emit(A, V, 1.8 + 1.6 * r.random(), 2 + r.random(), 7 + 5 * r.random());
      } else {
        // Behind the prop (or the wheels), at the snow, blown back.
        const back = 2 + 4 * r.random();
        A.set((r.random() - 0.5) * 3, 0.3, back).applyMatrix4(root.matrixWorld);
        A.y = ground.height(A.x, A.z) + 0.3;
        DOWN.set(0, 0, 1).transformDirection(root.matrixWorld);
        const blast = (6 + 8 * r.random()) * Math.max(0.3, s.load);
        V.copy(DOWN)
          .multiplyScalar(blast)
          .addScaledVector(s.velocity, 0.4)
          .add(B.set(0, 0.8 + 1.5 * r.random(), 0));
        r.emit(A, V, 1.2 + 1.2 * r.random(), 1.2 + r.random(), 4 + 3 * r.random());
      }
    }
  }
}
