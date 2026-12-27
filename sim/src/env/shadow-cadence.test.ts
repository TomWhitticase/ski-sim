import { describe, expect, it } from 'vitest';
import { cascadeStale, SHADOW_CADENCE, stampOf, type ShadowView } from './shadow-cadence';

function view(over: Partial<ShadowView> = {}): ShadowView {
  return {
    position: { x: 0, y: 2000, z: 0 },
    quaternion: { x: 0, y: 0, z: 0, w: 1 },
    fov: 70,
    aspect: 16 / 9,
    sun: { x: 0.6, y: 0.8, z: 0 },
    frame: 100,
    ...over,
  };
}

/** A quaternion turned `deg` about y. */
function yaw(deg: number) {
  const h = (deg * Math.PI) / 360;
  return { x: 0, y: Math.sin(h), z: 0, w: Math.cos(h) };
}

describe('cascadeStale', () => {
  const stamp = stampOf(view());

  it('always redraws a cascade never drawn, and the nearest one every frame', () => {
    expect(cascadeStale(1, null, view())).toBe(true);
    expect(cascadeStale(0, stamp, view())).toBe(true);
  });

  it('keeps a far cascade for the same view', () => {
    expect(cascadeStale(1, stamp, view({ frame: 101 }))).toBe(false);
    expect(cascadeStale(2, stamp, view({ frame: 150 }))).toBe(false);
  });

  it('redraws once the camera has moved its distance', () => {
    const near = view({ position: { x: 30, y: 2000, z: 0 }, frame: 101 });
    const far = view({ position: { x: 50, y: 2000, z: 0 }, frame: 101 });
    expect(cascadeStale(1, stamp, near)).toBe(false);
    expect(cascadeStale(1, stamp, far)).toBe(true);
    expect(cascadeStale(2, stamp, far)).toBe(false); // the furthest waits for 120 m
  });

  it('redraws on a turn, a zoom, a resize or the sun moving', () => {
    expect(cascadeStale(1, stamp, view({ quaternion: yaw(0.3) }))).toBe(false);
    expect(cascadeStale(1, stamp, view({ quaternion: yaw(1) }))).toBe(true);
    expect(cascadeStale(1, stamp, view({ fov: 75 }))).toBe(true);
    expect(cascadeStale(1, stamp, view({ aspect: 4 / 3 }))).toBe(true);
    expect(cascadeStale(1, stamp, view({ sun: { x: 0.601, y: 0.7993, z: 0 } }))).toBe(true);
  });

  it('refreshes now and then, never two cascades on one frame', () => {
    const at = (i: number) => 100 + SHADOW_CADENCE.maxFrames + i * 37;
    expect(cascadeStale(1, stamp, view({ frame: at(1) - 1 }))).toBe(false);
    expect(cascadeStale(1, stamp, view({ frame: at(1) }))).toBe(true);
    expect(cascadeStale(2, stamp, view({ frame: at(1) }))).toBe(false);
    expect(cascadeStale(2, stamp, view({ frame: at(2) }))).toBe(true);
  });
});
