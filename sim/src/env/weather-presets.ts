// Hand-picked weather, as synthetic days. A preset builds a real `WeatherDay` — a grid of
// points with constant hourly series chosen for the look — so it feeds the exact same
// field / cloud-deck / derivation machinery as a day fetched from Open-Meteo. That means
// presets sync to a party through the existing `weather` control message (no network, no
// NET_VERSION bump) and persist per resort like any other choice. Pure, so it's unit-tested.

import { LAPSE } from './weather-field';
import type { WeatherPlan } from './weather-field';
import { type WeatherDay, type WeatherSite } from './weather';

/** A cloud deck a preset asks for, as heights worked out from the resort's lift span. */
interface DeckSpec {
  /** Metres above the valley floor the deck's base sits (negative: a fog reaching the floor). */
  base: number;
  /** Metres above the highest lift the deck's top sits. */
  top: number;
}

/** One preset's weather, before it's turned into a day for a resort. */
interface PresetSpec {
  id: string;
  label: string;
  short: string;
  /** Air temperature in the valley (°C); higher points follow the lapse rate. */
  valleyTemp: number;
  /** Mean wind (km/h), the gusts over it, and the direction it blows from (degrees). */
  windKmh: number;
  gustKmh: number;
  windFrom: number;
  /** Sky cover by layer (%), used for the drawn sky and when no 3-D deck forms. */
  cloudLow: number;
  cloudMid: number;
  cloudHigh: number;
  /** Precipitation (mm water per hour). */
  precip: number;
  /** Humidity (%) away from any deck. */
  dryHumidity: number;
  /** A stratus/fog deck, or none (fair sky: clouds only drawn, no fog). */
  deck: DeckSpec | null;
}

/** The presets, in the order the menu shows them (Clear is its own `mode`, not here). */
export const WEATHER_PRESETS: PresetSpec[] = [
  {
    id: 'sunny',
    label: 'Sunny',
    short: 'Sun',
    valleyTemp: 1,
    windKmh: 8,
    gustKmh: 16,
    windFrom: 230,
    cloudLow: 28,
    cloudMid: 12,
    cloudHigh: 10,
    precip: 0,
    dryHumidity: 45,
    // Fair-weather cumulus: drawn in the sky, no fog deck on the slopes.
    deck: null,
  },
  {
    id: 'overcast',
    label: 'Overcast',
    short: 'Cloud',
    valleyTemp: -2,
    windKmh: 18,
    gustKmh: 34,
    windFrom: 290,
    cloudLow: 95,
    cloudMid: 60,
    cloudHigh: 40,
    precip: 0,
    dryHumidity: 70,
    deck: { base: 400, top: 900 },
  },
  {
    id: 'light-snow',
    label: 'Light snow',
    short: 'Snow',
    valleyTemp: -4,
    windKmh: 12,
    gustKmh: 24,
    windFrom: 315,
    cloudLow: 92,
    cloudMid: 70,
    cloudHigh: 50,
    precip: 0.5,
    dryHumidity: 82,
    deck: { base: 300, top: 1100 },
  },
  {
    id: 'heavy-snow',
    label: 'Heavy snow',
    short: 'Snow+',
    valleyTemp: -6,
    windKmh: 22,
    gustKmh: 42,
    windFrom: 320,
    cloudLow: 98,
    cloudMid: 85,
    cloudHigh: 60,
    precip: 2.4,
    dryHumidity: 88,
    deck: { base: 150, top: 1400 },
  },
  {
    id: 'blizzard',
    label: 'Blizzard',
    short: 'Bliz',
    valleyTemp: -9,
    windKmh: 58,
    gustKmh: 95,
    windFrom: 330,
    cloudLow: 99,
    cloudMid: 90,
    cloudHigh: 70,
    precip: 2.8,
    dryHumidity: 90,
    deck: { base: 0, top: 1600 },
  },
  {
    id: 'fog',
    label: 'Fog',
    short: 'Fog',
    valleyTemp: -2,
    windKmh: 5,
    gustKmh: 11,
    windFrom: 200,
    cloudLow: 96,
    cloudMid: 30,
    cloudHigh: 20,
    precip: 0,
    dryHumidity: 60,
    // A sea of cloud from the valley floor up: low areas in it, summits above it.
    deck: { base: -150, top: -200 },
  },
  {
    id: 'rain',
    label: 'Rain',
    short: 'Rain',
    valleyTemp: 5,
    windKmh: 20,
    gustKmh: 38,
    windFrom: 250,
    cloudLow: 95,
    cloudMid: 75,
    cloudHigh: 55,
    precip: 3,
    dryHumidity: 85,
    deck: { base: 200, top: 1300 },
  },
];

const BY_ID = new Map(WEATHER_PRESETS.map((p) => [p.id, p]));

/** Whether `id` names a preset. */
export function isPreset(id: string): boolean {
  return BY_ID.has(id);
}

/** A preset's label ("Heavy snow"), or the id if it's gone. */
export function presetLabel(id: string): string {
  return BY_ID.get(id)?.label ?? id;
}

/** How far on either side of a deck's edge the humidity ramps off (m). */
const RAMP = 120;
/** Saturated humidity (%): the field reads a saturated band as a deck. */
const SATURATED_HUMIDITY = 99;

/** The deck's base and top as absolute heights, from the resort's lift span. */
function deckHeights(spec: DeckSpec, floor: number, summit: number): { base: number; top: number } {
  const base = floor + spec.base;
  // A fog (negative `top`) sits as a band above its base, filling the valleys; otherwise
  // the top is pinned over the summit so the deck covers the whole mountain.
  const top = spec.top <= 0 ? Math.max(summit - 300, base + 1400) : summit + spec.top;
  return { base, top };
}

/** A point's humidity (%) at `z`: saturated inside the deck, drier away from it. */
function humidityAt(spec: PresetSpec, z: number, floor: number, summit: number): number {
  if (!spec.deck) return spec.dryHumidity;
  const { base, top } = deckHeights(spec.deck, floor, summit);
  // A fog reaches the ground: everything up to the top is damp, saturated from base up.
  const lo = base - RAMP;
  const hi = top + RAMP;
  if (z <= lo || z >= hi) return spec.dryHumidity;
  if (z >= base && z <= top) return SATURATED_HUMIDITY;
  const edge = z < base ? (z - lo) / RAMP : (hi - z) / RAMP;
  return spec.dryHumidity + (SATURATED_HUMIDITY - spec.dryHumidity) * edge;
}

/** Hourly UTC timestamps from the day before to the day after, like a fetched day's. */
function dayHours(date: string): number[] {
  const start = Date.parse(`${date}T00:00:00Z`) - 86_400_000;
  const out: number[] = [];
  for (let h = 0; h < 72; h++) out.push(start + h * 3_600_000);
  return out;
}

/** Share of precipitation that falls as snow at a temperature (°C). */
const snowShare = (t: number) => (t < 0.5 ? 1 : t > 2.5 ? 0 : (2.5 - t) / 2);

/**
 * A synthetic resort-day for a preset: every grid point (and the centre column) given a
 * constant hourly series worked out from the preset and the point's height, so the field
 * blends and decks it exactly as it would a fetched day.
 */
export function presetDay(id: string, plan: WeatherPlan, date: string): WeatherDay {
  const spec = BY_ID.get(id);
  if (!spec) throw new Error(`Unknown weather preset: ${id}`);
  const grid = plan.grid;
  const n = grid.nx * grid.ny;
  // The valley floor and the mountain top, from the grid grounds only (not the high
  // centre-column probe heights, which reach 1 km over the summit).
  const grounds = plan.points.slice(0, n).map((p) => p.elevation);
  const floor = Math.min(...grounds);
  const summit = Math.max(...grounds);
  const time = dayHours(date);
  const fill = (v: number) => time.map(() => v);

  const sites: WeatherSite[] = plan.points.map((p) => {
    const z = p.elevation;
    const temperature = spec.valleyTemp + LAPSE * (z - floor);
    const humidity = humidityAt(spec, z, floor, summit);
    // Snow falls where it's cold enough; freshSnow is the 24 h sum of this.
    const snowfall = spec.precip * snowShare(temperature) * 0.7;
    return {
      east: p.east,
      north: p.north,
      elevation: z,
      time,
      temperature: fill(temperature),
      humidity: fill(humidity),
      precipitation: fill(spec.precip),
      snowfall: fill(snowfall),
      cloudLow: fill(spec.cloudLow),
      cloudMid: fill(spec.cloudMid),
      cloudHigh: fill(spec.cloudHigh),
      wind: fill(spec.windKmh),
      windDirection: fill(spec.windFrom),
      gusts: fill(spec.gustKmh),
      // No visibility series (like the archive): it's derived from fog, snow and humidity.
      visibility: time.map(() => NaN),
    };
  });

  return { date, source: 'forecast', model: `preset:${id}`, preset: id, grid, sites, profiles: [] };
}
