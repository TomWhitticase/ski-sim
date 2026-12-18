import { expect, type Page, test } from '@playwright/test';

// Close-ups of the aircraft themselves: the joins between wing and cabin and between
// the H125's engine hump and its roof, the control surfaces moving with the controls,
// the lights at night and the snow the rotor blows up.

const COURCHEVEL_TOP = 'at=45.39560,6.63235,2011&heading=44&pitch=-8';

interface Spot {
  type: string;
  east: number;
  north: number;
  ground: number;
  heading: number;
  name: string;
}

type Sim = {
  fleet: { spots: Spot[] };
  ski: { place(pose: object): void };
  fly: { place(pose: object): void };
  groundHeight(x: number, z: number): number;
  plane: { setStick(s: { x: number; y: number } | null): void; status: string };
  heli: { setStick(s: { x: number; y: number } | null): void; status: string };
};

export async function start(page: Page, query: string, hour?: number) {
  await page.addInitScript(() => {
    Object.defineProperty(Document.prototype, 'pointerLockElement', {
      get: () => document.querySelector('#scene'),
    });
  });
  if (hour !== undefined)
    await page.addInitScript(
      (h) =>
        localStorage.setItem('ski-sim.time-of-day', JSON.stringify({ seconds: h * 3600, rate: 0 })),
      hour,
    );
  await page.goto(`/?${query}`);
  await page.waitForFunction(() => (window.__sim?.frames ?? 0) > 10, null, { timeout: 90_000 });
  await page.evaluate(() => document.dispatchEvent(new Event('pointerlockchange')));
  await page.keyboard.press('KeyF'); // a pose link starts flying: down onto your skis
  await page.waitForTimeout(200);
}

/** Stand on skis beside a parked aircraft of `type` at the spot named `near`. */
export async function standBy(page: Page, type: string, near: string, side = 6, back = 4) {
  return page.evaluate(
    ({ type, near, side, back }) => {
      const sim = window.__sim as unknown as Sim;
      const spot = sim.fleet.spots.find((s) => s.type === type && s.name.includes(near))!;
      const h = (spot.heading * Math.PI) / 180;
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

/**
 * Out of body (F) and the drone placed `distance` m from a spot, on `bearing` relative to
 * the aircraft's heading (0 = in front looking back at it), `up` m above its ground.
 */
export async function lookAt(
  page: Page,
  spot: Spot,
  relBearing: number,
  distance: number,
  up: number,
  aim = 1.5,
) {
  await page.keyboard.press('KeyF');
  await page.evaluate(
    ({ spot, relBearing, distance, up, aim }) => {
      const sim = window.__sim as unknown as Sim;
      // Where the camera is, then look back at the aircraft.
      const b = ((spot.heading + relBearing) * Math.PI) / 180;
      const e = spot.east + Math.sin(b) * distance;
      const n = spot.north + Math.cos(b) * distance;
      const heading = (Math.atan2(spot.east - e, spot.north - n) * 180) / Math.PI;
      const pitch = (-Math.atan2(up - aim, distance) * 180) / Math.PI;
      sim.fly.place({ east: e, north: n, altitude: spot.ground + up, heading, pitch });
    },
    { spot, relBearing, distance, up, aim },
  );
  await page.waitForTimeout(1200);
}

test('the Porter: the wing sits on the cabin roof, no gap at the root', async ({ page }) => {
  await start(page, COURCHEVEL_TOP);
  const spot = await standBy(page, 'pc6', 'Courchevel');
  await lookAt(page, spot, 0, 9, 3.2, 2.6);
  await page.screenshot({ path: 'test-results/views/aircraft-join-porter-front.png' });
  await page.keyboard.press('KeyF');
  await lookAt(page, spot, 60, 7, 4.2, 2.7);
  await page.screenshot({ path: 'test-results/views/aircraft-join-porter-root.png' });
});

test('the H125: the engine hump sits down on the roof', async ({ page }) => {
  await start(page, COURCHEVEL_TOP);
  const spot = await standBy(page, 'h125', 'Courchevel');
  await lookAt(page, spot, 90, 7, 3.0, 2.2);
  await page.screenshot({ path: 'test-results/views/aircraft-join-heli-side.png' });
  await page.keyboard.press('KeyF');
  await lookAt(page, spot, 150, 6, 3.6, 2.3);
  await page.screenshot({ path: 'test-results/views/aircraft-join-heli-rear.png' });
});

test('the control surfaces move with the stick, pedals and flaps', async ({ page }) => {
  await start(page, COURCHEVEL_TOP);
  const spot = await standBy(page, 'pc6', 'Courchevel');
  await page.keyboard.press('KeyE');
  await page.waitForTimeout(300);
  // Stick right and back, right rudder, landing flap.
  await page.evaluate(() => (window.__sim as unknown as Sim).plane.setStick({ x: 1, y: 1 }));
  await page.keyboard.press('KeyX'); // take-off -> landing
  await page.keyboard.down('KeyD');
  await page.waitForTimeout(3000);
  const d = await page.evaluate(() => {
    const p = (
      window.__sim as unknown as {
        plane: {
          parts: {
            surfaces: {
              ailerons: { rotation: { x: number } }[];
              elevator: { rotation: { x: number } }[];
              rudder: { rotation: { x: number } };
              flaps: { rotation: { x: number } }[];
            };
          };
        };
      }
    ).plane.parts.surfaces;
    return {
      left: p.ailerons[0]!.rotation.x,
      right: p.ailerons[1]!.rotation.x,
      elevator: p.elevator[0]!.rotation.x,
      rudder: p.rudder.rotation.x,
      flaps: p.flaps[0]!.rotation.x,
    };
  });
  expect(d.left).toBeGreaterThan(0.2); // down
  expect(d.right).toBeLessThan(-0.2); // up
  expect(d.elevator).toBeLessThan(-0.2); // trailing edge up
  expect(d.rudder).toBeGreaterThan(0.2); // to the right
  expect(d.flaps).toBeGreaterThan(0.5);
  await page.keyboard.up('KeyD'); // the frozen aircraft keeps its surfaces where they were
  await lookAt(page, spot, 200, 11, 5.5, 2.4);
  await page.screenshot({ path: 'test-results/views/aircraft-surfaces-deflected.png' });
});

const puffs = (page: Page) =>
  page.evaluate(
    () => (window.__sim as unknown as { aircraftFx: { puffs: number } }).aircraftFx.puffs,
  );

/** Into the H125 on the Courchevel pad, chase view, then up into a low hover. */
async function hover(page: Page) {
  await page.keyboard.press('KeyV'); // third person: the chase view in the aircraft
  const spot = await standBy(page, 'h125', 'Courchevel');
  await page.keyboard.press('KeyE');
  await page.waitForTimeout(4500); // the rotor spools up
  await page.keyboard.down('KeyW');
  await page.waitForTimeout(700);
  await page.keyboard.up('KeyW');
  await page.waitForTimeout(1500);
  return spot;
}

test('the H125 blows up a cloud of snow hovering low', async ({ page }) => {
  await start(page, COURCHEVEL_TOP);
  const spot = await hover(page);
  // Off the cleared pad onto the snow beside it.
  await page.evaluate(() => (window.__sim as unknown as Sim).heli.setStick({ x: 0, y: -0.5 }));
  await page.waitForTimeout(1500);
  await page.evaluate(() => (window.__sim as unknown as Sim).heli.setStick(null));
  await page.waitForTimeout(2500);
  const agl = await page.evaluate(() => {
    const sim = window.__sim as unknown as Sim & {
      heli: { position: { x: number; y: number; z: number } };
    };
    const p = sim.heli.position;
    return p.y - sim.groundHeight(p.x, p.z);
  });
  expect(agl).toBeLessThan(6);
  expect(await puffs(page)).toBeGreaterThan(30);
  await page.screenshot({ path: 'test-results/views/aircraft-heli-downwash.png' });
  await lookAt(page, spot, 70, 30, 6, 3);
  await page.screenshot({ path: 'test-results/views/aircraft-heli-downwash-side.png' });
});

test('aircraft lights at night: glowing lamps and a landing light', async ({ page }) => {
  await start(page, COURCHEVEL_TOP, 21.5);
  const spot = await hover(page);
  const beam = await page.evaluate(
    () =>
      (window.__sim as unknown as { aircraftFx: { beam: { intensity: number } } }).aircraftFx.beam
        .intensity,
  );
  expect(beam).toBeGreaterThan(10);
  await page.screenshot({ path: 'test-results/views/aircraft-night-heli.png' });
  await lookAt(page, spot, 20, 45, 10, 4);
  await page.screenshot({ path: 'test-results/views/aircraft-night-heli-front.png' });
});

test('the Porter at night: nav lights, strobes and its landing lights on the runway', async ({
  page,
}) => {
  await start(page, COURCHEVEL_TOP, 21.5);
  await page.keyboard.press('KeyV');
  const spot = await standBy(page, 'pc6', 'Courchevel');
  await page.keyboard.press('KeyE');
  await page.waitForTimeout(2500);
  await page.screenshot({ path: 'test-results/views/aircraft-night-plane.png' });
  await lookAt(page, spot, -35, 60, 12, 2);
  await page.screenshot({ path: 'test-results/views/aircraft-night-plane-front.png' });
});

test("Val Thorens' snow strip reads from the air: dye marks and tall markers", async ({ page }) => {
  // The altisurface (28/10, groomed): from short final, then from the side.
  await start(page, 'at=45.2895,6.5890,2700&heading=280&pitch=-12');
  await page.keyboard.press('KeyF'); // back to the drone
  const fly = (e: number, n: number, alt: number, heading: number, pitch: number) =>
    page.evaluate(
      (p) =>
        (window.__sim as unknown as Sim).fly.place({
          east: p.e,
          north: p.n,
          altitude: p.alt,
          heading: p.heading,
          pitch: p.pitch,
        }),
      { e, n, alt, heading, pitch },
    );
  await fly(-1880, -5072, 2475, 93, -7);
  await page.waitForTimeout(2500);
  await page.screenshot({ path: 'test-results/views/airfield-valthorens-final.png' });
  await fly(-1430, -5040, 2475, 200, -12);
  await page.waitForTimeout(1500);
  await page.screenshot({ path: 'test-results/views/airfield-valthorens-markers.png' });
});

test('a skier stands and walks on top of the tarmac, not through it', async ({ page }) => {
  await start(page, COURCHEVEL_TOP);
  // Middle of Courchevel's 22/04 (an 18.6% climb), facing up it.
  const read = () =>
    page.evaluate(() => {
      const sim = window.__sim as unknown as Sim & {
        ski: {
          state: { position: { x: number; y: number; z: number }; velocity: { length(): number } };
        };
      };
      const p = sim.ski.state.position;
      return {
        x: p.x,
        z: p.z,
        above: p.y - sim.groundHeight(p.x, p.z),
        speed: sim.ski.state.velocity.length(),
      };
    });
  await page.evaluate(() => {
    const sim = window.__sim as unknown as Sim;
    const [east, north] = [3713, 7780];
    const ground = sim.groundHeight(east, -north);
    sim.ski.place({ east, north, altitude: ground + 1.7, heading: 40, pitch: 0 });
  });
  await page.waitForTimeout(2500);
  const still = await read();
  expect(still.above).toBeGreaterThan(0.15); // on the drawn runway (18 cm up)
  expect(still.above).toBeLessThan(0.25);
  expect(still.speed).toBeLessThan(0.05); // no sliding down the slope
  await page.keyboard.down('KeyW');
  await page.waitForTimeout(2000);
  const walking = await read();
  await page.keyboard.up('KeyW');
  expect(walking.speed).toBeGreaterThan(1);
  expect(walking.speed).toBeLessThan(1.8);
  expect(walking.above).toBeGreaterThan(0.15);
  await page.screenshot({ path: 'test-results/views/airfield-walk-tarmac.png' });
});
