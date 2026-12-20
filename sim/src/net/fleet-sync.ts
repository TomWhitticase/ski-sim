import { Group, Vector3 } from 'three/webgpu';

import type { AircraftControls } from '../controls/aircraft-controls';
import { type AircraftParts, animateAircraft, createAircraft } from '../controls/aircraft-model';
import { aircraftType } from '../controls/aircraft-types';
import type { ParkedFleet } from '../features/parked-aircraft';
import {
  EMPTY_FLEET,
  type FleetEvent,
  type FleetReport,
  type LooseAircraft,
  type SharedFleet,
} from './fleet';

/** Others' loose aircraft are drawn within this of the camera (m). */
const DRAW_DISTANCE = 6000;
const round = (v: number, step: number) => Math.round(v / step) * step;

/**
 * Your side of the party's shared fleet: what you report (the airfield spots you took,
 * your aircraft left about), the others' loose aircraft drawn where they left them, and
 * their spots shown empty. Out of a party it does nothing (`self` null).
 */
export class FleetSync {
  readonly root = new Group();
  /** Your player number in a party, null out of one. */
  self: number | null = null;
  private readonly models = new Map<string, { parts: AircraftParts; seen: LooseAircraft }>();

  constructor(
    private readonly parked: ParkedFleet,
    private readonly own: AircraftControls[],
    /** Someone climbed into your loose aircraft as its pilot (it's theirs now). */
    private readonly onClaimed: (ctl: AircraftControls, by: number) => void,
  ) {
    this.root.name = 'others-aircraft';
  }

  /** Your own, for the host to merge. */
  report(): FleetReport {
    const loose: FleetReport['loose'] = [];
    for (const ctl of this.own) {
      const s = ctl.status;
      if (s !== 'parked' && s !== 'abandoned' && s !== 'wrecked') continue;
      const r = ctl.root;
      loose.push({
        type: ctl.type.id,
        status: s === 'parked' ? 'parked' : s === 'abandoned' ? 'running' : 'wrecked',
        pose: [
          round(r.position.x, 0.05),
          round(r.position.y, 0.05),
          round(r.position.z, 0.05),
          round(r.quaternion.x, 0.002),
          round(r.quaternion.y, 0.002),
          round(r.quaternion.z, 0.002),
          round(r.quaternion.w, 0.002),
        ],
      });
    }
    return { held: this.parked.held, loose };
  }

  /** The party's fleet arrived (or changed). */
  follow(fleet: SharedFleet): void {
    const self = this.self;
    this.parked.setOthers(fleet.held.filter(([, p]) => p !== self).map(([spot]) => spot));
    const keep = new Set<string>();
    for (const a of fleet.loose) {
      if (a.owner === self) continue;
      const type = aircraftType(a.type);
      if (!type) continue;
      const key = `${a.owner}:${a.type}`;
      keep.add(key);
      let m = this.models.get(key);
      if (!m) {
        const parts = createAircraft(type);
        this.root.add(parts.root);
        m = { parts, seen: a };
        this.models.set(key, m);
      }
      m.seen = a;
      m.parts.root.position.fromArray(a.pose, 0);
      m.parts.root.quaternion.fromArray(a.pose, 3);
      // Cold and dark parked or wrecked; turning, lit, running on empty.
      const running = a.status === 'running';
      animateAircraft(m.parts, type, running ? 1 : 0, 0, 0, running);
    }
    for (const [key, m] of this.models) {
      if (keep.has(key)) continue;
      m.parts.root.removeFromParent();
      this.models.delete(key);
    }
  }

  /** Something was done to someone's aircraft (everyone gets it, the doer too). */
  event(e: FleetEvent): void {
    if (e.kind === 'refill') {
      this.parked.refill(e.spot);
    } else if (e.owner === this.self && e.by !== this.self) {
      const ctl = this.own.find((c) => c.type.id === e.type);
      if (ctl && ctl.status !== 'riding' && ctl.status !== 'away') this.onClaimed(ctl, e.by);
    }
  }

  /** Out of the party: no one else's aircraft any more. */
  clear(): void {
    this.self = null;
    this.follow(EMPTY_FLEET);
  }

  update(camera: Vector3): void {
    for (const m of this.models.values()) {
      m.parts.root.visible = m.parts.root.position.distanceTo(camera) < DRAW_DISTANCE;
    }
  }

  /** Another player's loose aircraft as drawn here, for a passenger seat in it. */
  parts(owner: number, type: string): AircraftParts | null {
    return this.models.get(`${owner}:${type}`)?.parts ?? null;
  }

  /** Others' loose aircraft (owner, type, status, and where), for boarding and the spots. */
  get others(): (LooseAircraft & { at: Vector3 })[] {
    return [...this.models.values()].map((m) => ({ ...m.seen, at: m.parts.root.position }));
  }

  /** The nearest of others' parked aircraft within `range` m of `at`, to fly off in. */
  nearestParked(at: Vector3, range: number): LooseAircraft | null {
    let best: LooseAircraft | null = null;
    let bestD = range;
    for (const m of this.models.values()) {
      if (m.seen.status !== 'parked') continue;
      const p = m.parts.root.position;
      const d = Math.hypot(p.x - at.x, p.z - at.z);
      if (d < bestD && Math.abs(p.y - at.y) < 6) {
        bestD = d;
        best = m.seen;
      }
    }
    return best;
  }

  /** Every aircraft standing about (others' loose ones), for clearing a spot. */
  positions(): Vector3[] {
    return [...this.models.values()].map((m) => m.parts.root.position);
  }
}
