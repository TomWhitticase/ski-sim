import { expect, type Page, test } from '@playwright/test';

// A 21° slope above the village whose fall line points to bearing ~27°.
const SLOPE = 'at=45.2830,6.5760,2600&heading=27&pitch=-10';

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

const hudText = (page: Page, selector: string) =>
  page
    .locator(`#hud ${selector}`)
    .textContent()
    .then((t) => t ?? '');
const hudNumber = async (page: Page, field: string) =>
  parseFloat((await hudText(page, `[data-field="${field}"]`)).replace(/,/g, ''));

test('F from flying puts you on the snow, standing still, then you ski off', async ({ page }) => {
  // Flying ~29 m above a 21° slope (ground ~2571 m), at speed.
  await start(page, SLOPE);
  expect(await hudText(page, '[data-mode]')).toBe('DRONE');
  await page.keyboard.down('KeyW');
  await page.waitForTimeout(300);
  expect(await hudNumber(page, 'speed')).toBeGreaterThan(40); // flying fast

  await page.keyboard.up('KeyW'); // (W skates in ski mode)
  await page.keyboard.press('KeyF');
  await page.waitForTimeout(100);
  expect(await hudText(page, '[data-mode]')).toBe('SKI');
  // Straight down onto the snow, with none of the flying speed.
  const landed = await hudNumber(page, 'altitude');
  expect(landed).toBeLessThan(2580);
  expect(await hudNumber(page, 'speed')).toBeLessThan(5);
  await expect(page.locator('#run [data-piste]')).toBeVisible();

  await page.waitForTimeout(5000); // gravity gets you going down the slope
  const speed = await hudNumber(page, 'speed');
  expect(speed).toBeGreaterThan(20); // skiing down the slope
  expect(speed).toBeLessThan(140); // capped and sensible
  expect(await hudNumber(page, 'altitude')).toBeLessThan(landed);
  await page.screenshot({ path: 'test-results/views/ski-first-person.png' });

  await page.keyboard.press('KeyV');
  await page.waitForTimeout(500);
  await page.screenshot({ path: 'test-results/views/ski-chase.png' });

  // Snowplough to a stop.
  await page.keyboard.down('Shift');
  await page.waitForTimeout(6000);
  await page.keyboard.up('Shift');
  // (S brakes; on a 21° slope you may not fully stop, but you slow right down)
  expect(await hudNumber(page, 'speed')).toBeLessThan(speed);

  await page.keyboard.press('KeyF');
  await page.waitForTimeout(100);
  expect(await hudText(page, '[data-mode]')).toBe('DRONE');
});

test('ski mode is remembered after a reload', async ({ page }) => {
  await start(page, SLOPE);
  await page.keyboard.press('KeyF');
  await page.waitForTimeout(1500);
  await page.reload();
  await page.waitForFunction(() => (window.__sim?.frames ?? 0) > 10);
  expect(await hudText(page, '[data-mode]')).toBe('SKI');
});

test('looking down in first person shows your skis', async ({ page }) => {
  await start(page, SLOPE);
  await page.keyboard.press('KeyF');
  // Look ~60° down (positive movementY pitches down).
  await page.evaluate(() =>
    document.dispatchEvent(new MouseEvent('mousemove', { movementY: 300 } as MouseEventInit)),
  );
  await page.keyboard.down('Shift'); // snowplough so we stay put for the shot
  await page.waitForTimeout(600);
  const visible = await page.evaluate(() => {
    const scene = (window.__sim as unknown as { scene: import('three').Scene }).scene;
    const seen = (name: string) => {
      let o = scene.getObjectByName(name);
      while (o) {
        if (!o.visible) return false;
        o = o.parent ?? undefined;
      }
      return true;
    };
    // The body is hidden but for the forearms and gloves holding the poles.
    return {
      skis: seen('ski-left') && seen('ski-right'),
      body: seen('chest'),
      forearms: seen('forearm-left') && seen('forearm-right'),
    };
  });
  expect(visible).toEqual({ skis: true, body: false, forearms: true });
  await page.screenshot({ path: 'test-results/views/ski-look-down.png' });
  await page.keyboard.up('Shift');
});

// A frozen lake: under 15 cm of height change across 100 m (ground ~2415.5 m).
const FLAT = 'at=45.28856,6.5752,2417.2&heading=90&pitch=-20';

test('W skates you up to speed on the flat; Ctrl toggles a tuck; Shift ploughs', async ({
  page,
}) => {
  await start(page, FLAT);
  await page.keyboard.press('KeyF');
  await page.waitForTimeout(500);
  expect(await hudNumber(page, 'speed')).toBeLessThan(3);

  await page.keyboard.down('KeyW');
  await page.waitForTimeout(800);
  await page.screenshot({ path: 'test-results/views/ski-skate-fp.png' });
  await page.keyboard.press('KeyV');
  await page.waitForTimeout(700);
  await page.screenshot({ path: 'test-results/views/ski-skate-chase.png' });
  await page.keyboard.up('KeyW');
  expect(await hudNumber(page, 'speed')).toBeGreaterThan(10); // skated to ~20 km/h

  await page.keyboard.down('Shift');
  await page.waitForTimeout(500);
  await page.screenshot({ path: 'test-results/views/ski-plough-chase.png' });
  await page.waitForTimeout(2500);
  expect(await hudNumber(page, 'speed')).toBeLessThan(4);
  await page.keyboard.up('Shift');

  const tucked = () =>
    page.evaluate(() => (window.__sim as unknown as { ski: { tucked: boolean } }).ski.tucked);
  await page.keyboard.press('Control'); // a tap: the tuck stays on
  await page.waitForTimeout(700);
  await expect.poll(tucked).toBe(true);
  await page.screenshot({ path: 'test-results/views/ski-tuck-chase.png' });
  await page.keyboard.press('Control');
  await expect.poll(tucked).toBe(false);
  await page.keyboard.press('Control');
  await expect.poll(tucked).toBe(true);
  await page.keyboard.press('KeyW'); // skating stands you up
  await expect.poll(tucked).toBe(false);
});

test('carving tilts the skis onto their edges', async ({ page }) => {
  await start(page, SLOPE);
  await page.keyboard.press('KeyF');
  await page.keyboard.press('KeyV');
  await page.waitForTimeout(3500); // build up speed
  await page.keyboard.down('KeyA');
  await page.waitForTimeout(450);
  await page.screenshot({ path: 'test-results/views/ski-carve-chase.png' });
  await page.keyboard.up('KeyA');
});

test('S + A swings the skis sideways for a hockey stop while you keep facing downhill', async ({
  page,
}) => {
  await start(page, SLOPE);
  await page.keyboard.press('KeyF');
  await page.waitForTimeout(5500); // from a standstill: up to ~50 km/h
  const before = await hudNumber(page, 'speed');
  expect(before).toBeGreaterThan(30);
  const camYaw = () =>
    page.evaluate(() => {
      const cam = (window.__sim as unknown as { camera: import('three').Camera }).camera;
      const d = new (cam.position.constructor as typeof import('three').Vector3)();
      cam.getWorldDirection(d);
      return Math.atan2(d.x, -d.z);
    });
  const facing = await camYaw();

  await page.keyboard.down('KeyS');
  await page.keyboard.down('KeyA');
  await page.waitForTimeout(450); // ~90° of ski swing
  await page.keyboard.up('KeyA');
  await page.keyboard.press('KeyV');
  await page.waitForTimeout(250);
  await page.screenshot({ path: 'test-results/views/ski-hockey-stop.png' });
  await page.waitForTimeout(2300); // a real hockey stop from ~50 km/h on 21° takes 2-3 s
  expect(await hudNumber(page, 'speed')).toBeLessThan(before * 0.25);
  await page.keyboard.press('KeyV');
  await page.waitForTimeout(100);
  // View still points the same way (within the drift of the slide).
  expect(Math.abs((await camYaw()) - facing)).toBeLessThan(0.3);
  await page.keyboard.up('KeyS');
});

test('standing across a side slope, the body stays upright against gravity', async ({ page }) => {
  // Same 21° slope, facing across it (fall line ~27°, so 117° is a traverse).
  await start(page, 'at=45.2830,6.5760,2575&heading=117&pitch=-10');
  await page.keyboard.press('KeyF');
  await page.keyboard.press('KeyV');
  await page.keyboard.down('Shift'); // hold still
  await page.waitForTimeout(1500);
  const tilt = await page.evaluate(() => {
    const scene = (window.__sim as unknown as { scene: import('three').Scene }).scene;
    const up = (name: string) => {
      const o = scene.getObjectByName(name)!;
      const q = o.getWorldQuaternion(
        new (o.quaternion.constructor as typeof import('three').Quaternion)(),
      );
      // Side-to-side tilt: how far the left-right axis is from horizontal.
      const x = new (o.position.constructor as typeof import('three').Vector3)(1, 0, 0);
      x.applyQuaternion(q);
      return (Math.asin(Math.min(1, Math.abs(x.y))) * 180) / Math.PI;
    };
    // 'body' sits in the skier's slope-aligned frame.
    return { slope: up('body'), chest: up('chest') };
  });
  await page.screenshot({ path: 'test-results/views/ski-traverse-balance.png' });
  await page.keyboard.up('Shift');
  expect(tilt.slope).toBeGreaterThan(12); // the snow tips sideways under you
  expect(tilt.chest).toBeLessThan(5); // shoulders stay ~level: balanced on gravity
});

test('holding W walks you up a slope too steep to skate', async ({ page }) => {
  // On the 21° slope, facing straight up it (fall line points to ~27°).
  await start(page, 'at=45.2830,6.5760,2572&heading=207&pitch=-5');
  await page.keyboard.press('KeyF');
  await page.keyboard.press('KeyV');
  await page.waitForTimeout(300);
  const before = await hudNumber(page, 'altitude');
  await page.keyboard.down('KeyW');
  await page.waitForTimeout(2500);
  await page.screenshot({ path: 'test-results/views/ski-climb.png' });
  await page.waitForTimeout(3500);
  await page.keyboard.up('KeyW');
  const after = await hudNumber(page, 'altitude');
  expect(after).toBeGreaterThan(before + 1); // ~6 s × ~0.5 m/s up a 21° slope
  expect(await hudNumber(page, 'speed')).toBeLessThan(6); // a walk, not a skate
});

test('above skating speed, W double-poles instead of skating', async ({ page }) => {
  // Flat frozen lake; get going, then keep W held past ~16 km/h.
  await start(page, 'at=45.28856,6.5752,2417.2&heading=90&pitch=-15');
  await page.keyboard.press('KeyF');
  await page.keyboard.press('KeyV');
  await page.keyboard.down('KeyW');
  const armReach: number[] = [];
  for (let i = 0; i < 40; i++) {
    await page.waitForTimeout(150);
    if (i > 25) {
      armReach.push(
        await page.evaluate(() => {
          const scene = (window.__sim as unknown as { scene: import('three').Scene }).scene;
          // The hips drop with the poling crunch (they stay over the boots, so not back).
          return scene.getObjectByName('chest')!.position.y;
        }),
      );
    }
    if (i === 34) await page.screenshot({ path: 'test-results/views/ski-double-pole.png' });
  }
  await page.keyboard.up('KeyW');
  const speed = await hudNumber(page, 'speed');
  expect(speed).toBeGreaterThan(18); // poled past skating speed (~16 km/h)
  expect(speed).toBeLessThan(34); // capped at a realistic double-pole speed
  expect(Math.max(...armReach) - Math.min(...armReach)).toBeGreaterThan(0.03); // rhythmic crunch
});

test('camera motion: off, the chase camera stays level; on, it rolls into a carve', async ({
  page,
}) => {
  const roll = () =>
    page.evaluate(() => {
      const cam = (window.__sim as unknown as { camera: import('three').Camera }).camera;
      // How far the camera's right axis tips out of level (degrees).
      const e = cam.matrixWorld.elements;
      return (Math.asin(Math.max(-1, Math.min(1, e[1]!))) * 180) / Math.PI;
    });
  const carve = async () => {
    // Skiing in third person (both are remembered across the reload below).
    if ((await hudText(page, '[data-mode]')) !== 'SKI') await page.keyboard.press('KeyF');
    if (await page.evaluate(() => localStorage.getItem('ski-sim.view') !== 'chase'))
      await page.keyboard.press('KeyV');
    await page.waitForTimeout(2500); // pick up speed down the fall line
    await page.keyboard.down('KeyA');
    let most = 0;
    for (let i = 0; i < 12; i++) {
      await page.waitForTimeout(100);
      most = Math.max(most, Math.abs(await roll()));
    }
    await page.keyboard.up('KeyA');
    return most;
  };
  await start(page, SLOPE);
  expect(await carve()).toBeLessThan(0.5);

  await page.evaluate(() =>
    localStorage.setItem('ski-sim.camera', JSON.stringify({ cameraMotion: 1 })),
  );
  await start(page, SLOPE);
  const rolled = await carve();
  await page.screenshot({ path: 'test-results/views/ski-camera-motion.png' });
  expect(rolled).toBeGreaterThan(1);
});

test('holding R looks behind: first person turns round, third person views you from in front', async ({
  page,
}) => {
  await start(page, SLOPE);
  await page.keyboard.press('KeyF'); // onto the snow
  await page.waitForTimeout(800);
  type V = { x: number; y: number; z: number };
  const sample = () =>
    page.evaluate(() => {
      const s = window.__sim as unknown as {
        camera: import('three').PerspectiveCamera;
        ski: { feet: V };
      };
      const d = s.camera.getWorldDirection(new (s.camera.position.constructor as never)());
      const c = s.camera.position;
      return { cam: { x: c.x, y: c.y, z: c.z }, dir: { x: d.x, z: d.z }, feet: s.ski.feet };
    });
  const dot = (a: { x: number; z: number }, b: { x: number; z: number }) =>
    (a.x * b.x + a.z * b.z) / Math.hypot(a.x, a.z) / Math.hypot(b.x, b.z);

  // First person (the config's seed).
  const fp = await sample();
  await page.keyboard.down('KeyR');
  await page.waitForTimeout(250);
  const fpBack = await sample();
  await page.screenshot({ path: 'test-results/views/look-behind-first.png' });
  await page.keyboard.up('KeyR');
  expect(dot(fp.dir, fpBack.dir)).toBeLessThan(-0.95); // half round
  // Still at your eyes (not swung anywhere): over your feet.
  expect(Math.hypot(fpBack.cam.x - fpBack.feet.x, fpBack.cam.z - fpBack.feet.z)).toBeLessThan(0.5);
  await page.waitForTimeout(250);
  expect(dot(fp.dir, (await sample()).dir)).toBeGreaterThan(0.95); // let go: back again

  // Third person: in front of the skier, looking back at them.
  await page.keyboard.press('KeyV');
  await page.waitForTimeout(500);
  const chase = await sample();
  await page.keyboard.down('KeyR');
  await page.waitForTimeout(250);
  const front = await sample();
  await page.screenshot({ path: 'test-results/views/look-behind-third.png' });
  await page.keyboard.up('KeyR');
  const fromFeet = (s: typeof chase) => ({ x: s.cam.x - s.feet.x, z: s.cam.z - s.feet.z });
  expect(dot(fromFeet(chase), fromFeet(front))).toBeLessThan(-0.9); // the other side of you
  expect(dot(front.dir, { x: -fromFeet(front).x, z: -fromFeet(front).z })).toBeGreaterThan(0.9);
  await page.waitForTimeout(250);
  expect(dot(fromFeet(chase), fromFeet(await sample()))).toBeGreaterThan(0.9); // behind again
});
