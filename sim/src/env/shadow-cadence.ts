/**
 * When to re-render the far shadow cascades. The nearest cascade (the first ~5 km of the
 * view) is drawn every frame: it holds everything that moves (lifts, aircraft, you). The
 * further ones cover tens of kilometres at 18–55 m a texel, where only terrain and
 * buildings cast (`FAR_SHADOW_LAYER`), and none of that moves, so their maps stay right
 * until the view has moved or turned enough that the area they cover has shifted, the
 * field of view changes, the sun moves, or a while has passed (terrain LOD changes).
 * Re-rendering all three every frame was most of the GPU's frame. Pure, so unit-tested.
 */

/** Object layer of the shadow casters drawn into the far cascades (terrain, buildings). */
export const FAR_SHADOW_LAYER = 1;

export const SHADOW_CADENCE = {
  /** Camera travel (m) after which a cascade is re-rendered, by cascade (0: every frame). */
  move: [0, 40, 120],
  /** View turn (degrees) after which the far cascades are re-rendered. */
  turn: 0.5,
  /** Field of view change (degrees) that re-renders them. */
  fov: 0.2,
  /** Sun movement (radians of its direction) that re-renders them. */
  sun: 0.0005,
  /**
   * They're re-rendered at least this often (frames), staggered so it's never both at once:
   * a safety net for casters that change without the view moving (terrain chunks
   * loading). A redraw costs a frame or two of GPU time, so not often: at 90 frames it
   * was a dropped frame every 1.5 s standing still.
   */
  maxFrames: 600,
};

/** The view a cascade's map was last rendered for. */
export interface CascadeStamp {
  x: number;
  y: number;
  z: number;
  /** Camera orientation quaternion. */
  qx: number;
  qy: number;
  qz: number;
  qw: number;
  fov: number;
  aspect: number;
  /** Sun direction (unit vector). */
  sx: number;
  sy: number;
  sz: number;
  frame: number;
}

export interface ShadowView {
  position: { x: number; y: number; z: number };
  quaternion: { x: number; y: number; z: number; w: number };
  fov: number;
  aspect: number;
  sun: { x: number; y: number; z: number };
  frame: number;
}

export function stampOf(v: ShadowView): CascadeStamp {
  const { position: p, quaternion: q, sun: s } = v;
  return {
    x: p.x,
    y: p.y,
    z: p.z,
    qx: q.x,
    qy: q.y,
    qz: q.z,
    qw: q.w,
    fov: v.fov,
    aspect: v.aspect,
    sx: s.x,
    sy: s.y,
    sz: s.z,
    frame: v.frame,
  };
}

/** Whether cascade `index`'s map, last rendered for `stamp`, needs rendering for `view`. */
export function cascadeStale(
  index: number,
  stamp: CascadeStamp | null,
  view: ShadowView,
  cadence = SHADOW_CADENCE,
): boolean {
  const move = cadence.move[index] ?? 0;
  if (!stamp || move <= 0) return true;
  const { position: p, quaternion: q, sun: s } = view;
  const dx = p.x - stamp.x;
  const dy = p.y - stamp.y;
  const dz = p.z - stamp.z;
  if (dx * dx + dy * dy + dz * dz > move * move) return true;
  // The angle between two orientations: 2 acos |q1 · q2|.
  const dot = Math.abs(q.x * stamp.qx + q.y * stamp.qy + q.z * stamp.qz + q.w * stamp.qw);
  if (dot < Math.cos(((cadence.turn * Math.PI) / 180) * 0.5)) return true;
  if (Math.abs(view.fov - stamp.fov) > cadence.fov) return true;
  if (Math.abs(view.aspect - stamp.aspect) > 1e-3) return true;
  const sdx = s.x - stamp.sx;
  const sdy = s.y - stamp.sy;
  const sdz = s.z - stamp.sz;
  if (sdx * sdx + sdy * sdy + sdz * sdz > cadence.sun * cadence.sun) return true;
  // Staggered by cascade, so two periodic refreshes never land on one frame.
  return view.frame - stamp.frame >= cadence.maxFrames + index * 37;
}
