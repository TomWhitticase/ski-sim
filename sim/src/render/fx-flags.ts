/**
 * Dev-only look prototypes (GitHub issue #19, the visual-style report): `?fx=` takes a comma
 * list of flags and `name=value` tunables, e.g. `?fx=neutral,ibl,aerial,bloom,exp=0.9`.
 * Nothing here runs in a production build (`import.meta.env.DEV`), and with no `?fx=` the
 * sim renders exactly as before. `render/fx.ts` holds the post-processing and lighting side;
 * materials that have a prototype read `FX` when they're built.
 *
 * Flags: `aces` / `agx` / `neutral` (tone mapping), `ibl` (sky image-based light instead of the
 * hemisphere light), `aerial` (height-and-wavelength aerial perspective fog), `ao` (GTAO),
 * `bloom`, `grade` (colour grade), `vignette`, `grain`, `smaa` / `fxaa`, `snow` (cleaner snow
 * albedo and cool shade), `trees` (richer needle colour and per-tree variation).
 */
export interface FxConfig {
  flags: Set<string>;
  /** Numeric tunables (`exp`, `bloom`, `aerial`, ...). */
  values: Map<string, number>;
}

export function parseFx(search: string): FxConfig {
  const flags = new Set<string>();
  const values = new Map<string, number>();
  const raw = new URLSearchParams(search).get('fx') ?? '';
  for (const token of raw.split(',')) {
    const t = token.trim();
    if (!t) continue;
    const eq = t.indexOf('=');
    if (eq < 0) flags.add(t);
    else {
      const v = Number(t.slice(eq + 1));
      if (Number.isFinite(v)) values.set(t.slice(0, eq), v);
    }
  }
  return { flags, values };
}

/** The live prototype flags: always empty outside dev builds. */
export const FX: FxConfig = parseFx(
  import.meta.env.DEV && typeof location !== 'undefined' ? location.search : '',
);

export const fxOn = (flag: string): boolean => FX.flags.has(flag);
export const fxValue = (name: string, fallback: number): number => FX.values.get(name) ?? fallback;
/** Any prototype at all (then main.ts renders through `render/fx.ts`). */
export const fxActive = (): boolean => FX.flags.size > 0 || FX.values.size > 0;
