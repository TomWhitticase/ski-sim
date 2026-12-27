import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import {
  BoxGeometry,
  BufferAttribute,
  type BufferGeometry as BufferGeometryType,
  BufferGeometry,
  Color,
  CylinderGeometry,
  DoubleSide,
  Euler,
  Group,
  LatheGeometry,
  LineBasicNodeMaterial,
  LineSegments,
  Matrix4,
  Mesh,
  MeshStandardNodeMaterial,
  Quaternion,
  Vector2,
  Vector3,
} from 'three/webgpu';
import { vertexColor } from 'three/tsl';

import { SkierModel } from './ski-model';
import type { Stance } from './ski-stance';
import type { WingLook, WingType } from './wing-types';

/**
 * How any ram-air wing is drawn (the paraglider and the skydiving canopy share it), posed
 * from the flight model's state each frame (`poseWing`), for your own pilot and remote ones:
 *
 * - **Canopy**: one vertex-coloured mesh. Each cell is lofted between its ribs along an
 *   arc (anhedral), with a cambered aerofoil (thickest near the front third), the cell
 *   inlets open under the leading edge, the top pillowing between the ribs and closed end
 *   ribs. The trailing edge droops with each brake (more toward the tips, where the brake
 *   lines go), the nose dips on the bar; stalled it loses its span and folds its tips in;
 *   opening it unfurls from a bundle. Re-shaped on the CPU only when those change.
 * - **Lines**: one `LineSegments`, rebuilt each frame: upper lines from each loaded rib's
 *   A–D rows cascade into middle lines, then main lines to the risers; brake lines from
 *   the trailing edge to the toggles in the pilot's hands; skydiving, the pilot chute's
 *   bridle and the slider's grommets.
 * - **Risers** (four straps each side) and the pilot's gear (the paraglider's harness, the
 *   skydiver's container) are small static meshes.
 * - The pilot hangs at the carabiners, under lines tilted by the pendulum (`hang`), with
 *   the wing at the top banked on its own (it rolls first; the pilot swings out after).
 *
 * Draw calls: canopy, lines, risers, gear (+ the pilot chute and slider on a canopy), and
 * the pilot's own.
 */

/** Where the right hand holds its toggle (pilot's frame) and how far a brake pulls it down. */
export interface Toggles {
  x: number;
  y: number;
  z: number;
  pull: number;
}

/** What `poseWing` needs: the flight model's state, or what a remote player sent. */
export interface WingPose {
  /** Pilot's feet (world), heading (Look convention). */
  position: Vector3;
  heading: number;
  /** The lines from vertical (rad): + wing ahead, + wing to the left. */
  linePitch: number;
  lineRoll: number;
  /** The wing's own bank (rad, + left). */
  bank: number;
  left: number;
  right: number;
  bar: number;
  weightShift: number;
  /**
   * Deployment, 0 … 2: up to 1 from the pull to line stretch (pilot chute, then the bag and
   * the lines paying out), then 1 + inflation (2 is fully flying).
   */
  deploy: number;
  /** Stalled or spinning (0..1): the wing loses its shape. */
  stall: number;
}

/** The skier model's toggle pull for `Stance.lean` (`ski-model.ts`' GRIP_PULL). */
const GRIP_PULL = 0.35;
/** Rows of the aerofoil along the chord, and the inlet left open under the nose (chord). */
const ROWS = 12;
const INLET = 0.06;
/** Spanwise columns per cell (rib, middle, rib). */
const COLUMNS = 3;

export interface WingRig {
  type: WingType;
  root: Group;
  /** At the carabiners, tilted by the lines. */
  hang: Group;
  /** The wing at the top of the lines. */
  wing: Group;
  canopy: Mesh;
  lines: LineSegments;
  /** Weight shift rolls this (about the carabiners). */
  body: Group;
  /** The pilot's centre of mass: freefall turns the body about it. */
  pivot: Group;
  pilot: SkierModel;
  gear: Mesh;
  pilotChute: Mesh | null;
  slider: Mesh | null;
  toggles: Toggles;
  /** Last shape the canopy was built to (left, right, bar, inflation, stall). */
  shape: number[];
}

// ---------------------------------------------------------------- canopy shape

function camber(f: number): number {
  const m = 0.035;
  const p = 0.35;
  return f < p
    ? (m / (p * p)) * (2 * p * f - f * f)
    : (m / (1 - p) ** 2) * (1 - 2 * p + 2 * p * f - f * f);
}

/** Half-thickness at chord fraction f for a section of thickness `t` (NACA, closed tail). */
function halfThickness(f: number, t: number): number {
  return (
    5 * t * (0.2969 * Math.sqrt(f) - 0.126 * f - 0.3516 * f * f + 0.2843 * f ** 3 - 0.1036 * f ** 4)
  );
}

const smoothstep = (a: number, b: number, x: number) => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

export interface CanopyShape {
  left: number;
  right: number;
  bar: number;
  inflation: number;
  stall: number;
}

/**
 * A point on the canopy in the wing's frame (x span, y up, z back; LE toward -z):
 * spanwise s ∈ [-1, 1] (left tip -1), chord fraction f, `surface` +1 top, -1 bottom, 0 the
 * camber line; `u` 0..1 across the cell (pillowing).
 */
export function canopyPoint(
  look: WingLook,
  shape: CanopyShape,
  s: number,
  f: number,
  surface: number,
  u: number,
  out = new Vector3(),
): Vector3 {
  const open = shape.inflation;
  // Unfurling: a bundle (narrow, short, the arc closed up) filling out to the full wing.
  const span = look.span * (0.12 + 0.88 * open) * (1 - 0.18 * shape.stall);
  const arc = Math.min(1.45, look.arc * (1 + 0.6 * (1 - open)) * (1 + 0.45 * shape.stall));
  const chordScale = 0.35 + 0.65 * open;
  const radius = span / 2 / Math.sin(arc);
  const theta = s * arc;
  const chord = look.chord * chordScale * (1 - look.taper * s * s);
  const t = look.thickness * (0.6 + 0.4 * open);
  let y = camber(f) * chord;
  if (surface !== 0) {
    const half = halfThickness(f, t) * chord;
    // The top pillows between the ribs, the bottom a little.
    const pillow = Math.sin(Math.PI * u) * (surface > 0 ? 0.22 : 0.12) * half;
    y += surface > 0 ? half + pillow : -0.55 * half - pillow;
  }
  // Brakes: the trailing edge droops, more toward the tips (where the brake lines pull).
  const a = Math.abs(s);
  const brake =
    (s < 0 ? shape.left : shape.right) * smoothstep(0.08, 0.75, a) +
    0.12 * 0.5 * (shape.left + shape.right) * (1 - smoothstep(0, 0.4, a));
  const hinge = 0.55;
  if (f > hinge) y -= ((f - hinge) ** 2 / (1 - hinge)) * chord * look.brakeFlap * brake;
  // The bar: the nose is pulled down and the profile flattens.
  if (f < 0.3) y -= (0.3 - f) * chord * 0.08 * shape.bar;
  const z = -0.3 * chord + look.sweep * look.chord * s * s + f * chord;
  return out.set(radius * Math.sin(theta), y * Math.cos(theta) - radius * (1 - Math.cos(theta)), z);
}

function cellColour(look: WingLook, cells: number, c: number): [number, number, number] {
  const n = look.colours.length;
  // Symmetric about the middle.
  const fromMiddle = Math.abs(c - (cells - 1) / 2);
  return look.colours[Math.floor(fromMiddle / look.band) % n]!;
}

interface CanopyVertex {
  s: number;
  f: number;
  surface: number;
  u: number;
}

function buildCanopy(type: WingType): { mesh: Mesh; verts: CanopyVertex[] } {
  const look = type.look;
  const cells = type.cells;
  const verts: CanopyVertex[] = [];
  const colours: number[] = [];
  const index: number[] = [];
  const rowF = (r: number) => (1 - Math.cos((Math.PI * r) / ROWS)) / 2;
  const push = (v: CanopyVertex, colour: [number, number, number], shade: number) => {
    verts.push(v);
    colours.push(colour[0] * shade, colour[1] * shade, colour[2] * shade);
    return verts.length - 1;
  };
  for (let c = 0; c < cells; c++) {
    const colour = cellColour(look, cells, c);
    const s0 = -1 + (2 * c) / cells;
    const s1 = -1 + (2 * (c + 1)) / cells;
    for (const surface of [1, -1]) {
      const start = verts.length;
      const firstRow = surface > 0 ? 0 : 1; // the inlet: no underside right at the nose
      for (let r = firstRow; r <= ROWS; r++) {
        const f = surface > 0 ? rowF(r) : Math.max(INLET, rowF(r));
        for (let k = 0; k < COLUMNS; k++) {
          const u = k / (COLUMNS - 1);
          push({ s: s0 + (s1 - s0) * u, f, surface, u }, colour, surface > 0 ? 1 : 0.72);
        }
      }
      const rows = ROWS - firstRow;
      for (let r = 0; r < rows; r++) {
        for (let k = 0; k < COLUMNS - 1; k++) {
          const a = start + r * COLUMNS + k;
          const b = a + COLUMNS;
          if (surface > 0) index.push(a, a + 1, b, a + 1, b + 1, b);
          else index.push(a, b, a + 1, a + 1, b, b + 1);
        }
      }
    }
  }
  // End ribs close the tips (the profile between top and bottom).
  for (const s of [-1, 1]) {
    const colour = cellColour(look, cells, s < 0 ? 0 : cells - 1);
    const start = verts.length;
    for (let r = 1; r <= ROWS; r++) {
      const f = Math.max(INLET, rowF(r));
      push({ s, f, surface: 1, u: s < 0 ? 0 : 1 }, colour, 0.85);
      push({ s, f, surface: -1, u: s < 0 ? 0 : 1 }, colour, 0.85);
    }
    for (let r = 0; r < ROWS - 1; r++) {
      const a = start + r * 2;
      if (s < 0) index.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
      else index.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
    }
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(new Float32Array(verts.length * 3), 3));
  geometry.setAttribute('color', new BufferAttribute(new Float32Array(colours), 3));
  geometry.setIndex(index);
  const material = new MeshStandardNodeMaterial({
    vertexColors: true,
    roughness: 0.62,
    side: DoubleSide,
  });
  // Ripstop lets the daylight through: seen from under the wing, the cells glow a little.
  material.emissiveNode = vertexColor().mul(0.18);
  const mesh = new Mesh(geometry, material);
  mesh.name = 'canopy';
  mesh.castShadow = true;
  mesh.frustumCulled = false;
  return { mesh, verts };
}

const P = new Vector3();
function shapeCanopy(rig: WingRig, verts: CanopyVertex[], shape: CanopyShape): void {
  const geometry = rig.canopy.geometry;
  const position = geometry.getAttribute('position') as BufferAttribute;
  const array = position.array as Float32Array;
  const look = rig.type.look;
  for (let i = 0; i < verts.length; i++) {
    const v = verts[i]!;
    canopyPoint(look, shape, v.s, v.f, v.surface, v.u, P);
    array[i * 3] = P.x;
    array[i * 3 + 1] = P.y;
    array[i * 3 + 2] = P.z;
  }
  position.needsUpdate = true;
  geometry.computeVertexNormals();
  geometry.computeBoundingSphere();
  geometry.computeBoundingBox();
}

// ---------------------------------------------------------------- gear

function coloured(geometry: BufferGeometryType, colour: number): BufferGeometryType {
  const g = geometry.index ? geometry.toNonIndexed() : geometry;
  const c = new Color(colour);
  const n = g.getAttribute('position').count;
  const data = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) data.set([c.r, c.g, c.b], i * 3);
  g.setAttribute('color', new BufferAttribute(data, 3));
  g.deleteAttribute('uv');
  return g;
}

function box(
  w: number,
  h: number,
  d: number,
  x: number,
  y: number,
  z: number,
  colour: number,
  rx = 0,
) {
  const g = new BoxGeometry(w, h, d);
  if (rx) g.rotateX(rx);
  g.translate(x, y, z);
  return coloured(g, colour);
}

/** Paraglider harness: seat plate, back protector, side panels, reserve, carabiners, speed bar. */
function harnessGeometry(look: WingLook): BufferGeometryType {
  const dark = 0x22262b;
  const accent = 0xc8372d;
  const metal = 0x9aa1a8;
  const hip = 0.62;
  const parts = [
    box(0.4, 0.05, 0.44, 0, hip - 0.13, 0.04, dark), // seat plate
    box(0.42, 0.62, 0.13, 0, hip + 0.16, 0.24, dark, -0.18), // back protector
    box(0.34, 0.12, 0.05, 0, hip + 0.34, 0.31, accent, -0.18), // its top band
    box(0.05, 0.3, 0.42, -0.22, hip + 0.02, 0.06, dark), // side panels
    box(0.05, 0.3, 0.42, 0.22, hip + 0.02, 0.06, dark),
    box(0.3, 0.1, 0.3, 0, hip - 0.2, 0.0, accent), // reserve under the seat
    box(0.04, 0.09, 0.025, -0.2, look.hang, 0.02, metal), // carabiners
    box(0.04, 0.09, 0.025, 0.2, look.hang, 0.02, metal),
    box(0.03, 0.35, 0.03, -0.21, (look.hang + hip) / 2, 0.06, dark), // shoulder straps to them
    box(0.03, 0.35, 0.03, 0.21, (look.hang + hip) / 2, 0.06, dark),
  ];
  // Speed bar under the feet, on its cords.
  const bar = new CylinderGeometry(0.012, 0.012, 0.42, 6);
  bar.rotateZ(Math.PI / 2);
  bar.translate(0, 0.22, -0.42);
  parts.push(coloured(bar, metal));
  return mergeGeometries(parts)!;
}

/** Skydiving container: main tray, reserve on top, three-ring risers' covers, leg straps. */
function containerGeometry(): BufferGeometryType {
  const black = 0x1a1c20;
  const trim = 0x2f6f9f;
  const parts = [
    box(0.38, 0.58, 0.17, 0, 1.18, 0.19, black), // the container on the back
    box(0.36, 0.16, 0.16, 0, 1.42, 0.2, trim), // reserve tray (top)
    box(0.07, 0.24, 0.05, -0.15, 1.42, 0.08, black), // riser covers over the shoulders
    box(0.07, 0.24, 0.05, 0.15, 1.42, 0.08, black),
    box(0.06, 0.05, 0.12, -0.14, 0.86, 0.02, black), // leg strap junctions
    box(0.06, 0.05, 0.12, 0.14, 0.86, 0.02, black),
    box(0.06, 0.06, 0.06, 0, 0.92, 0.26, trim), // the pilot chute's pouch (BOC)
  ];
  return mergeGeometries(parts)!;
}

/** Risers: four straps a side from the carabiners up to where the lines start. */
function risersGeometry(type: WingType): BufferGeometryType {
  const parts: BufferGeometryType[] = [];
  for (const side of [-1, 1]) {
    for (let row = 0; row < 4; row++) {
      const end = riserPoint(type, side, row);
      const from = new Vector3(side * 0.2, 0, 0.02);
      const len = from.distanceTo(end);
      const g = new BoxGeometry(0.025, len, 0.006);
      g.translate(0, len / 2, 0);
      const q = new Quaternion().setFromUnitVectors(
        new Vector3(0, 1, 0),
        end.clone().sub(from).normalize(),
      );
      g.applyQuaternion(q);
      g.translate(from.x, from.y, from.z);
      parts.push(coloured(g, row === 0 ? 0xd23b2c : 0x2a2d33));
    }
  }
  return mergeGeometries(parts)!;
}

const riserTop = (type: WingType) => (type.kind === 'paraglider' ? 0.48 : 0.55);
/** The top of riser `row` (A..D) on `side`, in the hang frame. */
function riserPoint(type: WingType, side: number, row: number, out = new Vector3()): Vector3 {
  return out.set(side * (0.2 + 0.015 * row), riserTop(type), -0.06 + 0.04 * row);
}

// ---------------------------------------------------------------- rig

export function createWingRig(type: WingType, pilot = new SkierModel()): WingRig {
  const look = type.look;
  const root = new Group();
  root.name = type.kind === 'paraglider' ? 'glider' : 'skydiver';
  const hang = new Group();
  hang.position.y = look.hang;
  const wing = new Group();
  wing.name = 'wing';
  const { mesh: canopy, verts } = buildCanopy(type);
  wing.add(canopy);
  const lineCount = lineSegments(type);
  const lineGeometry = new BufferGeometry();
  lineGeometry.setAttribute('position', new BufferAttribute(new Float32Array(lineCount * 6), 3));
  const lines = new LineSegments(lineGeometry, new LineBasicNodeMaterial({ color: 0x3a3d42 }));
  lines.frustumCulled = false;
  lines.name = 'lines';
  const gearMaterial = new MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.85 });
  const risers = new Mesh(risersGeometry(type), gearMaterial);
  risers.name = 'risers';
  const body = new Group();
  const pivot = new Group();
  const com = type.kind === 'paraglider' ? 0.7 : 1.0;
  pivot.position.y = com - look.hang;
  const offset = new Group();
  offset.position.y = -com;
  const gear = new Mesh(
    type.kind === 'paraglider' ? harnessGeometry(look) : containerGeometry(),
    gearMaterial,
  );
  gear.name = type.kind === 'paraglider' ? 'harness' : 'container';
  gear.castShadow = true;
  offset.add(pilot.root, gear);
  pivot.add(offset);
  body.add(pivot);
  hang.add(body, wing, lines, risers);
  root.add(hang);

  let pilotChute: Mesh | null = null;
  let slider: Mesh | null = null;
  if (type.kind === 'canopy') {
    // Pilot chute: a shallow dome ~0.9 m across (its mesh top) on a bridle; slider: a square.
    const dome: Vector2[] = [];
    for (let i = 0; i <= 6; i++) {
      const a = (i / 6) * (Math.PI / 2);
      dome.push(new Vector2(0.45 * Math.sin(a) + 0.001, 0.3 * Math.cos(a)));
    }
    pilotChute = new Mesh(
      new LatheGeometry(dome, 10),
      new MeshStandardNodeMaterial({ color: 0x1b1d22, roughness: 0.7, side: DoubleSide }),
    );
    pilotChute.name = 'pilot-chute';
    const sliderGeometry = new BoxGeometry(0.7, 0.01, 0.7);
    slider = new Mesh(
      sliderGeometry,
      new MeshStandardNodeMaterial({ color: 0x8b1d22, roughness: 0.7 }),
    );
    slider.name = 'slider';
    hang.add(pilotChute, slider);
  }

  const toggles: Toggles =
    type.kind === 'paraglider'
      ? { x: 0.32, y: 1.3, z: -0.1, pull: 0.4 }
      : { x: 0.3, y: 2.0, z: -0.05, pull: 0.95 };
  const rig: WingRig = {
    type,
    root,
    hang,
    wing,
    canopy,
    lines,
    body,
    pivot,
    pilot,
    gear,
    pilotChute,
    slider,
    toggles,
    shape: [],
  };
  (rig as WingRig & { verts: CanopyVertex[] }).verts = verts;
  shapeCanopy(rig, verts, { left: 0, right: 0, bar: 0, inflation: 1, stall: 0 });
  rig.shape = [0, 0, 0, 1, 0];
  return rig;
}

/** Line ribs (span positions that carry lines). */
function lineRibs(type: WingType): number[] {
  const ribs: number[] = [];
  const step = type.look.lineRibs;
  for (let c = 0; c <= type.cells; c += step) {
    const s = -1 + (2 * c) / type.cells;
    ribs.push(Math.max(-0.97, Math.min(0.97, s)));
  }
  return ribs;
}

function lineSegments(type: WingType): number {
  const ribs = lineRibs(type).length;
  const rows = type.look.rows.length;
  const groups = Math.ceil(ribs / 2) + 1;
  // Upper lines to the nodes, nodes to the risers, brake lines (two stages), bridle, slider.
  return ribs * rows + groups * rows * 2 + ribs * 2 + 2 + 8;
}

const E = new Euler();
const M = new Matrix4();
const A = new Vector3();
const B = new Vector3();
const C = new Vector3();
const HAND = new Vector3();

/**
 * Pose the rig: the root at the feet facing `heading`, the lines tilted by the pendulum,
 * the wing banked at their top (shaped by the brakes, bar and inflation), the pilot hanging
 * at the carabiners (weight shift rolling them), and the lines strung between. `bodyTurn`
 * (skydiving) turns the body about its centre of mass as well.
 */
export function poseWing(
  rig: WingRig,
  pose: WingPose,
  stance: Stance | null,
  bodyTurn?: Quaternion,
): void {
  const type = rig.type;
  const look = type.look;
  rig.root.position.copy(pose.position);
  rig.root.rotation.set(0, pose.heading, 0);
  // Pitch about x (+ wing ahead = toward -z), roll about z (+ wing to the left).
  rig.hang.quaternion.setFromEuler(E.set(-pose.linePitch, 0, pose.lineRoll, 'ZXY'));
  rig.body.rotation.set(0, 0, -0.14 * pose.weightShift);
  if (bodyTurn) rig.pivot.quaternion.copy(bodyTurn);
  else rig.pivot.quaternion.identity();

  const deploy = Math.max(0, Math.min(2, pose.deploy));
  const inflation = Math.max(0, deploy - 1);
  const linesOut = Math.min(1, deploy); // the bag rising, the lines paying out
  const pc = type.opening.pilotChute / Math.max(0.05, type.opening.lineStretch);
  const out = smoothstep(pc, 1, linesOut);
  const visible = deploy > 0.02;
  rig.wing.visible = rig.lines.visible = visible && out > 0.01;
  // Brakes and bar pitch the whole wing a little (up on the brakes, nose down on the bar).
  const brakes = 0.5 * (pose.left + pose.right);
  const pitch = 0.08 * brakes * inflation - look.barPitch * pose.bar - 0.5 * pose.stall;
  rig.wing.position.set(0, (type.lineLength + 0.15) * out, 0);
  rig.wing.rotation.set(pitch, 0, pose.bank - pose.lineRoll);

  // Re-shape the canopy if anything it shows has moved.
  const shape = [pose.left, pose.right, pose.bar, inflation, pose.stall];
  if (shape.some((v, i) => Math.abs(v - (rig.shape[i] ?? -1)) > 0.006)) {
    rig.shape = shape;
    shapeCanopy(rig, (rig as WingRig & { verts: CanopyVertex[] }).verts, {
      left: pose.left,
      right: pose.right,
      bar: pose.bar,
      inflation,
      stall: pose.stall,
    });
  }

  // Lines (hang frame): wing points through the wing group's transform.
  rig.wing.updateMatrix();
  rig.body.updateMatrix();
  rig.pivot.updateMatrix();
  M.copy(rig.wing.matrix);
  const positions = rig.lines.geometry.getAttribute('position') as BufferAttribute;
  const array = positions.array as Float32Array;
  let n = 0;
  const seg = (a: Vector3, b: Vector3) => {
    array.set([a.x, a.y, a.z, b.x, b.y, b.z], n * 6);
    n++;
  };
  const canopyShape = {
    left: pose.left,
    right: pose.right,
    bar: pose.bar,
    inflation,
    stall: pose.stall,
  };
  const attach = (s: number, f: number, o: Vector3) =>
    canopyPoint(look, canopyShape, s, f, -1, 0.5, o).applyMatrix4(M);
  const ribs = lineRibs(type);
  const rows = look.rows;
  // Slider: from the canopy down to the riser tops as it inflates.
  const sliderAt = (1 - smoothstep(0, 1, inflation)) * 0.92 + 0.04;
  for (let row = 0; row < rows.length; row++) {
    const f = rows[row]!;
    // Group ribs in pairs either side of the middle into a cascade node.
    const groups = new Map<number, Vector3[]>();
    for (const s of ribs) {
      const p = attach(s, f, new Vector3());
      const key = Math.sign(s || 1) * Math.floor(Math.abs(s) * (ribs.length / 4) + 1e-6);
      const list = groups.get(key) ?? [];
      list.push(p);
      groups.set(key, list);
    }
    for (const [key, points] of groups) {
      const side = key < 0 || (key === 0 && points[0]!.x < 0) ? -1 : 1;
      const riser = riserPoint(type, side, row, B);
      // The node: a third of the way down from the wing.
      A.set(0, 0, 0);
      for (const p of points) A.add(p);
      A.divideScalar(points.length);
      const node = C.copy(A).lerp(riser, 0.38);
      for (const p of points) seg(p, node);
      if (type.kind === 'canopy') {
        // Through the slider's grommet.
        const grommet = A.copy(node).lerp(riser, 1 - (1 - sliderAt) * 0.9);
        seg(node, grommet);
        seg(grommet, riser);
      } else {
        seg(node, riser);
      }
    }
  }
  // Brake lines: the trailing edge's outer two-thirds a side to a node, then to the hand.
  for (const side of [-1, 1]) {
    const hand = handPoint(rig, stance, side, HAND);
    const tail = ribs.filter((s) => s * side > 0.25);
    A.set(0, 0, 0);
    const tePoints = tail.map((s) => attach(s, 1, new Vector3()));
    for (const p of tePoints) A.add(p);
    if (tePoints.length) A.divideScalar(tePoints.length);
    const node = C.copy(A).lerp(hand, 0.45);
    for (const p of tePoints) seg(p, node);
    seg(node, hand);
  }
  // Skydiving: the pilot chute, on its bridle, above the canopy (or the bag).
  if (rig.pilotChute && rig.slider) {
    const top = attach(0, 0.4, A).add(B.set(0, 0.25, 0));
    const pcOut = smoothstep(0, pc, linesOut);
    rig.pilotChute.visible = visible;
    const chuteAt = B.copy(top).add(C.set(0, 2.6 * pcOut + 0.3, 0.8 * pcOut));
    if (out <= 0.01) {
      // Just pulled: from the container on the back, out into the airflow.
      chuteAt.set(0, rig.pivot.position.y + 0.3 + 2.4 * pcOut, 0.4 + 1.2 * pcOut);
    }
    rig.pilotChute.position.copy(chuteAt);
    rig.pilotChute.scale.setScalar(0.4 + 0.6 * pcOut);
    seg(out <= 0.01 ? C.set(0, rig.pivot.position.y + 0.25, 0.25) : top, chuteAt);
    rig.slider.visible = visible && out > 0.5;
    const r0 = riserPoint(type, -1, 1, A);
    const r1 = riserPoint(type, 1, 1, C);
    const mid = r0.add(r1).multiplyScalar(0.5);
    const canopyMid = attach(0, 0.4, B);
    rig.slider.position.copy(mid).lerp(canopyMid, 1 - (1 - sliderAt) * 0.9);
    rig.slider.quaternion.copy(rig.wing.quaternion);
    rig.slider.scale.setScalar(0.6 + 0.8 * (1 - inflation));
  }
  // Unused segments collapse to a point.
  array.fill(0, n * 6);
  positions.needsUpdate = true;
  rig.lines.geometry.setDrawRange(0, n * 2);
}

/** Where a hand is (hang frame): on its toggle, pulled down by the brake (stance grip). */
function handPoint(rig: WingRig, stance: Stance | null, side: number, out: Vector3): Vector3 {
  const t = rig.toggles;
  const grip = stance?.grip;
  if (grip) {
    const pull = Math.max(0, -side * (stance?.lean ?? 0)) * GRIP_PULL;
    out.set(side * grip.x, grip.y - pull, grip.z);
  } else out.set(side * t.x, t.y, t.z);
  // Pilot frame → hang frame.
  const offset = rig.pivot.children[0]!;
  offset.updateMatrix();
  out.applyMatrix4(offset.matrix).applyMatrix4(rig.pivot.matrix).applyMatrix4(rig.body.matrix);
  return out;
}

/** The stance's grip and lean for these brakes (the hands on the toggles). */
export function toggleGrip(
  toggles: Toggles,
  left: number,
  right: number,
): { grip: { x: number; y: number; z: number }; lean: number } {
  const low = Math.min(left, right);
  return {
    grip: { x: toggles.x, y: toggles.y - toggles.pull * low, z: toggles.z },
    lean: ((left - right) * toggles.pull) / GRIP_PULL,
  };
}

/** The pilot's eye in the world (first person): `eye` in the pilot's frame. */
export function pilotEye(rig: WingRig, eye: Vector3, out: Vector3): Vector3 {
  rig.root.updateMatrixWorld(true);
  const offset = rig.pivot.children[0]!;
  return out.copy(eye).applyMatrix4(offset.matrixWorld);
}
