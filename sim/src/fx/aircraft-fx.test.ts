import { describe, expect, it } from 'vitest';

import { downwashRate, glowSize, propWashRate } from './aircraft-fx';

describe('snow blown up by aircraft', () => {
  const R = 5.35;
  it('raises a big cloud under a working rotor near the snow, none high up', () => {
    const low = downwashRate(R, 3, 1, 0.8, 'powder');
    expect(low).toBeGreaterThan(50);
    expect(downwashRate(R, 9, 1, 0.8, 'powder')).toBeLessThan(low / 3);
    expect(downwashRate(R, 2.6 * R, 1, 0.8, 'powder')).toBe(0);
    // Rotor stopped or spooling: nothing.
    expect(downwashRate(R, 3, 0.1, 0.8, 'powder')).toBe(0);
    // Powder gives most, groomed less, tarmac hardly any.
    expect(downwashRate(R, 3, 1, 0.8, 'groomed')).toBeLessThan(low);
    expect(downwashRate(R, 3, 1, 0.8, 'paved')).toBeLessThan(low / 3);
  });

  it('blows snow back from the prop on the snow with power, never off tarmac', () => {
    expect(propWashRate(0, 1, 1, 'groomed')).toBeGreaterThan(20);
    expect(propWashRate(0, 1, 0.1, 'groomed')).toBeLessThan(propWashRate(0, 1, 1, 'groomed'));
    expect(propWashRate(0, 1, 1, 'paved')).toBe(0);
    expect(propWashRate(10, 1, 1, 'powder')).toBe(0);
  });

  it('keeps a lamp glow a few pixels wide at any distance', () => {
    expect(glowSize(5, 'nav')).toBeCloseTo(1);
    // ~0.3° across far off: a dot, not nothing.
    expect(glowSize(4000, 'nav') / 4000).toBeGreaterThan(0.005);
    expect(glowSize(4000, 'landing')).toBeGreaterThan(glowSize(4000, 'nav'));
  });
});
