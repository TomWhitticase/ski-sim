// A month of daily weather for the Weather tab's calendar, so a player can see what each
// day was like before picking it. One Open-Meteo daily request per month (the resort
// centre), cached in localStorage. The parsing and the WMO-code look are pure, so they're
// unit-tested; the fetch is a thin wrapper.

import { addDays } from './time-of-day';
import { ARCHIVE_URL, type Fetch } from './weather-source';

/** One day's summary, for a calendar cell. */
export interface DaySummary {
  /** YYYY-MM-DD. */
  date: string;
  /** WMO weather code (NaN if the day has none). */
  code: number;
  /** cm of snow over the day. */
  snow: number;
  /** mm of rain + melt over the day. */
  precip: number;
  /** °C. */
  tMax: number;
  tMin: number;
}

/** What a calendar cell draws: cloudiness, what fell, and how much snow. */
export interface DayLook {
  /** 0..1 sky cover (shades the cell). */
  cover: number;
  precip: 'none' | 'snow' | 'rain';
  /** 0..1 bar height. */
  fall: number;
  /** A short word for the title ("Snow", "Clear"…). */
  label: string;
}

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));

/** The look of a WMO weather code with the day's snow (cm) and rain (mm). */
export function dayLook(code: number, snow: number, precip: number): DayLook {
  const snowy = isSnowCode(code);
  const rainy = isRainCode(code);
  const foggy = code === 45 || code === 48;
  const cover = Number.isNaN(code)
    ? 0
    : code === 0
      ? 0.02
      : code === 1
        ? 0.25
        : code === 2
          ? 0.55
          : foggy || snowy || rainy || code >= 3
            ? 0.95
            : 0.4;
  const precipType: DayLook['precip'] = snowy ? 'snow' : rainy ? 'rain' : 'none';
  const fall = snowy ? clamp01((snow / 15) ** 0.6) : rainy ? clamp01((precip / 20) ** 0.6) : 0;
  return { cover, precip: precipType, fall, label: codeLabel(code) };
}

function isSnowCode(code: number): boolean {
  return (code >= 71 && code <= 77) || code === 85 || code === 86;
}

function isRainCode(code: number): boolean {
  return (code >= 51 && code <= 67) || (code >= 80 && code <= 82) || (code >= 95 && code <= 99);
}

/** A short word for a WMO code. */
export function codeLabel(code: number): string {
  if (Number.isNaN(code)) return 'No data';
  if (code === 0) return 'Clear';
  if (code <= 2) return 'Partly cloudy';
  if (code === 3) return 'Overcast';
  if (code === 45 || code === 48) return 'Fog';
  if (code <= 57) return 'Drizzle';
  if (code <= 67) return 'Rain';
  if (isSnowCode(code)) return 'Snow';
  if (code <= 82) return 'Showers';
  return 'Storm';
}

const DAILY = [
  'weather_code',
  'snowfall_sum',
  'precipitation_sum',
  'temperature_2m_max',
  'temperature_2m_min',
];

/** The archive daily request for a month at a point (ERA5, 1940→~5 days ago). */
export function monthUrl(lat: number, lon: number, start: string, end: string): string {
  const params = new URLSearchParams({
    latitude: lat.toFixed(4),
    longitude: lon.toFixed(4),
    start_date: start,
    end_date: end,
    daily: DAILY.join(','),
    timezone: 'GMT',
  });
  return `${ARCHIVE_URL}?${params}`;
}

/** Open-Meteo's daily answer as per-day summaries. */
export function parseMonth(json: unknown): DaySummary[] {
  const daily = (json as { daily?: Record<string, (number | string | null)[]> } | null)?.daily;
  const dates = daily?.time as string[] | undefined;
  if (!daily || !Array.isArray(dates)) return [];
  const num = (name: string, i: number): number => {
    const v = daily[name]?.[i];
    return typeof v === 'number' ? v : NaN;
  };
  return dates.map((date, i) => ({
    date,
    code: num('weather_code', i),
    snow: Math.max(0, num('snowfall_sum', i) || 0),
    precip: Math.max(0, num('precipitation_sum', i) || 0),
    tMax: num('temperature_2m_max', i),
    tMin: num('temperature_2m_min', i),
  }));
}

/** First and last day (YYYY-MM-DD) of a month, clamped to `maxDate`. */
export function monthRange(
  year: number,
  month: number,
  maxDate: string,
): { start: string; end: string } {
  const pad = (n: number) => String(n).padStart(2, '0');
  const start = `${year}-${pad(month)}-01`;
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  let end = `${year}-${pad(month)}-${pad(days)}`;
  if (end > maxDate) end = maxDate;
  return { start, end };
}

const CACHE_PREFIX = 'ski-sim.weather-month.';
const INDEX = 'ski-sim.weather-months';
const MAX_MONTHS = 18;

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const monthKey = (resort: string, year: number, month: number) =>
  `${CACHE_PREFIX}${resort}.${year}-${String(month).padStart(2, '0')}`;

/** A cached month, or null. */
export function cachedMonth(
  store: Store,
  resort: string,
  year: number,
  month: number,
): DaySummary[] | null {
  try {
    const raw = store.getItem(monthKey(resort, year, month));
    if (!raw) return null;
    const days = JSON.parse(raw) as DaySummary[];
    return Array.isArray(days) ? days : null;
  } catch {
    return null;
  }
}

function cacheMonth(
  store: Store,
  resort: string,
  year: number,
  month: number,
  days: DaySummary[],
): void {
  const key = monthKey(resort, year, month);
  let index: string[] = [];
  try {
    index = (JSON.parse(store.getItem(INDEX) ?? '[]') as string[]).filter((k) => k !== key);
  } catch {
    /* fresh */
  }
  index.push(key);
  while (index.length > MAX_MONTHS) store.removeItem(index.shift()!);
  try {
    store.setItem(key, JSON.stringify(days));
    store.setItem(INDEX, JSON.stringify(index));
  } catch {
    for (const k of index.splice(0, index.length >> 1)) store.removeItem(k);
  }
}

/**
 * A month of daily summaries, from the cache or one Open-Meteo request (the resort centre).
 * A past month is cached forever; the current month isn't (its recent days keep changing).
 */
export async function loadMonth(
  resort: string,
  lat: number,
  lon: number,
  year: number,
  month: number,
  today: string,
  get: Fetch = (url) => fetch(url),
  store: Store = localStorage,
): Promise<DaySummary[]> {
  const { start, end } = monthRange(year, month, addDays(today, -1));
  if (end < start) return []; // a future month: nothing yet
  const current = today.slice(0, 7) === `${year}-${String(month).padStart(2, '0')}`;
  if (!current) {
    const hit = cachedMonth(store, resort, year, month);
    if (hit) return hit;
  }
  const res = await get(monthUrl(lat, lon, start, end));
  if (!res.ok) throw new Error(`Open-Meteo: HTTP ${res.status}`);
  const days = parseMonth(await res.json());
  if (!current && days.length) cacheMonth(store, resort, year, month, days);
  return days;
}
