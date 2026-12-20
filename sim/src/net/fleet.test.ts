import { describe, expect, it } from 'vitest';

import {
  canRefill,
  chooseSeat,
  type FleetReport,
  mergeFleet,
  readEvent,
  readFleet,
  readReport,
} from './fleet';

const pose = [10, 2000, -30, 0, 0, 0, 1];

describe('the shared fleet', () => {
  it("merges everyone's reports: spots held, and loose aircraft by owner", () => {
    const reports = new Map<number, FleetReport>([
      [2, { held: [4], loose: [{ type: 'h125', status: 'parked', pose }] }],
      [0, { held: [1, 4], loose: [] }],
    ]);
    const fleet = mergeFleet(reports);
    // Spot 4 taken by both (a race): the lower number has it.
    expect(fleet.held).toEqual([
      [1, 0],
      [4, 0],
    ]);
    expect(fleet.loose).toEqual([{ owner: 2, type: 'h125', status: 'parked', pose }]);
  });

  it('reads reports, fleets and events off the wire, dropping anything malformed', () => {
    expect(readReport(null)).toBeNull();
    expect(readReport({ held: [1, -2, 'x', 3.5], loose: [] })).toEqual({ held: [1], loose: [] });
    const r = readReport({
      held: [],
      loose: [
        { type: 'pc6', status: 'wrecked', pose },
        { type: 'pc6', status: 'flying', pose },
        { type: 'pc6', status: 'parked', pose: [1, 2] },
      ],
    });
    expect(r!.loose).toHaveLength(1);
    const f = readFleet({
      held: [[1, 0], [2]],
      loose: [{ owner: 3, type: 'pc6', status: 'parked', pose }],
    });
    expect(f.held).toEqual([[1, 0]]);
    expect(f.loose[0]!.owner).toBe(3);
    expect(readFleet('nonsense')).toEqual({ held: [], loose: [] });
    expect(readEvent({ kind: 'refill', spot: 3 })).toEqual({ kind: 'refill', spot: 3 });
    expect(readEvent({ kind: 'claim', owner: 1, type: 'h125', by: 2 })).not.toBeNull();
    expect(readEvent({ kind: 'claim', owner: 1, by: 2 })).toBeNull();
  });
});

describe('passenger seats', () => {
  it('fills from beside the pilot, and is full at three passengers', () => {
    expect(chooseSeat([])).toBe(0);
    expect(chooseSeat([{ seat: 0, wins: true }])).toBe(1);
    expect(
      chooseSeat([
        { seat: 0, wins: true },
        { seat: 1, wins: true },
        { seat: 2, wins: true },
      ]),
    ).toBeNull();
  });

  it('two picking one seat: the lower player number keeps it, the other moves along', () => {
    // I'm in seat 0; someone with a lower number took it too.
    expect(chooseSeat([{ seat: 0, wins: true }], 0)).toBe(1);
    // A later player took my seat: I keep it (they move).
    expect(chooseSeat([{ seat: 0, wins: false }], 0)).toBe(0);
    // Full of later players: I still have a seat.
    expect(
      chooseSeat([
        { seat: 0, wins: false },
        { seat: 1, wins: false },
        { seat: 2, wins: false },
      ]),
    ).toBe(0);
  });
});

describe('bringing out a new aircraft', () => {
  const spot = { east: 100, north: 200 };
  it('only at an empty spot with nothing standing on it', () => {
    expect(canRefill(spot, false, [])).toBe(false);
    expect(canRefill(spot, true, [])).toBe(true);
    // Somebody's aircraft parked on it (world z = -north).
    expect(canRefill(spot, true, [{ x: 104, z: -203 }])).toBe(false);
    expect(canRefill(spot, true, [{ x: 140, z: -200 }])).toBe(true);
  });
});
