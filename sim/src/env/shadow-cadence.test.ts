import { describe, expect, it } from 'vitest';
import {
  cascadeDepth,
  cascadeSplits,
  cascadeStale,
  type LightBox,
  lightBasis,
  mapCovers,
  mapFor,
  SHADOW_CADENCE,
  scaledBias,
  sliceBox,
} from './shadow-cadence';

const SUN = { x: 0.6, y: 0.8, z: 0 };
const box = (over: Partial<LightBox> = {}): LightBox => ({
  minX: -1000,
  maxX: 1000,
  minY: -800,
  maxY: 800,
  minZ: -2000,
  maxZ: 500,
  ...over,
});
/** A 3 km map drawn for `box()`, 6 km margin, 9 km deep. */
const drawn = (frame = 100) => mapFor(box(), 3000, 2048, 6000, 9000, SUN, frame);

describe('lightBasis', () => {
  it('is orthonormal with z toward the sun, as Matrix4.lookAt builds it', () => {
    const { x, y, z } = lightBasis(SUN);
    const dot = (a: typeof x, b: typeof x) => a.x * b.x + a.y * b.y + a.z * b.z;
    expect(dot(z, SUN)).toBeCloseTo(1);
    expect(dot(x, x)).toBeCloseTo(1);
    expect(dot(y, y)).toBeCloseTo(1);
    expect(dot(x, y)).toBeCloseTo(0);
    expect(dot(x, z)).toBeCloseTo(0);
    expect(x.y).toBe(0); // across the light, level
    expect(y.y).toBeGreaterThan(0);
  });
});

describe('sliceBox', () => {
  it('bounds the corners in the light frame', () => {
    const basis = lightBasis({ x: 0, y: 0, z: 1 });
    const b = sliceBox(
      [
        { x: 1, y: 2, z: 3 },
        { x: -4, y: 5, z: -6 },
      ],
      basis,
    );
    expect(b.minZ).toBeCloseTo(-6);
    expect(b.maxZ).toBeCloseTo(3);
    expect(b.maxY - b.minY).toBeCloseTo(3);
    expect(b.maxX - b.minX).toBeCloseTo(5);
  });
});

describe('mapCovers', () => {
  it('holds while the slice stays inside the map', () => {
    expect(mapCovers(drawn(), box())).toBe(true);
    expect(mapCovers(drawn(), box({ minX: -1400, maxX: 600 }))).toBe(true);
  });

  it('fails once the slice reaches the map edge, its far end or moves sunward', () => {
    const edge = 1500 - SHADOW_CADENCE.pad;
    expect(mapCovers(drawn(), box({ maxX: edge + 1 }))).toBe(false);
    expect(mapCovers(drawn(), box({ minY: -edge - 1 }))).toBe(false);
    // The camera is 6 km sunward of z = 500, 9 km deep: it reaches z = -2500.
    expect(mapCovers(drawn(), box({ minZ: -2480 }))).toBe(false);
    expect(mapCovers(drawn(), box({ maxZ: 500 + SHADOW_CADENCE.sunward + 1 }))).toBe(false);
    expect(mapCovers(drawn(), box({ maxZ: 600 }))).toBe(true);
  });
});

describe('cascadeStale', () => {
  it('always draws the first cascade, and a cached one never drawn', () => {
    expect(cascadeStale(0, drawn(), box(), SUN, 101)).toBe(true);
    expect(cascadeStale(1, null, box(), SUN, 101)).toBe(true);
  });

  it('keeps a cached map for the same slice, redraws it when the slice leaves or the sun moves', () => {
    expect(cascadeStale(1, drawn(), box(), SUN, 150)).toBe(false);
    expect(cascadeStale(2, drawn(), box({ maxX: 1490 }), SUN, 150)).toBe(true);
    expect(cascadeStale(1, drawn(), box(), { x: 0.601, y: 0.7993, z: 0 }, 150)).toBe(true);
  });

  it('refreshes now and then, never two cascades on one frame', () => {
    const at = (i: number) => 100 + SHADOW_CADENCE.maxFrames + i * 37;
    expect(cascadeStale(1, drawn(), box(), SUN, at(1) - 1)).toBe(false);
    expect(cascadeStale(1, drawn(), box(), SUN, at(1))).toBe(true);
    expect(cascadeStale(2, drawn(), box(), SUN, at(1))).toBe(false);
    expect(cascadeStale(2, drawn(), box(), SUN, at(2))).toBe(true);
  });
});

describe('mapFor', () => {
  it('centres the map on the slice, snapped to whole texels, its camera a margin sunward', () => {
    const map = mapFor(box({ minX: -999, maxX: 1003 }), 2048, 2048, 6000, 9000, SUN, 7);
    expect(map.cx).toBe(2); // texel 1 m: floor(2)
    expect(map.half).toBe(1024);
    expect(map.top).toBe(6500);
    expect(map.frame).toBe(7);
  });
});

describe('cascadeSplits', () => {
  it("keeps CSM's practical split without a near cascade", () => {
    const s = cascadeSplits(3, 0.05, 30_000);
    expect(s).toHaveLength(3);
    expect(s[0]! * 30_000).toBeCloseTo(5002, 0);
    expect(s[1]! * 30_000).toBeCloseTo(10_178, 0);
    expect(s[2]).toBe(1);
  });

  it('puts a near cascade first and the old splits after it', () => {
    const s = cascadeSplits(4, 0.05, 30_000, 600);
    expect(s.map((b) => Math.round(b * 30_000))).toEqual([600, 5002, 10_178, 30_000]);
    // Fewer cascades (Fast's shadows): still the near one first, increasing.
    const low = cascadeSplits(3, 0.05, 15_000, 600);
    expect(low).toHaveLength(3);
    expect(low[0]! * 15_000).toBeCloseTo(600);
    expect(low[1]!).toBeGreaterThan(low[0]!);
    // No room for it: the practical split.
    expect(cascadeSplits(2, 0.05, 800, 600)).toEqual(cascadeSplits(2, 0.05, 800));
  });
});

describe('cascadeDepth and scaledBias', () => {
  it('reaches from the margin to the far side of the slice', () => {
    expect(cascadeDepth(box(), 6000, 200)).toBe(6000 + 2500 + 200);
  });

  it('keeps the bias the same in metres', () => {
    const b = scaledBias(-0.0003, 1, 80_000, 1, 8000);
    expect(b * (8000 - 1)).toBeCloseTo(-0.0003 * (80_000 - 1));
  });
});
