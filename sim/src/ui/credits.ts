import type { Provenance } from '../resort/manifest';
import skierAssets from '../../scripts/skiers/sources.json';

interface SkierAsset {
  id: string;
  title: string;
  use?: string;
  author: string;
  licence: string;
  makehumanAsset?: number;
  url: string;
  files: Partial<Record<string, string>>;
  note?: string;
}

/**
 * The skier models' assets (`scripts/skiers/sources.json`): the MakeHuman body (CC0) and
 * each garment (CC BY 4.0: title, author, source, licence and what was changed).
 */
export function skierCredits(): {
  name: string;
  url: string;
  attribution: string;
  licence: string;
}[] {
  return (skierAssets.assets as unknown as SkierAsset[]).map((a) => {
    const source = a.files.mhclo ?? a.files.pack ?? a.url;
    const asset = a.makehumanAsset ? ` (MakeHuman community asset ${a.makehumanAsset})` : '';
    const attribution = a.makehumanAsset
      ? `“${a.title}” by ${a.author}${asset}, as the ${a.use?.toLowerCase() ?? 'clothes'}: refitted, recoloured and simplified for ski-sim`
      : `${a.title} by the ${a.author}. ${a.note ?? ''}`.trim();
    return { name: a.title, url: source, attribution, licence: a.licence };
  });
}

const LAYERS: Record<string, string> = {
  'terrain.near': 'Terrain',
  'terrain.far': 'Distant terrain',
  features: 'Lifts, pistes, buildings, peaks',
  landCover: 'Forests, rock, glaciers, lakes',
  weather: 'Weather (when on)',
};

/** Options → Data & credits: every dataset the resort was built from, with its licence. */
export function showCredits(body: HTMLElement, all: Provenance[]): void {
  // One entry per dataset (Copernicus may be both near and far terrain).
  const sources = [...new Map(all.map((p) => [p.name, p])).values()];
  body.replaceChildren(
    ...sources.map((p) => {
      const row = document.createElement('div');
      row.className = 'credit';
      row.innerHTML =
        '<span class="lab"></span><a target="_blank" rel="noopener"></a>' +
        '<p class="credit-attribution"></p><p class="credit-licence"></p>';
      const layers = all.filter((q) => q.name === p.name).map((q) => LAYERS[q.layer] ?? q.layer);
      row.querySelector('.lab')!.textContent = layers.join(' · ');
      const link = row.querySelector('a')!;
      link.href = p.url;
      link.textContent = p.name;
      row.querySelector('.credit-attribution')!.textContent = p.attribution;
      row.querySelector('.credit-licence')!.textContent = p.license;
      return row;
    }),
    ...skierCredits().map((c) => {
      const row = document.createElement('div');
      row.className = 'credit credit-skier';
      row.innerHTML =
        '<span class="lab">Skier models</span><a target="_blank" rel="noopener"></a>' +
        '<p class="credit-attribution"></p><p class="credit-licence"></p>';
      const link = row.querySelector('a')!;
      link.href = c.url;
      link.textContent = c.name;
      row.querySelector('.credit-attribution')!.textContent = c.attribution;
      row.querySelector('.credit-licence')!.textContent = c.licence;
      return row;
    }),
  );
}
