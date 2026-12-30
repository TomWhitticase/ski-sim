/**
 * A MakeHuman skier (issue #36): a realistic body in real ski clothes, driven from the
 * code-built `SkierModel`'s pose. The GLBs (`assets/skiers/<body>.glb`, built by
 * `scripts/skiers/build.sh`) hold the head and every garment of the wardrobe on one Mixamo
 * skeleton, each in a near and a light far version (`<name>-lod1`); an outfit shows a few.
 *
 * Retargeting: after `SkierModel.apply` has solved its own joints (pelvis, chest, head, hips,
 * knees, ankles, elbows, wrists, the skis' or boots' frames), each mapped bone is given a
 * rotation in the skier's root frame:
 *   - torso bones: the pelvis's and chest's rotations, shared out up the spine;
 *   - limbs: two-bone IK with the model's own bone lengths from its hip / shoulder to our
 *     ankle / wrist, bending toward our knee / elbow, so the feet land in our boots and the
 *     sleeves end at our gloves;
 *   - feet: the ski (or boot) frame; hands: along the forearm with the thumb up the pole.
 * A bone's rotation is the one taking its rest frame (bone direction + a bend reference) to
 * the target, on top of its rest rotation. The hands and feet were cut off in the build: our
 * gloves (on the code-built forearms) and boots are drawn instead, and our skis, poles,
 * helmet and goggles stay.
 */
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { clone as cloneSkinned } from 'three/addons/utils/SkeletonUtils.js';
import {
  type Bone,
  Group,
  type Material,
  Matrix4,
  type MeshStandardMaterial,
  type Object3D,
  Quaternion,
  type SkinnedMesh,
  Vector3,
} from 'three/webgpu';

import { solveJoint } from './ski-model';

export type HumanKind = 'female' | 'male';

/** The head as measured in the build (glTF model space, metres, model facing +z). */
export interface HeadFit {
  eyes: number[];
  crown: number[];
  halfWidth: number;
  forehead: number[];
  back: number[];
  headBone: number[];
}

export interface HumanAsset {
  scene: Object3D;
  fit: HeadFit;
}

/** The skier's height (m): every body is scaled to it, so its limbs reach our joints. */
const HEIGHT = 1.83;
/** Far version beyond this (m), back to the near one inside `LOD_NEAR`. */
export const LOD_FAR = 60;
const LOD_NEAR = 55;

/** How far a sleeve's cuff (its part on the hand bone) is drawn in round the wrist. */
const CUFF_GATHER = 0.4;

/** Where the camera is (set each frame), for choosing near or far meshes. */
export const humanViewer = new Vector3();

type Loader = (kind: HumanKind) => Promise<HumanAsset>;

const URLS: Record<HumanKind, () => Promise<string>> = {
  female: () => import('../assets/skiers/female.glb?url').then((m) => m.default),
  male: () => import('../assets/skiers/male.glb?url').then((m) => m.default),
};

/** Loads a body's GLB the first time it's asked for (the menu and first load never wait). */
let loader: Loader = async (kind) => {
  const url = await URLS[kind]();
  const gltf = await new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).loadAsync(url);
  return assetFrom(gltf.scene, gltf.scenes[0]?.userData ?? gltf.scene.userData);
};

/** The asset from a loaded scene and its extras (the build's head measurements). */
export function assetFrom(scene: Object3D, extras: Record<string, unknown>): HumanAsset {
  const raw = extras?.skier;
  const info = typeof raw === 'string' ? (JSON.parse(raw) as { fit: HeadFit }) : null;
  if (!info) throw new Error('skier GLB has no head fit');
  return { scene, fit: info.fit };
}

/** Tests load the GLBs from disk. */
export function setHumanLoader(l: Loader): void {
  loader = l;
  cache.clear();
  loaded.clear();
}

const cache = new Map<HumanKind, Promise<HumanAsset>>();
const loaded = new Map<HumanKind, HumanAsset>();

export function loadHuman(kind: HumanKind): Promise<HumanAsset> {
  let p = cache.get(kind);
  if (!p) {
    p = loader(kind).then((a) => {
      loaded.set(kind, a);
      return a;
    });
    p.catch(() => cache.delete(kind)); // try again next time (offline for a moment)
    cache.set(kind, p);
  }
  return p;
}

/** Which skeleton bone plays which part (Mixamo names, prefix stripped, lower case). */
const ROLES = {
  hips: 'hips',
  spine0: 'spine',
  spine1: 'spine1',
  spine2: 'spine2',
  neck: 'neck',
  head: 'head',
  upperLegL: 'leftupleg',
  lowerLegL: 'leftleg',
  footL: 'leftfoot',
  upperLegR: 'rightupleg',
  lowerLegR: 'rightleg',
  footR: 'rightfoot',
  shoulderL: 'leftshoulder',
  shoulderR: 'rightshoulder',
  upperArmL: 'leftarm',
  lowerArmL: 'leftforearm',
  handL: 'lefthand',
  upperArmR: 'rightarm',
  lowerArmR: 'rightforearm',
  handR: 'righthand',
  thumbL: 'lefthandthumb1',
  thumbR: 'righthandthumb1',
} as const;
type Role = keyof typeof ROLES;
const ROLE_OF = new Map<string, Role>(
  (Object.entries(ROLES) as [Role, string][]).map(([r, n]) => [n, r]),
);
const boneKey = (name: string) =>
  name
    .toLowerCase()
    .replace(/^.*[:|]/, '')
    .replace(/^mixamorig_?/, '');

/** Our joints, in the skier's root frame (what `SkierModel.apply` worked out). */
export interface SkierTargets {
  pelvisQ: Quaternion;
  chestQ: Quaternion;
  headQ: Quaternion;
  hips: Vector3[];
  knees: Vector3[];
  ankles: Vector3[];
  /** Foot frames (the ski or boot's rotation). */
  feetQ: Quaternion[];
  shoulders: Vector3[];
  elbows: Vector3[];
  wrists: Vector3[];
  /** Direction each thumb points (up the pole, or along the controller). */
  thumbs: Vector3[];
}

const Y = new Vector3(0, 1, 0);
const FORWARD = new Vector3(0, 0, -1);
const m4 = new Matrix4();
const vA = new Vector3();
const vB = new Vector3();
const vC = new Vector3();
const vD = new Vector3();
const qA = new Quaternion();
const qB = new Quaternion();
const sTmp = new Vector3();

/** Rotation whose x axis is `a` and whose xy plane holds `b`. */
function frame(a: Vector3, b: Vector3, out: Quaternion): Quaternion {
  const x = vC.copy(a).normalize();
  const z = vD.copy(x).cross(b);
  if (z.lengthSq() < 1e-10) z.copy(x).cross(Math.abs(x.y) < 0.9 ? Y : FORWARD);
  z.normalize();
  const y = sTmp.copy(z).cross(x);
  return out.setFromRotationMatrix(m4.makeBasis(x, y, z));
}

interface BoneInfo {
  bone: Bone;
  role?: Role;
  /** Index of the parent bone in `bones` (-1: the armature, fixed). */
  parent: number;
  /** Rest rotation and position in the root frame. */
  restQ: Quaternion;
  restPos: Vector3;
  /** A limb's rest frame (its direction + bend reference). */
  restFrame?: Quaternion;
  /** To the next joint (root-frame metres). */
  length?: number;
  /** This frame's root-frame transform. */
  world: Matrix4;
}

/** A garment or the head: its near and far meshes. */
interface Part {
  near: SkinnedMesh;
  far: SkinnedMesh | null;
}

/** The head's anchors in the root frame relative to the head bone, at rest (see `fitHelmet`). */
export interface HeadAnchors {
  eyes: Vector3;
  crown: Vector3;
  forehead: Vector3;
  halfWidth: number;
}

export class HumanBody {
  readonly root = new Group();
  private readonly bones: BoneInfo[] = [];
  private readonly byRole = new Map<Role, BoneInfo>();
  private readonly parts = new Map<string, Part>();
  /** Eyes, brows and lashes: near only. */
  private readonly face: SkinnedMesh[] = [];
  private armature = new Matrix4();
  private ready = false;
  private far = false;
  private shown = new Set<string>();
  private colours = new Map<string, string>();
  private readonly onReady: () => void;
  /** The head's anchors (root frame, from the head bone, at rest). */
  anchors: HeadAnchors | null = null;
  /** Where the camera looking at it is (world), for the near or far meshes. */
  viewer: Vector3 = humanViewer;
  /** Where the head bone is and how it's turned after the last `update` (root frame). */
  readonly headPos = new Vector3();
  readonly headQ = new Quaternion();

  /** Resolves once the body is built (or failed to load: the code-built one stays). */
  readonly loaded: Promise<void>;

  constructor(
    readonly kind: HumanKind,
    onReady: () => void,
  ) {
    this.onReady = onReady;
    this.root.name = `human-${kind}`;
    this.loaded = loadHuman(kind)
      .then((asset) => {
        if (this.disposed) return;
        this.build(asset);
        this.onReady();
      })
      .catch((e) => console.warn('skier body failed to load', e));
  }

  private disposed = false;

  /** No longer worn: don't build when the load finishes; free the materials. */
  dispose(): void {
    this.disposed = true;
    this.root.traverse((o) => {
      const m = (o as SkinnedMesh).material as Material | undefined;
      m?.dispose();
    });
  }

  get isReady(): boolean {
    return this.ready;
  }

  /** Triangles drawn now (near or far, the meshes shown). */
  get triangles(): number {
    let n = 0;
    this.root.traverseVisible((o) => {
      const m = o as SkinnedMesh;
      if (!m.isMesh) return;
      const g = m.geometry;
      n += (g.index ? g.index.count : g.attributes.position!.count) / 3;
    });
    return n;
  }

  private build({ scene, fit }: HumanAsset): void {
    const model = cloneSkinned(scene);
    const holder = new Group();
    holder.add(model);
    const s = HEIGHT / fit.crown[1]!;
    holder.scale.setScalar(s);
    holder.rotation.y = Math.PI; // glTF faces +z, the skier −z
    this.root.add(holder);
    // The meshes share the cloned bones, but each keeps its own skeleton: the build's
    // quantisation folds each mesh's dequantisation into its inverse bind matrices.
    model.traverse((o) => {
      const mesh = o as SkinnedMesh;
      if (!mesh.isSkinnedMesh) return;
      mesh.castShadow = true;
      mesh.frustumCulled = false; // the rest pose's bounds don't follow the skier
      // Each skier its own materials (colours), sharing the textures.
      const material = (mesh.material as Material).clone() as MeshStandardMaterial;
      mesh.material = material;
      const name = mesh.name.replace(/-lod1$/, '');
      if (name === 'eyes' || name === 'brows' || name === 'lashes') {
        this.face.push(mesh);
        return;
      }
      const part = this.parts.get(name) ?? { near: mesh, far: null };
      if (mesh.name.endsWith('-lod1')) part.far = mesh;
      else part.near = mesh;
      this.parts.set(name, part);
    });
    // Rest pose in the root frame.
    holder.updateMatrix();
    holder.updateMatrixWorld(true);
    const bones: Bone[] = [];
    model.traverse((o) => {
      if ((o as Bone).isBone) bones.push(o as Bone);
    });
    const index = new Map(bones.map((b, i) => [b, i]));
    const first = bones[0]!;
    model.updateMatrixWorld(true);
    // Root frame ← world, and the armature (the root bone's parent) in the root frame: fixed.
    const toRoot = m4.copy(holder.matrixWorld).invert().premultiply(holder.matrix).clone();
    this.armature.multiplyMatrices(toRoot, first.parent!.matrixWorld);
    for (const bone of bones) {
      const m = new Matrix4().multiplyMatrices(toRoot, bone.matrixWorld);
      const restPos = new Vector3();
      const restQ = new Quaternion();
      m.decompose(restPos, restQ, sTmp);
      const role = ROLE_OF.get(boneKey(bone.name));
      const info: BoneInfo = {
        bone,
        role,
        parent: index.get(bone.parent as Bone) ?? -1,
        restQ,
        restPos,
        world: new Matrix4(),
      };
      if (role && !this.byRole.has(role)) this.byRole.set(role, info);
      this.bones.push(info);
    }
    // Limb rest frames: the direction to the next joint, bend reference forward.
    const chain: [Role, Role][] = [
      ['shoulderL', 'upperArmL'],
      ['shoulderR', 'upperArmR'],
      ['upperLegL', 'lowerLegL'],
      ['lowerLegL', 'footL'],
      ['upperLegR', 'lowerLegR'],
      ['lowerLegR', 'footR'],
      ['upperArmL', 'lowerArmL'],
      ['lowerArmL', 'handL'],
      ['upperArmR', 'lowerArmR'],
      ['lowerArmR', 'handR'],
    ];
    for (const [a, b] of chain) {
      const A = this.byRole.get(a);
      const B = this.byRole.get(b);
      if (!A || !B) continue;
      const dir = B.restPos.clone().sub(A.restPos);
      A.length = dir.length();
      A.restFrame = frame(dir, FORWARD, new Quaternion());
    }
    for (const side of ['L', 'R'] as const) {
      const hand = this.byRole.get(`hand${side}`);
      const fore = this.byRole.get(`lowerArm${side}`);
      const thumb = this.byRole.get(`thumb${side}`);
      if (!hand || !fore) continue;
      const dir = hand.restPos.clone().sub(fore.restPos);
      const thumbDir = thumb ? thumb.restPos.clone().sub(hand.restPos) : FORWARD.clone();
      hand.restFrame = frame(dir, thumbDir, new Quaternion());
    }
    // The head's anchors (model space → root frame: scaled, turned to face −z).
    const head = this.byRole.get('head');
    if (head) {
      const toRootV = (p: number[]) => new Vector3(-p[0]!, p[1]!, -p[2]!).multiplyScalar(s);
      const bone = toRootV(fit.headBone);
      this.anchors = {
        eyes: toRootV(fit.eyes).sub(bone),
        crown: toRootV(fit.crown).sub(bone),
        forehead: toRootV(fit.forehead).sub(bone),
        halfWidth: fit.halfWidth * s,
      };
    }
    this.ready = true;
    this.applyOutfit();
  }

  /** Show these garments (names in the GLB), each in its colour. */
  setGarments(shown: string[], colours: Map<string, string>): void {
    this.shown = new Set(shown);
    this.colours = colours;
    if (this.ready) this.applyOutfit();
  }

  private applyOutfit(): void {
    for (const [name, part] of this.parts) {
      const on = name === 'skin' || this.shown.has(name);
      part.near.visible = on && !(this.far && part.far);
      if (part.far) part.far.visible = on && this.far;
      const colour = this.colours.get(name);
      for (const m of [part.near, part.far]) {
        if (m && colour) (m.material as MeshStandardMaterial).color.set(colour);
      }
    }
    for (const m of this.face) m.visible = !this.far;
  }

  /** Far away, the light meshes (with hysteresis); returns whether the far set is shown. */
  private chooseLod(): void {
    const e = this.root.matrixWorld.elements;
    const v = this.viewer;
    const d = Math.hypot(e[12]! - v.x, e[13]! - v.y, e[14]! - v.z);
    const far = this.far ? d > LOD_NEAR : d > LOD_FAR;
    if (far !== this.far) {
      this.far = far;
      this.applyOutfit();
    }
  }

  get isFar(): boolean {
    return this.far;
  }

  /** Pose the skeleton from the skier's joints (all in the root frame). */
  update(t: SkierTargets): void {
    if (!this.ready) return;
    this.chooseLod();
    const bones = this.bones;
    for (const info of bones) {
      const { bone, role } = info;
      const parentWorld = info.parent < 0 ? this.armature : bones[info.parent]!.world;
      if (role) {
        const desired = this.desired(info, role, t, parentWorld);
        if (desired) {
          parentWorld.decompose(vA, qA, sTmp);
          bone.quaternion.copy(qA.invert().multiply(desired));
        }
        if (role === 'hips' && desired) this.placeHips(info, desired, t, parentWorld);
        // The cuffs gathered into our gloves' gauntlets: what of a sleeve is skinned to the
        // (cut-off) hand is drawn in, so a wide one (the shell's) doesn't poke out through them.
        if (role === 'handL' || role === 'handR') bone.scale.setScalar(CUFF_GATHER);
      }
      bone.updateMatrix();
      info.world.multiplyMatrices(parentWorld, bone.matrix);
      if (role === 'head') info.world.decompose(this.headPos, this.headQ, sTmp);
    }
  }

  /** The hip joints' midpoint onto ours. */
  private placeHips(info: BoneInfo, desired: Quaternion, t: SkierTargets, pw: Matrix4): void {
    const L = this.byRole.get('upperLegL');
    const R = this.byRole.get('upperLegR');
    if (!L || !R) return;
    const mid = vA.copy(L.restPos).add(R.restPos).multiplyScalar(0.5).sub(info.restPos);
    const turn = qB.copy(desired).multiply(qA.copy(info.restQ).invert());
    const want = vB
      .copy(t.hips[0]!)
      .add(t.hips[1]!)
      .multiplyScalar(0.5)
      .sub(mid.applyQuaternion(turn));
    info.bone.position.copy(want.applyMatrix4(m4.copy(pw).invert()));
  }

  private readonly out = new Quaternion();

  private desired(info: BoneInfo, role: Role, t: SkierTargets, pw: Matrix4): Quaternion | null {
    const out = this.out;
    const on = (q: Quaternion) => out.copy(q).multiply(info.restQ);
    const spine = (w: number) => qB.copy(t.pelvisQ).slerp(t.chestQ, w);
    switch (role) {
      // Our chest pivots at the pelvis, so the spine follows the chest from the bottom up (the
      // pelvis's own turn and angulation are for the legs).
      case 'hips':
        return on(t.pelvisQ);
      case 'spine0':
        return on(spine(0.8));
      case 'spine1':
      case 'spine2':
        return on(t.chestQ);
      case 'shoulderL':
      case 'shoulderR': {
        // The collarbone swung so the arm starts at our shoulder.
        if (!info.restFrame) return null;
        const from = vA.copy(info.bone.position).applyMatrix4(pw);
        const to = vB.copy(t.shoulders[role === 'shoulderL' ? 0 : 1]!).sub(from);
        const ref = vD.set(0, 0, -1).applyQuaternion(t.chestQ);
        return this.limb(info, to, ref.clone());
      }
      case 'neck':
        return on(qB.copy(t.chestQ).slerp(t.headQ, 0.5));
      case 'head':
        return on(t.headQ);
      case 'upperLegL':
      case 'upperLegR':
      case 'upperArmL':
      case 'upperArmR': {
        const i = role.endsWith('L') ? 0 : 1;
        const arm = role.startsWith('upperArm');
        const lower = this.byRole.get(
          (arm ? (i ? 'lowerArmR' : 'lowerArmL') : i ? 'lowerLegR' : 'lowerLegL') as Role,
        );
        if (!info.restFrame || !lower?.length) return null;
        const from = vA.copy(info.bone.position).applyMatrix4(pw);
        const to = arm ? t.wrists[i]! : t.ankles[i]!;
        const mid = arm ? t.elbows[i]! : t.knees[i]!;
        const hint = vB.copy(from).add(to).multiplyScalar(-0.5).add(mid);
        const joint = solveJoint(from, to, info.length!, lower.length, hint);
        const bendRef = this.bend(from, joint, to, arm);
        return this.limb(info, joint.sub(from), bendRef);
      }
      case 'lowerLegL':
      case 'lowerLegR':
      case 'lowerArmL':
      case 'lowerArmR': {
        const i = role.endsWith('L') ? 0 : 1;
        const arm = role.startsWith('lowerArm');
        if (!info.restFrame) return null;
        const upper = this.bones[info.parent];
        const start = upper
          ? vA
              .copy(upper.bone.position)
              .applyMatrix4(upper.parent < 0 ? this.armature : this.bones[upper.parent]!.world)
          : vA.set(0, 0, 0);
        const from = vB.copy(info.bone.position).applyMatrix4(pw);
        const to = arm ? t.wrists[i]! : t.ankles[i]!;
        const bendRef = this.bend(start, from, to, arm);
        return this.limb(info, from.clone().negate().add(to), bendRef);
      }
      case 'footL':
      case 'footR':
        return on(t.feetQ[role === 'footL' ? 0 : 1]!);
      case 'handL':
      case 'handR': {
        const i = role === 'handL' ? 0 : 1;
        if (!info.restFrame) return null;
        const dir = vA.copy(t.wrists[i]!).sub(t.elbows[i]!);
        frame(dir, t.thumbs[i]!, out);
        return out.multiply(qB.copy(info.restFrame).invert()).multiply(info.restQ);
      }
      default:
        return null;
    }
  }

  /** The way a limb bends, square to it: knees stick out forward, elbows out back. */
  private bend(from: Vector3, joint: Vector3, to: Vector3, arm: boolean): Vector3 {
    const line = vC.copy(to).sub(from).normalize();
    const off = vD.copy(joint).sub(from);
    off.addScaledVector(line, -off.dot(line));
    if (off.lengthSq() < 1e-6) return FORWARD.clone();
    return arm ? off.clone().negate() : off.clone();
  }

  private limb(info: BoneInfo, dir: Vector3, bendRef: Vector3): Quaternion {
    frame(dir, bendRef, this.out);
    return this.out.multiply(qB.copy(info.restFrame!).invert()).multiply(info.restQ);
  }

  /** Bone positions after the last update (root frame), for tests: by role. */
  joint(role: Role, out = new Vector3()): Vector3 {
    const b = this.byRole.get(role);
    return b ? out.setFromMatrixPosition(b.world) : out.set(NaN, NaN, NaN);
  }

  /** The meshes shown now, for tests. */
  visibleMeshes(): SkinnedMesh[] {
    const out: SkinnedMesh[] = [];
    this.root.traverseVisible((o) => {
      if ((o as SkinnedMesh).isSkinnedMesh) out.push(o as SkinnedMesh);
    });
    return out;
  }
}
