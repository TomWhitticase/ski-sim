/**
 * Close-up sign text: which signs get a full-resolution copy of their faces, and where in the
 * near atlas it goes. Pure (no DOM), unit-tested in `near-atlas.test.ts`.
 *
 * The whole resort's signs share one canvas atlas, which has to stay under 8192 px a side, so
 * a big area's signs are drawn shrunk (the 3 Vallées' at ~15%): fine from 20 m, a blur up
 * close. The signs you can actually read, the few within `NEAR.enter` m, are redrawn at full
 * resolution into a small second atlas, a column of fixed-height units per site.
 */

/** Near atlas: columns of `columnPx` px, each `units` units of `unitPx` px tall. */
export const NEAR = {
  columns: 2,
  columnPx: 1024,
  units: 16,
  unitPx: 128,
  /** A site comes in within this many metres of the camera, and goes beyond `leave`. */
  enter: 45,
  leave: 60,
};

/** Units a site's faces take, stacked: each face rounded up to whole units. */
export function unitsFor(heights: readonly number[], unitPx = NEAR.unitPx): number {
  return heights.reduce((n, h) => n + Math.ceil(h / unitPx), 0);
}

export interface Slot {
  col: number;
  row: number;
  units: number;
}

/** First-fit allocator of contiguous units within a column. */
export class SlotAllocator {
  private readonly used: boolean[][];

  constructor(
    readonly columns = NEAR.columns,
    readonly units = NEAR.units,
  ) {
    this.used = Array.from({ length: columns }, () => new Array<boolean>(units).fill(false));
  }

  alloc(units: number): Slot | null {
    if (units < 1 || units > this.units) return null;
    for (let col = 0; col < this.columns; col++) {
      const column = this.used[col]!;
      let run = 0;
      for (let row = 0; row < this.units; row++) {
        run = column[row] ? 0 : run + 1;
        if (run === units) {
          const start = row - units + 1;
          for (let r = start; r <= row; r++) column[r] = true;
          return { col, row: start, units };
        }
      }
    }
    return null;
  }

  free(slot: Slot): void {
    const column = this.used[slot.col]!;
    for (let r = slot.row; r < slot.row + slot.units; r++) column[r] = false;
  }
}

/**
 * Which sites to drop from the near atlas and which to add, nearest first. Residents beyond
 * `leave` go; candidates within `enter` come in while there's room, evicting residents
 * further away than them when there isn't. `resident` is updated in place (site → slot).
 */
export function planNear(
  sites: readonly { id: number; distance: number; units: number }[],
  resident: Map<number, Slot>,
  allocator: SlotAllocator,
  enter = NEAR.enter,
  leave = NEAR.leave,
): { removed: number[]; added: number[] } {
  const removed: number[] = [];
  const added: number[] = [];
  const distance = new Map(sites.map((s) => [s.id, s.distance]));
  const drop = (id: number) => {
    allocator.free(resident.get(id)!);
    resident.delete(id);
    removed.push(id);
  };
  for (const id of [...resident.keys()]) {
    if ((distance.get(id) ?? Infinity) > leave) drop(id);
  }
  const candidates = sites
    .filter((s) => s.distance <= enter && !resident.has(s.id) && s.units <= allocator.units)
    .sort((a, b) => a.distance - b.distance);
  for (const site of candidates) {
    let slot = allocator.alloc(site.units);
    while (!slot) {
      // Make room by dropping the furthest resident, if it's further than this one.
      let furthest = -1;
      let far = site.distance;
      for (const id of resident.keys()) {
        const d = distance.get(id) ?? Infinity;
        if (d > far) {
          far = d;
          furthest = id;
        }
      }
      if (furthest < 0) break;
      drop(furthest);
      slot = allocator.alloc(site.units);
    }
    if (!slot) continue;
    resident.set(site.id, slot);
    added.push(site.id);
  }
  return { removed, added };
}
