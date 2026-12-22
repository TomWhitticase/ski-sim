import { writeFileSync } from 'node:fs';

import { type Page, test } from '@playwright/test';

// Player look-and-motion review (report: issue #23). Drives the skier into each situation for
// real (physics, keys), then either freezes it and renders it from fixed angles round the body,
// or steps the controller in-page at a fixed 1/60 s and grabs a frame every few steps (filmstrips:
// a Playwright round trip is too slow to catch motion). Not part of the normal run:
//
//   PLAYER_REPORT=base SIM_PORT=5196 npx playwright test e2e/player-report.spec.ts
//   PLAYER_REPORT=proto PLAYER=all SIM_PORT=5196 npx playwright test e2e/player-report.spec.ts -g carve
//
// writes <PLAYER_OUT or test-results/player-report>/<PLAYER_REPORT>/<shot>.png. `PLAYER` is passed
// as `?player=` (the dev-only prototype flags in src/controls/player-flags.ts).
// EXPERIMENT (#36): the same review for premade rigged bodies (?skier=<name>):
//   SKIER=rocketbox-m SKIER_OUT=../../realistic-skier-shots/raw SIM_PORT=5202 \
//     npx playwright test e2e/realistic-skier.spec.ts
// writes <SKIER_OUT>/<SKIER or 'current'>/<shot>.png.
const VARIANT = process.env.SKIER ?? (process.env.SKIER_OUT ? 'current' : undefined);
test.skip(!VARIANT, 'set SKIER=<name> (or SKIER_OUT) to render the rigged-skier review');

const OUT = `${process.env.SKIER_OUT ?? 'test-results/realistic-skier'}/${VARIANT}`;
const PLAYER = process.env.SKIER
  ? `&skier=${process.env.SKIER}${process.env.SKIER_FLAGS ?? ''}`
  : '';
const FLAT = 'at=45.28856,6.5752,1900&heading=90&pitch=-5'; // the frozen lake
// A 21° slope above the village whose fall line points to bearing ~27°.
const SLOPE = 'at=45.2830,6.5760,2500&heading=27&pitch=-10'; // below the snow: placed on it
const FALL = 27;
// Loze (red, Courchevel): a groomed run with a steady ~17° grade for 300 m, heading ~69°.
const PISTE = 'at=45.41218,6.62596,1900&heading=69&pitch=-8';
const PISTE_HEADING = 69;
const CHAIR = 'at=45.295119,6.577488,2256&heading=108&pitch=-5'; // beside Cascades' bottom
const GONDOLA = 'at=45.2877102,6.5831979,2352&heading=133&pitch=-5'; // near the Moraine base

interface Opts {
  view?: 'chase' | 'first-person';
  mode?: string;
  board?: boolean;
}

async function enter(page: Page, query: string, opts: Opts = {}) {
  await page.addInitScript(
    ({ view, mode, board }) => {
      Object.defineProperty(Document.prototype, 'pointerLockElement', {
        get: () => document.querySelector('#scene'),
      });
      localStorage.setItem('ski-sim.mode', mode);
      localStorage.setItem('ski-sim.view', view);
      localStorage.setItem('ski-sim.discipline', board ? 'snowboard' : 'ski');
      localStorage.setItem(
        'ski-sim.labels',
        JSON.stringify({
          lift: false,
          peak: false,
          restaurant: false,
          airfield: false,
          pistes: false,
        }),
      );
      localStorage.setItem('ski-sim.time-of-day', JSON.stringify({ time: 11.5, rate: 0 }));
    },
    { view: opts.view ?? 'chase', mode: opts.mode ?? 'ski', board: !!opts.board },
  );
  await page.addInitScript(HELPERS);
  await page.goto(`/?resort=les-3-vallees&${query}${PLAYER}`);
  await page.waitForFunction(() => (window.__sim?.frames ?? 0) > 10, null, { timeout: 90_000 });
  await page.evaluate(() => document.dispatchEvent(new Event('pointerlockchange')));
  await page.addStyleTag({
    content:
      '#hud, #labels, .world-label, #click-to-play, #toasts, .notice { visibility: hidden !important; }',
  });
  await page.waitForTimeout(800);
  // The rigged body loads asynchronously: wait for it.
  if (PLAYER)
    await page.waitForFunction(
      () =>
        (window.__sim as unknown as { ski: { model: { rig: { isReady: boolean } | null } } }).ski
          .model.rig?.isReady,
      null,
      { timeout: 30_000 },
    );
}

/**
 * In-page helpers (window.__pr), so freezing, stepping and camera placement happen on one
 * frame with no round trip.
 */
const HELPERS = () => {
  type V3 = { x: number; y: number; z: number };
  type Obj = {
    matrixWorld: { elements: number[] };
    updateMatrixWorld(f: boolean): void;
    getWorldPosition(v: V3): V3;
  };
  type Cam = {
    position: V3 & { set(x: number, y: number, z: number): void };
    up: { set(x: number, y: number, z: number): void };
    lookAt(x: number, y: number, z: number): void;
    updateMatrixWorld(f: boolean): void;
    fov: number;
    updateProjectionMatrix(): void;
  };
  type Ctl = { update?: (dt: number, input: unknown) => unknown };
  const sim = () => window.__sim as unknown as Record<string, unknown>;
  const KEYS = ['ski', 'ride', 'fly', 'glider', 'sled', 'lifts'];
  const originals = new Map<string, Ctl['update']>();
  /** Track-camera basis, fixed at the start of a filmstrip. */
  let basis: { rx: number; rz: number; bx: number; bz: number } | null = null;
  const pr = {
    target: 'ski.skier',
    obj(): Obj {
      return new Function('s', `return s.${pr.target};`)(sim()) as Obj;
    },
    freeze() {
      const s = sim();
      for (const k of KEYS) {
        const c = s[k] as Ctl | undefined;
        if (!c) continue;
        if (!originals.has(k)) originals.set(k, Object.getPrototypeOf(c).update);
        c.update = () => false;
      }
    },
    unfreeze() {
      const s = sim();
      for (const k of KEYS) delete (s[k] as Ctl | undefined)?.update;
    },
    /** Advance the skier `n` fixed steps (frozen in between). */
    step(n: number, dt = 1 / 60) {
      const s = sim();
      const ski = s.ski as Ctl;
      const update = originals.get('ski') ?? Object.getPrototypeOf(ski).update;
      for (let i = 0; i < n; i++) update!.call(ski, dt, s.input);
    },
    /** Step until `until` holds (at most `max` steps). */
    stepUntil(until: string, max = 600) {
      const ok = new Function('ski', `return (${until});`) as (a: unknown) => boolean;
      const ski = sim().ski;
      for (let i = 0; i < max && !ok(ski); i++) pr.step(1);
    },
    /** Fix the track camera's frame to the skier's current heading of travel (or skis). */
    setBasis(heading?: number) {
      const o = pr.obj();
      o.updateMatrixWorld(true);
      const e = o.matrixWorld.elements;
      let rx = e[0]!,
        rz = e[2]!,
        bx = e[8]!,
        bz = e[10]!;
      if (heading !== undefined) {
        const h = (heading * Math.PI) / 180; // bearing from north; world -z is north
        bx = -Math.sin(h);
        bz = Math.cos(h);
        rx = Math.cos(h);
        rz = Math.sin(h);
      }
      const l = Math.hypot(rx, rz) || 1,
        m = Math.hypot(bx, bz) || 1;
      basis = { rx: rx / l, rz: rz / l, bx: bx / m, bz: bz / m };
    },
    clearBasis() {
      basis = null;
    },
    /** Camera at (x right, z back, y up) metres in the skier's (flattened) frame. */
    cam(x: number, z: number, y: number, look: number, fov?: number) {
      const s = sim();
      const o = pr.obj();
      o.updateMatrixWorld(true);
      const e = o.matrixWorld.elements;
      const fr =
        basis ??
        (() => {
          const l = Math.hypot(e[0]!, e[2]!) || 1,
            m = Math.hypot(e[8]!, e[10]!) || 1;
          return { rx: e[0]! / l, rz: e[2]! / l, bx: e[8]! / m, bz: e[10]! / m };
        })();
      const ox = e[12]!,
        oy = e[13]!,
        oz = e[14]!;
      const cam = s.camera as Cam;
      cam.position.set(ox + fr.rx * x + fr.bx * z, oy + y, oz + fr.rz * x + fr.bz * z);
      cam.up.set(0, 1, 0);
      cam.lookAt(ox, oy + look, oz);
      if (fov) {
        cam.fov = fov;
        cam.updateProjectionMatrix();
      }
      cam.updateMatrixWorld(true);
    },
    /** The skier's centre on screen (CSS px), for cropping filmstrip frames. */
    screen(y = 0.9) {
      const s = sim();
      const o = pr.obj();
      const e = o.matrixWorld.elements;
      const cam = s.camera as unknown as {
        matrixWorldInverse: { elements: number[] };
        projectionMatrix: { elements: number[] };
        updateMatrixWorld(f: boolean): void;
      };
      cam.updateMatrixWorld(true);
      const p = [e[12]! + e[4]! * y, e[13]! + e[5]! * y, e[14]! + e[6]! * y, 1];
      const mul = (m: number[], v: number[]) =>
        [0, 1, 2, 3].map(
          (r) => m[r]! * v[0]! + m[4 + r]! * v[1]! + m[8 + r]! * v[2]! + m[12 + r]! * v[3]!,
        );
      const c = mul(cam.projectionMatrix.elements, mul(cam.matrixWorldInverse.elements, p));
      return {
        x: ((c[0]! / c[3]! + 1) / 2) * innerWidth,
        y: ((1 - c[1]! / c[3]!) / 2) * innerHeight,
      };
    },
    /** Wait for `n` rendered frames. */
    frames(n = 2) {
      return new Promise<void>((resolve) => {
        const tick = () => (--n <= 0 ? resolve() : requestAnimationFrame(tick));
        requestAnimationFrame(tick);
      });
    },
    /** Resolve on the first frame where `until` holds, then freeze everything. */
    freezeWhen(until: string, timeout = 8000) {
      const ok = new Function('ski', 's', `return (${until});`) as (
        a: unknown,
        b: unknown,
      ) => boolean;
      const t0 = performance.now();
      return new Promise<void>((resolve) => {
        const check = () => {
          const s = sim();
          if (!ok(s.ski, s) && performance.now() - t0 < timeout)
            return requestAnimationFrame(check);
          pr.freeze();
          resolve();
        };
        requestAnimationFrame(check);
      });
    },
  };
  (window as unknown as { __pr: typeof pr }).__pr = pr;
};

const pr = <T>(page: Page, fn: string) =>
  page.evaluate(`(async (pr) => (${fn}))(window.__pr)`) as Promise<T>;

type Angle = keyof typeof ANGLES;
/** [x right, z back, y up, look height, fov] round the skier. */
const ANGLES = {
  behind: [0, 3.6, 1.5, 0.85, 50],
  side: [3.6, 0, 1.0, 0.85, 50],
  left: [-3.6, 0, 1.0, 0.85, 50],
  front: [0, -3.6, 1.1, 0.85, 50],
  'three-quarter': [2.5, -2.4, 1.5, 0.85, 50],
  above: [0.3, 0.01, 4.2, 0.6, 50],
  head: [0.35, -1.0, 1.55, 1.35, 40],
  hands: [0.9, -1.1, 1.1, 0.8, 45],
  // Close-ups of the hands and joints from several sides (the hand/joint audit).
  'hands-left': [-0.9, -1.1, 1.1, 0.8, 45],
  'hands-behind': [0.7, 1.0, 1.35, 0.9, 45],
  'hands-top': [0.3, -0.45, 1.95, 0.85, 50],
  elbow: [1.05, 0.25, 1.3, 1.05, 40],
  knees: [0.75, -0.85, 0.75, 0.5, 45],
  'knees-side': [1.15, 0.05, 0.6, 0.45, 45],
  boots: [0.7, -0.9, 0.45, 0.18, 45],
  far: [6, -6, 2.5, 0.85, 50],
} as const;

async function shoot(page: Page, name: string, angles: Angle[]) {
  for (const angle of angles) {
    const [x, z, y, look, fov] = ANGLES[angle];
    await pr(page, `pr.cam(${x}, ${z}, ${y}, ${look}, ${fov})`);
    await pr(page, 'pr.frames(3)');
    await page.screenshot({ path: `${OUT}/${name}__${angle}.png` });
  }
}

/** The game's own camera, as the player sees it. */
async function asPlayed(page: Page, name: string) {
  await pr(page, 'pr.frames(3)');
  await page.screenshot({ path: `${OUT}/${name}__game.png` });
}

/**
 * A filmstrip: `count` frames, `every` fixed steps apart, with the camera at `angle` in a frame
 * fixed at the start (heading of travel), or the game's own camera ('game'). Frames are
 * cropped round the skier (`crop` px wide, `h` high).
 */
export async function filmstrip(
  page: Page,
  name: string,
  count: number,
  every: number,
  angle: Angle | 'game',
  /** Fixed camera frame (bearing, deg), or null to follow the skis round. */
  heading: number | null,
  crop: [number, number] = [520, 600],
  between?: (i: number) => Promise<void>,
) {
  if (heading !== null) await pr(page, `pr.setBasis(${heading})`);
  const log: unknown[] = [];
  for (let i = 0; i < count; i++) {
    if (between) await between(i);
    if (i > 0) await pr(page, `pr.step(${every})`);
    if (angle !== 'game') {
      const [x, z, y, look, fov] = ANGLES[angle];
      await pr(page, `pr.cam(${x}, ${z}, ${y}, ${look}, ${fov})`);
    }
    await pr(page, 'pr.frames(3)');
    const c = await pr<{ x: number; y: number }>(page, 'pr.screen(0.85)');
    const [w, h] = crop;
    const x = Math.round(Math.min(Math.max(c.x - w / 2, 0), 1600 - w));
    const y = Math.round(Math.min(Math.max(c.y - h / 2, 0), 900 - h));
    await page.screenshot({
      path: `${OUT}/strip-${name}-${String(i).padStart(2, '0')}.png`,
      clip: { x, y, width: w, height: h },
    });
    log.push(
      await pr(
        page,
        `(() => { const s = window.__sim.ski; const st = s.stance; return { t: ${i * every} / 60,
          speed: +s.contact.speed.toFixed(2), edgeDeg: +(s.contact.edge * 57.3).toFixed(1),
          sideslip: +s.contact.sideslip.toFixed(2), airborne: s.airborne,
          rollDeg: +(st.left.roll * 57.3).toFixed(1), crouch: +st.crouch.toFixed(2),
          turnRate: +s.turnRate.toFixed(2), twistDeg: +(st.twist * 57.3).toFixed(1),
          plant: s.motion ? s.motion.plant.map((t) => +t.toFixed(2)) : null,
          absorb: s.motion ? +s.motion.absorb.toFixed(3) : null,
          counterDeg: s.motion ? +(s.motion.counter * 57.3).toFixed(1) : null }; })()`,
      ),
    );
  }
  writeFileSync(`${OUT}/strip-${name}.json`, JSON.stringify(log, null, 1));
  await pr(page, 'pr.clearBasis()');
}

/** Set off from where the skier stands: heading (deg from north), speed along `travel`. */
async function launch(page: Page, heading: number, speed: number, travel = heading, up = 0) {
  await page.evaluate(
    ([heading, speed, travel, up]) => {
      const sim = window.__sim as unknown as Record<string, unknown>;
      const ski = sim.ski as {
        feet: import('three').Vector3;
        velocity: import('three').Vector3;
        place(p: object, v?: import('three').Vector3): void;
      };
      const f = ski.feet;
      const t = (travel * Math.PI) / 180;
      const v = ski.velocity.clone().set(Math.sin(t) * speed, up, -Math.cos(t) * speed);
      ski.place(
        { east: f.x, north: -f.z, altitude: f.y + 1.7 + (up ? 0.6 : 0), heading, pitch: -5 },
        v,
      );
    },
    [heading, speed, travel, up] as const,
  );
}

const hold = async (page: Page, keys: string[], ms = 0) => {
  for (const k of keys) await page.keyboard.down(k);
  if (ms) await page.waitForTimeout(ms);
};
const release = async (page: Page, keys: string[]) => {
  for (const k of keys) await page.keyboard.up(k);
};

// ------------------------------------------------------------------------------------------
// Stills

test('standing still', async ({ page }) => {
  await enter(page, FLAT);
  await page.waitForTimeout(1200);
  await asPlayed(page, 'stand');
  await pr(page, 'pr.freeze()');
  await shoot(page, 'stand', [
    'behind',
    'side',
    'front',
    'three-quarter',
    'head',
    'boots',
    'hands',
    'hands-left',
    'hands-behind',
    'hands-top',
    'elbow',
    'knees',
    'knees-side',
  ]);
});

test('straight run and tuck', async ({ page }) => {
  await enter(page, PISTE);
  await launch(page, PISTE_HEADING, 15);
  await page.waitForTimeout(500);
  await asPlayed(page, 'straight');
  await pr(page, 'pr.freeze()');
  await shoot(page, 'straight', ['behind', 'side', 'front', 'three-quarter', 'hands', 'knees']);
  await pr(page, 'pr.unfreeze()');
  await page.keyboard.press('ControlLeft');
  await page.waitForTimeout(700);
  await asPlayed(page, 'tuck');
  await pr(page, 'pr.freeze()');
  await shoot(page, 'tuck', [
    'side',
    'front',
    'three-quarter',
    'hands',
    'hands-left',
    'knees-side',
  ]);
});

for (const [name, key] of [
  ['carve-left', 'KeyA'],
  ['carve-right', 'KeyD'],
] as const) {
  test(`carving: ${name}`, async ({ page }) => {
    await enter(page, PISTE);
    await launch(page, PISTE_HEADING, 16);
    await hold(page, [key], 650);
    await asPlayed(page, name);
    await pr(page, 'pr.freeze()');
    await shoot(page, name, [
      'behind',
      'front',
      'three-quarter',
      'side',
      'left',
      'hands',
      'hands-left',
      'hands-behind',
      'hands-top',
      'elbow',
      'knees',
      'knees-side',
    ]);
    await release(page, [key]);
  });
}

test('pole plant moment (edge change)', async ({ page }) => {
  await enter(page, PISTE);
  await launch(page, PISTE_HEADING, 14);
  await hold(page, ['KeyD'], 1000);
  await release(page, ['KeyD']);
  await hold(page, ['KeyA']);
  await pr(page, 'pr.freezeWhen("ski.contact.edge > 0.2", 4000)');
  await shoot(page, 'plant', ['front', 'three-quarter', 'left', 'hands', 'hands-left']);
  await release(page, ['KeyA']);
});

test('snowplough', async ({ page }) => {
  await enter(page, SLOPE);
  await launch(page, FALL, 5);
  await hold(page, ['ShiftLeft'], 900);
  await asPlayed(page, 'plough');
  await pr(page, 'pr.freeze()');
  await shoot(page, 'plough', ['front', 'three-quarter', 'behind', 'boots', 'hands', 'knees']);
  await release(page, ['ShiftLeft']);
});

test('hockey stop', async ({ page }) => {
  await enter(page, PISTE);
  await launch(page, PISTE_HEADING, 16);
  await hold(page, ['KeyS', 'KeyA'], 550);
  await release(page, ['KeyA']);
  await page.waitForTimeout(120);
  await asPlayed(page, 'hockey');
  await pr(page, 'pr.freeze()');
  await shoot(page, 'hockey', [
    'front',
    'three-quarter',
    'behind',
    'side',
    'hands',
    'hands-left',
    'knees',
  ]);
  await release(page, ['KeyS']);
});

test('skating and double-poling on the flat', async ({ page }) => {
  await enter(page, FLAT);
  await hold(page, ['KeyW'], 1500);
  await pr(page, 'pr.freezeWhen("Math.sin(ski.stance.skatePhase) > 0.9")');
  await shoot(page, 'skate', ['front', 'side', 'three-quarter', 'behind', 'hands', 'knees']);
  await pr(page, 'pr.unfreeze()');
  await page.waitForTimeout(4000); // fast enough to double-pole
  await pr(page, 'pr.freezeWhen("ski.stance.polePhase > 0.2 && ski.stance.polePhase < 0.9")');
  await shoot(page, 'pole', ['side', 'three-quarter', 'hands', 'elbow']);
  await release(page, ['KeyW']);
});

test('climbing (herringbone)', async ({ page }) => {
  await enter(page, SLOPE.replace('heading=27', `heading=${FALL + 180}`));
  await hold(page, ['KeyW'], 2500);
  await asPlayed(page, 'climb');
  await pr(page, 'pr.freeze()');
  await shoot(page, 'climb', ['side', 'three-quarter', 'behind', 'hands']);
  await release(page, ['KeyW']);
});

test('jump, flip and crash', async ({ page }) => {
  await enter(page, FLAT);
  await launch(page, 90, 6, 90, 4);
  await pr(page, 'pr.freezeWhen("ski.airborne && ski.velocity.y < 0.5")');
  await shoot(page, 'air', ['side', 'three-quarter', 'front', 'hands']);
  await pr(page, 'pr.unfreeze()');
  await page.waitForTimeout(2500);
  // A backflip, frozen side-on at 160°.
  await launch(page, 90, 4, 90, 10);
  await page.keyboard.down('KeyE');
  await pr(page, 'pr.freezeWhen("(ski.state.pitch - ski.state.takeoffPitch) * 57.3 > 160")');
  await around(page, 'flip', 'ski.com');
  await pr(page, 'pr.unfreeze()');
  // Keep holding: over-rotated, it crashes.
  await pr(page, 'pr.freezeWhen("ski.crashed", 6000)');
  await page.keyboard.up('KeyE');
  await pr(page, 'pr.step(20)');
  await around(page, 'crash', 'ski.feet');
});

/** Side-on and three-quarter shots of a point (heading east), for flips and crashes. */
async function around(page: Page, name: string, point: string) {
  for (const [angle, dx, dz, dy] of [
    ['side', 0, 5, 0.6],
    ['three-quarter', 3.5, 3.5, 1.2],
  ] as const) {
    await page.evaluate(
      ([point, dx, dz, dy]) => {
        const s = window.__sim as unknown as Record<string, unknown>;
        const c = new Function('s', `return s.${point};`)(s) as import('three').Vector3;
        const cam = s.camera as import('three').PerspectiveCamera;
        const y = point === 'ski.feet' ? c.y + 0.5 : c.y;
        cam.position.set(c.x + dx, y + dy, c.z + dz);
        cam.lookAt(c.x, y, c.z);
      },
      [point, dx, dz, dy] as const,
    );
    await pr(page, 'pr.frames(3)');
    await page.screenshot({ path: `${OUT}/${name}__${angle}.png` });
  }
}

test('first person', async ({ page }) => {
  await enter(page, FLAT, { view: 'first-person' });
  await page.evaluate(() =>
    document.dispatchEvent(new MouseEvent('mousemove', { movementY: 300 } as MouseEventInit)),
  );
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${OUT}/fp-stand__game.png` });
  await hold(page, ['KeyW'], 1200);
  await pr(page, 'pr.freezeWhen("Math.sin(ski.stance.skatePhase) > 0.8")');
  await page.screenshot({ path: `${OUT}/fp-skate__game.png` });
  await pr(page, 'pr.unfreeze()');
  await release(page, ['KeyW']);
});

test('first person carving', async ({ page }) => {
  await enter(page, PISTE, { view: 'first-person' });
  await page.evaluate(() =>
    document.dispatchEvent(new MouseEvent('mousemove', { movementY: 120 } as MouseEventInit)),
  );
  await launch(page, PISTE_HEADING, 16);
  await hold(page, ['KeyD'], 650);
  await pr(page, 'pr.frames(2)');
  await page.screenshot({ path: `${OUT}/fp-carve__game.png` });
  await release(page, ['KeyD']);
});

test('on a chairlift', async ({ page }) => {
  test.setTimeout(150_000);
  await enter(page, CHAIR);
  await page.keyboard.press('KeyE');
  await page.waitForFunction(
    () => (window.__sim as unknown as { ride: { phase: string } }).ride.phase === 'riding',
    null,
    { timeout: 40_000 },
  );
  await hold(page, ['KeyW'], 2500);
  await release(page, ['KeyW']);
  await page.waitForTimeout(500);
  await asPlayed(page, 'chair');
  await pr(page, 'pr.freeze()');
  await shoot(page, 'chair', ['three-quarter', 'side', 'front', 'behind', 'hands', 'knees']);
});

test('in a gondola', async ({ page }) => {
  test.setTimeout(150_000);
  await enter(page, GONDOLA);
  await page.keyboard.press('KeyE');
  await page.waitForFunction(
    () => (window.__sim as unknown as { ride: { phase: string } }).ride.phase === 'riding',
    null,
    { timeout: 60_000 },
  );
  await hold(page, ['KeyW'], 2500);
  await release(page, ['KeyW']);
  await page.waitForTimeout(800);
  await asPlayed(page, 'gondola');
  await pr(page, 'pr.freeze()');
  await shoot(page, 'gondola', ['hands', 'hands-left', 'knees']);
  await pr(page, 'pr.unfreeze()');
  await page.keyboard.press('KeyV');
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${OUT}/gondola-fp__game.png` });
});

test('paraglider', async ({ page }) => {
  await enter(page, 'at=45.2981,6.5803,2600&heading=0&pitch=0', { mode: 'fly' });
  await page.keyboard.press('KeyP');
  await page.waitForTimeout(3000);
  await asPlayed(page, 'glider');
  await pr(page, 'pr.freeze()');
  await pr(page, 'pr.target = "glider.pilot.root"');
  await shoot(page, 'glider', ['three-quarter', 'side', 'front', 'hands', 'hands-left', 'elbow']);
});

test('snowmobile', async ({ page }) => {
  await enter(page, FLAT);
  await page.keyboard.press('KeyB');
  await hold(page, ['KeyW'], 2000);
  await hold(page, ['KeyD'], 600);
  await asPlayed(page, 'sled');
  await pr(page, 'pr.freeze()');
  await pr(page, 'pr.target = "sled.rider.root"');
  await shoot(page, 'sled', ['three-quarter', 'side', 'front', 'hands', 'hands-top', 'knees']);
  await release(page, ['KeyW', 'KeyD']);
});

test('flying the drone (pilot pose)', async ({ page }) => {
  await enter(page, FLAT);
  await page.waitForTimeout(600);
  await page.keyboard.press('KeyF');
  await page.waitForTimeout(1500);
  await pr(page, 'pr.freeze()');
  await shoot(page, 'drone-pilot', [
    'three-quarter',
    'front',
    'head',
    'hands',
    'hands-left',
    'hands-top',
  ]);
});

// ------------------------------------------------------------------------------------------
// Filmstrips: fixed 1/60 s steps between frames.

test('colour lineup (per-player jackets)', async ({ page }) => {
  await enter(page, FLAT);
  await page.waitForTimeout(1000);
  await pr(page, 'pr.freeze()');
  await page.evaluate(async () => {
    const sim = window.__sim as unknown as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    const me = sim.ski.model;
    const root = sim.ski.skier;
    const Ctor = me.constructor;
    const colours = ['#e03131', '#1c7ed6', '#f59f00', '#2f9e44', '#ae3ec9', '#f8f9fa'];
    const right = root.position.clone().set(1, 0, 0).applyQuaternion(root.quaternion);
    const models: any[] = []; // eslint-disable-line @typescript-eslint/no-explicit-any
    colours.forEach((c, i) => {
      const m = new Ctor();
      m.setJacket(c);
      m.root.position.copy(root.position).addScaledVector(right, (i + 1) * 1.1);
      m.root.quaternion.copy(root.quaternion);
      m.apply(sim.ski.stance, sim.ski.bodyUp);
      sim.scene.add(m.root);
      models.push(m);
    });
    me.setJacket(null);
    const t0 = performance.now();
    while (performance.now() - t0 < 20000 && models.some((m) => m.rig && !m.rig.isReady))
      await new Promise((r) => setTimeout(r, 100));
  });
  await pr(page, 'pr.frames(4)');
  await pr(page, 'pr.cam(4.6, -7.5, 1.7, 0.8, 50)');
  await pr(page, 'pr.frames(3)');
  await page.screenshot({ path: `${OUT}/lineup__front.png` });
});

// Snowboard (the board's own fixed frame: the rider faces across it).
for (const [name, key] of [
  ['board-heel', 'KeyA'],
  ['board-toe', 'KeyD'],
] as const) {
  test(`snowboard carve: ${name}`, async ({ page }) => {
    await enter(page, SLOPE, { board: true });
    await launch(page, FALL, 14);
    await hold(page, [key], 700);
    await asPlayed(page, name);
    await pr(page, 'pr.freeze()');
    await shoot(page, name, ['behind', 'front', 'side', 'left', 'three-quarter', 'knees']);
    await release(page, [key]);
  });
}

test('snowboard standing', async ({ page }) => {
  await enter(page, FLAT, { board: true });
  await page.waitForTimeout(1200);
  await asPlayed(page, 'board-stand');
  await pr(page, 'pr.freeze()');
  await shoot(page, 'board-stand', ['side', 'left', 'front', 'three-quarter', 'knees']);
});

test('far shot, as others are seen', async ({ page }) => {
  await enter(page, PISTE);
  await launch(page, PISTE_HEADING, 16);
  await hold(page, ['KeyA'], 650);
  await pr(page, 'pr.freeze()');
  for (const [n, d] of [
    ['far-30', 21],
    ['far-60', 42],
  ] as const) {
    await pr(page, `pr.cam(${d}, ${-d}, ${d * 0.25}, 0.9, 40)`);
    await pr(page, 'pr.frames(3)');
    await page.screenshot({ path: `${OUT}/${n}__game.png` });
  }
  await release(page, ['KeyA']);
});

test('cost per skier', async ({ page }) => {
  await enter(page, FLAT);
  await page.waitForTimeout(1000);
  await pr(page, 'pr.freeze()');
  const cost = await page.evaluate(() => {
    const sim = window.__sim as unknown as {
      ski: {
        skier: import('three').Object3D;
        model: { apply(s: unknown, up: unknown): void };
        stance: unknown;
        bodyUp: unknown;
      };
    };
    let meshes = 0;
    let shadowCasters = 0;
    let triangles = 0;
    sim.ski.skier.traverseVisible((o) => {
      const m = o as import('three').Mesh;
      if (!m.isMesh) return;
      meshes++;
      if (m.castShadow) shadowCasters++;
      const g = m.geometry;
      triangles += (g.index ? g.index.count : g.attributes.position!.count) / 3;
    });
    const n = 4000;
    const t0 = performance.now();
    for (let i = 0; i < n; i++) sim.ski.model.apply(sim.ski.stance, sim.ski.bodyUp);
    const us = ((performance.now() - t0) / n) * 1000;
    return {
      meshes,
      shadowCasters,
      triangles: Math.round(triangles),
      applyMicroseconds: +us.toFixed(1),
    };
  });
  writeFileSync(`${OUT}/cost.json`, JSON.stringify(cost, null, 1));
});
