import { formatTime } from '../env/time-of-day';
import { type Conditions, compass, describe, describeSky, formatVisibility } from '../env/weather';
import { type DaySummary, dayLook } from '../env/weather-calendar';
import type { WeatherChoice, WeatherState } from '../env/weather-control';
import { conditionsAt } from '../env/weather-field';
import { modelName } from '../env/weather-source';
import { presetLabel, WEATHER_PRESETS } from '../env/weather-presets';
import { OptionsTab } from './options-hub';

/** What the calendar needs: the resort's today and a month of daily summaries. */
export interface CalendarSource {
  today(): string;
  load(year: number, month: number): Promise<DaySummary[]>;
}

/** The preset chips, in order: Clear (no weather) then the synthetic presets, Live, a past day. */
type Chip =
  | { kind: 'clear' | 'live' | 'past'; label: string }
  | { kind: 'preset'; preset: string; label: string };

const CHIPS: Chip[] = [
  { kind: 'clear', label: 'Clear' },
  ...WEATHER_PRESETS.map((p): Chip => ({ kind: 'preset', preset: p.id, label: p.label })),
  { kind: 'live', label: 'Live' },
  { kind: 'past', label: 'Pick a day' },
];

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

/**
 * Options → Weather (C): a preset (Clear, Sunny, Overcast, snow, Fog, Rain…), Live (today,
 * now), or a day from the past picked on a calendar that shows what each day was like. Also
 * shows the conditions where you are, and the chosen day hour by hour.
 */
export class WeatherMenu extends OptionsTab {
  private readonly chipsEl: HTMLElement;
  private readonly calendarWrap: HTMLElement;
  private readonly calTitle: HTMLElement;
  private readonly calGrid: HTMLElement;
  private readonly calPrev: HTMLButtonElement;
  private readonly calNext: HTMLButtonElement;
  private readonly timeRow: HTMLElement;
  private readonly timeInput: HTMLInputElement;
  private readonly status: HTMLElement;
  private readonly summary: HTMLElement;
  private readonly details: HTMLElement;
  private readonly hours: HTMLElement;
  private readonly lockHint: HTMLElement;
  private shownVersion = -1;
  private shownMinute = -1;
  /** The month the calendar is showing (1–12), and its loaded days by date. */
  private calYear = 0;
  private calMonth = 0;
  private calDays = new Map<string, DaySummary>();
  private calToken = 0;

  constructor(
    el: HTMLElement,
    private readonly weather: WeatherState,
    /** The clock (seconds after local midnight) and setting it. */
    private readonly clock: { seconds: number; set(seconds: number): void },
    /** Where the camera is: local metres and height. */
    private readonly place: () => { east: number; north: number; altitude: number },
    /** The instant (ms UTC) for a time of day on the shown date. */
    private readonly instant: (seconds: number) => number,
    private readonly onChoose: (choice: WeatherChoice) => void,
    private readonly onTime: () => void,
    private readonly calendar: CalendarSource,
  ) {
    super(el);
    const body = el.querySelector<HTMLElement>('.modal-body')!;
    this.lockHint = document.createElement('p');
    this.lockHint.className = 'time-locked';
    this.lockHint.hidden = true;
    body.append(this.lockHint);

    this.chipsEl = section(body, 'Weather', 'weather-chips');
    this.chipsEl.setAttribute('role', 'radiogroup');
    for (const chip of CHIPS) {
      const b = button('weather-chip', chip.label);
      b.dataset.chip = chip.kind === 'preset' ? `preset:${chip.preset}` : chip.kind;
      b.setAttribute('role', 'radio');
      b.addEventListener('click', () => this.pick(chip));
      this.chipsEl.append(b);
    }

    // The calendar: shown only when picking a past day.
    const calSection = section(body, 'Pick a day', 'weather-calendar');
    this.calendarWrap = calSection.parentElement as HTMLElement;
    const head = document.createElement('div');
    head.className = 'cal-head';
    this.calPrev = button('cal-nav', '‹');
    this.calPrev.setAttribute('aria-label', 'Previous month');
    this.calPrev.addEventListener('click', () => this.stepMonth(-1));
    this.calNext = button('cal-nav', '›');
    this.calNext.setAttribute('aria-label', 'Next month');
    this.calNext.addEventListener('click', () => this.stepMonth(1));
    this.calTitle = document.createElement('span');
    this.calTitle.className = 'cal-title';
    head.append(this.calPrev, this.calTitle, this.calNext);
    const weekdays = document.createElement('div');
    weekdays.className = 'cal-weekdays';
    for (const d of WEEKDAYS) {
      const s = document.createElement('span');
      s.textContent = d;
      weekdays.append(s);
    }
    this.calGrid = document.createElement('div');
    this.calGrid.className = 'cal-grid';
    calSection.append(head, weekdays, this.calGrid);

    this.timeRow = section(body, 'Time of day', 'weather-timerow');
    this.timeInput = document.createElement('input');
    this.timeInput.type = 'time';
    this.timeInput.step = '60';
    this.timeInput.className = 'mp-input weather-input';
    this.timeInput.addEventListener('change', () => {
      const [h, m] = this.timeInput.value.split(':').map(Number);
      if (!Number.isFinite(h) || !Number.isFinite(m)) return;
      this.clock.set(h! * 3600 + m! * 60);
      this.onTime();
      this.sync(true);
    });
    this.timeRow.append(this.timeInput);

    const now = section(body, 'Conditions here', 'weather-now');
    this.summary = document.createElement('p');
    this.summary.className = 'weather-summary';
    this.status = document.createElement('p');
    this.status.className = 'weather-status';
    this.details = document.createElement('dl');
    this.details.className = 'weather-details';
    now.append(this.summary, this.details, this.status);

    this.hours = section(body, 'The day, hour by hour', 'weather-hours');
    const credit = document.createElement('p');
    credit.className = 'weather-credit';
    credit.innerHTML =
      'Weather data by <a href="https://open-meteo.com/" target="_blank" rel="noopener">Open-Meteo.com</a> ' +
      '(archived weather models and ERA5 reanalysis, CC BY 4.0), fetched only while weather is on.';
    body.append(credit);
    this.sync(true);
  }

  /** Opening the tab loads the calendar (nothing is fetched while it's closed). */
  override open(): void {
    super.open();
    if (this.weather.choice.mode === 'past') this.showMonthOf(this.weather.choice.date);
    this.sync(true);
  }

  /** In someone else's game the host sets the weather. */
  setLocked(hint: string | null): void {
    this.lockHint.textContent = hint ?? '';
    this.lockHint.hidden = !hint;
    for (const el of this.el.querySelectorAll<HTMLInputElement | HTMLButtonElement>(
      '.modal-body input, .modal-body button',
    )) {
      el.disabled = !!hint;
    }
  }

  private pick(chip: Chip): void {
    if (chip.kind === 'preset') this.choose({ mode: 'preset', preset: chip.preset });
    else if (chip.kind === 'past') this.choose({ mode: 'past', date: this.pastDate() });
    else this.choose({ mode: chip.kind });
  }

  private pastDate(): string {
    const c = this.weather.choice;
    if (c.mode === 'past') return c.date;
    // A year ago today, a sensible first pick.
    const today = this.weather.today().date;
    return `${Number(today.slice(0, 4)) - 1}${today.slice(4)}`;
  }

  private choose(choice: WeatherChoice): void {
    this.onChoose(choice);
    if (choice.mode === 'past') this.showMonthOf(choice.date);
    this.sync(true);
  }

  /** Point the calendar at the month holding `date` and load it. */
  private showMonthOf(date: string): void {
    const y = Number(date.slice(0, 4));
    const m = Number(date.slice(5, 7));
    if (y !== this.calYear || m !== this.calMonth) {
      this.calYear = y;
      this.calMonth = m;
      void this.loadCalendar();
    }
  }

  private stepMonth(delta: number): void {
    let m = this.calMonth + delta;
    let y = this.calYear;
    if (m < 1) {
      m = 12;
      y--;
    } else if (m > 12) {
      m = 1;
      y++;
    }
    this.calYear = y;
    this.calMonth = m;
    void this.loadCalendar();
    this.renderCalendar();
  }

  private async loadCalendar(): Promise<void> {
    const token = ++this.calToken;
    this.calDays = new Map();
    this.renderCalendar();
    try {
      const days = await this.calendar.load(this.calYear, this.calMonth);
      if (token !== this.calToken) return;
      this.calDays = new Map(days.map((d) => [d.date, d]));
    } catch {
      if (token !== this.calToken) return;
      this.calDays = new Map();
    }
    this.renderCalendar();
  }

  /** Draw the month grid: a cell per day, shaded by cloud, a bar for what fell. */
  private renderCalendar(): void {
    const title = new Date(Date.UTC(this.calYear, this.calMonth - 1, 1)).toLocaleDateString(
      'en-GB',
      { month: 'long', year: 'numeric', timeZone: 'UTC' },
    );
    this.calTitle.textContent = title;
    const today = this.calendar.today();
    this.calNext.disabled =
      this.weather.following ||
      `${this.calYear}-${String(this.calMonth).padStart(2, '0')}` >= today.slice(0, 7);
    this.calPrev.disabled = this.weather.following;
    const pad = (n: number) => String(n).padStart(2, '0');
    const firstDow = (new Date(Date.UTC(this.calYear, this.calMonth - 1, 1)).getUTCDay() + 6) % 7;
    const days = new Date(Date.UTC(this.calYear, this.calMonth, 0)).getUTCDate();
    const selected = this.weather.choice.mode === 'past' ? this.weather.choice.date : '';
    const cells: HTMLElement[] = [];
    for (let i = 0; i < firstDow; i++) {
      const blank = document.createElement('span');
      blank.className = 'cal-cell cal-blank';
      cells.push(blank);
    }
    for (let d = 1; d <= days; d++) {
      const date = `${this.calYear}-${pad(this.calMonth)}-${pad(d)}`;
      const b = button('cal-cell', '');
      b.dataset.date = date;
      const summary = this.calDays.get(date);
      const future = date >= today;
      b.disabled = future || this.weather.following;
      b.classList.toggle('selected', date === selected);
      if (summary) {
        const look = dayLook(summary.code, summary.snow, summary.precip);
        b.style.setProperty('--cloud', look.cover.toFixed(2));
        b.style.setProperty('--fall', look.fall.toFixed(2));
        b.classList.toggle('rain', look.precip === 'rain');
        b.classList.toggle('snow', look.precip === 'snow');
        const snow = summary.snow >= 1 ? `${Math.round(summary.snow)} cm snow` : '';
        b.title = `${date} · ${look.label}${snow ? ` · ${snow}` : ''}`;
      } else {
        b.style.setProperty('--cloud', '0');
        b.style.setProperty('--fall', '0');
        b.title = date;
      }
      b.innerHTML = `<span class="cal-fall"></span><span class="cal-day">${d}</span>`;
      b.addEventListener('click', () => {
        if (!future) this.choose({ mode: 'past', date });
      });
      cells.push(b);
    }
    this.calGrid.replaceChildren(...cells);
  }

  /** Refresh (cheap unless the data or the shown minute changed). */
  sync(force = false): void {
    const minute = Math.floor(this.clock.seconds / 60);
    const w = this.weather;
    if (!force && !this.isOpen) return;
    if (!force && minute === this.shownMinute && w.version === this.shownVersion) {
      this.showConditions(w.conditions); // where you are moves on its own
      return;
    }
    this.shownMinute = minute;
    this.shownVersion = w.version;
    const chosen = w.choice.mode === 'preset' ? `preset:${w.choice.preset}` : w.choice.mode;
    for (const b of this.chipsEl.querySelectorAll<HTMLElement>('.weather-chip')) {
      const on = b.dataset.chip === chosen;
      b.classList.toggle('selected', on);
      b.setAttribute('aria-checked', String(on));
    }
    this.calendarWrap.hidden = w.choice.mode !== 'past';
    this.timeRow.parentElement!.hidden = !w.on;
    this.hours.parentElement!.hidden = !w.day;
    if (w.choice.mode === 'past' && this.calYear !== 0) this.renderCalendar();
    if (document.activeElement !== this.timeInput)
      this.timeInput.value = formatTime(this.clock.seconds);
    this.status.textContent = statusText(w);
    this.status.classList.toggle('error', w.status === 'error');
    this.showConditions(w.conditions);
    this.showHours();
  }

  private showConditions(c: Conditions): void {
    const text = this.weather.day ? describe(c) : 'Clear · no weather';
    if (this.summary.textContent !== text) this.summary.textContent = text;
    if (!this.weather.day) {
      this.details.replaceChildren();
      return;
    }
    const kmh = (ms: number) => `${Math.round(ms * 3.6)} km/h`;
    const rows: [string, string][] = [
      [
        'Temperature',
        `${c.temperature < -0.05 ? '−' : ''}${Math.abs(c.temperature).toFixed(1)} °C`,
      ],
      ['Wind', `${kmh(c.wind)} ${compass(c.windFrom)} · gusts ${kmh(c.gusts)}`],
      ['Visibility', formatVisibility(c.visibility).replace('visibility ', '')],
      [
        'Cloud',
        `${Math.round(c.cloud * 100)} % · low ${Math.round(c.cloudLow * 100)} · mid ${Math.round(c.cloudMid * 100)} · high ${Math.round(c.cloudHigh * 100)}`,
      ],
      ['Cloud deck', deckWords(c, this.place().altitude)],
      [
        'Falling',
        c.precipitation === 'none'
          ? 'nothing'
          : c.snowRate > 0.01
            ? `${c.snowRate.toFixed(1)} cm/h snow${c.rainRate > 0.05 ? ` · ${c.rainRate.toFixed(1)} mm/h rain` : ''}`
            : `${c.rainRate.toFixed(1)} mm/h rain`,
      ],
      ['New snow, 24 h', `${Math.round(c.freshSnow)} cm`],
    ];
    const html = rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('');
    if (this.details.innerHTML !== html) this.details.innerHTML = html;
  }

  /** 24 hour cells: how cloudy (shade), what's falling (bar), click to go to that hour. */
  private showHours(): void {
    const day = this.weather.day;
    if (!day) return;
    const { east, north, altitude } = this.place();
    const hour = Math.floor(this.clock.seconds / 3600);
    const cells: HTMLElement[] = [];
    for (let h = 0; h < 24; h++) {
      const c = conditionsAt(day, this.instant(h * 3600 + 1800), altitude, east, north);
      const b = button('weather-hour', '');
      b.dataset.hour = String(h);
      b.classList.toggle('selected', h === hour);
      b.style.setProperty('--cloud', c.overcast.toFixed(2));
      b.style.setProperty(
        '--fall',
        Math.min(1, (c.snowRate / 3 + c.rainRate / 6) ** 0.6).toFixed(2),
      );
      b.classList.toggle('rain', c.precipitation === 'rain');
      b.title = `${String(h).padStart(2, '0')}:00 · ${describe(c)}`;
      b.setAttribute('aria-label', b.title);
      b.innerHTML = `<span class="weather-hour-bar"></span><span class="weather-hour-label">${h % 3 === 0 ? h : ''}</span>`;
      b.addEventListener('click', () => {
        this.clock.set(h * 3600 + Math.min(3599, this.clock.seconds % 3600));
        this.onTime();
        this.sync(true);
      });
      b.disabled = this.weather.following;
      cells.push(b);
    }
    this.hours.replaceChildren(...cells);
    this.hours.setAttribute('aria-label', `Hourly: ${describeSky(this.weather.conditions)} now`);
  }
}

/** The one-line status under the conditions. */
function statusText(w: WeatherState): string {
  if (w.status === 'loading') return 'Getting the weather…';
  if (w.status === 'error') return w.message;
  if (w.choice.mode === 'preset') return `${presetLabel(w.choice.preset)} · a set scene`;
  if (w.status === 'ready' && w.day) return `${formatDate(w.date)} · ${modelName(w.day)}`;
  return 'Bluebird: no cloud, no wind.';
}

/** "1,850–2,400 m · 90 % · you're above it" */
function deckWords(c: Conditions, altitude: number): string {
  if (!(c.cloudCover > 0.02)) return 'none';
  const m = (x: number) => `${Math.round(x / 10) * 10}`.replace(/\B(?=(\d{3})+$)/g, ',');
  const where =
    altitude > c.cloudTop
      ? "you're above it"
      : altitude < c.cloudBase
        ? 'over you'
        : "you're in it";
  return `${m(c.cloudBase)}–${m(c.cloudTop)} m · ${Math.round(c.cloudCover * 100)} % · ${where}`;
}

/** "Thursday 4 January 2018" */
function formatDate(date: string): string {
  return new Date(`${date}T12:00:00Z`).toLocaleDateString('en-GB', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

function section(parent: HTMLElement, title: string, className: string): HTMLElement {
  const s = document.createElement('section');
  const h = document.createElement('h3');
  h.textContent = title;
  const content = document.createElement('div');
  content.className = className;
  s.append(h, content);
  parent.append(s);
  return content;
}

function button(className: string, text: string): HTMLButtonElement {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = className;
  b.textContent = text;
  return b;
}
