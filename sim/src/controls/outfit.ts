/**
 * What your skier wears (Options → Wardrobe): the body (a MakeHuman woman or man, or the
 * classic code-built skier), the jacket and trousers, the headwear and every colour. Pure:
 * validation, storage and what each choice shows. Saved as `ski-sim.outfit`, and sent to the
 * party with your name (`net/session.ts`), so others see it.
 */

export type BodyKind = 'female' | 'male' | 'classic';
export type JacketStyle = 'puffer' | 'shell' | 'hoodie' | 'race';
export type PantsStyle = 'puffer' | 'shell';
export type Headwear = 'helmet' | 'beanie';

/** A colour from the palette (`#rrggbb`), or the jacket's 'player' (your party colour). */
export type Outfit = {
  body: BodyKind;
  jacket: JacketStyle;
  jacketColour: string;
  pants: PantsStyle;
  pantsColour: string;
  head: Headwear;
  headColour: string;
  gloves: string;
};

/** The jacket takes your player colour (teal outside a party). */
export const PLAYER_COLOUR = 'player';

/** The colours on offer, named for the menu (sRGB). */
export const PALETTE: readonly { value: string; label: string }[] = [
  { value: '#c92a2a', label: 'Red' },
  { value: '#e8590c', label: 'Orange' },
  { value: '#f2b705', label: 'Yellow' },
  { value: '#5c940d', label: 'Lime' },
  { value: '#2b8a3e', label: 'Green' },
  { value: '#0b7285', label: 'Teal' },
  { value: '#1c7ed6', label: 'Blue' },
  { value: '#1f2f5c', label: 'Navy' },
  { value: '#6741d9', label: 'Purple' },
  { value: '#d6336c', label: 'Pink' },
  { value: '#f1f3f5', label: 'White' },
  { value: '#868e96', label: 'Grey' },
  { value: '#353a40', label: 'Charcoal' },
  { value: '#23272c', label: 'Black' },
];

export const BODIES: readonly { value: BodyKind; label: string }[] = [
  { value: 'female', label: 'Woman' },
  { value: 'male', label: 'Man' },
  { value: 'classic', label: 'Classic' },
];
export const JACKETS: readonly { value: JacketStyle; label: string }[] = [
  { value: 'puffer', label: 'Puffer' },
  { value: 'shell', label: 'Shell' },
  { value: 'hoodie', label: 'Hoodie' },
  { value: 'race', label: 'Race suit' },
];
export const PANTS: readonly { value: PantsStyle; label: string }[] = [
  { value: 'puffer', label: 'Padded' },
  { value: 'shell', label: 'Shell' },
];
export const HEADWEAR: readonly { value: Headwear; label: string }[] = [
  { value: 'helmet', label: 'Helmet' },
  { value: 'beanie', label: 'Beanie' },
];

export const DEFAULT_OUTFIT: Readonly<Outfit> = {
  body: 'female',
  jacket: 'puffer',
  jacketColour: PLAYER_COLOUR,
  pants: 'puffer',
  pantsColour: '#23272c',
  head: 'helmet',
  headColour: '#23272c',
  gloves: '#353a40',
};

const HEX = /^#[0-9a-f]{6}$/;
const pick = <T extends string>(list: readonly { value: T }[], v: unknown, d: T): T =>
  list.some((o) => o.value === v) ? (v as T) : d;
const colour = (v: unknown, d: string, player = false): string => {
  if (player && v === PLAYER_COLOUR) return v;
  return typeof v === 'string' && HEX.test(v.toLowerCase()) ? v.toLowerCase() : d;
};

/** Anything (saved JSON, a party message) as a valid outfit; unknown fields fall back. */
export function sanitizeOutfit(raw: unknown): Outfit {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const d = DEFAULT_OUTFIT;
  return {
    body: pick(BODIES, r.body, d.body),
    jacket: pick(JACKETS, r.jacket, d.jacket),
    jacketColour: colour(r.jacketColour, d.jacketColour, true),
    pants: pick(PANTS, r.pants, d.pants),
    pantsColour: colour(r.pantsColour, d.pantsColour),
    head: pick(HEADWEAR, r.head, d.head),
    headColour: colour(r.headColour, d.headColour),
    gloves: colour(r.gloves, d.gloves),
  };
}

export function outfitsEqual(a: Outfit, b: Outfit): boolean {
  return (Object.keys(DEFAULT_OUTFIT) as (keyof Outfit)[]).every((k) => a[k] === b[k]);
}

const KEY = 'ski-sim.outfit';

export function loadOutfit(storage: Pick<Storage, 'getItem'>): Outfit {
  try {
    return sanitizeOutfit(JSON.parse(storage.getItem(KEY) ?? 'null'));
  } catch {
    return { ...DEFAULT_OUTFIT };
  }
}

export function saveOutfit(storage: Pick<Storage, 'setItem'>, outfit: Outfit): void {
  storage.setItem(KEY, JSON.stringify(outfit));
}

/** The jacket's colour: the outfit's, or `player` (null: the default teal) for 'player'. */
export function jacketColour(outfit: Outfit, player: string | null): string | null {
  return outfit.jacketColour === PLAYER_COLOUR ? player : outfit.jacketColour;
}

/**
 * The garment meshes an outfit shows on a MakeHuman body (the names in its GLB). A race suit
 * is one piece, so it has no trousers; a beanie is the knitted hat (a helmet is ours).
 */
export function garmentsFor(outfit: Outfit): string[] {
  const shown =
    outfit.jacket === 'race' ? ['suit-race'] : [`jacket-${outfit.jacket}`, `pants-${outfit.pants}`];
  if (outfit.head === 'beanie') shown.push('hat-beanie');
  return shown;
}

/** Every garment mesh a MakeHuman skier's GLB holds. */
export const GARMENTS = [
  'jacket-puffer',
  'jacket-shell',
  'jacket-hoodie',
  'suit-race',
  'pants-puffer',
  'pants-shell',
  'hat-beanie',
] as const;

/** Which colour tints which garment. */
export function garmentColour(name: string, outfit: Outfit, jacket: string): string {
  if (name.startsWith('pants')) return outfit.pantsColour;
  if (name.startsWith('hat')) return outfit.headColour;
  return jacket;
}

/** The trousers row means nothing in a race suit; the classic skier has one cut of each. */
export function stylesApply(outfit: Outfit): { jacket: boolean; pants: boolean } {
  const human = outfit.body !== 'classic';
  return { jacket: human, pants: human && outfit.jacket !== 'race' };
}
