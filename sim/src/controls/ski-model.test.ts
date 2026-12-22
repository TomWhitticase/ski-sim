import { Box3, Object3D, Quaternion, type SkinnedMesh, Vector3 } from 'three/webgpu';
import { describe, expect, it } from 'vitest';

import { createSkiGeometry, SkierModel, skiProfile } from './ski-model';
import { boardFeet, boardGeometry } from './board-stance';
import { DEFAULT_BOARD_SETUP } from './discipline';
import { initialStance, type Stance } from './ski-stance';

describe('skiProfile', () => {
  it('has a sidecut: narrower at the waist than at the shovel and tail', () => {
    const waist = skiProfile(0.48).halfWidth;
    expect(skiProfile(0.86).halfWidth).toBeGreaterThan(waist + 0.008);
    expect(skiProfile(0.06).halfWidth).toBeGreaterThan(waist + 0.004);
  });

  it('is flat underfoot with the tip turned up and a small tail kick', () => {
    expect(skiProfile(0.5).rise).toBe(0);
    expect(skiProfile(1).rise).toBeGreaterThan(0.05);
    expect(skiProfile(0).rise).toBeGreaterThan(0.015);
    expect(skiProfile(0).rise).toBeLessThan(skiProfile(1).rise);
  });
});

describe('createSkiGeometry', () => {
  it('points the top face up and the base face down', () => {
    const g = createSkiGeometry();
    const pos = g.getAttribute('position');
    const nrm = g.getAttribute('normal');
    const index = g.getIndex()!;
    // The first triangle of the first strip is on the top sheet; the base strip follows.
    const firstNormal = (tri: number) => {
      const i = index.getX(tri * 3);
      return new Vector3(nrm.getX(i), nrm.getY(i), nrm.getZ(i));
    };
    const trianglesPerStrip = 64 * 2;
    // Mid-ski, away from the curved ends.
    const mid = 32 * 2;
    expect(firstNormal(mid).y).toBeGreaterThan(0.9);
    expect(firstNormal(trianglesPerStrip + mid).y).toBeLessThan(-0.9);
    expect(pos.count).toBe(4 * 65 * 2);
  });
});

describe('solveJoint', () => {
  it('keeps both bone lengths and bends toward the hint', async () => {
    const { solveJoint } = await import('./ski-model');
    const hip = new Vector3(0, 1, 0);
    const ankle = new Vector3(0, 0.25, 0.05);
    const knee = solveJoint(hip, ankle, 0.43, 0.42, new Vector3(0, 0, -1));
    expect(knee.distanceTo(hip)).toBeCloseTo(0.43, 5);
    expect(knee.distanceTo(ankle)).toBeCloseTo(0.42, 5);
    expect(knee.z).toBeLessThan(0); // knee forward
  });

  it('straightens when the target is out of reach', async () => {
    const { solveJoint } = await import('./ski-model');
    const knee = solveJoint(
      new Vector3(0, 2, 0),
      new Vector3(0, 0, 0),
      0.43,
      0.42,
      new Vector3(0, 0, -1),
    );
    expect(knee.y).toBeCloseTo(2 - 0.43, 2);
  });
});

describe('SkierModel arms', () => {
  it.each([1, -1])('keeps hands and pole tips out of the snow in a deep carve (lean %i)', (dir) => {
    const model = new SkierModel();
    const stance = { ...initialStance(), crouch: 0.4, lean: dir * 0.95 };
    // Balance line tilted 55° into the turn, as in a hard carve.
    const up = new Vector3(dir * Math.sin(0.96), Math.cos(0.96), 0);
    model.apply(stance, up);
    for (const h of model.clearance.hands) expect(h).toBeGreaterThanOrEqual(0.4);
    for (const t of model.clearance.tips) expect(t).toBeGreaterThanOrEqual(0.05);
  });

  it('leaves the arms alone skiing straight', () => {
    const model = new SkierModel();
    model.apply(initialStance());
    const [l, r] = model.clearance.hands;
    expect(l).toBeCloseTo(r!, 5);
    expect(l).toBeGreaterThan(0.6);
  });
});

describe('SkierModel snowboard hands', () => {
  it("gloves a boarder's bare hands: each glove sits on its hand, straight on from the forearm", () => {
    const model = new SkierModel();
    model.setSnowboard(true);
    model.apply(initialStance());
    model.root.updateMatrixWorld(true);
    expect(model.body.forearms.visible).toBe(true);
    for (let i = 0; i < 2; i++) {
      const glove = centroid(handVertices(model, i));
      expect(glove.distanceTo(model.joints.palms[i]!)).toBeLessThan(0.02);
      // Straight wrist: the palm is on from the elbow through the hand.
      const arm = model.joints.palms[i]!.clone().sub(model.joints.elbows[i]!).normalize();
      expect(model.joints.palms[i]!.clone().sub(glove).dot(arm)).toBeLessThan(0.02);
    }
  });

  it('keeps the boarder hands above the board in a deep carve (both edges)', () => {
    for (const dir of [1, -1]) {
      const model = new SkierModel();
      model.setSnowboard(true);
      const up = new Vector3(dir * Math.sin(0.9), Math.cos(0.9), 0);
      model.apply({ ...initialStance(), crouch: 0.4 }, up);
      // Hands never drop into the deck/snow, and neither does any of the glove.
      for (const h of model.clearance.hands) expect(h).toBeGreaterThan(0.3);
      model.root.updateMatrixWorld(true);
      for (let i = 0; i < 2; i++)
        for (const v of handVertices(model, i)) expect(v.y).toBeGreaterThan(0.2);
    }
  });

  it('hides the boarder arms in first person (the upper body is gone)', () => {
    const model = new SkierModel();
    model.setSnowboard(true);
    model.setFirstPerson(true);
    model.apply(initialStance());
    expect(model.body.upper.visible).toBe(false);
    expect(model.body.forearms.visible).toBe(false);
    // A skier keeps their forearms and gloves (on the poles) in view.
    model.setSnowboard(false);
    expect(model.body.forearms.visible).toBe(true);
    expect(model.body.upper.visible).toBe(false);
  });
});

describe('SkierModel snowboard boot cuffs', () => {
  // The cuff's natural centreline at rest (leans forward by CUFF_LEAN = 0.18 rad), in boot-local.
  const CUFF_AXIS = new Vector3(0, Math.cos(0.18), -Math.sin(0.18));
  // How well each boot cuff points up its shin: dot of the cuff centreline (world) with the
  // ankle→knee direction, 1 = perfectly in line.
  const cuffAlignment = (model: SkierModel) => {
    model.root.updateMatrixWorld(true);
    const dots: number[] = [];
    (['left', 'right'] as const).forEach((sideName, i) => {
      const cuff = model.root.getObjectByName(`boot-cuff-${sideName}`)!;
      // The shin runs up from the ankle to the knee; so should the cuff.
      const shinUp = model.joints.knees[i]!.clone().sub(model.joints.ankles[i]!).normalize();
      const cuffUp = CUFF_AXIS.clone().applyQuaternion(cuff.getWorldQuaternion(new Quaternion()));
      dots.push(cuffUp.dot(shinUp));
    });
    return dots;
  };

  it.each([
    ['standing', 0.1, 2],
    ['heelside carve', 0.5, -48],
    ['toeside carve', 0.5, 48],
    ['deep crouch', 0.85, 4],
  ])('locks each boot cuff to the shin (%s)', (_name, crouch, leanDeg) => {
    const model = new SkierModel();
    model.setSnowboard(true);
    const a = (leanDeg * Math.PI) / 180;
    model.apply({ ...initialStance(), crouch }, new Vector3(Math.sin(a), Math.cos(a), 0));
    // Both cuffs run up their shin to within ~18° (cos 18° ≈ 0.95).
    for (const d of cuffAlignment(model)) expect(d).toBeGreaterThan(0.95);
  });

  it('tracks each knee over its toes, along the binding angle (not down the deck)', () => {
    // The foot's forward (toe) direction, flattened to the snow, in the skier frame.
    const toeFlat = (ski: Object3D) => {
      const d = new Vector3(0, 0, -1).applyQuaternion(ski.getWorldQuaternion(new Quaternion()));
      return new Vector3(d.x, 0, d.z).normalize();
    };
    // The horizontal direction the shin leads from the ankle (ankle→knee).
    const shinFlat = (model: SkierModel, sideName: 'left' | 'right') => {
      const i = sideName === 'left' ? 0 : 1;
      const lean = model.joints.knees[i]!.clone().sub(model.joints.ankles[i]!);
      return new Vector3(lean.x, 0, lean.z);
    };
    const boardSetup = (angleFront: number, angleBack: number) => ({
      stance: 'regular' as const,
      length: 156,
      waist: 252,
      radius: 8,
      flex: 6,
      angleFront,
      angleBack,
    });
    // All-mountain and a duck stance, neutral and a toeside traverse (where the shin has a clear
    // forward lean): every knee leads over its own toes to within ~30°, never down the board.
    for (const [front, back] of [
      [15, -6],
      [15, -15],
    ] as [number, number][]) {
      for (const [crouch, leanDeg] of [
        [0.25, 3],
        [0.3, 22],
      ] as [number, number][]) {
        const model = new SkierModel();
        model.setSnowboard(true);
        const setup = boardSetup(front, back);
        model.setBoardSetup(setup);
        const a = (leanDeg * Math.PI) / 180;
        // The feet come from the board stance (ski-stance puts them in the bindings).
        const feet = boardFeet(boardGeometry({ ...DEFAULT_BOARD_SETUP, ...setup }), -a, false, 0);
        model.apply(
          { ...initialStance(), ...feet, crouch },
          new Vector3(Math.sin(a), Math.cos(a), 0),
        );
        model.root.updateMatrixWorld(true);
        for (const sideName of ['left', 'right'] as const) {
          const ski = model.root.getObjectByName(`ski-${sideName}`)!;
          const lean = shinFlat(model, sideName).normalize();
          const toe = toeFlat(ski);
          // The knee leads over the toes (not down the deck's long axis, ±z).
          expect(lean.dot(toe)).toBeGreaterThan(0.86); // within ~30°
          expect(lean.dot(toe)).toBeGreaterThan(Math.abs(lean.z)); // over the toes, not the deck
        }
      }
    }
  });

  it('leaves no residual cuff twist after switching from board back to skis', () => {
    const model = new SkierModel();
    model.setSnowboard(true);
    model.apply({ ...initialStance(), crouch: 0.5 }, new Vector3(Math.sin(0.8), Math.cos(0.8), 0));
    // Back to skis: the cuff hinges fore/aft only, so no sideways (y/z) rotation should remain.
    model.setSnowboard(false);
    model.apply(initialStance());
    for (const sideName of ['left', 'right'] as const) {
      const cuff = model.root.getObjectByName(`boot-cuff-${sideName}`)!;
      expect(Math.abs(cuff.rotation.y)).toBeLessThan(1e-6);
      expect(Math.abs(cuff.rotation.z)).toBeLessThan(1e-6);
    }
  });
});

describe('SkierModel snowboard pose', () => {
  const geoFor = (stance: 'regular' | 'goofy') => boardGeometry({ ...DEFAULT_BOARD_SETUP, stance });
  /** A riding stance and its balance line for this edge (rad, > 0 lifts the +x edge). */
  const riding = (
    stance: 'regular' | 'goofy',
    { edge = 0, push = false, phase = 0, crouch = 0.1 } = {},
  ) => {
    const s: Stance = { ...initialStance(), ...boardFeet(geoFor(stance), edge, push, phase) };
    s.crouch = crouch;
    return { s, up: new Vector3(-Math.sin(edge), Math.cos(edge), 0) };
  };
  const model = (stance: 'regular' | 'goofy') => {
    const m = new SkierModel();
    m.setSnowboard(true, stance === 'regular');
    m.setBoardSetup({ ...DEFAULT_BOARD_SETUP, stance });
    return m;
  };
  const world = (m: SkierModel, name: string) => {
    m.root.updateMatrixWorld(true);
    return m.root.getObjectByName(name)!.getWorldPosition(new Vector3());
  };
  const toeDir = (m: SkierModel, side: 'left' | 'right') =>
    new Vector3(0, 0, -1).applyQuaternion(m.footRig(side).quaternion);
  const ankle = (m: SkierModel, side: 'left' | 'right') =>
    new Vector3(0, 0.2, 0.03).applyMatrix4(m.footRig(side).matrix);

  const cases = [
    ['flat', {}],
    ['heelside', { edge: 0.6, crouch: 0.5 }],
    ['toeside', { edge: -0.6, crouch: 0.5 }],
    ['tuck', { crouch: 1 }],
    ['push', { push: true, phase: 1.5 }],
  ] as const;

  for (const stance of ['regular', 'goofy'] as const) {
    for (const [name, opts] of cases) {
      // Goofy mirrors the edges: its toe edge is at −x.
      const o = stance === 'goofy' && 'edge' in opts ? { ...opts, edge: -opts.edge } : opts;
      it(`${stance} ${name}: knees over the toes, legs uncrossed, joints in range`, () => {
        const m = model(stance);
        const { s, up } = riding(stance, o);
        m.apply(s, up);
        m.root.updateMatrixWorld(true);
        (['left', 'right'] as const).forEach((side, i) => {
          const hip = m.boardHips[i]!;
          const knee = m.boardKnees[i]!;
          const a = ankle(m, side);
          const other = ankle(m, side === 'left' ? 'right' : 'left');
          // Each hip drives its own foot (no crossed legs). Pushing, the weight is over the
          // front foot, so check the order instead: the pushing leg's hip is on its side.
          if (name !== 'push') expect(hip.distanceTo(a)).toBeLessThan(hip.distanceTo(other));
          else {
            const t = stance === 'regular' ? 1 : -1;
            const otherHip = m.boardHips[1 - i]!;
            expect(Math.sign((hip.x - otherHip.x) * t)).toBe(Math.sign((a.x - other.x) * t));
          }
          // The knee is out ahead of the hip–ankle line toward that boot's toes...
          const bend = knee.clone().sub(hip.clone().lerp(a, 0.5));
          const toe = toeDir(m, side);
          expect(bend.dot(toe)).toBeGreaterThan(0.04);
          // ...and points over them, not along the board or sideways.
          const flat = new Vector3(bend.x, 0, bend.z).normalize();
          const flatToe = new Vector3(toe.x, 0, toe.z).normalize();
          expect(flat.dot(flatToe)).toBeGreaterThan(Math.cos((40 * Math.PI) / 180));
          // Knee angle (thigh to shin): bent, never locked straight or folded flat.
          const k = hip.clone().sub(knee).angleTo(a.clone().sub(knee)) * (180 / Math.PI);
          expect(k).toBeGreaterThan(name === 'tuck' ? 40 : 70);
          expect(k).toBeLessThan(165);
        });
      });
    }

    it(`${stance}: boots stand on their bindings, at the binding angles`, () => {
      const m = model(stance);
      const { s, up } = riding(stance, { edge: 0.4 });
      m.apply(s, up);
      const leadSide = stance === 'regular' ? 'left' : 'right';
      const backSide = stance === 'regular' ? 'right' : 'left';
      for (const [side, binding] of [
        [leadSide, 'binding-lead'],
        [backSide, 'binding-back'],
      ] as const) {
        const foot = m.footRig(side).getWorldPosition(new Vector3());
        const b = world(m, binding);
        expect(Math.hypot(foot.x - b.x, foot.z - b.z)).toBeLessThan(0.02);
        expect(Math.abs(foot.y - b.y)).toBeLessThan(0.03);
      }
      // The lead foot is at the nose (−z), the boots point at the toe edge.
      expect(m.footRig(leadSide).position.z).toBeLessThan(-0.2);
      const t = stance === 'regular' ? 1 : -1;
      expect(toeDir(m, leadSide).x * t).toBeGreaterThan(0.85);
    });

    it(`${stance}: sits back over the heels heelside, drives forward toeside`, () => {
      const t = stance === 'regular' ? 1 : -1;
      const hipsAt = (edge: number) => {
        const m = model(stance);
        const { s, up } = riding(stance, { edge: -t * edge, crouch: 0.4 });
        m.apply(s, up);
        return world(m, 'chest');
      };
      const toeside = hipsAt(0.6); // toe edge down: −t · edge lifts the heel edge
      const heelside = hipsAt(-0.6);
      expect(toeside.x * t - heelside.x * t).toBeGreaterThan(0.2);
    });

    it(`${stance}: pushing, the back boot is on the snow beside the toe edge, its binding empty`, () => {
      const m = model(stance);
      const { s, up } = riding(stance, { push: true, phase: 1 });
      m.apply(s, up);
      const backSide = stance === 'regular' ? 'right' : 'left';
      const foot = m.footRig(backSide).getWorldPosition(new Vector3());
      const t = stance === 'regular' ? 1 : -1;
      expect(foot.x * t).toBeGreaterThan(0.2); // out past the toe edge
      const b = world(m, 'binding-back');
      expect(Math.hypot(foot.x - b.x, foot.z - b.z)).toBeGreaterThan(0.2);
      // The body turns to face down the board (the chest's forward points at the nose).
      const chest = m.root.getObjectByName('chest')!;
      const fwd = new Vector3(0, 0, -1).applyQuaternion(chest.quaternion);
      expect(fwd.z).toBeLessThan(-0.5);
    });
  }

  it('hangs the board below the lead boot on a chairlift, not up past the chest', () => {
    const m = model('regular');
    const s = { ...initialStance(), sit: { amount: 1, height: 0.6, back: 0.48 }, crouch: 0.62 };
    m.apply(s);
    m.root.updateMatrixWorld(true);
    const board = m.boardGroup;
    const box = new Box3().setFromObject(board);
    const foot = m.footRig('left').getWorldPosition(new Vector3());
    expect(board.visible).toBe(true);
    expect(box.max.y).toBeLessThan(foot.y + 0.65); // only the short nose end rises past the boot
    expect(box.min.y).toBeLessThan(foot.y - 0.8); // the tail hangs down
    const lead = world(m, 'binding-lead');
    expect(lead.distanceTo(foot)).toBeLessThan(0.03); // still strapped to the lead foot
  });

  it('keeps the board under the rider flying the drone', () => {
    const m = model('regular');
    const { s, up } = riding('regular');
    m.apply(s, up);
    m.setFlyingDrone(true);
    expect(m.boardGroup.visible).toBe(true);
    const foot = m.footRig('left').getWorldPosition(new Vector3());
    expect(Math.abs(foot.z + geoFor('regular').half)).toBeLessThan(0.02);
  });
});

describe('SkierModel hands and joints', () => {
  const carve = (dir: number, extra: Partial<Stance> = {}) => {
    const model = new SkierModel();
    const up = new Vector3(dir * Math.sin(0.96), Math.cos(0.96), 0);
    model.apply({ ...initialStance(), crouch: 0.4, lean: dir * 0.95, ...extra }, up);
    return model;
  };
  const poses: [string, () => SkierModel][] = [
    ['standing', () => withStance({})],
    ['tucked', () => withStance({ crouch: 1, poleSweep: 1.3 })],
    ['leaning back', () => withStance({ foreAft: -1 })],
    ['leaning forward', () => withStance({ foreAft: 1 })],
    ['arms forward', () => withStance({ armReach: 1 })],
    ['arms back', () => withStance({ armReach: -1, crouch: 0.6 })],
    ['carving left', () => carve(1)],
    ['carving right', () => carve(-1)],
    ['carving counter-rotated', () => carve(1, { counter: 0.55, twist: 0.3 })],
    ['planting the left pole', () => carve(-1, { plant: [0.35, 0] })],
    ['planting the right pole', () => withStance({ plant: [0, 0.6], crouch: 0.5 })],
  ];
  function withStance(extra: Partial<Stance>): SkierModel {
    const model = new SkierModel();
    model.apply({ ...initialStance(), ...extra });
    return model;
  }

  it.each(poses)('keeps gloves and elbows out of the jacket, hips and thighs (%s)', (_, make) => {
    const { clearance } = make();
    for (const g of clearance.gloves) expect(g).toBeGreaterThanOrEqual(-1e-6);
    for (const e of clearance.elbows) expect(e).toBeGreaterThanOrEqual(-1e-6);
  });

  it.each(poses)('keeps the knees apart and the hips off the snow (%s)', (_, make) => {
    const { clearance } = make();
    // Two knees (0.078 m spheres) never meet, and the pelvis stays well up.
    expect(clearance.knees).toBeGreaterThan(0.17);
    expect(clearance.hips).toBeGreaterThan(0.45);
  });

  it('stands athletic on the snow: knees bent, hands up in front', () => {
    const model = new SkierModel();
    model.apply(initialStance());
    model.root.updateMatrixWorld(true);
    // Hands forward of the hips (−z is forward) and above them.
    const glove = centroid(handVertices(model, 0));
    expect(glove.z).toBeLessThan(-0.25);
    expect(glove.y).toBeGreaterThan(0.85);
  });

  it('closes each glove round its pole grip, the gauntlet on the forearm', () => {
    for (const make of [() => withStance({}), () => carve(1), () => withStance({ crouch: 1 })]) {
      const model = make();
      model.root.updateMatrixWorld(true);
      for (let i = 0; i < 2; i++) {
        const pole = model.root.getObjectByName(i === 0 ? 'pole-left' : 'pole-right')!;
        // The grip's axis runs through the fist.
        const glove = centroid(handVertices(model, i));
        const grip = pole.getWorldPosition(new Vector3());
        const along = new Vector3(0, 1, 0).applyQuaternion(
          pole.getWorldQuaternion(new Quaternion()),
        );
        const off = glove.clone().sub(grip);
        expect(off.addScaledVector(along, -off.dot(along)).length()).toBeLessThan(0.03);
        // The gauntlet sits on the line from the elbow to the palm, the sleeve's end inside it.
        const elbow = model.joints.elbows[i]!;
        const palm = model.joints.palms[i]!;
        const gauntlet = centroid(gauntletVertices(model, i));
        const axis = palm.clone().sub(elbow).normalize();
        const g = gauntlet.clone().sub(elbow);
        expect(g.clone().addScaledVector(axis, -g.dot(axis)).length()).toBeLessThan(0.005);
        expect(gauntlet.distanceTo(palm)).toBeLessThan(0.1);
      }
    }
  });

  it('gloves the hands holding the drone controller, in a cabin and on a glider', () => {
    const model = new SkierModel();
    model.setFlyingDrone(true);
    model.apply(initialStance());
    model.root.updateMatrixWorld(true);
    const grips = model.root.getObjectByName('drone-controller')!;
    expect(grips.visible).toBe(true);
    for (let i = 0; i < 2; i++) {
      const glove = centroid(handVertices(model, i));
      expect(glove.distanceTo(model.joints.palms[i]!)).toBeLessThan(0.02);
    }
    model.setFlyingDrone(false);
    for (const set of [() => model.setStowed(true), () => model.setPoleless(true)]) {
      set();
      model.apply(initialStance());
      model.root.updateMatrixWorld(true);
      expect(model.body.forearms.visible).toBe(true);
      for (let i = 0; i < 2; i++)
        expect(centroid(handVertices(model, i)).distanceTo(model.joints.palms[i]!)).toBeLessThan(
          0.02,
        );
    }
  });

  it('plants the pole tip at the snow mid-plant, then trails it clear', () => {
    const mid = withStance({ plant: [0.5, 0] });
    expect(mid.clearance.tips[0]).toBeLessThan(0.05);
    expect(mid.clearance.tips[0]).toBeGreaterThanOrEqual(0);
    const done = withStance({ plant: [0.95, 0] });
    expect(done.clearance.tips[0]).toBeGreaterThanOrEqual(0.05);
  });
});

describe('SkierModel skinned body', () => {
  const carving = (dir: number, extra: Partial<Stance> = {}) => {
    const model = new SkierModel();
    const up = new Vector3(dir * Math.sin(0.96), Math.cos(0.96), 0);
    model.apply({ ...initialStance(), crouch: 0.4, lean: dir * 0.95, ...extra }, up);
    return model;
  };
  const posed = (extra: Partial<Stance>, setup?: (m: SkierModel) => void) => {
    const model = new SkierModel();
    setup?.(model);
    model.apply({ ...initialStance(), ...extra });
    return model;
  };
  const seat = { amount: 1, height: 0.6, back: 0.48 };
  const poses: [string, () => SkierModel][] = [
    ['standing', () => posed({})],
    ['tucked', () => posed({ crouch: 1, poleSweep: 1.3 })],
    ['carving left', () => carving(1)],
    ['carving right', () => carving(-1)],
    ['counter-rotated', () => carving(1, { counter: 0.55, twist: 0.3 })],
    ['planting a pole', () => carving(-1, { plant: [0.35, 0] })],
    ['arms back', () => posed({ armReach: -1, crouch: 0.6 })],
    ['seated', () => posed({ sit: seat, crouch: 0.62 })],
    ['flying the drone', () => posed({}, (m) => m.setFlyingDrone(true))],
    ['on a board', () => posed({ crouch: 0.4 }, (m) => m.setSnowboard(true))],
  ];

  /** Rest-pose vertices of the legs at a height (a ring round the limb), skinned. */
  const legRing = (model: SkierModel, i: number, y: number) => {
    const pos = model.body.legs.geometry.getAttribute('position');
    const sx = i === 0 ? -1 : 1;
    return skinned(
      model.body.legs,
      (k) => Math.abs(pos.getY(k) - y) < 1e-6 && pos.getX(k) * sx > 0,
    );
  };

  it.each(poses)('keeps the knees round, not pinched or ballooned (%s)', (_, make) => {
    const model = make();
    model.root.updateMatrixWorld(true);
    for (let i = 0; i < 2; i++) {
      const ring = legRing(model, i, -0.03 - 0.43);
      expect(ring.length).toBeGreaterThan(10);
      const knee = model.joints.knees[i]!;
      // The knee ring's radius at rest is ~0.076.
      for (const v of ring) {
        expect(v.distanceTo(knee)).toBeGreaterThan(0.06);
        expect(v.distanceTo(knee)).toBeLessThan(0.076 * 1.65);
      }
    }
  });

  it.each(poses)('ends the pants in a bell over the boot cuff (%s)', (_, make) => {
    const model = make();
    model.root.updateMatrixWorld(true);
    for (let i = 0; i < 2; i++) {
      const hemY = -0.03 - (0.43 + 0.42 - 0.115);
      const hem = centroid(legRing(model, i, hemY));
      const ankle = model.joints.ankles[i]!;
      const knee = model.joints.knees[i]!;
      // On the shin, 11.5 cm up from the ankle (over the cuff's top), within a centimetre.
      const want = ankle.clone().addScaledVector(knee.clone().sub(ankle).normalize(), 0.115);
      expect(hem.distanceTo(want)).toBeLessThan(0.012);
    }
  });

  it.each(poses)('joins the sleeve and forearm with no seam at the elbow (%s)', (_, make) => {
    const model = make();
    model.root.updateMatrixWorld(true);
    const { upper, forearms } = model.body;
    const up = upper.geometry.getAttribute('position');
    const fa = forearms.geometry.getAttribute('position');
    const key = (a: typeof up, k: number) =>
      `${a.getX(k).toFixed(5)},${a.getY(k).toFixed(5)},${a.getZ(k).toFixed(5)}`;
    const shared = new Map<string, number>();
    for (let k = 0; k < up.count; k++) shared.set(key(up, k), k);
    let matched = 0;
    for (let k = 0; k < fa.count; k++) {
      const j = shared.get(key(fa, k));
      if (j === undefined) continue;
      matched++;
      const a = upper.getVertexPosition(j, new Vector3());
      const b = forearms.getVertexPosition(k, new Vector3());
      expect(a.distanceTo(b)).toBeLessThan(1e-5);
    }
    expect(matched).toBeGreaterThanOrEqual(2 * 18);
  });

  it.each(poses)('keeps the forearms and gloves out of the torso (%s)', (_, make) => {
    const model = make();
    model.root.updateMatrixWorld(true);
    const { pelvis, chestQ } = model.joints;
    const toChest = new Quaternion().copy(chestQ).invert();
    const a = new Vector3(0, 0.14, 0);
    const b = new Vector3(0, 0.42, 0);
    let worst = Infinity;
    for (const v of skinned(model.body.forearms)) {
      // The torso as `keepOut` sees it: a capsule, wider than deep.
      const p = v.clone().sub(pelvis).applyQuaternion(toChest);
      p.x /= 1.25;
      p.z /= 0.82;
      const t = Math.max(0, Math.min(1, p.clone().sub(a).dot(b.clone().sub(a)) / 0.28 ** 2));
      worst = Math.min(worst, p.distanceTo(a.clone().lerp(b, t)) - 0.15);
    }
    expect(worst).toBeGreaterThan(-0.015);
  });
});

/** The skinned vertices of a mesh (in the model root's frame, which is the world here). */
function skinned(mesh: SkinnedMesh, keep?: (i: number) => boolean): Vector3[] {
  const out: Vector3[] = [];
  const n = mesh.geometry.getAttribute('position').count;
  for (let i = 0; i < n; i++)
    if (!keep || keep(i)) out.push(mesh.getVertexPosition(i, new Vector3()));
  return out;
}

const boneIndex = (model: SkierModel, name: string) =>
  model.body.bones.findIndex((b) => b.name === name);

/** Vertices skinned to one bone alone. */
function onBone(
  model: SkierModel,
  mesh: SkinnedMesh,
  bone: string,
  extra?: (i: number) => boolean,
) {
  const b = boneIndex(model, bone);
  const index = mesh.geometry.getAttribute('skinIndex');
  const weight = mesh.geometry.getAttribute('skinWeight');
  return skinned(
    mesh,
    (i) => index.getX(i) === b && weight.getX(i) > 0.999 && (!extra || extra(i)),
  );
}

/** A glove's mitt (palm, knuckles, thumb), skinned. */
function handVertices(model: SkierModel, i: number): Vector3[] {
  return onBone(model, model.body.forearms, `hand-${i === 0 ? 'left' : 'right'}`);
}

/** A glove's gauntlet: the glove-coloured part rigid on the forearm. */
function gauntletVertices(model: SkierModel, i: number): Vector3[] {
  const tint = model.body.forearms.geometry.getAttribute('tint');
  const glove = tint.getX(
    // The first hand vertex has the glove's colour.
    (() => {
      const b = boneIndex(model, `hand-${i === 0 ? 'left' : 'right'}`);
      const index = model.body.forearms.geometry.getAttribute('skinIndex');
      for (let k = 0; k < index.count; k++) if (index.getX(k) === b) return k;
      return 0;
    })(),
  );
  return onBone(
    model,
    model.body.forearms,
    `forearm-${i === 0 ? 'left' : 'right'}`,
    (k) => Math.abs(tint.getX(k) - glove) < 1e-6 && tint.getW(k) === 0,
  );
}

function centroid(points: Vector3[]): Vector3 {
  const c = new Vector3();
  for (const p of points) c.add(p);
  return c.divideScalar(Math.max(points.length, 1));
}
