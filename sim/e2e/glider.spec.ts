import { expect, type Page, test } from '@playwright/test';

// The 21° slope above the village (fall line ~27°).
const SLOPE = 'at=45.2830,6.5760,2600&heading=27&pitch=-5';

async function start(page: Page, query: string) {
  await page.addInitScript(() => {
    Object.defineProperty(Document.prototype, 'pointerLockElement', {
      get: () => document.querySelector('#scene'),
    });
  });
  await page.goto(`/?${query}`);
  await page.waitForFunction(() => (window.__sim?.frames ?? 0) > 10, null, { timeout: 90_000 });
  await page.evaluate(() => document.dispatchEvent(new Event('pointerlockchange')));
}

const mode = (page: Page) => page.locator('#hud [data-mode]').textContent();
const hudNumber = async (page: Page, field: string) =>
  parseFloat(
    ((await page.locator(`#hud [data-field="${field}"]`).textContent()) ?? '').replace(/,/g, ''),
  );

interface V {
  x: number;
  y: number;
  z: number;
}
interface GliderHandle {
  agl: number;
  airspeed: number;
  groundSpeed: number;
  launching: boolean;
  bank: number;
  position: V;
  look: { yaw: number; pitch: number };
  landing: { sink: number; crash: boolean; flared: boolean } | null;
  state: { phase: string; rise: number; linePitch: number; lineRoll: number; left: number };
  place(pose: {
    east: number;
    north: number;
    altitude: number;
    heading: number;
    pitch: number;
  }): void;
}
const glider = (page: Page) =>
  page.evaluate(() => {
    const g = (window.__sim as unknown as { glider: GliderHandle }).glider;
    return {
      agl: g.agl,
      airspeed: g.airspeed,
      groundSpeed: g.groundSpeed,
      launching: g.launching,
      bank: g.bank,
      y: g.position.y,
      phase: g.state.phase,
      rise: g.state.rise,
      linePitch: g.state.linePitch,
      lineRoll: g.state.lineRoll,
      landing: g.landing,
    };
  });

/** Put the paraglider `agl` metres over the ground where it is, flying `heading` (degrees). */
async function placeGlider(page: Page, agl: number, heading: number) {
  await page.evaluate(
    ({ agl, heading }) => {
      const sim = window.__sim as unknown as {
        glider: GliderHandle;
        groundHeight: (x: number, z: number) => number;
      };
      const p = sim.glider.position;
      sim.glider.place({
        east: p.x,
        north: -p.z,
        altitude: sim.groundHeight(p.x, p.z) + agl + 1.7,
        heading,
        pitch: -10,
      });
    },
    { agl, heading },
  );
}

test('P deploys a paraglider mid-run: the wing comes up behind you and you fly off', async ({
  page,
}) => {
  await start(page, SLOPE);
  await page.keyboard.press('KeyF'); // ski
  await page.waitForTimeout(7000); // from a standstill: build up speed
  const skiing = await hudNumber(page, 'speed');
  expect(skiing).toBeGreaterThan(30);

  await page.keyboard.press('KeyP');
  await page.waitForTimeout(150);
  expect(await mode(page)).toBe('GLIDE');
  // Momentum carries over: it doesn't stop you dead while the wing comes up.
  expect(await hudNumber(page, 'speed')).toBeGreaterThan(Math.max(30, skiing * 0.5));
  await expect.poll(async () => (await glider(page)).launching, { timeout: 8000 }).toBe(false);
  await page.waitForTimeout(2500);
  await page.screenshot({ path: 'test-results/views/glide-first-person.png' });
  // First person, looking up at the wing.
  await page.evaluate(() => {
    (window.__sim as unknown as { glider: GliderHandle }).glider.look.pitch = 1.25;
  });
  await page.waitForTimeout(100);
  await page.screenshot({ path: 'test-results/views/glide-first-person-up.png' });
  await page.evaluate(() => {
    (window.__sim as unknown as { glider: GliderHandle }).glider.look.pitch = -0.15;
  });
  await page.keyboard.press('KeyV');
  await page.waitForTimeout(300);
  await page.screenshot({ path: 'test-results/views/glide-chase.png' });
  // The strip: airspeed, vario, height, ground speed, glide and the wind.
  for (const field of ['airspeed', 'vertical', 'agl', 'ground', 'glide', 'wind'])
    await expect(page.locator(`#flight [data-flight="${field}"]`)).toBeVisible();
  await page.locator('#flight').screenshot({ path: 'test-results/views/glide-hud.png' });

  // A brake turn: the wing banks over a moment and the pilot swings out under it.
  await page.keyboard.down('KeyA');
  await page.waitForTimeout(2500);
  const turning = await glider(page);
  expect(turning.bank).toBeGreaterThan(0.2);
  expect(turning.lineRoll).toBeGreaterThan(0.1);
  await page.screenshot({ path: 'test-results/views/glide-turn.png' });
  await page.keyboard.up('KeyA');
});

test('a forward launch from a standstill on the slope: the wing rises overhead, then you fly', async ({
  page,
}) => {
  await start(page, SLOPE);
  await page.keyboard.press('KeyF'); // ski
  await page.waitForTimeout(400);
  await page.keyboard.press('KeyP');
  await page.waitForTimeout(100);
  expect(await mode(page)).toBe('GLIDE');
  const laid = await glider(page);
  expect(laid.launching).toBe(true);
  expect(laid.rise).toBeLessThan(0.3);
  await page.keyboard.press('KeyV'); // chase: see the wing come up
  await page.waitForFunction(
    () => (window.__sim as unknown as { glider: GliderHandle }).glider.state.rise > 0.55,
    null,
    { timeout: 10_000, polling: 'raf' },
  );
  await page.screenshot({ path: 'test-results/views/glide-launch.png' });
  // Off the snow at flying speed, and climbing away from it.
  await expect.poll(async () => (await glider(page)).launching, { timeout: 15_000 }).toBe(false);
  const off = await glider(page);
  expect(off.airspeed * 3.6).toBeGreaterThan(30);
  await expect.poll(async () => (await glider(page)).agl, { timeout: 10_000 }).toBeGreaterThan(4);
});

test('soaring a ridge: wind blowing up the slope holds the wing up', async ({ page }) => {
  test.setTimeout(120_000);
  await start(page, SLOPE);
  await page.keyboard.press('KeyP'); // from the drone, in the air
  await expect.poll(() => mode(page)).toBe('GLIDE');
  // Across the face (the fall line runs 27°), 60 m up. Still air first, then 30 km/h of wind
  // blowing straight up the slope (toward 207°).
  const fly = async (wind: boolean) => {
    await page.evaluate((wind) => {
      const sim = window.__sim as unknown as { setWingWind(x: number | null, z?: number): void };
      const toward = (207 * Math.PI) / 180;
      if (wind) sim.setWingWind(Math.sin(toward) * 8.3, -Math.cos(toward) * 8.3);
      else sim.setWingWind(null);
    }, wind);
    await placeGlider(page, 60, 117);
    await page.waitForTimeout(200);
    const before = await glider(page);
    await page.waitForTimeout(12_000);
    const after = await glider(page);
    return { climb: after.y - before.y, glide: await mode(page) };
  };
  const still = await fly(false);
  expect(still.glide).toBe('GLIDE');
  const soaring = await fly(true);
  expect(soaring.glide).toBe('GLIDE');
  await page.keyboard.press('KeyV');
  await page.waitForTimeout(300);
  await page.screenshot({ path: 'test-results/views/glide-ridge-soaring.png' });
  // In still air ~13 m lost in 12 s; the ridge lift more than makes up for it.
  expect(still.climb).toBeLessThan(-8);
  expect(soaring.climb - still.climb).toBeGreaterThan(15);
  await page.evaluate(() =>
    (window.__sim as unknown as { setWingWind(x: number | null): void }).setWingWind(null),
  );
});

test('a flared landing on the lake: brakes at a metre or two, a soft touchdown, on your skis', async ({
  page,
}) => {
  // Trimmed, 7 m over the frozen lake (ground ~2415.5 m): ~6 s to touchdown.
  await start(page, 'at=45.28856,6.5752,2440&heading=90&pitch=-10');
  await page.keyboard.press('KeyP');
  await expect.poll(() => mode(page)).toBe('GLIDE');
  await page.waitForTimeout(1500);
  await page.evaluate(() => {
    const sim = window.__sim as unknown as { glider: GliderHandle };
    const p = sim.glider.position;
    // Back west of the start so the glide east stays over the ice.
    sim.glider.place({
      east: p.x - 40,
      north: -p.z,
      altitude: 2415.5 + 7 + 1.7,
      heading: 90,
      pitch: -10,
    });
  });
  await page.keyboard.press('KeyV');
  // Hold the brakes from 1.6 m up, in-page so the timing is exact (a round trip is ~0.5 m).
  await page.evaluate(() => {
    const g = (window.__sim as unknown as { glider: GliderHandle }).glider;
    const tick = () => {
      if (g.agl < 1.6) {
        document.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyS', key: 's' }));
        return;
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await page.waitForFunction(
    () => (window.__sim as unknown as { glider: GliderHandle }).glider.state.left > 0.3,
    null,
    { timeout: 60_000, polling: 'raf' },
  );
  await page.waitForTimeout(250);
  await page.screenshot({ path: 'test-results/views/glide-flare.png' });
  await expect.poll(() => mode(page), { timeout: 20_000 }).toBe('SKI');
  await page.keyboard.up('KeyS');
  const landed = (await glider(page)).landing;
  expect(landed).not.toBeNull();
  expect(landed!.crash).toBe(false);
  expect(landed!.flared).toBe(true);
  expect(landed!.sink).toBeLessThan(3);
  expect(await hudNumber(page, 'speed')).toBeGreaterThan(2); // still moving on your skis
  await expect(page.locator('#notices')).not.toContainText('Crashed');
});

test('P from a standstill on the flat says so instead of silently re-landing', async ({ page }) => {
  // On the flat (the frozen lake), standing still: a wing won't inflate.
  await start(page, 'at=45.28856,6.5752,2416&heading=90&pitch=0');
  // Onto your skis if the pose link started in the drone (F lands it, standing still).
  if ((await mode(page)) === 'DRONE') await page.keyboard.press('KeyF');
  await expect.poll(() => mode(page)).toBe('SKI');
  await page.keyboard.press('KeyP');
  await page.waitForTimeout(150);
  // Stayed on skis, with a notice under the compass.
  expect(await mode(page)).toBe('SKI');
  await expect(page.locator('#hud')).toContainText(
    'Too slow and too flat to launch the paraglider',
  );
});

test('P again releases the wing and you drop on your skis', async ({ page }) => {
  await start(page, 'at=45.2981,6.5803,2600&heading=0&pitch=0'); // ~300 m above the village
  await page.keyboard.press('KeyP');
  await page.waitForTimeout(300);
  expect(await mode(page)).toBe('GLIDE');
  await page.keyboard.press('KeyP');
  await page.waitForTimeout(100);
  expect(await mode(page)).toBe('SKI');
});
