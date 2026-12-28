/**
 * The look: which screen effects run, and the numbers the light and air are built from.
 * Pure (no three.js), so it's unit-tested; `render/post.ts`, `env/sky-light.ts` and
 * `env/aerial-haze.ts` turn these into passes, an environment map and a fog node.
 *
 * - **Aerial haze** (every preset): blue-shifted, height-thinned haze on a clear day; the
 *   weather's exp² fog takes over as the weather closes in (`hazeShare`).
 * - **Sky light** (every preset): by day under a clear sky, shade is lit by a prefiltered
 *   image of the sky and a sunlit snowfield (`skyLightColours`) instead of the flat
 *   hemisphere light; at night and in weather the hemisphere light comes back (`skyShare`),
 *   so moonlight, overcast, whiteouts and cloud look as they did.
 * - **Post** (Default and Fancy, desktop): GTAO + SMAA in place of 4× MSAA, a bloom only the
 *   sun's disc reaches, a colour grade and a vignette (`lookEffects`).
 */

export type Rgb = [number, number, number];

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const smoothstep = (a: number, b: number, x: number) => {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const lerpRgb = (a: Rgb, b: Rgb, t: number): Rgb => [
  lerp(a[0], b[0], t),
  lerp(a[1], b[1], t),
  lerp(a[2], b[2], t),
];
const scale = (a: Rgb, k: number): Rgb => [a[0] * k, a[1] * k, a[2] * k];

/** The post-processing switches the player has (Options → Graphics). */
export interface PostOptions {
  ambientOcclusion: 'off' | 'on';
  bloom: 'off' | 'on';
  colourGrade: 'off' | 'on';
  godRays: 'off' | 'on';
}

export interface Device {
  /** Touch device (phone/tablet budget): no post-processing at all. */
  mobile: boolean;
  /** The WebGPU backend (false: three's WebGL 2 fallback). */
  webgpu: boolean;
  /** The device budget's MSAA (`Quality.antialias`). */
  antialias: boolean;
}

export interface LookEffects {
  /** Render through a post pipeline at all (false: `renderer.render`, as before). */
  post: boolean;
  ao: boolean;
  bloom: boolean;
  /** Colour grade and vignette. */
  grade: boolean;
  /** Screen-space light shafts from a sun in view (`GOD_RAYS`). */
  godRays: boolean;
  /** SMAA on the final image (replaces MSAA when AO needs a single-sample depth buffer). */
  smaa: boolean;
  /** MSAA samples of the scene pass (0 with AO: GTAO can't read a multisampled depth). */
  samples: number;
}

/**
 * The effects to run for the chosen options on this device. GTAO needs WebGPU: on WebGL 2
 * it's dropped, and the pipeline uses SMAA (a multisampled pass there can't resolve its
 * depth). GTAO and the god rays read the scene's depth, so with either the scene pass is
 * single-sampled and SMAA does the edges.
 *
 * Phones and tablets (`Device.mobile`) run the cheap effects the player chose — the colour
 * grade, tone mapping and vignette (one pass), the sun-only bloom (a small mip chain) and the
 * god rays (two half-resolution passes; the march only with the sun on screen) — but never
 * GTAO (16 depth samples a pixel plus a denoise, and its grain on a small screen) and no
 * SMAA: their scene pass stays single-sampled with no MSAA, as the direct render was.
 */
export function lookEffects(options: PostOptions, device: Device): LookEffects {
  const msaa = device.antialias ? 4 : 0;
  const bloom = options.bloom === 'on';
  const grade = options.colourGrade === 'on';
  const godRays = options.godRays === 'on';
  if (device.mobile) {
    const post = bloom || grade || godRays;
    const samples = godRays ? 0 : msaa;
    return { post, ao: false, bloom, grade, godRays, smaa: false, samples };
  }
  const ao = options.ambientOcclusion === 'on' && device.webgpu;
  const post = ao || bloom || grade || godRays;
  // A multisampled scene pass can't resolve its depth on WebGL 2 (blit errors): there the
  // pipeline renders single-sampled and SMAA smooths the edges, as under GTAO.
  const single = ao || godRays || (post && !device.webgpu);
  return { post, ao, bloom, grade, godRays, smaa: single, samples: single ? 0 : msaa };
}

/** The exp² density `Environment` uses for a clear sky (1/m): anything above it is weather. */
export const CLEAR_FOG_DENSITY = 0.000011;

/**
 * 0..1: how much of the haze is the clear-sky aerial perspective (the rest is the weather's
 * exp² fog). `grey` is `WeatherLook.grey` (0 clear, 1 overcast or under ~1.5 km visibility).
 */
export function hazeShare(grey: number): number {
  return 1 - smoothstep(0, 0.7, grey);
}

/** The exp² fog density laid over the aerial haze: the weather's, less the clear sky's share. */
export function weatherFogDensity(density: number, share: number): number {
  return Math.max(0, density - CLEAR_FOG_DENSITY * share);
}

/**
 * The aerial haze's tunables. Rayleigh at 680/550/440 nm (1/m at sea level, × `strength`)
 * and a clean alpine aerosol, thinning with 8 km and 1.2 km scale heights.
 */
export const HAZE = {
  rayleigh: [5.8e-6, 13.5e-6, 33.1e-6] as Rgb,
  mie: 4e-6,
  rayleighHeight: 8000,
  mieHeight: 1200,
  /** In-scattered light × the horizon colour (paler than the sky's blue). */
  inscatter: 1.5,
  /** The forward lobe toward the sun: broad and tight parts (× the sun's colour). */
  lobe: [0.08, 0.25] as [number, number],
  /** Share of the horizon colour taken toward grey (haze is paler than the sky). */
  pale: 0.4,
  /** How much of the extinction is per channel (1 Rayleigh's, 0 neutral). */
  chroma: 0.35,
};

/** The haze's warm forward lobe toward the sun: white high, orange low, gone below. */
export function hazeSunColour(elevation: number): Rgb {
  const warm = clamp01((25 - elevation) / 23);
  const up = clamp01((elevation + 1) / 7);
  return scale([1, 0.92 - 0.3 * warm, 0.82 - 0.5 * warm], 1.2 * up);
}

/**
 * 0..1: how much of the ambient light is the sky image (the rest the hemisphere light). Full
 * under a clear sky by day; it hands back to the hemisphere light through dusk (so night is
 * the old moonlight) and as the weather greys the sky (overcast and cloud stay flat).
 */
export function skyShare(elevation: number, grey: number): number {
  return smoothstep(-4, 6, elevation) * (1 - smoothstep(0.05, 0.6, grey));
}

/** The sky light's colours, in hemisphere-light units (× `environmentIntensity`·π). */
export interface SkyLightColours {
  zenith: Rgb;
  horizon: Rgb;
  /** Added round the sun (the bright aureole): × max(0, cos)^`SKY_GLOW_POWER`. */
  glow: Rgb;
  /** The sunlit snowfield below the horizon: the light walls and undersides get. */
  ground: Rgb;
}

export const SKY_GLOW_POWER = 5;

/**
 * Light from a clear sky at this sun elevation (degrees), `sun` being the directional light's
 * intensity × colour (as `Environment` sets it). The zenith is a pale cyan-blue, not the sky's
 * deep visible blue (that turned shade navy): real shade on snow photographs light blue. The
 * horizon is paler still and warms at golden hour, and the snowfield is the sunlit snow's
 * colour at about 30 % of its physical brightness (more makes every wall glow).
 */
export function skyLightColours(elevation: number, sun: Rgb): SkyLightColours {
  // Skylight falls off faster than the sun's height: a low sun's warm light should win.
  const day = smoothstep(-4, 30, elevation);
  const low = 1 - smoothstep(2, 25, elevation);
  const level = 0.2 + day;
  const zenith = scale(lerpRgb([0.36, 0.62, 1.0], [0.42, 0.52, 0.86], low * 0.5), level * 1.15);
  const horizon = scale(lerpRgb([0.66, 0.84, 1.0], [0.86, 0.8, 0.9], low * 0.6), level);
  // The warmth of a low sun is round the sun, not all along the horizon.
  const glow = scale(sun, 0.12 + 0.2 * low);
  const sinEl = Math.max(0, Math.sin((elevation * Math.PI) / 180));
  // Snow (albedo ~0.85) lit by the sun and the sky; held at ~30 % so walls don't glow.
  const bounce = 0.3 * 0.85;
  const ground: Rgb = [
    bounce * (sun[0] * sinEl + level * 0.75),
    bounce * (sun[1] * sinEl + level * 0.88),
    bounce * (sun[2] * sinEl + level * 1.05),
  ];
  return { zenith, horizon, glow, ground };
}

/**
 * The colour grade (linear light, before tone mapping): a touch more saturation, contrast
 * round mid-grey in log space, cool shadows and warm highlights; then a soft vignette.
 */
export const GRADE = {
  saturation: 1.08,
  contrast: 1.06,
  shadows: [0.99, 1.0, 1.02] as Rgb,
  highlights: [1.015, 1.0, 0.985] as Rgb,
  vignette: 0.2,
};

/** The bloom: only what's far brighter than sunlit snow (the sun's disc, glints) spills. */
export const BLOOM = { strength: 0.12, radius: 0.25, threshold: 3, clamp: 12 };

/**
 * How strongly the AO darkens for the daylight (`daylight().day`, 0 night … 1 day): GTAO
 * darkens everything it finds, but at night most of what you see is floodlit or lamplit snow
 * (emissive), which a skier standing on it shouldn't smudge.
 */
export function aoStrength(day: number): number {
  return 0.3 + 0.7 * clamp01(day);
}

/**
 * GTAO: contact shadow and crevices close by. Full to `far[0]` m, gone by `far[1]`: further
 * off, normals rebuilt from depth on snow seen at a grazing angle turn into a grey speckled
 * band. Also faded within `near` of the camera (first-person poles, a cabin's walls).
 */
export const AO = {
  radius: 1.5,
  thickness: 1.5,
  scale: 1.1,
  samples: 16,
  near: [0.4, 1.6] as [number, number],
  far: [60, 160] as [number, number],
  /**
   * Occlusion weaker than this is dropped (and the rest rescaled from it): reconstructed from
   * depth, open snow at a grazing angle reads as a faint, grainy occlusion the denoise can't
   * fully smooth, a screen-locked smudge like a dirty lens. Real contact shadow (under eaves,
   * against walls, under a skier) is far stronger, so it survives.
   */
  floor: 0.2,
  /** GTAO's render scale: full resolution keeps any residual grain at pixel size. */
  resolution: 1,
};

/**
 * God rays: screen-space light shafts (`render/post.ts`). The sky round the sun (a glow of
 * `glow` screen heights, only where the depth buffer is empty) is smeared toward the sun in
 * `samples` steps at `resolution` of the screen, so ridges, peaks and trees in front of it cut
 * dark gaps and the sky between them throws bright shafts. Added in linear light before the
 * grade, × the sun's colour × `godRayStrength`, and faded out `reach` screen heights from the
 * sun (no veil over the snow far from it).
 */
export const GOD_RAYS = {
  strength: 2.4,
  /** × the strength over the open sky itself (it already has the sun's glow: more is a veil). */
  sky: 0.35,
  samples: 32,
  resolution: 0.5,
  /** The sky glow that feeds the rays: exp(-(d / glow)²), d in screen heights from the sun. */
  glow: 0.16,
  /** How far each ray reaches toward the sun (1: all the way). */
  density: 0.85,
  /** Each step's weight × this (later steps, nearer the sun, count less). */
  decay: 0.965,
  /** The shafts fade out by this many screen heights from the sun. */
  reach: 0.9,
  /** The sun may be up to this far off the screen's edge (in its height) and still throw rays. */
  offscreen: 0.25,
};

/**
 * 0..1: how strong the shafts are for the sun's height (degrees) and the weather. Strongest
 * with a low sun (0–12°), weaker as it climbs (a high sun is rarely in view and throws short,
 * faint shafts), gone just below the horizon; none under overcast or in cloud (`grey`, as
 * `hazeShare` hands the haze to the fog), and × `sun` (the weather's sun light, 0 when a
 * passing cloud is on it).
 */
export function godRayStrength(elevation: number, grey: number, sun = 1): number {
  const up = smoothstep(-1.5, 2, elevation);
  const high = lerp(1, 0.35, smoothstep(12, 45, elevation));
  return up * high * (1 - smoothstep(0.05, 0.5, grey)) * clamp01(sun);
}

/** The shafts' colour: the sun's own, warm at golden hour (white-gold high). */
export function godRayColour(elevation: number): Rgb {
  const warm = 1 - smoothstep(3, 25, elevation);
  return lerpRgb([1, 0.95, 0.86], [1, 0.68, 0.36], warm);
}

/**
 * Where the sun is on the screen and how much of its rays to keep. `clip` is the sun's
 * direction (any far point along it) in clip space, [x, y, w]: w ≤ 0 is behind the camera.
 * Returns its screen uv (0..1, v up as NDC, so flip for textures with v down) and a fade that
 * is 1 on screen and falls to 0 `GOD_RAYS.offscreen` screen heights past an edge. `aspect` is
 * width / height.
 */
export function sunOnScreen(
  clip: [number, number, number],
  aspect: number,
): { u: number; v: number; fade: number } {
  const [x, y, w] = clip;
  if (w <= 1e-6) return { u: 0.5, v: 0.5, fade: 0 };
  const u = (x / w) * 0.5 + 0.5;
  const v = (y / w) * 0.5 + 0.5;
  // How far outside the screen, in screen heights (u is in widths: × aspect).
  const ou = Math.max(0, -u, u - 1) * aspect;
  const ov = Math.max(0, -v, v - 1);
  const out = Math.sqrt(ou * ou + ov * ov);
  return { u, v, fade: 1 - smoothstep(0, GOD_RAYS.offscreen, out) };
}
