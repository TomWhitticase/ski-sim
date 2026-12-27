import { attribute } from 'three/tsl';
import {
  BufferAttribute,
  type BufferGeometry,
  Color,
  Euler,
  Matrix4,
  MeshStandardNodeMaterial,
  Quaternion,
  Vector3,
} from 'three/webgpu';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

/**
 * Merging a skier's rigid gear (bindings and ski, a boot's shell, its cuff, a pole) into one
 * vertex-coloured mesh each, so the parts that move together are one draw call. Every part keeps
 * its own colour, roughness and metalness (`color` and a `pbr` attribute), so one material
 * (`gearMaterial`) draws them all.
 */

export interface Part {
  geometry: BufferGeometry;
  /** Placement in the merged mesh's frame. */
  at?: Matrix4;
  /** sRGB hex, or null to keep the geometry's own (linear) vertex colours. */
  colour: number | null;
  roughness: number;
  metalness?: number;
}

/** Place a part: position, then an x-axis tilt (rad). */
export const place = (x: number, y: number, z: number, tilt = 0): Matrix4 =>
  new Matrix4().compose(
    new Vector3(x, y, z),
    new Quaternion().setFromEuler(new Euler(tilt, 0, 0)),
    new Vector3(1, 1, 1),
  );

/** One indexed geometry (position, normal, color, pbr) from the parts. */
export function mergeParts(parts: Part[]): BufferGeometry {
  const pieces = parts.map((p) => {
    const g = p.geometry.clone();
    for (const name of Object.keys(g.attributes))
      if (name !== 'position' && name !== 'normal' && name !== 'color') g.deleteAttribute(name);
    if (!g.getIndex()) {
      const n = g.getAttribute('position').count;
      g.setIndex(Array.from({ length: n }, (_, i) => i));
    }
    if (!g.getAttribute('normal')) g.computeVertexNormals();
    if (p.at) g.applyMatrix4(p.at);
    const n = g.getAttribute('position').count;
    if (p.colour !== null || !g.getAttribute('color')) {
      const c = new Color(p.colour ?? 0xffffff);
      const colour = new Float32Array(n * 3);
      for (let i = 0; i < n; i++) colour.set([c.r, c.g, c.b], i * 3);
      g.setAttribute('color', new BufferAttribute(colour, 3));
    }
    const pbr = new Float32Array(n * 2);
    for (let i = 0; i < n; i++) pbr.set([p.roughness, p.metalness ?? 0], i * 2);
    g.setAttribute('pbr', new BufferAttribute(pbr, 2));
    return g;
  });
  const merged = mergeGeometries(pieces, false)!;
  for (const p of pieces) p.dispose();
  return merged;
}

/** The material for merged gear: vertex colours, roughness and metalness per vertex. */
export function gearMaterial(): MeshStandardNodeMaterial {
  const m = new MeshStandardNodeMaterial({ vertexColors: true });
  const pbr = attribute<'vec2'>('pbr', 'vec2');
  m.roughnessNode = pbr.x;
  m.metalnessNode = pbr.y;
  return m;
}

/** Geometry built once and shared by every skier (keyed by name). */
const cache = new Map<string, BufferGeometry>();
export function shared(key: string, make: () => BufferGeometry): BufferGeometry {
  let g = cache.get(key);
  if (!g) {
    g = make();
    cache.set(key, g);
  }
  return g;
}
