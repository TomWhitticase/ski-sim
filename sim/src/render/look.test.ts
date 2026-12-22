import { describe, expect, it } from 'vitest';

import {
  aoStrength,
  CLEAR_FOG_DENSITY,
  hazeShare,
  hazeSunColour,
  lookEffects,
  type PostOptions,
  skyLightColours,
  skyShare,
  weatherFogDensity,
} from './look';

const ALL: PostOptions = { ambientOcclusion: 'on', bloom: 'on', colourGrade: 'on' };
const NONE: PostOptions = { ambientOcclusion: 'off', bloom: 'off', colourGrade: 'off' };
const desktop = { mobile: false, webgpu: true, antialias: true };

describe('lookEffects', () => {
  it('runs the whole stack on desktop, with SMAA instead of MSAA under AO', () => {
    expect(lookEffects(ALL, desktop)).toEqual({
      post: true,
      ao: true,
      bloom: true,
      grade: true,
      smaa: true,
      samples: 0,
    });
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

  it('gives touch devices no post passes whatever is chosen', () => {
    const e = lookEffects(ALL, { mobile: true, webgpu: true, antialias: false });
    expect(e).toEqual({
      post: false,
      ao: false,
      bloom: false,
      grade: false,
      smaa: false,
      samples: 0,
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
