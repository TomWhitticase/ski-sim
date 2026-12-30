import { devices, expect, type Page, test } from '@playwright/test';

import { allowFrameHold, startWhileOthersHold } from './frame-hold';

// The Wardrobe (Options → Wardrobe): what your skier wears, from the title screen, the pause
// menu and the hub, with a live preview; saved as ski-sim.outfit; worn in the world and seen
// by the party. Screens go to test-results/views/wardrobe-*.png.

const LAKE = 'at=45.28856,6.5752,2417.2&heading=90&pitch=-5';
/** The host's player colour (player 0, `PLAYER_COLOURS`). */
const PLAYER_ONE = '#e8402f';

type Sim = {
  ski: {
    model: {
      human: { kind: string; isReady: boolean; visibleMeshes(): { name: string }[] } | null;
      currentOutfit: Record<string, string>;
    };
  };
  multiplayer: {
    debug: {
      code: string | null;
      worn: { player: number; body: string; garments: string[] }[];
    };
  };
};
const sim = <T>(page: Page, fn: (s: Sim) => T) =>
  page.evaluate(`(${fn.toString()})(window.__sim)`) as Promise<T>;

/** A fake pointer lock that releases like the real one (Esc pauses, Resume captures). */
const fakeLock = () => {
  const w = window as unknown as { unlocked?: boolean };
  Object.defineProperty(Document.prototype, 'pointerLockElement', {
    get: () => (w.unlocked ? null : document.querySelector('#scene')),
  });
  Document.prototype.exitPointerLock = function () {
    w.unlocked = true;
    document.dispatchEvent(new Event('pointerlockchange'));
  };
  Element.prototype.requestPointerLock = function () {
    w.unlocked = false;
    document.dispatchEvent(new Event('pointerlockchange'));
    return Promise.resolve();
  };
};

/** Esc in game: the mouse is let go and the pause menu shows. */
async function pause(page: Page) {
  await page.evaluate(() => document.exitPointerLock());
  await expect(page.locator('#pause-wardrobe')).toBeVisible();
}

const outfit = (page: Page) =>
  page.evaluate(() => JSON.parse(localStorage.getItem('ski-sim.outfit') ?? 'null'));

/** The preview is drawing, with the body chosen (loaded). */
async function previewDrawn(page: Page, body = 'female') {
  const canvas = page.locator('#opt-wardrobe canvas');
  await expect(canvas).toHaveAttribute('data-body', body, { timeout: 20_000 });
  const frames = Number(await canvas.getAttribute('data-frames'));
  await expect
    .poll(async () => Number(await canvas.getAttribute('data-frames')))
    .toBeGreaterThan(frames + 3);
}

test.describe('desktop', () => {
  // A first visit: the default outfit, not the test seeding.
  test.use({ storageState: { cookies: [], origins: [] } });

  test('choose clothes from the title screen; they stick', async ({ page }) => {
    await page.goto('/');
    await page.locator('#open-wardrobe').click();
    const tab = page.locator('#opt-wardrobe');
    await expect(tab).toBeVisible();
    // The default: the MakeHuman woman in the puffer, jacket in the player colour.
    await expect(tab.locator('[data-choice="body"] .selected')).toHaveText('Woman');
    await expect(tab.locator('[data-choice="jacket"] .selected')).toHaveText('Puffer');
    await expect(tab.locator('[data-choice="jacketColour"] .selected')).toHaveAttribute(
      'aria-label',
      'Your player colour',
    );
    await previewDrawn(page);
    await page.screenshot({ path: 'test-results/views/wardrobe-title.png' });

    await tab.locator('[data-choice="body"] [data-value="male"]').click();
    await tab.locator('[data-choice="jacket"] [data-value="race"]').click();
    // A race suit is one piece: no trousers to choose.
    await expect(tab.locator('[data-choice="pants"] button').first()).toBeDisabled();
    await expect(tab.locator('.wardrobe-hint')).toContainText('one piece');
    await expect(tab.locator('[data-choice="pantsColour"] button').first()).toBeDisabled();
    await tab.locator('[data-choice="jacketColour"] [aria-label="Red"]').click();
    await tab.locator('[data-choice="head"] [data-value="beanie"]').click();
    await tab.locator('[data-choice="headColour"] [aria-label="Yellow"]').click();
    expect(await outfit(page)).toMatchObject({
      body: 'male',
      jacket: 'race',
      jacketColour: '#c92a2a',
      head: 'beanie',
      headColour: '#f2b705',
    });
    await previewDrawn(page, 'male');
    await page.screenshot({ path: 'test-results/views/wardrobe-race-suit.png' });
    // Classic: colours only.
    await tab.locator('[data-choice="body"] [data-value="classic"]').click();
    await expect(tab.locator('[data-choice="jacket"] button').first()).toBeDisabled();
    await previewDrawn(page, 'classic');
    await page.screenshot({ path: 'test-results/views/wardrobe-classic.png' });
    await tab.locator('[data-choice="body"] [data-value="male"]').click();

    // Done closes it; opened again, the preview draws again (it was blank: the freed
    // renderer's canvas can't give out a second WebGL context, so each opening gets a new one).
    await tab.locator('.modal-close').click();
    await expect(tab).toBeHidden();
    await page.locator('#open-wardrobe').click();
    await previewDrawn(page, 'male');
    // Another tab and back, and Esc and again.
    await page.locator('#options [data-tab="opt-camera"]').click();
    await page.locator('#options [data-tab="opt-wardrobe"]').click();
    await previewDrawn(page, 'male');
    await page.keyboard.press('Escape');
    await expect(tab).toBeHidden();
    await page.locator('#open-wardrobe').click();
    await previewDrawn(page, 'male');
    await page.screenshot({ path: 'test-results/views/wardrobe-reopened.png' });
    await tab.locator('.modal-close').click();
    await expect(tab).toBeHidden();
    await page.reload();
    await page.locator('#open-wardrobe').click();
    await expect(tab.locator('[data-choice="body"] .selected')).toHaveText('Man');
    await expect(tab.locator('[data-choice="headColour"] .selected')).toHaveAttribute(
      'aria-label',
      'Yellow',
    );
    // Reset: the default outfit.
    await tab.locator('.wardrobe-reset').click();
    expect((await outfit(page)).body).toBe('female');
  });
});

test('in the world: the pause menu opens it and the skier changes at once', async ({ page }) => {
  test.setTimeout(120_000);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.addInitScript(fakeLock);
  await page.addInitScript(() => {
    localStorage.setItem('ski-sim.mode', 'ski');
    localStorage.setItem('ski-sim.view', 'chase');
  });
  await page.goto(`/?resort=les-3-vallees&${LAKE}`);
  await page.waitForFunction(() => (window.__sim?.frames ?? 0) > 10, null, { timeout: 90_000 });
  await page.evaluate(() => document.dispatchEvent(new Event('pointerlockchange')));
  // The default skier is the MakeHuman woman in the puffer jacket and trousers.
  await expect
    .poll(() => sim(page, (s) => s.ski.model.human?.isReady ?? false), { timeout: 30_000 })
    .toBe(true);
  expect(
    await sim(page, (s) =>
      s.ski.model
        .human!.visibleMeshes()
        .map((m) => m.name)
        .sort(),
    ),
  ).toEqual(['brows', 'eyes', 'jacket-puffer', 'lashes', 'pants-puffer', 'skin']);

  // Pause → Wardrobe.
  await pause(page);
  await page.locator('#pause-wardrobe').click();
  const tab = page.locator('#opt-wardrobe');
  await expect(tab).toBeVisible();
  await previewDrawn(page);
  await tab.locator('[data-choice="jacket"] [data-value="shell"]').click();
  await tab.locator('[data-choice="pants"] [data-value="shell"]').click();
  await tab.locator('[data-choice="jacketColour"] [aria-label="Orange"]').click();
  await expect
    .poll(() =>
      sim(page, (s) =>
        s.ski.model
          .human!.visibleMeshes()
          .map((m) => m.name)
          .filter((n) => n.includes('-')),
      ),
    )
    .toEqual(['jacket-shell', 'pants-shell']);
  await page.screenshot({ path: 'test-results/views/wardrobe-in-world.png' });
  await tab.locator('[data-choice="body"] [data-value="classic"]').click();
  expect(await sim(page, (s) => s.ski.model.human)).toBeNull();
  await tab.locator('[data-choice="body"] [data-value="male"]').click();
  await expect
    .poll(() => sim(page, (s) => s.ski.model.human?.isReady && s.ski.model.human.kind))
    .toBe('male');

  // Data & credits names the people whose clothes these are.
  await page.locator('#options [data-tab="opt-credits"]').click();
  const credits = page.locator('#opt-credits .credit-skier');
  await expect(credits.first()).toBeVisible();
  await expect(credits.filter({ hasText: 'Elvaerwyn' }).first()).toContainText('CC BY 4.0');
  await expect(credits.filter({ hasText: 'MakeHuman' }).first()).toContainText('CC0');
  expect(errors).toEqual([]);
});

test('the party sees what you wear', async ({ context }) => {
  test.setTimeout(240_000);
  const errors: string[] = [];
  const open = async (query: string, name: string) => {
    const page = await context.newPage();
    await allowFrameHold(page);
    await page.addInitScript(fakeLock);
    await page.addInitScript((name) => {
      localStorage.setItem('ski-sim.mode', 'ski');
      localStorage.setItem('ski-sim.player-name', name);
    }, name);
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
    await startWhileOthersHold(context, page, async () => {
      await page.goto(`/?resort=les-3-vallees&net=loopback&${query}`);
      await page.waitForFunction(() => (window.__sim?.frames ?? 0) > 10, null, {
        timeout: 90_000,
      });
    });
    await page.evaluate(() => document.dispatchEvent(new Event('pointerlockchange')));
    return page;
  };
  // The host dresses through the pause menu, in the game.
  const dress = async (page: Page, pick: [string, string][]) => {
    await pause(page);
    await page.locator('#pause-wardrobe').click();
    for (const [choice, label] of pick)
      await page.locator(`#opt-wardrobe [data-choice="${choice}"] [data-value="${label}"]`).click();
    await page.locator('#opt-wardrobe .modal-close').click();
    await page.locator('#resume').click();
  };
  const host = await open(LAKE, 'Alice');
  await dress(host, [
    ['body', 'male'],
    ['jacket', 'race'],
  ]);
  await host.keyboard.press('KeyN');
  await host.locator('#mp-panel .mp-host').click();
  await expect(host.locator('#mp-panel .mp-code')).toHaveText(/^[A-Z2-9]{6}$/);
  const code = (await host.locator('#mp-panel .mp-code').textContent())!;
  await host.locator('#menu-back').click();
  // In a party the preview's jacket is your player colour, as you're seen (it was teal).
  await host.locator('#pause-wardrobe').click();
  await host.locator('#opt-wardrobe [data-choice="jacketColour"] [data-value="player"]').click();
  await expect(host.locator('#opt-wardrobe canvas')).toHaveAttribute('data-jacket', PLAYER_ONE);
  await host.locator('#opt-wardrobe .modal-close').click();
  await host.locator('#resume').click();

  const guest = await open(`at=45.28856,6.5749,2417.2&heading=90&pitch=-3&join=${code}`, 'Bob');
  const worn = () => sim(guest, (s) => s.multiplayer.debug.worn[0] ?? null);
  await expect.poll(worn, { timeout: 60_000 }).toMatchObject({ body: 'male' });
  await expect.poll(async () => (await worn())?.garments.includes('suit-race')).toBe(true);
  await guest.waitForTimeout(500);
  await guest.screenshot({ path: 'test-results/views/wardrobe-party-guest.png' });

  // The host changes: the guest sees it.
  await dress(host, [
    ['body', 'female'],
    ['jacket', 'hoodie'],
  ]);
  await expect.poll(async () => (await worn())?.body, { timeout: 20_000 }).toBe('female');
  await expect.poll(async () => (await worn())?.garments.includes('jacket-hoodie')).toBe(true);
  expect(errors.filter((e) => !/WebSocket|relay/i.test(e))).toEqual([]);
});

test.describe('phone', () => {
  const { userAgent, isMobile, hasTouch } = devices['iPhone 14'];
  test.use({
    userAgent,
    isMobile,
    hasTouch,
    deviceScaleFactor: 2,
    viewport: { width: 390, height: 844 },
    storageState: { cookies: [], origins: [] },
  });

  test('the Wardrobe fits an upright phone, by touch', async ({ page }) => {
    await page.goto('/');
    await page.locator('#open-wardrobe').tap();
    const tab = page.locator('#opt-wardrobe');
    await expect(tab).toBeVisible();
    await previewDrawn(page);
    const swatch = tab.locator('[data-choice="gloves"] [aria-label="Pink"]');
    await swatch.scrollIntoViewIfNeeded();
    // Swatches big enough to tap.
    const box = (await swatch.boundingBox())!;
    expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(30);
    await swatch.tap();
    expect((await outfit(page)).gloves).toBe('#d6336c');
    await tab.locator('.modal-body').evaluate((b) => (b.scrollTop = 0));
    await page.screenshot({ path: 'test-results/views/wardrobe-phone.png' });
    // Landscape too: the preview, its label included, fits beside the choices.
    await page.setViewportSize({ width: 844, height: 390 });
    await page.waitForTimeout(400);
    const lab = (await tab.locator('.wardrobe-preview .lab').boundingBox())!;
    const body = (await tab.locator('.modal-body').boundingBox())!;
    expect(lab.y + lab.height).toBeLessThanOrEqual(body.y + body.height);
    await page.screenshot({ path: 'test-results/views/wardrobe-phone-landscape.png' });
  });
});
