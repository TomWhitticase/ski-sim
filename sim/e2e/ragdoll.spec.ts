import { expect, type Page, test } from '@playwright/test';

// Ragdoll crashes (issue #28): every kind of fall tumbles on Rapier, comes to rest and gets
// back up. Each test renders a filmstrip into test-results/ragdoll/<name>-<n>-<stage>.png: the
// crash moment, mid-tumble, at rest, getting up and standing, from a camera off to the side.

// A frozen lake (flat), and a 21° slope above the village (fall line toward bearing ~27°).
const FLAT = 'at=45.28856,6.5752,2417.2&heading=90&pitch=-5';
const SLOPE = 'at=45.2830,6.5760,2600&heading=27&pitch=-10';
const COURCHEVEL_TOP = 'at=45.39560,6.63235,2011&heading=44&pitch=-8';
// RAGDOLL_OUT renders outside test-results/ (Playwright clears it each run).
const OUT = process.env.RAGDOLL_OUT ?? 'test-results/ragdoll';

type V = { x: number; y: number; z: number };
interface Crash {
  phase: 'tumble' | 'getup' | 'done';
  time: number;
  getUpElapsed: number;
  side: string;
  pose: { pelvis: V };
  velocity: V;
}
interface SkiHandle {
  feet: V;
  velocity: V & { clone(): V & { set(x: number, y: number, z: number): V } };
  place(pose: object, velocity: unknown): void;
  airborne: boolean;
  crashed: boolean;
  ragdolling: boolean;
  ragdoll: Crash | null;
  forceEdgeCatch: boolean;
  lastLanding: { outcome: string } | null;
  update(dt: number, input: unknown): void;
  model: { human: { isReady: boolean } | null };
}

async function start(page: Page, query: string, skier = 'female') {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.addInitScript(() => {
    Object.defineProperty(Document.prototype, 'pointerLockElement', {
      get: () => document.querySelector('#scene'),
    });
  });
  await page.goto(`/?${query}&skier=${skier}`);
  await page.waitForFunction(() => (window.__sim?.frames ?? 0) > 10, null, { timeout: 90_000 });
  await page.evaluate(() => document.dispatchEvent(new Event('pointerlockchange')));
  await page.keyboard.press('KeyF'); // ski mode, on the snow
  await page.keyboard.press('KeyV'); // chase camera
  // Rapier and the MakeHuman body load in the background.
  await page.waitForFunction(
    (classic) => {
      const s = (window.__sim as unknown as { ski: SkiHandle }).ski;
      const ready = (window.__sim as unknown as { ragdollReady(): boolean }).ragdollReady();
      return (classic || s.model.human?.isReady) && ready;
    },
    skier === 'classic',
    { timeout: 30_000 },
  );
  await page.waitForTimeout(800);
  return errors;
}

/**
 * Freeze the skier on the first frame `stage` is reached, swing the camera round to watch
 * from the side (6 m off, a little above), screenshot, and let go.
 */
async function frame(page: Page, path: string, stage: string, at = 0) {
  await page.evaluate(
    ([stage, at]) =>
      new Promise<void>((resolve, reject) => {
        const sim = window.__sim as unknown as {
          ski: SkiHandle & { update: unknown };
          camera: import('three').PerspectiveCamera;
        };
        const s = sim.ski;
        const t0 = performance.now();
        const reached = () => {
          const c = s.ragdoll;
          if (stage === 'standing') return !s.crashed;
          if (!c) return false;
          if (stage === 'crash') return c.time >= at;
          if (stage === 'tumble') return c.phase === 'tumble' && c.time >= at;
          if (stage === 'rest') return c.phase !== 'tumble';
          return c.phase === 'getup' && c.getUpElapsed >= at;
        };
        const check = () => {
          if (performance.now() - t0 > 20_000) return reject(new Error(`never reached ${stage}`));
          if (!reached()) return requestAnimationFrame(check);
          const update = s.update;
          s.update = () => {}; // frozen on this frame; the loop keeps rendering
          (window as unknown as { __thaw: () => void }).__thaw = () => {
            s.update = update;
            delete (s as unknown as { update?: unknown }).update;
          };
          const c = s.ragdoll;
          const p = c ? c.pose.pelvis : { x: s.feet.x, y: s.feet.y + 0.9, z: s.feet.z };
          const cam = sim.camera;
          const v = c?.velocity ?? { x: 1, y: 0, z: 0 };
          const len = Math.hypot(v.x, v.z);
          // Side on to the way it's sliding (or east-west at rest).
          let sx = len > 0.5 ? -v.z / len : 0;
          let sz = len > 0.5 ? v.x / len : 1;
          // The side away from any wreck (a crashed plane would fill the frame).
          const plane = (window.__sim as unknown as { plane?: { position: V } }).plane?.position;
          if (plane && Math.hypot(p.x + sx * 6 - plane.x, p.z + sz * 6 - plane.z) < 9) {
            sx = -sx;
            sz = -sz;
          }
          const g = (window.__sim as unknown as { groundHeight(x: number, z: number): number })
            .groundHeight;
          const cx = p.x + sx * 6;
          const cz = p.z + sz * 6;
          // Above the snow there too (on a slope the uphill side is higher than the body).
          cam.position.set(cx, Math.max(p.y + 1.4, g(cx, cz) + 1.6), cz);
          cam.lookAt(p.x, p.y - 0.2, p.z);
          resolve();
        };
        requestAnimationFrame(check);
      }),
    [stage, at] as const,
  );
  await page.waitForTimeout(150);
  await page.screenshot({ path, type: 'png' });
  await page.evaluate(() => (window as unknown as { __thaw: () => void }).__thaw());
}

/** The filmstrip of one crash, then: tumbled, came to rest, got up, standing. */
async function filmstrip(page: Page, name: string) {
  const stages: [string, string, number][] = [
    ['1-crash', 'crash', 0.05],
    ['2-tumble', 'tumble', 0.45],
    ['3-rest', 'rest', 0],
    ['4-getup', 'getup', 0.85],
    ['5-standing', 'standing', 0],
  ];
  for (const [file, stage, at] of stages)
    await frame(page, `${OUT}/${name}-${file}.png`, stage, at);
  const after = await page.evaluate(() => {
    const s = (window.__sim as unknown as { ski: SkiHandle }).ski;
    return { crashed: s.crashed, speed: Math.hypot(s.velocity.x, s.velocity.y, s.velocity.z) };
  });
  expect(after.crashed).toBe(false);
  expect(after.speed).toBeLessThan(1);
}

/** Throw the skier off the snow at `up` m/s, moving `along` m/s on the bearing `deg`, facing `face`. */
async function launch(page: Page, up: number, along: number, deg: number, face = deg) {
  await page.evaluate(
    ([up, along, deg, face]) => {
      const s = (window.__sim as unknown as { ski: SkiHandle }).ski;
      const f = s.feet;
      const a = (deg * Math.PI) / 180;
      const pose = { east: f.x, north: -f.z, altitude: f.y + 1.7 + 0.6, heading: face, pitch: -5 };
      s.place(pose, s.velocity.clone().set(Math.sin(a) * along, up, -Math.cos(a) * along));
    },
    [up, along, deg, face] as const,
  );
}

/** Hold E (backflip) from take-off until the crash: over-rotated into the snow. */
async function botchFlip(page: Page) {
  await page.keyboard.down('KeyE');
  await page.waitForFunction(() => {
    const s = (window.__sim as unknown as { ski: SkiHandle }).ski;
    return s.ragdolling || s.lastLanding?.outcome === 'crash';
  });
  await page.keyboard.up('KeyE');
  expect(
    await page.evaluate(() => (window.__sim as unknown as { ski: SkiHandle }).ski.ragdolling),
  ).toBe(true);
}

for (const skier of ['female', 'male', 'classic']) {
  test(`a botched backflip on the frozen lake tumbles, then gets up (${skier})`, async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const errors = await start(page, FLAT, skier);
    await launch(page, 6, 6, 90);
    await botchFlip(page);
    await filmstrip(page, `flip-lake-${skier}`);
    expect(errors).toEqual([]);
  });
}

test('a botched backflip on a 21° slope tumbles down it, then gets up facing downhill', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const errors = await start(page, SLOPE);
  await launch(page, 6, 8, 27);
  await botchFlip(page);
  const startedAt = await page.evaluate(() => ({
    ...(window.__sim as unknown as { ski: SkiHandle }).ski.feet,
  }));
  await filmstrip(page, 'flip-slope');
  const end = await page.evaluate(() => {
    const sim = window.__sim as unknown as {
      ski: SkiHandle & { heading: number };
      groundHeight(x: number, z: number): number;
    };
    const f = sim.ski.feet;
    // The fall line where it stood up: downhill over the 8 m round the feet.
    const g = sim.groundHeight;
    const dx = g(f.x + 4, f.z) - g(f.x - 4, f.z);
    const dz = g(f.x, f.z + 4) - g(f.x, f.z - 4);
    const fall = (Math.atan2(-dx, dz) * 180) / Math.PI; // bearing: east = -dx, north = +dz
    return { feet: { ...f }, heading: sim.ski.heading, fall };
  });
  // It slid on down the hill...
  expect(end.feet.y).toBeLessThan(startedAt.y - 0.5);
  // ...and stands facing down the fall line there.
  const off = Math.abs(((end.heading - end.fall + 540) % 360) - 180);
  console.log('fall line', end.fall.toFixed(0), 'heading', end.heading.toFixed(0));
  expect(off).toBeLessThan(25);
  expect(errors).toEqual([]);
});

test('catching an edge on a snowboard slams you over, then you get up', async ({ page }) => {
  test.setTimeout(120_000);
  const errors = await start(page, SLOPE);
  await page.keyboard.press('KeyY'); // snowboard
  await page.waitForTimeout(300);
  // Board across the fall line, sliding sideways down it at 47 km/h: a skid that digs in.
  await launch(page, 0, 13, 27, 117);
  await page.waitForTimeout(150);
  await page.evaluate(
    () => ((window.__sim as unknown as { ski: SkiHandle }).ski.forceEdgeCatch = true),
  );
  await page.waitForFunction(() => (window.__sim as unknown as { ski: SkiHandle }).ski.ragdolling);
  await filmstrip(page, 'edge-catch');
  expect(errors).toEqual([]);
});

for (const skier of ['male', 'classic']) {
  test(`catching an edge on a snowboard (${skier})`, async ({ page }) => {
    test.setTimeout(120_000);
    const errors = await start(page, SLOPE, skier);
    await page.keyboard.press('KeyY');
    await page.waitForTimeout(300);
    await launch(page, 0, 13, 27, 117);
    await page.waitForTimeout(150);
    await page.evaluate(
      () => ((window.__sim as unknown as { ski: SkiHandle }).ski.forceEdgeCatch = true),
    );
    await page.waitForFunction(
      () => (window.__sim as unknown as { ski: SkiHandle }).ski.ragdolling,
    );
    await filmstrip(page, `edge-catch-${skier}`);
    expect(errors).toEqual([]);
  });
}

test('a hard paraglider landing tumbles you onto the snow', async ({ page }) => {
  test.setTimeout(120_000);
  const errors = await start(page, SLOPE);
  // Flying the wing a few metres over the slope, dropping fast (stalled in).
  await page.keyboard.press('KeyP');
  await page.evaluate(() => {
    const sim = window.__sim as unknown as {
      glider: { launch(feet: V, v: V, yaw: number, pitch: number): void };
      groundHeight(x: number, z: number): number;
    };
    const f = (window.__sim as unknown as { ski: SkiHandle }).ski.feet;
    const Vec = (f as unknown as { constructor: new (x: number, y: number, z: number) => V })
      .constructor;
    const a = (27 * Math.PI) / 180;
    sim.glider.launch(
      new Vec(f.x, sim.groundHeight(f.x, f.z) + 6, f.z),
      new Vec(Math.sin(a) * 9, -9, -Math.cos(a) * 9),
      -a,
      0,
    );
  });
  await expect(page.locator('#notices')).toContainText('Crashed ·', { timeout: 20_000 });
  expect(
    await page.evaluate(() => (window.__sim as unknown as { ski: SkiHandle }).ski.ragdolling),
  ).toBe(true);
  await filmstrip(page, 'paraglider');
  expect(errors).toEqual([]);
});

test('bailing out too low: the canopy half open, a hard landing and a tumble', async ({ page }) => {
  test.setTimeout(180_000);
  const errors = await start(page, COURCHEVEL_TOP);
  await boardPorter(page);
  // 70 m over the snow at 45 m/s: U, then pull at once.
  await page.evaluate(() => {
    const c = (
      window.__sim as unknown as {
        plane: {
          position: V;
          yaw: number;
          mount(at: V, v: V, yaw: number, running: boolean): void;
        };
        groundHeight(x: number, z: number): number;
      }
    ).plane;
    const g = (window.__sim as unknown as { groundHeight(x: number, z: number): number })
      .groundHeight;
    const p = c.position;
    const Vec = (p as unknown as { constructor: new (x: number, y: number, z: number) => V })
      .constructor;
    c.mount(
      new Vec(p.x, g(p.x, p.z) + 70, p.z),
      new Vec(-Math.sin(c.yaw) * 45, 0, -Math.cos(c.yaw) * 45),
      c.yaw,
      true,
    );
  });
  await page.waitForTimeout(300);
  await page.keyboard.press('KeyU');
  await expect
    .poll(() => page.evaluate(() => (window.__sim as unknown as { mode(): string }).mode()))
    .toBe('skydive');
  // The canopy only starting to open 14 m over the snow (the AAD fires below 300 m), still
  // dropping at 16 m/s: a hard landing.
  await page.evaluate(() => {
    const sim = window.__sim as unknown as {
      skydiver: { position: V; jump(at: V, v: V, heading: number): void; heading: number };
      groundHeight(x: number, z: number): number;
    };
    const d = sim.skydiver;
    const p = d.position;
    const Vec = (p as unknown as { constructor: new (x: number, y: number, z: number) => V })
      .constructor;
    d.jump(new Vec(p.x, sim.groundHeight(p.x, p.z) + 14, p.z), new Vec(0, -16, -6), 0);
  });
  await expect(page.locator('#notices')).toContainText('Crashed ·', { timeout: 30_000 });
  expect(
    await page.evaluate(() => (window.__sim as unknown as { ski: SkiHandle }).ski.ragdolling),
  ).toBe(true);
  await page.keyboard.press('KeyV');
  await filmstrip(page, 'canopy');
  expect(errors).toEqual([]);
});

test('thrown clear of a crashed plane, tumbling onto the snow', async ({ page }) => {
  test.setTimeout(180_000);
  const errors = await start(page, COURCHEVEL_TOP);
  await boardPorter(page);
  await page.evaluate(() => {
    const sim = window.__sim as unknown as {
      plane: {
        position: V;
        mount(at: V, v: V, yaw: number, running: boolean): void;
        setStick(s: { x: number; y: number } | null): void;
      };
      groundHeight(x: number, z: number): number;
    };
    const p = sim.plane.position;
    const Vec = (p as unknown as { constructor: new (x: number, y: number, z: number) => V })
      .constructor;
    sim.plane.mount(
      new Vec(p.x, sim.groundHeight(p.x, p.z) + 25, p.z),
      new Vec(40, -15, 0),
      -Math.PI / 2,
      true,
    );
    sim.plane.setStick({ x: 0, y: -1 });
  });
  await expect(page.locator('#notices')).toContainText('Crashed ·', { timeout: 30_000 });
  await page.evaluate(() =>
    (window.__sim as unknown as { plane: { setStick(s: null): void } }).plane.setStick(null),
  );
  await page.waitForFunction(
    () => (window.__sim as unknown as { ski: SkiHandle }).ski.ragdolling,
    null,
    { timeout: 30_000 },
  );
  await page.keyboard.press('KeyV');
  await filmstrip(page, 'aircraft');
  expect(errors).toEqual([]);
});

/** Stand 6 m left of the Porter at the top of Courchevel's runway and climb in. */
async function boardPorter(page: Page) {
  await page.evaluate(() => {
    type Spot = { type: string; name: string; east: number; north: number; heading: number };
    const sim = window.__sim as unknown as {
      fleet: { spots: Spot[] };
      ski: SkiHandle;
      groundHeight(x: number, z: number): number;
    };
    const spot = sim.fleet.spots.find((s) => s.type === 'pc6' && s.name.includes('Courchevel'))!;
    const h = (spot.heading * Math.PI) / 180;
    const east = spot.east - Math.cos(h) * 6;
    const north = spot.north + Math.sin(h) * 6;
    const ground = sim.groundHeight(east, -north);
    const heading = (Math.atan2(spot.east - east, spot.north - north) * 180) / Math.PI;
    sim.ski.place({ east, north, altitude: ground + 1.7, heading, pitch: 2 }, undefined);
  });
  await page.waitForTimeout(300);
  await page.keyboard.press('KeyE');
  await expect
    .poll(() => page.evaluate(() => (window.__sim as unknown as { mode(): string }).mode()))
    .toBe('plane');
}

test('what a tumble costs: physics per frame and the frame rate', async ({ page }) => {
  test.setTimeout(120_000);
  const errors = await start(page, SLOPE);
  // The frame rate skiing straight down, before.
  const fps = () =>
    page.evaluate(
      () =>
        new Promise<number>((resolve) => {
          let n = 0;
          const t0 = performance.now();
          const tick = () => {
            if (++n < 90) requestAnimationFrame(tick);
            else resolve((n * 1000) / (performance.now() - t0));
          };
          requestAnimationFrame(tick);
        }),
    );
  await launch(page, 0, 8, 27);
  const skiing = await fps();
  await launch(page, 6, 8, 27);
  await page.keyboard.down('KeyE');
  await page.waitForFunction(() => (window.__sim as unknown as { ski: SkiHandle }).ski.ragdolling);
  await page.keyboard.up('KeyE');
  const tumble = await page.evaluate(
    () =>
      new Promise<{
        frames: number;
        fps: number;
        mean: number;
        p95: number;
        max: number;
        first: number;
        perStep: number;
      }>((resolve) => {
        const s = (window.__sim as unknown as { ski: SkiHandle }).ski;
        const costs: number[] = [];
        let steps = 0;
        const t0 = performance.now();
        const tick = () => {
          const c = s.ragdoll as unknown as {
            phase: string;
            ragdoll: { lastCost: number; lastSteps: number };
          } | null;
          if (c && c.phase === 'tumble') {
            costs.push(c.ragdoll.lastCost);
            steps += c.ragdoll.lastSteps;
            requestAnimationFrame(tick);
            return;
          }
          const sorted = [...costs].sort((a, b) => a - b);
          resolve({
            frames: costs.length,
            fps: (costs.length * 1000) / (performance.now() - t0),
            mean: costs.reduce((a, b) => a + b, 0) / costs.length,
            p95: sorted[Math.floor(sorted.length * 0.95)]!,
            max: sorted[sorted.length - 1]!,
            first: costs[0]!,
            perStep: costs.reduce((a, b) => a + b, 0) / Math.max(1, steps),
          });
        };
        requestAnimationFrame(tick);
      }),
  );
  const warm = await page.evaluate(() =>
    (window.__sim as unknown as { ragdollWarmUp(): number }).ragdollWarmUp(),
  );
  console.log(`RAGDOLL WARMUP ${warm.toFixed(1)} ms at load`);
  console.log(
    `RAGDOLL COST skiing ${skiing.toFixed(0)} fps · tumbling ${tumble.fps.toFixed(0)} fps over ${tumble.frames} frames · physics ${tumble.mean.toFixed(2)} ms mean, ${tumble.p95.toFixed(2)} p95, ${tumble.max.toFixed(2)} max (first frame ${tumble.first.toFixed(2)}) · ${tumble.perStep.toFixed(3)} ms a 1/120 s step`,
  );
  // Each step well under a millisecond, and no hitch on the frame you crash.
  expect(tumble.perStep).toBeLessThan(1);
  expect(tumble.first).toBeLessThan(15);
  expect(errors).toEqual([]);
});
