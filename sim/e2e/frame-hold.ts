import type { BrowserContext, Page } from '@playwright/test';

// Chromium on macOS (Dawn on Metal) creates no WebGPU device for a new page while another
// page in the same browser renders the sim nonstop: requestDevice() waits until that page
// stops (measured: still waiting after 30 s, resolved at once when the first page closed).
// Multiplayer tests open a host and a guest in one browser (?net=loopback needs one
// profile), so the pages already running hold their animation frames while a new one
// starts up. Real players each have their own browser, so this is a test-only measure.

type HoldWindow = Window & { __holdFrames?: (on: boolean) => void };

/** Lets the page's animation frames be held (queued) and released later. */
export async function allowFrameHold(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as HoldWindow;
    const raf = window.requestAnimationFrame.bind(window);
    const queued: FrameRequestCallback[] = [];
    let held = false;
    w.__holdFrames = (on) => {
      held = on;
      if (!on) for (const cb of queued.splice(0)) raf(cb);
    };
    window.requestAnimationFrame = (cb) => {
      if (!held) return raf(cb);
      queued.push(cb);
      return 0;
    };
  });
}

/** Runs `start` (loading `page`) with every other page in the context holding its frames. */
export async function startWhileOthersHold<T>(
  context: BrowserContext,
  page: Page,
  start: () => Promise<T>,
): Promise<T> {
  const others = context.pages().filter((p) => p !== page);
  const hold = (on: boolean) =>
    Promise.all(others.map((p) => p.evaluate((v) => (window as HoldWindow).__holdFrames?.(v), on)));
  await hold(true);
  try {
    return await start();
  } finally {
    await hold(false).catch(() => {});
  }
}
