import {
  BoxGeometry,
  BufferAttribute,
  type Camera,
  type Material,
  type Object3D,
  Raycaster,
  Vector2,
  BufferGeometry,
  BackSide,
  CircleGeometry,
  Color,
  ConeGeometry,
  CylinderGeometry,
  DoubleSide,
  FrontSide,
  Group,
  Mesh,
  MeshBasicNodeMaterial,
  MeshStandardNodeMaterial,
  SphereGeometry,
  Vector3,
} from 'three/webgpu';

import { COCKPITS, type CockpitSpec } from './aircraft-cockpit';
import { H125, type HeliType, PC6, type PlaneType } from './aircraft-types';
import { merge, part, type RGB, rod } from './snowmobile-model';

const WHITE: RGB = [0.9, 0.91, 0.92];
const RED: RGB = [0.72, 0.06, 0.06];
const DARK: RGB = [0.08, 0.08, 0.09];
const GREY: RGB = [0.42, 0.44, 0.46];
const METAL: RGB = [0.6, 0.62, 0.65];
const TYRE: RGB = [0.06, 0.06, 0.07];
const INTERIOR: RGB = [0.18, 0.19, 0.2];
const BLADE: RGB = [0.14, 0.14, 0.15];
const PANEL: RGB = [0.2, 0.21, 0.23];
const FRAME: RGB = [0.16, 0.17, 0.19];
const TIP: RGB = [0.9, 0.85, 0.2];

/** One cross-section of a lofted fuselage: a superellipse at `z`, `w` half-wide. */
interface Section {
  z: number;
  w: number;
  bottom: number;
  top: number;
  /** Superellipse exponent: 2 an ellipse, higher boxier. */
  n?: number;
}

/** Sections every `step` m at most, blended linearly between the given ones. */
function subdivide(sections: Section[], step: number): Section[] {
  const out: Section[] = [sections[0]!];
  for (let k = 1; k < sections.length; k++) {
    const a = sections[k - 1]!;
    const b = sections[k]!;
    const n = Math.max(1, Math.ceil((b.z - a.z) / step));
    for (let i = 1; i <= n; i++) {
      const t = i / n;
      const mix = (u: number, v: number) => u + (v - u) * t;
      out.push({
        z: mix(a.z, b.z),
        w: mix(a.w, b.w),
        bottom: mix(a.bottom, b.bottom),
        top: mix(a.top, b.top),
        n: mix(a.n ?? 2.6, b.n ?? 2.6),
      });
    }
  }
  return out;
}

/**
 * A fuselage lofted through superellipse sections (nose to tail, subdivided so window
 * edges fall within ~12 cm), split into the painted shell and its windows (`glass` picks
 * the faces by their centre), capped at both ends. Faces wind outward, so the shell's
 * back faces are its inside (`hullMeshes` trims them).
 */
function loft(
  given: Section[],
  colour: (p: Vector3) => RGB,
  glass: (p: Vector3) => boolean,
  around = 32,
): { shell: BufferGeometry; glass: BufferGeometry } {
  const sections = subdivide(given, 0.12);
  const rings = sections.map((s) => {
    const n = s.n ?? 2.6;
    const mid = (s.bottom + s.top) / 2;
    const half = (s.top - s.bottom) / 2;
    const ring: Vector3[] = [];
    for (let i = 0; i < around; i++) {
      const a = (i / around) * Math.PI * 2;
      const c = Math.cos(a);
      const si = Math.sin(a);
      ring.push(
        new Vector3(
          s.w * Math.sign(c) * Math.abs(c) ** (2 / n),
          mid + half * Math.sign(si) * Math.abs(si) ** (2 / n),
          s.z,
        ),
      );
    }
    return ring;
  });
  const shell: number[] = [];
  const shellColour: number[] = [];
  const pane: number[] = [];
  const centre = new Vector3();
  const quad = new Vector3();
  /** A triangle; `isGlass` decided for its whole quad (so window edges run straight). */
  const tri = (a: Vector3, b: Vector3, c: Vector3, isGlass = false) => {
    centre.copy(a).add(b).add(c).divideScalar(3);
    if (isGlass) {
      pane.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z);
      return;
    }
    shell.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z);
    const rgb = colour(centre);
    for (let k = 0; k < 3; k++) shellColour.push(...rgb);
  };
  for (let k = 0; k < rings.length - 1; k++) {
    const r0 = rings[k]!;
    const r1 = rings[k + 1]!;
    for (let i = 0; i < around; i++) {
      const j = (i + 1) % around;
      // Sections run nose (-z) to tail: wound to face outward.
      quad.copy(r0[i]!).add(r0[j]!).add(r1[i]!).add(r1[j]!).divideScalar(4);
      const isGlass = glass(quad);
      tri(r0[i]!, r0[j]!, r1[i]!, isGlass);
      tri(r0[j]!, r1[j]!, r1[i]!, isGlass);
    }
  }
  const first = rings[0]!;
  const last = rings[rings.length - 1]!;
  const c0 = first.reduce((a, p) => a.add(p), new Vector3()).divideScalar(around);
  const c1 = last.reduce((a, p) => a.add(p), new Vector3()).divideScalar(around);
  for (let i = 0; i < around; i++) {
    const j = (i + 1) % around;
    tri(c0, first[j]!, first[i]!);
    tri(c1, last[i]!, last[j]!);
  }
  const build = (positions: number[], colours?: number[]) => {
    const g = new BufferGeometry();
    g.setAttribute('position', new BufferAttribute(new Float32Array(positions), 3));
    if (colours) g.setAttribute('color', new BufferAttribute(new Float32Array(colours), 3));
    g.computeVertexNormals();
    return g;
  };
  return { shell: build(shell, shellColour), glass: build(pane) };
}

/** Connect two closed rings of points (same count) into a solid, capped both ends. */
function bridge(a: Vector3[], b: Vector3[], colour: RGB): BufferGeometry {
  const positions: number[] = [];
  const push = (...ps: Vector3[]) => ps.forEach((p) => positions.push(p.x, p.y, p.z));
  const n = a.length;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    push(a[i]!, b[i]!, a[j]!, a[j]!, b[i]!, b[j]!);
  }
  const ca = a.reduce((s, p) => s.add(p), new Vector3()).divideScalar(n);
  const cb = b.reduce((s, p) => s.add(p), new Vector3()).divideScalar(n);
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    push(ca, a[j]!, a[i]!, cb, b[i]!, b[j]!);
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(new Float32Array(positions), 3));
  g.computeVertexNormals();
  return part(g, colour, [0, 0, 0]);
}

/**
 * The top of a lofted fuselage at (x, z): the superellipse section there (blended between
 * the given sections, as `loft` does), at `x` across; its widest point's height beyond
 * the side. Fairings use it to sit their undersides on the skin with no gap.
 */
export function hullTop(sections: Section[], x: number, z: number): number {
  let a = sections[0]!;
  let b = a;
  if (z <= a.z) b = a;
  else {
    for (let k = 1; k < sections.length; k++) {
      a = sections[k - 1]!;
      b = sections[k]!;
      if (z <= b.z) break;
    }
  }
  const t = b.z > a.z ? Math.max(0, Math.min(1, (z - a.z) / (b.z - a.z))) : 0;
  const mix = (u: number, v: number) => u + (v - u) * t;
  const w = mix(a.w, b.w);
  const n = mix(a.n ?? 2.6, b.n ?? 2.6);
  const mid = (mix(a.bottom, b.bottom) + mix(a.top, b.top)) / 2;
  const half = (mix(a.top, b.top) - mix(a.bottom, b.bottom)) / 2;
  const across = Math.min(1, Math.abs(x) / w);
  // x = w·|c|^(2/n), so |c| = across^(n/2); the height there is half·|sin|^(2/n).
  const c = across ** (n / 2);
  const si = Math.sqrt(Math.max(0, 1 - c * c));
  return mid + half * si ** (2 / n);
}

/**
 * A solid swept through closed rings of points (all the same count): each ring joined to
 * the next, capped only at the two ends (no hidden faces between pieces).
 */
function sweep(rings: Vector3[][], colour: RGB): BufferGeometry {
  const positions: number[] = [];
  const push = (...ps: Vector3[]) => ps.forEach((p) => positions.push(p.x, p.y, p.z));
  for (let k = 0; k < rings.length - 1; k++) {
    const a = rings[k]!;
    const b = rings[k + 1]!;
    const n = a.length;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      push(a[i]!, b[i]!, a[j]!, a[j]!, b[i]!, b[j]!);
    }
  }
  const first = rings[0]!;
  const last = rings[rings.length - 1]!;
  const n = first.length;
  const c0 = first.reduce((s, p) => s.add(p), new Vector3()).divideScalar(n);
  const c1 = last.reduce((s, p) => s.add(p), new Vector3()).divideScalar(n);
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    push(c0, first[j]!, first[i]!, c1, last[i]!, last[j]!);
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(new Float32Array(positions), 3));
  g.computeVertexNormals();
  return part(g, colour, [0, 0, 0]);
}

/** NACA four-digit half-thickness at `x` (0..1 of the chord) for thickness `t`. */
const halfThickness = (t: number, x: number) =>
  5 * t * (0.2969 * Math.sqrt(x) - 0.126 * x - 0.3516 * x * x + 0.2843 * x ** 3 - 0.1036 * x ** 4);

/**
 * Part of an aerofoil's outline, from `from` to `to` of the chord (0 the leading edge, 1
 * the trailing edge): the wing ahead of its flaps and ailerons, or a control surface
 * behind its hinge. Upper surface front to back, then the lower one back to front, like
 * `aerofoil`; a cut end is square (a hinge line or the spar behind the wing's front part).
 * Rings with the same `from` have the same number of points, so they sweep together.
 */
function aerofoilPart(
  chord: number,
  thickness: number,
  at: Vector3,
  from: number,
  to: number,
  up: Vector3 = new Vector3(0, 1, 0),
  steps = 9,
): Vector3[] {
  const station = (i: number) => from + ((to - from) * (1 - Math.cos((i / steps) * Math.PI))) / 2;
  const point = (x: number, side: number) =>
    at
      .clone()
      .add(new Vector3(0, 0, x * chord))
      .addScaledVector(up, side * Math.max(halfThickness(thickness, x), 0.0015) * chord);
  const pts: Vector3[] = [];
  for (let i = 0; i <= steps; i++) pts.push(point(station(i), 1));
  // A square back (to < 1) keeps its lower corner; a sharp trailing edge shares it.
  for (let i = to < 1 ? steps : steps - 1; i > 0; i--) pts.push(point(station(i), -1));
  if (from > 0) pts.push(point(from, -1)); // the hinge's lower corner
  return pts;
}

/**
 * A control surface hinged on the line `a`→`b` (body coordinates; b.x > a.x, so the
 * hinge points right): its geometry moved into a frame whose x is the hinge, under a
 * group whose `rotation.x` deflects it (+ trailing edge down).
 */
function hinged(geometry: BufferGeometry, a: Vector3, b: Vector3, material: Material): Group {
  const pivot = new Group();
  pivot.position.copy(a);
  pivot.quaternion.setFromUnitVectors(new Vector3(1, 0, 0), b.clone().sub(a).normalize());
  geometry.translate(-a.x, -a.y, -a.z);
  geometry.applyQuaternion(pivot.quaternion.clone().invert());
  const surface = new Group();
  const mesh = new Mesh(geometry, material);
  mesh.castShadow = true;
  surface.add(mesh);
  pivot.add(surface);
  return surface;
}

/**
 * An aerofoil's outline (NACA-ish 12–15 % thick), chord along +z from the leading edge,
 * thickness along `up`, placed at `at`.
 */
function aerofoil(
  chord: number,
  thickness: number,
  at: Vector3,
  up: Vector3 = new Vector3(0, 1, 0),
  steps = 9,
): Vector3[] {
  const pts: Vector3[] = [];
  const half = (x: number) =>
    5 *
    thickness *
    (0.2969 * Math.sqrt(x) - 0.126 * x - 0.3516 * x * x + 0.2843 * x ** 3 - 0.1036 * x ** 4);
  for (let i = 0; i <= steps; i++) {
    const x = (1 - Math.cos((i / steps) * Math.PI)) / 2;
    pts.push(
      at
        .clone()
        .add(new Vector3(0, 0, x * chord))
        .addScaledVector(up, half(x) * chord),
    );
  }
  for (let i = steps - 1; i > 0; i--) {
    const x = (1 - Math.cos((i / steps) * Math.PI)) / 2;
    pts.push(
      at
        .clone()
        .add(new Vector3(0, 0, x * chord))
        .addScaledVector(up, -half(x) * chord),
    );
  }
  return pts;
}

/** A wheel (tyre and hub) turned to roll along z. */
function wheel(radius: number, width: number, at: [number, number, number]): BufferGeometry[] {
  return [
    part(new CylinderGeometry(radius, radius, width, 16), TYRE, at, [0, 0, Math.PI / 2]),
    part(new CylinderGeometry(radius * 0.45, radius * 0.45, width * 1.08, 10), METAL, at, [
      0,
      0,
      Math.PI / 2,
    ]),
  ];
}

/**
 * A wheel fairing (spat): a streamlined shell over the top of a wheel of `radius`,
 * `width` wide, centred on its axle; open underneath, where the tyre comes through.
 */
function fairing(radius: number, width: number, at: [number, number, number]): BufferGeometry {
  const shell = new SphereGeometry(1, 18, 10, 0, Math.PI * 2, 0, Math.PI * 0.5);
  shell.scale(width / 2 + 0.04, radius * 1.15, radius * 1.6);
  // Its rim at the axle: the lower half of the tyre shows.
  return part(shell, WHITE, [at[0], at[1] + 0.02, at[2] + radius * 0.12]);
}

/**
 * The fuselage shell as two meshes on one geometry: painted outside (front faces), and
 * the cabin's trim inside (back faces), so from the pilot's seat you see a lining and
 * window frames, not the paint from behind.
 */
function hullMeshes(shell: BufferGeometry): Mesh[] {
  const outside = new Mesh(
    shell,
    new MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.4, side: FrontSide }),
  );
  outside.castShadow = true;
  outside.name = 'hull';
  const inside = new Mesh(
    shell,
    new MeshStandardNodeMaterial({ color: 0x3a3d42, roughness: 0.85, side: BackSide }),
  );
  inside.name = 'hull-lining';
  return [outside, inside];
}

/**
 * The instrument panel's board from the type's cockpit data (`COCKPITS`): built facing +z
 * (toward the seats) and leaning back toward the pilot. The gauges on it are drawn live in
 * the cockpit view (`aircraft-cockpit.ts`); from outside it's a dark board.
 */
function panelBoard(spec: CockpitSpec): BufferGeometry {
  const p = spec.panel;
  const g = part(new BoxGeometry(p.width, p.height, 0.05), PANEL, [0, 0, 0]);
  g.rotateX(-p.tilt);
  g.translate(...p.centre);
  return g;
}

/** Lights: steady navigation lights, flashing strobes and a rotating beacon. */
export interface AircraftLights {
  nav: Mesh;
  strobes: Mesh;
  beacon: Mesh;
  /** Landing light lenses (lit at night with the beam, `setLandingLight`). */
  landing: Mesh;
}

/** A lamp for the night glow (`fx/aircraft-glows.ts`): where (root frame), its colour and how it shines. */
export interface GlowPoint {
  at: Vector3;
  colour: RGB;
  kind: 'nav' | 'strobe' | 'beacon' | 'landing';
}

/** Moving control surfaces (each group's `rotation.x` deflects it; + trailing edge down). */
export interface ControlSurfaces {
  /** Left, right. */
  ailerons: [Group, Group];
  flaps: [Group, Group];
  elevator: Group[];
  rudder: Group;
}

/** What the pilot's doing with the controls, to move the surfaces: -1..1, flaps 0..2. */
export interface ControlDeflection {
  /** Stick: + roll right, + pull back. */
  roll: number;
  pitch: number;
  /** Rudder pedals: + right. */
  yaw: number;
  flaps: number;
}

export interface AircraftParts {
  /** Whole aircraft: place it at its ground reference (main gear or skids, on the snow). */
  root: Group;
  /** The pilot sits in this frame (its origin is the cabin floor under their seat). */
  seat: Group;
  /** Passengers' seats, the same way (front beside the pilot first, then the back). */
  seats: Group[];
  /** Spinning parts: the propeller or main rotor (about its own y axis), and a tail rotor. */
  rotor: Group;
  tailRotor: Group | null;
  /** Blades and blur disc of the main rotor/prop: the blur fades in as it spins up. */
  blades: Mesh;
  blur: Mesh;
  tailBlur: Mesh | null;
  /** The windows (fainter from inside: see `setGlassTint`). */
  glass: Mesh;
  lights: AircraftLights;
  /** Every lamp, for the glow that shows them from afar at night. */
  glowPoints: GlowPoint[];
  /** The plane's flaps, ailerons, elevators and rudder (null for a helicopter). */
  surfaces: ControlSurfaces | null;
  /** The helicopter's rotor head tilts with the cyclic (null for a plane). */
  rotorTilt: Group | null;
  /** Where the landing light beam comes from and points to (root frame). */
  beam: { from: Vector3; to: Vector3 };
  /** Pilot's eye in the root frame (cockpit view): at the seated pilot's head. */
  eye: Vector3;
  /** How far below the nose the cockpit view looks (rad): over a long cowling, or down through a bubble. */
  lookDown: number;
  /** Pilot's seated pose: hips above the floor, behind the feet, and hands on the controls. */
  pilot: { hipHeight: number; hipBack: number; feet: number; grip: Vector3 };
}

const paint = () =>
  new MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.4, side: DoubleSide });
const glassMaterial = () =>
  new MeshStandardNodeMaterial({
    color: 0x1d2c3a,
    roughness: 0.05,
    metalness: 0.4,
    transparent: true,
    opacity: 0.32,
    depthWrite: false,
    side: DoubleSide,
  });
const blurMaterial = () =>
  new MeshStandardNodeMaterial({
    color: 0x2a2d32,
    roughness: 0.6,
    transparent: true,
    opacity: 0,
    depthWrite: false,
    side: DoubleSide,
  });

/** Small glowing spheres merged into one mesh (unlit, so they show at night). */
function lamps(points: { at: [number, number, number]; colour: RGB; r?: number }[]): Mesh {
  const g = merge(
    points.map(({ at, colour, r }) => part(new SphereGeometry(r ?? 0.07, 8, 6), colour, at)),
  );
  return new Mesh(g, new MeshBasicNodeMaterial({ vertexColors: true }));
}

/** Lens colours of the landing lights: off, and lit (brighter than white, so they glare). */
const LENS_OFF = new Color(0x3a3d40);
const LENS_ON = new Color(6, 5.8, 5.2);

/** Landing light lenses: small discs facing forward, one material to switch them. */
function landingLenses(points: [number, number, number][]): Mesh {
  const g = merge(
    points.map((at) =>
      part(new CylinderGeometry(0.09, 0.09, 0.02, 12), [1, 1, 1], at, [Math.PI / 2, 0, 0]),
    ),
  );
  return new Mesh(g, new MeshBasicNodeMaterial({ color: LENS_OFF.clone() }));
}

/** Landing lights on or off (their lenses; the beam itself is `LandingLight`). */
export function setLandingLight(parts: AircraftParts, on: boolean): void {
  (parts.lights.landing.material as MeshBasicNodeMaterial).color.copy(on ? LENS_ON : LENS_OFF);
}

/** Pilatus PC-6 Porter on wheels: high strut-braced wing, long turboprop nose, tailwheel. */
export function createPlane(type: PlaneType = PC6): AircraftParts {
  const span = type.span;
  const hub = type.geometry.propHub;
  const tailArm = type.ground.tailArm;
  const tailY = tailArm * Math.tan(type.ground.threePoint);
  const wingY = type.geometry.wingY;
  const root = new Group();
  root.name = type.id;
  const material = paint();

  // Fuselage: the long cowling round the PT6, the boxy cabin under the wing, a tapering
  // tail cone. Body: -z forward, the main gear's contact point at the origin.
  const sections: Section[] = [
    { z: -3.28, w: 0.26, bottom: hub[0] - 0.26, top: hub[0] + 0.26, n: 2 },
    { z: -3.05, w: 0.38, bottom: hub[0] - 0.4, top: hub[0] + 0.36, n: 2.3 },
    { z: -2.5, w: 0.44, bottom: hub[0] - 0.5, top: hub[0] + 0.36 },
    { z: -1.5, w: 0.54, bottom: 1.12, top: 2.06 },
    { z: -1.05, w: 0.62, bottom: 1.06, top: 2.42 },
    { z: -0.6, w: 0.65, bottom: 1.03, top: wingY - 0.06, n: 3.2 },
    { z: 1.1, w: 0.65, bottom: 1.03, top: wingY - 0.04, n: 3.2 },
    { z: 2.4, w: 0.6, bottom: 1.12, top: wingY - 0.12, n: 3 },
    { z: 4.0, w: 0.42, bottom: 1.4, top: 2.5 },
    { z: 5.8, w: 0.26, bottom: 1.62, top: 2.33 },
    { z: 7.25, w: 0.12, bottom: tailY + 0.45, top: 2.18 },
    { z: 7.5, w: 0.05, bottom: tailY + 0.62, top: 2.08 },
  ];
  const isWindow = (p: Vector3) => {
    // Windscreen from the glareshield up to the wing (a post up the middle and the frame
    // round it stay shell), the cockpit doors' windows, then the cabin's.
    if (p.z > -1.42 && p.z < -0.68 && p.y > 2.08 && p.y < wingY - 0.14 && Math.abs(p.x) > 0.04) {
      return true;
    }
    const side = Math.abs(p.x) > 0.45 && p.y > 1.62 && p.y < wingY - 0.2;
    return side && ((p.z > -1.3 && p.z < 0.5) || (p.z > 0.66 && p.z < 1.55));
  };
  const fuselage = loft(
    sections,
    (p) => {
      if (p.z < -1.5 && p.y > hub[0] + 0.25) return DARK; // anti-glare panel on the nose
      if (p.y > 1.52 && p.y < 1.66 && p.z > -3.0) return RED; // cheatline
      if (p.y < 1.2) return [0.75, 0.77, 0.79];
      return WHITE;
    },
    isWindow,
  );

  const parts: BufferGeometry[] = [];
  // Wing: constant chord, slight dihedral, the H4's upturned tips. One piece tip to tip
  // across the cabin roof, its underside sat on the roof and filleted into the cabin's
  // shoulders (`hullTop`), so there's no gap at the root. Behind the spar (`HINGE`) the
  // flaps and ailerons are separate, hinged surfaces that move with the controls.
  const chord = type.wingArea / span;
  const lead = -0.85;
  const rootX = 0.62;
  const tipX = span / 2 - 0.35;
  const HINGE = 0.72;
  const STEPS = 9;
  const wingAt = (x: number) => {
    const out = Math.max(0, (Math.abs(x) - rootX) / (tipX - rootX));
    return new Vector3(x, wingY + 0.16 * out, lead + 0.02 * out);
  };
  const chordAt = (x: number) =>
    chord * (1 - 0.02 * Math.max(0, (Math.abs(x) - rootX) / (tipX - rootX)));
  const thicknessAt = (x: number) =>
    0.15 - 0.02 * Math.max(0, (Math.abs(x) - rootX) / (tipX - rootX));
  /** The lower surface sat on the roof over the cabin, and filleted down its shoulders. */
  const SHOULDER = 0.64;
  const onRoof = (ring: Vector3[], x: number) => {
    const ax = Math.abs(x);
    ring.forEach((pt, i) => {
      // The upper surface, and over the windscreen (the view out stays clear).
      if (i <= STEPS || pt.z < -0.66) return;
      if (ax < SHOULDER) pt.y = hullTop(sections, x, pt.z) + 0.006;
      else pt.y = Math.min(pt.y, hullTop(sections, SHOULDER, pt.z) + 0.006 + (ax - SHOULDER) * 1.1);
    });
    return ring;
  };
  const stations = [0, 0.2, 0.4, 0.55, rootX, 0.72, 0.85, 1.0, 1.15, 1.4, 2.5, 4.45, tipX];
  const across_ = [
    ...stations
      .slice(1)
      .map((x) => -x)
      .reverse(),
    ...stations,
  ];
  const front = across_.map((x) =>
    onRoof(aerofoilPart(chordAt(x), thicknessAt(x), wingAt(x), 0, HINGE, undefined, STEPS), x),
  );
  parts.push(sweep(front, WHITE));
  // Behind the spar over the cabin: fixed, between the flaps.
  const centre = [-rootX, -0.4, 0, 0.4, rootX].map((x) =>
    onRoof(aerofoilPart(chordAt(x), thicknessAt(x), wingAt(x), HINGE, 1, undefined, STEPS), x),
  );
  parts.push(sweep(centre, WHITE));
  const surfaceMaterial = paint();
  /** A control surface behind the hinge from `x0` to `x1` (x0 < x1), and its hinge. */
  const surface = (x0: number, x1: number, colour: RGB) => {
    const rings = [x0, x1].map((x) =>
      aerofoilPart(chordAt(x), thicknessAt(x), wingAt(x), HINGE, 1, undefined, STEPS),
    );
    const hinge = (x: number) => wingAt(x).add(new Vector3(0, 0, HINGE * chordAt(x)));
    return hinged(sweep(rings, colour), hinge(x0), hinge(x1), surfaceMaterial);
  };
  const flaps: [Group, Group] = [surface(-4.4, -rootX, WHITE), surface(rootX, 4.4, WHITE)];
  const ailerons: [Group, Group] = [surface(-tipX, -4.5, WHITE), surface(4.5, tipX, WHITE)];
  for (const side of [-1, 1]) {
    // Upturned tip.
    const top = aerofoilPart(
      chord * 0.8,
      0.1,
      new Vector3(side * (span / 2), wingY + 0.4, lead + 0.18),
      0,
      HINGE,
      undefined,
      STEPS,
    );
    const tip = aerofoilPart(
      chordAt(tipX),
      thicknessAt(tipX),
      wingAt(side * tipX),
      0,
      HINGE,
      undefined,
      STEPS,
    );
    parts.push(sweep([tip, top], RED));
    // Strut from the fuselage's belly to a third of the way out, with a jury strut.
    const foot = new Vector3(side * 0.6, 1.2, 0.05);
    const head = new Vector3(side * 4.5, wingY + 0.04, lead + 0.75);
    parts.push(rod(foot, head, 0.05, WHITE));
    parts.push(
      rod(foot.clone().lerp(head, 0.55), new Vector3(side * 2.6, wingY, lead + 0.75), 0.025, GREY),
    );
    // Main gear: a long-travel leg out to the wheel in its fairing, braced back. The
    // tyre's bottom is the ground reference (y = 0).
    const axle = new Vector3(side * type.ground.track * 0.5, 0.36, 0);
    parts.push(rod(new Vector3(side * 0.58, 1.12, -0.25), axle, 0.06, GREY));
    parts.push(rod(new Vector3(side * 0.58, 1.1, 0.55), axle, 0.04, GREY));
    parts.push(...wheel(0.36, 0.22, [axle.x, axle.y, axle.z]));
    parts.push(fairing(0.36, 0.22, [axle.x, axle.y, axle.z]));
    // Exhaust stacks on the cowling's sides.
    parts.push(
      part(
        new CylinderGeometry(0.07, 0.08, 0.28, 10),
        DARK,
        [side * 0.46, hub[0] - 0.05, -2.75],
        [0, 0, (side * Math.PI) / 2.6],
      ),
    );
  }
  // Cabin floor and seats for the pilot to sit in.
  parts.push(part(new BoxGeometry(1.1, 0.04, 2.6), INTERIOR, [0, 1.13, 0.2]));
  for (const x of [-0.32, 0.32]) {
    parts.push(part(new BoxGeometry(0.46, 0.08, 0.48), INTERIOR, [x, 1.56, -0.16]));
    parts.push(part(new BoxGeometry(0.46, 0.62, 0.08), INTERIOR, [x, 1.86, 0.1], [-0.18, 0, 0]));
  }
  // Cockpit: the panel just under the windscreen's foot, its glareshield, the firewall
  // behind it, a stick and the window frames.
  parts.push(panelBoard(COCKPITS[type.id]!));
  parts.push(part(new BoxGeometry(1.08, 0.03, 0.2), DARK, [0, 2.06, -1.38]));
  parts.push(part(new BoxGeometry(1.06, 0.8, 0.03), INTERIOR, [0, 1.55, -1.48]));
  for (const side of [-1, 1]) {
    // A-pillars from the windscreen's foot to the wing root, and the door post.
    parts.push(
      rod(
        new Vector3(side * 0.5, 2.06, -1.44),
        new Vector3(side * 0.6, wingY - 0.1, -0.66),
        0.03,
        FRAME,
      ),
    );
    parts.push(
      rod(
        new Vector3(side * 0.62, 1.6, -0.6),
        new Vector3(side * 0.62, wingY - 0.1, -0.6),
        0.014,
        FRAME,
      ),
    );
  }
  parts.push(rod(new Vector3(0, 2.07, -1.44), new Vector3(0, wingY - 0.1, -0.68), 0.022, FRAME));
  // Tailplane and elevators, fin and rudder (hinged, moving with the stick and pedals),
  // tailwheel on its spring.
  const ELEVATOR = 0.62;
  const tailplane = (x: number) => {
    const t = (Math.abs(x) - 0.12) / (2.85 - 0.12);
    return {
      chord: 1.25 + (0.9 - 1.25) * t,
      thick: 0.1 - 0.02 * t,
      at: new Vector3(x, 2.05, 6.25 + 0.3 * t),
    };
  };
  const stab = [-2.85, -0.12, 0.12, 2.85].map((x) => {
    const t = tailplane(x);
    return aerofoilPart(t.chord, t.thick, t.at, 0, ELEVATOR, undefined, STEPS);
  });
  parts.push(sweep(stab, WHITE));
  const elevatorPart = (x0: number, x1: number) => {
    const rings = [x0, x1].map((x) => {
      const t = tailplane(x);
      return aerofoilPart(t.chord, t.thick, t.at, ELEVATOR, 1, undefined, STEPS);
    });
    const hinge = (x: number) => {
      const t = tailplane(x);
      return t.at.clone().add(new Vector3(0, 0, ELEVATOR * t.chord));
    };
    return hinged(sweep(rings, WHITE), hinge(x0), hinge(x1), surfaceMaterial);
  };
  const elevator = [elevatorPart(-2.85, -0.12), elevatorPart(0.12, 2.85)];
  const across = new Vector3(1, 0, 0);
  const RUDDER = 0.6;
  const fin = [
    { chord: 1.65, thick: 0.1, at: new Vector3(0, 2.1, 5.95) },
    { chord: 0.95, thick: 0.08, at: new Vector3(0, 3.95, 6.7) },
  ];
  parts.push(
    sweep(
      fin.map((f) => aerofoilPart(f.chord, f.thick, f.at, 0, RUDDER, across, STEPS)),
      RED,
    ),
  );
  const rudder = hinged(
    sweep(
      fin.map((f) => aerofoilPart(f.chord, f.thick, f.at, RUDDER, 1, across, STEPS)),
      RED,
    ),
    fin[0]!.at.clone().add(new Vector3(0, 0, RUDDER * fin[0]!.chord)),
    fin[1]!.at.clone().add(new Vector3(0, 0, RUDDER * fin[1]!.chord)),
    surfaceMaterial,
  );
  parts.push(
    rod(new Vector3(0, tailY + 0.62, 7.1), new Vector3(0, tailY + 0.16, tailArm), 0.035, DARK),
  );
  parts.push(...wheel(0.15, 0.09, [0, tailY + 0.15, tailArm]));
  // Spinner.
  parts.push(
    part(new ConeGeometry(0.24, 0.38, 16), DARK, [0, hub[0], hub[1] - 0.19], [-Math.PI / 2, 0, 0]),
  );

  const body = new Mesh(merge(parts), material);
  body.castShadow = true;
  root.add(body, ...hullMeshes(fuselage.shell));
  const surfaces: ControlSurfaces = { ailerons, flaps, elevator, rudder };
  for (const g of [...ailerons, ...flaps, ...elevator, rudder]) root.add(g.parent!);
  const glass = new Mesh(fuselage.glass, glassMaterial());
  glass.name = 'glass';
  root.add(glass);

  // Propeller: three blades about the hub (its local y is the shaft, along -z).
  const rotor = new Group();
  rotor.position.set(0, hub[0], hub[1]);
  rotor.rotation.x = Math.PI / 2;
  const r = type.engine.propDiameter / 2;
  const bladeParts: BufferGeometry[] = [];
  for (let i = 0; i < type.engine.blades; i++) {
    const a = (i / type.engine.blades) * Math.PI * 2;
    const g = new BoxGeometry(r - 0.18, 0.025, 0.2);
    g.translate((r - 0.18) / 2 + 0.18, 0, 0);
    g.rotateX(0.35); // blade pitch
    g.rotateY(a);
    bladeParts.push(part(g, BLADE, [0, 0, 0]));
    const tip = new BoxGeometry(0.12, 0.03, 0.2);
    tip.translate(r - 0.06, 0, 0);
    tip.rotateX(0.35);
    tip.rotateY(a);
    bladeParts.push(part(tip, TIP, [0, 0, 0]));
  }
  const blades = new Mesh(merge(bladeParts), material);
  blades.castShadow = true;
  rotor.add(blades);
  const blur = new Mesh(new CircleGeometry(r, 32).rotateX(-Math.PI / 2), blurMaterial());
  rotor.add(blur);
  root.add(rotor);

  const lights: AircraftLights = {
    nav: lamps([
      { at: [-span / 2, wingY + 0.38, lead + 0.4], colour: [3, 0.1, 0.08] },
      { at: [span / 2, wingY + 0.38, lead + 0.4], colour: [0.1, 3, 0.3] },
      { at: [0, 2.1, 7.52], colour: [3, 3, 3] },
    ]),
    strobes: lamps([
      { at: [-span / 2, wingY + 0.33, lead + 0.6], colour: [4, 4, 4], r: 0.06 },
      { at: [span / 2, wingY + 0.33, lead + 0.6], colour: [4, 4, 4], r: 0.06 },
    ]),
    beacon: lamps([
      { at: [0, 3.98, 7.1], colour: [4, 0.2, 0.1], r: 0.08 },
      { at: [0, 1.0, 1.0], colour: [4, 0.2, 0.1], r: 0.08 },
    ]),
    // Landing and taxi lights in the left wing's leading edge.
    landing: landingLenses([
      [-2.3, wingY + 0.01, lead - 0.005],
      [-2.75, wingY + 0.01, lead - 0.005],
    ]),
  };
  root.add(lights.nav, lights.strobes, lights.beacon, lights.landing);
  const glowPoints: GlowPoint[] = [
    { at: new Vector3(-span / 2, wingY + 0.38, lead + 0.4), colour: [1, 0.08, 0.05], kind: 'nav' },
    { at: new Vector3(span / 2, wingY + 0.38, lead + 0.4), colour: [0.1, 1, 0.3], kind: 'nav' },
    { at: new Vector3(0, 2.1, 7.52), colour: [1, 1, 1], kind: 'nav' },
    { at: new Vector3(-span / 2, wingY + 0.33, lead + 0.6), colour: [1, 1, 1], kind: 'strobe' },
    { at: new Vector3(span / 2, wingY + 0.33, lead + 0.6), colour: [1, 1, 1], kind: 'strobe' },
    { at: new Vector3(0, 3.98, 7.1), colour: [1, 0.12, 0.05], kind: 'beacon' },
    { at: new Vector3(0, 1.0, 1.0), colour: [1, 0.12, 0.05], kind: 'beacon' },
    { at: new Vector3(-2.5, wingY + 0.01, lead - 0.02), colour: [1, 0.95, 0.85], kind: 'landing' },
  ];

  // Pilot in the left front seat.
  const seat = new Group();
  seat.position.set(-0.32, 1.15, -0.62);
  root.add(seat);
  // Passengers: the right front seat and two in the cabin behind.
  const seats = passengerSeats(root, [
    [0.32, 1.15, -0.62],
    [-0.32, 1.15, 0.45],
    [0.32, 1.15, 0.45],
  ]);
  const pilot = { hipHeight: 0.46, hipBack: 0.46, feet: 0, grip: new Vector3(0.14, 0.62, -0.08) };
  return {
    root,
    seat,
    seats,
    rotor,
    tailRotor: null,
    blades,
    blur,
    tailBlur: null,
    glass,
    lights,
    glowPoints,
    surfaces,
    rotorTilt: null,
    // Out ahead and a little down: the runway in front, from the left wing's lenses.
    beam: { from: new Vector3(-2.5, wingY, lead - 0.1), to: new Vector3(-1.2, 0, -45) },
    eye: pilotEye(seat, pilot),
    lookDown: 0.02,
    pilot,
  };
}

/**
 * A fairing along a fuselage's roof: at each station a rounded top `w` half-wide up to
 * `top`, its underside on the skin (`base(x, z)`), so it sits down onto it, gap-free.
 */
function hump(
  stations: { z: number; w: number; top: number }[],
  base: (x: number, z: number) => number,
  colour: RGB,
  around = 12,
): BufferGeometry {
  const rings = stations.map(({ z, w, top }) => {
    const ring: Vector3[] = [];
    const n = 3;
    // Over the top from the right side to the left, then back along the skin.
    for (let i = 0; i <= around; i++) {
      const a = (i / around) * Math.PI;
      const c = Math.cos(a);
      const x = w * Math.sign(c) * Math.abs(c) ** (2 / n);
      const y0 = base(x, z);
      ring.push(new Vector3(x, y0 + (top - y0) * Math.sin(a) ** (2 / n), z));
    }
    for (let i = 1; i < around; i++) {
      const x = -w + (2 * w * i) / around;
      ring.push(new Vector3(x, base(x, z), z));
    }
    return ring;
  });
  return sweep(rings, colour);
}

/**
 * Airbus H125 / AS350 Écureuil: the rounded cabin with its big bubble windscreen, the
 * engine and gearbox hump, a three-blade Starflex rotor, a slim tail boom to the fin with
 * its two-blade tail rotor on the left, and skids. Red with a white flash.
 */
export function createHelicopter(type: HeliType = H125): AircraftParts {
  const root = new Group();
  root.name = type.id;
  const material = paint();
  const R = type.rotorRadius;
  const hubY = type.ground.hub;
  const tailZ = type.length - R - type.tailRadius;
  const sections: Section[] = [
    { z: -3.05, w: 0.18, bottom: 1.0, top: 1.25, n: 2 },
    { z: -2.85, w: 0.6, bottom: 0.72, top: 1.6, n: 2.2 },
    { z: -2.3, w: 0.86, bottom: 0.6, top: 2.0, n: 2.3 },
    { z: -1.3, w: 0.93, bottom: 0.56, top: 2.12, n: 2.6 },
    { z: 0.3, w: 0.92, bottom: 0.56, top: 2.12, n: 2.8 },
    { z: 1.25, w: 0.8, bottom: 0.66, top: 2.02, n: 2.6 },
    { z: 1.9, w: 0.42, bottom: 1.18, top: 1.92, n: 2.2 },
    { z: 2.6, w: 0.22, bottom: 1.38, top: 1.82, n: 2 },
    { z: tailZ - 0.3, w: 0.12, bottom: 1.72, top: 1.98, n: 2 },
    { z: tailZ + 0.7, w: 0.07, bottom: 1.86, top: 2.0, n: 2 },
  ];
  const cabin = loft(
    sections,
    (p) => {
      if (p.z < 1.0 && p.y > 1.15 && p.y < 1.3) return WHITE;
      if (p.y < 0.75) return [0.32, 0.34, 0.36];
      return RED;
    },
    (p) => {
      // The bubble: everything forward of the door posts above the nose's chin (a slim
      // post up the middle stays), the roof windows over the front seats either side of
      // the overhead beam, and the doors' big windows.
      const x = Math.abs(p.x);
      if (p.z < -1.5 && p.y > 0.78 && x > 0.05) return true;
      if (p.z < -0.75 && p.y > 1.9 && x > 0.16 && x < 0.78) return true;
      if (x > 0.6 && p.y > 1.0 && p.y < 1.96)
        return (p.z > -1.38 && p.z < -0.2) || (p.z > -0.06 && p.z < 0.6);
      return false;
    },
  );
  const parts: BufferGeometry[] = [];
  // Engine and gearbox hump, one fairing lofted along the roof with its underside on the
  // cabin's skin (`hullTop`), so it sits down onto it with no gap, tapering into the tail
  // boom behind. Then the exhaust, mast and Starflex hub.
  parts.push(
    hump(
      [
        { z: -0.8, w: 0.22, top: 2.22 },
        { z: -0.55, w: 0.42, top: 2.46 },
        { z: -0.1, w: 0.5, top: 2.6 },
        { z: 1.2, w: 0.5, top: 2.62 },
        { z: 1.8, w: 0.46, top: 2.56 },
        { z: 2.4, w: 0.32, top: 2.34 },
        { z: 2.95, w: 0.16, top: 2.06 },
      ],
      (x, z) => hullTop(sections, x, z) + 0.006,
      RED,
    ),
  );
  parts.push(
    part(new CylinderGeometry(0.2, 0.22, 0.4, 12), DARK, [0, 2.4, 2.25], [Math.PI / 2, 0, 0]),
  );
  parts.push(
    part(new CylinderGeometry(0.1, 0.12, hubY - 2.55, 10), METAL, [0, (hubY + 2.55) / 2, 0]),
  );
  parts.push(part(new CylinderGeometry(0.34, 0.28, 0.16, 12), DARK, [0, hubY, 0]));
  // Skids and cross tubes.
  const g = type.ground;
  for (const side of [-1, 1]) {
    const x = side * g.skidHalf;
    parts.push(
      rod(new Vector3(x, 0.06, g.skidBack), new Vector3(x, 0.06, -g.skidFront), 0.05, METAL),
    );
    parts.push(
      rod(
        new Vector3(x, 0.06, -g.skidFront),
        new Vector3(x, 0.32, -g.skidFront - 0.35),
        0.05,
        METAL,
      ),
    );
    for (const z of [-0.85, 0.75]) {
      parts.push(rod(new Vector3(x, 0.06, z), new Vector3(side * 0.7, 0.6, z), 0.045, METAL));
    }
  }
  for (const z of [-0.85, 0.75])
    parts.push(rod(new Vector3(-0.7, 0.6, z), new Vector3(0.7, 0.6, z), 0.045, METAL));
  // Horizontal stabiliser with its endplate fins; the fin; the tail rotor's gearbox.
  for (const side of [-1, 1]) {
    parts.push(
      bridge(
        aerofoil(0.55, 0.12, new Vector3(side * 0.1, 1.8, tailZ - 1.4)),
        aerofoil(0.5, 0.12, new Vector3(side * 1.05, 1.8, tailZ - 1.38)),
        RED,
      ),
    );
    parts.push(part(new BoxGeometry(0.04, 0.55, 0.5), RED, [side * 1.06, 1.85, tailZ - 1.15]));
  }
  const across = new Vector3(1, 0, 0);
  parts.push(
    bridge(
      aerofoil(1.1, 0.12, new Vector3(0, 1.98, tailZ - 0.55), across),
      aerofoil(0.55, 0.1, new Vector3(0, 3.0, tailZ + 0.15), across),
      RED,
    ),
  );
  parts.push(
    bridge(
      aerofoil(0.6, 0.12, new Vector3(0, 1.85, tailZ - 0.35), across),
      aerofoil(0.4, 0.1, new Vector3(0, 1.25, tailZ - 0.05), across),
      RED,
    ),
  );
  parts.push(
    part(new CylinderGeometry(0.1, 0.1, 0.3, 10), DARK, [-0.18, 2.1, tailZ], [0, 0, Math.PI / 2]),
  );
  // Inside: floor, two front seats, instrument panel.
  parts.push(part(new BoxGeometry(1.6, 0.04, 2.6), INTERIOR, [0, 0.66, -0.6]));
  for (const x of [-0.45, 0.45]) {
    parts.push(part(new BoxGeometry(0.5, 0.1, 0.5), INTERIOR, [x, 1.08, -1.05]));
    parts.push(part(new BoxGeometry(0.5, 0.7, 0.08), INTERIOR, [x, 1.45, -0.78], [-0.12, 0, 0]));
  }
  // Cockpit: a low panel under its glareshield on a central pedestal (the bubble is all
  // view), the cyclic in front of the pilot, the overhead beam and the door posts.
  parts.push(panelBoard(COCKPITS[type.id]!));
  parts.push(part(new BoxGeometry(1.14, 0.03, 0.14), DARK, [0, 1.35, -2.24], [0.25, 0, 0]));
  parts.push(part(new BoxGeometry(0.26, 0.4, 0.5), PANEL, [0, 0.88, -1.88]));
  parts.push(rod(new Vector3(0, 0.78, -2.84), new Vector3(0, 2.0, -2.3), 0.02, FRAME));
  parts.push(rod(new Vector3(0, 2.0, -2.3), new Vector3(0, 2.1, -0.7), 0.04, FRAME));
  for (const side of [-1, 1]) {
    parts.push(
      rod(new Vector3(side * 0.88, 0.7, -1.45), new Vector3(side * 0.82, 2.06, -1.45), 0.03, FRAME),
    );
  }

  const body = new Mesh(merge(parts), material);
  body.castShadow = true;
  root.add(body, ...hullMeshes(cabin.shell));
  const glass = new Mesh(cabin.glass, glassMaterial());
  glass.name = 'glass';
  root.add(glass);

  // Main rotor: three blades, spinning anticlockwise seen from above (Airbus rotors turn clockwise; drawn either way at speed).
  // It hangs from a head that tilts with the cyclic.
  const rotorTilt = new Group();
  rotorTilt.position.set(0, hubY + 0.05, 0);
  root.add(rotorTilt);
  const rotor = new Group();
  const bladeParts: BufferGeometry[] = [];
  for (let i = 0; i < type.blades; i++) {
    const a = (i / type.blades) * Math.PI * 2;
    const blade = new BoxGeometry(R - 0.3, 0.05, 0.35);
    blade.translate((R - 0.3) / 2 + 0.3, 0, 0);
    blade.rotateX(0.06);
    blade.rotateY(a);
    bladeParts.push(part(blade, BLADE, [0, 0, 0]));
    const tip = new BoxGeometry(0.25, 0.055, 0.35);
    tip.translate(R - 0.125, 0, 0);
    tip.rotateY(a);
    bladeParts.push(part(tip, TIP, [0, 0, 0]));
  }
  const blades = new Mesh(merge(bladeParts), material);
  blades.castShadow = true;
  rotor.add(blades);
  const blur = new Mesh(new CircleGeometry(R, 48).rotateX(-Math.PI / 2), blurMaterial());
  rotor.add(blur);
  rotorTilt.add(rotor);

  // Tail rotor: on the left of the fin, spinning about the body's x axis.
  const tailRotor = new Group();
  tailRotor.position.set(-0.36, 2.1, tailZ);
  tailRotor.rotation.order = 'ZYX'; // spin (y) first, then turned to face sideways
  tailRotor.rotation.z = Math.PI / 2;
  const tr = type.tailRadius;
  const tailBlades = new BoxGeometry(tr * 2, 0.03, 0.18);
  const tailMesh = new Mesh(merge([part(tailBlades, BLADE, [0, 0, 0])]), material);
  tailRotor.add(tailMesh);
  const tailBlur = new Mesh(new CircleGeometry(tr, 24).rotateX(-Math.PI / 2), blurMaterial());
  tailRotor.add(tailBlur);
  root.add(tailRotor);

  const lights: AircraftLights = {
    nav: lamps([
      { at: [-1.08, 2.14, tailZ - 1.15], colour: [3, 0.1, 0.08] },
      { at: [1.08, 2.14, tailZ - 1.15], colour: [0.1, 3, 0.3] },
      { at: [0, 2.0, tailZ + 0.75], colour: [3, 3, 3] },
    ]),
    strobes: lamps([{ at: [0, 3.02, tailZ + 0.15], colour: [4, 4, 4], r: 0.07 }]),
    beacon: lamps([
      { at: [0, 2.64, 1.75], colour: [4, 0.2, 0.1], r: 0.08 },
      { at: [0, 0.52, -0.2], colour: [4, 0.2, 0.1], r: 0.08 },
    ]),
    // Landing lights under the nose.
    landing: landingLenses([
      [-0.22, 0.66, -2.45],
      [0.22, 0.66, -2.45],
    ]),
  };
  root.add(lights.nav, lights.strobes, lights.beacon, lights.landing);
  const glowPoints: GlowPoint[] = [
    { at: new Vector3(-1.08, 2.14, tailZ - 1.15), colour: [1, 0.08, 0.05], kind: 'nav' },
    { at: new Vector3(1.08, 2.14, tailZ - 1.15), colour: [0.1, 1, 0.3], kind: 'nav' },
    { at: new Vector3(0, 2.0, tailZ + 0.75), colour: [1, 1, 1], kind: 'nav' },
    { at: new Vector3(0, 3.02, tailZ + 0.15), colour: [1, 1, 1], kind: 'strobe' },
    { at: new Vector3(0, 2.64, 1.75), colour: [1, 0.12, 0.05], kind: 'beacon' },
    { at: new Vector3(0, 0.52, -0.2), colour: [1, 0.12, 0.05], kind: 'beacon' },
    { at: new Vector3(0, 0.62, -2.5), colour: [1, 0.95, 0.85], kind: 'landing' },
  ];

  // Pilot: front right, as in the AS350.
  const seat = new Group();
  seat.position.set(0.45, 0.68, -1.55);
  root.add(seat);
  // Passengers: front left beside the pilot, and the rear bench.
  const seats = passengerSeats(root, [
    [-0.45, 0.68, -1.55],
    [-0.4, 0.68, -0.55],
    [0.4, 0.68, -0.55],
  ]);
  const pilot = { hipHeight: 0.44, hipBack: 0.5, feet: 0, grip: new Vector3(0.18, 0.45, 0.02) };
  return {
    root,
    seat,
    seats,
    rotor,
    tailRotor,
    blades,
    blur,
    tailBlur,
    glass,
    lights,
    glowPoints,
    surfaces: null,
    rotorTilt,
    // Down and ahead: the snow you're landing on.
    beam: { from: new Vector3(0, 0.55, -2.6), to: new Vector3(0, -14, -22) },
    eye: pilotEye(seat, pilot),
    lookDown: 0.14,
    pilot,
  };
}

function passengerSeats(root: Group, at: [number, number, number][]): Group[] {
  return at.map(([x, y, z], i) => {
    const g = new Group();
    g.name = `seat-${i + 1}`;
    g.position.set(x, y, z);
    root.add(g);
    return g;
  });
}

/**
 * Where the seated pilot's eyes are (root frame): over the hips, which sit `hipBack`
 * behind the seat's origin, at a seated `SkierModel`'s eye height (head 0.67 m over the
 * pelvis, eyes a touch above and forward of its centre; leaning back a little).
 */
function pilotEye(seat: Group, pilot: { hipHeight: number; hipBack: number }): Vector3 {
  return seat.position.clone().add(new Vector3(0, pilot.hipHeight + 0.7, pilot.hipBack - 0.04));
}

const ray = new Raycaster();
const ndc = new Vector2();

/**
 * Share of a camera's view (0..1) that an aircraft's opaque, visible parts cover within
 * `reach` m: a grid of rays through the frame. From the cockpit it should be the panel
 * and frames, not a wall of fuselage.
 */
export function viewBlocked(root: Object3D, camera: Camera, grid = 24, reach = 20): number {
  root.updateMatrixWorld(true);
  camera.updateMatrixWorld();
  // Only what's drawn and opaque (a hidden subtree, like the pilot's MakeHuman body in the
  // cockpit view, would cost a skinned raycast per ray for nothing).
  const opaque: Object3D[] = [];
  root.traverseVisible((o) => {
    const m = o as Mesh;
    if (m.isMesh && !(m.material as Material).transparent) opaque.push(m);
  });
  let blocked = 0;
  for (let i = 0; i < grid; i++) {
    for (let j = 0; j < grid; j++) {
      ndc.set(((i + 0.5) / grid) * 2 - 1, ((j + 0.5) / grid) * 2 - 1);
      ray.setFromCamera(ndc, camera);
      ray.far = reach;
      if (ray.intersectObjects(opaque, false).length) blocked++;
    }
  }
  return blocked / (grid * grid);
}

/** Window tint: the outside look, or faint from the pilot's seat (it's clear glass). */
export function setGlassTint(parts: AircraftParts, inside: boolean): void {
  (parts.glass.material as MeshStandardNodeMaterial).opacity = inside ? 0.1 : 0.32;
}

/** The model for a type. */
export function createAircraft(type: PlaneType | HeliType): AircraftParts {
  return type.kind === 'plane' ? createPlane(type) : createHelicopter(type);
}

/**
 * Spin the prop or rotors (`rpm` 0..1 of governed) by `dt`, fading the blades into their
 * blur disc as they speed up (a real prop aliases at any frame rate). Flash the lights:
 * strobes double-flash each second and a half, the beacon pulses; all off when parked.
 */
export function animateAircraft(
  parts: AircraftParts,
  type: PlaneType | HeliType,
  rpm: number,
  time: number,
  dt: number,
  lightsOn: boolean,
  controls?: ControlDeflection,
): void {
  const revs = type.kind === 'plane' ? type.engine.rpm : type.rpm;
  // Drawn slower than real: at real revs the blades would strobe.
  const drawn = Math.min(revs, type.kind === 'plane' ? 1300 : 300);
  parts.rotor.rotation.y -=
    ((drawn * rpm) / 60) * Math.PI * 2 * dt * (type.kind === 'plane' ? 1 : -1);
  if (parts.tailRotor) parts.tailRotor.rotation.y += 9 * rpm * Math.PI * 2 * dt;
  const blur = Math.min(1, Math.max(0, (rpm - 0.25) / 0.5));
  (parts.blur.material as MeshStandardNodeMaterial).opacity = 0.28 * blur;
  if (parts.tailBlur) (parts.tailBlur.material as MeshStandardNodeMaterial).opacity = 0.32 * blur;
  parts.blades.visible = blur < 0.95 || type.kind === 'heli';
  const l = parts.lights;
  l.nav.visible = lightsOn;
  l.strobes.visible = lightsOn && strobeOn(time);
  l.beacon.visible = lightsOn && beaconOn(time);
  if (controls) deflect(parts, controls, dt);
}

/** Strobes double-flash every 1.5 s; the beacon pulses once a second. */
export const strobeOn = (time: number) => {
  const t = time % 1.5;
  return t < 0.05 || (t > 0.15 && t < 0.2);
};
export const beaconOn = (time: number) => time % 1 < 0.12;

/** Deflections at full control (rad): ailerons, elevator, rudder; flaps per notch. */
export const DEFLECTION = { aileron: 0.35, elevator: 0.4, rudder: 0.45, flap: 0.33 };
/** Surfaces follow the controls this fast (1/s): hydraulics-free, but not instant. */
const SURFACE_RATE = 14;

/**
 * Move the control surfaces toward the controls (the plane's ailerons, elevators,
 * rudder and flaps; the helicopter's rotor head tilting with the cyclic). `dt` 0 snaps.
 */
export function deflect(parts: AircraftParts, c: ControlDeflection, dt: number): void {
  const k = dt > 0 ? 1 - Math.exp(-SURFACE_RATE * dt) : 1;
  const ease = (g: Group, angle: number) => (g.rotation.x += (angle - g.rotation.x) * k);
  const sf = parts.surfaces;
  if (sf) {
    // Stick right: the right aileron up, the left down. Back: the elevators' trailing
    // edges up. Right pedal: the rudder's trailing edge to the right.
    ease(sf.ailerons[0], c.roll * DEFLECTION.aileron);
    ease(sf.ailerons[1], -c.roll * DEFLECTION.aileron);
    for (const e of sf.elevator) ease(e, -c.pitch * DEFLECTION.elevator);
    ease(sf.rudder, c.yaw * DEFLECTION.rudder);
    // The flaps' own motor runs them (the setting moves at its own pace already).
    for (const f of sf.flaps) f.rotation.x = c.flaps * DEFLECTION.flap;
  }
  if (parts.rotorTilt) {
    // The disc tilts toward the cyclic: forward (pitch < 0) dips the front.
    const t = parts.rotorTilt;
    t.rotation.x += (c.pitch * 0.07 - t.rotation.x) * k;
    t.rotation.z += (-c.roll * 0.07 - t.rotation.z) * k;
  }
}
