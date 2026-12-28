/**
 * Graphics presets (Options → Graphics): one place to describe how rich the rendering is,
 * as a small set of named presets (**Fast / Default / Fancy**) over a typed options object.
 * The player picks a preset, or overrides individual options (then the preset reads
 * "Custom"). Persisted in localStorage; read once at world load (see "Applying" below).
 *
 * **Extensible by design.** Today the only graphics feature that exists is the procedural
 * close-up terrain detail (`config.TERRAIN_DETAIL`, `terrain/terrain-material.ts`), so that
 * is the only option. As lighting, shadows, effects etc. arrive, add a field to
 * `GraphicsOptions`, a scale/enum it ranges over, and a value for it in each preset below —
 * nothing else has to change (the menu renders every option, "Custom" detection is generic,
 * persistence round-trips the whole object). See the "how to add a graphics option" note in
 * the repo CLAUDE.md.
 *
 * **Device tier vs preset.** `render/quality.ts` still picks the hardware budget (pixel
 * ratio, shadow maps, LOD distances, MSAA) from the device at start-up — that is adaptation,
 * not a user choice. The preset layers the *look* on top. The auto tier also picks the
 * initial preset (both tiers start on Default) and **lightens** the heavy knobs so a phone is
 * never asked to run more than it should: on touch each terrain-detail level runs a step
 * lighter tier (`TERRAIN_DETAIL_PHONE`), and `lookEffects` leaves out GTAO and SMAA.
 *
 * **Applying.** Terrain detail is folded into the TSL terrain material when it is built
 * (`createTerrainMaterial`), so a change takes effect on the next world load, not live — the
 * menu persists immediately and offers "Apply & reload". Future options that map to a live
 * uniform or a CSS variable can be applied without a reload; keep the reload-scoped ones and
 * the live ones clearly separated when you add them.
 */

import type { PostOptions } from './look';
import type { Quality, TerrainDetailTier } from './quality';

/** The named presets, cheapest first. */
export type GraphicsPreset = 'fast' | 'default' | 'fancy';

export const GRAPHICS_PRESETS_ORDER: readonly GraphicsPreset[] = ['fast', 'default', 'fancy'];

export const GRAPHICS_PRESET_LABELS: Record<GraphicsPreset, string> = {
  fast: 'Fast',
  default: 'Default',
  fancy: 'Fancy',
};

/**
 * A render-budget knob with two settings: `full` leaves the device's own budget alone, `low`
 * reduces it below that. Options only ever make the render *lighter* than the device tier (never
 * heavier), so a phone's budget is safe whatever preset is chosen, and Default is a no-op over
 * the device tier (no regression). Used for shadows, render scale and view distance.
 */
export type QualityLevel = 'full' | 'low';

export const QUALITY_LEVEL_ORDER: readonly QualityLevel[] = ['low', 'full'];

export const QUALITY_LEVEL_LABELS: Record<QualityLevel, string> = {
  full: 'Full',
  low: 'Low',
};

/** Close-up procedural terrain detail, as a user-facing level (maps to a `TerrainDetailTier`). */
export type TerrainDetailLevel = 'off' | 'low' | 'high' | 'ultra';

export const TERRAIN_DETAIL_ORDER: readonly TerrainDetailLevel[] = ['off', 'low', 'high', 'ultra'];

export const TERRAIN_DETAIL_LABELS: Record<TerrainDetailLevel, string> = {
  off: 'Off',
  low: 'Low',
  high: 'High',
  ultra: 'Ultra',
};

/** A screen effect, on or off (post-processing: `render/look.ts` `lookEffects`). */
export type Switch = 'off' | 'on';

export const SWITCH_ORDER: readonly Switch[] = ['off', 'on'];

export const SWITCH_LABELS: Record<Switch, string> = { off: 'Off', on: 'On' };

/**
 * The full set of graphics options. One field per graphics feature; add more as they land.
 * Every field must be a small enum/scalar with a value in each preset below.
 */
export interface GraphicsOptions extends PostOptions {
  /** Procedural close-up terrain detail (`config.TERRAIN_DETAIL`). */
  terrainDetail: TerrainDetailLevel;
  /** Shadow cost: `low` drops a cascade, halves the map size and the distance. */
  shadows: QualityLevel;
  /** Render resolution cap: `low` holds it at 1× (no supersampling) and lets it drop further. */
  renderScale: QualityLevel;
  /** Trees and terrain LOD reach: `low` pulls them in to 60 %. */
  viewDistance: QualityLevel;
}

/**
 * How each terrain-detail level maps to the shader tier. `off` runs none; `low` is today's
 * phone tier; `high` is today's desktop look; `ultra` pushes the eased detail toward full
 * strength and lets it reach further (octaves are capped to the shader's base counts of 4,
 * so richness here comes from `strength` and `fadeScale`, not more octaves).
 */
export const TERRAIN_DETAIL_TIERS: Record<TerrainDetailLevel, TerrainDetailTier> = {
  off: { enabled: false, strength: 0, octaves: 1, fadeScale: 1 },
  low: { enabled: true, strength: 0.6, octaves: 2, fadeScale: 0.6 },
  high: { enabled: true, strength: 1, octaves: 4, fadeScale: 1 },
  ultra: { enabled: true, strength: 1.3, octaves: 4, fadeScale: 1.4 },
};

/**
 * The look each preset commits to. **Fast** is genuinely lighter for slow GPUs — not just the
 * terrain detail off, but a cheaper shadow budget, a 1× render-scale cap, shorter tree/terrain
 * LOD and no post-processing (the direct render with MSAA). **Default** leaves every
 * render-budget knob on `full` (the device tier's own value) and runs the post stack (GTAO +
 * SMAA, bloom, grade and vignette: `render/look.ts`). **Fancy** adds the richest terrain
 * detail on top. Phones run every effect but GTAO, and no SMAA (`lookEffects`).
 */
export const GRAPHICS_PRESETS: Record<GraphicsPreset, GraphicsOptions> = {
  fast: {
    terrainDetail: 'off',
    shadows: 'low',
    renderScale: 'low',
    viewDistance: 'low',
    ambientOcclusion: 'off',
    bloom: 'off',
    colourGrade: 'off',
    godRays: 'off',
  },
  default: {
    terrainDetail: 'high',
    shadows: 'full',
    renderScale: 'full',
    viewDistance: 'full',
    ambientOcclusion: 'on',
    bloom: 'on',
    colourGrade: 'on',
    godRays: 'on',
  },
  fancy: {
    terrainDetail: 'ultra',
    shadows: 'full',
    renderScale: 'full',
    viewDistance: 'full',
    ambientOcclusion: 'on',
    bloom: 'on',
    colourGrade: 'on',
    godRays: 'on',
  },
};

/**
 * Options that apply live, without a reload (the post-processing pipeline is rebuilt in
 * place: `render/post.ts`). Everything else is read at world load.
 */
export const LIVE_OPTIONS: readonly (keyof GraphicsOptions)[] = [
  'ambientOcclusion',
  'bloom',
  'colourGrade',
  'godRays',
];

/**
 * What each terrain-detail level runs on a phone or tablet: one step lighter than desktop.
 * Low is the old phone tier; High (Default) runs `PHONE_HIGH`, between it and desktop's High
 * (3 octaves, 0.8 strength and fade: +0.3 ms at the phone resolution on an M1, ~2–3× that on a
 * phone GPU); Ultra (Fancy) runs desktop's High (+0.5 ms there), never desktop's Ultra.
 */
export const PHONE_HIGH: TerrainDetailTier = {
  enabled: true,
  strength: 0.8,
  octaves: 3,
  fadeScale: 0.8,
};

export const TERRAIN_DETAIL_PHONE: Record<TerrainDetailLevel, TerrainDetailTier> = {
  off: TERRAIN_DETAIL_TIERS.off,
  low: TERRAIN_DETAIL_TIERS.low,
  high: PHONE_HIGH,
  ultra: TERRAIN_DETAIL_TIERS.high,
};

/**
 * The concrete terrain-detail tier for a chosen level on a given device: desktop runs the
 * level's own tier; touch devices run a step lighter (`TERRAIN_DETAIL_PHONE`), protecting the
 * phone budget while the far layer (which passes no detail) is unaffected.
 */
export function terrainDetailFor(level: TerrainDetailLevel, mobile: boolean): TerrainDetailTier {
  return (mobile ? TERRAIN_DETAIL_PHONE : TERRAIN_DETAIL_TIERS)[level];
}

/**
 * Lay the graphics options over a device quality budget. Terrain detail is set (a step
 * lighter on touch). The `low` render-budget knobs *reduce* the device budget (never raise it), so Default
 * (all `full`) returns the device tier unchanged and Fast is lighter on any device. These all feed
 * the renderer, shadow and LOD setup at world load, so the whole preset applies on reload.
 */
export function applyGraphics(base: Quality, options: GraphicsOptions, mobile: boolean): Quality {
  const q: Quality = { ...base, terrainDetail: terrainDetailFor(options.terrainDetail, mobile) };
  if (options.shadows === 'low') {
    q.shadowCascades = Math.max(1, base.shadowCascades - 1);
    q.shadowMapSize = Math.max(512, Math.round(base.shadowMapSize / 2));
    q.shadowDistance = base.shadowDistance * 0.5;
  }
  if (options.renderScale === 'low') {
    q.maxPixelRatio = Math.min(base.maxPixelRatio, 1);
    q.minPixelRatio = Math.min(base.minPixelRatio, q.maxPixelRatio);
  }
  if (options.viewDistance === 'low') {
    q.forestDistance = base.forestDistance * 0.6;
    q.terrainLod = base.terrainLod * 0.6;
  }
  return q;
}

const OPTION_KEYS = Object.keys(GRAPHICS_PRESETS.default) as (keyof GraphicsOptions)[];

export function optionsEqual(a: GraphicsOptions, b: GraphicsOptions): boolean {
  return OPTION_KEYS.every((k) => a[k] === b[k]);
}

/** Equal in every option that needs a reload (the live ones may differ). */
export function reloadOptionsEqual(a: GraphicsOptions, b: GraphicsOptions): boolean {
  return OPTION_KEYS.every((k) => LIVE_OPTIONS.includes(k) || a[k] === b[k]);
}

/** The preset these options match exactly, or `null` ("Custom") if none does. */
export function presetFor(options: GraphicsOptions): GraphicsPreset | null {
  return GRAPHICS_PRESETS_ORDER.find((p) => optionsEqual(GRAPHICS_PRESETS[p], options)) ?? null;
}

/**
 * The preset a fresh install starts on: Default on every device. The device tier doesn't
 * change the *starting preset* — it changes what each level runs (`terrainDetailFor`), so
 * Default on touch is the phone's own look while Default on desktop is the desktop look.
 */
export function defaultPreset(): GraphicsPreset {
  return 'default';
}

export function isGraphicsPreset(v: unknown): v is GraphicsPreset {
  return typeof v === 'string' && v in GRAPHICS_PRESETS;
}

export function isTerrainDetailLevel(v: unknown): v is TerrainDetailLevel {
  return typeof v === 'string' && TERRAIN_DETAIL_ORDER.includes(v as TerrainDetailLevel);
}

export function isQualityLevel(v: unknown): v is QualityLevel {
  return v === 'full' || v === 'low';
}

export function isSwitch(v: unknown): v is Switch {
  return v === 'off' || v === 'on';
}

export const GRAPHICS_KEY = 'ski-sim.graphics';

/** The live options (mutated in place by the menu; read by `applyGraphics` at load). */
export const graphics: GraphicsOptions = { ...GRAPHICS_PRESETS.default };

/** Validate stored/partial options, filling anything missing or invalid from `fallback`. */
export function sanitizeGraphics(
  raw: unknown,
  fallback: GraphicsOptions = GRAPHICS_PRESETS.default,
): GraphicsOptions {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    terrainDetail: isTerrainDetailLevel(r.terrainDetail) ? r.terrainDetail : fallback.terrainDetail,
    shadows: isQualityLevel(r.shadows) ? r.shadows : fallback.shadows,
    renderScale: isQualityLevel(r.renderScale) ? r.renderScale : fallback.renderScale,
    viewDistance: isQualityLevel(r.viewDistance) ? r.viewDistance : fallback.viewDistance,
    ambientOcclusion: isSwitch(r.ambientOcclusion) ? r.ambientOcclusion : fallback.ambientOcclusion,
    bloom: isSwitch(r.bloom) ? r.bloom : fallback.bloom,
    colourGrade: isSwitch(r.colourGrade) ? r.colourGrade : fallback.colourGrade,
    godRays: isSwitch(r.godRays) ? r.godRays : fallback.godRays,
  };
}

/**
 * The preset to fill missing options from: the one every option that *was* saved matches
 * (a Fast saved before the screen effects existed stays Fast, with them off), else Default.
 */
export function presetBase(saved: unknown): GraphicsOptions {
  const r = (saved && typeof saved === 'object' ? saved : {}) as Record<string, unknown>;
  const keys = OPTION_KEYS.filter((k) => k in r);
  if (keys.length === 0) return GRAPHICS_PRESETS[defaultPreset()];
  const match = GRAPHICS_PRESETS_ORDER.find((p) =>
    keys.every((k) => GRAPHICS_PRESETS[p][k] === r[k]),
  );
  return GRAPHICS_PRESETS[match ?? defaultPreset()];
}

/**
 * The saved options, or the starting preset (Default) when nothing's been saved yet. A saved
 * choice is honoured on any device and lightened at resolve (`terrainDetailFor`), so a
 * desktop-chosen Fancy still runs safely if the same browser is later opened on a phone.
 */
export function loadGraphics(storage: Pick<Storage, 'getItem'>): GraphicsOptions {
  const start = GRAPHICS_PRESETS[defaultPreset()];
  try {
    const saved: unknown = JSON.parse(storage.getItem(GRAPHICS_KEY) ?? 'null');
    return Object.assign(
      graphics,
      saved ? sanitizeGraphics(saved, presetBase(saved)) : { ...start },
    );
  } catch {
    return Object.assign(graphics, { ...start });
  }
}

export function saveGraphics(storage: Pick<Storage, 'setItem'>): void {
  storage.setItem(GRAPHICS_KEY, JSON.stringify(graphics));
}

/** Set the live options to a preset (used by the menu and the `?graphics=` URL override). */
export function setGraphicsPreset(preset: GraphicsPreset): GraphicsOptions {
  return Object.assign(graphics, { ...GRAPHICS_PRESETS[preset] });
}
