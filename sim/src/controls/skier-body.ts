import {
  abs,
  attribute,
  float,
  min,
  mix,
  normalLocal,
  positionLocal,
  select,
  uniform,
} from 'three/tsl';
import {
  Bone,
  BufferAttribute,
  BufferGeometry,
  CapsuleGeometry,
  Color,
  Matrix3,
  Matrix4,
  MeshStandardNodeMaterial,
  Object3D,
  Quaternion,
  Skeleton,
  SkinnedMesh,
  Sphere,
  SphereGeometry,
  Vector3,
} from 'three/webgpu';

/**
 * The skier's body as one procedurally built skinned mesh (torso, pelvis, arms, legs and the
 * gloves), in three draw calls that share one skeleton: `upper` (torso and upper arms), `forearms`
 * (forearms, gauntlets and gloves: what first person still shows) and `legs` (the pants). It's
 * driven entirely by the joint positions `SkierModel` already works out (`pose`), so the pose
 * code (IK, angulation, board, seated, holding things) is unchanged.
 *
 * Joints bend smoothly: every hinge (knee, elbow) and ball joint (hip, shoulder, waist) has a
 * helper bone at the joint turned halfway between its two neighbours, and the skin across the
 * joint blends neighbour → helper → neighbour. A hinge helper is also stretched across the bend
 * by 1 / cos(half the bend), which is exactly where two tubes meeting at that angle cut each other
 * (a mitre), so a bent knee or elbow keeps its thickness instead of pinching. The limb frames
 * share the bend axis (the normal of the limb's IK plane), so nothing twists across a hinge.
 *
 * Rest pose (the geometry's own frame): pelvis at the origin, limbs hanging straight down.
 */

/** Joint layout (m), in the chest's / pelvis's frame at rest. Match `SkierModel`. */
export const BODY = {
  shoulder: new Vector3(0.2, 0.44, 0),
  hip: new Vector3(0.095, -0.03, 0),
  upperArm: 0.3,
  /** Elbow to the glove's palm (the forearm bone is stretched to reach it). */
  forearm: 0.29,
  thigh: 0.43,
  shin: 0.42,
  /** The pants' hem: this far up the shin from the ankle, over the boot cuff. */
  hem: 0.115,
};

export const BONE_NAMES = [
  'pelvis',
  'spine',
  'chest-bone',
  ...(['left', 'right'] as const).flatMap((s) => [
    `hip-${s}`,
    `thigh-${s}`,
    `knee-${s}`,
    `shin-${s}`,
    `shoulder-${s}`,
    `upperarm-${s}`,
    `elbow-${s}`,
    `forearm-${s}`,
    `hand-${s}`,
  ]),
];
const B = Object.fromEntries(BONE_NAMES.map((n, i) => [n, i])) as Record<string, number>;
const side = (name: string, i: number) => B[`${name}-${i === 0 ? 'left' : 'right'}`]!;

/** Where each triangle goes (one draw call each). */
const enum Part {
  Upper = 0,
  Forearms = 1,
  Legs = 2,
}

type RGB = [number, number, number];
const linear = (hex: number): RGB => {
  const c = new Color(hex);
  return [c.r, c.g, c.b];
};
const PANTS = linear(0x25282c);
const GLOVE = linear(0x353a40);
const DARK = linear(0x16191d);
const ACCENT = linear(0xff7a1a);
/** Jacket regions: the colour is the material's jacket uniform (a = 1 in `tint`). */
const JACKET: RGB = [1, 1, 1];

/**
 * A vertex's colour: fixed (`region` 0, its rgb), or one of the outfit's colours (`tint`'s a:
 * 1 jacket, 2 trousers, 3 gloves), from the material's uniforms.
 */
const enum Region {
  Fixed = 0,
  Jacket = 1,
  Pants = 2,
  Gloves = 3,
  /** The dark band at a sleeve's end (fixed colour, but a sleeve: see `setSleeves`). */
  Cuff = 4,
  /** A glove's gauntlet (the gloves' colour), let out over a MakeHuman sleeve. */
  Gauntlet = 5,
}
interface Tint {
  rgb: RGB;
  region: Region;
}
const tint = (rgb: RGB, region = Region.Fixed): Tint => ({ rgb, region });
const T_JACKET = tint(JACKET, Region.Jacket);
const T_PANTS = tint(PANTS, Region.Pants);
const T_DARK = tint(DARK);
const T_GLOVE = tint(GLOVE, Region.Gloves);
const T_ACCENT = tint(ACCENT);
const T_CUFF = tint(DARK, Region.Cuff);
const T_GAUNTLET = tint(GLOVE, Region.Gauntlet);

/** Up to two bone influences (the rest are zero). */
type Weights = [number, number, number, number]; // bone a, weight a, bone b, weight b

/** Collects skinned triangles for the three parts. */
class Builder {
  pos: number[] = [];
  nrm: number[] = [];
  tint: number[] = [];
  skin: number[] = [];
  weight: number[] = [];
  tris: [number[], number[], number[]] = [[], [], []];

  vertex(p: Vector3, n: Vector3, t: Tint, w: Weights): number {
    this.pos.push(p.x, p.y, p.z);
    this.nrm.push(n.x, n.y, n.z);
    this.tint.push(...t.rgb, t.region);
    const [a, wa, b, wb] = w;
    if (wb <= 1e-6 || a === b) {
      this.skin.push(a, 0, 0, 0);
      this.weight.push(1, 0, 0, 0);
    } else {
      const s = wa + wb;
      this.skin.push(a, b, 0, 0);
      this.weight.push(wa / s, wb / s, 0, 0);
    }
    return this.pos.length / 3 - 1;
  }

  /** A closed shape from a three.js geometry (transformed), all on one bone. */
  shape(g: BufferGeometry, m: Matrix4, t: Tint, bone: number, part: Part): void {
    const p = g.getAttribute('position');
    const n = g.getAttribute('normal');
    const normal = new Matrix3().getNormalMatrix(m);
    const base: number[] = [];
    const v = new Vector3();
    const nv = new Vector3();
    for (let i = 0; i < p.count; i++) {
      v.fromBufferAttribute(p, i).applyMatrix4(m);
      nv.fromBufferAttribute(n, i).applyMatrix3(normal).normalize();
      base.push(this.vertex(v, nv, t, [bone, 1, bone, 0]));
    }
    const index = g.getIndex();
    const count = index ? index.count : p.count;
    for (let i = 0; i < count; i++) this.tris[part].push(base[index ? index.getX(i) : i]!);
  }

  build(part: Part): BufferGeometry {
    const tris = this.tris[part];
    const remap = new Map<number, number>();
    const pick: number[] = [];
    const index = tris.map((v) => {
      let k = remap.get(v);
      if (k === undefined) {
        k = pick.length;
        remap.set(v, k);
        pick.push(v);
      }
      return k;
    });
    const take = (src: number[], n: number, Type: typeof Float32Array | typeof Uint16Array) => {
      const out = new Type(pick.length * n);
      pick.forEach((v, i) => {
        for (let k = 0; k < n; k++) out[i * n + k] = src[v * n + k]!;
      });
      return out;
    };
    const g = new BufferGeometry();
    g.setAttribute('position', new BufferAttribute(take(this.pos, 3, Float32Array), 3));
    g.setAttribute('normal', new BufferAttribute(take(this.nrm, 3, Float32Array), 3));
    g.setAttribute('tint', new BufferAttribute(take(this.tint, 4, Float32Array), 4));
    g.setAttribute('skinIndex', new BufferAttribute(take(this.skin, 4, Uint16Array), 4));
    g.setAttribute('skinWeight', new BufferAttribute(take(this.weight, 4, Float32Array), 4));
    g.setIndex(index);
    return g;
  }
}

/** A ring of a lofted tube: centre, cross-section axes and half-widths, and its skinning. */
interface Ring {
  c: Vector3;
  /** Cross-section axes (unit): `u` across (x), `v` front-back (z). */
  u: Vector3;
  v: Vector3;
  a: number;
  b: number;
  /** Superellipse exponent (2 = ellipse; more = boxier). */
  n?: number;
  w: Weights;
  /** Which part the band from this ring to the next belongs to. */
  part: Part;
  /** Tint of the band from this ring to the next, at angle `t` round (0 = +u, π/2 = +v). */
  tint: (t: number) => Tint;
}

/**
 * A lofted tube through `rings`, ends closed by a point each (`capStart`, `capEnd`) or left
 * open. Smooth normals over the whole tube (so where its triangles are split between parts the
 * normals still match); a vertex is duplicated only where the tint changes.
 */
function loft(
  out: Builder,
  rings: Ring[],
  /** Segments round, evenly spaced, or the angles round (ascending, from 0). */
  segments: number | number[],
  caps: { start?: Vector3; end?: Vector3 } = {},
): void {
  const angles =
    typeof segments === 'number'
      ? Array.from({ length: segments }, (_, j) => (j / segments) * Math.PI * 2)
      : segments;
  const N = angles.length;
  const P: Vector3[] = [];
  for (const r of rings) {
    const e = 2 / (r.n ?? 2);
    for (let j = 0; j < N; j++) {
      const t = angles[j]!;
      const c = Math.cos(t);
      const s = Math.sin(t);
      const x = r.a * Math.sign(c) * Math.abs(c) ** e;
      const z = r.b * Math.sign(s) * Math.abs(s) ** e;
      P.push(r.c.clone().addScaledVector(r.u, x).addScaledVector(r.v, z));
    }
  }
  const R = rings.length;
  const startTip = caps.start ? P.push(caps.start) - 1 : -1;
  const endTip = caps.end ? P.push(caps.end) - 1 : -1;
  // Quads between rings, wound so the face points away from the axis.
  const quads: { v: number[]; ring: number; seg: number }[] = [];
  for (let i = 0; i < R - 1; i++)
    for (let j = 0; j < N; j++) {
      const j1 = (j + 1) % N;
      quads.push({
        v: [i * N + j, i * N + j1, (i + 1) * N + j1, (i + 1) * N + j],
        ring: i,
        seg: j,
      });
    }
  const fans: { v: number[]; ring: number; seg: number }[] = [];
  for (let j = 0; j < N; j++) {
    const j1 = (j + 1) % N;
    if (startTip >= 0) fans.push({ v: [startTip, j1, j], ring: 0, seg: j });
    if (endTip >= 0)
      fans.push({ v: [(R - 1) * N + j, (R - 1) * N + j1, endTip], ring: R - 2, seg: j });
  }
  // Orientation: test one quad against the outward direction.
  const q0 = quads[Math.floor(N / 4)]!.v;
  const nrm = (a: Vector3, b: Vector3, c: Vector3) => b.clone().sub(a).cross(c.clone().sub(a));
  const out0 = P[q0[0]!]!.clone().sub(rings[0]!.c);
  const flip = nrm(P[q0[0]!]!, P[q0[1]!]!, P[q0[2]!]!).dot(out0) < 0;
  const tris: { v: [number, number, number]; ring: number; seg: number }[] = [];
  for (const q of quads) {
    const [a, b, c, d] = q.v as [number, number, number, number];
    const t1: [number, number, number] = flip ? [a, c, b] : [a, b, c];
    const t2: [number, number, number] = flip ? [a, d, c] : [a, c, d];
    tris.push({ v: t1, ring: q.ring, seg: q.seg }, { v: t2, ring: q.ring, seg: q.seg });
  }
  for (const f of fans) {
    const [a, b, c] = f.v as [number, number, number];
    tris.push({ v: flip ? [a, c, b] : [a, b, c], ring: f.ring, seg: f.seg });
  }
  // Smooth normals (area weighted).
  const normals = P.map(() => new Vector3());
  for (const t of tris) {
    const n = nrm(P[t.v[0]]!, P[t.v[1]]!, P[t.v[2]]!);
    for (const k of t.v) normals[k]!.add(n);
  }
  for (const n of normals) n.normalize();
  // Emit, duplicating a vertex per tint it's used with.
  const emitted = new Map<string, number>();
  const ringOf = (k: number) => (k === startTip ? 0 : k === endTip ? R - 1 : Math.floor(k / N));
  for (const t of tris) {
    const r = rings[t.ring]!;
    const a0 = angles[t.seg]!;
    const a1 = t.seg + 1 < N ? angles[t.seg + 1]! : Math.PI * 2;
    const tt = r.tint((a0 + a1) / 2);
    const part = r.part;
    for (const k of t.v) {
      const key = `${k}|${tt.rgb.join()}|${tt.region}`;
      let id = emitted.get(key);
      if (id === undefined) {
        id = out.vertex(P[k]!, normals[k]!, tt, rings[ringOf(k)]!.w);
        emitted.set(key, id);
      }
      out.tris[part].push(id);
    }
  }
}

const X = new Vector3(1, 0, 0);
const Y = new Vector3(0, 1, 0);
const Z = new Vector3(0, 0, 1);
const smooth = (a: number, b: number, x: number) => {
  const t = Math.min(Math.max((x - a) / (b - a), 0), 1);
  return t * t * (3 - 2 * t);
};

/**
 * Skin weights along a limb at distance `s` below its root joint: `joints` are [s, before,
 * helper, after, half-width] from root to tip; between joints the segment's bone.
 */
function chainWeights(
  s: number,
  joints: [number, number, number, number, number, number?][],
): Weights {
  for (const [j, before, helper, after, w, wAfter = w] of joints) {
    if (s < j - w) return [before, 1, before, 0];
    if (s <= j) {
      const u = smooth(j - w, j, s);
      return [before, 1 - u, helper, u];
    }
    if (s < j + wAfter) {
      const u = smooth(j, j + wAfter, s);
      return [helper, 1 - u, after, u];
    }
  }
  const last = joints[joints.length - 1]!;
  return [last[3], 1, last[3], 0];
}

/** Rest bone transforms (position, orientation) the geometry is built in. */
interface Rest {
  p: Vector3;
  q: Quaternion;
}

function buildBody(): { geometry: [BufferGeometry, BufferGeometry, BufferGeometry]; rest: Rest[] } {
  const out = new Builder();
  const rest: Rest[] = BONE_NAMES.map(() => ({ p: new Vector3(), q: new Quaternion() }));
  const armQ = new Quaternion().setFromAxisAngle(Y, Math.PI); // bend axis −x (elbows bend back)

  // ---- Torso: pants seat at the bottom, the jacket from the hips up to the collar. Rows of
  // (y, half-width, half-depth, forward offset, boxiness); the chest pivots at the origin.
  const torso: [number, number, number, number, number][] = [
    [-0.125, 0.085, 0.07, 0.0, 2],
    [-0.11, 0.125, 0.1, 0.0, 2.2],
    [-0.08, 0.16, 0.12, 0.0, 2.4],
    [-0.04, 0.176, 0.13, 0.0, 2.5],
    [0.0, 0.18, 0.132, 0.0, 2.5],
    [0.035, 0.18, 0.13, 0.0, 2.5],
    // Jacket hem: a lip over the pants.
    [0.035, 0.19, 0.138, 0.0, 2.5],
    [0.05, 0.19, 0.137, 0.0, 2.5],
    [0.09, 0.178, 0.127, -0.002, 2.5],
    [0.14, 0.172, 0.12, -0.004, 2.5],
    [0.2, 0.175, 0.122, -0.006, 2.5],
    [0.27, 0.183, 0.127, -0.008, 2.5],
    [0.33, 0.188, 0.126, -0.008, 2.6],
    [0.35, 0.19, 0.125, -0.008, 2.65],
    [0.372, 0.192, 0.123, -0.007, 2.7],
    [0.42, 0.196, 0.116, -0.004, 3],
    [0.455, 0.194, 0.11, -0.002, 3],
    [0.482, 0.178, 0.1, 0, 2.7],
    [0.5, 0.145, 0.09, 0, 2.4],
    [0.516, 0.1, 0.08, 0, 2.1],
    [0.535, 0.08, 0.075, 0, 2],
    [0.6, 0.074, 0.072, 0, 2],
  ];
  const torsoW = (y: number): Weights =>
    y < 0.1
      ? [B.pelvis!, 1 - smooth(0.02, 0.1, y), B.spine!, smooth(0.02, 0.1, y)]
      : [B.spine!, 1 - smooth(0.1, 0.24, y), B['chest-bone']!, smooth(0.1, 0.24, y)];
  // Columns round the torso: even, plus the zip's edges either side of the front (−z, 3π/2).
  const front = (3 * Math.PI) / 2;
  const zip = 0.03;
  const torsoAngles = Array.from({ length: 32 }, (_, j) => (j / 32) * Math.PI * 2);
  torsoAngles.push(front - zip, front + zip);
  torsoAngles.sort((a, b) => a - b);
  const torsoRings: Ring[] = torso.map(([y, a, b, f, n], i) => {
    const jacket = i >= 6;
    const nextY = torso[i + 1]?.[0] ?? y;
    const mid = (y + nextY) / 2;
    return {
      c: new Vector3(0, y, f),
      u: X,
      v: Z,
      a,
      b,
      n,
      w: torsoW(y),
      part: Part.Upper,
      tint: (t: number) => {
        if (i === 5) return T_JACKET; // the hem's underside
        if (!jacket) return T_PANTS;
        // A dark zip up the front (−z), an orange patch on the chest.
        if (Math.abs(t - front) < zip && mid > 0.06 && mid < 0.5) return T_DARK;
        const x = Math.cos(t) * a;
        if (Math.sin(t) < -0.5 && x > 0.04 && x < 0.11 && mid > 0.35 && mid < 0.372)
          return T_ACCENT;
        return T_JACKET;
      },
    };
  });
  loft(out, torsoRings, torsoAngles, {
    start: new Vector3(0, -0.13, 0),
    end: new Vector3(0, 0.61, 0),
  });

  // ---- Arms: a rounded deltoid out of the shoulder, the sleeve down to the elbow, the forearm
  // down into the glove's gauntlet; the forearm part starts at the elbow ring.
  for (let i = 0; i < 2; i++) {
    const sx = i === 0 ? -1 : 1;
    const S = new Vector3(sx * BODY.shoulder.x, BODY.shoulder.y, 0);
    const shoulderB = side('shoulder', i);
    const upper = side('upperarm', i);
    const elbowB = side('elbow', i);
    const fore = side('forearm', i);
    const hand = side('hand', i);
    rest[shoulderB] = { p: S.clone(), q: new Quaternion() };
    rest[upper] = { p: S.clone(), q: armQ.clone() };
    const E = S.clone().addScaledVector(Y, -BODY.upperArm);
    rest[elbowB] = { p: E.clone(), q: new Quaternion() };
    rest[fore] = { p: E.clone(), q: armQ.clone() };
    const palm = E.clone().addScaledVector(Y, -BODY.forearm);
    rest[hand] = { p: palm.clone(), q: new Quaternion() };

    const L = BODY.upperArm;
    const F = BODY.forearm;
    const sleeveEnd = L + F - GAUNTLET.sleeve; // tucked into the gauntlet
    const joints: [number, number, number, number, number, number?][] = [
      [0, B['chest-bone']!, shoulderB, upper, 0.05, 0.09],
      [L, upper, elbowB, fore, 0.06],
    ];
    // Profile (distance below the shoulder joint, radius across, radius front-back).
    const profile: [number, number, number][] = [];
    const dome = 0.063;
    for (const k of [0.95, 0.8, 0.6, 0.35, 0.12]) {
      const phi = (k * Math.PI) / 2;
      // A flattened dome: the deltoid's round top, not a ball standing proud of the yoke.
      profile.push([
        -DELTOID * dome * Math.sin(phi),
        dome * Math.cos(phi) + 0.002,
        dome * Math.cos(phi),
      ]);
    }
    for (const s of [
      0, 0.03, 0.07, 0.12, 0.17, 0.21, 0.245, 0.27, 0.285, 0.3, 0.315, 0.33, 0.355,
    ]) {
      const t = s / L;
      profile.push([s, 0.066 - 0.012 * t, 0.064 - 0.012 * t]);
    }
    for (const s of [
      0.385,
      0.42,
      sleeveEnd - 0.045,
      sleeveEnd - 0.04,
      sleeveEnd - 0.003,
      sleeveEnd,
    ]) {
      const t = (s - L) / F;
      const r = s >= sleeveEnd - 0.04 ? 0.05 : 0.054 - 0.01 * t;
      profile.push([s, s === sleeveEnd ? r * 0.75 : r, (s === sleeveEnd ? r * 0.75 : r) * 0.92]);
    }
    const rings: Ring[] = profile.map(([s, a, b], k) => {
      const next = profile[k + 1]?.[0] ?? s;
      return {
        c: S.clone().addScaledVector(Y, -s),
        u: X,
        v: Z,
        a,
        b,
        w: chainWeights(s, joints),
        part: s < L - 1e-6 ? Part.Upper : Part.Forearms,
        tint: () => ((s + next) / 2 > sleeveEnd - 0.04 ? T_CUFF : T_JACKET),
      };
    });
    loft(out, rings, 18, {
      start: S.clone().addScaledVector(Y, DELTOID * dome),
      end: S.clone().addScaledVector(Y, -(sleeveEnd + 0.004)),
    });
    // The forearm part's open top at the elbow, seen in first person: a shallow dome into the
    // upper arm (inside the sleeve in the chase view).
    const elbowRing = profile.findIndex(([s]) => s >= L - 1e-6);
    const [, ea, eb] = profile[elbowRing]!;
    const lid: Ring[] = [0, 0.5, 0.85].map((k) => ({
      c: E.clone().addScaledVector(Y, 0.022 * k),
      u: X,
      v: Z,
      a: ea * Math.sqrt(1 - k * k),
      b: eb * Math.sqrt(1 - k * k),
      w: [elbowB, 1, elbowB, 0],
      part: Part.Forearms,
      tint: () => T_JACKET,
    }));
    loft(out, lid, 18, { end: E.clone().addScaledVector(Y, 0.024) });

    // Gauntlet: a cone flaring over the sleeve's end, on the forearm.
    const gc = L + F - GAUNTLET.centre;
    const g: [number, number][] = [
      [gc - GAUNTLET.length / 2, GAUNTLET.top - 0.004],
      [gc - GAUNTLET.length / 2 + 0.004, GAUNTLET.top],
      [gc, (GAUNTLET.top + GAUNTLET.bottom) / 2],
      [gc + GAUNTLET.length / 2, GAUNTLET.bottom],
    ];
    loft(
      out,
      g.map(([s, r]) => ({
        c: S.clone().addScaledVector(Y, -s),
        u: X,
        v: Z,
        a: r,
        b: r * 0.9,
        w: [fore, 1, fore, 0] as Weights,
        part: Part.Forearms,
        tint: () => T_GAUNTLET,
      })),
      16,
      {
        start: S.clone().addScaledVector(Y, -(gc - GAUNTLET.length / 2) + 0.002),
        end: S.clone().addScaledVector(Y, -(gc + GAUNTLET.length / 2) - 0.004),
      },
    );
    // The mitt, in the hand bone's frame: palm and fused fingers, knuckle ridges, the thumb.
    const at = (x: number, y: number, z: number, rx = 0, s?: Vector3) =>
      new Matrix4().compose(
        new Vector3(x, y, z).add(palm),
        new Quaternion().setFromAxisAngle(X, rx),
        s ?? new Vector3(1, 1, 1),
      );
    out.shape(
      GLOVE_GEOMETRY.palm,
      at(0, 0, 0, 0, new Vector3(0.036, 0.052, 0.04)),
      T_GLOVE,
      hand,
      Part.Forearms,
    );
    for (let k = 0; k < 4; k++)
      out.shape(
        GLOVE_GEOMETRY.knuckle,
        at(0, 0.03 - k * 0.02, -0.028),
        T_GLOVE,
        hand,
        Part.Forearms,
      );
    out.shape(GLOVE_GEOMETRY.thumb, at(0, 0.048, -0.006, -1.1), T_GLOVE, hand, Part.Forearms);
  }

  // ---- Legs: out of the seat, thigh, knee and shin, ending in a bell over the boot cuff.
  for (let i = 0; i < 2; i++) {
    const sx = i === 0 ? -1 : 1;
    const H = new Vector3(sx * BODY.hip.x, BODY.hip.y, 0);
    const hipB = side('hip', i);
    const thigh = side('thigh', i);
    const kneeB = side('knee', i);
    const shin = side('shin', i);
    rest[hipB] = { p: H.clone(), q: new Quaternion() };
    rest[thigh] = { p: H.clone(), q: new Quaternion() };
    const K = H.clone().addScaledVector(Y, -BODY.thigh);
    rest[kneeB] = { p: K.clone(), q: new Quaternion() };
    rest[shin] = { p: K.clone(), q: new Quaternion() };
    const L = BODY.thigh;
    const hem = L + BODY.shin - BODY.hem;
    const joints: [number, number, number, number, number, number?][] = [
      [0, B.pelvis!, hipB, thigh, 0.07, 0.1],
      [L, thigh, kneeB, shin, 0.07],
    ];
    const profile: [number, number, number][] = [];
    const dome = 0.085;
    for (const k of [0.9, 0.7, 0.45, 0.2]) {
      const phi = (k * Math.PI) / 2;
      profile.push([-dome * Math.sin(phi), (dome + 0.004) * Math.cos(phi), dome * Math.cos(phi)]);
    }
    for (const s of [0, 0.05, 0.12, 0.2, 0.28, 0.34, 0.38, 0.41, 0.43, 0.45, 0.48, 0.52]) {
      const t = s / L;
      profile.push([s, 0.089 - 0.013 * t, 0.088 - 0.012 * t]);
    }
    // Lower leg: SHIN_PROFILE, from the knee to the hem (fraction, radius).
    for (const [f, r] of [
      [0.32, 0.071],
      [0.45, 0.07],
      [0.6, 0.071],
      [0.72, 0.075],
      [0.8, 0.08],
      [0.88, 0.088],
      [0.95, 0.094],
      [1, 0.099],
    ] as [number, number][]) {
      const s = L + f * (hem - L);
      profile.push([s, r, r * (f > 0.75 ? 1 : 0.97)]);
    }
    // A turned-in hem: the lip goes back up inside the bell.
    profile.push([hem + 0.002, 0.094, 0.094], [hem - 0.025, 0.085, 0.085]);
    const rings: Ring[] = profile.map(([s, a, b]) => ({
      c: H.clone().addScaledVector(Y, -s),
      u: X,
      v: Z,
      a,
      b,
      w: chainWeights(Math.min(s, hem), joints),
      part: Part.Legs,
      tint: () => T_PANTS,
    }));
    loft(out, rings, 18, { start: H.clone().addScaledVector(Y, dome) });
  }
  rest[B.pelvis!] = { p: new Vector3(), q: new Quaternion() };
  rest[B.spine!] = { p: new Vector3(), q: new Quaternion() };
  rest[B['chest-bone']!] = { p: new Vector3(), q: new Quaternion() };
  return {
    geometry: [out.build(Part.Upper), out.build(Part.Forearms), out.build(Part.Legs)],
    rest,
  };
}

/**
 * The gauntlet of a glove: radius at the sleeve end and at the wrist, length (m); its centre
 * this far from the palm's centre up the forearm, and the sleeve tucked this far into it.
 */
export const GAUNTLET = {
  top: 0.058,
  bottom: 0.04,
  length: 0.085,
  centre: 0.07,
  sleeve: 0.09,
  /** How far the gauntlet is let out over a MakeHuman sleeve (m). */
  over: 0.012,
};

const GLOVE_GEOMETRY = {
  palm: new SphereGeometry(1, 14, 10),
  knuckle: new SphereGeometry(0.0125, 8, 6),
  thumb: new CapsuleGeometry(0.013, 0.03, 4, 8),
};

let shared: ReturnType<typeof buildBody> | null = null;
/** One set of body geometry for every skier (built on first use). */
function bodyGeometry() {
  shared ??= buildBody();
  return shared;
}

/** Where `SkierModel` has put the joints this frame (its root's frame). */
export interface BodyPose {
  pelvis: Vector3;
  /** The pelvis's orientation (hips) and the chest's; both pivot at `pelvis`. */
  pelvisQ: Quaternion;
  chestQ: Quaternion;
  hips: Vector3[];
  knees: Vector3[];
  ankles: Vector3[];
  shoulders: Vector3[];
  elbows: Vector3[];
  /** The middle of each glove's palm. */
  palms: Vector3[];
  /**
   * Each hand's orientation in the glove's frame (+y up the wrist, −y to the fingertips,
   * knuckles at −z), or null for a straight wrist (the glove carries on along the forearm).
   */
  hands: (Quaternion | null)[];
}

/** How tall the deltoid's dome is, for its radius (a flattened cap, not a ball). */
const DELTOID = 0.85;

/** Largest stretch across a hinge (a mitre past ~100° of bend would bulge, not round). */
const MITRE_MAX = 1.6;

/** The skinned body: three meshes on one skeleton, posed from the joints. */
export class SkierBody {
  readonly bones: Bone[];
  readonly skeleton: Skeleton;
  readonly upper: SkinnedMesh;
  readonly forearms: SkinnedMesh;
  readonly legs: SkinnedMesh;
  readonly material: MeshStandardNodeMaterial;
  private readonly jacket = uniform(new Color(0x0b7285));
  private readonly pants = uniform(new Color(0x25282c));
  private readonly gloves = uniform(new Color(0x353a40));
  private readonly sleeves = uniform(true);
  private readonly rest: Rest[];
  /** Each limb's last bend axis, for a straight limb whose IK plane is undefined. */
  private readonly bendAxes: Vector3[] = [X, X, X.clone().negate(), X.clone().negate()].map((v) =>
    v.clone(),
  );

  constructor(parent: Object3D) {
    const { geometry, rest } = bodyGeometry();
    this.rest = rest;
    this.bones = BONE_NAMES.map((name, i) => {
      const b = new Bone();
      b.name = name;
      b.position.copy(rest[i]!.p);
      b.quaternion.copy(rest[i]!.q);
      return b;
    });
    const inverses = rest.map((r) => new Matrix4().compose(r.p, r.q, ONE).invert());
    this.skeleton = new Skeleton(this.bones, inverses);
    const t = attribute<'vec4'>('tint', 'vec4');
    this.material = new MeshStandardNodeMaterial({ roughness: 0.8 });
    // One weight per region (exactly 1 on its own code, 0 on the others).
    const w = (k: number) => float(1).sub(min(abs(t.a.sub(k)), float(1)));
    this.material.colorNode = t.rgb
      .mul(w(Region.Fixed).add(w(Region.Cuff)))
      .add(this.jacket.mul(w(Region.Jacket)))
      .add(this.pants.mul(w(Region.Pants)))
      .add(this.gloves.mul(w(Region.Gloves).add(w(Region.Gauntlet))));
    this.material.roughnessNode = mix(float(0.85), float(0.62), w(Region.Jacket));
    // Sleeves off (a MakeHuman jacket's sleeves are worn over our gloves): the jacket and its
    // cuff band aren't drawn. Only the forearms mesh has any once the torso's hidden.
    this.material.maskNode = this.sleeves.or(w(Region.Jacket).add(w(Region.Cuff)).lessThan(0.5));
    // …and the gauntlets are let out to go over those sleeves, which are wider than ours.
    this.material.positionNode = positionLocal.add(
      normalLocal.mul(w(Region.Gauntlet).mul(select(this.sleeves, float(0), float(GAUNTLET.over)))),
    );
    const make = (g: BufferGeometry, name: string) => {
      const m = new SkinnedMesh(g, this.material);
      m.name = name;
      m.castShadow = true;
      m.bind(this.skeleton, new Matrix4());
      // Bounds round the whole figure, whatever the pose (the default is the rest pose's).
      m.boundingSphere = new Sphere(new Vector3(0, 0.9, 0), 1.7);
      m.frustumCulled = true;
      return m;
    };
    this.upper = make(geometry[0], 'body-upper');
    this.forearms = make(geometry[1], 'body-forearms');
    this.legs = make(geometry[2], 'body-legs');
    parent.add(...this.bones);
    parent.add(this.upper);
    parent.add(this.forearms);
    parent.add(this.legs);
  }

  setJacket(colour: string | number): void {
    this.jacket.value.set(colour);
  }

  setPants(colour: string | number): void {
    this.pants.value.set(colour);
  }

  setGloves(colour: string | number): void {
    this.gloves.value.set(colour);
  }

  /**
   * Whether the forearms' sleeves (jacket colour and the dark cuff band) are drawn. Off under a
   * MakeHuman body, whose own sleeves end in our gloves' gauntlets: ours, fatter than theirs,
   * poked out through them and showed a dark ring over the gauntlet.
   */
  setSleeves(on: boolean): void {
    this.sleeves.value = on;
  }

  get sleevesShown(): boolean {
    return this.sleeves.value as boolean;
  }

  /** Pose every bone from the joints. */
  pose(p: BodyPose): void {
    const bones = this.bones;
    const set = (i: number, pos: Vector3, q: Quaternion, sy = 1, sz = 1) => {
      const b = bones[i]!;
      b.position.copy(pos);
      b.quaternion.copy(q);
      b.scale.set(1, sy, sz);
    };
    set(B.pelvis!, p.pelvis, p.pelvisQ);
    set(B['chest-bone']!, p.pelvis, p.chestQ);
    set(B.spine!, p.pelvis, qA.copy(p.pelvisQ).slerp(p.chestQ, 0.5));
    for (let i = 0; i < 2; i++) {
      this.limb(
        i,
        p.hips[i]!,
        p.knees[i]!,
        p.ankles[i]!,
        p.pelvisQ,
        'hip',
        'thigh',
        'knee',
        'shin',
        BODY.thigh,
        BODY.shin,
        null,
      );
      this.limb(
        i + 2,
        p.shoulders[i]!,
        p.elbows[i]!,
        p.palms[i]!,
        p.chestQ,
        'shoulder',
        'upperarm',
        'elbow',
        'forearm',
        BODY.upperArm,
        BODY.forearm,
        p.hands[i] ?? null,
      );
    }
  }

  /**
   * One limb: root joint `a`, middle `b`, end `c`. The two segments' frames share the IK plane's
   * normal as their x (the hinge), y up the segment; the helpers at the joints sit halfway.
   */
  private limb(
    k: number,
    a: Vector3,
    b: Vector3,
    c: Vector3,
    parentQ: Quaternion,
    ballName: string,
    upperName: string,
    hingeName: string,
    lowerName: string,
    upperLen: number,
    lowerLen: number,
    hand: Quaternion | null,
  ): void {
    const i = k % 2;
    const bones = this.bones;
    const rest = this.rest;
    const ab = vA.copy(a).sub(b);
    const bc = vB.copy(b).sub(c);
    const n = vC.copy(c).sub(a).cross(vD.copy(b).sub(a));
    const axis = this.bendAxes[k]!;
    if (n.lengthSq() > 1e-10) axis.copy(n.normalize());
    const upperQ = frame(ab, axis, qB);
    const lowerQ = frame(bc, axis, qC);
    const upper = side(upperName, i);
    const lower = side(lowerName, i);
    const ball = side(ballName, i);
    const hinge = side(hingeName, i);
    // The rest frames' deltas (rest limbs hang straight down).
    const dUpper = qD.copy(upperQ).multiply(qE.copy(rest[upper]!.q).invert());
    const dLower = qF.copy(lowerQ).multiply(qE.copy(rest[lower]!.q).invert());
    const put = (bone: number, pos: Vector3, q: Quaternion, sy = 1, sz = 1) => {
      const o = bones[bone]!;
      o.position.copy(pos);
      o.quaternion.copy(q);
      o.scale.set(1, sy, sz);
    };
    const lenU = ab.length();
    const lenL = bc.length();
    put(upper, a, upperQ, lenU / upperLen);
    put(lower, b, lowerQ, lenL / lowerLen);
    put(ball, a, qG.copy(parentQ).slerp(dUpper, 0.5));
    // Hinge: halfway, stretched across the bend into a mitre.
    const cosBend = ab.dot(bc) / (lenU * lenL || 1);
    const half = Math.sqrt(Math.max(0, (1 + cosBend) / 2)); // cos(bend / 2)
    put(
      hinge,
      b,
      qG.copy(dUpper).slerp(dLower, 0.5),
      1,
      Math.min(MITRE_MAX, 1 / Math.max(half, 1e-3)),
    );
    if (k >= 2) {
      const h = side('hand', i);
      // A held hand turns in the glove's frame; a straight wrist carries on with the forearm.
      put(h, c, hand ?? dLower);
    }
  }
}

/** Frame with y along `up` and x the hinge `axis` (made perpendicular), into `out`. */
function frame(up: Vector3, axis: Vector3, out: Quaternion): Quaternion {
  const y = vE.copy(up).normalize();
  const x = vF.copy(axis).addScaledVector(y, -axis.dot(y));
  if (x.lengthSq() < 1e-10) x.set(1, 0, 0).addScaledVector(y, -y.x);
  x.normalize();
  const z = vG.copy(x).cross(y);
  m4.makeBasis(x, y, z);
  return out.setFromRotationMatrix(m4);
}

const ONE = new Vector3(1, 1, 1);
const m4 = new Matrix4();
const vA = new Vector3();
const vB = new Vector3();
const vC = new Vector3();
const vD = new Vector3();
const vE = new Vector3();
const vF = new Vector3();
const vG = new Vector3();
const qA = new Quaternion();
const qB = new Quaternion();
const qC = new Quaternion();
const qD = new Quaternion();
const qE = new Quaternion();
const qF = new Quaternion();
const qG = new Quaternion();
