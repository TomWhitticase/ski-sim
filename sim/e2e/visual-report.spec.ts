import { writeFileSync, mkdirSync } from 'node:fs';

import { expect, test } from '@playwright/test';

// Visual-style report (GitHub issue #19): renders a handful of representative poses with
// and without the dev-only `?fx=` look prototypes (`src/render/fx.ts`), so before/after
// pairs are reproducible. Not part of the regular suite's intent; run it on its own:
//
//   SIM_PORT=5193 VARIANTS="base;aces2;grade,bloom" POSES=vista,village \
//     npx playwright test e2e/visual-report.spec.ts
//
// VARIANTS is a ';'-separated list of fx lists ("base" = no fx). Each image goes to
// test-results/visual-report/<pose>__<variant>.png and fps.json records frames per second
// over 4 s (vsync off, 1600x900, pixel ratio 1). GPU=1 adds the median GPU frame time from
// timestamp queries (`gpu:` keys), which is the better measure of each prototype's cost.

interface Pose {
  name: string;
  query: string;
  /** Ski mode and view (third person 'chase' or 'first-person'); default the drone. */
  ski?: 'chase' | 'first-person';
  /** Local clock time (hours), paused. Default 11:00. */
  hour?: number;
}

const POSES: Pose[] = [
  // Cime de Caron looking NNE: Mont Blanc on the horizon, 60 km of far terrain.
  { name: 'vista', query: 'at=45.2632,6.5610,3210&heading=25&pitch=0' },
  { name: 'village', query: 'at=45.3005,6.5765,2420&heading=150&pitch=-18' },
  // On skis on a piste below the village (low altitude: you land on the snow).
  { name: 'ski-third', query: 'at=45.2830,6.5760,2000&heading=27&pitch=-6', ski: 'chase' },
  { name: 'ski-first', query: 'at=45.2830,6.5760,2000&heading=27&pitch=-6', ski: 'first-person' },
  { name: 'forest', query: 'at=45.3890,6.5700,1700&heading=120&pitch=-5' },
  { name: 'station', query: 'at=45.34308,6.57994,2403&heading=135&pitch=-8' },
  // Low sun over the Caron face from the village.
  { name: 'golden', query: 'at=45.2985,6.5830,2450&heading=215&pitch=5', hour: 16.9 },
  { name: 'glacier', query: 'at=45.2700,6.6600,3300&heading=120&pitch=-15' },
];

const want = process.env.POSES?.split(',') ?? null;
const variants = (process.env.VARIANTS ?? 'base').split(';').map((v) => v.trim());
const out = 'test-results/visual-report';
const gpu = process.env.GPU === '1';
const fps: Record<string, number> = {};

test.use({
  // DPR=2: a Retina display (the sim's desktop budget renders up to 2x), GPU-bound.
  deviceScaleFactor: Number(process.env.DPR ?? 1),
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
  writeFileSync(`${out}/fps.json`, JSON.stringify(fps, null, 2));
});

for (const pose of POSES) {
  if (want && !want.includes(pose.name)) continue;
  test(pose.name, async ({ page }) => {
    test.setTimeout(90_000 * variants.length);
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
    await page.addInitScript(
      ([ski, hour]) => {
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
        if (ski) {
          localStorage.setItem('ski-sim.mode', 'ski');
          localStorage.setItem('ski-sim.view', ski);
        } else localStorage.removeItem('ski-sim.mode');
      },
      [pose.ski ?? '', String(pose.hour ?? 11)] as const,
    );
    for (const variant of variants) {
      // GPU=1: also time the GPU with timestamp queries (`gpu` flag; "base" renders as today).
      const list = [variant === 'base' ? '' : variant, gpu ? 'gpu' : ''].filter(Boolean).join(',');
      const fx = list ? `&fx=${list}` : '';
      await page.goto(`/?resort=les-3-vallees&${pose.query}${fx}`);
      await page.waitForFunction(() => (window.__sim?.frames ?? 0) > 30, null, {
        timeout: 90_000,
      });
      await page.evaluate(() => document.body.classList.add('flying'));
      await page.addStyleTag({
        content: '#click-to-play, #toasts, .notice { display: none !important; }',
      });
      // Trees and terrain tiles stream in round the camera; let them settle.
      await page.waitForTimeout(2500);
      const a = await page.evaluate(() => window.__sim!.frames);
      await page.waitForTimeout(4000);
      const b = await page.evaluate(() => window.__sim!.frames);
      fps[`${pose.name}__${variant}`] = Math.round(((b - a) / 4) * 10) / 10;
      fps[`ratio:${pose.name}__${variant}`] = await page.evaluate(() =>
        (
          window.__sim as unknown as { renderer: { getPixelRatio(): number } }
        ).renderer.getPixelRatio(),
      );
      if (gpu) {
        const ms = await page.evaluate(() => {
          const times = (window.__sim as unknown as { lookFx: { gpuMs: number[] } }).lookFx.gpuMs
            .slice(-120)
            .sort((x, y) => x - y);
          return times[Math.floor(times.length / 2)] ?? NaN;
        });
        fps[`gpu:${pose.name}__${variant}`] = Math.round(ms * 100) / 100;
      }
      const file = variant.replace(/[^a-z0-9=.,-]/gi, '_');
      await page.screenshot({ path: `${out}/${pose.name}__${file}.png` });
    }
    expect(errors).toEqual([]);
  });
}
