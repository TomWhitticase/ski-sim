import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import {
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  CylinderGeometry,
  DoubleSide,
  Euler,
  ExtrudeGeometry,
  Group,
  LatheGeometry,
  Matrix4,
  Mesh,
  type Object3D,
  MeshStandardNodeMaterial,
  Quaternion,
  Shape,
  TorusGeometry,
  Vector2,
  Vector3,
} from 'three/webgpu';

import { createDroneController } from './drone-model';
import { boardDimensions, createBinding, createBoardGeometry } from './board-model';
import {
  type BoardGeometry,
  boardGeometry,
  footYaw,
  pushAmount,
  stanceIsRegular,
  toeSign,
} from './board-stance';
import { DEFAULT_BOARD_SETUP, type BoardSetup } from './discipline';
import { headGeometries } from './skier-head';
import {
  ANKLE_HEIGHT,
  FIST,
  FOREARM,
  HEAD_POSITION,
  PALM_REACH,
  POLE_TIP,
  SHIN,
  THIGH,
  UPPER_ARM,
} from './skeleton';
import { HumanBody, type HumanKind, type SkierTargets } from './human-body';
import { DEFAULT_OUTFIT, type Outfit, garmentColour, garmentsFor, jacketColour } from './outfit';
import { type BodyPose, SkierBody } from './skier-body';
import {
  bootFrame,
  copyRagdollPose,
  createRagdollJoints,
  createRagdollPose,
  PART,
  POLE_REL,
  poseFromJoints,
  type RagdollPose,
  ragdollJoints,
} from './ragdoll-pose';
import { gearMaterial, mergeParts, place, shared } from './skier-gear';
import { DEFAULT_SETUP, type SkiDimensions, type SkiSetup, skiDimensions } from './ski-setup';
import type { SkiPose, Stance } from './ski-stance';

type RGB = [number, number, number];

/** Default: a 178 cm all-mountain ski, ~122/88/113 mm. Skier-local -z = forward. */
const DEFAULT_DIMENSIONS = skiDimensions(DEFAULT_SETUP);
const STATIONS = 64;

const TOPSHEET: RGB = [0.05, 0.12, 0.32];
const ACCENT: RGB = [0.95, 0.42, 0.08];
/** Tip and tail: the accent orange, so the ends stand out against the snow. */
const TIP: RGB = [0.95, 0.42, 0.08];
const BASE: RGB = [0.04, 0.04, 0.05];
const EDGE: RGB = [0.62, 0.64, 0.67];

const smoothstep = (a: number, b: number, x: number) => {
  const t = Math.min(Math.max((x - a) / (b - a), 0), 1);
  return t * t * (3 - 2 * t);
};

/** Shape of the ski at fraction t along it (0 = tail end, 1 = tip end). */
export function skiProfile(
  t: number,
  d: SkiDimensions = DEFAULT_DIMENSIONS,
): { halfWidth: number; rise: number; thickness: number } {
  // Sidecut: a smooth curve through tail contact, waist and shovel...
  const waistT = 0.48;
  const w =
    t < waistT
      ? d.waistWidth + (d.tailWidth - d.waistWidth) * ((waistT - t) / waistT) ** 2
      : d.waistWidth + (d.tipWidth - d.waistWidth) * ((t - waistT) / (0.86 - waistT)) ** 2;
  // ...rounded off at the very tip and tail.
  const tipRound = t > 0.86 ? Math.sqrt(Math.max(0, 1 - ((t - 0.86) / 0.14) ** 2)) : 1;
  const tailRound = t < 0.04 ? Math.sqrt(Math.max(0, 1 - ((0.04 - t) / 0.04) ** 2)) : 1;
  const width =
    Math.min(w, t > 0.86 ? d.tipWidth : Infinity) * (0.35 + 0.65 * tipRound * tailRound);
  // Rocker: the shovel curves up from the rocker line (further back on rockered skis);
  // a tail kick, bigger on twin tips.
  const rise =
    d.tipRise * smoothstep(d.rockerStart, 1, t) ** 1.6 + d.tailRise * smoothstep(0.07, 0, t) ** 1.6;
  // Thickest underfoot, thin at the ends.
  const thickness = 0.007 + 0.011 * Math.exp(-(((t - 0.47) / 0.22) ** 2));
  return { halfWidth: width / 2, rise, thickness };
}

function topsheetColour(t: number): RGB {
  if (t > 0.83) return TIP;
  if (t > 0.62 && t < 0.68) return ACCENT;
  if (t < 0.05) return TIP;
  return TOPSHEET;
}

/** Ski with separate top, base and edge faces (sharp creases, vertex-coloured). */
export function createSkiGeometry(d: SkiDimensions = DEFAULT_DIMENSIONS): BufferGeometry {
  const positions: number[] = [];
  const colours: number[] = [];
  const indices: number[] = [];
  const n = STATIONS;

  // Each face strip: two rails of vertices along the ski, triangulated between them.
  const strip = (
    railA: (t: number) => [number, number, number],
    railB: (t: number) => [number, number, number],
    colour: (t: number) => RGB,
  ) => {
    const start = positions.length / 3;
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      for (const p of [railA(t), railB(t)]) {
        positions.push(...p);
        colours.push(...colour(t));
      }
    }
    for (let i = 0; i < n; i++) {
      const a = start + i * 2;
      indices.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
    }
  };

  const z = (t: number) => d.tail - t * d.length;
  const at = (t: number, side: -1 | 1, top: boolean): [number, number, number] => {
    const p = skiProfile(t, d);
    return [side * p.halfWidth, p.rise + (top ? p.thickness : 0), z(t)];
  };
  // Wound so each face's front points outward.
  strip(
    (t) => at(t, -1, true),
    (t) => at(t, 1, true),
    topsheetColour,
  ); // top, faces up
  strip(
    (t) => at(t, 1, false),
    (t) => at(t, -1, false),
    () => BASE,
  ); // base, faces down
  strip(
    (t) => at(t, 1, true),
    (t) => at(t, 1, false),
    () => EDGE,
  ); // right edge
  strip(
    (t) => at(t, -1, false),
    (t) => at(t, -1, true),
    () => EDGE,
  ); // left edge

  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(new Float32Array(positions), 3));
  geometry.setAttribute('color', new BufferAttribute(new Float32Array(colours), 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

const UNDERFOOT = skiProfile(DEFAULT_DIMENSIONS.tail / DEFAULT_DIMENSIONS.length).thickness;

interface SkiRig {
  group: Group;
  ski: Mesh;
  /** The boot's cuff, hinged at the ankle, swung to follow the shin. */
  cuff: Group;
}

/**
 * Skier model: skis with bindings and boots (always visible, including in first person
 * when you look down), poles, and a body shown in the chase camera.
 */
export class SkierModel {
  readonly root = new Group();
  private opacity = 1;
  private readonly figure = new Group();
  private readonly chest = new Group();
  private readonly head = new Group();
  private readonly poles: Group[] = [];
  /** The skinned body (torso, arms, legs and gloves): three draw calls on one skeleton. */
  readonly body: SkierBody;
  /** Where the joints went in the last `apply` (the model root's frame). */
  readonly joints: BodyPose = {
    pelvis: new Vector3(),
    pelvisQ: new Quaternion(),
    chestQ: new Quaternion(),
    hips: [new Vector3(), new Vector3()],
    knees: [new Vector3(), new Vector3()],
    ankles: [new Vector3(), new Vector3()],
    shoulders: [new Vector3(), new Vector3()],
    elbows: [new Vector3(), new Vector3()],
    palms: [new Vector3(), new Vector3()],
    hands: [null, null],
  };
  private readonly skis: { left: SkiRig; right: SkiRig };
  /** The ski with its bindings (shared by every skier until a setup reshapes it). */
  private skiGeometry = DEFAULT_SKI();
  private gear!: MeshStandardNodeMaterial;
  /** Skis and bindings without the boots (stowed in a cabin's rack). */
  private readonly skiParts: Mesh[] = [];
  private stowed = false;
  /** Snowboard discipline: a board + sideways stance instead of two skis and poles. */
  private snowboard = false;
  private boardRegular = true;
  /**
   * The stance being ridden: the setup's, or for a remote rider (who sends only the feet)
   * read back from which foot leads (`stanceIsRegular`).
   */
  private ridingRegular = true;
  /** Front / back binding splay (deg). */
  private boardAngles: [number, number] = [15, -6];
  private boardSetup: BoardSetup = DEFAULT_BOARD_SETUP;
  private boardGeo: BoardGeometry = boardGeometry(DEFAULT_BOARD_SETUP);
  private readonly board = new Group();
  /** Lead and back bindings, on the deck. */
  private readonly bindings: Group[] = [];
  private boardDeck!: Mesh;
  private boardGeometry!: BufferGeometry;
  /** No poles at all (a paraglider pilot holds the brake toggles). */
  private poleless = false;
  private readonly controller = createDroneController();
  private flyingDrone = false;
  /** The stance and balance line last applied (what a remote copy needs to match it). */
  lastStance: Stance | null = null;
  readonly lastUp = new Vector3(0, 1, 0);

  constructor() {
    const mat = (color: number, roughness: number, metalness = 0) =>
      new MeshStandardNodeMaterial({ color, roughness, metalness });
    const binding = mat(0x2b2d31, 0.45, 0.3);
    const bindingMetal = mat(0xb8bcc2, 0.35, 0.8);
    const cuff = mat(0xe8590c, 0.45);
    // Every rigid piece of gear (ski and bindings, boot shell, boot cuff, pole) is one
    // vertex-coloured mesh: one material, a draw call each.
    const gear = gearMaterial();
    this.gear = gear;

    const makeSki = (side: -1 | 1): SkiRig => {
      const group = new Group();
      const mesh = (geometry: BufferGeometry, parent: Group) => {
        const m = new Mesh(geometry, gear);
        m.castShadow = true;
        parent.add(m);
        return m;
      };
      // Ski and bindings (stowed together in a cabin).
      const ski = mesh(this.skiGeometry, group);
      ski.name = 'ski';
      this.skiParts.push(ski);
      // Boot (side profiles extruded across, edges rounded): a rubber sole with toe and heel
      // lugs, the shell round the foot and buckles over the instep...
      mesh(bootShellGeometry(side), group).name = 'boot';
      // ...and the forward-leaning cuff with its power strap and buckles, pivoting on the
      // ankle rivets like a real boot.
      const cuffGroup = new Group();
      cuffGroup.name = side === -1 ? 'boot-cuff-left' : 'boot-cuff-right';
      cuffGroup.position.copy(CUFF_PIVOT);
      group.add(cuffGroup);
      mesh(bootCuffGeometry(side), cuffGroup);
      group.position.x = side * 0.11;
      group.name = side === -1 ? 'ski-left' : 'ski-right';
      this.root.add(group);
      return { group, ski, cuff: cuffGroup };
    };
    this.skis = { left: makeSki(-1), right: makeSki(1) };
    // Snowboard bindings live on the deck (lead, back), so the back one stays put when its
    // foot steps out to push or hangs free on a lift.
    for (let i = 0; i < 2; i++) {
      const b = createBinding(BOARD_TOP, binding, bindingMetal, cuff);
      b.name = i === 0 ? 'binding-lead' : 'binding-back';
      this.bindings.push(b);
      this.board.add(b);
    }

    // Snowboard deck: a proper vertex-coloured board (sidecut, camber, turned-up nose and
    // tail, steel edges), nose at -z. One draw call. Hidden until the board discipline is on.
    // The deck sits on the snow; the bindings and boots stack on top.
    this.boardGeometry = createBoardGeometry(boardDimensions(DEFAULT_BOARD_SETUP), 0);
    const deckMat = new MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.28 });
    this.boardDeck = new Mesh(this.boardGeometry, deckMat);
    this.boardDeck.castShadow = true;
    // A stomp pad between the bindings (where the back foot rests off a lift).
    const pad = new Mesh(new BoxGeometry(0.09, 0.01, 0.1), mat(0x25282c, 0.95));
    pad.position.set(0, UNDERFOOT + 0.012, 0);
    this.board.name = 'snowboard';
    this.board.add(this.boardDeck, pad);
    this.board.visible = false;
    this.root.add(this.board);

    this.body = new SkierBody(this.figure);
    this.buildFigure(mat);
  }

  private buildFigure(
    mat: (color: number, roughness: number, metalness?: number) => MeshStandardNodeMaterial,
  ): void {
    const helmet = mat(0x23272c, 0.5);
    const gaiter = mat(0x495057, 0.95);
    const frame = mat(0x101113, 0.4);
    // The goggle strap is in the jacket's colour.
    const strap = mat(JACKET, 0.65);
    this.strap = strap;
    const lens = new MeshStandardNodeMaterial({
      vertexColors: true,
      emissive: 0x4a1800,
      metalness: 0.7,
      roughness: 0.12,
    });
    const shade = (m: Mesh) => {
      m.castShadow = true;
      return m;
    };
    const put = (parent: Object3D, m: Mesh, x = 0, y = 0, z = 0) => {
      m.position.set(x, y, z);
      parent.add(shade(m));
      return m;
    };

    // Head (on the chest, which pivots at the pelvis): helmet (peak, vents, ear pads), goggles
    // with the strap in the jacket's colour, and a neck gaiter up to the goggles. The torso,
    // arms, legs and gloves are the skinned body.
    const head = this.head;
    head.position.set(0, 0.67, -0.01);
    const parts = headGeometries();
    helmet.side = DoubleSide; // the peak is a single sheet, the shell open underneath
    frame.side = DoubleSide;
    this.helmetMaterial = helmet;
    const [gaiterMesh, helmetMesh] = (
      [
        [parts.gaiter, gaiter],
        [parts.helmet, helmet],
        [parts.goggleFrame, frame],
        [parts.lens, lens],
        [parts.strap, strap],
      ] as const
    ).map(([geometry, material]) => put(head, new Mesh(geometry, material)));
    this.gaiter = gaiterMesh!;
    this.helmet = helmetMesh!;
    // The vents and ear pads ride on the helmet (which sits lower on a real face, below).
    put(this.helmet, new Mesh(parts.vents, frame));
    // A knitted beanie in place of the helmet (the outfit's headwear).
    this.beanieMaterial = mat(0x23272c, 0.95);
    this.beanie = put(head, new Mesh(parts.beanie, this.beanieMaterial));
    this.beanie.visible = false;
    this.chest.add(head);
    this.controller.root.visible = false;
    this.chest.add(this.controller.root);
    this.figure.add(this.chest);
    this.figure.name = 'body';
    this.chest.name = 'chest';
    this.head.name = 'head';
    this.root.add(this.figure);

    // Poles hang from the hands (the gloves close round the grips); their pivot is the grip.
    for (let i = 0; i < 2; i++) {
      const pole = new Group();
      put(pole, new Mesh(poleGeometry(), this.gear));
      pole.name = i === 0 ? 'pole-left' : 'pole-right';
      this.root.add(pole);
      this.poles.push(pole);
    }
  }

  /** Whole character's opacity (1 = solid). Used to show a "ghost" skier while flying. */
  setOpacity(opacity: number): void {
    if (opacity === this.opacity) return;
    this.opacity = opacity;
    const seen = new Set<MeshStandardNodeMaterial>();
    this.root.traverse((o) => {
      const material = (o as Mesh).material as MeshStandardNodeMaterial | undefined;
      if (!material || seen.has(material)) return;
      seen.add(material);
      material.transparent = opacity < 1;
      material.opacity = opacity;
      material.needsUpdate = true;
    });
    this.root.traverse((o) => {
      if ((o as Mesh).isMesh) o.castShadow = opacity >= 1;
    });
  }

  /** Reshape the skis (length, widths, rocker, mount) to match a setup. */
  setSkiSetup(setup: SkiSetup): void {
    const geometry = skiAndBindings(createSkiGeometry(skiDimensions(setup)));
    this.skis.left.ski.geometry = geometry;
    this.skis.right.ski.geometry = geometry;
    if (this.skiGeometry !== DEFAULT_SKI()) this.skiGeometry.dispose();
    this.skiGeometry = geometry;
  }

  /**
   * Switch between skis and a snowboard. On a board: the skis and poles are hidden, the deck
   * shows, and `apply()` poses the rider sideways (see `applyBoard`).
   */
  setSnowboard(on: boolean, regular = this.boardRegular): void {
    const changed = on !== this.snowboard;
    this.snowboard = on;
    // What first person shows differs (a skier's forearms and gloves).
    if (changed) this.setFirstPerson(this.firstPerson, this.firstPersonLegs);
    if (regular !== this.boardRegular) this.ridingRegular = regular;
    this.boardRegular = regular;
  }

  get isSnowboard(): boolean {
    return this.snowboard;
  }

  /** Board geometry and stance follow the setup (deck rebuilt, bindings re-oriented). */
  setBoardSetup(setup: BoardSetup): void {
    this.boardSetup = setup;
    this.boardRegular = setup.stance === 'regular';
    this.ridingRegular = this.boardRegular;
    this.boardAngles = [setup.angleFront, setup.angleBack];
    const geometry = createBoardGeometry(boardDimensions(setup), 0);
    this.boardDeck.geometry = geometry;
    this.boardGeometry.dispose();
    this.boardGeometry = geometry;
    this.boardGeo = boardGeometry(setup);
    this.placeBindings(this.boardRegular);
  }

  /** The bindings on the deck: lead at the nose (−z), back at the tail, at their angles. */
  private placeBindings(regular: boolean): void {
    const { half } = this.boardGeo;
    const [fa, ba] = this.boardAngles;
    const [lead, back] = this.bindings as [Group, Group];
    lead.position.set(0, 0, -half);
    lead.rotation.set(0, footYaw(fa, regular), 0);
    back.position.set(0, 0, half);
    back.rotation.set(0, footYaw(ba, regular), 0);
  }

  /** Skis, bindings and boots. */
  setSkisVisible(visible: boolean): void {
    this.skis.left.group.visible = visible;
    this.skis.right.group.visible = visible;
  }

  /** Skis and poles stowed (riding inside a cabin): just the boots stay on. */
  get isStowed(): boolean {
    return this.stowed;
  }

  setStowed(stowed: boolean): void {
    this.stowed = stowed;
    for (const p of this.skiParts) p.visible = !stowed;
    for (const p of this.poles) p.visible = !stowed && !this.poleless;
  }

  /** No poles (a paraglider pilot's hands are on the brake toggles): gloved bare hands. */
  setPoleless(poleless: boolean): void {
    this.poleless = poleless;
    for (const p of this.poles) p.visible = !this.stowed && !poleless;
  }

  /**
   * Flying the drone (out of body): both hands on its controller in front of the stomach,
   * head bowed to the screen, poles planted upright in the snow either side.
   */
  setFlyingDrone(on: boolean): void {
    if (on === this.flyingDrone) return;
    this.flyingDrone = on;
    this.controller.root.visible = on;
    // A frozen body isn't updated: settle it from its last pose into standing still.
    const last = this.lastStance;
    if (on && last) {
      this.apply(
        {
          ...last,
          crouch: Math.min(last.crouch, 0.15),
          foreAft: 0,
          twist: 0,
          armReach: 0,
          plant: undefined,
          counter: 0,
        },
        this.lastUp,
      );
    }
  }

  get isFlyingDrone(): boolean {
    return this.flyingDrone;
  }

  /** World position of a ski's centre on the snow. Call after the root's matrices update. */
  skiPosition(side: 'left' | 'right', out: Vector3): Vector3 {
    return this.skis[side].group.getWorldPosition(out);
  }

  /**
   * In first person the camera sits in the head: hide the body, keep skis and poles, and a
   * skier's forearms and gloves (seen in the bottom corners looking down, holding the poles).
   * `legs` keeps your legs in view too (seated, where you'd see your knees).
   */
  setFirstPerson(firstPerson: boolean, legs = false): void {
    this.firstPerson = firstPerson;
    this.firstPersonLegs = legs;
    this.figure.visible = !firstPerson || legs || !this.snowboard;
    const upper = !firstPerson;
    this.chest.visible = upper;
    this.body.upper.visible = upper;
    // A skier's forearms and gloves stay in view (on the poles in the bottom corners).
    this.body.forearms.visible = upper || !this.snowboard;
    this.body.legs.visible = !firstPerson || legs;
    this.showBody();
  }

  /**
   * With a MakeHuman body: it replaces the code-built torso and legs in third person, and
   * our gloves (on the code-built forearms, their sleeve ends inside its sleeves) stay on.
   * In first person the camera would sit in its neck, so it's hidden and the code-built
   * forearms (and seated legs) show as without it, in the outfit's colours.
   */
  private showBody(): void {
    const human = this.humanShown;
    if (this.human) this.human.root.visible = human && !this.firstPerson;
    // Under a MakeHuman jacket only our gloves show (its sleeves end in their gauntlets).
    this.body.setSleeves(!human || this.firstPerson);
    if (!human) {
      this.body.upper.visible = !this.firstPerson;
      this.body.forearms.visible = !this.firstPerson || !this.snowboard;
      this.body.legs.visible = !this.firstPerson || this.firstPersonLegs;
    } else if (!this.firstPerson) {
      this.body.upper.visible = false;
      this.body.forearms.visible = true;
      this.body.legs.visible = false;
    }
    this.showHead();
  }

  private firstPerson = false;
  private firstPersonLegs = false;
  private strap!: MeshStandardNodeMaterial;
  private helmetMaterial!: MeshStandardNodeMaterial;
  private beanieMaterial!: MeshStandardNodeMaterial;
  private helmet!: Mesh;
  private gaiter!: Mesh;
  private beanie!: Mesh;
  /** The MakeHuman body, when the outfit has one (null: the code-built skier). */
  human: HumanBody | null = null;
  private outfit: Outfit = { ...DEFAULT_OUTFIT, body: 'classic' };
  /** Where the camera looking at this skier is (world; default: the world's camera). */
  lodViewer: Vector3 | null = null;
  /** The player's colour (null: the default teal), which the jacket takes unless dyed. */
  private playerColour: string | null = null;

  /** Jacket colour (CSS colour; null = the default teal). Multiplayer: the player's colour. */
  setJacket(colour: string | null): void {
    this.playerColour = colour;
    this.applyColours();
  }

  /**
   * What the skier wears (`outfit.ts`): a MakeHuman body (loaded the first time it's worn;
   * the code-built one shows until then) or the classic one, the garments and colours.
   */
  setOutfit(outfit: Outfit): void {
    this.outfit = { ...outfit };
    const kind: HumanKind | null = outfit.body === 'classic' ? null : outfit.body;
    if ((this.human?.kind ?? null) !== kind) {
      if (this.human) {
        this.root.remove(this.human.root);
        this.human.dispose();
      }
      this.human = kind ? new HumanBody(kind, () => this.humanReady()) : null;
      if (this.human) {
        if (this.lodViewer) this.human.viewer = this.lodViewer;
        this.root.add(this.human.root);
      }
      this.showBody();
    }
    this.applyColours();
  }

  get currentOutfit(): Outfit {
    return this.outfit;
  }

  private applyColours(): void {
    const o = this.outfit;
    const jacket = jacketColour(o, this.playerColour) ?? `#${JACKET.toString(16).padStart(6, '0')}`;
    this.body.setJacket(jacket);
    this.body.setPants(o.pantsColour);
    this.body.setGloves(o.gloves);
    this.strap.color.set(jacket);
    this.helmetMaterial.color.set(o.headColour);
    this.beanieMaterial.color.set(o.headColour);
    if (this.human) {
      const shown = garmentsFor(o);
      this.human.setGarments(shown, new Map(shown.map((g) => [g, garmentColour(g, o, jacket)])));
    }
    this.showHead();
  }

  /** A MakeHuman body has arrived: pose it and swap it in. */
  private humanReady(): void {
    if (this.opacity < 1) {
      const o = this.opacity;
      this.opacity = 1;
      this.setOpacity(o);
    }
    if (this.lastStance) this.apply(this.lastStance, this.lastUp);
    this.applyColours();
    this.showBody();
  }

  /** The human's ready (else the code-built body stands in). */
  private get humanShown(): boolean {
    return !!this.human?.isReady;
  }

  /** Helmet or beanie; a real face shows no neck gaiter. */
  private showHead(): void {
    const human = this.humanShown;
    const beanie = this.outfit.head === 'beanie';
    this.helmet.visible = !beanie;
    // On a real face, the helmet's front edge comes down to the goggles' top (on ours the
    // gaiter fills the band between).
    this.helmet.position.y = human ? -HELMET_DROP : 0;
    this.beanie.visible = beanie && !human; // a MakeHuman wears the knitted hat in its GLB
    this.gaiter.visible = !human;
    if (!human) {
      this.head.position.copy(HEAD_POSITION);
      this.head.scale.setScalar(1);
    }
  }

  /**
   * After the last `apply`, in the skier frame (m): hand and pole-tip heights above the snow;
   * how far each glove and elbow stays clear of the body (torso, hips, thighs; < 0 = inside);
   * the gap between the knees; and the lowest the hips get above the snow.
   */
  readonly clearance = {
    hands: [0, 0],
    tips: [0, 0],
    gloves: [0, 0],
    elbows: [0, 0],
    knees: 0,
    hips: 0,
  };

  /** `up`: the direction the body balances along, in the skier's (slope-aligned) frame. */
  apply(stance: Stance, up: Vector3 = Y_AXIS): void {
    this.lastRagdoll = null;
    this.applyPose(stance, up);
    if (this.human?.isReady) this.poseHuman();
  }

  /** The ragdoll pose last shown (`applyRagdoll`), or null while posed from a stance. */
  lastRagdoll: RagdollPose | null = null;
  private readonly ragdollLocal = createRagdollPose();
  private readonly ragdollJoints = createRagdollJoints();

  /**
   * The ragdoll pose this model shows after its last `apply`, placed by the root's world
   * transform (to seed a crash from, or blend out of one into).
   */
  readRagdoll(out: RagdollPose): RagdollPose {
    this.root.updateMatrixWorld();
    const position = this.root.getWorldPosition(new Vector3());
    const q = this.root.getWorldQuaternion(new Quaternion());
    const headQ = this.chest.quaternion.clone().multiply(this.head.quaternion);
    return poseFromJoints(
      position,
      q,
      this.joints,
      headQ,
      [this.skis.left.group.quaternion, this.skis.right.group.quaternion],
      out,
    );
  }

  /** Which boot the board is strapped to first (0 left, 1 right). */
  get boardLead(): 0 | 1 {
    return this.ridingRegular ? 0 : 1;
  }

  /** The deck's frame in the lead boot's frame, and its size (for the ragdoll). */
  boardInBoot(): { position: Vector3; q: Quaternion; length: number; width: number } {
    const geo = this.boardGeo;
    const q = qa(Y_AXIS, -footYaw(geo.angleFront, this.ridingRegular));
    const position = new Vector3(0, 0, geo.half).applyQuaternion(q);
    return { position, q, length: this.boardSetup.length / 100, width: geo.halfWidth * 2 };
  }

  /**
   * Show a ragdoll pose (world): the root at the pelvis, turned with it, every joint by
   * forward kinematics from the parts' orientations, the boots and skis (or the board) rigid
   * on the shins and the poles in the fists. Both bodies, classic and MakeHuman, follow.
   */
  applyRagdoll(pose: RagdollPose): void {
    this.lastRagdoll = copyRagdollPose(pose, this.lastRagdoll ?? createRagdollPose());
    this.root.position.copy(pose.pelvis);
    this.root.quaternion.copy(pose.q[PART.pelvis]!);
    const inv = scratchQ.copy(pose.q[PART.pelvis]!).invert();
    const local = this.ragdollLocal;
    local.pelvis.set(0, 0, 0);
    for (let i = 0; i < pose.q.length; i++) local.q[i]!.copy(inv).multiply(pose.q[i]!);
    const fk = ragdollJoints(local, this.ragdollJoints);
    const j = this.joints;
    j.pelvis.set(0, 0, 0);
    j.pelvisQ.identity();
    j.chestQ.copy(local.q[PART.chest]!);
    this.chest.position.set(0, 0, 0);
    this.chest.quaternion.copy(j.chestQ);
    this.chest.updateMatrix();
    this.head.quaternion.copy(j.chestQ).invert().multiply(local.q[PART.head]!);
    this.flyingDrone = false;
    this.controller.root.visible = false;
    const board = this.snowboard && !this.stowed;
    this.board.visible = board;
    const poles = !this.snowboard && !this.stowed && !this.poleless;
    for (const p of this.skiParts) p.visible = !this.snowboard && !this.stowed;
    const rigs = [this.skis.left, this.skis.right];
    for (let i = 0; i < 2; i++) {
      j.hips[i]!.copy(fk.origins[PART.thighL + i]!);
      j.knees[i]!.copy(fk.origins[PART.shinL + i]!);
      j.ankles[i]!.copy(fk.ankles[i]!);
      j.shoulders[i]!.copy(fk.origins[PART.upperArmL + i]!);
      j.elbows[i]!.copy(fk.origins[PART.forearmL + i]!);
      const rig = rigs[i]!;
      bootFrame(local, fk, i as 0 | 1, rig.group.quaternion, rig.group.position);
      rig.group.updateMatrix();
      rig.cuff.rotation.set(0, 0, 0);
      const hand = fk.hands[i]!;
      const pole = this.poles[i]!;
      pole.visible = poles;
      if (poles) {
        pole.position.copy(hand);
        pole.quaternion.copy(local.q[PART.forearmL + i]!).multiply(POLE_REL);
        pole.updateMatrix();
        j.palms[i]!.copy(FIST).applyMatrix4(pole.matrix);
        j.hands[i] = (j.hands[i] ?? new Quaternion()).copy(pole.quaternion);
      } else {
        const toElbow = scratchV.copy(j.elbows[i]!).sub(hand).normalize();
        j.palms[i]!.copy(hand).addScaledVector(toElbow, -PALM_REACH);
        j.hands[i] = null;
      }
    }
    if (board) {
      const lead = rigs[this.boardLead]!;
      const deck = this.boardInBoot();
      this.board.quaternion.copy(lead.group.quaternion).multiply(deck.q);
      this.board.position
        .copy(deck.position)
        .applyQuaternion(lead.group.quaternion)
        .add(lead.group.position);
    }
    this.body.pose(j);
    if (this.human?.isReady) this.poseHuman();
  }

  private readonly targets: SkierTargets = {
    pelvisQ: new Quaternion(),
    chestQ: new Quaternion(),
    headQ: new Quaternion(),
    hips: [new Vector3(), new Vector3()],
    knees: [new Vector3(), new Vector3()],
    ankles: [new Vector3(), new Vector3()],
    feetQ: [new Quaternion(), new Quaternion()],
    shoulders: [new Vector3(), new Vector3()],
    elbows: [new Vector3(), new Vector3()],
    wrists: [new Vector3(), new Vector3()],
    thumbs: [new Vector3(), new Vector3()],
  };

  /** Drive the MakeHuman skeleton from this pose's joints, and fit the helmet to its head. */
  private poseHuman(): void {
    const human = this.human!;
    const j = this.joints;
    const t = this.targets;
    const feet = [this.skis.left, this.skis.right];
    const poles = this.poles[0]!.visible && !this.flyingDrone;
    for (let i = 0; i < 2; i++) {
      const palm = j.palms[i]!;
      // The wrist: just up the forearm from the glove's palm.
      const back = scratchV.copy(j.elbows[i]!).sub(palm).normalize();
      t.wrists[i]!.copy(palm).addScaledVector(back, 0.08);
      if (poles) t.thumbs[i]!.set(0, 1, 0).applyQuaternion(this.poles[i]!.quaternion);
      else t.thumbs[i]!.set(0, 0.3, -1).applyQuaternion(this.chest.quaternion);
      t.hips[i]!.copy(j.hips[i]!);
      t.knees[i]!.copy(j.knees[i]!);
      t.ankles[i]!.copy(j.ankles[i]!);
      t.elbows[i]!.copy(j.elbows[i]!);
      t.shoulders[i]!.copy(j.shoulders[i]!);
      t.feetQ[i]!.copy(feet[i]!.group.quaternion);
    }
    t.pelvisQ.copy(j.pelvisQ);
    t.chestQ.copy(j.chestQ);
    t.headQ.copy(this.chest.quaternion).multiply(this.head.quaternion);
    human.update(t);
    this.fitHelmet();
  }

  /**
   * Our helmet and goggles (built round the code-built head) fitted to the MakeHuman head:
   * scaled to its skull (width, height from the eyes to the crown) and placed so the goggles
   * sit over its eyes and the helmet's front on its forehead, so no forehead shows between.
   */
  private fitHelmet(): void {
    const human = this.human!;
    const a = human.anchors;
    if (!a) return;
    const sx = a.halfWidth / FIT.halfWidth;
    const sy = (a.crown.y - a.eyes.y) / (FIT.crown - FIT.eyes);
    const sz = (sx + sy) / 2;
    this.head.scale.set(sx * FIT.margin, sy * FIT.margin, sz * FIT.margin);
    // Where the helmet's origin goes, from the head bone, in the head's frame.
    const origin = scratchV.set(
      a.eyes.x,
      a.eyes.y - sy * FIT.margin * FIT.eyes,
      a.forehead.z - sz * FIT.margin * FIT.forehead,
    );
    origin.applyQuaternion(this.targets.headQ).add(human.headPos);
    this.chest.updateMatrix();
    this.head.position.copy(origin.applyMatrix4(inverse.copy(this.chest.matrix).invert()));
  }

  private applyPose(stance: Stance, up: Vector3 = Y_AXIS): void {
    this.lastStance = stance;
    this.lastUp.copy(up);
    // On a board: ride sideways (riding, and standing on it flying the drone), or seated on a
    // lift with the board hung off the lead foot. In a cabin it's stowed with the skis.
    const onBoard = this.snowboard && !stance.sit && !this.stowed;
    const boardSeated = this.snowboard && !!stance.sit && !this.stowed;
    const leadRig = this.ridingRegular ? this.skis.left : this.skis.right;
    this.board.visible = onBoard || boardSeated;
    // Poles in the hands: skiing, standing or seated on a chair. Not in a cabin (stowed), not
    // flying a glider (brake toggles), and on a board there are none.
    const poles = !this.snowboard && !this.stowed && !this.poleless;
    for (const p of this.skiParts) p.visible = !this.snowboard && !this.stowed;
    for (const p of this.poles) p.visible = poles;
    if (onBoard) {
      this.applyBoard(stance, up);
      return;
    }
    const place = (rig: SkiRig, pose: SkiPose) => {
      // Rolling about the centreline would sink one edge into the snow; rest it on top.
      const edgeLift = Math.abs(Math.sin(pose.roll)) * 0.06;
      rig.group.position.set(pose.x, pose.lift + edgeLift, pose.z);
      rig.group.rotation.set(0, pose.yaw, pose.roll, 'YXZ');
      rig.group.updateMatrix();
    };
    place(this.skis.left, stance.left);
    place(this.skis.right, stance.right);
    if (this.stowed) {
      // Skis off: boot soles down on the floor.
      for (const rig of [this.skis.left, this.skis.right]) {
        rig.group.position.y -= BOOT_SOLE;
        rig.group.updateMatrix();
      }
    }

    // Ankles sit inside the boots, so they follow the skis (plough, skating, edging).
    const ankles = [this.skis.left, this.skis.right].map((rig) =>
      new Vector3(0, ANKLE_HEIGHT, 0.03).applyMatrix4(rig.group.matrix),
    );
    const sit = stance.sit?.amount ?? 0;
    const drone = this.flyingDrone;
    const held = drone || !!stance.grip;
    // On the snow under your own power (not seated, holding something or in a cabin): an
    // athletic stance (never on straight legs, hips over the boots, hands up and forward), the
    // body angulated in a turn, the head kept level. Blends out as you sit down.
    const skiing = held || this.stowed || this.snowboard ? 0 : 1 - sit;
    const c = Math.max(stance.crouch, ATHLETIC_CROUCH * skiing);
    const feet = ankles[0]!.clone().add(ankles[1]!).multiplyScalar(0.5);
    // The body stands along `up` (its balance line, which needn't be the slope normal),
    // dropping and sitting back as you crouch. Leaning forward tips the balance line over
    // the toes and the chest down; leaning back drops the hips behind the heels.
    const f = stance.foreAft * (1 - sit);
    const back = Math.max(0, -f);
    const align = new Quaternion()
      .setFromUnitVectors(Y_AXIS, up)
      .multiply(new Quaternion().setFromAxisAngle(X_AXIS, -0.12 * f));
    // Angulation: rather than one straight post along the balance line, the legs incline
    // further (hips and knees inside the turn) and the upper body stays nearer upright, bent
    // sideways at the hips; the centre of mass stays on the balance line.
    // The lean is the balance line's tilt from the vertical across the skis (> 0 left): standing
    // across a side slope the balance line is already vertical, so there's none to angulate.
    const balanceTilt = Math.atan2(-up.x, up.y) * skiing; // from the slope normal
    this.root.getWorldQuaternion(scratchQ).invert();
    const vertical = scratchV.set(0, 1, 0).applyQuaternion(scratchQ);
    const tilt = (balanceTilt - Math.atan2(-vertical.x, vertical.y) * skiing) * skiing;
    // The legs incline further (no more than ANG_HIP_MAX from the snow's normal in all).
    let hipExtra = tilt * (ANG_HIPS - 1);
    const legTilt = balanceTilt + hipExtra;
    if (Math.abs(legTilt) > ANG_HIP_MAX) hipExtra = Math.sign(legTilt) * ANG_HIP_MAX - balanceTilt;
    if (hipExtra * tilt < 0) hipExtra = 0;
    const hipAlign = qa(Z_AXIS, hipExtra).multiply(align);
    const chestAlign = qa(Z_AXIS, tilt * (ANG_CHEST - 1)).multiply(align);
    // Counter-rotation (the chest facing down the fall line while the skis come round).
    const counter = (stance.counter ?? 0) * skiing;
    const hipHeight = (THIGH + SHIN) * (0.95 - 0.36 * c - 0.08 * back);
    // Hips over the boots on the snow; crouching sits them back a little.
    const hipBack = (0.04 + 0.16 * c) * (1 - 0.6 * skiing) + 0.1 * back;
    const pelvis = new Vector3(0, hipHeight, hipBack).applyQuaternion(hipAlign).add(feet);
    if (stance.sit) {
      // Hips on the seat (measured from the floor the boots stand on), sitting up straight.
      const { height, back: seatBack } = stance.sit;
      pelvis.lerp(new Vector3(0, height, seatBack), sit);
    }
    this.clearance.hips = pelvis.y;
    // Seated: leaning back a touch. Flying the drone: a little over the controller.
    const bend =
      (0.12 + 0.85 * c + 0.25 * f - 0.2 * back) * (1 - sit) - 0.06 * sit + (drone ? 0.1 : 0);
    this.chest.position.copy(pelvis);
    this.chest.quaternion
      .copy(chestAlign)
      .multiply(new Quaternion().setFromEuler(new Euler(-bend, stance.twist + counter, 0, 'YXZ')));
    this.chest.updateMatrix();
    if (drone) {
      this.head.rotation.set(-0.5, 0, 0); // watching the screen
    } else if (skiing > 0) {
      // A quiet head: eyes toward level (rolled back against the body's roll in the world,
      // within what a neck does), looking ahead rather than at the snow when bent forward, and
      // turned back from the counter-rotated chest toward where the skis are going.
      this.root.getWorldQuaternion(scratchQ);
      const right = scratchV.set(1, 0, 0).applyQuaternion(this.chest.quaternion);
      const roll = Math.asin(Math.max(-1, Math.min(1, right.applyQuaternion(scratchQ).y)));
      const level = Math.max(-HEAD_ROLL_MAX, Math.min(HEAD_ROLL_MAX, -HEAD_LEVEL * roll));
      this.head.rotation.set(
        Math.min(0.55, 0.5 * Math.max(0, bend)) * skiing,
        (-0.85 * counter + 0.15 * tilt) * skiing,
        level * skiing,
        'YXZ',
      );
    } else {
      this.head.rotation.set(0, 0, 0);
    }

    // Legs first (the hands keep clear of the thighs): hip to ankle, the knee bending forward,
    // and angulating, driven toward the inside of the turn (the inside knee more).
    const pelvisTurn = hipAlign
      .clone()
      .multiply(
        new Quaternion().setFromEuler(new Euler(0, stance.twist * 0.35 + counter * 0.3, 0)),
      );
    const hips: Vector3[] = [];
    const knees: Vector3[] = [];
    const joints = this.joints;
    joints.pelvis.copy(pelvis);
    joints.pelvisQ.copy(pelvisTurn);
    joints.chestQ.copy(this.chest.quaternion);
    for (let i = 0; i < 2; i++) {
      const side = i === 0 ? -1 : 1;
      const hip = new Vector3(side * 0.095, -0.03, 0).applyQuaternion(pelvisTurn).add(pelvis);
      const inside = Math.sign(tilt) === -side ? 1 : 0.5;
      const hint = new Vector3(-ANG_KNEES * inside * Math.sin(tilt), 0.2, -1);
      const knee = solveJoint(hip, ankles[i]!, THIGH, SHIN, hint);
      joints.hips[i]!.copy(hip);
      joints.knees[i]!.copy(knee);
      joints.ankles[i]!.copy(ankles[i]!);
      // The cuff follows the shin's forward / back lean in the ski's frame (it's stiff
      // sideways, so it only hinges fore and aft), within the boot's range of flex.
      const rig = i === 0 ? this.skis.left : this.skis.right;
      const shin = knee
        .clone()
        .applyMatrix4(inverse.copy(rig.group.matrix).invert())
        .sub(CUFF_PIVOT);
      const lean = Math.atan2(-shin.z, shin.y);
      // Set all three so no twist survives from the board path's quaternion (y/z stay 0 here).
      rig.cuff.rotation.set(-Math.min(Math.max(lean - CUFF_LEAN, -0.25), 0.55), 0, 0);
      hips.push(hip);
      knees.push(knee);
    }
    this.clearance.knees = knees[0]!.distanceTo(knees[1]!);

    // What the hands and elbows keep clear of: the torso and hips (in the chest's frame) and
    // the thighs.
    const toChest = inverse.copy(this.chest.matrix).invert();
    const keepOut = (p: Vector3, r: number): number => {
      let gap = Infinity;
      for (let pass = 0; pass < 2; pass++) {
        gap = Infinity;
        // Torso: a capsule, wider than deep (its scale), so measure in its own squashed frame.
        const local = p.clone().applyMatrix4(toChest);
        local.x /= 1.25;
        local.z /= 0.82;
        gap = Math.min(gap, pushOut(local, TORSO_A, TORSO_B, BODY_R.torso + r));
        gap = Math.min(gap, pushOut(local, HIPS_C, HIPS_C, BODY_R.hips + r));
        local.x *= 1.25;
        local.z *= 0.82;
        p.copy(local.applyMatrix4(this.chest.matrix));
        for (let k = 0; k < 2; k++)
          gap = Math.min(gap, pushOut(p, hips[k]!, knees[k]!, BODY_R.thigh + r));
      }
      return gap;
    };

    // Arms: shoulder to hand, elbows down and a little out.
    for (let i = 0; i < 2; i++) {
      const side = i === 0 ? -1 : 1;
      const shoulder = new Vector3(side * 0.2, 0.44, 0).applyMatrix4(this.chest.matrix);
      // armReach swings the hands forward and up (planting) or back past the hips (push).
      const r = stance.armReach;
      // On the snow the hands are in the ready position, up and forward of the hips ("holding
      // a tray"); otherwise they hang by the hips. Seated: hands on the thighs.
      const ready = new Vector3(
        side * (0.31 - 0.13 * c),
        0.2 + 0.1 * c + 0.22 * Math.max(r, 0),
        -0.4 - 0.08 * c - 0.3 * r,
      );
      const relaxed = new Vector3(
        side * (0.3 - 0.16 * c),
        0.08 + 0.18 * c + 0.22 * Math.max(r, 0),
        -0.3 - 0.12 * c - 0.3 * r,
      );
      // Tucked, the chest is folded over the knees, so "forward" in its frame is down: the
      // hands go out ahead along it instead, in front of the knees under the chin.
      const tuck = smoothstep(0.6, 1, c) * skiing;
      ready.y += 0.2 * tuck;
      ready.z += 0.16 * tuck;
      ready.x -= side * 0.04 * tuck;
      const handLocal = relaxed.lerp(ready, skiing).lerp(new Vector3(side * 0.17, 0.06, -0.3), sit); // seated: hands on the thighs
      // A pole plant: the hand reaches forward and out a little while the wrist flicks the tip
      // forward to the snow, then the body rides past the pole and the hand goes back.
      const plant = held ? 0 : (stance.plant?.[i] ?? 0) * (1 - sit);
      const reach =
        plant > 0 ? (plant < 0.4 ? smoothstep(0, 0.4, plant) : 1 - smoothstep(0.4, 1, plant)) : 0;
      const past = plant > 0 ? Math.sin(Math.PI * Math.max(0, (plant - 0.4) / 0.6)) : 0;
      handLocal.x += side * 0.08 * reach;
      handLocal.y -= 0.02 * reach + 0.05 * past;
      handLocal.z += -0.2 * reach + 0.22 * past;
      let hand: Vector3;
      if (drone) hand = this.controller.grips[i]!.clone().applyMatrix4(this.chest.matrix);
      else if (stance.grip) {
        // Holding bars or toggles; `lean` pulls the hand on the inside of a turn down.
        const pull = Math.max(0, -side * stance.lean) * GRIP_PULL;
        hand = new Vector3(side * stance.grip.x, stance.grip.y - pull, stance.grip.z);
      } else hand = handLocal.applyMatrix4(this.chest.matrix);
      // Leaning into a carve, the inside hand would go into the snow: like a real skier,
      // bring it up and forward over the snow, and never let a hand below HAND_CLEARANCE.
      const inside = held ? 0 : smoothstep(0.12, 0.5, side * up.x) * (1 - sit);
      if (!held) {
        hand.y += 0.12 * inside;
        hand.z -= 0.1 * inside;
        // Never into the jacket, the hips or a thigh.
        if (!this.snowboard) keepOut(hand, BODY_R.glove);
        hand.y = Math.max(hand.y, HAND_CLEARANCE * (1 - sit));
      }
      const elbowHint = new Vector3(side * 0.7, -1, 0.25)
        .applyQuaternion(this.chest.quaternion)
        .lerp(
          stance.grip ? new Vector3(side * 0.5, -0.6, -0.6) : new Vector3(side, -0.3, 0.6),
          1 - skiing,
        );
      const elbow = solveJoint(shoulder, hand, UPPER_ARM, FOREARM, elbowHint);
      // An elbow tucked in front of the chest would pass through it: out to the side.
      if (!drone && !this.snowboard) {
        keepOut(elbow, BODY_R.elbow);
        this.clearance.elbows[i] = keepOut(elbow.clone(), BODY_R.elbow);
      } else this.clearance.elbows[i] = 1;
      this.clearance.gloves[i] = held ? 1 : keepOut(hand.clone(), BODY_R.glove);
      joints.shoulders[i]!.copy(shoulder);
      joints.elbows[i]!.copy(elbow);

      const pole = this.poles[i]!;
      if (drone) {
        // Planted upright beside the boots, tips a little into the snow.
        pole.position.set(side * 0.42 + feet.x, POLE_TIP - 0.08, feet.z - 0.08);
        pole.rotation.set(0, 0, side * 0.06);
        this.clearance.hands[i] = hand.y;
        this.clearance.tips[i] = -0.08;
      } else {
        pole.position.copy(hand);
        // The inside pole swings out to the side; then either pole is swept back until its
        // tip clears the snow (it trails, lightly off it, rather than spearing in).
        const roll = side * (0.12 + 0.35 * inside) + stance.lean * 0.6;
        let sweep = stance.poleSweep;
        // Tip forward to the snow, then dragged back past the boots as you ride by it.
        if (plant > 0) sweep += (-0.6 - sweep) * reach + 0.5 * past;
        const planted = plant > 0.3 && plant < 0.65;
        const tip = new Vector3();
        for (let k = 0; k < 30; k++) {
          pole.rotation.set(-sweep, 0, roll);
          tip.set(0, -POLE_TIP, 0).applyEuler(pole.rotation).add(hand);
          if (tip.y >= (planted ? 0 : TIP_CLEARANCE) || stance.grip) break;
          sweep += 0.05;
        }
        this.clearance.hands[i] = hand.y;
        this.clearance.tips[i] = tip.y;
      }

      // The glove: closed round the pole's grip (turned about it to face the elbow), or on a
      // bare hand straight on from the forearm. Its gauntlet is on the forearm (the skin).
      const toElbow = elbow.clone().sub(hand).normalize();
      if (poles && !drone) {
        pole.updateMatrix();
        const d = toElbow.applyQuaternion(scratchQ.copy(pole.quaternion).invert()); // pole frame
        joints.palms[i]!.copy(FIST).applyMatrix4(pole.matrix);
        joints.hands[i] = (joints.hands[i] ?? new Quaternion())
          .copy(pole.quaternion)
          .multiply(scratchQ.setFromAxisAngle(Y_AXIS, Math.atan2(d.x, d.z)));
      } else {
        joints.palms[i]!.copy(hand).addScaledVector(toElbow, -PALM_REACH);
        joints.hands[i] = null;
      }
    }
    this.body.pose(joints);
    if (boardSeated) this.hangBoard(leadRig, stance.sit?.amount ?? 1);
  }

  /**
   * Riding a lift on a board: the rider sits in the normal seated pose with the lead foot
   * still strapped in and the back foot free. The board hangs off the lead boot the way
   * gravity takes it: its length runs across the chair under the foot, swung down about the
   * boot's toe–heel axis (tail down, since the lead binding is near the nose) as you sit.
   */
  private hangBoard(leadRig: SkiRig, sit: number): void {
    leadRig.group.updateMatrix();
    const regular = this.ridingRegular;
    this.placeBindings(regular);
    const rot = leadRig.group.quaternion
      .clone()
      .multiply(qa(Y_AXIS, -footYaw(this.boardAngles[0], regular)))
      .multiply(qa(X_AXIS, BOARD_HANG * sit));
    this.board.quaternion.copy(rot);
    // The lead binding (board-local (0, 0, −half)) stays under the lead boot.
    this.board.position
      .copy(leadRig.group.position)
      .sub(new Vector3(0, 0, -this.boardGeo.half).applyQuaternion(rot));
  }

  /**
   * Snowboard pose, built on the feet the stance puts on the bindings (`board-stance.ts`).
   * Three directions come apart that are one on skis: the **board** points along travel (nose
   * at −z), the **body** stands across it facing the toe edge, and the **gaze** looks down
   * the run. Here, in the board's frame:
   *
   * - the deck rolls onto its edge with the stance (`roll`, the balance edge) and kicks its
   *   nose up for an ollie press (sitting back, `foreAft < 0`), pivoting on the tail;
   * - the boots stand in the bindings at their angles, tipped with the deck; pushing, the
   *   back boot is out on the snow beside the toe edge (`pushAmount` of the way);
   * - the hips sit low over the board's centre (knees and ankles flexed), back over the heels
   *   on heelside and dropping the knees forward on toeside, lower as the edge comes up, and
   *   over the front foot when pushing;
   * - the knees bend toward each boot's toes, so they point over the toes (duck stance:
   *   front knee a little to the nose, back knee a little to the tail);
   * - the shoulders open toward the nose (more than the hips) and lead into the turn; pushing,
   *   the whole body turns to face down the board;
   * - the head turns off the shoulders back toward the nose, eyes a little down;
   * - no poles: the arms balance, the lead arm over the nose. Flying the drone, the hands hold
   *   its controller and the head bows to it.
   */
  private applyBoard(stance: Stance, up: Vector3): void {
    const geo = this.boardGeo;
    const regular = stanceIsRegular(stance.left, stance.right, this.ridingRegular);
    this.ridingRegular = regular;
    this.placeBindings(regular);
    const toe = toeSign(regular);
    const [fa, ba] = this.boardAngles;
    const leadPose = regular ? stance.left : stance.right;
    const backPose = regular ? stance.right : stance.left;
    const leadRig = regular ? this.skis.left : this.skis.right;
    const backRig = regular ? this.skis.right : this.skis.left;
    const length = this.boardSetup.length / 100;

    // Deck: rolled onto its edge (the low edge rests on the snow), nose kicked up for an
    // ollie press about the tail.
    const edge = Math.max(-BOARD_MAX_EDGE, Math.min(BOARD_MAX_EDGE, leadPose.roll));
    const press = BOARD_OLLIE_TILT * Math.max(0, -stance.foreAft);
    const qBoard = qa(Z_AXIS, edge).multiply(qa(X_AXIS, press));
    const lift =
      (geo.halfWidth + 0.03) * Math.abs(Math.sin(edge)) + Math.sin(press) * length * 0.45;
    this.board.quaternion.copy(qBoard);
    this.board.position.set(0, lift, 0);
    const onDeck = (x: number, z: number) =>
      new Vector3(x, 0, z).applyQuaternion(qBoard).add(this.board.position);

    // Boots. The lead one is always strapped in; the back one may be out pushing.
    const push = pushAmount(backPose, geo.halfWidth);
    const place = (rig: SkiRig, pose: SkiPose, free: number) => {
      const q = qBoard.clone().multiply(qa(Y_AXIS, pose.yaw));
      const pos = onDeck(pose.x, pose.z);
      if (free > 0) {
        // On the snow: sole down, flat, lifted through the stride and over the edge.
        const snow = new Vector3(pose.x, -BOOT_SOLE + pose.lift, pose.z);
        pos.lerp(snow, free);
        pos.y += 0.1 * Math.sin(Math.PI * free);
        q.slerp(qa(Y_AXIS, pose.yaw), free);
      }
      rig.group.quaternion.copy(q);
      rig.group.position.copy(pos);
      rig.group.updateMatrix();
    };
    place(leadRig, leadPose, 0);
    place(backRig, backPose, push);
    const ankles = [this.skis.left, this.skis.right].map((rig) =>
      new Vector3(0, ANKLE_HEIGHT, 0.03).applyMatrix4(rig.group.matrix),
    );
    const leadAnkle = regular ? ankles[0]! : ankles[1]!;

    // Edge load: > 0 riding the toe edge, < 0 the heel edge (the deck's +x lifts for roll > 0).
    const toeLoad = -toe * edge;
    const toes = Math.min(1, Math.max(0, toeLoad) / 0.7);
    const heels = Math.min(1, Math.max(0, -toeLoad) / 0.7);
    const c = stance.crouch;
    const f = stance.foreAft;

    // Hips: over the board's centre (over the front foot pushing), along the balance line.
    const centre = new Vector3(0, ANKLE_HEIGHT, 0).applyQuaternion(qBoard).add(this.board.position);
    centre.lerp(leadAnkle, 0.5 * push);
    const align = new Quaternion().setFromUnitVectors(Y_AXIS, up);
    const height = (THIGH + SHIN) * (0.82 - 0.36 * c) - 0.06 * heels - 0.04 * toes;
    const across = -0.04 - 0.1 * heels + 0.05 * toes + 0.06 * push; // + toward the toe edge
    const pelvis = new Vector3(toe * across, height, -0.07 * f + 0.04 * push)
      .applyQuaternion(align)
      .add(centre);

    // Facing: across the board at the toe edge, opened toward the nose (shoulders more than
    // hips), leading into the turn; pushing, turned to face down the board.
    const open = ((0.75 * fa + 0.25 * ba + 6) * Math.PI) / 180;
    const facing = (o: number) => Math.atan2(-toe * Math.cos(o), Math.sin(o));
    const lead = 0.3 * edge + 0.25 * Math.max(-0.8, Math.min(0.8, stance.twist));
    const chestYaw = lerpAngle(facing(open) + lead, facing(Math.PI / 2 - 0.6), push);
    const hipYaw = lerpAngle(facing(0.55 * open) + 0.5 * lead, facing(Math.PI / 2 - 0.9), push);
    // Toeside the knees drive forward and the chest stays tall over them; heelside folds a
    // little forward at the hips to balance sitting back.
    const bend = 0.22 + 0.5 * c * (1 - 0.5 * toes) - 0.1 * toes + 0.05 * heels;
    this.chest.position.copy(pelvis);
    this.chest.quaternion.copy(align).multiply(qa(Y_AXIS, chestYaw)).multiply(qa(X_AXIS, -bend));
    this.chest.updateMatrix();
    const drone = this.flyingDrone;
    const gaze = Math.max(-1.3, Math.min(1.3, -wrapAngle(chestYaw) * BOARD_GAZE));
    this.head.rotation.set(drone ? -0.5 : -0.12, drone ? 0 : gaze, 0, 'YXZ');
    const hips = align.clone().multiply(qa(Y_AXIS, hipYaw));
    const joints = this.joints;
    joints.pelvis.copy(pelvis);
    joints.pelvisQ.copy(hips);
    joints.chestQ.copy(this.chest.quaternion);

    for (let i = 0; i < 2; i++) {
      const side = i === 0 ? -1 : 1;
      const rig = i === 0 ? this.skis.left : this.skis.right;
      const ankle = ankles[i]!;
      // Legs: the knee bends toward the boot's toes, so it tracks over them.
      const hip = new Vector3(side * 0.1, -0.03, 0).applyQuaternion(hips).add(pelvis);
      const hint = new Vector3(0, 0, -1).applyQuaternion(rig.group.quaternion);
      hint.y += 0.15;
      const knee = solveJoint(hip, ankle, THIGH, SHIN, hint);
      joints.hips[i]!.copy(hip);
      joints.knees[i]!.copy(knee);
      joints.ankles[i]!.copy(ankle);
      this.boardKnees[i] = knee;
      this.boardHips[i] = hip;

      // Lock the boot cuff (the orange shaft) to the shin. The foot/sole stays planted in the
      // binding; the cuff hinges at the ankle to run up the shin, so the shaft never diverges
      // from the leg. Unlike the ski cuff (fore/aft hinge only), a soft snowboard boot follows
      // the shin in both planes, so the cuff's natural axis is pointed straight along the shin
      // (minimal rotation, no twist), clamped so an out-of-reach IK pose can't break it.
      const shinDir = knee
        .clone()
        .applyMatrix4(inverse.copy(rig.group.matrix).invert())
        .sub(CUFF_PIVOT)
        .normalize();
      scratchQ.setFromUnitVectors(CUFF_AXIS, shinDir);
      rig.cuff.quaternion.identity().rotateTowards(scratchQ, BOARD_CUFF_FLEX);

      // Arms (no poles): relaxed and bent, carried out over the board ends for balance. In the
      // chest's frame ±X runs along the board (the lead side toward the nose), −Z is
      // chest-forward and +Y up the spine. The lead arm is a touch higher, further out and
      // forward; the trailing arm quieter. Both rise with `armReach`, gather in a tuck, and
      // drift toward the toe side on toeside. Pushing they hang lower and closer.
      const shoulder = new Vector3(side * 0.2, 0.44, 0).applyMatrix4(this.chest.matrix);
      const isLead = regular === (i === 0);
      const ae = Math.abs(edge);
      const reach = Math.max(stance.armReach, 0);
      let hx = side * (0.33 - 0.04 * c - 0.1 * push);
      let hy = 0.12 - 0.1 * c + 0.26 * reach - 0.06 * push;
      let hz = -0.13 - 0.05 * c - 0.1 * (toes - heels);
      if (isLead) {
        hx += side * 0.06;
        hy += 0.05 + 0.12 * ae;
        hz -= 0.05;
      } else {
        hx -= side * 0.05;
        hy -= 0.03 + 0.05 * ae;
        hz += 0.05;
      }
      const hand = drone
        ? this.controller.grips[i]!.clone().applyMatrix4(this.chest.matrix)
        : new Vector3(hx, hy, hz).applyMatrix4(this.chest.matrix);
      if (!drone) hand.y = Math.max(hand.y, centre.y + 0.14); // never into the board or snow
      const elbowHint = new Vector3(side * 0.3, -0.7, 0.6).applyQuaternion(this.chest.quaternion);
      const elbow = solveJoint(shoulder, hand, UPPER_ARM, FOREARM, elbowHint);
      joints.shoulders[i]!.copy(shoulder);
      joints.elbows[i]!.copy(elbow);
      // The glove on the bare hand, straight on from the forearm.
      const armAxis = hand.clone().sub(elbow).normalize();
      joints.palms[i]!.copy(hand).addScaledVector(armAxis, PALM_REACH);
      joints.hands[i] = null;
      this.clearance.hands[i] = hand.y;
      this.clearance.tips[i] = 1;
    }
    this.body.pose(joints);
  }

  /** The boarder's knees and hips (left, right) after the last `apply` on a board. */
  readonly boardKnees: Vector3[] = [new Vector3(), new Vector3()];
  readonly boardHips: Vector3[] = [new Vector3(), new Vector3()];

  /** Where a foot is (its rig: boot position and heading) — for tests. */
  footRig(side: 'left' | 'right'): Group {
    return this.skis[side].group;
  }

  /** The deck and its bindings — for tests. */
  get boardGroup(): Group {
    return this.board;
  }
}

/**
 * Boot side profiles as (z, y): z along the ski (-z = toe), y up from the boot's sole.
 * A Mondopoint ~27 shell is ~31 cm long.
 */
const BOOT_SOLE_PROFILE: [number, number][] = [
  [-0.156, 0],
  [0.156, 0],
  [0.156, 0.03],
  [0.12, 0.03],
  [0.118, 0.024],
  [-0.12, 0.024],
  [-0.122, 0.03],
  [-0.156, 0.03],
];
const BOOT_SHELL_PROFILE: [number, number][] = [
  [-0.15, 0.022],
  [0.15, 0.022],
  [0.152, 0.07],
  [0.135, 0.12],
  [0.09, 0.15],
  [0.05, 0.155],
  [-0.03, 0.14],
  [-0.08, 0.11],
  [-0.12, 0.085],
  [-0.148, 0.06],
];
const BOOT_CUFF_PROFILE: [number, number][] = [
  [-0.035, 0.12],
  [0.12, 0.1],
  [0.135, 0.16],
  [0.105, 0.34],
  [-0.06, 0.345],
  [-0.075, 0.25],
];
const BOOT_STRAP_PROFILE: [number, number][] = [
  [-0.062, 0.3],
  [0.112, 0.3],
  [0.106, 0.335],
  [-0.066, 0.337],
];
/** Buckles on the outside: two over the instep, two up the cuff (y, z, tilt). */
const BOOT_BUCKLES: [number, number, number][] = [
  [0.11, -0.085, 0.6],
  [0.14, -0.035, 0.35],
  [0.21, -0.055, -0.15],
  [0.27, -0.065, -0.15],
];

/** A boot part: `profile` extruded `width` across the ski, centred, edges rounded. */
function bootPiece(profile: [number, number][], width: number, round: number): BufferGeometry {
  const shape = new Shape(profile.map(([z, y]) => new Vector2(z, y)));
  const g = new ExtrudeGeometry(shape, {
    depth: width - 2 * round,
    bevelEnabled: round > 0,
    bevelThickness: round,
    bevelSize: round * 0.8,
    bevelSegments: 2,
    curveSegments: 4,
  });
  // Shape (x, y) → skier (z, y); the extrusion runs along -x, so the basis keeps its
  // handedness (faces stay outward). Centred across the ski.
  g.applyMatrix4(
    new Matrix4()
      .makeBasis(new Vector3(0, 0, 1), new Vector3(0, 1, 0), new Vector3(-1, 0, 0))
      .setPosition(width / 2 - round, 0, 0),
  );
  // Smooth across the rounded edges (the bevels make the corners soft, not sharp).
  g.deleteAttribute('normal');
  g.deleteAttribute('uv');
  const smooth = mergeVertices(g, 1e-4);
  smooth.computeVertexNormals();
  return smooth;
}

/** The ski (its own vertex colours) and its binding: plate, toe and heel pieces, brake. */
function skiAndBindings(ski: BufferGeometry): BufferGeometry {
  const top = UNDERFOOT;
  const binding = { colour: 0x2b2d31, roughness: 0.45, metalness: 0.3 };
  return mergeParts([
    { geometry: ski, colour: null, roughness: 0.3 },
    { geometry: new BoxGeometry(0.072, 0.014, 0.42), at: place(0, top + 0.007, 0), ...binding },
    { geometry: new BoxGeometry(0.068, 0.045, 0.085), at: place(0, top + 0.035, -0.2), ...binding },
    { geometry: new BoxGeometry(0.07, 0.06, 0.11), at: place(0, top + 0.042, 0.19), ...binding },
    {
      geometry: new BoxGeometry(0.115, 0.008, 0.012),
      at: place(0, top + 0.02, 0.13),
      colour: 0xb8bcc2,
      roughness: 0.35,
      metalness: 0.8,
    },
  ]);
}
const DEFAULT_SKI = () => shared('ski', () => skiAndBindings(createSkiGeometry()));

const BUCKLE = { colour: 0xced4da, roughness: 0.3, metalness: 0.8 };
const buckleGeometry = () => shared('buckle', () => new BoxGeometry(0.03, 0.012, 0.04));
/** The buckles on the outside of a boot, on the shell (instep) or the cuff. */
const buckles = (side: -1 | 1, onCuff: boolean, origin: Vector3) =>
  BOOT_BUCKLES.filter(([y]) => y > 0.18 === onCuff).map(([y, z, tilt]) => ({
    geometry: buckleGeometry(),
    at: place(side * 0.058 - origin.x, BOOT_SOLE + y - origin.y, z - origin.z, tilt),
    ...BUCKLE,
  }));

/** A boot's sole, shell and instep buckles (ski frame). */
function bootShellGeometry(side: -1 | 1): BufferGeometry {
  return shared(`boot-${side}`, () =>
    mergeParts([
      {
        geometry: bootPiece(BOOT_SOLE_PROFILE, 0.1, 0.004),
        at: place(0, BOOT_SOLE, 0),
        colour: 0x2b2d31,
        roughness: 0.45,
        metalness: 0.3,
      },
      {
        geometry: bootPiece(BOOT_SHELL_PROFILE, 0.104, 0.012),
        at: place(0, BOOT_SOLE, 0),
        colour: 0x30353b,
        roughness: 0.35,
        metalness: 0.1,
      },
      ...buckles(side, false, ORIGIN),
    ]),
  );
}

/** A boot's cuff, power strap and cuff buckles (the cuff's frame, about the ankle rivets). */
function bootCuffGeometry(side: -1 | 1): BufferGeometry {
  const o = CUFF_PIVOT;
  return shared(`cuff-${side}`, () =>
    mergeParts([
      {
        geometry: bootPiece(BOOT_CUFF_PROFILE, 0.112, 0.012),
        at: place(-o.x, BOOT_SOLE - o.y, -o.z),
        colour: 0xe8590c,
        roughness: 0.45,
      },
      {
        geometry: bootPiece(BOOT_STRAP_PROFILE, 0.118, 0.004),
        at: place(-o.x, BOOT_SOLE - o.y, -o.z),
        colour: 0x2b2d31,
        roughness: 0.45,
        metalness: 0.3,
      },
      ...buckles(side, true, o),
    ]),
  );
}

/** A pole, its pivot at the grip: shaft, moulded grip, basket and wrist strap. */
function poleGeometry(): BufferGeometry {
  const grip = { colour: 0x212529, roughness: 0.8 };
  // The wrist strap: a loop from the top of the grip, round the back of the glove.
  const strap = new Matrix4().compose(
    new Vector3(0, 0.07, 0.03),
    new Quaternion().setFromEuler(new Euler(0, Math.PI / 2, -Math.PI / 2)),
    new Vector3(1, 1, 1),
  );
  return shared('pole', () =>
    mergeParts([
      {
        geometry: new CylinderGeometry(0.009, 0.006, 1.15, 6),
        at: place(0, -0.575, 0),
        colour: 0xadb5bd,
        roughness: 0.3,
        metalness: 0.8,
      },
      { geometry: poleGripGeometry(), ...grip },
      { geometry: new CylinderGeometry(0.045, 0.045, 0.006, 12), at: place(0, -1.05, 0), ...grip },
      { geometry: new TorusGeometry(0.04, 0.006, 4, 16, Math.PI), at: strap, ...grip },
    ]),
  );
}

/** Moulded pole grip: a finger-shaped barrel flaring to a rounded cap at the top. */
function poleGripGeometry(): BufferGeometry {
  const profile = [
    [0, -0.06],
    [0.011, -0.06],
    [0.016, -0.045],
    [0.0175, -0.02],
    [0.016, 0.01],
    [0.0175, 0.04],
    [0.019, 0.07],
    [0.024, 0.08],
    [0.022, 0.09],
    [0.012, 0.097],
    [0, 0.098],
  ].map(([r, y]) => new Vector2(r, y));
  return new LatheGeometry(profile, 14);
}

/** Boot sole above the base of the ski. */
const BOOT_SOLE = UNDERFOOT + 0.026;
/** The default jacket: deep teal. */
const JACKET = 0x0b7285;
/**
 * The code-built head's anchors (head-local m, `skier-head.ts`): the eyes' height (the
 * goggles' middle), the skull's top under the helmet, its half-width above the eyes and the
 * forehead's front; `margin` leaves room for padding.
 */
const HELMET_DROP = 0.013;
const FIT = { eyes: -0.002, crown: 0.094, halfWidth: 0.072, forehead: -0.084, margin: 1.03 };
/** Lowest a gloved hand goes above the snow, and a pole tip (m); pole grip to tip. */
const HAND_CLEARANCE = 0.42;
const TIP_CLEARANCE = 0.06;
/** The cuff's hinge (the ankle rivets), in the ski's frame; the cuff's built-in lean. */
const CUFF_PIVOT = new Vector3(0, ANKLE_HEIGHT, 0.03);
const CUFF_LEAN = 0.18;
/** The cuff's natural centreline at rest (leaning forward by `CUFF_LEAN`); aligned to the shin. */
const CUFF_AXIS = new Vector3(0, Math.cos(CUFF_LEAN), -Math.sin(CUFF_LEAN));
/** How far a snowboard boot cuff may bend from the shin before the ankle clamps it (rad). */
const BOARD_CUFF_FLEX = 1.1;
const ORIGIN = new Vector3();
const inverse = new Matrix4();
const scratchQ = new Quaternion();
const scratchV = new Vector3();
const closest = new Vector3();

/**
 * Keep `p` at least `r` from the segment a–b (a capsule's axis), pushing it straight out.
 * Returns how far clear it was before (< 0 = it was inside).
 */
function pushOut(p: Vector3, a: Vector3, b: Vector3, r: number): number {
  const ab = scratchV.copy(b).sub(a);
  const len2 = ab.lengthSq();
  const t = len2 > 0 ? Math.min(1, Math.max(0, closest.copy(p).sub(a).dot(ab) / len2)) : 0;
  closest.copy(a).addScaledVector(ab, t);
  const d = p.clone().sub(closest);
  const dist = d.length();
  if (dist < r) {
    if (dist < 1e-6) d.set(0, 0, -1);
    else d.divideScalar(dist);
    p.copy(closest).addScaledVector(d, r);
  }
  return dist - r;
}

/** Least crouch on the snow: ankles, knees and hips always a little flexed (athletic stance). */
const ATHLETIC_CROUCH = 0.22;
/**
 * Angulation: the hips lean this many times the balance line's lean across the skis (the legs
 * incline more, knees and hips inside the turn), up to `ANG_HIP_MAX` off the slope; the chest
 * only this share of it (it stays nearer upright, bent sideways at the hips).
 */
const ANG_HIPS = 1.3;
const ANG_HIP_MAX = 1.08;
const ANG_CHEST = 0.45;
/** How hard the inside knee drives toward the inside of the turn (the outside one half that). */
const ANG_KNEES = 0.7;
/** How far the head rolls back toward level against the body's roll (share, and at most). */
const HEAD_LEVEL = 0.8;
const HEAD_ROLL_MAX = 0.45;
/** A hand on a grip pulled down on the inside of a turn, per unit of `Stance.lean` (m). */
const GRIP_PULL = 0.35;
/** The torso capsule's axis and the hips' centre, in the chest's frame squashed round (see `keepOut`). */
const TORSO_A = new Vector3(0, 0.14, 0);
const TORSO_B = new Vector3(0, 0.42, 0);
const HIPS_C = new Vector3(0, 0.02, 0.012);
/** How far each of a skier's body parts reaches round its centreline (m), for the hands. */
const BODY_R = { torso: 0.15, hips: 0.15, thigh: 0.09, glove: 0.045, elbow: 0.058 };
const Y_AXIS = new Vector3(0, 1, 0);
const X_AXIS = new Vector3(1, 0, 0);
const Z_AXIS = new Vector3(0, 0, 1);
/** Snowboard pose tuning. */
const BOARD_MAX_EDGE = (58 * Math.PI) / 180;
/** How much the head turns off the shoulders back toward travel (0 = sideways, 1 = straight). */
const BOARD_GAZE = 0.75;
/** Nose-up tilt (rad) at a full tail-load ollie press. */
const BOARD_OLLIE_TILT = 0.3;
/** How far the board swings down off the lead boot seated on a lift (rad). */
const BOARD_HANG = 1.3;
/** The bindings' base on the deck's topsheet. */
const BOARD_TOP = UNDERFOOT + 0.009;
const qa = (axis: Vector3, angle: number) => new Quaternion().setFromAxisAngle(axis, angle);
const wrapAngle = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));
/** Blend two angles the short way round. */
const lerpAngle = (a: number, b: number, t: number) => a + wrapAngle(b - a) * t;

/**
 * Two-bone IK: where the middle joint goes so bones of length a and b join `from` to
 * `to`, bending toward `hint`. Out-of-reach targets straighten the limb.
 */
export function solveJoint(
  from: Vector3,
  to: Vector3,
  a: number,
  b: number,
  hint: Vector3,
): Vector3 {
  const offset = to.clone().sub(from);
  const d = Math.min(Math.max(offset.length(), Math.abs(a - b) + 1e-4), a + b - 1e-4);
  const along = offset.normalize();
  const proj = (a * a - b * b + d * d) / (2 * d);
  const h = Math.sqrt(Math.max(a * a - proj * proj, 0));
  const perp = hint.clone().addScaledVector(along, -hint.dot(along));
  if (perp.lengthSq() < 1e-8) perp.set(0, 0, -1);
  perp.normalize();
  return from.clone().addScaledVector(along, proj).addScaledVector(perp, h);
}
