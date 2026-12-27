/**
 * Ram-air wings you can fly, as data: one row per wing, so another paraglider or canopy is a
 * new row, not new physics (`wing-physics.ts` flies them all). Polars are the published or
 * test-flight figures at sea level and the wing's reference mass; the lift and drag
 * coefficients are worked out from them (`polarCoefficients`), and `wing-physics.test.ts`
 * checks the flight model gives the figures back.
 */

/** One point of a published polar: control setting → straight-flight airspeed and sink. */
export interface PolarPoint {
  /** -1 full speed bar (front risers on a canopy), 0 trim (hands up), 1 full brakes. */
  control: number;
  /** Horizontal airspeed (m/s) and sink (m/s, positive down), sea level, reference mass. */
  speed: number;
  sink: number;
}

export interface WingType {
  id: string;
  name: string;
  kind: 'paraglider' | 'canopy';
  /** Flat area (m²), flat span (m) and the aspect ratio; cells. */
  flatArea: number;
  flatSpan: number;
  aspectRatio: number;
  cells: number;
  /** Projected area (m²): what the polar's coefficients refer to. */
  area: number;
  /** All-up flying mass: pilot, harness or rig, and the wing (kg). */
  mass: number;
  /** From the pilot's carabiners (risers' bottom) to the wing (m): the pendulum. */
  lineLength: number;
  polar: readonly PolarPoint[];
  stall: {
    /** Symmetric brake past which it stalls if held (0..1), and for how long (s). */
    control: number;
    delay: number;
    /** Back below this brake it reflies (with a surge). */
    recover: number;
    /** Fully stalled: forward airspeed and sink (m/s). */
    speed: number;
    sink: number;
  };
  spin: {
    /** One brake this much deeper than the other at a near-stall spins it. */
    asymmetry: number;
    /** Yaw rate (rad/s) and sink (m/s) in the spin. */
    rate: number;
    sink: number;
  };
  roll: {
    /** Steady bank for a full one-sided brake (rad), and for full weight shift alone. */
    maxBank: number;
    weightShiftBank: number;
    /** Roll response: natural frequency (rad/s) and damping ratio. */
    frequency: number;
    damping: number;
    /** Brief roll away from the turn as a brake goes on (rad per unit of brake per second). */
    adverse: number;
    /** The wing yaws toward the braked side first (rad of slip per unit of asymmetry). */
    yawLead: number;
  };
  spiral: {
    /** One-sided brake this deep (and bank past `maxBank`·0.8) winds it into a spiral. */
    onset: number;
    /** The bank a full spiral reaches (rad), how fast it winds in and unwinds (1/s). */
    bank: number;
    windIn: number;
    windOut: number;
    /** Extra drag in the spiral (braked side, induced): × (1 + drag · spiral). */
    drag: number;
  };
  /** The pilot's swing under the wing: natural frequency (rad/s) and damping ratio. */
  pendulum: { frequency: number; damping: number };
  /** Full travel of the hands on the brakes, and of the speed bar (s). */
  hands: number;
  /** Paraglider forward launch (null: it can't be launched off the ground). */
  launch: {
    /** Airspeed at which the wing starts to come up, and above which it rises at full rate (m/s). */
    inflate: number;
    rise: number;
    /** Seconds to come overhead at full rate. */
    riseTime: number;
    /** The wing's drag while it's coming up (coefficient, at its worst halfway up). */
    drag: number;
  } | null;
  /** Opening: from the pull (or deploying in the air) to fully flying. */
  opening: {
    /** Pilot chute out and inflated, bag off, line stretch (s from the pull). */
    pilotChute: number;
    bag: number;
    lineStretch: number;
    /** Fully open (s from the pull): inflation is the slider coming down until then. */
    full: number;
    /** Drag area of the pilot chute, and of the canopy as it bites (m²). */
    pilotChuteDrag: number;
    canopyDrag: number;
    /** Drag area of the falling body before line stretch (m²). */
    bodyDrag: number;
  };
  /** Touching down faster than this (m/s, square to the ground) is a tumble. */
  hardLanding: number;
  look: WingLook;
}

/** How a wing is drawn (`wing-model.ts`). */
export interface WingLook {
  /** Projected span (m), root chord (m), the arc's half-angle (rad), thickness (share of chord). */
  span: number;
  chord: number;
  arc: number;
  thickness: number;
  /** Chord lost at the tips (share), the leading edge's sweep back at the tips (share of chord). */
  taper: number;
  sweep: number;
  /** Cells per colour band, and the colours (top surface, linear RGB). */
  band: number;
  colours: [number, number, number][];
  /** Load-bearing line rows (chord fractions) and which ribs carry lines (every n-th). */
  rows: readonly number[];
  lineRibs: number;
  /** Where the risers clip in above the pilot's feet (m). */
  hang: number;
  /** Trailing edge pulled down at full brake (rad), and the nose lowered on full bar (rad). */
  brakeFlap: number;
  barPitch: number;
}

const kmh = (v: number) => v / 3.6;

/**
 * An EN-B intermediate (modelled on the Ozone Rush 6 / Advance Epsilon class, size M):
 * 24 m² flat, AR 5.6, 50 cells, 85–105 kg, trim ~38 km/h, top speed ~52 km/h on full bar,
 * minimum sink ~1.0 m/s at ~32 km/h, best glide ~9.8 just above trim.
 */
export const PARAGLIDER: WingType = {
  id: 'en-b',
  name: 'EN-B paraglider',
  kind: 'paraglider',
  flatArea: 24,
  flatSpan: 11.6,
  aspectRatio: 5.6,
  cells: 50,
  area: 20.6,
  mass: 95,
  lineLength: 6.6,
  polar: [
    { control: -1, speed: kmh(52), sink: 2.0 },
    { control: -0.5, speed: kmh(45), sink: 1.45 },
    { control: -0.15, speed: kmh(40), sink: 1.13 },
    { control: 0, speed: kmh(38), sink: 1.1 },
    { control: 0.3, speed: kmh(32), sink: 1.0 },
    { control: 0.6, speed: kmh(27), sink: 1.3 },
    { control: 0.8, speed: kmh(24), sink: 1.8 },
    { control: 1, speed: kmh(22), sink: 2.6 },
  ],
  stall: { control: 0.9, delay: 1.6, recover: 0.4, speed: 2, sink: 7 },
  spin: { asymmetry: 0.7, rate: 2.2, sink: 6 },
  roll: {
    maxBank: 0.75,
    weightShiftBank: 0.26,
    frequency: 2.2,
    damping: 0.55,
    adverse: 0.05,
    yawLead: 0.1,
  },
  spiral: { onset: 0.85, bank: 1.38, windIn: 0.3, windOut: 0.45, drag: 1.5 },
  pendulum: { frequency: 1.25, damping: 0.3 },
  hands: 1.5,
  launch: { inflate: 2.2, rise: 5.5, riseTime: 2.4, drag: 0.32 },
  opening: {
    pilotChute: 0,
    bag: 0,
    lineStretch: 0,
    full: 1.1,
    pilotChuteDrag: 0,
    canopyDrag: 18,
    bodyDrag: 0.5,
  },
  hardLanding: 3.5,
  look: {
    span: 9.4,
    chord: 2.55,
    arc: 0.85,
    thickness: 0.15,
    taper: 0.5,
    sweep: 0.22,
    band: 4,
    colours: [
      [0.95, 0.42, 0.08], // orange
      [0.97, 0.97, 0.98], // white
      [0.04, 0.45, 0.52], // teal (matches the jacket)
    ],
    rows: [0.08, 0.3, 0.55, 0.78],
    lineRibs: 4,
    hang: 1.02, // the harness's carabiners, by the seated pilot's chest
    brakeFlap: 0.75,
    barPitch: 0.07,
  },
};

/**
 * A 170 ft² (15.8 m²) nine-cell sport canopy (modelled on the PD Sabre2 170) at ~85 kg exit
 * weight (wing loading ~1.1 lb/ft²): ~40 km/h at ~5 m/s down hands up (glide ~2.2), slow
 * and ~3.5 m/s down on deep brakes, ~55 km/h at ~8 m/s on front risers. Opens in ~3 s from
 * the pull (pilot chute, bag, line stretch, the slider coming down) with a 3–4 g shock.
 */
export const SPORT_CANOPY: WingType = {
  id: 'sport-170',
  name: '170 ft² sport canopy',
  kind: 'canopy',
  flatArea: 15.8,
  flatSpan: 6.4,
  aspectRatio: 2.6,
  cells: 9,
  area: 15.2,
  mass: 85,
  lineLength: 3.6,
  polar: [
    { control: -1, speed: kmh(55), sink: 8 },
    { control: -0.5, speed: kmh(47), sink: 6.2 },
    { control: 0, speed: kmh(40), sink: 5 },
    { control: 0.5, speed: kmh(30), sink: 3.9 },
    { control: 0.8, speed: kmh(22), sink: 3.5 },
    { control: 1, speed: kmh(18), sink: 4.4 },
  ],
  stall: { control: 0.95, delay: 2.2, recover: 0.5, speed: 2, sink: 8 },
  spin: { asymmetry: 0.75, rate: 2.6, sink: 9 },
  roll: {
    maxBank: 1.35,
    weightShiftBank: 0.25,
    frequency: 3.2,
    damping: 0.6,
    adverse: 0.03,
    yawLead: 0.12,
  },
  spiral: { onset: 0.85, bank: 1.45, windIn: 0.45, windOut: 0.6, drag: 0.7 },
  pendulum: { frequency: 1.7, damping: 0.35 },
  hands: 0.55,
  launch: null,
  opening: {
    pilotChute: 0.45,
    bag: 0.9,
    lineStretch: 1.15,
    full: 2.6,
    pilotChuteDrag: 0.45,
    canopyDrag: 14,
    bodyDrag: 0.46,
  },
  hardLanding: 6.5, // an unflared landing (~5 m/s) is a hard PLF, not a crash
  look: {
    span: 6.0,
    chord: 2.45,
    arc: 0.42,
    thickness: 0.2,
    taper: 0.06,
    sweep: 0.03,
    band: 1,
    colours: [
      [0.85, 0.08, 0.1],
      [0.97, 0.97, 0.98],
      [0.08, 0.2, 0.55],
    ],
    rows: [0.06, 0.32, 0.6, 0.85],
    lineRibs: 1,
    hang: 1.5, // the rig's riser attachments, at the shoulders
    brakeFlap: 0.85,
    barPitch: 0.09,
  },
};

export const WING_TYPES: readonly WingType[] = [PARAGLIDER, SPORT_CANOPY];

/** Sea-level ISA density (kg/m³). */
export const RHO0 = 1.225;
const G = 9.81;

/** Lift and drag coefficients at each polar point (on `area`, at `mass`, sea level). */
export function polarCoefficients(type: WingType): { control: number; cl: number; cd: number }[] {
  const weight = type.mass * G;
  return type.polar.map((p) => {
    const v2 = p.speed * p.speed + p.sink * p.sink;
    const gamma = Math.atan2(p.sink, p.speed);
    const q = 0.5 * RHO0 * v2 * type.area;
    return {
      control: p.control,
      cl: (weight * Math.cos(gamma)) / q,
      cd: (weight * Math.sin(gamma)) / q,
    };
  });
}

/** The fully stalled wing's coefficients (from its stalled speed and sink). */
export function stalledCoefficients(type: WingType): { cl: number; cd: number } {
  const weight = type.mass * G;
  const { speed, sink } = type.stall;
  const gamma = Math.atan2(sink, speed);
  const q = 0.5 * RHO0 * (speed * speed + sink * sink) * type.area;
  return { cl: (weight * Math.cos(gamma)) / q, cd: (weight * Math.sin(gamma)) / q };
}

/** Straight-flight stall speed (m/s horizontal) at sea level: the polar's deepest-brake point. */
export function stallSpeed(type: WingType): number {
  return type.polar[type.polar.length - 1]!.speed;
}
