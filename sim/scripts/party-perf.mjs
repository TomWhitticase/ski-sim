// Frame rate with a party of skiers in view (issue #36): the classic code-built skier against
// the MakeHuman bodies. Needs `pnpm dev` running. Usage:
//   SIM_PORT=5231 node scripts/party-perf.mjs [--n 16] [--far] [--uncapped] [--webgl] [--mobile] classic female male
// For each body: loads the frozen lake on skis (chase view), adds N skiers in that body spread
// 6–30 m in front of the camera (--far: 70–100 m, the light versions), re-poses them every frame
// (as remote players are), then reports fps, draw calls, triangles and the CPU time of posing
// them. On `main` (no Wardrobe) every variant is the classic skier.
import { chromium, devices } from '@playwright/test';

const arg = (name, d) =>
  process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : d;
const n = Number(arg('--n', 16));
const uncapped = process.argv.includes('--uncapped');
const webgl = process.argv.includes('--webgl');
const mobile = process.argv.includes('--mobile');
const far = process.argv.includes('--far');
const variants = process.argv
  .slice(2)
  .filter((a, i, all) => !a.startsWith('--') && all[i - 1] !== '--n');
const port = process.env.SIM_PORT ?? 5173;
// The frozen lake: the skier stands still, so the party stays in view.
const POSE = 'at=45.28856,6.5752,1900&heading=90&pitch=-5';

const browser = await chromium.launch({
  headless: true,
  args: [
    '--enable-gpu',
    '--enable-unsafe-webgpu',
    '--use-angle=metal',
    '--ignore-gpu-blocklist',
    ...(uncapped ? ['--disable-gpu-vsync', '--disable-frame-rate-limit'] : []),
  ],
});
const { userAgent, isMobile, hasTouch, deviceScaleFactor } = devices['iPhone 14'];
for (const v of variants.length ? variants : ['female']) {
  const page = await browser.newPage(
    mobile
      ? { userAgent, isMobile, hasTouch, deviceScaleFactor, viewport: { width: 844, height: 390 } }
      : { viewport: { width: 1600, height: 900 } },
  );
  await page.addInitScript(() => {
    localStorage.setItem('ski-sim.mode', 'ski');
    localStorage.setItem('ski-sim.view', 'chase');
    localStorage.setItem('ski-sim.time-of-day', JSON.stringify({ time: 11.5, rate: 0 }));
  });
  const q = `resort=les-3-vallees&${POSE}&skier=${v}${webgl ? '&webgl=1' : ''}${mobile ? '&touch=1' : ''}`;
  const t0 = Date.now();
  await page.goto(`http://localhost:${port}/?${q}`);
  await page.waitForFunction(() => (window.__sim?.frames ?? 0) > 10, null, { timeout: 90_000 });
  const load = Date.now() - t0;
  await page.addStyleTag({
    content: '#hud, #labels, .world-label, #click-to-play { visibility: hidden !important; }',
  });
  const r = await page.evaluate(
    async ([n, far]) => {
      const sim = window.__sim;
      const me = sim.ski.model;
      const Ctor = me.constructor;
      const cam = sim.camera;
      const fwd = cam.getWorldDirection(cam.position.clone());
      fwd.y = 0;
      fwd.normalize();
      const right = fwd.clone().set(-fwd.z, 0, fwd.x);
      const models = [];
      for (let i = 0; i < n; i++) {
        const m = new Ctor();
        if (me.currentOutfit) m.setOutfit(me.currentOutfit);
        m.setJacket(`hsl(${(i * 47) % 360}, 70%, 50%)`);
        const d = (far ? 70 : 6) + (i % 8) * (far ? 4 : 3);
        const s = (Math.floor(i / 8) - 0.5) * 6 + ((i % 2) - 0.5) * 2;
        m.root.position.copy(cam.position).addScaledVector(fwd, d).addScaledVector(right, s);
        m.root.position.y = sim.groundHeight(m.root.position.x, m.root.position.z);
        m.root.quaternion.copy(sim.ski.skier.quaternion);
        sim.scene.add(m.root);
        models.push(m);
      }
      const t = performance.now();
      while (performance.now() - t < 30000 && models.some((m) => m.human && !m.human.isReady))
        await new Promise((r) => setTimeout(r, 100));
      let poseMs = 0;
      let poses = 0;
      let on = true;
      const loop = () => {
        if (!on) return;
        const a = performance.now();
        for (const m of models) m.apply(sim.ski.stance, sim.ski.bodyUp);
        poseMs += performance.now() - a;
        poses += models.length;
        requestAnimationFrame(loop);
      };
      requestAnimationFrame(loop);
      await new Promise((r) => setTimeout(r, 2500));
      const f0 = sim.frames;
      const p0 = poseMs;
      const n0 = poses;
      const w0 = performance.now();
      await new Promise((r) => setTimeout(r, 5000));
      const fps = ((sim.frames - f0) * 1000) / (performance.now() - w0);
      on = false;
      const info = sim.renderer.info.render;
      return {
        fps: +fps.toFixed(1),
        drawCalls: info.drawCalls ?? info.calls,
        triangles: info.triangles,
        poseUsPerSkier: +(((poseMs - p0) / (poses - n0)) * 1000).toFixed(1),
      };
    },
    [n, far],
  );
  if (process.env.SHOT)
    await page.screenshot({
      path: `${process.env.SHOT}/party-${v}${webgl ? '-webgl' : ''}${mobile ? '-mobile' : ''}.png`,
    });
  console.log(JSON.stringify({ variant: v, n, far, uncapped, webgl, mobile, loadMs: load, ...r }));
  await page.close();
}
await browser.close();
