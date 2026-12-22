/**
 * Dev-only prototype switches for the player look-and-motion report (issue #23):
 * `?player=body,stance,angulation,absorb,plant,cam` (or `all`). Always empty in production builds
 * and outside a browser, so nothing changes unless a dev build is opened with the flag.
 *
 * - `body`: smoother, better-proportioned figure (lathed torso with a waist, tapered limbs
 *   whose ends match their joints, jacket-coloured shoulders, pants over the boot cuffs).
 * - `stance`: an athletic stance: ankles, knees and hips always a little flexed with the hips
 *   over the boots (not sitting back on straight legs), hands up and forward in the ready
 *   position, elbows down instead of winged back.
 * - `angulation`: hips inside the turn and the upper body more upright (angulation instead
 *   of leaning like a post), counter-rotation toward the fall line, knees driven into the
 *   hill, and the head kept level and looking into the turn.
 * - `absorb`: the legs soak up compressions, crests and landings (a spring on the load
 *   the snow puts through the skis).
 * - `plant`: a pole plant on the new inside pole at each turn transition.
 * - `cam`: the chase camera follows on a spring (lags acceleration, leans into turns)
 *   instead of being bolted to the skier.
 */
export type PlayerFlag = 'body' | 'stance' | 'angulation' | 'absorb' | 'plant' | 'cam';
const ALL: PlayerFlag[] = ['body', 'stance', 'angulation', 'absorb', 'plant', 'cam'];

function parse(): ReadonlySet<string> {
  if (!import.meta.env.DEV || typeof location === 'undefined') return new Set();
  const value = new URLSearchParams(location.search).get('player');
  if (!value) return new Set();
  const flags = new Set(value.split(','));
  if (flags.has('all')) for (const f of ALL) flags.add(f);
  return flags;
}

export const playerFlags = parse();
export const playerFlag = (flag: PlayerFlag): boolean => playerFlags.has(flag);
