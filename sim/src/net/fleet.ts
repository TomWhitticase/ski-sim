// The aircraft a party shares: which airfield spots stand empty (whose aircraft is out),
// and the aircraft players have left about the world (parked, running on empty, or
// wrecked), so everyone sees the same ones. Each player reports their own; the host
// merges the reports and sends the result to everyone (`fleet` control message).
// Pure, for the tests.

/** An aircraft left somewhere, not being flown (a flown one is its pilot's avatar). */
export type LooseAircraft = {
  /** Player number of whoever has it. */
  owner: number;
  /** Aircraft type id ('pc6', 'h125'). */
  type: string;
  /** Parked (cold), running on empty (bailed out of in the air), or a wreck. */
  status: 'parked' | 'running' | 'wrecked';
  /** World x, y, z and quaternion x, y, z, w. */
  pose: number[];
};

/** One player's own: the spots whose aircraft they took, and their loose aircraft. */
export type FleetReport = {
  held: number[];
  loose: Omit<LooseAircraft, 'owner'>[];
};

/** The party's: spot → player whose aircraft came from it, and every loose aircraft. */
export type SharedFleet = {
  held: [number, number][];
  loose: LooseAircraft[];
};

/**
 * Things that happen to someone else's aircraft: an empty spot gets a new one (`refill`:
 * whoever took the old one keeps it, but the spot is no longer theirs), or a player climbs
 * into someone's loose aircraft as its pilot (`claim`: it's theirs now).
 */
export type FleetEvent =
  { kind: 'refill'; spot: number } | { kind: 'claim'; owner: number; type: string; by: number };

export const EMPTY_FLEET: SharedFleet = { held: [], loose: [] };

/** Everyone's reports as one fleet (a spot two players took goes to the lower number). */
export function mergeFleet(reports: Map<number, FleetReport>): SharedFleet {
  const held = new Map<number, number>();
  const loose: LooseAircraft[] = [];
  const players = [...reports.keys()].sort((a, b) => a - b);
  for (const player of players) {
    const r = reports.get(player)!;
    for (const spot of r.held) if (!held.has(spot)) held.set(spot, player);
    for (const a of r.loose) loose.push({ owner: player, ...a });
  }
  return { held: [...held].sort((a, b) => a[0] - b[0]), loose };
}

const STATUSES = ['parked', 'running', 'wrecked'] as const;
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const isPose = (v: unknown): v is number[] =>
  Array.isArray(v) && v.length === 7 && v.every((x) => typeof x === 'number' && Number.isFinite(x));

/** A report from the wire, or null if it isn't one. */
export function readReport(v: unknown): FleetReport | null {
  if (!v || typeof v !== 'object') return null;
  const r = v as Record<string, unknown>;
  if (!Array.isArray(r.held) || !Array.isArray(r.loose)) return null;
  const held = r.held.filter(isInt).slice(0, 64);
  const loose: FleetReport['loose'] = [];
  for (const a of r.loose.slice(0, 8)) {
    if (!a || typeof a !== 'object') continue;
    const { type, status, pose } = a as Record<string, unknown>;
    if (typeof type !== 'string' || !STATUSES.includes(status as never) || !isPose(pose)) continue;
    loose.push({ type: type.slice(0, 16), status: status as LooseAircraft['status'], pose });
  }
  return { held, loose };
}

/** The party's fleet from the wire (anything malformed dropped). */
export function readFleet(v: unknown): SharedFleet {
  if (!v || typeof v !== 'object') return EMPTY_FLEET;
  const f = v as Record<string, unknown>;
  const held = Array.isArray(f.held)
    ? f.held.filter(
        (h): h is [number, number] =>
          Array.isArray(h) && h.length === 2 && isInt(h[0]) && isInt(h[1]),
      )
    : [];
  const loose: LooseAircraft[] = [];
  if (Array.isArray(f.loose)) {
    for (const a of f.loose) {
      const one = readReport({ held: [], loose: [a] })?.loose[0];
      const owner = (a as { owner?: unknown } | null)?.owner;
      if (one && isInt(owner)) loose.push({ owner, ...one });
    }
  }
  return { held, loose };
}

/** A fleet event from the wire, or null. */
export function readEvent(v: unknown): FleetEvent | null {
  if (!v || typeof v !== 'object') return null;
  const e = v as Record<string, unknown>;
  if (e.kind === 'refill' && isInt(e.spot)) return { kind: 'refill', spot: e.spot };
  if (e.kind === 'claim' && isInt(e.owner) && isInt(e.by) && typeof e.type === 'string')
    return { kind: 'claim', owner: e.owner, type: e.type, by: e.by };
  return null;
}

/** Seats behind the pilot in each aircraft: a pilot and up to three passengers. */
export const PASSENGER_SEATS = 3;

/**
 * The passenger seat to take (0-based, beside the pilot first), given the seats other
 * passengers hold and whether each keeps it over you (the lower player number does), or
 * null if the aircraft is full. Keep `current` if it's yours to keep.
 */
export function chooseSeat(
  others: { seat: number; wins: boolean }[],
  current: number | null = null,
  seats = PASSENGER_SEATS,
): number | null {
  const lost = new Set(others.filter((o) => o.wins).map((o) => o.seat));
  if (current !== null && current < seats && !lost.has(current)) return current;
  const taken = new Set(others.map((o) => o.seat));
  for (let s = 0; s < seats; s++) if (!taken.has(s)) return s;
  // Every seat claimed: one only a later player holds is still yours to take.
  for (let s = 0; s < seats; s++) if (!lost.has(s)) return s;
  return null;
}

/**
 * Whether an airfield spot can have a new aircraft brought out (E there): its own is
 * gone (`empty`: someone took it), and no aircraft stands within `clear` m of it.
 */
export function canRefill(
  spot: { east: number; north: number },
  empty: boolean,
  aircraft: { x: number; z: number }[],
  clear = 12,
): boolean {
  if (!empty) return false;
  return aircraft.every((a) => Math.hypot(a.x - spot.east, -a.z - spot.north) >= clear);
}
