import { describe, expect, it } from 'vitest';

import { codeLabel, dayLook, monthRange, monthUrl, parseMonth } from './weather-calendar';

describe('weather calendar', () => {
  it('reads a WMO code into a cell look', () => {
    expect(dayLook(0, 0, 0).cover).toBeLessThan(0.1);
    expect(dayLook(3, 0, 0).cover).toBeGreaterThan(0.9);
    const snow = dayLook(75, 20, 20);
    expect(snow.precip).toBe('snow');
    expect(snow.fall).toBeGreaterThan(0.5);
    expect(dayLook(63, 0, 10).precip).toBe('rain');
    expect(dayLook(45, 0, 0).cover).toBeGreaterThan(0.9);
  });

  it('labels codes', () => {
    expect(codeLabel(0)).toBe('Clear');
    expect(codeLabel(71)).toBe('Snow');
    expect(codeLabel(NaN)).toBe('No data');
  });

  it('gives a month its date range, clamped to the max', () => {
    expect(monthRange(2024, 2, '2024-12-31')).toEqual({ start: '2024-02-01', end: '2024-02-29' });
    expect(monthRange(2024, 6, '2024-06-10')).toEqual({ start: '2024-06-01', end: '2024-06-10' });
  });

  it('builds the archive daily URL', () => {
    const url = monthUrl(45.3, 6.58, '2024-02-01', '2024-02-29');
    expect(url).toContain('archive-api.open-meteo.com');
    expect(url).toContain('daily=weather_code');
    expect(url).toContain('start_date=2024-02-01');
  });

  it('parses the daily answer', () => {
    const days = parseMonth({
      daily: {
        time: ['2024-02-01', '2024-02-02'],
        weather_code: [71, 0],
        snowfall_sum: [12, 0],
        precipitation_sum: [8, 0],
        temperature_2m_max: [-2, 3],
        temperature_2m_min: [-9, -4],
      },
    });
    expect(days).toHaveLength(2);
    expect(days[0]).toMatchObject({ date: '2024-02-01', code: 71, snow: 12 });
    expect(days[1]!.code).toBe(0);
  });

  it('copes with a malformed answer', () => {
    expect(parseMonth(null)).toEqual([]);
    expect(parseMonth({})).toEqual([]);
  });
});
