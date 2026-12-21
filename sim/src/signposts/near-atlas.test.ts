import { describe, expect, it } from 'vitest';

import { NEAR, planNear, type Slot, SlotAllocator, unitsFor } from './near-atlas';

describe('unitsFor', () => {
  it('rounds each face up to whole units', () => {
    expect(unitsFor([176])).toBe(2);
    expect(unitsFor([176, 176, 176])).toBe(6);
    expect(unitsFor([256])).toBe(2);
    expect(unitsFor([150 + 150 * 3 + 20])).toBe(5);
  });
});

describe('SlotAllocator', () => {
  it('packs runs first-fit down each column, then the next', () => {
    const a = new SlotAllocator(2, 4);
    expect(a.alloc(3)).toEqual({ col: 0, row: 0, units: 3 });
    expect(a.alloc(2)).toEqual({ col: 1, row: 0, units: 2 });
    expect(a.alloc(1)).toEqual({ col: 0, row: 3, units: 1 });
    expect(a.alloc(3)).toBeNull();
  });

  it('reuses freed space and refuses what can never fit', () => {
    const a = new SlotAllocator(1, 4);
    const s = a.alloc(4)!;
    expect(a.alloc(1)).toBeNull();
    a.free(s);
    expect(a.alloc(4)).toEqual({ col: 0, row: 0, units: 4 });
    expect(a.alloc(5)).toBeNull();
    expect(a.alloc(0)).toBeNull();
  });
});

describe('planNear', () => {
  const site = (id: number, distance: number, units = 2) => ({ id, distance, units });

  it('brings in sites within range, nearest first, and lets them go beyond the leave radius', () => {
    const resident = new Map<number, Slot>();
    const alloc = new SlotAllocator();
    expect(planNear([site(1, 30), site(2, 10), site(3, 200)], resident, alloc)).toEqual({
      removed: [],
      added: [2, 1],
    });
    // Between enter and leave: kept (no flicker at the edge).
    expect(planNear([site(1, NEAR.enter + 5), site(2, 10)], resident, alloc).removed).toEqual([]);
    expect(planNear([site(1, NEAR.leave + 1), site(2, 10)], resident, alloc)).toEqual({
      removed: [1],
      added: [],
    });
    expect([...resident.keys()]).toEqual([2]);
  });

  it('evicts residents further away than a newcomer when the atlas is full', () => {
    const resident = new Map<number, Slot>();
    const alloc = new SlotAllocator(1, 4);
    planNear([site(1, 20), site(2, 40)], resident, alloc);
    expect([...resident.keys()].sort()).toEqual([1, 2]);
    const plan = planNear([site(1, 20), site(2, 40), site(3, 5)], resident, alloc);
    expect(plan).toEqual({ removed: [2], added: [3] });
    // The evicted one doesn't push back in: everything resident is nearer.
    expect(planNear([site(1, 20), site(2, 40), site(3, 5)], resident, alloc)).toEqual({
      removed: [],
      added: [],
    });
  });

  it('skips a site too big for a column', () => {
    const resident = new Map<number, Slot>();
    const alloc = new SlotAllocator(1, 4);
    expect(planNear([site(1, 5, 5), site(2, 8)], resident, alloc).added).toEqual([2]);
  });
});
