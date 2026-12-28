/**
 * Rendering budgets. Desktop keeps the full settings; phones and tablets (touch mode at
 * start-up) get a lighter set for their GPUs and battery: a lower render scale that may
 * drop further, smaller shadow maps over fewer cascades, trees and terrain detail pulled
 * in closer, and no MSAA.
 */
export interface Quality {
  /** Highest render pixel ratio (the adaptive resolution starts here)... */
  maxPixelRatio: number;
  /** ...and the lowest it may drop to. */
  minPixelRatio: number;
  antialias: boolean;
  /** Shadow map size per cascade (px). */
  shadowMapSize: number;
  shadowCascades: number;
  /**
   * How far the first cascade reaches (m), the one drawn every frame with everything that
   * moves; 0 leaves the split to CSM. The others take only static casters and are cached.
   */
  shadowNear: number;
  /** How far shadows reach (m). */
  shadowDistance: number;
  /** × each tree detail level's distance. */
  forestDistance: number;
  /** × each terrain layer's LOD distance (lower: coarser chunks sooner). */
  terrainLod: number;
  /** Close-up procedural terrain detail (see `config.TERRAIN_DETAIL`). */
  terrainDetail: TerrainDetailTier;
}

/**
 * How much of the procedural close-up terrain detail this device runs. Desktop gets the
 * full combo; phones get fewer fBm octaves (the sensitive, GPU-bound cost), a shorter fade
 * and less strength. Set `enabled` false for none.
 */
export interface TerrainDetailTier {
  enabled: boolean;
  /** × `TERRAIN_DETAIL.strength` (the detail-normal ease). */
  strength: number;
  /** Max fBm octaves any one detail noise uses (the base counts are capped to this). */
  octaves: number;
  /** × every detail fade distance (phones pull the detail in closer). */
  fadeScale: number;
}

export const DESKTOP_QUALITY: Readonly<Quality> = {
  maxPixelRatio: 2,
  minPixelRatio: 1,
  antialias: true,
  shadowMapSize: 2048,
  shadowCascades: 4,
  shadowNear: 600,
  shadowDistance: 30_000,
  forestDistance: 1,
  terrainLod: 1,
  terrainDetail: { enabled: true, strength: 1, octaves: 4, fadeScale: 1 },
};

/**
 * Phones: three 1024 px cascades over 12 km, the first a near one to 400 m drawn every frame
 * (as desktop's 600 m one). Two cascades split by CSM put the first edge ~3 km out, ~3 m a
 * texel, so a skier's or a tree's shadow was a blur; the near cascade is ~0.4 m a texel and
 * draws fewer casters each frame, so it's sharper and no dearer (the other two are cached).
 * Terrain detail is the Default preset's phone tier (`graphics.ts` `PHONE_HIGH`).
 */
export const MOBILE_QUALITY: Readonly<Quality> = {
  maxPixelRatio: 1.5,
  minPixelRatio: 0.75,
  antialias: false,
  shadowMapSize: 1024,
  shadowCascades: 3,
  shadowNear: 400,
  shadowDistance: 12_000,
  forestDistance: 0.6,
  terrainLod: 0.6,
  terrainDetail: { enabled: true, strength: 0.8, octaves: 3, fadeScale: 0.8 },
};

/** The budget for this device, given its pixel ratio. */
export function qualityFor(mobile: boolean, devicePixelRatio: number): Quality {
  const q = { ...(mobile ? MOBILE_QUALITY : DESKTOP_QUALITY) };
  q.maxPixelRatio = Math.min(devicePixelRatio || 1, q.maxPixelRatio);
  q.minPixelRatio = Math.min(q.minPixelRatio, q.maxPixelRatio);
  return q;
}
