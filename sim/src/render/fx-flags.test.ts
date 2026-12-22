import { describe, expect, it } from 'vitest';

import { parseFx } from './fx-flags';

describe('parseFx', () => {
  it('splits flags from numeric tunables', () => {
    const fx = parseFx('?resort=x&fx=aerial,ibl, bloom ,exp=0.8,bloom=0.2');
    expect([...fx.flags]).toEqual(['aerial', 'ibl', 'bloom']);
    expect(fx.values.get('exp')).toBe(0.8);
    expect(fx.values.get('bloom')).toBe(0.2);
  });

  it('is empty without the parameter and ignores bad numbers', () => {
    expect(parseFx('?resort=x').flags.size).toBe(0);
    expect(parseFx('?fx=exp=abc').values.size).toBe(0);
  });
});
