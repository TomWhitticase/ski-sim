import { mkdirSync, writeFileSync } from 'node:fs';

import { devices, expect, type Page, test } from '@playwright/test';

// The look (render/look.ts, render/post.ts): a fixed set of poses across the day and the
// weather, rendered once per graphics preset, so before/after pairs of any rendering change
// are reproducible. Skipped unless LOOK is set; run it on its own:
//
//   LOOK=1 SIM_PORT=5195 VARIANTS="default;fast" OUT=/tmp/look POSES=vista,village \
//     npx playwright test e2e/look.spec.ts
//
// VARIANTS is a ';'-separated list of `?graphics=` presets ("saved" = none in the URL).
// Each image goes to <OUT>/<pose>__<variant>.png (default test-results/look; Playwright
// clears test-results on every run, so point OUT elsewhere to keep them) and fps.json
// records frames per second over 4 s with vsync off (1600x900, pixel ratio 1).
// DEVICE=phone renders on an emulated iPhone 14 on its side instead (844x390 at 3x, touch:
// the phone's quality tier), for phone before/after pairs.

interface Pose {
  name: string;
  query: string;
  /** Ski mode and view (third person 'chase' or 'first-person'); default the drone. */
  ski?: 'chase' | 'first-person';
  /** The drone in third person (its chase camera). */
  droneChase?: boolean;
  /** Local clock time (hours), paused. Default 11:00. */
  hour?: number;
  /** A weather preset (`env/weather-presets.ts`): a set scene, no network. */
  weather?: string;
  /** Board the Moraine gondola and ride out of the station (the cabin interior). */
  cabin?: boolean;
}

const VERDONS = 'at=45.40293,6.62513,1500&heading=218&pitch=2';
const POSES: Pose[] = [
  // Cime de Caron looking NNE: Mont Blanc on the horizon, 60 km of far terrain.
  { name: 'vista', query: 'at=45.2632,6.5610,3210&heading=25&pitch=0' },
  { name: 'village', query: 'at=45.3005,6.5765,2420&heading=150&pitch=-18' },
  // On skis on a piste below the village (low altitude: you land on the snow).
  { name: 'ski-third', query: 'at=45.2830,6.5760,2000&heading=27&pitch=-6', ski: 'chase' },
  { name: 'ski-first', query: 'at=45.2830,6.5760,2000&heading=27&pitch=-6', ski: 'first-person' },
  { name: 'forest', query: 'at=45.3890,6.5700,1700&heading=120&pitch=-5' },
  // Bouquetin chairlift's bottom station, close.
  { name: 'station', query: 'at=45.34308,6.57994,2403&heading=135&pitch=-8' },
  // Low sun over the Caron face from the village, then the sun going down.
  { name: 'golden', query: 'at=45.2985,6.5830,2450&heading=215&pitch=5', hour: 16.9 },
  { name: 'sunset', query: 'at=45.2985,6.5830,2450&heading=245&pitch=3', hour: 17.75 },
  { name: 'glacier', query: 'at=45.2700,6.6600,3300&heading=120&pitch=-15' },
  // 22:00: the floodlit Verdons run in Courchevel 1850 on skis, and the village's windows.
  { name: 'night-floodlit', query: VERDONS, ski: 'chase', hour: 22 },
  { name: 'night-village', query: 'at=45.3005,6.5765,2420&heading=150&pitch=-18', hour: 22 },
  // Weather presets: flat light under overcast, a whiteout in heavy snow, in the fog of
  // the Belleville valley, and the same fog as a sea of cloud from Cime de Caron.
  {
    name: 'overcast',
    query: 'at=45.2830,6.5760,2000&heading=27&pitch=-6',
    ski: 'chase',
    weather: 'overcast',
  },
  {
    name: 'heavy-snow',
    query: 'at=45.2830,6.5760,2000&heading=27&pitch=-6',
    ski: 'chase',
    weather: 'heavy-snow',
  },
  {
    name: 'in-cloud',
    query: 'at=45.3790,6.5060,1000&heading=150&pitch=0',
    ski: 'chase',
    weather: 'fog',
  },
  {
    name: 'sea-of-cloud',
    query: 'at=45.2632,6.5610,3210&heading=330&pitch=-8',
    weather: 'fog',
  },
  // Inside a Moraine gondola cabin, out of the station.
  {
    name: 'cabin',
    query: 'at=45.2877102,6.5831979,2352&heading=133&pitch=-5',
    ski: 'first-person',
    cabin: true,
  },
  // God rays: looking toward the sun behind the Caron ridge at 16:54 (the `golden` pose),
  // through the Méribel forest in the afternoon, a high sun at 13:00 from Cime de Caron, the
  // golden pose under overcast and at night (none of either).
  {
    name: 'rays-forest',
    query: 'at=45.3890,6.5700,1700&heading=222&pitch=6',
    ski: 'first-person',
    hour: 15.4,
  },
  { name: 'rays-high', query: 'at=45.2632,6.5610,3210&heading=185&pitch=18', hour: 13 },
  {
    name: 'rays-overcast',
    query: 'at=45.2985,6.5830,2450&heading=215&pitch=5',
    hour: 16.9,
    weather: 'overcast',
  },
  { name: 'rays-night', query: 'at=45.2985,6.5830,2450&heading=215&pitch=5', hour: 21 },
  // Your own drone in third person over the village.
  {
    name: 'drone-third',
    query: 'at=45.2985,6.5830,2350&heading=215&pitch=-4',
    droneChase: true,
  },
];

const want = process.env.POSES?.split(',') ?? null;
const variants = (process.env.VARIANTS ?? 'saved').split(';').map((v) => v.trim());
const out = process.env.OUT ?? 'test-results/look';
const fps: Record<string, number> = {};

test.skip(!process.env.LOOK, 'look review: LOOK=1 to run');
if (process.env.DEVICE === 'phone') {
  const { userAgent } = devices['iPhone 14'];
  test.use({
    userAgent,
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 3,
    viewport: { width: 844, height: 390 },
  });
}
test.use({
  launchOptions: {
    args: [
      '--enable-gpu',
      '--enable-unsafe-webgpu',
      '--use-angle=metal',
      '--ignore-gpu-blocklist',
      // Uncapped frame rate, so fps compares GPU cost between variants.
      '--disable-gpu-vsync',
      '--disable-frame-rate-limit',
    ],
  },
});

test.afterAll(() => {
  mkdirSync(out, { recursive: true });
  writeFileSync(`${out}/fps-${Date.now()}.json`, JSON.stringify(fps, null, 2));
});

async function board(page: Page): Promise<void> {
  await page.evaluate(() => document.dispatchEvent(new Event('pointerlockchange')));
  await page.keyboard.press('KeyF');
  await expect(page.locator('#prompt')).toContainText('ride Moraine', { timeout: 20_000 });
  await page.keyboard.press('KeyE');
  await expect(page.locator('#prompt')).toContainText(/S to skip/, { timeout: 60_000 });
  await page.waitForTimeout(800);
  await page.keyboard.down('KeyW');
  await page.waitForTimeout(2500);
  await page.keyboard.up('KeyW');
}

for (const pose of POSES) {
  if (want && !want.includes(pose.name)) continue;
  test(pose.name, async ({ page }) => {
    test.setTimeout(120_000 * variants.length);
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
    await page.addInitScript(
      ([ski, hour, weather, drone, cabin]) => {
        // The player's defaults: no labels, no piste colours, and no HUD (the scene alone).
        localStorage.setItem(
          'ski-sim.labels',
          JSON.stringify({
            lift: false,
            peak: false,
            restaurant: false,
            airfield: false,
            pistes: false,
            hud: false,
          }),
        );
        localStorage.setItem(
          'ski-sim.time-of-day',
          JSON.stringify({ seconds: Number(hour) * 3600, rate: 0 }),
        );
        localStorage.setItem(
          'ski-sim.weather',
          JSON.stringify({
            'les-3-vallees': weather ? { mode: 'preset', preset: weather } : { mode: 'clear' },
          }),
        );
        if (ski && !cabin) {
          localStorage.setItem('ski-sim.mode', 'ski');
          localStorage.setItem('ski-sim.view', ski);
        } else {
          localStorage.removeItem('ski-sim.mode');
          localStorage.setItem('ski-sim.view', drone ? 'chase' : 'first-person');
        }
        if (cabin)
          Object.defineProperty(Document.prototype, 'pointerLockElement', {
            get: () => document.querySelector('#scene'),
          });
      },
      [
        pose.ski ?? '',
        String(pose.hour ?? 11),
        pose.weather ?? '',
        pose.droneChase ? '1' : '',
        pose.cabin ? '1' : '',
      ] as const,
    );
    for (const variant of variants) {
      const g = variant === 'saved' ? '' : `&graphics=${variant}`;
      await page.goto(`/?resort=les-3-vallees&${pose.query}${g}`);
      await page.waitForFunction(() => (window.__sim?.frames ?? 0) > 30, null, {
        timeout: 90_000,
      });
      if (pose.weather)
        await page.waitForFunction(
          () =>
            (window.__sim as unknown as { weather: { status: string } }).weather.status === 'ready',
          null,
          { timeout: 30_000 },
        );
      if (pose.cabin) await board(page);
      await page.evaluate(() => document.body.classList.add('flying'));
      await page.addStyleTag({
        content: '#click-to-play, #toasts, .notice, #hud, #touch { display: none !important; }',
      });
      // Trees and terrain tiles stream in round the camera; let them settle.
      await page.waitForTimeout(2500);
      const a = await page.evaluate(() => window.__sim!.frames);
      await page.waitForTimeout(4000);
      const b = await page.evaluate(() => window.__sim!.frames);
      fps[`${pose.name}__${variant}`] = Math.round(((b - a) / 4) * 10) / 10;
      await page.screenshot({ path: `${out}/${pose.name}__${variant}.png` });
    }
    expect(errors).toEqual([]);
  });
}
