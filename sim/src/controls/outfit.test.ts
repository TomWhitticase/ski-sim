import { describe, expect, it } from 'vitest';

import {
  DEFAULT_OUTFIT,
  garmentColour,
  garmentsFor,
  jacketColour,
  loadOutfit,
  outfitsEqual,
  PALETTE,
  PLAYER_COLOUR,
  sanitizeOutfit,
  saveOutfit,
  stylesApply,
} from './outfit';

const store = () => {
  const data = new Map<string, string>();
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    data,
  };
};

describe('outfit', () => {
  it('defaults to the MakeHuman woman in the puffer, jacket in the player colour', () => {
    expect(DEFAULT_OUTFIT.body).toBe('female');
    expect(DEFAULT_OUTFIT.jacket).toBe('puffer');
    expect(DEFAULT_OUTFIT.jacketColour).toBe(PLAYER_COLOUR);
    // Every default colour is on the palette (so the menu shows it chosen).
    for (const c of [DEFAULT_OUTFIT.pantsColour, DEFAULT_OUTFIT.headColour, DEFAULT_OUTFIT.gloves])
      expect(PALETTE.some((p) => p.value === c)).toBe(true);
  });

  it('cleans anything into a valid outfit', () => {
    expect(sanitizeOutfit(null)).toEqual(DEFAULT_OUTFIT);
    expect(sanitizeOutfit('nope')).toEqual(DEFAULT_OUTFIT);
    const o = sanitizeOutfit({
      body: 'male',
      jacket: 'race',
      jacketColour: '#C92A2A',
      pants: 'tutu',
      pantsColour: 'red',
      head: 'beanie',
      headColour: '#12345',
      gloves: '#ffffff',
      extra: 1,
    });
    expect(o).toEqual({
      ...DEFAULT_OUTFIT,
      body: 'male',
      jacket: 'race',
      jacketColour: '#c92a2a',
      head: 'beanie',
      gloves: '#ffffff',
    });
    expect(Object.keys(o)).not.toContain('extra');
    // Only the jacket may follow the player colour.
    expect(sanitizeOutfit({ pantsColour: PLAYER_COLOUR }).pantsColour).toBe(
      DEFAULT_OUTFIT.pantsColour,
    );
  });

  it('saves and loads as ski-sim.outfit', () => {
    const s = store();
    expect(loadOutfit(s)).toEqual(DEFAULT_OUTFIT);
    saveOutfit(s, { ...DEFAULT_OUTFIT, body: 'classic', gloves: '#c92a2a' });
    expect([...s.data.keys()]).toEqual(['ski-sim.outfit']);
    expect(loadOutfit(s)).toEqual({ ...DEFAULT_OUTFIT, body: 'classic', gloves: '#c92a2a' });
    s.setItem('ski-sim.outfit', '{broken');
    expect(loadOutfit(s)).toEqual(DEFAULT_OUTFIT);
  });

  it('compares outfits field by field', () => {
    expect(outfitsEqual(DEFAULT_OUTFIT, { ...DEFAULT_OUTFIT })).toBe(true);
    expect(outfitsEqual(DEFAULT_OUTFIT, { ...DEFAULT_OUTFIT, head: 'beanie' })).toBe(false);
  });

  it('dyes the jacket the player colour unless the outfit picks one', () => {
    expect(jacketColour(DEFAULT_OUTFIT, '#ff0000')).toBe('#ff0000');
    expect(jacketColour(DEFAULT_OUTFIT, null)).toBeNull();
    expect(jacketColour({ ...DEFAULT_OUTFIT, jacketColour: '#1c7ed6' }, '#ff0000')).toBe('#1c7ed6');
  });

  it('shows a jacket and trousers, or the one-piece race suit, and the hat for a beanie', () => {
    expect(garmentsFor(DEFAULT_OUTFIT)).toEqual(['jacket-puffer', 'pants-puffer']);
    expect(garmentsFor({ ...DEFAULT_OUTFIT, jacket: 'shell', pants: 'shell' })).toEqual([
      'jacket-shell',
      'pants-shell',
    ]);
    expect(garmentsFor({ ...DEFAULT_OUTFIT, jacket: 'race', head: 'beanie' })).toEqual([
      'suit-race',
      'hat-beanie',
    ]);
  });

  it('tints each garment with its own colour', () => {
    const o = { ...DEFAULT_OUTFIT, pantsColour: '#111111', headColour: '#222222' };
    expect(garmentColour('jacket-shell', o, '#333333')).toBe('#333333');
    expect(garmentColour('suit-race', o, '#333333')).toBe('#333333');
    expect(garmentColour('pants-puffer', o, '#333333')).toBe('#111111');
    expect(garmentColour('hat-beanie', o, '#333333')).toBe('#222222');
  });

  it('greys out the styles that mean nothing for the choice', () => {
    expect(stylesApply(DEFAULT_OUTFIT)).toEqual({ jacket: true, pants: true });
    expect(stylesApply({ ...DEFAULT_OUTFIT, jacket: 'race' })).toEqual({
      jacket: true,
      pants: false,
    });
    expect(stylesApply({ ...DEFAULT_OUTFIT, body: 'classic' })).toEqual({
      jacket: false,
      pants: false,
    });
  });
});
