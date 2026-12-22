import { expect, type Page, test } from '@playwright/test';

// Naming the resort loads it straight away (a bare URL waits at the menu).
async function load(page: Page, query = '?resort=les-3-vallees') {
  await page.goto(`/${query}`);
  await page.waitForFunction(() => (window.__sim?.frames ?? 0) > 10, null, { timeout: 90_000 });
}

async function fakePointerLock(page: Page) {
  await page.addInitScript(() => {
    Object.defineProperty(Document.prototype, 'pointerLockElement', {
      get: () => document.querySelector('#scene'),
    });
  });
}

const hudNumber = async (page: Page, field: string) =>
  parseFloat(
    ((await page.locator(`#hud [data-field="${field}"]`).textContent()) ?? '').replace(/,/g, ''),
  );

/** Eye height above the terrain right after a teleport: standing, not hovering. */
async function expectOnGround(page: Page) {
  await page.keyboard.press('F3');
  await expect(page.locator('#debug')).toContainText('ground');
  const debug = (await page.locator('#debug').textContent()) ?? '';
  const ground = parseFloat(/ground ([\d.]+) m/.exec(debug)![1]!);
  const altitude = await hudNumber(page, 'altitude');
  expect(altitude - ground).toBeGreaterThan(1);
  expect(altitude - ground).toBeLessThan(4);
}

test('your location is restored after a reload', async ({ page }) => {
  await fakePointerLock(page);
  await load(page, '?at=45.2981,6.5803,2800&heading=0&pitch=0');
  await page.evaluate(() => document.dispatchEvent(new Event('pointerlockchange')));
  await page.keyboard.down('KeyW');
  await page.waitForTimeout(1500);
  await page.keyboard.up('KeyW');
  await page.waitForTimeout(1500); // let the periodic save run
  const lat = await hudNumber(page, 'lat');
  expect(lat).toBeGreaterThan(45.2983); // ~35 m north of the start

  await load(page); // no ?at=, so the saved pose should win over the spawn point
  expect(await hudNumber(page, 'lat')).toBeCloseTo(lat, 3);
  expect(await hudNumber(page, 'altitude')).toBeCloseTo(2800, -1);
});

test('M opens the map; search and teleport to a peak', async ({ page }) => {
  await load(page);
  await page.keyboard.press('KeyM');
  const map = page.locator('#world-map');
  await expect(map).toBeVisible();
  await page.waitForTimeout(300);
  await page.screenshot({ path: 'test-results/views/world-map.png' });

  await page.locator('.map-search').fill('caron');
  const visible = page.locator('.map-place:not([hidden])');
  await expect(visible.first()).toBeVisible();
  const names = await visible.locator('.map-place-name').allTextContents();
  expect(names).toContain('Cime de Caron');
  expect(names.every((n) => n.toLowerCase().includes('caron'))).toBe(true);

  await visible.filter({ hasText: 'Cime de Caron' }).first().click();
  await expect(map).toBeHidden();
  await page.waitForTimeout(300);
  // Viewpoint is ~450 m from the summit (45.2632, 6.5610), standing on the ground.
  expect(await hudNumber(page, 'lat')).toBeCloseTo(45.266, 2);
  await expectOnGround(page);
});

test('right clicking the map teleports you onto the ground there', async ({ page }) => {
  await load(page);
  await page.keyboard.press('KeyM');
  const canvas = page.locator('#world-map canvas');
  const box = (await canvas.boundingBox())!;
  // 200 px left of centre at the default 6 m/px is ~1.2 km west of the start.
  await page.mouse.click(box.x + box.width / 2 - 200, box.y + box.height / 2, {
    button: 'right',
  });
  await expect(page.locator('#world-map')).toBeHidden();
  await page.waitForTimeout(300);
  expect(await hudNumber(page, 'lon')).toBeLessThan(6.5803 - 0.012);
  await expectOnGround(page);
  expect(await hudNumber(page, 'lon')).toBeGreaterThan(6.5803 - 0.019);
});

test('a map teleport cuts up into the sky, pans across and cuts down (GTA-style)', async ({
  page,
}) => {
  await fakePointerLock(page);
  await load(page);
  await page.evaluate(() => document.dispatchEvent(new Event('pointerlockchange')));
  const cameraY = () =>
    page.evaluate(
      () => (window.__sim as unknown as { camera: import('three').Camera }).camera.position.y,
    );
  const start = await cameraY();
  await page.keyboard.press('KeyM');
  await page.locator('.map-search').fill('caron');
  await page
    .locator('.map-place:not([hidden])')
    .filter({ hasText: 'Cime de Caron' })
    .first()
    .click();
  await expect(page.locator('body')).toHaveClass(/sky-transition/);

  // Up through three cuts: the camera ends up a couple of km above the ground.
  let highest = start;
  for (let i = 0; i < 12; i++) {
    await page.waitForTimeout(150);
    highest = Math.max(highest, await cameraY());
  }
  expect(highest - start).toBeGreaterThan(1500);
  await expect(page.locator('#labels')).toBeHidden();
  await page.screenshot({ path: 'test-results/views/teleport-sky.png' });
  await page.waitForTimeout(700);
  await page.screenshot({ path: 'test-results/views/teleport-down.png' });

  // Then down to you, standing at the viewpoint below Cime de Caron.
  await expect(page.locator('body')).not.toHaveClass(/sky-transition/, { timeout: 10_000 });
  await page.waitForTimeout(900); // the camera settles into your view
  const eye = await hudNumber(page, 'altitude');
  expect(Math.abs((await cameraY()) - eye)).toBeLessThan(1);
  await expect(page.locator('#labels')).toBeVisible();
});

test('Esc closes the map without teleporting', async ({ page }) => {
  await load(page);
  const before = await hudNumber(page, 'lat');
  await page.keyboard.press('KeyM');
  await page.keyboard.press('Escape');
  await expect(page.locator('#world-map')).toBeHidden();
  expect(await hudNumber(page, 'lat')).toBe(before);
});

test('M and Esc still close the map after clicking a filter checkbox', async ({ page }) => {
  await load(page);
  for (const key of ['KeyM', 'Escape']) {
    await page.keyboard.press('KeyM');
    // The checkbox itself is hidden behind its styled label: click the label, which
    // toggles and focuses it.
    await page.locator('#world-map label', { has: page.locator('[data-show="lift"]') }).click();
    await page.keyboard.press(key);
    await expect(page.locator('#world-map')).toBeHidden();
  }
});

test('the map has a key, and switching a kind off takes it off the list too', async ({ page }) => {
  await load(page);
  await page.keyboard.press('KeyM');
  const map = page.locator('#world-map');
  // The key lists what this resort has.
  await expect(map.locator('.map-key-list li', { hasText: 'Red piste' })).toBeVisible();
  await expect(map.locator('.map-key-list li', { hasText: 'Chairlift' })).toBeVisible();
  const lifts = map.locator('.map-place[data-kind="lift"]');
  await expect(lifts.first()).toBeVisible();
  await map.locator('label', { has: page.locator('[data-show="lift"]') }).click();
  await expect(lifts.first()).toBeHidden();
  await expect(map.locator('.map-place[data-kind="peak"]').first()).toBeVisible();
  await map.locator('label', { has: page.locator('[data-show="lift"]') }).click();
  await expect(lifts.first()).toBeVisible();
  await page.screenshot({ path: 'test-results/views/world-map.png' });
});

test('Esc closes the map while typing in its search box (M still types)', async ({ page }) => {
  await load(page);
  await page.keyboard.press('KeyM');
  const search = page.locator('#world-map .map-search');
  await search.pressSequentially('mont');
  await expect(search).toHaveValue('mont');
  await expect(page.locator('#world-map')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#world-map')).toBeHidden();
});

test('left clicking the map drops a guide marker you can see while skiing', async ({ page }) => {
  await load(page);
  await page.keyboard.press('KeyM');
  const canvas = page.locator('#world-map canvas');
  const box = (await canvas.boundingBox())!;
  const at = { x: box.x + box.width / 2 - 200, y: box.y + box.height / 2 };
  await page.mouse.click(at.x, at.y);
  await expect(page.locator('#world-map')).toBeVisible(); // no teleport
  await page.screenshot({ path: 'test-results/views/map-marker.png' });
  await page.keyboard.press('KeyM');
  await expect(page.locator('#world-map')).toBeHidden();

  // ~1.2 km west: a pin with the distance (and a dot on the minimap).
  const marker = page.locator('#waypoint');
  const pin = marker.locator('.waypoint-pin');
  await expect(pin).toBeVisible();
  await expect(marker.locator('.waypoint-info')).toHaveText(/^1\.[12] km/);
  await page.screenshot({ path: 'test-results/views/waypoint.png' });

  // Remembered for the resort across reloads.
  await page.reload();
  await page.waitForFunction(() => (window.__sim?.frames ?? 0) > 10, null, { timeout: 90_000 });
  await expect(page.locator('#waypoint .waypoint-pin')).toBeVisible();

  // The corner panel says a marker is set and J teleports there.
  await expect(page.locator('#marker-hint')).toBeVisible();
  await expect(page.locator('#marker-hint')).toContainText('J teleport');

  // J jumps you there (onto the ground), and the marker stays.
  const lonBefore = await hudNumber(page, 'lon');
  await page.keyboard.press('KeyJ');
  await expect
    .poll(() => hudNumber(page, 'lon'), { timeout: 10_000 })
    .toBeLessThan(lonBefore - 0.012);
  await page.waitForTimeout(3000); // the sky transition lands
  await expectOnGround(page);
  await expect(page.locator('#waypoint .waypoint-info')).toHaveText(/^\d+ m/);

  // Clicking the marker on the map removes it.
  await page.keyboard.press('KeyM');
  await page.mouse.click(at.x, at.y - 14);
  await page.keyboard.press('KeyM');
  await expect(page.locator('#waypoint .waypoint-pin')).toBeHidden();
  await expect(page.locator('#marker-hint')).toBeHidden();
});

test('Shift+M drops a marker where you are', async ({ page }) => {
  await fakePointerLock(page);
  await load(page);
  await page.evaluate(() => document.dispatchEvent(new Event('pointerlockchange')));
  await page.keyboard.press('Shift+KeyM');
  await expect(page.locator('#world-map')).toBeHidden(); // marks, doesn't open the map
  await expect(page.locator('#marker-hint')).toBeVisible();
  await expect(page.locator('#marker-hint [data-distance]')).toHaveText(/^\d+ m$/);
  await page.screenshot({ path: 'test-results/views/marker-hint.png' });
});

test('- and = zoom the minimap, but not while typing in the map search box', async ({ page }) => {
  await load(page);
  const scale = page.locator('#minimap .minimap-scale');
  const before = await scale.textContent();
  await page.keyboard.press('KeyM');
  await page.locator('#world-map .map-search').fill('');
  await page.locator('#world-map .map-search').pressSequentially('saint-martin');
  await page.locator('#world-map .map-close').click();
  await page.waitForTimeout(300);
  expect(await scale.textContent()).toBe(before);
  await page.keyboard.press('Minus');
  await expect(scale).not.toHaveText(before!);
});

test('teleporting from the map before pressing Start still starts the sound', async ({ page }) => {
  await page.addInitScript(() => {
    const Real = window.AudioContext;
    (window as unknown as { audioStarted: number }).audioStarted = 0;
    window.AudioContext = class extends Real {
      constructor(options?: AudioContextOptions) {
        super(options);
        (window as unknown as { audioStarted: number }).audioStarted++;
      }
    };
  });
  await load(page);
  await page.keyboard.press('KeyM'); // straight from the main menu
  await page.locator('.map-place-peak').first().click();
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { audioStarted: number }).audioStarted))
    .toBe(1);
});

test('airfields: runways and helipads on the map, in its key and the teleport list', async ({
  page,
}) => {
  await load(page, '?resort=les-3-vallees&at=45.3975,6.6350,2100&heading=44&pitch=-10');
  await page.keyboard.press('KeyM');
  const map = page.locator('#world-map');
  await expect(map.locator('.map-key-list li', { hasText: 'Runway, cleared' })).toBeAttached();
  await expect(map.locator('.map-key-list li', { hasText: 'Snow runway' })).toBeAttached();
  await expect(map.locator('.map-key-list li', { hasText: 'Helipad' })).toBeAttached();
  await expect(map.locator('.map-key-list li', { hasText: 'Airfield' })).toBeAttached();
  await expect(map.locator('.map-key-list li', { hasText: 'Heliport' })).toBeAttached();
  const canvas = map.locator('canvas');
  const box = (await canvas.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  // The whole area: plane and H badges, as on the minimap.
  for (let i = 0; i < 6; i++) {
    await page.mouse.wheel(0, 300);
    await page.waitForTimeout(80);
  }
  await page.waitForTimeout(400);
  await page.screenshot({ path: 'test-results/views/world-map-airfield-badges.png' });
  // Zoomed in on the altiport (the map opens on you): runway shapes and its name.
  for (let i = 0; i < 12; i++) {
    await page.mouse.wheel(0, -300);
    await page.waitForTimeout(80);
  }
  await page.waitForTimeout(400);
  await page.screenshot({ path: 'test-results/views/world-map-courchevel-altiport.png' });
  const airfield = map.locator('.map-place[data-kind="airfield"]', {
    hasText: 'Altiport de Courchevel',
  });
  await expect(airfield).toBeAttached();
  await map.locator('.map-search').fill('altiport');
  await airfield.click();
  await page.waitForFunction(() => !document.querySelector('#world-map:not([hidden])'), null, {
    timeout: 15_000,
  });
  await page.waitForTimeout(6000); // the sky transition
  await expectOnGround(page);
  await page.screenshot({ path: 'test-results/views/teleport-courchevel-altiport.png' });
});
