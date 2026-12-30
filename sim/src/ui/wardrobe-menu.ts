import {
  BODIES,
  DEFAULT_OUTFIT,
  HEADWEAR,
  JACKETS,
  type Outfit,
  PALETTE,
  PANTS,
  PLAYER_COLOUR,
  stylesApply,
} from '../controls/outfit';
import { OptionsTab } from './options-hub';

type Choice = { value: string; label: string };
type Preview = { dispose(): void; dress(o: Outfit): void; setPlayerColour(c: string | null): void };
type Key = keyof Outfit;

/**
 * Wardrobe (Options): what your skier wears. Body (the MakeHuman woman or man, or the
 * classic code-built skier), jacket and trousers styles, headwear, and a colour for each
 * (the jacket's can follow your player colour), with a live preview of your skier turning
 * slowly (drag to turn it). Changes go out through `onChange` at once.
 */
export class WardrobeMenu extends OptionsTab {
  private outfit: Outfit;
  private readonly groups = new Map<Key, HTMLElement>();
  private readonly hint: HTMLElement;
  private preview: Preview | null = null;
  /** Your player colour in a party (null: the default teal), which the preview's jacket takes. */
  private player: string | null = null;
  private previewing: Promise<void> | null = null;

  constructor(
    el: HTMLElement,
    outfit: Outfit,
    private readonly onChange: (outfit: Outfit) => void,
  ) {
    super(el);
    this.outfit = { ...outfit };
    const body = el.querySelector<HTMLElement>('.wardrobe-choices')!;
    const add = (title: string, key: Key, choices: readonly Choice[], swatch = false) => {
      const s = document.createElement('section');
      s.className = 'option-group wardrobe-group';
      const h = document.createElement('h3');
      h.textContent = title;
      const row = document.createElement('div');
      row.className = swatch ? 'swatches' : 'setup-options';
      row.setAttribute('role', 'radiogroup');
      row.setAttribute('aria-label', title);
      row.dataset.choice = key;
      for (const c of choices) {
        const b = document.createElement('button');
        b.type = 'button';
        b.dataset.value = c.value;
        b.setAttribute('role', 'radio');
        if (swatch) {
          b.className = 'swatch';
          b.title = c.label;
          b.setAttribute('aria-label', c.label);
          if (c.value === PLAYER_COLOUR) b.classList.add('swatch-player');
          else b.style.setProperty('--swatch', c.value);
        } else {
          b.className = 'setup-option';
          b.textContent = c.label;
        }
        b.addEventListener('click', () => this.change({ ...this.outfit, [key]: c.value }));
        row.append(b);
      }
      s.append(h, row);
      body.append(s);
      this.groups.set(key, row);
      return s;
    };
    const colours = PALETTE.map((p) => ({ value: p.value, label: p.label }));
    add('Body', 'body', BODIES);
    add('Jacket', 'jacket', JACKETS);
    add(
      'Jacket colour',
      'jacketColour',
      [{ value: PLAYER_COLOUR, label: 'Your player colour' }, ...colours],
      true,
    );
    add('Trousers', 'pants', PANTS);
    add('Trousers colour', 'pantsColour', colours, true);
    add('Headwear', 'head', HEADWEAR);
    add('Helmet or hat colour', 'headColour', colours, true);
    add('Gloves', 'gloves', colours, true);
    this.hint = document.createElement('p');
    this.hint.className = 'wardrobe-hint';
    body.querySelector('[data-choice="jacket"]')!.after(this.hint);
    el.querySelector('.wardrobe-reset')?.addEventListener('click', () =>
      this.change({ ...DEFAULT_OUTFIT }),
    );
    this.hub.onShow.set(el.id, () => void this.startPreview());
    // The hub closing or another tab: the preview goes (its renderer is freed).
    this.hub.el.addEventListener('close', () => this.stopPreview());
    this.render();
  }

  /** Your party colour (null outside a party): the preview shows the jacket you'll wear. */
  setPlayerColour(colour: string | null): void {
    this.player = colour;
    this.preview?.setPlayerColour(colour);
  }

  get current(): Outfit {
    return { ...this.outfit };
  }

  private change(outfit: Outfit): void {
    this.outfit = outfit;
    this.render();
    this.preview?.dress(outfit);
    this.onChange({ ...outfit });
  }

  private render(): void {
    for (const [key, row] of this.groups) {
      for (const b of row.querySelectorAll<HTMLButtonElement>('button')) {
        const on = b.dataset.value === this.outfit[key];
        b.classList.toggle('selected', on);
        b.setAttribute('aria-checked', String(on));
      }
    }
    const apply = stylesApply(this.outfit);
    for (const b of this.groups.get('jacket')!.querySelectorAll('button'))
      b.disabled = !apply.jacket;
    for (const b of this.groups.get('pants')!.querySelectorAll('button')) b.disabled = !apply.pants;
    const suit = this.outfit.jacket === 'race' && this.outfit.body !== 'classic';
    for (const b of this.groups.get('pantsColour')!.querySelectorAll('button')) b.disabled = suit;
    this.hint.textContent =
      this.outfit.body === 'classic'
        ? 'The classic skier wears its own jacket and trousers: colours only'
        : this.outfit.jacket === 'race'
          ? 'A race suit is one piece, in the jacket colour'
          : '';
    this.hint.hidden = !this.hint.textContent;
  }

  private async startPreview(): Promise<void> {
    if (this.preview || this.previewing) return;
    const old = this.el.querySelector<HTMLCanvasElement>('.wardrobe-preview canvas');
    if (!old) return;
    // A fresh canvas each time: the last one's WebGL context was lost when its renderer was
    // freed, and a canvas never gives out a second one (the preview stayed blank on reopening).
    const canvas = old.cloneNode(false) as HTMLCanvasElement;
    delete canvas.dataset.frames;
    delete canvas.dataset.body;
    old.replaceWith(canvas);
    this.previewing = import('./wardrobe-preview')
      .then(async ({ createPreview }) => {
        const p = await createPreview(canvas, this.outfit, this.player, () => {
          const alive = this.isOpen;
          if (!alive) this.preview = null;
          return alive;
        });
        if (!this.isOpen) p.dispose();
        else this.preview = p;
      })
      .catch((e) => console.warn('wardrobe preview failed', e))
      .finally(() => (this.previewing = null));
    await this.previewing;
  }

  private stopPreview(): void {
    this.preview?.dispose();
    this.preview = null;
  }
}
