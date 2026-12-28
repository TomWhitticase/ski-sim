// Measures load time and frame times at fixed camera poses, standing still or moving fast
// along a route, against the running dev server (pnpm dev). Usage:
//   pnpm perf [--headed] [--only name,name] [--mobile] [--glass full|light|tint] [--hub]
//             [--graphics fast|default|fancy] [--uncapped] [--dpr N] [--labels] [--query q]
//             [--route drone|ski] [--speed m/s] [--seconds N] [--repeat N]
//             [--eval "js"] [--json out.json] [--trace out.json] [--sections]
//             [--cpuprofile out.cpuprofile] [--uploads]
//   --mobile   an iPhone 14 on its side (touch, the phone's quality settings and HUD)
//   --glass    the interface glass strength (default: the device's)
//   --hub      with the Options hub open over the world (the most glass on screen)
//   --graphics a graphics preset for every pose (`?graphics=`; default: the saved/Default one)
//   --uncapped no vsync or frame-rate cap, so fps above 60 compares GPU cost
//   --dpr      the device pixel ratio (default 1; a Retina Mac is 2)
//   --labels   every label kind and the piste colours on (a new player has them all off)
//   --query    extra URL parameters for every pose, e.g. --query "webgl=1"
//   --route    instead of the poses: `drone` flies a fixed route across the 3 Vallées at
//              --speed (default 250 m/s) ~80 m above the ground; `ski` skis Mauduit
//              (3.5 km, 1,050 m down) tucked, steered down its centreline
//   --seconds  how long to measure (default 5 at a pose, 30 on a route), after a warm-up
//   --repeat   measure each pose / route N times (fresh page each time)
//   --eval     JavaScript run in the page once the world is up (`sim` is window.__sim),
//              e.g. to switch a pass off: --eval "sim.farTerrain.object.visible = false"
//   --json     write every run's numbers to a file (for A/B comparisons)
//   --trace    record a Chrome trace of the first run's measured window (chrome://tracing)
//   --cpuprofile record a V8 CPU profile of the first run's measured window (open it in
//              Chrome DevTools' Performance panel) and print the functions with the most
//              self time
//   --uploads  count the vertex/instance buffer uploads per frame (WebGPU writeBuffer) by
//              the mesh they belong to
//   --sections print each system's CPU time per frame (mean, p99, max) and what the
//              hitches (frames over 33 ms) spent their time on
// Frame times come from `?prof=1` (render/frame-profiler.ts): the interval between frame
// loop starts, the loop's own CPU time and its split by system.
import { writeFileSync } from 'node:fs';

import { chromium, devices } from '@playwright/test';

const POSES = {
  spawn: '',
  village: 'at=45.3005,6.5765,2420&heading=150&pitch=-18',
  'mont-blanc-horizon': 'at=45.2632,6.5610,3210&heading=25&pitch=0',
  'ski-slope': 'at=45.2830,6.5760,2600&heading=27&pitch=-10',
  // Mountain restaurants above St. Anton (Krazy Kanguruh, Mooserwirt, Sennhütte...).
  'st-anton-huts': 'resort=arlberg&at=47.129080,10.256784,1467&heading=328&pitch=-10',
  'meribel-forest': 'at=45.3890,6.5700,1700&heading=120&pitch=-5',
  // Weather on: a sea of cloud in the Belleville valley seen from above (Open-Meteo
  // answered here, nothing fetched), and the same pose with no weather.
  'sea-of-cloud': 'at=45.2760,6.5620,3500&heading=355&pitch=-12&weather=sea',
  'sea-of-cloud-clear': 'at=45.2760,6.5620,3500&heading=355&pitch=-12',
  // A low sun over the Caron face from the village at 16:54 (`hour`: the clock, paused): the
  // god rays' worst case, the sun on screen.
  golden: 'at=45.2985,6.5830,2450&heading=215&pitch=5&hour=16.9',
  // Courchevel's altiport from the approach: runway paint, snowbanks, aprons, buildings.
  'courchevel-altiport': 'at=45.40096,6.63968,1965&heading=224&pitch=-3',
  // Courchevel 1850's streets and the hairpins below: the most road tiles in view.
  'courchevel-roads': 'at=45.41350,6.64250,1960&heading=225&pitch=-24',
};

/** Open-Meteo's answer: saturated below 2,600 m north of the ridge, dry elsewhere. */
function seaOfCloud(url) {
  const start = Date.parse(`${url.searchParams.get('start_date')}T00:00:00Z`);
  const time = Array.from({ length: 72 }, (_, i) =>
    new Date(start + i * 3_600_000).toISOString().slice(0, 16),
  );
  const list = (k) => (url.searchParams.get(k) ?? '').split(',').filter(Boolean).map(Number);
  const lats = list('latitude');
  const elevations = list('elevation');
  const pressure = url.searchParams.get('hourly').includes('hPa');
  return lats.map((lat, i) => {
    const cloud = lat > 45.27 && elevations[i] < 2600;
    const fill = (v) => time.map(() => (pressure ? null : v));
    return {
      hourly: {
        time,
        temperature_2m: fill(-3),
        relative_humidity_2m: fill(cloud ? 100 : 40),
        precipitation: fill(0),
        snowfall: fill(0),
        cloud_cover_low: fill(cloud ? 100 : 0),
        cloud_cover_mid: fill(0),
        cloud_cover_high: fill(0),
        wind_speed_10m: fill(3),
        wind_direction_10m: fill(270),
        wind_gusts_10m: fill(8),
      },
    };
  });
}
/** The drone's route: Val Thorens, Les Menuires, Méribel, Courchevel 1850 and back to Mottaret. */
const DRONE_ROUTE = [
  [45.2975, 6.5795],
  [45.3245, 6.5385],
  [45.357, 6.5765],
  [45.396, 6.5665],
  [45.4145, 6.6345],
  [45.3755, 6.5965],
];
/** The run skied with `--route ski`. */
const SKI_RUN = 'Mauduit';

const arg = (name) =>
  process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : null;
const only = arg('--only')?.split(',') ?? null;
const mobile = process.argv.includes('--mobile');
const glass = arg('--glass');
const hub = process.argv.includes('--hub');
const preset = arg('--graphics');
const uncapped = process.argv.includes('--uncapped');
const route = arg('--route');
const speed = Number(arg('--speed') ?? 250);
const seconds = Number(arg('--seconds') ?? (route ? 30 : 5));
const repeat = Number(arg('--repeat') ?? 1);
const evalJs = arg('--eval');
const jsonOut = arg('--json');
const traceOut = arg('--trace');
const cpuOut = arg('--cpuprofile');
const dpr = Number(arg('--dpr') ?? 1);
const labelsOn = process.argv.includes('--labels');
const extraQuery = arg('--query');
const showSections = process.argv.includes('--sections');
const uploads = process.argv.includes('--uploads');
const port = process.env.SIM_PORT ?? 5173;

const browser = await chromium.launch({
  headless: !process.argv.includes('--headed'),
  args: [
    '--enable-gpu',
    '--enable-unsafe-webgpu',
    '--use-angle=metal',
    '--ignore-gpu-blocklist',
    ...(uncapped ? ['--disable-gpu-vsync', '--disable-frame-rate-limit'] : []),
  ],
});
const { userAgent, isMobile, hasTouch, deviceScaleFactor } = devices['iPhone 14'];
const context = await browser.newContext(
  mobile
    ? { userAgent, isMobile, hasTouch, deviceScaleFactor, viewport: { width: 844, height: 390 } }
    : { viewport: { width: 1600, height: 900 }, deviceScaleFactor: dpr },
);
// Pointer lock can't be granted headless: pretend it was, so keys reach the game.
await context.addInitScript(() => {
  Object.defineProperty(Document.prototype, 'pointerLockElement', {
    get: () => document.querySelector('#scene'),
  });
});

const quantile = (sorted, q) =>
  sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : NaN;
function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mean = values.reduce((a, b) => a + b, 0) / Math.max(1, values.length);
  return {
    mean,
    p50: quantile(sorted, 0.5),
    p95: quantile(sorted, 0.95),
    p99: quantile(sorted, 0.99),
    max: sorted[sorted.length - 1] ?? NaN,
  };
}

/** Set up the page for a route, in the page: called from the frame loop's `beforeFrame`. */
async function startRoute(page) {
  if (route === 'drone') {
    await page.evaluate(
      ([points, speed]) => {
        const sim = window.__sim;
        const pts = points.map(([lat, lon]) => sim.frame.toLocal(lat, lon));
        const legs = [];
        let total = 0;
        for (let i = 1; i < pts.length; i++) {
          const a = pts[i - 1];
          const b = pts[i];
          const length = Math.hypot(b.east - a.east, b.north - a.north);
          legs.push({ a, b, length, from: total });
          total += length;
        }
        let travelled = 0;
        let altitude = null;
        const at = (d) => {
          d %= total;
          const leg = legs.find((l) => d < l.from + l.length) ?? legs[legs.length - 1];
          const t = (d - leg.from) / leg.length;
          return {
            east: leg.a.east + (leg.b.east - leg.a.east) * t,
            north: leg.a.north + (leg.b.north - leg.a.north) * t,
            heading:
              (Math.atan2(leg.b.east - leg.a.east, leg.b.north - leg.a.north) * 180) / Math.PI,
          };
        };
        sim.beforeFrame = (dt) => {
          travelled += speed * dt;
          const p = at(travelled);
          // ~80 m over the highest ground in the next ~1.5 s, eased so it climbs and dips smoothly.
          let ground = -Infinity;
          for (let k = 0; k <= 6; k++) {
            const q = at(travelled + (k * speed * 1.5) / 6);
            ground = Math.max(ground, sim.groundHeight(q.east, -q.north));
          }
          const want = ground + 80;
          altitude = altitude === null ? want : altitude + (want - altitude) * Math.min(1, dt * 2);
          sim.fly.position.set(p.east, altitude, -p.north);
          sim.fly.look.heading = p.heading;
          sim.fly.look.pitchDegrees = -8;
        };
      },
      [DRONE_ROUTE, speed],
    );
  } else if (route === 'ski') {
    const pistes = await (await fetch(`http://localhost:${port}/les-3-vallees/pistes.json`)).json();
    const run = pistes.pistes.find((p) => p.name === SKI_RUN && p.lines.length === 1);
    const line = run.lines[0];
    await page.keyboard.press('KeyF'); // out of the drone onto the snow
    await page.waitForTimeout(300);
    await page.evaluate((line) => {
      const sim = window.__sim;
      const pts = line.map(([east, north]) => ({ east, north }));
      const place = () => {
        const [a, b] = pts;
        const heading = (Math.atan2(b.east - a.east, b.north - a.north) * 180) / Math.PI;
        const v = sim.ski.velocity.clone().set(b.east - a.east, 0, -(b.north - a.north));
        v.setLength(15);
        sim.ski.place({ east: a.east, north: a.north, altitude: 0, heading, pitch: -8 }, v);
        sim.ski.tucked = true;
        sim.runs = (sim.runs ?? 0) + 1;
      };
      place();
      let i = 0;
      sim.beforeFrame = () => {
        const f = sim.ski.feet;
        const e = f.x;
        const n = -f.z;
        // Nearest centreline point from here on, then aim 40 m further down the run.
        while (
          i < pts.length - 1 &&
          Math.hypot(pts[i + 1].east - e, pts[i + 1].north - n) <
            Math.hypot(pts[i].east - e, pts[i].north - n)
        )
          i++;
        let j = i;
        while (j < pts.length - 1 && Math.hypot(pts[j].east - e, pts[j].north - n) < 40) j++;
        const t = pts[j];
        if (j >= pts.length - 1 || sim.ski.crashed || (sim.ski.speed < 3 && i > 3)) {
          i = 0;
          place(); // the bottom (or a stop): back to the top
          return;
        }
        sim.ski.look.heading = (Math.atan2(t.east - e, t.north - n) * 180) / Math.PI;
        sim.ski.tucked = true;
      };
    }, line);
  }
}

/** The functions with the most self time in a V8 CPU profile, and where they are. */
function printProfile(profile) {
  const dt = profile.timeDeltas.reduce((a, b) => a + b, 0) / 1000 / profile.samples.length;
  const byId = new Map(profile.nodes.map((n) => [n.id, n]));
  const self = new Map();
  for (const id of profile.samples) {
    const { callFrame: f } = byId.get(id);
    const key = `${f.functionName || '(anonymous)'}  ${f.url.split('/').slice(-2).join('/').split('?')[0]}:${f.lineNumber + 1}`;
    self.set(key, (self.get(key) ?? 0) + dt);
  }
  const total = profile.samples.length * dt;
  console.log(`  CPU profile: ${(total / 1000).toFixed(1)} s sampled; top self time:`);
  for (const [k, ms] of [...self].sort((a, b) => b[1] - a[1]).slice(0, 30))
    console.log(`    ${((ms / total) * 100).toFixed(1).padStart(5)}%  ${k}`);
}

const runs = [];
const targets = route ? { [`route-${route}`]: POSES['ski-slope'] } : POSES;
for (let r = 0; r < repeat; r++)
  for (const [name, query] of Object.entries(targets)) {
    if (only && !only.includes(name)) continue;
    const page = await context.newPage();
    await page.route('**/*open-meteo.com/**', (route) =>
      route.fulfill({ json: seaOfCloud(new URL(route.request().url())) }),
    );
    const weather = query.includes('weather=sea')
      ? { 'les-3-vallees': { mode: 'past', date: '2024-01-10' } }
      : {};
    await page.goto(`http://localhost:${port}/`);
    const hour = Number(new URLSearchParams(query).get('hour') ?? 11);
    await page.evaluate(
      ([w, g, labels, hour]) => {
        localStorage.clear();
        localStorage.setItem('ski-sim.weather', JSON.stringify(w));
        localStorage.setItem(
          'ski-sim.time-of-day',
          JSON.stringify({ seconds: hour * 3600, rate: 0 }),
        );
        if (g) localStorage.setItem('ski-sim.display', JSON.stringify({ glass: g, uiScale: 1 }));
        if (labels)
          localStorage.setItem(
            'ski-sim.labels',
            JSON.stringify({
              lift: true,
              peak: true,
              restaurant: true,
              airfield: true,
              pistes: true,
            }),
          );
      },
      [weather, glass, labelsOn, hour],
    );
    const start = Date.now();
    // A link naming no resort opens the menu: the poses are of the 3 Vallées unless they say.
    const resort = query.includes('resort=') ? '' : 'resort=les-3-vallees&';
    const q = `${resort}${query}&prof=1${preset ? `&graphics=${preset}` : ''}${extraQuery ? `&${extraQuery}` : ''}`;
    await page.goto(`http://localhost:${port}/?${q}`);
    await page.waitForFunction(() => (window.__sim?.frames ?? 0) > 0, null, { timeout: 90_000 });
    const firstFrame = Date.now() - start;
    await page.evaluate(() => {
      document.body.classList.add('flying');
      document.dispatchEvent(new Event('pointerlockchange'));
    });
    if (hub) await page.evaluate(() => document.querySelector('#options').showModal());
    if (evalJs) await page.evaluate(`(() => { const sim = window.__sim; ${evalJs}; })()`);
    await page.waitForTimeout(2000); // shaders compile, the first tiles build
    if (route) {
      await startRoute(page);
      await page.waitForTimeout(3000); // up to speed
    }
    await page.evaluate(() => window.__sim.prof.take());
    if (uploads)
      await page.evaluate(() => {
        const sim = window.__sim;
        const utils = sim.renderer.backend.attributeUtils;
        const tally = new Map();
        sim.uploads = { tally, from: sim.frames };
        const update = utils.updateAttribute.bind(utils);
        utils.updateAttribute = (attribute) => {
          const a = attribute.isInterleavedBufferAttribute ? attribute.data : attribute;
          const bytes = a.updateRanges?.length
            ? a.updateRanges.reduce((s, r) => s + r.count * a.array.BYTES_PER_ELEMENT, 0)
            : a.array.byteLength;
          const t = tally.get(a.array) ?? { n: 0, bytes: 0 };
          t.n++;
          t.bytes += bytes;
          tally.set(a.array, t);
          return update(attribute);
        };
      });
    const tracing = traceOut && runs.length === 0;
    if (tracing)
      await browser.startTracing(page, {
        path: traceOut,
        categories: [
          'devtools.timeline',
          'v8',
          'v8.execute',
          'disabled-by-default-devtools.timeline',
          'gpu',
        ],
      });
    const profiling = cpuOut && runs.length === 0;
    const cdp = profiling ? await context.newCDPSession(page) : null;
    if (cdp) {
      await cdp.send('Profiler.enable');
      await cdp.send('Profiler.setSamplingInterval', { interval: 200 });
      await cdp.send('Profiler.start');
    }
    await page.waitForTimeout(seconds * 1000);
    if (cdp) {
      const { profile } = await cdp.send('Profiler.stop');
      writeFileSync(cpuOut, JSON.stringify(profile));
      printProfile(profile);
    }
    const rec = await page.evaluate(() => {
      const out = window.__sim.prof.take();
      return {
        ...out,
        ratio: window.__sim.renderer.getPixelRatio(),
        runs: window.__sim.runs,
        // Cached shadow cascades drawn since loading, by cascade.
        cascades: window.__sim.environment?.cascadeDraws,
        frames: window.__sim.frames,
      };
    });
    if (tracing) await browser.stopTracing();
    if (uploads) {
      const rows = await page.evaluate(() => {
        const sim = window.__sim;
        const frames = Math.max(1, sim.frames - sim.uploads.from);
        const owner = new Map();
        sim.scene.traverse((o) => {
          const name = o.name || o.parent?.name || o.type;
          for (const [k, a] of Object.entries(o.geometry?.attributes ?? {}))
            owner.set((a.isInterleavedBufferAttribute ? a.data : a).array, `${name}.${k}`);
          if (o.isInstancedMesh) owner.set(o.instanceMatrix.array, `${name}.instanceMatrix`);
        });
        const rows = new Map();
        for (const [array, t] of sim.uploads.tally) {
          const k = owner.get(array) ?? '(not in the scene)';
          const r = rows.get(k) ?? { n: 0, kb: 0 };
          r.n += t.n / frames;
          r.kb += t.bytes / frames / 1024;
          rows.set(k, r);
        }
        return [...rows].sort((a, b) => b[1].kb - a[1].kb);
      });
      const n = rows.reduce((s, [, r]) => s + r.n, 0);
      const kb = rows.reduce((s, [, r]) => s + r.kb, 0);
      console.log(`  uploads per frame: ${n.toFixed(1)} buffers, ${kb.toFixed(0)} kB`);
      for (const [k, r] of rows.slice(0, 12))
        console.log(`    ${r.n.toFixed(2).padStart(6)} × ${r.kb.toFixed(1).padStart(7)} kB  ${k}`);
    }
    // The first interval after take() spans the evaluate round trip: drop it.
    const interval = rec.interval.slice(1);
    const cpu = rec.cpu.slice(1);
    const sections = Object.fromEntries(rec.names.map((n, i) => [n, rec.sections[i].slice(1)]));
    const iv = stats(interval);
    const cp = stats(cpu);
    const over33 = interval.filter((x) => x > 33.4).length;
    const over50 = interval.filter((x) => x > 50).length;
    const elapsed = interval.reduce((a, b) => a + b, 0) / 1000;
    const result = {
      name,
      firstFrame,
      fps: interval.length / elapsed,
      frames: interval.length,
      interval: iv,
      cpu: cp,
      over33,
      over50,
      ratio: rec.ratio,
      sections: Object.fromEntries(Object.entries(sections).map(([n, v]) => [n, stats(v)])),
      // What the hitches spent their CPU on, on average.
      hitches: Object.fromEntries(
        Object.entries(sections).map(([n, v]) => {
          const slow = v.filter((_, i) => interval[i] > 33.4);
          return [n, slow.length ? slow.reduce((a, b) => a + b, 0) / slow.length : 0];
        }),
      ),
    };
    runs.push(result);
    const f = (x) => x.toFixed(1).padStart(5);
    console.log(
      `${name.padEnd(20)} first ${String(firstFrame).padStart(5)} ms  ${f(result.fps)} fps  ` +
        `frame mean ${f(iv.mean)} p50 ${f(iv.p50)} p95 ${f(iv.p95)} p99 ${f(iv.p99)} max ${f(iv.max)}  ` +
        `>33 ${over33} >50 ${over50}  cpu mean ${f(cp.mean)} p99 ${f(cp.p99)}  ` +
        `scale ${rec.ratio}` +
        (rec.runs ? `  runs ${rec.runs}` : ''),
    );
    if (showSections) {
      const rows = Object.entries(result.sections).sort((a, b) => b[1].mean - a[1].mean);
      for (const [n, s] of rows)
        console.log(
          `    ${n.padEnd(12)} mean ${s.mean.toFixed(2).padStart(6)}  p99 ${s.p99.toFixed(2).padStart(6)}  max ${s.max.toFixed(1).padStart(6)}  in hitches ${result.hitches[n].toFixed(2).padStart(6)}`,
        );
      if (rec.cascades)
        console.log(
          `    cached shadow cascades drawn since loading (${rec.frames} frames): ` +
            [...rec.cascades]
              .map((n, i) => (i ? `#${i} ${n ?? 0}` : ''))
              .filter(Boolean)
              .join(', '),
        );
    }
    await page.close();
  }
if (jsonOut) writeFileSync(jsonOut, JSON.stringify(runs, null, 2));
await browser.close();
