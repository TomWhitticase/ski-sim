import { expect, type Page, test } from '@playwright/test';

// Courchevel altiport (LFLJ): from the runway's level top, looking down it (heading 44°).
const COURCHEVEL_TOP = 'at=45.39560,6.63235,2011&heading=44&pitch=-8';

interface Spot {
  type: string;
  east: number;
  north: number;
  ground: number;
  heading: number;
  name: string;
}

interface AircraftHandle {
  position: { x: number; y: number; z: number };
  velocity: { x: number; y: number; z: number };
  heading: number;
  airspeed: number;
  onGround: boolean;
  crashing: boolean;
  crashed: string | null;
  status: string;
  lever: number;
  flapSetting: number;
}

type Sim = {
  fleet: { spots: Spot[] };
  ski: { place(pose: object): void };
  groundHeight(x: number, z: number): number;
  plane: AircraftHandle;
  heli: AircraftHandle;
};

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

/** Stand on skis `back` m behind and `side` m left of a parked aircraft, facing it. */
async function standBy(page: Page, type: string, near: string, side: number, back: number) {
  return page.evaluate(
    ({ type, near, side, back }) => {
      const sim = window.__sim as unknown as Sim;
      const spot = sim.fleet.spots.find((s) => s.type === type && s.name.includes(near))!;
      const h = (spot.heading * Math.PI) / 180;
      // Forward (east, north) and left of the aircraft's heading.
      const f = [Math.sin(h), Math.cos(h)];
      const l = [-Math.cos(h), Math.sin(h)];
      const east = spot.east - f[0]! * back + l[0]! * side;
      const north = spot.north - f[1]! * back + l[1]! * side;
      const ground = sim.groundHeight(east, -north);
      const heading = (Math.atan2(spot.east - east, spot.north - north) * 180) / Math.PI;
      sim.ski.place({ east, north, altitude: ground + 1.7, heading, pitch: 2 });
      return spot;
    },
    { type, near, side, back },
  );
}

/** Fly the drone (out of body) to look at a point from `distance` m on a bearing, `up` m above it. */
async function droneLook(
  page: Page,
  east: number,
  north: number,
  ground: number,
  bearing: number,
  distance: number,
  up: number,
) {
  await page.keyboard.press('KeyF');
  await page.evaluate(
    ({ east, north, ground, bearing, distance, up }) => {
      const sim = window.__sim as unknown as { fly: { place(p: object): void } };
      const b = (bearing * Math.PI) / 180;
      const e = east - Math.sin(b) * distance;
      const n = north - Math.cos(b) * distance;
      const pitch = (-Math.atan2(up - 1.2, distance) * 180) / Math.PI;
      sim.fly.place({ east: e, north: n, altitude: ground + up, heading: bearing, pitch });
    },
    { east, north, ground, bearing, distance, up },
  );
}

const handle = (page: Page, which: 'plane' | 'heli') =>
  page.evaluate((w) => {
    const a = (window.__sim as unknown as Sim)[w];
    return {
      x: a.position.x,
      y: a.position.y,
      z: a.position.z,
      vy: a.velocity.y,
      speed: Math.hypot(a.velocity.x, a.velocity.y, a.velocity.z),
      heading: a.heading,
      airspeed: a.airspeed,
      onGround: a.onGround,
      crashed: a.crashed,
      status: a.status,
    };
  }, which);

test('a Porter waits at the top of Courchevel altiport: walk up and climb in', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await start(page, COURCHEVEL_TOP);
  await page.keyboard.press('KeyF'); // down onto your skis
  await page.keyboard.press('KeyV'); // third person: the skier beside it, for scale
  // Beside the cabin door, seen side on from the drone: the skier for scale.
  const spot = await standBy(page, 'pc6', 'Courchevel', 2.6, 0.6);
  await page.waitForTimeout(800);
  await droneLook(page, spot.east, spot.north, spot.ground, spot.heading + 90, 19, 3);
  await page.waitForTimeout(1500);
  await page.screenshot({ path: 'test-results/views/aircraft-plane-scale.png' });
  // Close in on the main gear from the other side: plain wheels in their fairings.
  await page.evaluate(({ east, north, ground, heading }) => {
    const sim = window.__sim as unknown as { fly: { place(p: object): void } };
    const b = ((heading - 70) * Math.PI) / 180;
    const pitch = -12;
    sim.fly.place({
      east: east - Math.sin(b) * 6,
      north: north - Math.cos(b) * 6,
      altitude: ground + 1.6,
      heading: heading - 70,
      pitch,
    });
  }, spot);
  await page.waitForTimeout(1200);
  await page.screenshot({ path: 'test-results/views/aircraft-plane-gear.png' });
  await page.keyboard.press('KeyF'); // back into the skier
  await standBy(page, 'pc6', 'Courchevel', 9, 1);
  await page.waitForTimeout(800);
  await expect(page.locator('#prompt')).toContainText('Pilatus PC-6 Porter');
  await page.keyboard.press('KeyE');
  await page.waitForTimeout(400);
  expect(await mode(page)).toBe('PLANE');
  await page.waitForTimeout(2500);
  await page.screenshot({ path: 'test-results/views/aircraft-plane-chase.png' });
  await page.keyboard.press('KeyV');
  await page.waitForTimeout(600);
  await page.screenshot({ path: 'test-results/views/aircraft-plane-cockpit.png' });
  expect(errors).toEqual([]);
});

test('an H125 waits on the Courchevel heliport', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await start(page, COURCHEVEL_TOP);
  await page.keyboard.press('KeyF');
  await page.keyboard.press('KeyV');
  const spot = await standBy(page, 'h125', 'Courchevel', 2.4, 1.2);
  await page.waitForTimeout(800);
  await droneLook(page, spot.east, spot.north, spot.ground, spot.heading + 90, 17, 2.5);
  await page.waitForTimeout(1500);
  await page.screenshot({ path: 'test-results/views/aircraft-heli-scale.png' });
  await page.keyboard.press('KeyF');
  await standBy(page, 'h125', 'Courchevel', 7, 0);
  await page.waitForTimeout(800);
  await page.keyboard.press('KeyE');
  await page.waitForTimeout(400);
  expect(await mode(page)).toBe('HELICOPTER');
  await page.waitForTimeout(4500);
  await page.screenshot({ path: 'test-results/views/aircraft-heli-chase.png' });
  await page.keyboard.press('KeyV');
  await page.waitForTimeout(600);
  await page.screenshot({ path: 'test-results/views/aircraft-heli-cockpit.png' });
  await page.keyboard.press('KeyV');
  expect((await handle(page, 'heli')).onGround).toBe(true);
  expect(errors).toEqual([]);
});

// Courchevel altiport's runway 22/04 (features.json): the low 22 threshold, the high 04
// one, and their heights. You land uphill on 22 (224°) and take off downhill on 04.
const T22 = { e: 3899.52, n: 7973.08, h: 1941.84 };
const T04 = { e: 3526.6, n: 7586.69, h: 2007.79 };
const RUNWAY = Math.hypot(T04.e - T22.e, T04.n - T22.n);

test('the Porter takes off downhill from Courchevel and climbs away', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await start(page, COURCHEVEL_TOP);
  await page.keyboard.press('KeyF');
  await page.keyboard.press('KeyV'); // chase view
  await standBy(page, 'pc6', 'Courchevel', 6, 0);
  await page.keyboard.press('KeyE');
  expect(await mode(page)).toBe('PLANE');
  const at = await handle(page, 'plane');
  await page.keyboard.down('KeyW');
  // Rotate at ~90 km/h: pull back (the stick, here the arrow key).
  await expect
    .poll(async () => (await handle(page, 'plane')).airspeed, { timeout: 20_000 })
    .toBeGreaterThan(24);
  await page.keyboard.down('ArrowDown');
  await expect
    .poll(async () => (await handle(page, 'plane')).onGround, { timeout: 15_000 })
    .toBe(false);
  const off = await handle(page, 'plane');
  const roll = Math.hypot(off.x - at.x, off.z - at.z);
  // Downhill at 2,000 m with full tanks and a pilot: well within the 537 m runway.
  expect(roll).toBeLessThan(RUNWAY - 60);
  await page.screenshot({ path: 'test-results/views/aircraft-plane-takeoff.png' });
  await page.waitForTimeout(3000);
  await page.keyboard.up('ArrowDown');
  await page.waitForTimeout(6000);
  const away = await handle(page, 'plane');
  expect(away.crashed).toBeNull();
  expect(away.onGround).toBe(false);
  expect(away.y).toBeGreaterThan(off.y + 20);
  expect(await page.locator('#flight').isVisible()).toBe(true);
  await page.keyboard.up('KeyW');
  await page.screenshot({ path: 'test-results/views/aircraft-plane-climb.png' });
  expect(errors).toEqual([]);
});

test('hands off down Courchevel: the take-off roll holds the centreline over the bumps', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await start(page, COURCHEVEL_TOP);
  await page.keyboard.press('KeyF');
  await page.keyboard.press('KeyV');
  await standBy(page, 'pc6', 'Courchevel', 6, 0);
  await page.keyboard.press('KeyE');
  expect(await mode(page)).toBe('PLANE');
  // Full power, stick centred, no rudder: it should run straight down the runway (the
  // hump 330–350 m from 22 and the 12.7 → 18.6 % break included) until it flies off.
  const roll = await page.evaluate(
    ({ T22, T04 }) =>
      new Promise<{ maxCross: number; maxTurn: number; along: number; crashed: string | null }>(
        (done) => {
          const sim = window.__sim as unknown as Sim & {
            plane: { setStick(s: { x: number; y: number } | null): void; lever: number };
          };
          const c = sim.plane;
          const len = Math.hypot(T04.e - T22.e, T04.n - T22.n);
          const ux = (T04.e - T22.e) / len;
          const un = (T04.n - T22.n) / len;
          const heading0 = c.heading;
          let maxCross = 0;
          let maxTurn = 0;
          let along = 0;
          const t0 = performance.now();
          c.setStick({ x: 0, y: 0 });
          const step = () => {
            c.lever = 1;
            const e = c.position.x;
            const n = -c.position.z;
            along = (e - T22.e) * ux + (n - T22.n) * un;
            const cross = (e - T22.e) * un - (n - T22.n) * ux;
            const turn = Math.abs(((c.heading - heading0 + 540) % 360) - 180);
            maxCross = Math.max(maxCross, Math.abs(cross));
            maxTurn = Math.max(maxTurn, turn);
            // Until it's flying 10 m up (a bump can toss it off the snow for a moment).
            const agl = c.position.y - sim.groundHeight(c.position.x, c.position.z);
            if (!c.crashing && agl < 10 && performance.now() - t0 < 40_000)
              requestAnimationFrame(step);
            else {
              c.setStick(null);
              done({ maxCross, maxTurn, along, crashed: c.crashed });
            }
          };
          requestAnimationFrame(step);
        },
      ),
    { T22, T04 },
  );
  expect(roll.crashed).toBeNull();
  // Flying, not stopped: it flew off the runway's lower half, straight.
  expect((await handle(page, 'plane')).onGround).toBe(false);
  expect(roll.along).toBeGreaterThan(0);
  expect(roll.maxCross).toBeLessThan(1);
  expect(roll.maxTurn).toBeLessThan(1);
});

// Méribel altiport (LFKX) 15/33 (features.json): 15 at its low north end, 406 m, 15 m wide,
// rising 6.8 % to the south-south-east.
const T15 = { e: -862.34, n: 9078.27, h: 1691.03 };
const T33 = { e: -689.39, n: 8710.81, h: 1718.48 };

interface Threshold {
  e: number;
  n: number;
  h: number;
}

interface Approach {
  /** Where the wheels first touched: along and across the runway (m), sink (m/s). */
  touch: { along: number; cross: number; sink: number; pitch: number } | null;
  /** Where it came to a stop (or crashed). */
  end: { along: number; cross: number };
  crashed: string | null;
  /** The flight strip on final (30–60 m up): the glide path's lights and the radio altitude. */
  final: { runway: string; white: number; radio: string } | null;
  /** The strip's touchdown readout once on the wheels. */
  readout: string | null;
}

/**
 * Board the Porter at Courchevel, put it on a 4.5° final `out` m from `low`'s threshold
 * (landing toward `high`), flaps down, and fly it the way a player does: only the stick
 * (`setStick`, as the mouse or arrow keys would) and the power lever, the stick moved ten
 * times a second. Wings level to the centreline, the stick holding the glide path, a flare
 * by height above the ground to sink `flareSink` m/s onto the slope (null: no flare, fly it
 * in on the approach). On the ground hands off the stick: reverse, then brakes.
 */
async function flyApproach(
  page: Page,
  low: Threshold,
  high: Threshold,
  options: { out?: number; aim?: number; flareSink: number | null; shoot?: string },
): Promise<Approach> {
  await start(page, COURCHEVEL_TOP);
  await page.keyboard.press('KeyF');
  await page.keyboard.press('KeyV');
  await standBy(page, 'pc6', 'Courchevel', 6, 0);
  await page.keyboard.press('KeyE');
  expect(await mode(page)).toBe('PLANE');
  await page.evaluate(
    ({ low, high, out, aim, flareSink }) => {
      type V = { x: number; y: number; z: number };
      const sim = window.__sim as unknown as {
        plane: {
          position: V;
          velocity: V;
          heading: number;
          airspeed: number;
          onGround: boolean;
          crashing: boolean;
          crashed: string | null;
          lever: number;
          flapSetting: number;
          impact: number;
          root: { quaternion: { x: number; y: number; z: number; w: number } };
          mount(at: V, v: V, yaw: number, running: boolean): void;
          setStick(s: { x: number; y: number } | null): void;
        };
        groundHeight(x: number, z: number): number;
      };
      const c = sim.plane;
      const Vec = c.position.constructor as new (x: number, y: number, z: number) => V;
      const len = Math.hypot(high.e - low.e, high.n - low.n);
      const ux = (high.e - low.e) / len;
      const un = (high.n - low.n) / len;
      const slope = (high.h - low.h) / len;
      const glide = Math.tan((4.5 * Math.PI) / 180);
      const course = (Math.atan2(ux, un) * 180) / Math.PI;
      const aimHeight = low.h + slope * aim;
      const start = { e: low.e - ux * out, n: low.n - un * out };
      c.mount(
        new Vec(start.e, aimHeight + glide * (out + aim), -start.n),
        new Vec(ux * 31, -31 * glide, -un * 31),
        Math.atan2(-ux, un),
        true,
      );
      c.flapSetting = 2;
      const w = window as unknown as { __approach: unknown };
      const result: {
        touch: { along: number; cross: number; sink: number; pitch: number } | null;
        end: { along: number; cross: number };
        crashed: string | null;
        final: { runway: string; white: number; radio: string } | null;
        readout: string | null;
        agl: number;
        done: boolean;
      } = {
        agl: 1e9,
        touch: null,
        end: { along: 0, cross: 0 },
        crashed: null,
        final: null,
        readout: null,
        done: false,
      };
      const strip = document.querySelector('#flight')!;
      w.__approach = result;
      let last = performance.now();
      let since = 1;
      let integral = 0;
      let braking = false;
      let stick = { x: 0, y: 0 };
      const step = () => {
        const now = performance.now();
        const dt = Math.min(0.1, (now - last) / 1000);
        last = now;
        const p = c.position;
        const v = c.velocity;
        const along = (p.x - low.e) * ux + (-p.z - low.n) * un;
        const cross = (p.x - low.e) * un - (-p.z - low.n) * ux;
        result.end = { along, cross };
        const agl = p.y - sim.groundHeight(p.x, p.z);
        result.agl = agl;
        const gs = Math.hypot(v.x, v.z);
        const q = c.root.quaternion;
        const bank =
          (Math.atan2(-2 * (q.x * q.y + q.w * q.z), 1 - 2 * (q.x * q.x + q.z * q.z)) * 180) /
          Math.PI;
        let hErr = c.heading - (course - Math.max(-15, Math.min(15, cross * 0.8)));
        hErr = ((hErr + 540) % 360) - 180;
        // On final 350–550 m out: the glide path's lights; 20–60 m up: the radio altitude.
        if (!c.onGround && along > -490 && along < -290) {
          const papi = strip.querySelector<HTMLElement>('[data-tile="papi"]');
          result.final ??= { runway: '', white: -1, radio: '' };
          result.final.runway = papi?.hidden
            ? ''
            : (papi?.querySelector('.lab')?.textContent ?? '');
          result.final.white = papi?.querySelectorAll('i.white').length ?? -1;
        }
        if (!c.onGround && agl > 20 && agl < 60 && result.final) {
          const radio = strip.querySelector<HTMLElement>('[data-tile="radio"]');
          result.final.radio = radio?.hidden ? '' : (radio?.querySelector('b')?.textContent ?? '');
        }
        if (c.onGround && !result.readout) {
          const t = strip.querySelector<HTMLElement>('.touchdown');
          if (t && !t.hidden) result.readout = t.textContent;
        }
        if (!c.onGround) {
          const flare = flareSink !== null && agl < 12 && along > -15;
          const target = aimHeight + glide * (aim - along);
          const want = flare
            ? slope * gs - flareSink!
            : -gs * glide + Math.max(-2, Math.min(2, 0.25 * (target - p.y)));
          integral = Math.max(-0.5, Math.min(0.5, integral + 0.05 * (want - v.y) * dt));
          since += dt;
          // A hand on the stick: moved ten times a second, held in between.
          if (since >= 0.1) {
            since = 0;
            stick = {
              x: Math.max(-1, Math.min(1, 0.06 * (-hErr * 1.2 - bank))),
              y: Math.max(-1, Math.min(1, 0.25 * (want - v.y) + integral)),
            };
          }
          c.setStick(stick);
          c.lever = flare ? 0 : Math.max(0, Math.min(1, 0.3 + 0.12 * (30 - c.airspeed)));
        } else {
          if (!result.touch) {
            // Nose above the ground at touchdown (° from the root's pitch less the slope).
            const pitch =
              (Math.asin(Math.max(-1, Math.min(1, 2 * (q.w * q.x - q.y * q.z)))) * 180) / Math.PI -
              (Math.atan(slope) * 180) / Math.PI;
            result.touch = { along, cross, sink: c.impact, pitch };
          }
          // Hands off on the ground: no steering, so a yaw would run it off.
          c.setStick({ x: 0, y: 0 });
          c.lever = gs > 6 ? -1 : 0; // reverse, then idle
          if (!braking) {
            braking = true;
            document.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space' }));
          }
        }
        if (c.crashing) result.crashed = c.crashed;
        if (!c.crashing && !(c.onGround && gs < 0.3)) requestAnimationFrame(step);
        else {
          c.setStick(null);
          result.done = true;
        }
      };
      requestAnimationFrame(step);
    },
    { low, high, out: options.out ?? 700, aim: options.aim ?? 70, flareSink: options.flareSink },
  );
  if (options.shoot) {
    await page.waitForTimeout(9000);
    await page.screenshot({ path: `test-results/views/${options.shoot}-approach.png` });
    type W = { __approach: { agl: number; touch: unknown; done: boolean } };
    // Short final, with the radio altitude and the lights in the strip; then the
    // touchdown readout.
    await page.waitForFunction(() => (window as unknown as W).__approach.agl < 25, null, {
      timeout: 60_000,
    });
    await page.screenshot({ path: `test-results/views/${options.shoot}-short-final.png` });
    await page.waitForFunction(
      () => !!(window as unknown as W).__approach.touch || (window as unknown as W).__approach.done,
      null,
      { timeout: 60_000 },
    );
    await page.waitForTimeout(300);
    await page.screenshot({ path: `test-results/views/${options.shoot}-touchdown.png` });
  }
  await page.waitForFunction(
    () => (window as unknown as { __approach: { done: boolean } }).__approach.done,
    null,
    { timeout: 120_000 },
  );
  return page.evaluate(() => (window as unknown as { __approach: Approach }).__approach);
}

test('the Porter lands uphill on Courchevel 22, firmly, and stops on the runway hands off', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  // A firm arrival onto the 18.6 % slope (a bush pilot's 2–3 m/s), not a greaser.
  const r = await flyApproach(page, T22, T04, { flareSink: 2.2, shoot: 'aircraft-plane' });
  expect(r.crashed).toBeNull();
  // On the runway (40 m wide), past the threshold, stopped before its top.
  expect(r.touch!.along).toBeGreaterThan(0);
  expect(Math.abs(r.touch!.cross)).toBeLessThan(15);
  expect(r.touch!.sink).toBeGreaterThan(1.2);
  expect(r.touch!.sink).toBeLessThan(3.5); // firm, inside the gear's 4.5 m/s
  // Hands off on the ground it stays on the centreline (it used to yaw off at the first
  // cross-slope).
  expect(Math.abs(r.end.cross)).toBeLessThan(5);
  expect(r.end.along).toBeLessThan(RUNWAY);
  expect(r.end.along - r.touch!.along).toBeLessThan(250);
  // What the pilot saw: on the glide path (two white, two red, give or take one) to 22,
  // the radio altitude, then how firm the touchdown was.
  expect(r.final!.runway).toBe('Path 22');
  expect(r.final!.white).toBeGreaterThanOrEqual(1);
  expect(r.final!.white).toBeLessThanOrEqual(3);
  expect(r.final!.radio).toMatch(/^\d+m$/);
  // The readout grades the sink (touchdownRating: hard from 3 m/s); a firm arrival can
  // graze that line on a slow frame, which the sink bound above still accepts.
  expect(r.readout).toMatch(
    r.touch!.sink < 2.9 ? /^(FIRM|SMOOTH) · \d\.\d m\/s$/ : /^(FIRM|HARD) · \d\.\d m\/s$/,
  );
  await page.screenshot({ path: 'test-results/views/aircraft-plane-landed.png' });
  expect(errors).toEqual([]);
});

test('the Porter lands uphill on Méribel 15 (15 m wide) and stops hands off', async ({ page }) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  const r = await flyApproach(page, T15, T33, {
    flareSink: 2.5,
    aim: 50,
    shoot: 'aircraft-meribel',
  });
  expect(r.crashed).toBeNull();
  expect(r.touch!.along).toBeGreaterThan(0);
  expect(r.touch!.sink).toBeLessThan(3.5);
  expect(Math.abs(r.touch!.cross)).toBeLessThan(5);
  expect(Math.abs(r.end.cross)).toBeLessThan(5);
  expect(r.end.along).toBeLessThan(Math.hypot(T33.e - T15.e, T33.n - T15.n));
  expect(r.final!.runway).toBe('Path 15');
  await page.screenshot({ path: 'test-results/views/aircraft-meribel-landed.png' });
  expect(errors).toEqual([]);
});

test('a genuinely hard landing still crashes: 6 m/s onto Courchevel', async ({ page }) => {
  test.setTimeout(180_000);
  const r = await flyApproach(page, T22, T04, { flareSink: 6 });
  expect(r.crashed).toBe('Hard landing');
});

test('the H125 lifts off, hovers and lands on the next pad', async ({ page }) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await start(page, COURCHEVEL_TOP);
  await page.keyboard.press('KeyF');
  await page.keyboard.press('KeyV');
  await standBy(page, 'h125', 'Courchevel', 7, 0);
  await page.keyboard.press('KeyE');
  expect(await mode(page)).toBe('HELICOPTER');
  await page.waitForTimeout(4000); // rotor up to speed
  const parked = await handle(page, 'heli');
  expect(parked.onGround).toBe(true);
  // W: up; let go and it holds the height.
  await page.keyboard.down('KeyW');
  await page.waitForTimeout(2500);
  await page.keyboard.up('KeyW');
  await page.waitForTimeout(2500);
  const hover = await handle(page, 'heli');
  expect(hover.onGround).toBe(false);
  expect(hover.y - parked.y).toBeGreaterThan(8);
  await page.waitForTimeout(2000);
  const still = await handle(page, 'heli');
  expect(Math.abs(still.vy)).toBeLessThan(0.5);
  expect(Math.abs(still.y - hover.y)).toBeLessThan(1.5);
  await page.screenshot({ path: 'test-results/views/aircraft-heli-hover.png' });
  // The next pad along the heliport's row (features.json), 26 m away: an autopilot on
  // the cyclic flies over it, then S lets it down onto the pad.
  const PAD = { e: 3742.15, n: 7637.7, top: 1992.69 };
  await page.evaluate((PAD) => {
    type V = { x: number; y: number; z: number };
    const c = (
      window.__sim as unknown as {
        heli: {
          position: V;
          velocity: V;
          yaw: number;
          onGround: boolean;
          crashing: boolean;
          setStick(s: { x: number; y: number } | null): void;
        };
      }
    ).heli;
    const step = () => {
      const p = c.position;
      const v = c.velocity;
      const de = PAD.e - p.x;
      const dn = PAD.n + p.z;
      const dist = Math.hypot(de, dn);
      // Wanted ground velocity toward the pad, slowing as it gets there.
      const speed = Math.min(6, 0.5 * dist);
      const we = dist > 0.01 ? (de / dist) * speed : 0;
      const wn = dist > 0.01 ? (dn / dist) * speed : 0;
      const ae = 0.3 * (we - v.x);
      const an = 0.3 * (wn + v.z);
      // Into the heli's frame: forward (-sin yaw, -cos yaw) in (east, -north)...
      const fe = -Math.sin(c.yaw);
      const fn = Math.cos(c.yaw);
      const forward = ae * fe + an * fn;
      const right = ae * fn - an * fe;
      c.setStick({ x: Math.max(-1, Math.min(1, right)), y: Math.max(-1, Math.min(1, -forward)) });
      const w = window as unknown as { __padDist: number };
      w.__padDist = dist;
      if (!c.onGround && !c.crashing) requestAnimationFrame(step);
      else c.setStick(null);
    };
    requestAnimationFrame(step);
  }, PAD);
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __padDist: number }).__padDist), {
      timeout: 30_000,
    })
    .toBeLessThan(1.5);
  await page.waitForTimeout(1500);
  await page.keyboard.down('KeyS');
  await expect
    .poll(async () => (await handle(page, 'heli')).onGround, { timeout: 30_000 })
    .toBe(true);
  await page.keyboard.up('KeyS');
  const landed = await handle(page, 'heli');
  expect(landed.crashed).toBeNull();
  // On the 7 m pad.
  expect(Math.hypot(landed.x - PAD.e, -landed.z - PAD.n)).toBeLessThan(3);
  expect(Math.abs(landed.y - PAD.top)).toBeLessThan(0.5);
  await page.screenshot({ path: 'test-results/views/aircraft-heli-landed.png' });
  // Stopped on the ground: U gets out onto your skis, and it stays there.
  await page.keyboard.press('KeyU');
  expect(await mode(page)).toBe('SKI');
  expect((await handle(page, 'heli')).status).toBe('parked');
  expect(errors).toEqual([]);
});

test('no summoning: U away from an airfield does nothing; E boards a parked one', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  // The frozen lake above Val Thorens: flat, open, no airfield.
  await start(page, 'at=45.28856,6.5752,2418&heading=90&pitch=-5');
  await page.keyboard.press('KeyF');
  // (Y is the ski / snowboard switch since the snowboard landed.)
  for (const key of ['KeyU', 'KeyE']) {
    await page.keyboard.press(key);
    await page.waitForTimeout(200);
    expect(await mode(page)).toBe('SKI');
  }
  await expect(page.locator('#prompt')).not.toContainText('Fly');
  // At the Courchevel heliport, beside a parked H125: the prompt offers it, E climbs in.
  await standBy(page, 'h125', 'Courchevel', 7, 0);
  await expect(page.locator('#prompt')).toContainText('fly the Airbus H125');
  await page.keyboard.press('KeyE');
  expect(await mode(page)).toBe('HELICOPTER');
  await expect(page.locator('#prompt')).toContainText('get out');
  await page.keyboard.press('KeyU');
  expect(await mode(page)).toBe('SKI');
  // It stays parked where you left it, ready to climb back into.
  expect((await handle(page, 'heli')).status).toBe('parked');
  await expect(page.locator('#prompt')).toContainText('fly the Airbus H125');
  expect(errors).toEqual([]);
});

test('flying into the mountain: a crash, then on your skis where it stopped', async ({ page }) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await start(page, COURCHEVEL_TOP);
  await page.keyboard.press('KeyF');
  await standBy(page, 'pc6', 'Courchevel', 6, 0);
  await page.keyboard.press('KeyE'); // the Porter at the top of the altiport
  expect(await mode(page)).toBe('PLANE');
  // Put it 25 m over the lake diving at 15 m/s.
  await page.evaluate(() => {
    type V = { x: number; y: number; z: number };
    const sim = window.__sim as unknown as {
      plane: {
        position: V;
        mount(at: V, v: V, yaw: number, running: boolean): void;
        setStick(s: { x: number; y: number } | null): void;
      };
      groundHeight(x: number, z: number): number;
    };
    const p = sim.plane.position;
    const Vec = p.constructor as new (x: number, y: number, z: number) => V;
    sim.plane.mount(
      new Vec(p.x, sim.groundHeight(p.x, p.z) + 25, p.z),
      new Vec(40, -15, 0),
      -Math.PI / 2,
      true,
    );
    sim.plane.setStick({ x: 0, y: -1 }); // stick hard forward, into the snow
  });
  await expect(page.locator('#notices')).toContainText('Crashed ·', { timeout: 30_000 });
  await page.evaluate(() =>
    (window.__sim as unknown as { plane: { setStick(s: null): void } }).plane.setStick(null),
  );
  await page.screenshot({ path: 'test-results/views/aircraft-plane-crash.png' });
  const hit = await page.evaluate(() => {
    const p = (window.__sim as unknown as { plane: { position: { x: number; z: number } } }).plane
      .position;
    return { x: p.x, z: p.z };
  });
  // A couple of seconds later you're thrown clear, tumbling onto the snow right there (a
  // ragdoll crash), and get up: nothing moves you anywhere else.
  await expect.poll(() => mode(page), { timeout: 30_000 }).toBe('SKI');
  await page.waitForFunction(
    () => !(window.__sim as unknown as { ski: { crashed: boolean } }).ski.crashed,
    null,
    { timeout: 15_000 },
  );
  const feet = await page.evaluate(() => {
    const s = (
      window.__sim as unknown as {
        ski: { feet: { x: number; z: number }; speed: number };
      }
    ).ski;
    return { x: s.feet.x, z: s.feet.z, speed: s.speed };
  });
  expect(Math.hypot(feet.x - hit.x, feet.z - hit.z)).toBeLessThan(25);
  expect(feet.speed).toBeLessThan(0.5);
  // The wreck stays where it stopped, smoking, and can't be flown again.
  const wreck = await page.evaluate(() => {
    const sim = window.__sim as unknown as {
      plane: { status: string; root: { visible: boolean } };
      scene: { getObjectByName(n: string): { visible: boolean } | undefined };
    };
    return {
      status: sim.plane.status,
      shown: sim.plane.root.visible,
      smoke: sim.scene.getObjectByName('wreck-smoke')?.visible ?? false,
    };
  });
  expect(wreck).toEqual({ status: 'wrecked', shown: true, smoke: true });
  await page.keyboard.press('KeyE');
  await page.waitForTimeout(500);
  expect(await mode(page)).toBe('SKI');
  // From the drone, 45 m off and a little up, once the column has built up.
  await page.keyboard.press('KeyF');
  await page.evaluate((h) => {
    const sim = window.__sim as unknown as {
      fly: { place(p: object): void };
      groundHeight(x: number, z: number): number;
    };
    const e = h.x - 45;
    const z = h.z + 10;
    sim.fly.place({
      east: e,
      north: -z,
      altitude: sim.groundHeight(e, z) + 12,
      heading: 77,
      pitch: 8,
    });
  }, hit);
  await page.waitForTimeout(6000);
  await page.screenshot({ path: 'test-results/views/aircraft-plane-wreck.png' });
  expect(errors).toEqual([]);
});

// Cockpit views: forward, left, right and down from the pilot's seat, on the ground and
// in flight. Straight ahead is mostly sky and ground (the panel below), never fuselage.
const LOOKS = [
  { name: 'forward', yaw: 0, pitch: 0 },
  { name: 'left', yaw: 1.4, pitch: 0 },
  { name: 'right', yaw: -1.4, pitch: 0 },
  { name: 'down', yaw: 0, pitch: -0.7 },
] as const;

for (const kind of ['plane', 'heli'] as const) {
  test(`the ${kind === 'plane' ? 'Porter' : 'H125'} cockpit: gauges, controls and the view out, on the ground and flying`, async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
    await start(page, COURCHEVEL_TOP); // first person (playwright.config.ts)
    await page.keyboard.press('KeyF');
    await standBy(page, kind === 'plane' ? 'pc6' : 'h125', 'Courchevel', 6, 0);
    await page.keyboard.press('KeyE');
    await page.waitForTimeout(3000); // engine running
    const look = async (where: string) => {
      const blocked: Record<string, number> = {};
      for (const l of LOOKS) {
        await page.evaluate(
          ({ kind, l }) => {
            const c = (
              window.__sim as unknown as Record<string, { lookAround(v: object | null): void }>
            )[kind]!;
            c.lookAround({ yaw: l.yaw, pitch: l.pitch });
          },
          { kind, l },
        );
        await page.waitForTimeout(500);
        blocked[l.name] = await page.evaluate(
          (kind) =>
            (window.__sim as unknown as Record<string, { viewBlocked(): number }>)[
              kind
            ]!.viewBlocked(),
          kind,
        );
        await page.screenshot({
          path: `test-results/views/cockpit-${kind}-${where}-${l.name}.png`,
        });
      }
      console.log(kind, where, JSON.stringify(blocked));
      // Out of the windscreen: mostly the world, not the aircraft.
      expect(blocked.forward).toBeLessThan(0.45);
      // Out of the side windows, past the frames and doors.
      expect(blocked.left).toBeLessThan(0.7);
      expect(blocked.right).toBeLessThan(0.7);
      await page.evaluate(
        (kind) =>
          (window.__sim as unknown as Record<string, { lookAround(v: object | null): void }>)[
            kind
          ]!.lookAround(null),
        kind,
      );
    };
    // The cockpit-only parts are there and drawn.
    expect(
      await page.evaluate((kind) => {
        const c = (window.__sim as unknown as Record<string, { root: import('three').Object3D }>)[
          kind
        ]!;
        return c.root.getObjectByName('cockpit-gauges')?.parent?.visible ?? false;
      }, kind),
    ).toBe(true);
    await look('ground');
    // Into the air: the Porter cruising at 250 m, the H125 hovering at 60 m.
    await page.evaluate((kind) => {
      type V = { x: number; y: number; z: number };
      const sim = window.__sim as unknown as Record<string, unknown> & {
        groundHeight(x: number, z: number): number;
      };
      const c = sim[kind] as {
        position: V;
        yaw: number;
        mount(at: V, v: V, yaw: number, running: boolean): void;
      };
      const p = c.position;
      const Vec = p.constructor as new (x: number, y: number, z: number) => V;
      const up = kind === 'plane' ? 250 : 60;
      const speed = kind === 'plane' ? 50 : 0;
      const yaw = c.yaw;
      c.mount(
        new Vec(p.x, sim.groundHeight(p.x, p.z) + up, p.z),
        new Vec(-Math.sin(yaw) * speed, 0, -Math.cos(yaw) * speed),
        yaw,
        true,
      );
    }, kind);
    await page.waitForTimeout(1500);
    // The gauges read the flight: the airspeed needle's drawn from the live state.
    await look('flying');
    expect(errors).toEqual([]);
  });
}

test('bail out of the Porter at 3,500 m: freefall, open the canopy, land and ski off', async ({
  page,
}) => {
  test.setTimeout(300_000);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await start(page, COURCHEVEL_TOP);
  await page.keyboard.press('KeyF');
  await page.keyboard.press('KeyV'); // chase view
  await standBy(page, 'pc6', 'Courchevel', 6, 0);
  await page.keyboard.press('KeyE');
  // Take off downhill as in the take-off test.
  await page.keyboard.down('KeyW');
  await expect
    .poll(async () => (await handle(page, 'plane')).airspeed, { timeout: 20_000 })
    .toBeGreaterThan(24);
  await page.keyboard.down('ArrowDown');
  await expect
    .poll(async () => (await handle(page, 'plane')).onGround, { timeout: 15_000 })
    .toBe(false);
  await page.keyboard.up('ArrowDown');
  // A real climb to 3,500 m takes five minutes: put it there, cruising.
  await page.evaluate(() => {
    type V = { x: number; y: number; z: number };
    const c = (
      window.__sim as unknown as {
        plane: {
          position: V;
          yaw: number;
          mount(at: V, v: V, yaw: number, running: boolean): void;
        };
      }
    ).plane;
    const p = c.position;
    const Vec = p.constructor as new (x: number, y: number, z: number) => V;
    c.mount(
      new Vec(p.x, 3500, p.z),
      new Vec(-Math.sin(c.yaw) * 45, 0, -Math.cos(c.yaw) * 45),
      c.yaw,
      true,
    );
  });
  await page.keyboard.up('KeyW');
  await page.waitForTimeout(800);
  // U in the air: out of the door.
  await page.keyboard.press('KeyU');
  await expect.poll(() => mode(page)).toBe('FREEFALL');
  await page.waitForTimeout(250);
  await page.screenshot({ path: 'test-results/views/skydive-exit.png' });
  // The empty Porter flies on a few seconds and is gone.
  await expect
    .poll(async () => (await handle(page, 'plane')).status, { timeout: 10_000 })
    .toBe('away');
  const sky = () =>
    page.evaluate(() => {
      const d = (
        window.__sim as unknown as {
          skydiver: {
            agl: number;
            airspeed: number;
            canopyOut: boolean;
            open: number;
            velocity: { y: number };
          };
        }
      ).skydiver;
      return {
        agl: d.agl,
        speed: d.airspeed * 3.6,
        canopy: d.canopyOut,
        open: d.open,
        vy: d.velocity.y,
      };
    });
  await page.waitForTimeout(9000);
  const falling = await sky();
  // Belly to earth near terminal (faster than 195 km/h in the thin air up here).
  expect(falling.speed).toBeGreaterThan(170);
  expect(falling.speed).toBeLessThan(250);
  await expect(page.locator('#flight [data-flight="agl"]')).toBeVisible();
  await page.screenshot({ path: 'test-results/views/skydive-freefall.png' });
  // Pull (Space) around 700 m above the ground.
  await page.waitForFunction(
    () => (window.__sim as unknown as { skydiver: { agl: number } }).skydiver.agl < 700,
    null,
    { timeout: 60_000, polling: 'raf' },
  );
  await page.keyboard.press('Space');
  await expect.poll(() => mode(page)).toBe('CANOPY');
  // Deployment in stages: the pilot chute, the bag and line stretch, then the canopy
  // inflating with the slider coming down, ~3 s in all.
  const stage = () =>
    page.evaluate(() => {
      const d = (
        window.__sim as unknown as {
          skydiver: {
            state: { canopy: { phase: string; openTime: number; inflation: number } | null };
            rig: { pilotChute: { visible: boolean }; wing: { visible: boolean } };
          };
        }
      ).skydiver;
      const c = d.state.canopy!;
      return {
        phase: c.phase,
        time: c.openTime,
        inflation: c.inflation,
        chute: d.rig.pilotChute.visible,
        wing: d.rig.wing.visible,
      };
    });
  const pulled = await stage();
  expect(pulled.phase).toBe('opening');
  expect(pulled.chute).toBe(true);
  await page.waitForFunction(
    () =>
      ((window.__sim as unknown as { skydiver: { state: { canopy: { openTime: number } } } })
        .skydiver.state.canopy.openTime ?? 0) > 1.5,
    null,
    { timeout: 10_000, polling: 'raf' },
  );
  await page.screenshot({ path: 'test-results/views/skydive-deploy.png' });
  const inflating = await stage();
  expect(inflating.wing).toBe(true);
  expect(inflating.inflation).toBeGreaterThan(0);
  expect(inflating.inflation).toBeLessThan(1);
  await page.waitForTimeout(4000);
  const flying = await sky();
  expect(flying.open).toBe(1);
  expect(-flying.vy).toBeLessThan(7);
  await page.screenshot({ path: 'test-results/views/skydive-canopy.png' });
  // Flare (S) a few metres above the snow (higher, the canopy stalls), and on you ski.
  await page.waitForFunction(
    () => (window.__sim as unknown as { skydiver: { agl: number } }).skydiver.agl < 3.5,
    null,
    { timeout: 200_000, polling: 'raf' },
  );
  await page.keyboard.down('KeyS');
  await expect.poll(() => mode(page), { timeout: 20_000 }).toBe('SKI');
  await page.keyboard.up('KeyS');
  await expect(page.locator('#notices')).not.toContainText('Crashed');
  await page.waitForTimeout(1500);
  await page.screenshot({ path: 'test-results/views/skydive-landed.png' });
  expect(errors).toEqual([]);
});

test('flying with the arrow keys alone: take off, climb and turn; the mouse only looks', async ({
  page,
}) => {
  test.setTimeout(180_000);
  await page.addInitScript(() =>
    localStorage.setItem('ski-sim.camera', JSON.stringify({ flyWith: 'arrows' })),
  );
  await start(page, COURCHEVEL_TOP);
  // The setting, under Options → Controls.
  await page.keyboard.press('KeyO');
  await page.locator('[data-tab="opt-controls"]').click();
  await expect(page.locator('[data-fly-with="arrows"]')).toHaveAttribute('aria-checked', 'true');
  await page.screenshot({ path: 'test-results/views/controls-fly-with.png' });
  await page.keyboard.press('Escape');
  await expect(page.locator('#options')).toBeHidden();
  await page.evaluate(() => document.dispatchEvent(new Event('pointerlockchange')));
  await page.keyboard.press('KeyF');
  await page.keyboard.press('KeyV');
  await standBy(page, 'pc6', 'Courchevel', 6, 0);
  await page.keyboard.press('KeyE');
  await page.keyboard.down('KeyW');
  await expect
    .poll(async () => (await handle(page, 'plane')).airspeed, { timeout: 20_000 })
    .toBeGreaterThan(24);
  // A big mouse pull doesn't touch the stick: still on the runway a second later.
  await page.evaluate(() =>
    document.dispatchEvent(new MouseEvent('mousemove', { movementY: 900 } as MouseEventInit)),
  );
  await page.waitForTimeout(300);
  expect((await handle(page, 'plane')).onGround).toBe(true);
  // ArrowDown (back on the stick) lifts it off; hold it into the climb.
  await page.keyboard.down('ArrowDown');
  await expect
    .poll(async () => (await handle(page, 'plane')).onGround, { timeout: 15_000 })
    .toBe(false);
  await page.waitForTimeout(2500);
  await page.keyboard.up('ArrowDown');
  const climbing = await handle(page, 'plane');
  // ArrowLeft: roll left into a turn (heading, clockwise from north, goes down); a little
  // back pressure through it.
  // A short hold: the keyboard stick ramps in, so this banks ~30°, not all the way over.
  await page.keyboard.down('ArrowLeft');
  await page.waitForTimeout(650);
  await page.keyboard.up('ArrowLeft');
  await page.waitForTimeout(2500);
  const turned = await handle(page, 'plane');
  await page.keyboard.up('KeyW');
  expect(turned.crashed).toBeNull();
  expect(turned.y).toBeGreaterThan(climbing.y);
  expect(((climbing.heading - turned.heading + 540) % 360) - 180).toBeGreaterThan(10);
  await page.screenshot({ path: 'test-results/views/aircraft-arrows-turn.png' });
});

test('U during the take-off roll: out onto your skis at its speed; it brakes and stays parked', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await start(page, COURCHEVEL_TOP);
  await page.keyboard.press('KeyF');
  await page.keyboard.press('KeyV');
  await standBy(page, 'pc6', 'Courchevel', 6, 0);
  await page.keyboard.press('KeyE');
  await page.keyboard.down('KeyW');
  await expect
    .poll(async () => (await handle(page, 'plane')).speed, { timeout: 30_000 })
    .toBeGreaterThan(12);
  await page.keyboard.up('KeyW');
  const rolling = await handle(page, 'plane');
  expect(rolling.onGround).toBe(true);
  await page.keyboard.press('KeyU');
  await expect.poll(() => mode(page)).toBe('SKI');
  // Skiing on at about the plane's speed.
  const skier = await page.evaluate(() => {
    const s = (window.__sim as unknown as { ski: { speed: number } }).ski;
    return s.speed;
  });
  expect(skier).toBeGreaterThan(0.6 * rolling.speed);
  await page.waitForTimeout(300);
  await page.screenshot({ path: 'test-results/views/aircraft-roll-exit.png' });
  // The empty plane brakes to a stop on the runway, parked, no crash.
  await expect
    .poll(async () => (await handle(page, 'plane')).speed, { timeout: 30_000 })
    .toBeLessThan(0.1);
  const parked = await handle(page, 'plane');
  expect(parked.status).toBe('parked');
  expect(parked.crashed).toBeNull();
  expect(parked.onGround).toBe(true);
  expect(Math.hypot(parked.x - rolling.x, parked.z - rolling.z)).toBeGreaterThan(5);
  await expect(page.locator('#notices')).not.toContainText('Crashed');
  expect(errors).toEqual([]);
});

/** Put your aircraft in flight at (east, altitude, north), heading north at `speed` m/s. */
async function putInFlight(page: Page, which: 'plane' | 'heli', at: number[], speed: number) {
  await page.evaluate(
    ({ which, at, speed }) => {
      type V = { x: number; y: number; z: number };
      const c = (
        window.__sim as unknown as Record<
          string,
          { position: V; mount(at: V, v: V, yaw: number, running: boolean): void }
        >
      )[which]!;
      const Vec = c.position.constructor as new (x: number, y: number, z: number) => V;
      c.mount(new Vec(at[0]!, at[1]!, -at[2]!), new Vec(0, 0, -speed), 0, true);
    },
    { which, at, speed },
  );
}

test('airfield names (5): their own toggle, and from far off in a plane, with their range', async ({
  page,
}) => {
  test.setTimeout(150_000);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await start(page, COURCHEVEL_TOP);
  const airfields = page.locator('#labels .label-airfield:not([hidden])');
  const toggle = page.locator('#opt-display [data-toggle="airfield"]');
  const quick = page.locator('#toggles [data-toggle="airfield"]');
  await page.waitForTimeout(800);
  // On at the altiport (the tests start with every label on), apart from the lift names.
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await expect(quick).toHaveClass(/\bon\b/);
  await expect(airfields.filter({ hasText: 'Courchevel' }).first()).toBeVisible();
  await page.keyboard.press('Digit5');
  await page.waitForTimeout(200);
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await expect(quick).not.toHaveClass(/\bon\b/);
  expect(await airfields.count()).toBe(0);
  await page.keyboard.press('Digit1'); // the lift names don't bring them back
  await page.keyboard.press('Digit1');
  await page.waitForTimeout(200);
  expect(await airfields.count()).toBe(0);
  await page.reload();
  await page.waitForFunction(() => (window.__sim?.frames ?? 0) > 10, null, { timeout: 90_000 });
  await page.evaluate(() => document.dispatchEvent(new Event('pointerlockchange')));
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await page.keyboard.press('Digit5');
  await expect(toggle).toHaveAttribute('aria-checked', 'true');

  // In the Porter, ~7.5 km south of both altiports at 3,800 m, heading north between them.
  await page.keyboard.press('KeyF');
  await page.keyboard.press('KeyV'); // chase
  await standBy(page, 'pc6', 'Courchevel', 6, 0);
  await page.keyboard.press('KeyE');
  await expect.poll(() => mode(page)).toBe('PLANE');
  await putInFlight(page, 'plane', [1400, 3800, 1000], 50);
  await page.waitForTimeout(2500);
  const courchevel = airfields.filter({ hasText: 'Altiport de Courchevel' });
  const meribel = airfields.filter({ hasText: 'Altiport de Méribel' });
  await expect(courchevel).toBeVisible();
  await expect(meribel).toBeVisible();
  await expect(courchevel).toContainText(/\d+(\.\d)? km/);
  await expect(meribel).toContainText(/\d+(\.\d)? km/);
  await page.screenshot({ path: 'test-results/views/aircraft-airfield-labels.png' });
  // The minimap shows the way to them: badges pinned to its rim (drawn on the canvas).
  await page.keyboard.press('KeyV'); // cockpit: still there
  await page.waitForTimeout(800);
  await expect(courchevel).toBeVisible();
  await page.screenshot({ path: 'test-results/views/aircraft-airfield-labels-cockpit.png' });
  expect(errors).toEqual([]);
});

test('aircraft sounds: touchdowns, rolling, warnings, crash and door play without errors', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await start(page, COURCHEVEL_TOP);
  await page.mouse.click(800, 450); // the gesture audio needs
  const state = await page.evaluate(async () => {
    const s = (window.__sim as unknown as { sound: Record<string, (...a: unknown[]) => void> })
      .sound;
    s.start!();
    s.touchdown!({ thump: 0.5, chirp: 0.3, crunch: 0.3 });
    s.setAircraftExtras!(
      { rumble: 0.2, rumbleCutoff: 300, crunch: 0.15, crunchPitch: 1200, squeal: 0.1 },
      0.11,
      0.07,
    );
    s.crash!(1);
    s.door!(true);
    s.door!(false);
    await new Promise((r) => setTimeout(r, 1500));
    s.setAircraftExtras!(
      { rumble: 0, rumbleCutoff: 120, crunch: 0, crunchPitch: 1200, squeal: 0 },
      0,
      0,
    );
    return (s as unknown as { ctx: AudioContext | null }).ctx?.state ?? 'none';
  });
  expect(state).not.toBe('none');
  expect(errors).toEqual([]);
});
