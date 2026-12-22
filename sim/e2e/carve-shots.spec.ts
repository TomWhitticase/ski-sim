import { mkdirSync, writeFileSync } from 'node:fs';

import { type Page, test } from '@playwright/test';

// Carving vs arcade steering, before and after (issue #26). Not part of the normal run:
//
//   CARVE_SHOTS=arcade SIM_PORT=5198 npx playwright test e2e/carve-shots.spec.ts
//   CARVE_SHOTS=carve  SIM_PORT=5198 npx playwright test e2e/carve-shots.spec.ts
//
// Steps the skier in-page at a fixed 1/60 s with keys held (the same inputs every run), laying
// tracks and spray each step (`__sim.snowFx`, dev only), and writes stills, filmstrip frames
// and per-frame telemetry to <CARVE_OUT or test-results/carve-shots>/<CARVE_SHOTS>/.
const VARIANT = process.env.CARVE_SHOTS;
test.skip(!VARIANT, 'set CARVE_SHOTS=arcade|carve to render the steering comparison');

const OUT = `${process.env.CARVE_OUT ?? 'test-results/carve-shots'}/${VARIANT}`;
// Loze (red, Courchevel): groomed, a steady ~17° for 300 m, heading ~69°.
const PISTE = 'at=45.41218,6.62596,1900&heading=69&pitch=-8';
const HEADING = 69;

type Sim = Record<string, unknown>;

async function enter(page: Page) {
  mkdirSync(OUT, { recursive: true });
  await page.addInitScript((steering) => {
    Object.defineProperty(Document.prototype, 'pointerLockElement', {
      get: () => document.querySelector('#scene'),
    });
    localStorage.setItem('ski-sim.mode', 'ski');
    localStorage.setItem('ski-sim.view', 'chase');
    localStorage.setItem('ski-sim.discipline', 'ski');
    localStorage.setItem('ski-sim.steering', steering);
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
  }, VARIANT!);
  await page.goto(`/?resort=les-3-vallees&${PISTE}`);
  await page.waitForFunction(() => (window.__sim?.frames ?? 0) > 10, null, { timeout: 90_000 });
  await page.evaluate(() => document.dispatchEvent(new Event('pointerlockchange')));
  await page.addStyleTag({
    content:
      '#hud, #labels, .world-label, #click-to-play, #toasts, .notice { visibility: hidden !important; }',
  });
  await page.waitForTimeout(800);
}

/** Freeze the game loop's skier and set off at `speed` m/s along `heading` (deg). */
async function launch(page: Page, speed: number) {
  await page.evaluate(
    ([heading, speed]) => {
      const sim = window.__sim as unknown as Sim;
      const ski = sim.ski as {
        feet: import('three').Vector3;
        velocity: import('three').Vector3;
        place(p: object, v?: import('three').Vector3): void;
        update(dt: number, input: unknown): void;
      };
      const proto = Object.getPrototypeOf(ski) as { update: typeof ski.update };
      // One rendered frame per step: the tracks upload only the marks of the latest frame.
      const frame = () => new Promise<void>((r) => requestAnimationFrame(() => r()));
      (window as unknown as { __step: unknown }).__step = async (n: number) => {
        for (let i = 0; i < n; i++) {
          proto.update.call(ski, 1 / 60, sim.input);
          (sim.snowFx as (dt: number, air: number) => void)(1 / 60, 0);
          await frame();
        }
      };
      ski.update = () => {};
      const f = ski.feet;
      const t = (heading * Math.PI) / 180;
      const v = ski.velocity.clone().set(Math.sin(t) * speed, 0, -Math.cos(t) * speed);
      ski.place({ east: f.x, north: -f.z, altitude: f.y + 1.7, heading, pitch: -5 }, v);
      // Fixed camera frame for the whole run: along the start heading.
      (window as unknown as { __origin: number[] }).__origin = [f.x, f.y, f.z];
    },
    [HEADING, speed] as const,
  );
}

/** Step `n` frames (1/60 s each), then render a couple of frames. */
async function step(page: Page, n: number) {
  await page.evaluate(async (n) => {
    await (window as unknown as { __step: (n: number) => Promise<void> }).__step(n);
    await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
  }, n);
}

/**
 * Camera relative to the start frame: (x right, z back, y up) metres from `at` ('skier' or
 * the start point), looking at `look` (same frame, from the skier).
 */
async function cam(
  page: Page,
  at: 'skier' | 'start',
  [x, z, y]: [number, number, number],
  look: [number, number, number],
  fov = 50,
) {
  await page.evaluate(
    ([heading, at, x, z, y, lx, lz, ly, fov]) => {
      const sim = window.__sim as unknown as Sim;
      const ski = sim.ski as { feet: { x: number; y: number; z: number } };
      const o = (window as unknown as { __origin: number[] }).__origin;
      const h = ((heading as number) * Math.PI) / 180;
      const fx = Math.sin(h);
      const fz = -Math.cos(h); // forward (north is -z)
      const rx = -fz;
      const rz = fx; // right
      const base = at === 'skier' ? [ski.feet.x, ski.feet.y, ski.feet.z] : o;
      const p = ski.feet;
      const c = sim.camera as {
        position: { set(x: number, y: number, z: number): void };
        up: { set(x: number, y: number, z: number): void };
        lookAt(x: number, y: number, z: number): void;
        fov: number;
        updateProjectionMatrix(): void;
        updateMatrixWorld(f: boolean): void;
      };
      const X = x as number,
        Z = z as number,
        LX = lx as number,
        LZ = lz as number;
      c.position.set(
        base[0]! + rx * X - fx * Z,
        base[1]! + (y as number),
        base[2]! + rz * X - fz * Z,
      );
      c.up.set(0, 1, 0);
      c.lookAt(p.x + rx * LX - fx * LZ, p.y + (ly as number), p.z + rz * LX - fz * LZ);
      c.fov = fov as number;
      c.updateProjectionMatrix();
      c.updateMatrixWorld(true);
    },
    [HEADING, at, x, z, y, look[0], look[1], look[2], fov] as const,
  );
  await page.evaluate(
    () =>
      new Promise<void>((r) =>
        requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => r()))),
      ),
  );
}

async function telemetry(page: Page) {
  return page.evaluate(() => {
    const s = (window.__sim as unknown as Sim).ski as {
      contact: { speed: number; sideslip: number; edge: number };
      feet: { x: number; z: number };
    };
    return {
      speed: +s.contact.speed.toFixed(2),
      sideslip: +s.contact.sideslip.toFixed(2),
      edgeDeg: +((s.contact.edge * 180) / Math.PI).toFixed(1),
      x: +s.feet.x.toFixed(1),
      z: +s.feet.z.toFixed(1),
    };
  });
}

const hold = (page: Page, keys: string[]) => Promise.all(keys.map((k) => page.keyboard.down(k)));
const release = (page: Page, keys: string[]) => Promise.all(keys.map((k) => page.keyboard.up(k)));

test('linked turns: tracks and spray', async ({ page }) => {
  await enter(page);
  await launch(page, 14);
  const log: unknown[] = [];
  // D for half a beat, then A, D, A, D for a beat (0.9 s) each; a frame every 0.15 s from a
  // camera following behind and above, in the start's frame.
  const plan = ['KeyD', 'KeyA', 'KeyD', 'KeyA', 'KeyD'];
  let frame = 0;
  for (let b = 0; b < plan.length; b++) {
    await hold(page, [plan[b]!]);
    const steps = b === 0 ? 3 : 6;
    for (let i = 0; i < steps; i++) {
      await step(page, 9);
      await cam(page, 'skier', [0, 6, 2.6], [0, -2, 0.8]);
      await page.screenshot({
        path: `${OUT}/strip-behind-${String(frame++).padStart(2, '0')}.png`,
      });
      log.push(await telemetry(page));
    }
    await release(page, [plan[b]!]);
  }
  writeFileSync(`${OUT}/strip-behind.json`, JSON.stringify(log, null, 1));
  // The tracks left on the snow: from above the start, looking down the run.
  await cam(page, 'start', [0, 3, 7], [0, 0, 0], 60);
  await page.screenshot({ path: `${OUT}/tracks-overview.png` });
  await cam(page, 'skier', [5, 4, 22], [0, 24, 0], 55);
  await page.screenshot({ path: `${OUT}/tracks-above.png` });
});

test('mid-turn close up', async ({ page }) => {
  await enter(page);
  await launch(page, 14);
  await hold(page, ['KeyD']);
  await step(page, 50);
  await cam(page, 'skier', [-2.5, 4, 1.6], [0, 0, 0.8]);
  await page.screenshot({ path: `${OUT}/turn-right-behind.png` });
  await cam(page, 'skier', [3.5, -3, 1.4], [0, 0, 0.8]);
  await page.screenshot({ path: `${OUT}/turn-right-front.png` });
  writeFileSync(`${OUT}/turn-right.json`, JSON.stringify(await telemetry(page)));
  await release(page, ['KeyD']);
});

test('hockey stop', async ({ page }) => {
  await enter(page);
  await launch(page, 16);
  await step(page, 20);
  await hold(page, ['KeyS', 'KeyA']);
  const log: unknown[] = [];
  for (let i = 0; i < 10; i++) {
    await step(page, 8);
    if (i === 5) await release(page, ['KeyA']);
    await cam(page, 'skier', [0, -6, 1.6], [0, 0, 0.8]);
    await page.screenshot({ path: `${OUT}/strip-hockey-${String(i).padStart(2, '0')}.png` });
    log.push(await telemetry(page));
  }
  await release(page, ['KeyS']);
  writeFileSync(`${OUT}/strip-hockey.json`, JSON.stringify(log, null, 1));
  await cam(page, 'skier', [4, 6, 8], [0, 2, 0], 55);
  await page.screenshot({ path: `${OUT}/hockey-tracks.png` });
});
