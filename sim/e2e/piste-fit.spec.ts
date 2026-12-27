import { readFileSync } from 'node:fs';

import { test } from '@playwright/test';

// Before/after stills of the drawn piste edges (pipeline/piste_fit.py), skipped unless
// PISTE_FIT=<poses.json>: [{ name, resort, at, heading, pitch }]. Each pose is rendered for
// every resort id in VARIANTS (comma-separated suffixes appended to `resort`, e.g.
// "-before," renders chamonix-before then chamonix), into OUT (default test-results/piste-fit).
const file = process.env.PISTE_FIT;
const variants = (process.env.VARIANTS ?? '').split(',');
const out = process.env.OUT ?? 'test-results/piste-fit';
type Pose = { name: string; resort: string; at: string; heading: number; pitch: number };
const poses: Pose[] = file ? (JSON.parse(readFileSync(file, 'utf8')) as Pose[]) : [];

test.skip(!file, 'set PISTE_FIT=<poses.json> to render piste fit stills');

for (const pose of poses) {
  for (const suffix of variants) {
    test(`${pose.name}${suffix}`, async ({ page }) => {
      await page.addInitScript(() => {
        localStorage.setItem('ski-sim.view', 'first-person');
      });
      const q = `resort=${pose.resort}${suffix}&at=${pose.at}&heading=${pose.heading}&pitch=${pose.pitch}`;
      await page.goto(`/?${q}`);
      await page.waitForFunction(() => (window.__sim?.frames ?? 0) > 40, null, {
        timeout: 120_000,
      });
      await page.evaluate(() => document.body.classList.add('flying'));
      await page.addStyleTag({ content: '#hud, .label, #labels { display: none !important; }' });
      await page.waitForTimeout(1500);
      await page.screenshot({ path: `${out}/${pose.name}${suffix || '-after'}.png` });
    });
  }
}
