import { type BrowserContext, expect, type Page, test } from '@playwright/test';

import { allowFrameHold, startWhileOthersHold } from './frame-hold';

// Two players at Courchevel's altiport (?net=loopback: pages in one browser link up with
// no network). The host flies an H125 off its pad; the guest rides with them.
const NET = 'resort=les-3-vallees&net=loopback';
const COURCHEVEL_TOP = 'at=45.39560,6.63235,2011&heading=44&pitch=-8';

type V3 = { x: number; y: number; z: number };
interface Spot {
  name: string;
  type: string;
  east: number;
  north: number;
  ground: number;
  heading: number;
}
type Sim = {
  mode(): string;
  groundHeight(x: number, z: number): number;
  ski: { feet: V3; place(pose: object): void };
  fleet: { spots: Spot[]; isEmpty(i: number): boolean };
  fleetSync: { others: { owner: number; type: string; status: string }[] };
  heli: {
    status: string;
    root: { position: V3 };
    parts: { seats: { matrixWorld: { elements: number[] } }[] };
    place(pose: object): void;
  };
  passenger: { ride: { owner: number; seat: number } | null; position: V3 };
  multiplayer: {
    self: number | null;
    debug: { connected: boolean; modes: string[]; seated: { at: number[] }[] };
  };
  scene: {
    getObjectByName(n: string): { traverse(f: (o: { name: string }) => void): void } | undefined;
  };
};
const sim = <T>(page: Page, fn: (s: Sim) => T) =>
  page.evaluate(`(${fn.toString()})(window.__sim)`) as Promise<T>;

async function open(context: BrowserContext, query: string, errors: string[]) {
  const page = await context.newPage();
  await allowFrameHold(page);
  await page.addInitScript(() => {
    Object.defineProperty(Document.prototype, 'pointerLockElement', {
      get: () => document.querySelector('#scene'),
    });
    localStorage.setItem('ski-sim.mode', 'ski');
    localStorage.setItem('ski-sim.player-name', `P${Math.round(Math.random() * 1000)}`);
  });
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await startWhileOthersHold(context, page, async () => {
    await page.goto(`/?${NET}&${query}`);
    await page
      .waitForFunction(() => (window.__sim?.frames ?? 0) > 10, null, { timeout: 90_000 })
      .catch(async (e: unknown) => {
        await page.screenshot({ path: 'test-results/party-stuck.png' });
        const state = await page.evaluate(() => {
          const s = window.__sim as unknown as Record<string, unknown> | undefined;
          return JSON.stringify({
            frames: s?.frames,
            ready: s?.ready,
            visible: document.visibilityState,
            map: (s?.worldMap as { isOpen?: boolean } | undefined)?.isOpen,
            body: document.body.className,
          });
        });
        throw new Error(`${String(e)}\n${state}\n${errors.join('\n')}`);
      });
  });
  await page.evaluate(() => document.dispatchEvent(new Event('pointerlockchange')));
  // Onto your skis if the pose link started in the drone (F lands it).
  if ((await sim(page, (s) => s.mode())) === 'fly') await page.keyboard.press('KeyF');
  await expect.poll(() => sim(page, (s) => s.mode())).toBe('ski');
  return page;
}

/** On skis `side` m to the left of a spot's aircraft (index into `fleet.spots`). */
const standBy = (page: Page, i: number, side = 7) =>
  page.evaluate(
    ({ i, side }) => {
      const s = window.__sim as unknown as Sim;
      const spot = s.fleet.spots[i]!;
      const h = (spot.heading * Math.PI) / 180;
      const east = spot.east - Math.cos(h) * side;
      const north = spot.north + Math.sin(h) * side;
      const ground = s.groundHeight(east, -north);
      const heading = (Math.atan2(spot.east - east, spot.north - north) * 180) / Math.PI;
      s.ski.place({ east, north, altitude: ground + 1.7, heading, pitch: -4 });
    },
    { i, side },
  );

test('shared aircraft: spots, passengers, and a new one at an empty pad', async ({ context }) => {
  test.setTimeout(300_000);
  const errors: string[] = [];
  const host = await open(context, `${COURCHEVEL_TOP}&host=1`, errors);
  await expect.poll(() => sim(host, (s) => s.multiplayer.self)).toBe(0);
  const code = await host.evaluate(() => sessionStorage.getItem('ski-sim.party'));
  const join = JSON.parse(code!).code as string;
  const guest = await open(context, `${COURCHEVEL_TOP}&join=${join}`, errors);
  await expect.poll(() => sim(guest, (s) => s.multiplayer.debug.connected)).toBe(true);

  // The host climbs into Courchevel's first H125.
  const pad = await sim(host, (s) =>
    s.fleet.spots.findIndex((p) => p.type === 'h125' && p.name.includes('Courchevel')),
  );
  expect(pad).toBeGreaterThanOrEqual(0);
  await standBy(host, pad);
  await host.waitForTimeout(300);
  await host.keyboard.press('KeyE');
  await expect.poll(() => sim(host, (s) => s.mode())).toBe('heli');
  // Its pad shows empty for the guest too (one helicopter, not two).
  await expect
    .poll(() => guest.evaluate((i) => (window.__sim as unknown as Sim).fleet.isEmpty(i), pad))
    .toBe(true);

  // The guest walks up and rides with them: E by the host's helicopter.
  await standBy(guest, pad, 6);
  await expect.poll(() => sim(guest, (s) => s.multiplayer.debug.modes.includes('heli'))).toBe(true);
  await guest.waitForTimeout(500);
  await expect(guest.locator('#prompt')).toContainText('ride with');
  await guest.keyboard.press('KeyE');
  await expect.poll(() => sim(guest, (s) => s.mode())).toBe('passenger');
  expect(await sim(guest, (s) => s.passenger.ride)).toEqual({
    owner: 0,
    seat: 0,
    type: expect.anything(),
  });
  // The host sees them as a passenger, sat in the seat beside the pilot of their own copy.
  await expect.poll(() => sim(host, (s) => s.multiplayer.debug.modes)).toEqual(['passenger']);
  await host.waitForTimeout(800);
  const seated = await sim(host, (s) => ({
    seat: s.heli.parts.seats[0]!.matrixWorld.elements.slice(12, 15),
    skier: s.multiplayer.debug.seated[0]?.at ?? null,
  }));
  expect(seated.skier).not.toBeNull();
  const [sx, sy, sz] = seated.seat as [number, number, number];
  const [kx, ky, kz] = seated.skier as [number, number, number];
  expect(Math.hypot(kx - sx, ky - sy, kz - sz)).toBeLessThan(0.05);

  // Up they go together; the guest stays in the seat.
  await host.keyboard.down('KeyW');
  await host.waitForTimeout(2500);
  await host.keyboard.up('KeyW');
  await host.waitForTimeout(1000);
  const up = await sim(host, (s) => s.heli.root.position);
  const rider = await sim(guest, (s) => s.passenger.position);
  expect(
    up.y - (await sim(host, (s) => s.groundHeight(s.heli.root.position.x, s.heli.root.position.z))),
  ).toBeGreaterThan(3);
  expect(Math.hypot(rider.x - up.x, rider.y - up.y, rider.z - up.z)).toBeLessThan(3);
  await guest.screenshot({ path: 'test-results/views/aircraft-passenger-guest.png' });
  await host.keyboard.press('KeyV'); // the host's chase view: the passenger beside them
  await host.waitForTimeout(600);
  await host.screenshot({ path: 'test-results/views/aircraft-passenger-host.png' });

  // The guest jumps out (a skydive, up here); then the host flies off its pad.
  await guest.keyboard.press('KeyE');
  await expect.poll(() => sim(guest, (s) => s.mode())).toBe('skydive');
  await host.evaluate(() => {
    const s = window.__sim as unknown as Sim;
    const p = s.heli.root.position;
    s.heli.place({ east: p.x + 300, north: -p.z, altitude: p.y + 1.7, heading: 0, pitch: 0 });
  });

  // Back at the empty pad, the guest brings out a new helicopter, for everyone.
  await guest.waitForTimeout(500);
  await guest.keyboard.press('KeyF');
  await guest.keyboard.press('KeyR'); // drone away, down onto skis
  await standBy(guest, pad, 7);
  await guest.waitForTimeout(800);
  await expect(guest.locator('#prompt')).toContainText('new');
  await guest.keyboard.press('KeyE');
  for (const page of [guest, host])
    await expect
      .poll(() => page.evaluate((i) => (window.__sim as unknown as Sim).fleet.isEmpty(i), pad))
      .toBe(false);

  expect(errors.filter((e) => !/WebSocket|relay/i.test(e))).toEqual([]);
});
