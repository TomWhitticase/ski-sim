import { describe, expect, it } from 'vitest';

import {
  aoStrength,
  CLEAR_FOG_DENSITY,
  hazeShare,
  GOD_RAYS,
  godRayColour,
  godRayStrength,
  hazeSunColour,
  lookEffects,
  type PostOptions,
  skyLightColours,
  skyShare,
  sunOnScreen,
  weatherFogDensity,
} from './look';

const ALL: PostOptions = {
  ambientOcclusion: 'on',
  bloom: 'on',
  colourGrade: 'on',
  godRays: 'on',
};
const NONE: PostOptions = {
  ambientOcclusion: 'off',
  bloom: 'off',
  colourGrade: 'off',
  godRays: 'off',
};
const desktop = { mobile: false, webgpu: true, antialias: true };

describe('lookEffects', () => {
  it('runs the whole stack on desktop, with SMAA instead of MSAA under AO', () => {
    expect(lookEffects(ALL, desktop)).toEqual({
      post: true,
      ao: true,
      bloom: true,
      grade: true,
      godRays: true,
      smaa: true,
      samples: 0,
    });
  });

  it('reads a single-sampled depth for the god rays, AO or not', () => {
    const e = lookEffects({ ...NONE, godRays: 'on' }, desktop);
    expect(e).toMatchObject({ post: true, ao: false, godRays: true, smaa: true, samples: 0 });
  });

  it('renders directly with MSAA when every effect is off', () => {
    const e = lookEffects(NONE, desktop);
    expect(e.post).toBe(false);
    expect(e.samples).toBe(4);
    expect(e.smaa).toBe(false);
  });

  it('keeps MSAA when bloom or the grade run without AO', () => {
    const e = lookEffects({ ...NONE, bloom: 'on' }, desktop);
    expect(e).toMatchObject({ post: true, ao: false, smaa: false, samples: 4 });
  });

  it('gives touch devices the grade, bloom and god rays, never GTAO or SMAA', () => {
    const phone = { mobile: true, webgpu: true, antialias: false };
    expect(lookEffects(ALL, phone)).toEqual({
      post: true,
      ao: false,
      bloom: true,
      grade: true,
      godRays: true,
      smaa: false,
      samples: 0,
    });
    // Fast (every effect off) is the direct render, as before.
    expect(lookEffects(NONE, phone)).toMatchObject({ post: false, samples: 0 });
    expect(lookEffects({ ...NONE, colourGrade: 'on' }, phone)).toMatchObject({
      post: true,
      bloom: false,
      grade: true,
    });
    // On WebGL 2 too (most phones' fallback).
    expect(lookEffects(ALL, { ...phone, webgpu: false })).toMatchObject({
      post: true,
      smaa: false,
    });
  });

  it('drops GTAO on the WebGL 2 fallback, with SMAA (no multisampled pass there)', () => {
    const e = lookEffects(ALL, { ...desktop, webgpu: false });
    expect(e).toMatchObject({ post: true, ao: false, bloom: true, smaa: true, samples: 0 });
    // With every effect off it's the direct render with the canvas's MSAA, as before.
    expect(lookEffects(NONE, { ...desktop, webgpu: false })).toMatchObject({
      post: false,
      samples: 4,
    });
  });
});

describe('haze and weather fog', () => {
  it('is all aerial perspective on a clear day', () => {
    expect(hazeShare(0)).toBe(1);
    // The clear sky's exp² density is replaced, not added to.
    expect(weatherFogDensity(CLEAR_FOG_DENSITY, 1)).toBe(0);
  });

  it('hands over to the weather fog as the sky greys', () => {
    expect(hazeShare(0.35)).toBeGreaterThan(0);
    expect(hazeShare(0.35)).toBeLessThan(1);
    expect(hazeShare(1)).toBe(0);
    // In weather the exp² fog is exactly the weather's.
    expect(weatherFogDensity(0.02, hazeShare(1))).toBe(0.02);
  });

  it('warms the sun lobe low and drops it below the horizon', () => {
    const noon = hazeSunColour(40);
    const low = hazeSunColour(3);
    expect(low[2] / low[0]).toBeLessThan(noon[2] / noon[0]);
    expect(hazeSunColour(-2)).toEqual([0, 0, 0]);
  });
});

describe('sky light', () => {
  it('is the sky image by day and the hemisphere light at night', () => {
    expect(skyShare(30, 0)).toBe(1);
    expect(skyShare(-10, 0)).toBe(0);
    expect(skyShare(2, 0)).toBeGreaterThan(0);
    expect(skyShare(2, 0)).toBeLessThan(1);
  });

  it('hands back to the flat hemisphere light under overcast and cloud', () => {
    expect(skyShare(30, 1)).toBe(0);
    expect(skyShare(30, 0.3)).toBeLessThan(1);
  });

  it('lights shade a pale blue, never a saturated navy', () => {
    const { zenith } = skyLightColours(35, [3, 2.9, 2.8]);
    // Blue, but cyan-leaning and not deep: green well over half the blue, some red.
    expect(zenith[2]).toBeGreaterThan(zenith[1]);
    expect(zenith[1] / zenith[2]).toBeGreaterThan(0.55);
    expect(zenith[0] / zenith[2]).toBeGreaterThan(0.3);
  });

  it('warms the horizon at golden hour and brightens the snowfield with the sun', () => {
    const noon = skyLightColours(35, [3, 2.9, 2.8]);
    const low = skyLightColours(4, [1.2, 0.8, 0.5]);
    expect(low.horizon[0] / low.horizon[2]).toBeGreaterThan(noon.horizon[0] / noon.horizon[2]);
    expect(noon.ground[1]).toBeGreaterThan(low.ground[1]);
  });
});

describe('ambient occlusion strength', () => {
  it('is full by day and light at night, where lamps light the snow', () => {
    expect(aoStrength(1)).toBe(1);
    expect(aoStrength(0)).toBeCloseTo(0.3);
  });
});

describe('god rays', () => {
  it('are strongest with a low sun, weaker high, gone below the horizon', () => {
    expect(godRayStrength(-3, 0)).toBe(0);
    expect(godRayStrength(6, 0)).toBe(1);
    expect(godRayStrength(60, 0)).toBeCloseTo(0.35, 5);
    expect(godRayStrength(30, 0)).toBeGreaterThan(godRayStrength(60, 0));
    expect(godRayStrength(30, 0)).toBeLessThan(godRayStrength(8, 0));
  });

  it('go under overcast or in cloud, and with a cloud on the sun', () => {
    expect(godRayStrength(6, 1)).toBe(0);
    expect(godRayStrength(6, 0.5)).toBe(0);
    expect(godRayStrength(6, 0.2)).toBeGreaterThan(0);
    expect(godRayStrength(6, 0.2)).toBeLessThan(1);
    expect(godRayStrength(6, 0, 0)).toBe(0);
    expect(godRayStrength(6, 0, 0.5)).toBe(0.5);
  });

  it('are warm at golden hour and white-gold high', () => {
    const [r, g, b] = godRayColour(2);
    expect(r).toBe(1);
    expect(b).toBeLessThan(0.45);
    const high = godRayColour(40);
    expect(high[2]).toBeGreaterThan(0.8);
    expect(g).toBeLessThan(high[1]);
  });
});

describe('sunOnScreen', () => {
  it('maps clip space to the screen, fully on screen', () => {
    expect(sunOnScreen([0, 0, 1], 16 / 9)).toEqual({ u: 0.5, v: 0.5, fade: 1 });
    const s = sunOnScreen([0.5, -1, 2], 16 / 9);
    expect(s.u).toBeCloseTo(0.625);
    expect(s.v).toBeCloseTo(0.25);
    expect(s.fade).toBe(1);
  });

  it('fades the sun out past the edge, by screen heights', () => {
    // Just past the top edge: still mostly there.
    const near = sunOnScreen([0, 1.1, 1], 16 / 9);
    expect(near.fade).toBeGreaterThan(0.5);
    expect(near.fade).toBeLessThan(1);
    // GOD_RAYS.offscreen screen heights above the top: gone.
    const v = 1 + GOD_RAYS.offscreen;
    expect(sunOnScreen([0, (v - 0.5) * 2, 1], 16 / 9).fade).toBe(0);
    // Sideways, u is in widths: the same distance in heights fades the same.
    const side = sunOnScreen([(1 + GOD_RAYS.offscreen / 2 / (16 / 9)) * 2 - 1, 0, 1], 16 / 9);
    expect(side.fade).toBeCloseTo(
      sunOnScreen([0, 1 + (GOD_RAYS.offscreen / 2) * 2, 1], 16 / 9).fade,
      5,
    );
  });

  it('has no rays from a sun behind the camera', () => {
    expect(sunOnScreen([0, 0, -1], 1).fade).toBe(0);
    expect(sunOnScreen([0.1, 0.2, 0], 1).fade).toBe(0);
  });
});
