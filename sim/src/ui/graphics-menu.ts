import {
  defaultPreset,
  GRAPHICS_PRESET_LABELS,
  GRAPHICS_PRESETS_ORDER,
  graphics,
  type GraphicsOptions,
  type GraphicsPreset,
  presetFor,
  QUALITY_LEVEL_LABELS,
  QUALITY_LEVEL_ORDER,
  reloadOptionsEqual,
  setGraphicsPreset,
  SWITCH_LABELS,
  SWITCH_ORDER,
  TERRAIN_DETAIL_LABELS,
  TERRAIN_DETAIL_ORDER,
} from '../render/graphics';
import { OptionsTab } from './options-hub';

/**
 * Graphics (Options): a preset picker (Fast / Default / Fancy) over the individual graphics
 * options, so the player chooses a look in one click or tunes a single option (then the preset
 * reads "Custom"). Mirrors the Ski-setup discipline switch and the Display glass radiogroup.
 * Most options feed the renderer / shadows / terrain at world load, so a change is saved at once
 * and applied on the next world load — the panel shows an "Apply & reload" bar while one of
 * those differs from what's currently rendering. The screen effects (ambient occlusion, bloom,
 * colour grade: `LIVE_OPTIONS`) apply at once through `onChange`. Fast genuinely lightens slow
 * GPUs (terrain detail off, cheaper shadows, a 1× render-scale cap, shorter LOD, no screen
 * effects); Default runs the full look.
 */
export class GraphicsMenu extends OptionsTab {
  private readonly presetButtons: HTMLButtonElement[] = [];
  /** One group of radio buttons per option id (`data-opt`), each button tagged `data-val`. */
  private readonly optionButtons = new Map<keyof GraphicsOptions, HTMLButtonElement[]>();
  private readonly presetTag: HTMLElement;
  private readonly reloadBar: HTMLElement;
  /** The options the running world was built with (for the reload prompt). */
  private readonly rendered: GraphicsOptions;

  constructor(
    el: HTMLElement,
    private readonly mobile: boolean,
    private readonly onChange: () => void,
    private readonly onApply: () => void,
  ) {
    super(el);
    this.rendered = { ...graphics };
    const body = el.querySelector<HTMLElement>('.modal-body')!;

    // Preset picker.
    const preset = section(body, 'Preset');
    const row = document.createElement('div');
    row.className = 'option-row';
    row.innerHTML =
      '<span class="option-label">Quality<small>Fast is the cheapest look (lighter shadows, ' +
      'resolution and detail, no screen effects); Fancy the richest. Choosing one sets every option below.</small></span>' +
      '<div class="setup-options" role="radiogroup" aria-label="Graphics preset"></div>';
    const group = row.querySelector('.setup-options')!;
    for (const p of GRAPHICS_PRESETS_ORDER) {
      const b = optionButton(GRAPHICS_PRESET_LABELS[p]);
      b.dataset.preset = p;
      b.addEventListener('click', () => this.choosePreset(p));
      this.presetButtons.push(b);
      group.append(b);
    }
    preset.append(row);
    this.presetTag = document.createElement('p');
    this.presetTag.className = 'setup-hint';
    preset.append(this.presetTag);

    // Individual options.
    const options = section(body, 'Options');
    options.append(
      this.optionRow(
        'terrainDetail',
        'Terrain detail',
        'Procedural close-up rock and snow. Off is a flat surface; Ultra is the strongest, ' +
          'reaching furthest.',
        TERRAIN_DETAIL_ORDER,
        TERRAIN_DETAIL_LABELS,
      ),
      this.optionRow(
        'shadows',
        'Shadows',
        'Low drops a shadow cascade, halves the shadow resolution and pulls shadows in.',
        QUALITY_LEVEL_ORDER,
        QUALITY_LEVEL_LABELS,
      ),
      this.optionRow(
        'renderScale',
        'Resolution',
        'Low holds the render resolution at 1× (no supersampling) and lets it drop further when ' +
          'the frame rate dips.',
        QUALITY_LEVEL_ORDER,
        QUALITY_LEVEL_LABELS,
      ),
      this.optionRow(
        'viewDistance',
        'View distance',
        'How far trees and fine terrain are drawn. Low pulls them in to lighten the GPU.',
        QUALITY_LEVEL_ORDER,
        QUALITY_LEVEL_LABELS,
      ),
    );

    // Screen effects: applied at once, no reload.
    const effects = section(body, 'Effects');
    effects.append(
      this.optionRow(
        'ambientOcclusion',
        'Ambient occlusion',
        'Contact shadow where things meet the snow, in corners and under eaves. Swaps 4× ' +
          'MSAA for SMAA edge smoothing.',
        SWITCH_ORDER,
        SWITCH_LABELS,
      ),
      this.optionRow('bloom', 'Bloom', 'A soft glow round the sun.', SWITCH_ORDER, SWITCH_LABELS),
      this.optionRow(
        'colourGrade',
        'Colour grade',
        'A filmic grade (a touch more colour and contrast) and a soft vignette.',
        SWITCH_ORDER,
        SWITCH_LABELS,
      ),
      this.optionRow(
        'godRays',
        'God rays',
        'Shafts of sunlight past ridges, peaks and trees when you look toward a low sun.',
        SWITCH_ORDER,
        SWITCH_LABELS,
      ),
    );
    if (this.mobile) {
      const note = document.createElement('p');
      note.className = 'setup-hint';
      note.textContent =
        'On this device terrain detail runs a step lighter and ambient occlusion is off, to ' +
        'keep it smooth.';
      effects.append(note);
    }

    // Reload prompt (graphics options only take effect on the next world load).
    this.reloadBar = document.createElement('div');
    this.reloadBar.className = 'option-row reload-bar';
    this.reloadBar.hidden = true;
    const msg = document.createElement('span');
    msg.className = 'option-label';
    msg.textContent = 'Graphics changes apply when the map reloads.';
    const apply = document.createElement('button');
    apply.type = 'button';
    apply.className = 'btn btn-primary';
    apply.textContent = 'Apply & reload';
    apply.addEventListener('click', () => this.onApply());
    this.reloadBar.append(msg, apply);
    body.append(this.reloadBar);

    // Reset to the device's starting preset.
    const reset = el.querySelector<HTMLButtonElement>('.setup-reset');
    reset?.addEventListener('click', () => this.choosePreset(defaultPreset()));

    this.render();
  }

  /** A radiogroup row for one graphics option, over a small string enum. */
  private optionRow<K extends keyof GraphicsOptions>(
    key: K,
    label: string,
    hint: string,
    values: readonly GraphicsOptions[K][],
    labels: Record<GraphicsOptions[K] & string, string>,
  ): HTMLElement {
    const row = document.createElement('div');
    row.className = 'option-row';
    row.innerHTML =
      `<span class="option-label">${label}<small>${hint}</small></span>` +
      '<div class="setup-options" role="radiogroup"></div>';
    const group = row.querySelector('.setup-options')!;
    group.setAttribute('aria-label', label);
    const store: HTMLButtonElement[] = [];
    for (const v of values) {
      const b = optionButton(labels[v as GraphicsOptions[K] & string]);
      b.dataset.val = String(v);
      b.addEventListener('click', () => this.setOption(key, v));
      store.push(b);
      group.append(b);
    }
    this.optionButtons.set(key, store);
    return row;
  }

  private choosePreset(p: GraphicsPreset): void {
    setGraphicsPreset(p);
    this.changed();
  }

  private setOption<K extends keyof GraphicsOptions>(key: K, value: GraphicsOptions[K]): void {
    if (graphics[key] === value) return;
    graphics[key] = value;
    this.changed();
  }

  private changed(): void {
    this.onChange();
    this.render();
  }

  private render(): void {
    const active = presetFor(graphics);
    for (const b of this.presetButtons) {
      const on = b.dataset.preset === active;
      b.classList.toggle('selected', on);
      b.setAttribute('aria-checked', String(on));
    }
    for (const [key, store] of this.optionButtons) {
      for (const b of store) {
        const on = b.dataset.val === String(graphics[key]);
        b.classList.toggle('selected', on);
        b.setAttribute('aria-checked', String(on));
      }
    }
    this.presetTag.textContent = active
      ? `${GRAPHICS_PRESET_LABELS[active]} preset selected.`
      : 'Custom — one or more options differ from a preset.';
    // Show the reload prompt only once an option that needs one differs from what's on screen.
    this.reloadBar.hidden = reloadOptionsEqual(graphics, this.rendered);
  }
}

function section(body: HTMLElement, title: string): HTMLElement {
  const s = document.createElement('section');
  s.className = 'option-group';
  const h = document.createElement('h3');
  h.textContent = title;
  s.append(h);
  body.append(s);
  return s;
}

function optionButton(label: string): HTMLButtonElement {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'setup-option';
  b.setAttribute('role', 'radio');
  b.textContent = label;
  return b;
}
