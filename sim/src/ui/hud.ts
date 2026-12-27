import { touchdownRating } from '../controls/approach-guide';
import type { Entry } from './registry';

export type HudMode =
  | 'fly'
  | 'ski'
  | 'glide'
  | 'ride'
  | 'sled'
  | 'plane'
  | 'heli'
  | 'skydive'
  | 'freefall'
  | 'canopy'
  | 'passenger';

export interface HudState {
  altitude: number;
  lat: number;
  lon: number;
  /** m/s */
  speed: number;
  /** Degrees clockwise from north. */
  heading: number;
  /** Slope underfoot in degrees, or null away from the snow. */
  slope: number | null;
}

/** What the flight strip shows (plane or helicopter). */
export interface FlightState {
  /** `skydive` is freefall; `wing` a paraglider or an open canopy. */
  kind: 'plane' | 'heli' | 'skydive' | 'wing';
  /** True airspeed (m/s). */
  airspeed: number;
  /** Climb (+) or sink (m/s). */
  vertical: number;
  /** Plane: power lever (-1 reverse … 1); heli: power used (0..1+). */
  power: number;
  /** Plane: flap setting 0 up, 1 take-off, 2 landing. */
  flaps: number;
  stall: boolean;
  onGround: boolean;
  /**
   * Height above the ground (m). Skydiving it's always shown; in an aircraft it's the
   * radio altitude, shown below `RADIO_ALT_MAX`.
   */
  agl?: number;
  /** Skydiving: a warning to show ("PULL", "LOW"). */
  warning?: string | null;
  /** Just landed: the touchdown's sink rate (m/s), shown for a few seconds. */
  touchdown?: number | null;
  /** On final for a runway: its designator and the PAPI lights showing white (0–4). */
  approach?: { runway: string; white: number } | null;
  /** Under a wing: ground speed (m/s), glide over the ground (null when climbing or still). */
  groundSpeed?: number;
  glide?: number | null;
  /** Under a wing: the wind's speed (m/s) and where it blows toward, relative to your heading (rad, + left). */
  wind?: { speed: number; toward: number };
}

/** Glide ratio as shown: `9.4`, `22` or `—` (climbing or stopped). */
export function formatGlide(glide: number | null | undefined): string {
  if (glide === null || glide === undefined || !Number.isFinite(glide) || glide <= 0) return '—';
  return glide >= 20 ? String(Math.min(99, Math.round(glide))) : glide.toFixed(1);
}

/** Radio altitude shows below this height above the ground (m). */
export const RADIO_ALT_MAX = 300;

const FLAPS = ['UP', 'T/O', 'LDG'];

/** Climb or sink as `+3.2` / `−1.0` m/s (a real minus sign; 0.0 unsigned). */
export function formatVertical(metresPerSecond: number): string {
  const v = Math.round(metresPerSecond * 10) / 10;
  if (v === 0) return '0.0';
  return `${v > 0 ? '+' : '−'}${Math.abs(v).toFixed(1)}`;
}

/** Radio altitude: whole metres, tenths below 10 m (the flare). */
export function formatRadioAlt(metres: number): string {
  const m = Math.max(0, metres);
  return m < 10 ? m.toFixed(1) : String(Math.round(m));
}

/** Power as a percentage, `REV` in reverse. */
export function formatPower(state: Pick<FlightState, 'kind' | 'power'>): string {
  if (state.kind === 'plane' && state.power < -0.01) return 'REV';
  return String(Math.round(Math.max(0, state.power) * 100));
}

export function formatAltitude(metres: number): string {
  return `${Math.round(metres).toLocaleString('en-GB')} m`;
}

export function formatLatitude(lat: number): string {
  return `${Math.abs(lat).toFixed(5)}° ${lat >= 0 ? 'N' : 'S'}`;
}

export function formatLongitude(lon: number): string {
  return `${Math.abs(lon).toFixed(5)}° ${lon >= 0 ? 'E' : 'W'}`;
}

export function formatSpeed(metresPerSecond: number): string {
  return `${Math.round(metresPerSecond * 3.6)} km/h`;
}

const POINTS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];

/** A compass heading as `040° NE` (the nearest of eight points). */
export function formatHeading(degrees: number): string {
  const d = ((Math.round(degrees) % 360) + 360) % 360;
  return `${String(d).padStart(3, '0')}° ${POINTS[Math.round(d / 45) % 8]}`;
}

/** Signed difference from `from` to `to` in degrees, in -180..180. */
export function bearingDelta(from: number, to: number): number {
  return ((((to - from) % 360) + 540) % 360) - 180;
}

/** Compass tape: pixels per degree, and how far either side of the heading it reaches. */
const COMPASS_PX = 3.5;
const COMPASS_SPAN = 45;
/** How long a toggle's row stays highlighted after its key is pressed (ms). */
const FLASH_MS = 1200;

/**
 * The in-game HUD (dark glass): the run underfoot (top left), a compass tape (top
 * centre) with the guide marker on it, the run and a stat strip (bottom left: speed with
 * the mode, altitude, slope), coordinates under the minimap with the quick toggles below,
 * and the drone's set speed (fly mode).
 */
export class Hud {
  private readonly fields: Record<'altitude' | 'lat' | 'lon' | 'speed' | 'slope', HTMLElement>;
  private readonly run: HTMLElement;
  private readonly toggles: HTMLElement;
  private readonly flySpeed: HTMLElement;
  private readonly flyKeys: HTMLElement;
  private readonly compass: HTMLElement;
  private readonly tape: HTMLElement;
  private readonly heading: HTMLElement;
  private readonly marker: HTMLElement;
  private pisteKey: string | null = null;
  private flyKey = '';
  private bumpTimer = 0;
  private readonly flashTimers = new Map<string, number>();
  private toggleEntries: readonly Entry[] = [];
  private shownHeading = NaN;
  private markerBearing: number | null = null;
  private readonly flight: HTMLElement;
  private flightKind: string | null = null;

  constructor(private readonly root: HTMLElement) {
    this.run = root.querySelector('#run')!;
    this.toggles = root.querySelector('#toggles')!;
    this.flySpeed = root.querySelector('#fly-speed')!;
    this.flyKeys = root.querySelector('#fly-keys')!;
    this.compass = root.querySelector('#compass')!;
    this.flight = root.querySelector('#flight')!;

    this.run.innerHTML = '<span data-piste><i></i><span></span></span>';

    // The tape spans -180..540° so any heading has a full window either side of it.
    const labels: string[] = [];
    for (let d = -180; d <= 540; d += 15) {
      const n = ((d % 360) + 360) % 360;
      const text = n % 45 === 0 ? POINTS[n / 45]! : String(n);
      const cls = n % 90 === 0 ? 'cardinal' : n % 45 === 0 ? 'point' : '';
      labels.push(`<span class="${cls}" style="left:${(d + 180) * COMPASS_PX}px">${text}</span>`);
    }
    this.compass.innerHTML =
      `<div class="compass-window"><div class="compass-tape" style="width:${720 * COMPASS_PX}px">${labels.join('')}</div>` +
      '<i class="compass-marker" hidden></i></div><b class="compass-caret"></b>' +
      '<span class="compass-heading"></span>';
    this.compass.style.setProperty('--compass-px', `${COMPASS_PX}px`);
    this.compass.style.setProperty('--compass-width', `${COMPASS_SPAN * 2 * COMPASS_PX}px`);
    this.tape = this.compass.querySelector('.compass-tape')!;
    this.heading = this.compass.querySelector('.compass-heading')!;
    this.marker = this.compass.querySelector('.compass-marker')!;

    root.querySelector('.hud-stats')!.innerHTML =
      '<div class="hud-speed"><span class="lab"><span data-mode></span> · km/h</span><b data-field="speed"></b></div>' +
      '<div><span class="lab">Altitude</span><b><span data-field="altitude"></span><span class="unit">m</span></b></div>' +
      '<div><span class="lab">Slope</span><b><span data-field="slope"></span><span class="unit">°</span></b></div>';
    const field = (name: string) => root.querySelector<HTMLElement>(`[data-field="${name}"]`)!;
    this.fields = {
      altitude: field('altitude'),
      lat: field('lat'),
      lon: field('lon'),
      speed: field('speed'),
      slope: field('slope'),
    };
  }

  /**
   * The quick toggles: a key each in game, listed small down the right of the screen (lit
   * when on). Built from the registry's entries (`ui/toggles.ts`); `refreshToggles` shows
   * their state, `flashToggle` briefly highlights one whose key was just pressed.
   */
  setToggles(entries: readonly Entry[]): void {
    this.toggleEntries = entries;
    this.toggles.innerHTML = '';
    for (const e of entries) {
      const row = document.createElement('div');
      row.dataset.toggle = e.id;
      row.innerHTML = '<kbd></kbd><span></span>';
      row.querySelector('kbd')!.textContent = e.key?.glyph ?? '';
      row.querySelector('span')!.textContent = e.short ?? e.label;
      this.toggles.append(row);
    }
    this.refreshToggles();
  }

  refreshToggles(): void {
    for (const e of this.toggleEntries) {
      this.toggles
        .querySelector<HTMLElement>(`[data-toggle="${e.id}"]`)
        ?.classList.toggle('on', e.get?.() ?? false);
    }
  }

  flashToggle(id: string): void {
    const row = this.toggles.querySelector<HTMLElement>(`[data-toggle="${id}"]`);
    if (!row) return;
    row.classList.add('flash');
    clearTimeout(this.flashTimers.get(id));
    this.flashTimers.set(
      id,
      window.setTimeout(() => row.classList.remove('flash'), FLASH_MS),
    );
  }

  /** The run underfoot (with its piste colour); null hides it (e.g. flying high). */
  setPiste(piste: { name: string; colour: string | null } | null): void {
    const key = piste ? `${piste.name}|${piste.colour}` : '';
    if (key === this.pisteKey) return;
    this.pisteKey = key;
    this.run.hidden = !piste;
    if (!piste) return;
    const dot = this.run.querySelector<HTMLElement>('i')!;
    dot.hidden = !piste.colour;
    if (piste.colour) dot.style.background = piste.colour;
    this.run.querySelector('[data-piste] span')!.textContent = piste.name;
  }

  /**
   * The drone's set speed (fly mode; m/s) and how far along its range it is (0-1); null hides it.
   * Changes give the readout a little bump so the keys feel responsive.
   */
  setFlySpeed(speed: number | null, fill = 0): void {
    const el = this.flySpeed;
    const key = speed === null ? '' : String(Math.round(speed * 3.6));
    if (key === this.flyKey) return;
    const changed = this.flyKey !== '' && key !== '';
    this.flyKey = key;
    el.hidden = speed === null;
    if (speed === null) return;
    const width = (Math.min(1, Math.max(0, fill)) * 100).toFixed(1);
    el.innerHTML =
      `<span class="lab">Drone speed</span><b>${Math.round(speed * 3.6)}<span class="unit"> km/h</span></b>` +
      `<span class="bar"><i style="width:${width}%"></i></span>` +
      '<span class="lab desktop-only">Z slower · X faster</span>';
    if (changed) {
      el.classList.add('bump');
      clearTimeout(this.bumpTimer);
      this.bumpTimer = window.setTimeout(() => el.classList.remove('bump'), 150);
    }
  }

  /**
   * Fly mode's ways out, always on screen so there's no guessing: back to the skier
   * holding the controller (`body`), or down to the snow where the drone is. Null hides them.
   */
  setFlyKeys(state: 'body' | 'free' | null): void {
    this.flyKeys.hidden = state === null;
    if (state === null) return;
    // Tappable on a touchscreen (`data-key`: main.ts does what the key does).
    const key = (k: string, text: string) =>
      `<span data-key="Key${k}"><kbd>${k}</kbd>${text}</span>`;
    this.flyKeys.innerHTML =
      state === 'body'
        ? key('F', 'Back to your skier') + key('R', 'Ski from here')
        : key('F', 'Ski from here');
  }

  private lastMode: HudMode = 'ski';
  /** Whether on-snow riding is on skis or a snowboard (changes only the 'ski' mode label). */
  private discipline: 'ski' | 'snowboard' = 'ski';

  setMode(mode: HudMode): void {
    this.lastMode = mode;
    this.root.querySelector('[data-mode]')!.textContent =
      mode === 'ride'
        ? 'LIFT'
        : mode === 'sled'
          ? 'SNOWMOBILE'
          : mode === 'fly'
            ? 'DRONE'
            : mode === 'heli'
              ? 'HELICOPTER'
              : mode === 'skydive'
                ? 'FREEFALL'
                : mode === 'ski' && this.discipline === 'snowboard'
                  ? 'SNOWBOARD'
                  : mode.toUpperCase();
  }

  /** Ski or snowboard: re-labels the stat strip when riding on snow. */
  setDiscipline(discipline: 'ski' | 'snowboard'): void {
    this.discipline = discipline;
    this.setMode(this.lastMode);
  }

  /**
   * Flying: airspeed, vertical speed and power (plane: flaps too, and a stall warning)
   * beside the stat strip, whose speed is then the ground speed. Null hides it.
   */
  setFlight(state: FlightState | null): void {
    const el = this.flight;
    if (!state) {
      if (!el.hidden) el.hidden = true;
      this.flightKind = null;
      return;
    }
    if (this.flightKind !== state.kind) {
      this.flightKind = state.kind;
      const tile = (label: string, field: string, unit = '') =>
        `<div data-tile="${field}"><span class="lab">${label}</span><b><span data-flight="${field}"></span>${unit ? `<span class="unit">${unit}</span>` : ''}</b></div>`;
      // Near the ground: the radio altitude; on final, the glide path's four lights; just
      // landed, the touchdown rate.
      const landing =
        tile('Radio alt', 'radio', 'm') +
        '<div data-tile="papi" hidden><span class="lab" data-flight="papi-runway">Path</span><b class="papi"><i></i><i></i><i></i><i></i></b></div>' +
        '<span class="touchdown" hidden></span>';
      el.innerHTML =
        state.kind === 'wing'
          ? tile('Airspeed', 'airspeed', 'km/h') +
            '<div data-tile="vertical" class="vario"><span class="lab">Vario</span><b><span data-flight="vertical"></span><span class="unit">m/s</span></b></div>' +
            tile('Above ground', 'agl', 'm') +
            tile('Ground', 'ground', 'km/h') +
            tile('Glide', 'glide') +
            '<div data-tile="wind"><span class="lab">Wind</span><b><i class="wind-arrow" data-flight-wind></i><span data-flight="wind"></span><span class="unit">km/h</span></b></div>' +
            '<span class="stall" hidden></span>'
          : state.kind === 'skydive'
            ? tile('Airspeed', 'airspeed', 'km/h') +
              tile('V/S', 'vertical', 'm/s') +
              tile('Above ground', 'agl', 'm') +
              '<span class="stall" hidden></span>'
            : tile('Airspeed', 'airspeed', 'km/h') +
              tile('V/S', 'vertical', 'm/s') +
              tile(state.kind === 'plane' ? 'Power' : 'Torque', 'power', '%') +
              (state.kind === 'plane' ? tile('Flaps', 'flaps') : '') +
              landing +
              (state.kind === 'plane' ? '<span class="stall" hidden>STALL</span>' : '');
      el.hidden = false;
    }
    const put = (field: string, text: string) => {
      const f = el.querySelector<HTMLElement>(`[data-flight="${field}"]`);
      if (f) set(f, text);
    };
    put('airspeed', String(Math.round(state.airspeed * 3.6)));
    put('vertical', formatVertical(state.onGround ? 0 : state.vertical));
    put('power', formatPower(state));
    put('flaps', FLAPS[Math.round(state.flaps)] ?? 'UP');
    if (state.agl !== undefined) {
      put('agl', Math.max(0, Math.round(state.agl)).toLocaleString('en-GB'));
    }
    if (state.kind === 'wing') {
      put('ground', String(Math.round((state.groundSpeed ?? 0) * 3.6)));
      put('glide', formatGlide(state.onGround ? null : state.glide));
      const vario = el.querySelector<HTMLElement>('.vario');
      const climb = state.onGround
        ? ''
        : state.vertical > 0.2
          ? 'up'
          : state.vertical < -2.5
            ? 'down'
            : '';
      if (vario && vario.dataset.climb !== climb) vario.dataset.climb = climb;
      const wind = state.wind;
      put('wind', String(Math.round((wind?.speed ?? 0) * 3.6)));
      const arrow = el.querySelector<HTMLElement>('[data-flight-wind]');
      if (arrow) {
        const deg = wind && wind.speed > 0.3 ? Math.round((-wind.toward * 180) / Math.PI) : null;
        const transform = deg === null ? 'none' : `rotate(${deg}deg)`;
        if (arrow.style.transform !== transform) arrow.style.transform = transform;
        arrow.hidden = deg === null;
      }
    }
    if (state.kind !== 'skydive' && state.kind !== 'wing') {
      const show = (name: string, on: boolean) => {
        const t = el.querySelector<HTMLElement>(`[data-tile="${name}"]`);
        if (t && t.hidden === on) t.hidden = !on;
        return t;
      };
      const agl = state.agl;
      const radio = agl !== undefined && !state.onGround && agl < RADIO_ALT_MAX;
      show('radio', radio);
      // Metres to the nearest one, tenths in the last ten (the flare).
      if (radio) put('radio', formatRadioAlt(agl!));
      const papi = show('papi', !!state.approach);
      if (papi && state.approach) {
        put('papi-runway', `Path ${state.approach.runway}`);
        papi.querySelectorAll('i').forEach((light, i) => {
          const white = i < state.approach!.white;
          if (light.classList.contains('white') !== white) light.classList.toggle('white', white);
        });
      }
      const touch = el.querySelector<HTMLElement>('.touchdown');
      if (touch) {
        const sink = state.touchdown ?? null;
        if (touch.hidden !== (sink === null)) touch.hidden = sink === null;
        if (sink !== null) {
          const rating = touchdownRating(sink);
          set(touch, `${rating.toUpperCase()} · ${sink.toFixed(1)} m/s`);
          if (touch.dataset.rating !== rating) touch.dataset.rating = rating;
        }
      }
    }
    const warning = state.stall
      ? 'STALL'
      : state.kind === 'skydive' || state.kind === 'wing'
        ? (state.warning ?? null)
        : null;
    const stall = el.querySelector<HTMLElement>('.stall');
    if (stall) {
      if (warning && stall.textContent !== warning) stall.textContent = warning;
      if (stall.hidden === !!warning) stall.hidden = !warning;
    }
    el.classList.toggle('warning', !!warning);
  }

  /** The guide marker's bearing from you (degrees), or null when there's none. */
  setMarker(bearing: number | null): void {
    this.markerBearing = bearing;
    this.shownHeading = NaN; // redraw
  }

  update(state: HudState): void {
    set(this.fields.altitude, Math.round(state.altitude).toLocaleString('en-GB'));
    set(this.fields.lat, formatLatitude(state.lat));
    set(this.fields.lon, formatLongitude(state.lon));
    set(this.fields.speed, String(Math.round(state.speed * 3.6)));
    set(this.fields.slope, state.slope === null ? '–' : String(Math.round(state.slope)));
    this.updateCompass(state.heading);
  }

  private updateCompass(heading: number): void {
    this.compass.hidden = false;
    if (Math.abs(heading - this.shownHeading) < 0.2) return;
    this.shownHeading = heading;
    const h = ((heading % 360) + 360) % 360;
    const offset = COMPASS_SPAN * COMPASS_PX - (h + 180) * COMPASS_PX;
    this.tape.style.transform = `translateX(${offset.toFixed(1)}px)`;
    set(this.heading, formatHeading(h));
    const b = this.markerBearing;
    this.marker.hidden = b === null;
    if (b !== null) {
      const d = Math.max(-COMPASS_SPAN + 2, Math.min(COMPASS_SPAN - 2, bearingDelta(h, b)));
      this.marker.style.left = `${(COMPASS_SPAN + d) * COMPASS_PX}px`;
    }
  }
}

function set(el: HTMLElement, text: string): void {
  if (el.textContent !== text) el.textContent = text;
}
