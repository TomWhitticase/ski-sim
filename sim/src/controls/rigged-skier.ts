/**
 * EXPERIMENT (issue #36, not for merge): drive a premade, artist-made rigged human (a GLB with a
 * skinned mesh) from the code-built `SkierModel`'s pose, behind `?skier=<name>`.
 *
 * Retargeting: after `SkierModel.apply` has solved its own joints (pelvis, chest, head, hips,
 * knees, ankles, shoulders, elbows, wrists, the skis' or boots' frames), each mapped bone of the
 * loaded skeleton is given a world rotation in the skier's root frame:
 *   - torso bones: the chest's rotation, shared out up the spine from the pelvis;
 *   - limbs: two-bone IK with the model's own bone lengths from the model's hip / shoulder to
 *     our ankle / wrist, bending toward our knee / elbow, so feet land in our boots and hands on
 *     our pole grips whatever the model's proportions;
 *   - feet: the ski (or boot) frame; hands: along the forearm with the thumb up the pole.
 * A bone's rotation is "the rotation that takes its rest frame (bone direction + a bend
 * reference) to the target frame", applied on top of its rest world rotation, so any rest pose
 * (T, A) and any bone axis convention works. Our skis, boots, poles, gloves and helmet stay.
 */
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { clone as cloneSkinned } from 'three/addons/utils/SkeletonUtils.js';
import { dot, length, mix, normalize, smoothstep, texture, uniform, vec3, vec4 } from 'three/tsl';
import {
  Bone,
  Box3,
  Color,
  Group,
  Matrix4,
  MeshStandardMaterial,
  MeshStandardNodeMaterial,
  type Object3D,
  Quaternion,
  SkinnedMesh,
  Vector3,
} from 'three/webgpu';

import { solveJoint } from './ski-model';

/** Which skeleton bone plays which part. */
type Role =
  | 'hips'
  | 'spine0'
  | 'spine1'
  | 'spine2'
  | 'neck'
  | 'head'
  | 'upperLegL'
  | 'lowerLegL'
  | 'footL'
  | 'upperLegR'
  | 'lowerLegR'
  | 'footR'
  | 'upperArmL'
  | 'lowerArmL'
  | 'handL'
  | 'upperArmR'
  | 'lowerArmR'
  | 'handR'
  | 'thumbL'
  | 'thumbR';

/** Bone-name patterns (lower-cased, after stripping "mixamorig:" style prefixes). */
const ALIASES: Record<Role, RegExp> = {
  hips: /^(hips|pelvis|bip01_pelvis|bip01 pelvis|root_pelvis|j_bip_c_hips)$/,
  spine0: /^(spine|spine_01|spine01|bip01 spine|bip01_spine|j_bip_c_spine)$/,
  spine1: /^(spine1|spine_02|spine02|chest|bip01 spine1|bip01_spine1|j_bip_c_chest)$/,
  spine2:
    /^(spine2|spine_03|spine03|upperchest|upper_chest|bip01 spine2|bip01_spine2|j_bip_c_upperchest)$/,
  neck: /^(neck|neck_01|neck01|bip01 neck|bip01_neck|j_bip_c_neck)$/,
  head: /^(head|bip01 head|bip01_head|j_bip_c_head)$/,
  upperLegL:
    /^(leftupleg|thigh_l|l_thigh|bip01 l thigh|bip01_l_thigh|upperleg_l|leftupperleg|j_bip_l_upperleg|upperleg\.l|thigh\.l)$/,
  lowerLegL:
    /^(leftleg|calf_l|l_calf|bip01 l calf|bip01_l_calf|lowerleg_l|leftlowerleg|j_bip_l_lowerleg|lowerleg\.l|shin\.l)$/,
  footL: /^(leftfoot|foot_l|l_foot|bip01 l foot|bip01_l_foot|j_bip_l_foot|foot\.l)$/,
  upperLegR:
    /^(rightupleg|thigh_r|r_thigh|bip01 r thigh|bip01_r_thigh|upperleg_r|rightupperleg|j_bip_r_upperleg|upperleg\.r|thigh\.r)$/,
  lowerLegR:
    /^(rightleg|calf_r|r_calf|bip01 r calf|bip01_r_calf|lowerleg_r|rightlowerleg|j_bip_r_lowerleg|lowerleg\.r|shin\.r)$/,
  footR: /^(rightfoot|foot_r|r_foot|bip01 r foot|bip01_r_foot|j_bip_r_foot|foot\.r)$/,
  upperArmL:
    /^(leftarm|upperarm_l|l_upperarm|bip01 l upperarm|bip01_l_upperarm|leftupperarm|j_bip_l_upperarm|upper_arm\.l|upperarm\.l)$/,
  lowerArmL:
    /^(leftforearm|lowerarm_l|l_forearm|bip01 l forearm|bip01_l_forearm|leftlowerarm|j_bip_l_lowerarm|forearm\.l|lowerarm\.l)$/,
  handL: /^(lefthand|hand_l|l_hand|bip01 l hand|bip01_l_hand|j_bip_l_hand|hand\.l)$/,
  upperArmR:
    /^(rightarm|upperarm_r|r_upperarm|bip01 r upperarm|bip01_r_upperarm|rightupperarm|j_bip_r_upperarm|upper_arm\.r|upperarm\.r)$/,
  lowerArmR:
    /^(rightforearm|lowerarm_r|r_forearm|bip01 r forearm|bip01_r_forearm|rightlowerarm|j_bip_r_lowerarm|forearm\.r|lowerarm\.r)$/,
  handR: /^(righthand|hand_r|r_hand|bip01 r hand|bip01_r_hand|j_bip_r_hand|hand\.r)$/,
  thumbL:
    /^(lefthandthumb1|thumb_01_l|bip01 l finger0|bip01_l_finger0|j_bip_l_thumb1|thumb_01\.l|thumb\.01\.l|leftthumbproximal)$/,
  thumbR:
    /^(righthandthumb1|thumb_01_r|bip01 r finger0|bip01_r_finger0|j_bip_r_thumb1|thumb_01\.r|thumb\.01\.r|rightthumbproximal)$/,
};

const norm = (name: string) =>
  name
    .toLowerCase()
    .replace(/^.*[:|]/, '')
    .replace(/^mixamorig_?/, '')
    .trim();

export interface SkierTargets {
  pelvis: Vector3;
  /** Pelvis rotation (root frame; identity = upright facing −z). */
  pelvisQ: Quaternion;
  chestQ: Quaternion;
  headQ: Quaternion;
  hips: [Vector3, Vector3];
  knees: [Vector3, Vector3];
  ankles: [Vector3, Vector3];
  /** Foot frames (the ski or boot's rotation). */
  feetQ: [Quaternion, Quaternion];
  elbows: [Vector3, Vector3];
  wrists: [Vector3, Vector3];
  /** Direction the thumb points (up the pole, or along the controller). */
  thumbs: [Vector3, Vector3];
}

/** What a model needs beyond its file. */
export interface RigSpec {
  url: string;
  /** Model's own height (m) we scale to. */
  height?: number;
  /** Extra yaw (rad) if the model doesn't face +z. */
  yaw?: number;
  /** Material (name regex) holding the jacket, recoloured where its texture is near `jacketRef`. */
  jacket?: RegExp;
  /** The jacket's colour in the texture (sRGB hex). */
  jacketRef?: number;
  /** How close in hue a texel must be to count as jacket (cosine of the chroma angle). */
  jacketMatch?: number;
  /** How saturated a texel must be to count as jacket (linear chroma length; default 0.005). */
  jacketChroma?: number;
  /** Material names to hide (hair poking through a helmet, glasses...). */
  hide?: RegExp;
  /** Shrink the model's hands into our gloves (they're bare). */
  shrinkHands?: number;
  /** Shrink feet into our boots. */
  shrinkFeet?: number;
  /** Head top above the head bone in model metres after scaling (for the helmet). */
  helmetLift?: number;
  /** The model wears its own helmet and goggles: hide ours. */
  ownHelmet?: boolean;
  /** The model's hands are cut off: show our forearms' gloves (and sleeve ends). */
  ourGloves?: boolean;
  /** Helmet size against ours (a real head is bigger than the code-built one). */
  helmetScale?: number;
}

export const RIGS: Record<string, RigSpec> = {
  // Mixamo X Bot from the three.js examples: a retargeting test only (Mixamo terms, see report).
  xbot: { url: '/dev-models/xbot.glb', shrinkHands: 0.6 },
  // Microsoft Rocketbox (MIT): Male_Adult_10 (red track jacket), Female_Adult_04 (leather jacket).
  'rb-male': {
    url: '/dev-models/rb-male-adult-10.glb',
    shrinkHands: 0.7,
    shrinkFeet: 0.8,
    jacket: /body/,
    jacketRef: 0x752421,
  },
  'rb-female': {
    url: '/dev-models/rb-female-adult-04.glb',
    shrinkHands: 0.7,
    shrinkFeet: 0.8,
    jacket: /body/,
    jacketRef: 0x3d2b20,
  },
  // MakeHuman (MPFB2, CC0 body) in Elvaerwyn's rescue jacket and trousers (CC-BY), dyed; hands
  // and feet cut off for our gloves and boots (sim/scripts/mpfb-skier.py).
  'mpfb-m': { url: '/dev-models/mpfb-m.glb', jacket: /jacket/, jacketRef: 0xb0262b, ourGloves: true, helmetLift: 0.075, helmetScale: 1.3 },
  'mpfb-f': { url: '/dev-models/mpfb-f.glb', jacket: /jacket/, jacketRef: 0xb0262b, ourGloves: true, helmetLift: 0.075, helmetScale: 1.3 },
  // The same body in Elvaerwyn's quilted puffer jacket and padded ski trousers (CC-BY).
  'mpfb-puffer-f': {
    url: '/dev-models/mpfb-puffer-f.glb',
    jacket: /jacket/,
    jacketRef: 0xb0262b,
    ourGloves: true,
    helmetLift: 0.075,
    helmetScale: 1.3,
  },
  'mpfb-puffer-m': {
    url: '/dev-models/mpfb-puffer-m.glb',
    jacket: /jacket/,
    jacketRef: 0xb0262b,
    ourGloves: true,
    helmetLift: 0.075,
    helmetScale: 1.3,
  },
  // mint.gg's "Skier Character" (CC0, text-to-3D, static): skis, poles and boots cut off and
  // skinned from a posed MakeHuman by sim/scripts/mint-rig.py. Its own helmet, goggles, gloves.
  mint: { url: '/dev-models/mint-skier.glb', jacket: /./, jacketRef: 0x1f9fcb, jacketChroma: 0.12, ownHelmet: true },
};

interface Loaded {
  scene: Object3D;
  height: number;
}
const cache = new Map<string, Promise<Loaded>>();

function load(spec: RigSpec): Promise<Loaded> {
  let p = cache.get(spec.url);
  if (!p) {
    p = new GLTFLoader().loadAsync(spec.url).then((gltf) => {
      const scene = gltf.scene;
      scene.updateMatrixWorld(true);
      const box = new Box3().setFromObject(scene, true);
      return { scene, height: box.max.y - box.min.y };
    });
    cache.set(spec.url, p);
  }
  return p;
}

const Y = new Vector3(0, 1, 0);
const FORWARD = new Vector3(0, 0, -1);
const m4 = new Matrix4();
const qTmp = new Quaternion();
const qTmp2 = new Quaternion();
const vTmp = new Vector3();
const sTmp = new Vector3();

/** Rotation whose x axis is `a` and whose xy plane holds `b`. */
function frame(a: Vector3, b: Vector3, out: Quaternion): Quaternion {
  const x = a.clone().normalize();
  let z = x.clone().cross(b);
  if (z.lengthSq() < 1e-10) z = x.clone().cross(Math.abs(x.y) < 0.9 ? Y : FORWARD);
  z.normalize();
  const y = z.clone().cross(x);
  return out.setFromRotationMatrix(m4.makeBasis(x, y, z));
}

interface BoneInfo {
  bone: Bone;
  role?: Role;
  /** Rest world rotation (root frame). */
  restQ: Quaternion;
  restPos: Vector3;
  /** Rest frame of a limb bone (its direction + bend reference). */
  restFrame?: Quaternion;
  /** Length to the next joint (root-frame metres). */
  length?: number;
}

export class RiggedSkier {
  readonly root = new Group();
  private bones: BoneInfo[] = [];
  private byRole = new Map<Role, BoneInfo>();
  private ready = false;
  private jacketUniform: { value: Color } | null = null;
  private refColour = new Color();
  private pendingColour: string | null = null;
  triangles = 0;
  meshes = 0;

  constructor(
    readonly spec: RigSpec,
    onReady: () => void,
  ) {
    this.root.name = 'rigged-skier';
    load(spec)
      .then((loaded) => {
        this.build(loaded);
        onReady();
      })
      .catch((e) => console.warn('rigged skier failed to load', e));
  }

  get isReady(): boolean {
    return this.ready;
  }

  private build({ scene, height }: Loaded): void {
    const model = cloneSkinned(scene);
    const holder = new Group();
    holder.add(model);
    const target = 1.83;
    const s = target / (this.spec.height ?? height);
    holder.scale.setScalar(s);
    holder.rotation.y = Math.PI + (this.spec.yaw ?? 0); // glTF faces +z, the skier −z
    this.root.add(holder);
    model.traverse((o) => {
      const mesh = o as SkinnedMesh;
      if (!mesh.isMesh) return;
      mesh.castShadow = true;
      mesh.frustumCulled = false;
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const m of mats) {
        if (this.spec.hide?.test(m.name) || this.spec.hide?.test(mesh.name)) mesh.visible = false;
        const sm = m as MeshStandardMaterial;
        if (this.spec.jacket?.test(m.name) && sm.map) {
          const node = new MeshStandardNodeMaterial();
          node.copy(sm as never);
          const map = texture(sm.map);
          const ref = new Color(this.spec.jacketRef ?? 0x752421); // linear
          const refLum = ref.r * 0.2126 + ref.g * 0.7152 + ref.b * 0.0722;
          const refChroma = vec3(ref.r - refLum, ref.g - refLum, ref.b - refLum);
          const c = map.rgb;
          const lum = dot(c, vec3(0.2126, 0.7152, 0.0722));
          const chroma = c.sub(lum);
          const match = this.spec.jacketMatch ?? 0.93;
          const mask = smoothstep(
            match,
            match + 0.04,
            dot(normalize(chroma), normalize(refChroma)),
          ).mul(
            smoothstep(
              this.spec.jacketChroma ?? 0.005,
              (this.spec.jacketChroma ?? 0.005) * 2 + 0.01,
              length(chroma),
            ),
          );
          const colour = uniform(new Color(ref));
          this.jacketUniform = colour;
          const recol = colour.mul(lum.div(refLum).min(2.5));
          node.colorNode = vec4(mix(c, recol, mask), map.a);
          if (Array.isArray(mesh.material)) mesh.material[mats.indexOf(m)] = node;
          else mesh.material = node;
          this.refColour = ref;
        }
      }
      if (mesh.visible) {
        this.meshes += mats.length;
        const g = mesh.geometry;
        this.triangles += (g.index ? g.index.count : g.attributes.position!.count) / 3;
      }
    });
    // Rest pose in the root frame.
    this.root.updateMatrix();
    this.root.matrixWorld.copy(this.root.matrix);
    this.root.updateMatrixWorld(true);
    // Relative to root: root has an identity (or whatever) matrix here; strip it.
    const toRoot = new Matrix4().copy(this.root.matrixWorld).invert();
    const bones: Bone[] = [];
    model.traverse((o) => {
      if ((o as Bone).isBone) bones.push(o as Bone);
    });
    for (const bone of bones) {
      const m = new Matrix4().multiplyMatrices(toRoot, bone.matrixWorld);
      const restPos = new Vector3();
      const restQ = new Quaternion();
      m.decompose(restPos, restQ, sTmp);
      const info: BoneInfo = { bone, restQ, restPos };
      const n = norm(bone.name);
      for (const role of Object.keys(ALIASES) as Role[]) {
        if (!this.byRole.has(role) && ALIASES[role].test(n)) {
          info.role = role;
          this.byRole.set(role, info);
          break;
        }
      }
      this.bones.push(info);
    }
    const missing = (Object.keys(ALIASES) as Role[]).filter(
      (r) => !this.byRole.has(r) && !r.startsWith('thumb') && r !== 'spine2' && r !== 'neck',
    );
    if (missing.length)
      console.warn(
        'rigged skier: unmapped roles',
        missing,
        bones.map((b) => b.name),
      );
    // Limb rest frames: direction to the child joint, bend reference = the model's forward.
    const chain: [Role, Role][] = [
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
      // Knees bend forward (−z); elbows bend so the forearm comes forward too.
      A.restFrame = frame(dir, FORWARD, new Quaternion());
    }
    // Hands: along the forearm, the thumb as the second axis.
    for (const side of ['L', 'R'] as const) {
      const hand = this.byRole.get(`hand${side}`);
      const fore = this.byRole.get(`lowerArm${side}`);
      const thumb = this.byRole.get(`thumb${side}`);
      if (!hand || !fore) continue;
      const dir = hand.restPos.clone().sub(fore.restPos);
      const thumbDir = thumb ? thumb.restPos.clone().sub(hand.restPos) : FORWARD.clone();
      hand.restFrame = frame(dir, thumbDir, new Quaternion());
      const s = this.spec.shrinkHands;
      if (s) hand.bone.scale.multiplyScalar(s);
    }
    if (this.spec.shrinkFeet) {
      for (const r of ['footL', 'footR'] as const)
        this.byRole.get(r)?.bone.scale.multiplyScalar(this.spec.shrinkFeet);
    }
    this.ready = true;
    if (this.pendingColour !== undefined) this.setJacket(this.pendingColour);
  }

  setJacket(colour: string | null): void {
    this.pendingColour = colour;
    if (this.jacketUniform) this.jacketUniform.value.set(colour ?? this.refColour);
  }

  private headScale = 1;

  /**
   * First person: the camera is in the head, so the head is collapsed (the rest of the body
   * stays, seen looking down); `?fpbody=0` hides it all.
   */
  setFirstPerson(firstPerson: boolean, legs: boolean): void {
    const all = new URLSearchParams(location.search).get('fpbody') !== '0';
    this.root.visible = !firstPerson || all || legs;
    const head = this.byRole.get('head')?.bone;
    if (!head) return;
    const want = firstPerson ? 0.001 : 1;
    head.scale.multiplyScalar(want / this.headScale);
    this.headScale = want;
  }

  /** Where the model's head bone is (root frame), after the last update. */
  readonly headPos = new Vector3();
  readonly headQ = new Quaternion();

  /** Pose the skeleton from the skier's joints (all in the root frame). */
  update(t: SkierTargets): void {
    if (!this.ready) return;
    const holder = this.root.children[0]!;
    this.root.updateMatrix();
    holder.updateMatrix();
    // Root-frame FK: the root's matrix as world, everything below computed by hand.
    this.root.matrixWorld.copy(this.root.matrix);
    // Our skier root is the frame the targets are in; use identity for it.
    this.root.matrixWorld.identity();
    holder.matrixWorld.copy(holder.matrix);
    const parentWorld = (o: Object3D): Matrix4 => o.parent!.matrixWorld;
    // Nodes between the holder and the first bone (armature nodes).
    const touched = new Set<Object3D>([this.root, holder]);
    const ensure = (o: Object3D) => {
      if (touched.has(o)) return;
      ensure(o.parent!);
      o.updateMatrix();
      o.matrixWorld.multiplyMatrices(o.parent!.matrixWorld, o.matrix);
      touched.add(o);
    };
    const ankles = t.ankles;
    const wrists = t.wrists;
    for (const info of this.bones) {
      const { bone, role } = info;
      ensure(bone.parent!);
      const pw = parentWorld(bone);
      const desired = this.desired(info, role, t, pw, ankles, wrists);
      if (desired) {
        pw.decompose(vTmp, qTmp, sTmp);
        bone.quaternion.copy(qTmp.invert().multiply(desired));
      }
      if (role === 'hips') {
        // Hip joints' midpoint onto ours.
        const L = this.byRole.get('upperLegL');
        const R = this.byRole.get('upperLegR');
        if (L && R && desired) {
          const mid = L.restPos.clone().add(R.restPos).multiplyScalar(0.5).sub(info.restPos);
          // Rest offset rotated by the change in the hips' rotation.
          const dq = desired.clone().multiply(info.restQ.clone().invert());
          const want = t.hips[0]
            .clone()
            .add(t.hips[1])
            .multiplyScalar(0.5)
            .sub(mid.applyQuaternion(dq));
          bone.position.copy(want.applyMatrix4(m4.copy(pw).invert()));
        }
      }
      bone.updateMatrix();
      bone.matrixWorld.multiplyMatrices(pw, bone.matrix);
      touched.add(bone);
      if (role === 'head') {
        bone.matrixWorld.decompose(this.headPos, this.headQ, sTmp);
      }
    }
    // Bones' matrixWorld is recomputed by the renderer from the real parents; locals are set.
  }

  private desired(
    info: BoneInfo,
    role: Role | undefined,
    t: SkierTargets,
    pw: Matrix4,
    ankles: [Vector3, Vector3],
    wrists: [Vector3, Vector3],
  ): Quaternion | null {
    if (!role) return null;
    const dq = (target: Quaternion) => target.clone().multiply(info.restQ);
    const here = () => vTmp.copy(info.bone.position).applyMatrix4(pw).clone();
    const spineMix = (w: number) => t.pelvisQ.clone().slerp(t.chestQ, w);
    switch (role) {
      case 'hips':
        return dq(t.pelvisQ);
      case 'spine0':
        return dq(spineMix(0.35));
      case 'spine1':
        return dq(spineMix(this.byRole.has('spine2') ? 0.7 : 1));
      case 'spine2':
        return dq(t.chestQ);
      case 'neck':
        return dq(t.chestQ.clone().slerp(t.headQ, 0.5));
      case 'head':
        return dq(t.headQ);
      case 'upperLegL':
      case 'upperLegR':
      case 'upperArmL':
      case 'upperArmR': {
        const i = role.endsWith('L') ? 0 : 1;
        const arm = role.startsWith('upperArm');
        const from = here();
        const to = arm ? wrists[i] : ankles[i];
        const mid = arm ? t.elbows[i] : t.knees[i];
        const lower = this.byRole.get(((arm ? 'lowerArm' : 'lowerLeg') + (i ? 'R' : 'L')) as Role);
        if (!info.restFrame || !lower?.length) return null;
        const hint = mid.clone().sub(from.clone().add(to).multiplyScalar(0.5));
        const joint = solveJoint(from, to, info.length!, lower.length, hint);
        (info as BoneInfo & { joint?: Vector3 }).joint = joint;
        const dir = joint.clone().sub(from);
        // Bend reference: from the joint toward where the limb bends to (forward of the knee).
        const bendRef = this.bend(from, joint, to, arm);
        return this.limbQ(info, dir, bendRef);
      }
      case 'lowerLegL':
      case 'lowerLegR':
      case 'lowerArmL':
      case 'lowerArmR': {
        const i = role.endsWith('L') ? 0 : 1;
        const arm = role.startsWith('lowerArm');
        const from = here();
        const to = arm ? wrists[i] : ankles[i];
        const upper = this.byRole.get(((arm ? 'upperArm' : 'upperLeg') + (i ? 'R' : 'L')) as Role);
        const start = upper
          ? upper.bone.parent &&
            vTmp.copy(upper.bone.position).applyMatrix4(upper.bone.parent.matrixWorld).clone()
          : from;
        if (!info.restFrame) return null;
        const dir = to.clone().sub(from);
        const bendRef = this.bend(start ?? from, from, to, arm);
        return this.limbQ(info, dir, bendRef);
      }
      case 'footL':
      case 'footR':
        return dq(t.feetQ[role === 'footL' ? 0 : 1]);
      case 'handL':
      case 'handR': {
        const i = role === 'handL' ? 0 : 1;
        const fore = this.byRole.get(i ? 'lowerArmR' : 'lowerArmL');
        if (!info.restFrame || !fore) return null;
        const dir = wrists[i].clone().sub(t.elbows[i]);
        const target = frame(dir, t.thumbs[i], new Quaternion());
        return target.multiply(qTmp2.copy(info.restFrame).invert()).multiply(info.restQ);
      }
      default:
        return null;
    }
  }

  /**
   * The direction a limb bends toward, perpendicular to the bone: for a knee, forward of the leg;
   * for an elbow, the way the forearm folds.
   */
  private bend(from: Vector3, joint: Vector3, to: Vector3, arm: boolean): Vector3 {
    const line = to.clone().sub(from).normalize();
    // The joint's offset from the from-to line: knees stick out forward, elbows out backward.
    const off = joint.clone().sub(from);
    off.addScaledVector(line, -off.dot(line));
    if (off.lengthSq() < 1e-6) return FORWARD.clone();
    return arm ? off.negate() : off;
  }

  private limbQ(info: BoneInfo, dir: Vector3, bendRef: Vector3): Quaternion {
    const target = frame(dir, bendRef, new Quaternion());
    return target.multiply(qTmp2.copy(info.restFrame!).invert()).multiply(info.restQ);
  }
}

/** The rig chosen by `?skier=` (dev only), or null. */
export function rigFromUrl(): RigSpec | null {
  if (typeof location === 'undefined') return null;
  const name = new URLSearchParams(location.search).get('skier');
  if (!name) return null;
  return RIGS[name] ?? { url: `/dev-models/${name}.glb` };
}
