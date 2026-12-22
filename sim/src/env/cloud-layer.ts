// The cloud deck as something you see: its sunlit top from above (a sea of cloud filling
// the valleys, the summits standing out of it) and its grey base from below (a ceiling
// hiding the peaks). Inside it the fog does the work. Two meshes on one camera-centred
// grid, finer near you, whose heights and cover come from the weather field.

import {
  attribute,
  cameraPosition,
  float,
  length,
  mx_fractal_noise_float,
  positionLocal,
  positionWorld,
  smoothstep,
  uniform,
  vec2,
  vec3,
} from 'three/tsl';
import {
  BufferAttribute,
  BufferGeometry,
  Color,
  Float32BufferAttribute,
  Mesh,
  MeshStandardNodeMaterial,
  type Scene,
  type Vector3,
} from 'three/webgpu';

import type { CloudLayer } from './weather';

/** Vertices along a side. */
const N = 97;
/** How far the deck reaches from the camera (m). */
export const CLOUD_RADIUS = 45_000;
/** Share of the radius spaced evenly; the rest stretches outward (~55 m apart under you). */
const LINEAR = 0.06;
/** The grid follows the camera in steps this size (m), so it doesn't swim. */
const SNAP = 200;
/** Lumps on the top and the base (m). */
const BILLOW = 70;
/** Clouds fade out within this of the camera (m), so you fly into fog, not a wall. */
const NEAR_GONE = 150;
const NEAR_FULL = 850;

/** A grid coordinate (-1..1) as metres from the centre: fine near it, coarse far out. */
export function gridOffset(u: number): number {
  return CLOUD_RADIUS * (LINEAR * u + (1 - LINEAR) * u * u * u);
}

export class CloudDeck {
  private readonly top: Mesh;
  private readonly base: Mesh;
  private readonly drift = uniform(vec2(0, 0));
  /** Daylight 0..1: lifts the underside so a ceiling isn't a dark grey slab by day. */
  private readonly dayLight = uniform(1);
  private readonly centre = { x: Number.NaN, z: Number.NaN };
  private visible = false;

  constructor(scene: Scene) {
    const index: number[] = [];
    for (let j = 0; j < N - 1; j++) {
      for (let i = 0; i < N - 1; i++) {
        const a = j * N + i;
        index.push(a, a + N, a + 1, a + 1, a + N, a + N + 1);
      }
    }
    // Lit cloud is as bright as the snow it shades (tone mapping brings it back to white).
    this.top = this.mesh(index, 1, new Color(1.3, 1.3, 1.32), 'cloud-top');
    // The base faces down: the same triangles wound the other way. A lighter grey, and lit
    // from itself by day, so looking up at a ceiling doesn't read as near-black.
    const down = index.map((_, k) => index[k - (k % 3) + 2 - (k % 3)]!);
    this.base = this.mesh(down, -1, new Color(0xd6dae1), 'cloud-base');
    scene.add(this.top, this.base);
  }

  private mesh(index: number[], up: 1 | -1, colour: Color, name: string): Mesh {
    const g = new BufferGeometry();
    g.setIndex(index);
    g.setAttribute('position', new BufferAttribute(new Float32Array(N * N * 3), 3));
    g.setAttribute('normal', new Float32BufferAttribute(new Float32Array(N * N * 3).fill(0), 3));
    const normal = g.getAttribute('normal') as BufferAttribute;
    for (let k = 0; k < N * N; k++) normal.setY(k, up);
    // Cover (0..1) and the surface's height over the ground (m), per vertex.
    g.setAttribute('cover', new BufferAttribute(new Float32Array(N * N), 1));
    g.setAttribute('clear', new BufferAttribute(new Float32Array(N * N), 1));
    // Standard, not Lambert: Lambert takes no diffuse light from the sky image
    // (`env/sky-light.ts`), so under a clear sky the deck went tan. Matte, no metal.
    const material = new MeshStandardNodeMaterial({
      transparent: true,
      depthWrite: false,
      roughness: 1,
      metalness: 0,
    });
    const xz = positionWorld.xz;
    const drifted = xz.add(this.drift);
    // Billows: domain-warped and multi-scale, so the surface heaves in varied, rounded
    // lumps rather than one smooth sheet. The top rises, the base hangs down.
    const warp = mx_fractal_noise_float(vec3(xz.mul(1 / 3000), float(up)), 2).mul(260);
    const lump = mx_fractal_noise_float(vec3(xz.add(vec2(warp, warp)).mul(1 / 1500), float(up)), 3);
    material.positionNode = positionLocal.add(vec3(0, lump.mul(BILLOW * up), 0));
    // Cloudiness: fine detail over a coarse modulation (drifting), so broken cloud breaks up
    // into natural clumps instead of the field grid's straight edges.
    const fine = mx_fractal_noise_float(vec3(drifted.mul(1 / 1000), float(0.5)), 4)
      .mul(0.5)
      .add(0.5);
    const coarse = mx_fractal_noise_float(vec3(drifted.mul(1 / 4200), float(1.5)), 2)
      .mul(0.5)
      .add(0.5);
    const density = fine.mul(0.68).add(coarse.mul(0.32)).clamp(0, 1);
    const cover = attribute<'float'>('cover');
    // A soft, slightly asymmetric edge: cover ramps between coarse field points no longer
    // read as hard square patches, and holes feather out rather than cut.
    const holes = smoothstep(cover.oneMinus().sub(0.3), cover.oneMinus().add(0.24), density);
    const ground = smoothstep(0, 80, attribute<'float'>('clear'));
    const reach = smoothstep(CLOUD_RADIUS, CLOUD_RADIUS * 0.7, length(xz.sub(cameraPosition.xz)));
    // Fade out close to the camera, so flying up to the deck dissolves it into fog instead
    // of a flat wall hanging in front of you.
    const near = smoothstep(NEAR_GONE, NEAR_FULL, length(positionWorld.sub(cameraPosition)));
    material.opacityNode = holes.mul(ground).mul(reach).mul(near);
    // Brighter on the heaps, shaded in the hollows.
    const shade = density.sub(0.5).mul(0.3).add(0.9);
    const rgb = vec3(colour.r, colour.g, colour.b);
    material.colorNode = rgb.mul(shade);
    // The underside carries a soft self-glow by day, so a ceiling of cloud reads as bright
    // overcast grey, not a dark slab the lights never reach from below.
    if (up < 0) material.emissiveNode = rgb.mul(shade).mul(this.dayLight.mul(0.42));
    const mesh = new Mesh(g, material);
    mesh.name = name;
    mesh.frustumCulled = false;
    mesh.visible = false;
    return mesh;
  }

  /** How bright it is out (0 night … 1 day): lifts the underside's self-glow. */
  setDaylight(day: number): void {
    (this.dayLight as unknown as { value: number }).value = Math.min(1, Math.max(0, day));
  }

  /** Clouds drift with the wind (m/s, world x east and z south) over `dt` seconds. */
  blow(dt: number, windX: number, windZ: number): void {
    const d = this.drift.value as unknown as { x: number; y: number };
    d.x = (d.x - windX * dt) % 1e6;
    d.y = (d.y - windZ * dt) % 1e6;
  }

  /**
   * Rebuild round the camera from the deck over each place (`layer`, east/north metres;
   * null: none there) and the ground (`ground`, world x/z). `force` after the field changed.
   */
  update(
    camera: Vector3,
    layer: ((east: number, north: number) => CloudLayer | null) | null,
    ground: (x: number, z: number) => number,
    force: boolean,
  ): void {
    if (!layer) {
      this.show(false);
      return;
    }
    const cx = Math.round(camera.x / SNAP) * SNAP;
    const cz = Math.round(camera.z / SNAP) * SNAP;
    if (!force && this.visible && cx === this.centre.x && cz === this.centre.z) return;
    this.centre.x = cx;
    this.centre.z = cz;
    const top = this.top.geometry;
    const base = this.base.geometry;
    const tp = top.getAttribute('position') as BufferAttribute;
    const bp = base.getAttribute('position') as BufferAttribute;
    const tc = top.getAttribute('cover') as BufferAttribute;
    const bc = base.getAttribute('cover') as BufferAttribute;
    const tg = top.getAttribute('clear') as BufferAttribute;
    const bg = base.getAttribute('clear') as BufferAttribute;
    let any = false;
    for (let j = 0; j < N; j++) {
      const dz = gridOffset((2 * j) / (N - 1) - 1);
      for (let i = 0; i < N; i++) {
        const dx = gridOffset((2 * i) / (N - 1) - 1);
        const k = j * N + i;
        const x = cx + dx;
        const z = cz + dz;
        const l = layer(x, -z);
        const cover = l?.cover ?? 0;
        const g = cover > 0 ? ground(x, z) : 0;
        tp.setXYZ(k, dx, l?.top ?? 0, dz);
        bp.setXYZ(k, dx, l?.base ?? 0, dz);
        tc.setX(k, cover);
        bc.setX(k, cover);
        tg.setX(k, (l?.top ?? 0) - g);
        bg.setX(k, (l?.base ?? 0) - g);
        if (cover > 0.02) any = true;
      }
    }
    for (const a of [tp, bp, tc, bc, tg, bg]) a.needsUpdate = true;
    this.top.position.set(cx, 0, cz);
    this.base.position.set(cx, 0, cz);
    this.show(any);
  }

  private show(on: boolean): void {
    this.visible = on;
    this.top.visible = on;
    this.base.visible = on;
  }
}
