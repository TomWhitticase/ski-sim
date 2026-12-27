// What each part of the frame costs the GPU: loads one pose once, then cycles through
// variants with one thing switched off (or cheaper), a few seconds each, round after round,
// so a busy, shared GPU affects every variant alike. Reports each variant's median frame
// time and the difference from the baseline. Needs `pnpm dev` (SIM_PORT honoured).
//   node scripts/perf-passes.mjs [--pose village|ski-slope|meribel-forest|vista|<query>]
//        [--rounds 5] [--window 2] [--only name,name] [--graphics fast|default|fancy] [--dpr N]
//        [--land]   (out of the drone onto the snow there: the skier, third person, on the ground)
import { chromium } from '@playwright/test';

const POSES = {
  village: 'at=45.3005,6.5765,2420&heading=150&pitch=-18',
  'ski-slope': 'at=45.2830,6.5760,2600&heading=27&pitch=-10',
  'meribel-forest': 'at=45.3890,6.5700,1700&heading=120&pitch=-5',
  vista: 'at=45.2632,6.5610,3210&heading=25&pitch=0',
};

/** Each variant: JS run in the page to switch it on (`on`) and back (`off`). */
const restorePost = `sim.post.effects = null; sim.post.configure(sim.__effects);`;
const post = (change) =>
  `sim.__effects ??= { ...sim.post.effects }; sim.post.effects = null; ` +
  `sim.post.configure({ ...sim.__effects, ...${JSON.stringify(change)} });`;
const VARIANTS = {
  baseline: { on: '', off: '' },
  'no-ao': { on: post({ ao: false }), off: restorePost },
  'ao-half-res': {
    on: `sim.AO.resolution = 0.5; ${post({})}`,
    off: `sim.AO.resolution = sim.__aoRes; ${restorePost}`,
  },
  'ao-8-samples': {
    on: `sim.__aoSamples ??= sim.AO.samples; sim.AO.samples = 8; ${post({})}`,
    off: `sim.AO.samples = sim.__aoSamples; ${restorePost}`,
  },
  'no-bloom': { on: post({ bloom: false }), off: restorePost },
  'no-grade': { on: post({ grade: false }), off: restorePost },
  'no-post-msaa': {
    on: post({ post: false, ao: false, bloom: false, grade: false, smaa: false, samples: 4 }),
    off: restorePost,
  },
  'no-shadows': {
    on: `sim.environment.sunLight.castShadow = false;`,
    off: `sim.environment.sunLight.castShadow = true;`,
  },

  'shadows-every-frame': {
    on: `sim.environment.cachedShadows = false;`,
    off: `sim.environment.cachedShadows = true;`,
  },
  'near-cascade-frozen': {
    on: `sim.environment.sunLight.shadow.shadowNode.lights[0].shadow.autoUpdate = false;`,
    off: `sim.environment.sunLight.shadow.shadowNode.lights[0].shadow.autoUpdate = true;`,
  },
  'all-cascades-frozen': {
    on: `sim.environment.updateShadows = () => {}; for (const l of sim.environment.sunLight.shadow.shadowNode.lights) l.shadow.autoUpdate = false;`,
    off: `delete sim.environment.updateShadows; sim.environment.sunLight.shadow.shadowNode.lights[0].shadow.autoUpdate = true;`,
  },
  'no-far-terrain': {
    on: `sim.farTerrain.object.visible = false;`,
    off: `sim.farTerrain.object.visible = true;`,
  },
  'no-near-terrain': {
    on: `sim.nearTerrain.object.visible = false;`,
    off: `sim.nearTerrain.object.visible = true;`,
  },
  'near-no-cast': {
    on: `sim.nearTerrain.object.traverse((o) => { if (o.isMesh) o.castShadow = false; });`,
    off: `sim.nearTerrain.object.traverse((o) => { if (o.isMesh) o.castShadow = true; });`,
  },
  // The near terrain's shading cost: drawn with a plain lit material instead (same geometry).
  'near-plain-material': {
    on:
      `const m = sim.nearTerrain.object.children[0].material; sim.__nearMat = m; ` +
      `sim.__plain ??= new m.constructor({ side: m.side }); ` +
      `sim.nearTerrain.object.traverse((o) => { if (o.isMesh) o.material = sim.__plain; });`,
    off: `sim.nearTerrain.object.traverse((o) => { if (o.isMesh) o.material = sim.__nearMat; });`,
  },
  'no-forest': { on: `sim.forest.root.visible = false;`, off: `sim.forest.root.visible = true;` },
  'half-pixels': {
    on: `sim.__ratio = sim.renderer.getPixelRatio(); sim.renderer.setPixelRatio(sim.__ratio * 0.707);`,
    off: `sim.renderer.setPixelRatio(sim.__ratio);`,
  },
};

const arg = (name) =>
  process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : null;
const poseArg = arg('--pose') ?? 'village';
const pose = POSES[poseArg] ?? poseArg;
const rounds = Number(arg('--rounds') ?? 5);
const windowS = Number(arg('--window') ?? 2);
const only = arg('--only')?.split(',');
const preset = arg('--graphics');
const port = process.env.SIM_PORT ?? 5173;
const names = Object.keys(VARIANTS).filter((n) => n === 'baseline' || !only || only.includes(n));

const browser = await chromium.launch({
  args: [
    '--enable-gpu',
    '--enable-unsafe-webgpu',
    '--use-angle=metal',
    '--ignore-gpu-blocklist',
    '--disable-gpu-vsync',
    '--disable-frame-rate-limit',
  ],
});
const page = await browser.newPage({
  viewport: { width: 1600, height: 900 },
  deviceScaleFactor: Number(arg('--dpr') ?? 1),
});
// Pointer lock can't be granted headless: pretend it was, so keys reach the game.
await page.addInitScript(() => {
  Object.defineProperty(Document.prototype, 'pointerLockElement', {
    get: () => document.querySelector('#scene'),
  });
});
await page.goto(`http://localhost:${port}/`);
await page.evaluate(() => {
  localStorage.clear();
  localStorage.setItem('ski-sim.time-of-day', JSON.stringify({ seconds: 11 * 3600, rate: 0 }));
});
await page.goto(
  `http://localhost:${port}/?resort=les-3-vallees&${pose}&prof=1${preset ? `&graphics=${preset}` : ''}`,
);
await page.waitForFunction(() => (window.__sim?.frames ?? 0) > 30, null, { timeout: 120_000 });
await page.evaluate(() => {
  document.body.classList.add('flying');
  window.__sim.__aoRes = window.__sim.AO.resolution;
  document.dispatchEvent(new Event('pointerlockchange'));
});
if (process.argv.includes('--land')) await page.keyboard.press('KeyF');
await page.waitForTimeout(3000);

const run = (js) => page.evaluate(`(() => { const sim = window.__sim; ${js} })()`);
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const times = Object.fromEntries(names.map((n) => [n, []]));
for (let r = 0; r < rounds; r++) {
  for (const name of names) {
    await run(VARIANTS[name].on);
    await page.waitForTimeout(700); // recompiles, the adaptive resolution untouched (1x)
    await page.evaluate(() => window.__sim.prof.take());
    await page.waitForTimeout(windowS * 1000);
    const { interval } = await page.evaluate(() => window.__sim.prof.take());
    // The mean, not the median: uncapped, frames come in bursts (a long one, then several
    // short ones as the GPU queue drains), so only the mean is the GPU's cost per frame.
    const xs = interval.slice(1);
    times[name].push(xs.reduce((a, b) => a + b, 0) / xs.length);
    await run(VARIANTS[name].off);
  }
  process.stdout.write(`round ${r + 1}/${rounds}\r`);
}
const base = median(times.baseline);
console.log(
  `\n${poseArg}: mean frame time per variant (ms; median over rounds), ${rounds} rounds of ${windowS} s`,
);
for (const name of names) {
  const m = median(times[name]);
  const spread = `${Math.min(...times[name]).toFixed(1)}-${Math.max(...times[name]).toFixed(1)}`;
  console.log(
    `  ${name.padEnd(16)} ${m.toFixed(1).padStart(6)}  (${spread.padStart(11)})  ` +
      `${name === 'baseline' ? '' : `${(m - base >= 0 ? '+' : '') + (m - base).toFixed(1)} ms  ${(((m - base) / base) * 100).toFixed(0)}%`}`,
  );
}
await browser.close();
