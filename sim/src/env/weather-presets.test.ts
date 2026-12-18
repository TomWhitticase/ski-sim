import { describe, expect, it } from 'vitest';

import { describeSky } from './weather';
import { conditionsAt, planWeatherSites } from './weather-field';
import { isPreset, presetDay, presetLabel, WEATHER_PRESETS } from './weather-presets';

// A small resort: a lift from a 1,400 m valley to a 2,900 m summit.
const extent = { west: -4000, east: 4000, south: -4000, north: 4000 };
const ground = (e: number, n: number) =>
  1400 + 1500 * Math.min(1, Math.max(0, (e + 4000) / 8000)) + n * 0;
const lifts = [
  {
    supports: [
      { east: -3000, north: 0, ground: ground(-3000, 0) },
      { east: 3000, north: 0, ground: ground(3000, 0) },
    ],
  },
];
const plan = planWeatherSites(lifts, extent, ground);
const date = '2024-02-15';
const noon = Date.parse(`${date}T12:00:00Z`);

describe('weather presets', () => {
  it('knows its own ids and labels', () => {
    expect(isPreset('overcast')).toBe(true);
    expect(isPreset('nope')).toBe(false);
    expect(presetLabel('heavy-snow')).toBe('Heavy snow');
    expect(WEATHER_PRESETS.map((p) => p.id)).toContain('blizzard');
  });

  it('marks the day synthetic and carries no network sources', () => {
    const day = presetDay('overcast', plan, date);
    expect(day.preset).toBe('overcast');
    expect(day.profiles).toEqual([]);
    expect(day.sites.length).toBe(plan.points.length);
  });

  it('overcast puts a full deck over the mountain', () => {
    const day = presetDay('overcast', plan, date);
    const low = conditionsAt(day, noon, 1600);
    expect(low.cloudCover).toBeGreaterThan(0.5);
    expect(low.overcast).toBeGreaterThan(0.5);
    // The deck covers the summit too.
    expect(low.cloudTop).toBeGreaterThan(2800);
  });

  it('fog is a sea of cloud: whiteout in the valley, sun above it', () => {
    const day = presetDay('fog', plan, date);
    const valley = conditionsAt(day, noon, 1450);
    const summit = conditionsAt(day, noon, 2950);
    expect(valley.inCloud).toBeGreaterThan(0.4);
    expect(valley.visibility).toBeLessThan(400);
    // Above the cloud top the air is clear.
    expect(summit.visibility).toBeGreaterThan(5000);
  });

  it('sunny has broken cloud but no fog deck', () => {
    const day = presetDay('sunny', plan, date);
    const c = conditionsAt(day, noon, 2000);
    expect(Number.isNaN(c.cloudBase)).toBe(true);
    expect(c.overcast).toBeLessThan(0.3);
  });

  it('heavy snow and blizzard fall as snow, blizzard blowing', () => {
    const snow = conditionsAt(presetDay('heavy-snow', plan, date), noon, 2000);
    expect(snow.precipitation).toBe('snow');
    expect(snow.snowRate).toBeGreaterThan(1);
    const bliz = conditionsAt(presetDay('blizzard', plan, date), noon, 2000);
    expect(describeSky(bliz)).toBe('Blizzard');
    expect(bliz.gusts * 3.6).toBeGreaterThan(80);
  });

  it('rain falls as rain when it is warm', () => {
    const c = conditionsAt(presetDay('rain', plan, date), noon, 1500);
    expect(c.precipitation).toBe('rain');
    expect(c.rainRate).toBeGreaterThan(1);
  });

  it('builds the same day deterministically', () => {
    expect(presetDay('overcast', plan, date)).toEqual(presetDay('overcast', plan, date));
  });
});
