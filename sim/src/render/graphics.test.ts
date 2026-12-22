import { describe, expect, it } from 'vitest';

import { DESKTOP_QUALITY, MOBILE_QUALITY } from './quality';
import {
  applyGraphics,
  defaultPreset,
  GRAPHICS_KEY,
  GRAPHICS_PRESETS,
  type GraphicsOptions,
  graphics,
  isGraphicsPreset,
  loadGraphics,
  minTerrainDetail,
  optionsEqual,
  presetBase,
  presetFor,
  reloadOptionsEqual,
  sanitizeGraphics,
  saveGraphics,
  setGraphicsPreset,
  TERRAIN_DETAIL_TIERS,
  terrainDetailCeiling,
  terrainDetailFor,
} from './graphics';

const fakeGet = (value: string | null): Pick<Storage, 'getItem'> => ({ getItem: () => value });
/** Full options with a few fields overridden off the Default preset. */
const opts = (over: Partial<GraphicsOptions>): GraphicsOptions => ({
  ...GRAPHICS_PRESETS.default,
  ...over,
});

describe('graphics presets', () => {
  it('orders the presets cheapest → richest by terrain detail', () => {
    expect(GRAPHICS_PRESETS.fast.terrainDetail).toBe('off');
    expect(GRAPHICS_PRESETS.default.terrainDetail).toBe('high');
    expect(GRAPHICS_PRESETS.fancy.terrainDetail).toBe('ultra');
  });

  it('Default high tier equals today’s desktop look, and its disabled off tier is truly off', () => {
    expect(TERRAIN_DETAIL_TIERS.high).toEqual(DESKTOP_QUALITY.terrainDetail);
    expect(TERRAIN_DETAIL_TIERS.off.enabled).toBe(false);
  });

  it('Low tier equals today’s mobile look (so the phone tier is unchanged)', () => {
    expect(TERRAIN_DETAIL_TIERS.low).toEqual(MOBILE_QUALITY.terrainDetail);
  });

  it('Ultra is richer than High (stronger and reaching further), not just more octaves', () => {
    expect(TERRAIN_DETAIL_TIERS.ultra.strength).toBeGreaterThan(TERRAIN_DETAIL_TIERS.high.strength);
    expect(TERRAIN_DETAIL_TIERS.ultra.fadeScale).toBeGreaterThan(
      TERRAIN_DETAIL_TIERS.high.fadeScale,
    );
  });
});

describe('preset ↔ options matching (Custom detection)', () => {
  it('reports the matching preset for its own options', () => {
    expect(presetFor(GRAPHICS_PRESETS.fast)).toBe('fast');
    expect(presetFor(GRAPHICS_PRESETS.default)).toBe('default');
    expect(presetFor(GRAPHICS_PRESETS.fancy)).toBe('fancy');
  });

  it('reports null (Custom) when an option is overridden off a preset', () => {
    expect(presetFor(opts({ terrainDetail: 'low' }))).toBeNull();
    // A render-budget knob off its preset also reads Custom.
    expect(presetFor(opts({ shadows: 'low' }))).toBeNull();
  });

  it('optionsEqual compares every field', () => {
    expect(optionsEqual(opts({}), opts({}))).toBe(true);
    expect(optionsEqual(opts({ terrainDetail: 'ultra' }), opts({}))).toBe(false);
    expect(optionsEqual(opts({ shadows: 'low' }), opts({}))).toBe(false);
  });
});

describe('Fast is genuinely lighter than Default', () => {
  it('Fast trims terrain detail, shadows, render scale and view distance', () => {
    expect(GRAPHICS_PRESETS.fast).toEqual({
      terrainDetail: 'off',
      shadows: 'low',
      renderScale: 'low',
      viewDistance: 'low',
      ambientOcclusion: 'off',
      bloom: 'off',
      colourGrade: 'off',
    });
  });

  it('Default and Fancy run every screen effect', () => {
    for (const p of ['default', 'fancy'] as const) {
      expect(GRAPHICS_PRESETS[p].ambientOcclusion).toBe('on');
      expect(GRAPHICS_PRESETS[p].bloom).toBe('on');
      expect(GRAPHICS_PRESETS[p].colourGrade).toBe('on');
    }
  });

  it('Default leaves every render-budget knob on full (no regression over the device tier)', () => {
    expect(GRAPHICS_PRESETS.default.shadows).toBe('full');
    expect(GRAPHICS_PRESETS.default.renderScale).toBe('full');
    expect(GRAPHICS_PRESETS.default.viewDistance).toBe('full');
    expect(GRAPHICS_PRESETS.fancy.shadows).toBe('full');
  });
});

describe('device tier ↔ preset interaction', () => {
  it('every device starts on Default (the tier changes the cap, not the start preset)', () => {
    expect(defaultPreset()).toBe('default');
  });

  it('caps terrain detail to low on touch devices, leaves desktop uncapped', () => {
    expect(terrainDetailCeiling(true)).toBe('low');
    expect(terrainDetailCeiling(false)).toBe('ultra');
    // Fancy (ultra) requested on a phone resolves to the low tier, not ultra.
    expect(terrainDetailFor('ultra', true)).toEqual(TERRAIN_DETAIL_TIERS.low);
    // The same request on desktop runs ultra in full.
    expect(terrainDetailFor('ultra', false)).toEqual(TERRAIN_DETAIL_TIERS.ultra);
    // Fast (off) still drops detail even on a phone.
    expect(terrainDetailFor('off', true)).toEqual(TERRAIN_DETAIL_TIERS.off);
  });

  it('Default on a phone resolves to today’s mobile look', () => {
    expect(terrainDetailFor(GRAPHICS_PRESETS.default.terrainDetail, true)).toEqual(
      MOBILE_QUALITY.terrainDetail,
    );
  });

  it('minTerrainDetail picks the lower level either way round', () => {
    expect(minTerrainDetail('high', 'low')).toBe('low');
    expect(minTerrainDetail('off', 'ultra')).toBe('off');
    expect(minTerrainDetail('ultra', 'ultra')).toBe('ultra');
  });

  it('Default leaves the device budget untouched (only terrain detail is set)', () => {
    const q = applyGraphics(DESKTOP_QUALITY, GRAPHICS_PRESETS.default, false);
    expect(q.shadowMapSize).toBe(DESKTOP_QUALITY.shadowMapSize);
    expect(q.shadowCascades).toBe(DESKTOP_QUALITY.shadowCascades);
    expect(q.maxPixelRatio).toBe(DESKTOP_QUALITY.maxPixelRatio);
    expect(q.forestDistance).toBe(DESKTOP_QUALITY.forestDistance);
    expect(q.terrainLod).toBe(DESKTOP_QUALITY.terrainLod);
    // Mobile Default is also a no-op over the mobile tier.
    const m = applyGraphics(MOBILE_QUALITY, GRAPHICS_PRESETS.default, true);
    expect(m.shadowMapSize).toBe(MOBILE_QUALITY.shadowMapSize);
    expect(m.maxPixelRatio).toBe(MOBILE_QUALITY.maxPixelRatio);
  });

  it('Fast reduces shadows, render scale and LOD below the desktop budget', () => {
    const q = applyGraphics(DESKTOP_QUALITY, GRAPHICS_PRESETS.fast, false);
    expect(q.terrainDetail.enabled).toBe(false);
    expect(q.shadowCascades).toBe(DESKTOP_QUALITY.shadowCascades - 1);
    expect(q.shadowMapSize).toBe(DESKTOP_QUALITY.shadowMapSize / 2);
    expect(q.shadowDistance).toBeLessThan(DESKTOP_QUALITY.shadowDistance);
    expect(q.maxPixelRatio).toBe(1);
    expect(q.forestDistance).toBeCloseTo(DESKTOP_QUALITY.forestDistance * 0.6);
    expect(q.terrainLod).toBeCloseTo(DESKTOP_QUALITY.terrainLod * 0.6);
  });

  it('Fast reduces below the mobile budget too (never raises it), keeping at least one cascade', () => {
    const m = applyGraphics(MOBILE_QUALITY, GRAPHICS_PRESETS.fast, true);
    expect(m.shadowCascades).toBe(Math.max(1, MOBILE_QUALITY.shadowCascades - 1));
    expect(m.shadowMapSize).toBeLessThanOrEqual(MOBILE_QUALITY.shadowMapSize);
    expect(m.maxPixelRatio).toBeLessThanOrEqual(MOBILE_QUALITY.maxPixelRatio);
    expect(m.minPixelRatio).toBeLessThanOrEqual(m.maxPixelRatio);
    expect(m.forestDistance).toBeLessThan(MOBILE_QUALITY.forestDistance);
  });
});

describe('sanitize / persistence', () => {
  it('falls back to the given preset for missing or invalid values', () => {
    expect(sanitizeGraphics(null)).toEqual(GRAPHICS_PRESETS.default);
    expect(sanitizeGraphics({ terrainDetail: 'cinematic' })).toEqual(GRAPHICS_PRESETS.default);
    expect(sanitizeGraphics({}, GRAPHICS_PRESETS.fast)).toEqual(GRAPHICS_PRESETS.fast);
  });

  it('keeps a valid stored level, filling the rest from the fallback', () => {
    expect(sanitizeGraphics({ terrainDetail: 'ultra' })).toEqual(opts({ terrainDetail: 'ultra' }));
    expect(sanitizeGraphics({ shadows: 'low' })).toEqual(opts({ shadows: 'low' }));
    // An invalid render-budget value falls back.
    expect(sanitizeGraphics({ shadows: 'potato' })).toEqual(GRAPHICS_PRESETS.default);
  });

  it('loads the Default preset when nothing is stored', () => {
    expect(loadGraphics(fakeGet(null))).toEqual(GRAPHICS_PRESETS.default);
  });

  it('loads and honours a saved choice', () => {
    const stored = JSON.stringify(GRAPHICS_PRESETS.fast);
    expect(loadGraphics(fakeGet(stored))).toEqual(GRAPHICS_PRESETS.fast);
  });

  it('survives malformed JSON', () => {
    expect(loadGraphics(fakeGet('{not json'))).toEqual(GRAPHICS_PRESETS.default);
  });

  it('round-trips through save/load', () => {
    setGraphicsPreset('fancy');
    let written = '';
    saveGraphics({ setItem: (_k, v) => (written = v) });
    expect(JSON.parse(written)).toEqual(GRAPHICS_PRESETS.fancy);
    // reset the shared singleton so other tests are not affected by order
    setGraphicsPreset('default');
    expect(graphics).toEqual(GRAPHICS_PRESETS.default);
  });

  it('uses the documented localStorage key', () => {
    expect(GRAPHICS_KEY).toBe('ski-sim.graphics');
  });
});

describe('screen effects', () => {
  it('apply live: only the other options need a reload', () => {
    expect(reloadOptionsEqual(opts({ bloom: 'off', ambientOcclusion: 'off' }), opts({}))).toBe(
      true,
    );
    expect(reloadOptionsEqual(opts({ shadows: 'low' }), opts({}))).toBe(false);
    expect(presetFor(opts({ colourGrade: 'off' }))).toBeNull();
  });

  it('a choice saved before they existed keeps its preset', () => {
    const oldFast = {
      terrainDetail: 'off',
      shadows: 'low',
      renderScale: 'low',
      viewDistance: 'low',
    };
    expect(presetBase(oldFast)).toEqual(GRAPHICS_PRESETS.fast);
    expect(loadGraphics(fakeGet(JSON.stringify(oldFast)))).toEqual(GRAPHICS_PRESETS.fast);
    expect(presetBase({ terrainDetail: 'ultra' })).toEqual(GRAPHICS_PRESETS.fancy);
    // An old Custom choice gets Default's effects.
    expect(presetBase({ terrainDetail: 'ultra', shadows: 'low' })).toEqual(
      GRAPHICS_PRESETS.default,
    );
    setGraphicsPreset('default');
  });

  it('sanitizes the switches', () => {
    expect(sanitizeGraphics({ bloom: 'off' })).toEqual(opts({ bloom: 'off' }));
    expect(sanitizeGraphics({ bloom: 'maybe' })).toEqual(GRAPHICS_PRESETS.default);
  });
});

describe('url override guard', () => {
  it('recognises the three preset names and rejects others', () => {
    expect(isGraphicsPreset('fast')).toBe(true);
    expect(isGraphicsPreset('fancy')).toBe(true);
    expect(isGraphicsPreset('turbo')).toBe(false);
    expect(isGraphicsPreset(null)).toBe(false);
  });
});
