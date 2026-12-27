/**
 * Which shadow cascades to re-render this frame, and how each is shaped. The nearest
 * cascade (the first `near` metres of the view, 600 m on a desktop) is drawn every frame:
 * it holds everything that moves (lifts, aircraft, you). The ones beyond take only what
 * never moves: the next one (to ~5 km) terrain, buildings, lift stations and towers
 * (`STATIC_SHADOW_LAYER`), the far ones (to 30 km, 18–55 m a texel) terrain and buildings
 * (`FAR_SHADOW_LAYER`). Their maps stay right until the slice of the view they light leaves
 * the area the map was drawn for (`mapCovers`), the sun moves, or a while has passed
 * (terrain LOD changes). Re-rendering every cascade every frame was most of the GPU's
 * frame. Pure, so unit-tested.
 */

/** Object layer of the shadow casters drawn into every cascade (terrain, buildings). */
export const FAR_SHADOW_LAYER = 1;
/** Object layer of static casters drawn into the cascade after the nearest (lift stations, towers). */
export const STATIC_SHADOW_LAYER = 2;

export const SHADOW_CADENCE = {
  /** Sun movement (radians of its direction) that re-renders the cached cascades. */
  sun: 0.0005,
  /**
   * They're re-rendered at least this often (frames), staggered so it's never two at once:
   * a safety net for casters that change without the view moving (terrain chunks
   * loading). A redraw costs a frame or two of GPU time, so not often: at 90 frames it
   * was a dropped frame every 1.5 s standing still.
   */
  maxFrames: 600,
  /** Kept clear inside a map's edges (m): the PCF taps, the normal bias, a frame's motion. */
  pad: 30,
  /** How far the slice may move toward the sun (m) before casters beyond the map's margin count. */
  sunward: 500,
};

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

/**
 * The light's frame as CSM builds it (`Matrix4.lookAt` from the sun toward its target, world
 * up): x and y across the light, z toward the sun. `toSun` is a unit vector.
 */
export function lightBasis(toSun: Vec3): { x: Vec3; y: Vec3; z: Vec3 } {
  const z = { ...toSun };
  // up × z, normalised (world up is +y); a sun straight overhead falls back to +x.
  let x = { x: z.z, y: 0, z: -z.x };
  const len = Math.sqrt(x.x * x.x + x.z * x.z);
  x = len > 1e-6 ? { x: x.x / len, y: 0, z: x.z / len } : { x: 1, y: 0, z: 0 };
  const y = { x: z.y * x.z - z.z * x.y, y: z.z * x.x - z.x * x.z, z: z.x * x.y - z.y * x.x };
  return { x, y, z };
}

/** An axis-aligned box in the light's frame. */
export interface LightBox {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
}

/** The light-frame bounds of a slice of the view, from its eight world-space corners. */
export function sliceBox(corners: readonly Vec3[], basis: ReturnType<typeof lightBasis>): LightBox {
  const box = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity };
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const p of corners) {
    const x = p.x * basis.x.x + p.y * basis.x.y + p.z * basis.x.z;
    const y = p.x * basis.y.x + p.y * basis.y.y + p.z * basis.y.z;
    const z = p.x * basis.z.x + p.y * basis.z.y + p.z * basis.z.z;
    box.minX = Math.min(box.minX, x);
    box.maxX = Math.max(box.maxX, x);
    box.minY = Math.min(box.minY, y);
    box.maxY = Math.max(box.maxY, y);
    minZ = Math.min(minZ, z);
    maxZ = Math.max(maxZ, z);
  }
  return { ...box, minZ, maxZ };
}

/** What a cascade's map was drawn for, in the light's frame. */
export interface CascadeMap {
  /** Centre across the light (CSM snaps it to whole texels) and half the map's width (m). */
  cx: number;
  cy: number;
  half: number;
  /** The shadow camera's place along the light (toward the sun) and its depth (m). */
  top: number;
  /** The top (sunward end) of the slice it was drawn for. */
  sliceTop: number;
  depth: number;
  /** The sun direction it was drawn for. */
  sun: Vec3;
  frame: number;
}

/**
 * The map CSM draws for a slice: centred on it (snapped to texels), `width` across (a
 * square, the slice's diagonal), its camera `margin` toward the sun from the slice.
 */
export function mapFor(
  box: LightBox,
  width: number,
  mapSize: number,
  margin: number,
  depth: number,
  sun: Vec3,
  frame: number,
): CascadeMap {
  const texel = width / mapSize;
  return {
    cx: Math.floor((box.minX + box.maxX) / 2 / texel) * texel,
    cy: Math.floor((box.minY + box.maxY) / 2 / texel) * texel,
    half: width / 2,
    top: box.maxZ + margin,
    sliceTop: box.maxZ,
    depth,
    sun: { ...sun },
    frame,
  };
}

/**
 * Whether a map still holds everything that shades a slice: the slice lies inside it across
 * the light (`pad` in from its edges) and within its depth, and hasn't moved more than
 * `sunward` toward the sun (casters up to the light margin beyond the slice are in it).
 */
export function mapCovers(map: CascadeMap, box: LightBox, cadence = SHADOW_CADENCE): boolean {
  const edge = map.half - cadence.pad;
  return (
    box.minX >= map.cx - edge &&
    box.maxX <= map.cx + edge &&
    box.minY >= map.cy - edge &&
    box.maxY <= map.cy + edge &&
    box.maxZ <= map.sliceTop + cadence.sunward &&
    box.minZ >= map.top - map.depth + cadence.pad
  );
}

/** Whether cached cascade `index`'s map needs rendering for this frame's slice and sun. */
export function cascadeStale(
  index: number,
  map: CascadeMap | null,
  box: LightBox,
  sun: Vec3,
  frame: number,
  cadence = SHADOW_CADENCE,
): boolean {
  if (index === 0 || !map) return true;
  const dx = sun.x - map.sun.x;
  const dy = sun.y - map.sun.y;
  const dz = sun.z - map.sun.z;
  if (dx * dx + dy * dy + dz * dz > cadence.sun * cadence.sun) return true;
  if (!mapCovers(map, box, cadence)) return true;
  // Staggered by cascade, so two periodic refreshes never land on one frame.
  return frame - map.frame >= cadence.maxFrames + index * 37;
}

/**
 * The cascades' far ends as fractions of `far` (CSM's breaks). With a `nearCascade` (m) the
 * first ends there and the rest split the whole range as CSM's practical scheme splits it
 * for one cascade fewer (so they're where they were before there was a near one); without,
 * the practical split itself.
 */
export function cascadeSplits(
  cascades: number,
  near: number,
  far: number,
  nearCascade = 0,
): number[] {
  const practical = (n: number) => {
    const out: number[] = [];
    for (let i = 1; i < n; i++) {
      const uniform = (near + ((far - near) * i) / n) / far;
      const log = (near * (far / near) ** (i / n)) / far;
      out.push(uniform + (log - uniform) * 0.5);
    }
    out.push(1);
    return out;
  };
  if (nearCascade <= 0 || cascades < 2 || nearCascade >= far) return practical(cascades);
  const rest = practical(cascades - 1);
  if (rest[0]! * far < nearCascade * 1.5) return practical(cascades);
  return [nearCascade / far, ...rest];
}

/**
 * How deep a cascade's shadow camera needs to be: CSM puts it `margin` in front of the slice
 * of the view it lights (toward the sun, for ridges outside the view), and the slice is
 * `box` deep along the light. Casters further from the sun than the slice can't shade
 * anything in it, but with one depth for every cascade (80 km) each drew every terrain chunk
 * in a strip tens of kilometres beyond it.
 */
export function cascadeDepth(box: LightBox, margin: number, slack = 200): number {
  return margin + (box.maxZ - box.minZ) + slack;
}

/**
 * The depth bias for a shadow camera `near`–`far` deep that offsets as far in metres as
 * `bias` does over `refNear`–`refFar` (an orthographic bias is a fraction of the depth range).
 */
export function scaledBias(
  bias: number,
  refNear: number,
  refFar: number,
  near: number,
  far: number,
) {
  return (bias * (refFar - refNear)) / (far - near);
}
