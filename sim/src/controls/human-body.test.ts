import { Vector3 } from 'three/webgpu';
import { beforeAll, describe, expect, it } from 'vitest';

import { humanViewer, LOD_FAR } from './human-body';
import { useDiskSkiers } from './human-test-loader';
import { DEFAULT_OUTFIT, type Outfit } from './outfit';
import { SkierModel } from './ski-model';
import { HELMET, GOGGLES } from './skier-head';
import { initialStance, type Stance } from './ski-stance';

beforeAll(() => useDiskSkiers());

async function dressed(outfit: Partial<Outfit> = {}, setup?: (m: SkierModel) => void) {
  const model = new SkierModel();
  setup?.(model);
  model.setOutfit({ ...DEFAULT_OUTFIT, ...outfit });
  await model.human!.loaded;
  return model;
}

const seat = { amount: 1, height: 0.6, back: 0.48 };
const carving = (dir: number, extra: Partial<Stance> = {}): [Partial<Stance>, Vector3] => [
  { crouch: 0.4, lean: dir * 0.95, ...extra },
  new Vector3(dir * Math.sin(0.96), Math.cos(0.96), 0),
];
const POSES: [string, Partial<Stance>, Vector3?, ((m: SkierModel) => void)?][] = [
  ['standing', {}],
  ['tucked', { crouch: 1, poleSweep: 1.3 }],
  ['carving left', ...carving(1)],
  ['carving right', ...carving(-1)],
  ['counter-rotated', ...carving(1, { counter: 0.55, twist: 0.3 })],
  ['planting a pole', ...carving(-1, { plant: [0.35, 0] })],
  ['ploughing', { left: { ...initialStance().left, yaw: 0.3 }, crouch: 0.3 }],
  ['seated', { sit: seat, crouch: 0.62 }],
  ['flying the drone', {}, undefined, (m) => m.setFlyingDrone(true)],
  ['on a board', { crouch: 0.4 }, undefined, (m) => m.setSnowboard(true)],
  ['in a cabin', {}, undefined, (m) => m.setStowed(true)],
];

describe.each(['female', 'male'] as const)('MakeHuman skier (%s)', (body) => {
  let model: SkierModel;
  beforeAll(async () => {
    model = await dressed({ body });
  });

  const pose = (stance: Partial<Stance>, up?: Vector3, setup?: (m: SkierModel) => void) => {
    const m = new SkierModel();
    setup?.(m);
    m.setOutfit({ ...DEFAULT_OUTFIT, body });
    // Same body as the loaded one: the asset is cached, so this builds at once.
    return m.human!.loaded.then(() => {
      m.apply({ ...initialStance(), ...stance }, up);
      m.root.updateMatrixWorld(true);
      return m;
    });
  };

  it('replaces the code-built torso and legs, keeping our gloves', () => {
    model.apply(initialStance());
    expect(model.human!.isReady).toBe(true);
    expect(model.human!.root.visible).toBe(true);
    expect(model.body.upper.visible).toBe(false);
    expect(model.body.legs.visible).toBe(false);
    expect(model.body.forearms.visible).toBe(true);
  });

  it.each(POSES)(
    'puts its feet in our boots and its sleeves on our gloves (%s)',
    async (_, s, up, setup) => {
      const m = await pose(s, up, setup);
      const h = m.human!;
      for (let i = 0; i < 2; i++) {
        const foot = h.joint(i === 0 ? 'footL' : 'footR');
        expect(foot.distanceTo(m.joints.ankles[i]!)).toBeLessThan(0.04);
        // The wrist is 8 cm up the forearm from the glove's palm (where the gauntlet is).
        const hand = h.joint(i === 0 ? 'handL' : 'handR');
        const palm = m.joints.palms[i]!;
        expect(hand.distanceTo(palm)).toBeLessThan(0.15);
        expect(hand.distanceTo(palm)).toBeGreaterThan(0.04);
      }
    },
  );

  it.each(POSES)('keeps its elbows and hands out of its torso (%s)', async (_, s, up, setup) => {
    const m = await pose(s, up, setup);
    const h = m.human!;
    const hips = h.joint('hips');
    const neck = h.joint('neck');
    const axis = neck.clone().sub(hips);
    const len = axis.length();
    axis.normalize();
    const fromSpine = (p: Vector3) => {
      const d = p.clone().sub(hips);
      const t = Math.min(Math.max(d.dot(axis), 0), len);
      return d.sub(axis.clone().multiplyScalar(t)).length();
    };
    for (const role of ['lowerArmL', 'lowerArmR', 'handL', 'handR'] as const) {
      // Ribcage and waist under a jacket: ~11 cm round the spine.
      expect(fromSpine(h.joint(role))).toBeGreaterThan(0.11);
    }
  });

  it.each(POSES)('keeps the legs apart (%s)', async (_, s, up, setup) => {
    const m = await pose(s, up, setup);
    const h = m.human!;
    expect(h.joint('lowerLegL').distanceTo(h.joint('lowerLegR'))).toBeGreaterThan(0.14);
  });

  it('fits our helmet to its head: crown and forehead inside, goggles over the eyes', async () => {
    for (const [s, up] of [[{}], carving(1), [{ crouch: 1 }]] as [Partial<Stance>, Vector3?][]) {
      const m = await pose(s, up);
      const h = m.human!;
      const a = h.anchors!;
      const head = m.root.getObjectByName('head')!;
      head.updateWorldMatrix(true, false);
      const local = (offset: Vector3) =>
        head.worldToLocal(
          m.root.localToWorld(offset.clone().applyQuaternion(headQ(m)).add(h.headPos)),
        );
      // The shell is lowered on a real face (its mesh's offset in the head).
      const drop = head.children.find((c) => c.children.length)!.position.y;
      const inShell = (p: Vector3) =>
        Math.hypot(
          p.x / HELMET.rx,
          (p.y - HELMET.y - drop) / HELMET.ry,
          (p.z - HELMET.z) / HELMET.rz,
        );
      const crown = local(a.crown);
      const forehead = local(a.forehead);
      const eyes = local(a.eyes);
      expect(inShell(crown)).toBeLessThan(1);
      expect(inShell(forehead)).toBeLessThan(1);
      // The eyes behind the lens, at its height.
      expect(Math.abs(eyes.y - GOGGLES.y)).toBeLessThan(0.012);
      expect(eyes.z).toBeGreaterThan(HELMET.z - GOGGLES.rz);
      // The helmet's lower front edge comes down to the goggles: no forehead between.
      expect(forehead.y).toBeGreaterThan(GOGGLES.y + GOGGLES.half - 0.02);
    }
  });

  it('wears what the outfit says', async () => {
    const shown = (m: SkierModel) =>
      m
        .human!.visibleMeshes()
        .map((x) => x.name)
        .sort();
    const race = await dressed({ body, jacket: 'race', head: 'beanie' });
    race.apply(initialStance());
    expect(shown(race)).toEqual(
      ['brows', 'eyes', 'hat-beanie', 'lashes', 'skin', 'suit-race'].sort(),
    );
    expect(race.root.getObjectByName('head')!.visible).toBe(true);
    const shell = await dressed({ body, jacket: 'shell', pants: 'shell' });
    shell.apply(initialStance());
    expect(shown(shell)).toEqual([
      'brows',
      'eyes',
      'jacket-shell',
      'lashes',
      'pants-shell',
      'skin',
    ]);
  });

  it('dyes each garment its own colour, the jacket the player colour by default', async () => {
    const m = await dressed({ body, pantsColour: '#c92a2a' });
    m.setJacket('#1c7ed6');
    m.apply(initialStance());
    const colour = (name: string) =>
      (
        m.human!.visibleMeshes().find((x) => x.name === name)!.material as unknown as {
          color: { getHexString(): string };
        }
      ).color.getHexString();
    expect(colour('jacket-puffer')).toBe('1c7ed6');
    expect(colour('pants-puffer')).toBe('c92a2a');
    m.setOutfit({ ...m.currentOutfit, jacketColour: '#f2b705' });
    expect(colour('jacket-puffer')).toBe('f2b705');
  });

  it('draws a light version far away', async () => {
    const m = await dressed({ body });
    m.root.updateMatrixWorld(true);
    humanViewer.set(0, 1.6, 5);
    m.apply(initialStance());
    const near = m.human!.triangles;
    humanViewer.set(0, 1.6, LOD_FAR + 10);
    m.apply(initialStance());
    const far = m.human!.triangles;
    expect(m.human!.isFar).toBe(true);
    expect(far).toBeLessThan(near * 0.3);
    humanViewer.set(0, 0, 0);
  });

  it('first person: hidden, the code-built forearms on the grips', async () => {
    const m = await dressed({ body });
    m.setFirstPerson(true);
    m.apply(initialStance());
    expect(m.human!.root.visible).toBe(false);
    expect(m.body.forearms.visible).toBe(true);
    expect(m.body.upper.visible).toBe(false);
    m.setFirstPerson(false);
    expect(m.human!.root.visible).toBe(true);
  });

  it('only our gloves under its sleeves; the classic sleeves back in first person', async () => {
    const m = await dressed({ body });
    m.apply(initialStance());
    // Ours, fatter than its own, poked out through them and ringed the gauntlet in dark.
    expect(m.body.sleevesShown).toBe(false);
    m.setFirstPerson(true);
    expect(m.body.sleevesShown).toBe(true);
    m.setFirstPerson(false);
    m.setOutfit({ ...m.currentOutfit, body: 'classic' });
    expect(m.body.sleevesShown).toBe(true);
  });

  it('gathers its cuffs into our gauntlets', async () => {
    const m = await dressed({ body, jacket: 'shell' });
    m.apply(initialStance());
    m.root.updateMatrixWorld(true);
    // The sleeve's verts on the (cut-off) hand bone are drawn in round the wrist.
    let hands = 0;
    m.human!.root.traverse((o) => {
      if (/^(mixamorig[:_]?)?(left|right)hand$/i.test(o.name)) {
        hands++;
        expect(o.scale.x).toBeLessThan(0.6);
      }
    });
    expect(hands).toBe(2);
  });
});

function headQ(m: SkierModel) {
  return (m as unknown as { targets: { headQ: import('three').Quaternion } }).targets.headQ;
}
