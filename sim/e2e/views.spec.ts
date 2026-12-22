import { expect, test } from '@playwright/test';

import { answer, SCENES, withWeather } from './weather-mock';

// Fixed camera poses rendered to screenshots for visual review. Pose: lat,lon,altitude.
const VIEWS = [
  { name: 'spawn', query: '' },
  { name: 'caron-from-village', query: 'at=45.2985,6.5830,2450&heading=215&pitch=5' },
  { name: 'peclet-glacier', query: 'at=45.2900,6.5850,3100&heading=105&pitch=-5' },
  { name: 'orelle-valley', query: 'at=45.2500,6.5650,3200&heading=200&pitch=-20' },
  { name: 'mont-blanc-horizon', query: 'at=45.2632,6.5610,3210&heading=25&pitch=0' },
  { name: 'pistes-overview', query: 'at=45.3010,6.5800,2850&heading=190&pitch=-22' },
  { name: 'station-sign', query: 'at=45.295314,6.576639,2290&heading=108&pitch=-10' },
  { name: 'village-close', query: 'at=45.29700,6.58050,2335&heading=200&pitch=-6' },
  { name: 'village', query: 'at=45.3005,6.5765,2420&heading=150&pitch=-18' },
  { name: 'lifts-moraine', query: 'at=45.2770,6.5880,2750&heading=55&pitch=-12' },
  { name: 'cime-caron-cable-car', query: 'at=45.2760,6.5680,2900&heading=215&pitch=-5' },
  { name: 'arlberg-st-anton', query: 'resort=arlberg&at=47.1255,10.2720,1750&heading=305&pitch=4' },
  { name: 'arlberg-lech', query: 'resort=arlberg&at=47.1930,10.1650,2250&heading=320&pitch=-14' },
  {
    name: 'arlberg-valluga',
    query: 'resort=arlberg&at=47.1600,10.2180,2900&heading=200&pitch=-10',
  },
  {
    name: 'restaurant-krazy-kanguruh',
    query: 'resort=arlberg&at=47.129080,10.256784,1467&heading=328&pitch=-10',
  },
  {
    name: 'restaurant-mooserwirt',
    query: 'resort=arlberg&at=47.127399,10.257507,1423&heading=327&pitch=-10',
  },
  {
    name: 'restaurant-ulmer-huette',
    query: 'resort=arlberg&at=47.146937,10.208493,2299&heading=73&pitch=-12',
  },
  {
    name: 'arlberg-sonnenkopf',
    query: 'resort=arlberg&at=47.0960,10.0560,2200&heading=0&pitch=-12',
  },
  // Airfields (pipeline/airfields.py): Courchevel's altiport (537 m, up to 18.6%) from the
  // approach below its bottom (22) end, from its level top, and its threshold paint close
  // up; Méribel's; the Courchevel heliport's pads; Val Thorens' heliport on the snow; a
  // windsock.
  { name: 'airfield-courchevel-approach', query: 'at=45.40096,6.63968,1965&heading=224&pitch=-3' },
  { name: 'airfield-courchevel-top', query: 'at=45.39560,6.63235,2011&heading=44&pitch=-8' },
  {
    name: 'airfield-courchevel-markings',
    query: 'at=45.39952,6.63778,1975&heading=224&pitch=-45',
  },
  { name: 'airfield-meribel', query: 'at=45.41081,6.57540,1716&heading=155&pitch=-4' },
  // A groomed snow runway (the Val Thorens altisurface): snow and edge markers, no paint.
  { name: 'airfield-val-thorens', query: 'at=45.28185,6.56690,2452&heading=93&pitch=-10' },
  { name: 'helipad-courchevel', query: 'at=45.39470,6.63770,2025&heading=320&pitch=-30' },
  // Close over the pads on the heliport's tarmac: no flicker where the two meet.
  { name: 'helipad-courchevel-close', query: 'at=45.39430,6.63700,2018&heading=330&pitch=-35' },
  { name: 'helipad-val-thorens', query: 'at=45.29550,6.56500,2136&heading=35&pitch=-35' },
  { name: 'windsock-courchevel', query: 'at=45.39699,6.63322,2006&heading=0&pitch=8' },
  // A rail in the Tétras snow park above Val Thorens: on legs, off the snow.
  { name: 'park-rail', query: 'at=45.289038,6.573435,2422.7&heading=90&pitch=-18' },
  {
    name: 'paradiski-arc-1950',
    query: 'resort=paradiski&at=45.5700,6.8250,2150&heading=60&pitch=-8',
  },
  {
    name: 'paradiski-aiguille-rouge',
    query: 'resort=paradiski&at=45.5540,6.8440,3260&heading=40&pitch=-10',
  },
  {
    name: 'paradiski-vanoise-express',
    query: 'resort=paradiski&at=45.5510,6.7680,2050&heading=262&pitch=-14',
  },
  {
    name: 'paradiski-plagne-centre',
    query: 'resort=paradiski&at=45.5030,6.6700,2150&heading=40&pitch=-12',
  },
  // Chamonix, sector by sector, then the high-mountain lifts and the lidar's edges (where
  // RGE ALTI takes over in Switzerland and Italy).
  { name: 'chamonix-spawn', query: 'resort=chamonix' },
  {
    name: 'chamonix-grands-montets',
    query: 'resort=chamonix&at=45.9840,6.9150,2250&heading=125&pitch=-8',
  },
  {
    name: 'chamonix-brevent',
    query: 'resort=chamonix&at=45.9200,6.8800,2100&heading=310&pitch=-8',
  },
  { name: 'chamonix-flegere', query: 'resort=chamonix&at=45.9330,6.8700,2200&heading=20&pitch=-8' },
  {
    name: 'chamonix-aiguille-du-midi',
    query: 'resort=chamonix&at=45.8812,6.8925,3830&heading=232&pitch=-6',
  },
  {
    name: 'chamonix-panoramic',
    query: 'resort=chamonix&at=45.8560,6.9200,3650&heading=322&pitch=-4',
  },
  { name: 'chamonix-le-tour', query: 'resort=chamonix&at=45.9950,6.9300,2300&heading=55&pitch=-8' },
  {
    name: 'chamonix-les-houches',
    query: 'resort=chamonix&at=45.9000,6.8150,1800&heading=235&pitch=-8',
  },
  {
    name: 'chamonix-swiss-edge',
    query: 'resort=chamonix&at=46.0250,6.9400,2700&heading=60&pitch=-12',
  },
  {
    name: 'chamonix-italian-edge',
    query: 'resort=chamonix&at=45.8600,6.9100,3700&heading=150&pitch=-12',
  },
  // Close-up terrain detail (terrain-material.ts, config.TERRAIN_DETAIL): eye height on an
  // off-piste roll looking down at the near snow — the procedural 3-D detail normals, snow
  // grain, micro-relief and snow pack should give it texture instead of a flat white blob.
  // The mid-view checks the detail has faded out cleanly (no tiling or shimmer) at range.
  {
    name: 'terrain-closeup',
    query: 'resort=chamonix&at=45.9490,6.8620,2014.6&heading=150&pitch=-28',
  },
  {
    name: 'terrain-midview',
    query: 'resort=chamonix&at=45.9380,6.8550,1961.2&heading=90&pitch=-14',
  },
  // Tignes – Val d'Isère: the spawn, Tignes le Lac and its lake, the Grande Motte glacier,
  // and Val d'Isère village under Bellevarde.
  { name: 'tignes-spawn', query: 'resort=tignes-val-disere' },
  {
    name: 'tignes-le-lac',
    query: 'resort=tignes-val-disere&at=45.4610,6.8980,2350&heading=60&pitch=-14',
  },
  {
    name: 'tignes-grande-motte',
    query: 'resort=tignes-val-disere&at=45.4420,6.8950,3100&heading=190&pitch=-12',
  },
  {
    name: 'val-disere-village',
    query: 'resort=tignes-val-disere&at=45.4560,6.9900,2150&heading=240&pitch=-14',
  },
  // Le Grand Domaine: Valmorel's village and Saint-François-Longchamp under the Col de la
  // Madeleine.
  {
    name: 'grand-domaine-valmorel',
    query: 'resort=grand-domaine&at=45.4560,6.4380,1700&heading=40&pitch=-12',
  },
  {
    name: 'grand-domaine-st-francois',
    query: 'resort=grand-domaine&at=45.4050,6.3700,1900&heading=80&pitch=-12',
  },
  // Off-piste on the snow: the Pylônes freeride itineraries at Grands Montets, dashed.
  {
    name: 'chamonix-freeride-dashes',
    query: 'resort=chamonix&at=45.94036,6.94993,3500&heading=40&pitch=-25',
  },
  // Land cover: Méribel's forests (pistes and lift lines cut through them), a skier's-eye
  // view under the trees, and the Vanoise glaciers.
  { name: 'meribel-forest', query: 'at=45.3890,6.5700,1700&heading=120&pitch=-5' },
  { name: 'forest-floor', query: 'at=45.3890,6.5700,1502&heading=120&pitch=0' },
  { name: 'courchevel-tree-line', query: 'at=45.4050,6.6300,1950&heading=200&pitch=-10' },
  { name: 'glaciers', query: 'at=45.2700,6.6600,3300&heading=120&pitch=-15' },
  // One overview per resort added from config alone (Copernicus terrain outside France).
  { name: 'romme-alpin', query: 'resort=romme-alpin&at=60.3700,15.4000,650&heading=10&pitch=-12' },
  { name: 'niseko-annupuri', query: 'resort=niseko&at=42.8500,140.7200,700&heading=295&pitch=-6' },
  {
    name: 'zermatt-matterhorn',
    query: 'resort=zermatt&at=45.9830,7.7600,3300&heading=255&pitch=-4',
  },
  {
    name: 'whistler-blackcomb',
    query: 'resort=whistler-blackcomb&at=50.1350,-122.9200,1500&heading=200&pitch=-10',
  },
  { name: 'park-city', query: 'resort=park-city&at=40.6650,-111.4750,2500&heading=230&pitch=-10' },
  {
    name: 'snow-space-flachau',
    query: 'resort=snow-space-salzburg&at=47.3650,13.3900,1500&heading=185&pitch=-10',
  },
  {
    name: 'oberstdorf-fellhorn',
    query: 'resort=oberstdorf-kleinwalsertal&at=47.3700,10.2500,1800&heading=220&pitch=-10',
  },
  {
    name: 'garmisch-zugspitze',
    query: 'resort=garmisch-zugspitze&at=47.4700,11.0600,2200&heading=235&pitch=-5',
  },
  {
    name: 'grandvalira-soldeu',
    query: 'resort=grandvalira&at=42.5950,1.6900,2600&heading=200&pitch=-12',
  },
  {
    name: 'portes-du-soleil-avoriaz',
    query: 'resort=portes-du-soleil&at=46.1650,6.7450,2200&heading=40&pitch=-12',
  },
  {
    name: 'verbier-mont-fort',
    query: 'resort=verbier-4-vallees&at=46.0960,7.2280,2200&heading=110&pitch=-6',
  },
  { name: 'st-moritz', query: 'resort=st-moritz&at=46.4900,9.8600,2300&heading=300&pitch=-8' },
  {
    name: 'ischgl-idalp',
    query: 'resort=ischgl-samnaun&at=47.0250,10.2850,2400&heading=150&pitch=-10',
  },
  { name: 'soelden', query: 'resort=soelden&at=46.9750,11.0200,2000&heading=240&pitch=-6' },
  { name: 'les-2-alpes', query: 'resort=les-2-alpes&at=45.0300,6.1100,2200&heading=150&pitch=-8' },
  // On-mountain signposts (signposts/signposts.ts): the default "hybrid" set — a blue
  // board at a lift top, arm-blades in each run's colour at a fork and lift bottom.
  {
    name: 'sign-fingerpost-fork',
    query: 'resort=les-2-alpes&at=45.010725,6.108724,2056.7&heading=46.6&pitch=-1',
  },
  {
    name: 'sign-lift-bottom',
    query: 'resort=les-2-alpes&at=45.006670,6.119627,1696&heading=167.3&pitch=-1',
  },
  {
    name: 'sign-lift-top-board',
    query: 'resort=romme-alpin&at=60.383780,15.402185,390.9&heading=118.7&pitch=-0.9',
  },
  // Close up (4 m) at a 3 Vallées fork: the resort's shared sign atlas is shrunk to ~15%, so
  // this checks the nearest signs' full-resolution copy (signposts/near-atlas.ts).
  {
    name: 'sign-close-3v-fork',
    query: 'at=45.297266,6.506401,2772.2&heading=305.6&pitch=-2',
  },
  {
    name: 'sign-marker-numbered',
    query: 'resort=romme-alpin&at=60.384078,15.403326,388.7&heading=17.7&pitch=-1&signs=marker',
  },
  {
    name: 'sella-ronda-sella',
    query: 'resort=sella-ronda&at=46.5650,11.7800,2600&heading=120&pitch=-8',
  },
  {
    name: 'kitzbuehel-hahnenkamm',
    query: 'resort=kitzbuehel&at=47.4500,12.3700,1900&heading=240&pitch=-8',
  },
  {
    name: 'st-moritz-corvatsch',
    query: 'resort=st-moritz&at=46.4600,9.8500,3200&heading=210&pitch=-10',
  },
  { name: 'alpe-dhuez', query: 'resort=alpe-dhuez&at=45.0750,6.0400,2300&heading=70&pitch=-8' },
  { name: 'vail', query: 'resort=vail&at=39.6550,-106.3700,3000&heading=180&pitch=-10' },
  {
    name: 'jackson-hole',
    query: 'resort=jackson-hole&at=43.5800,-110.7900,2500&heading=270&pitch=-6',
  },
  {
    name: 'jungfrau-grindelwald',
    query: 'resort=jungfrau&at=46.6147,8.0368,1563&heading=18&pitch=-8',
  },
  { name: 'laax-flims', query: 'resort=laax&at=46.8298,9.2962,1599&heading=290&pitch=-8' },
  { name: 'davos', query: 'resort=davos-klosters&at=46.7978,9.8089,2039&heading=124&pitch=-8' },
  { name: 'saas-fee', query: 'resort=saas-fee&at=46.1166,7.9326,2282&heading=196&pitch=-8' },
  { name: 'cortina', query: 'resort=cortina&at=46.5407,12.1253,1727&heading=104&pitch=-8' },
  { name: 'courmayeur', query: 'resort=courmayeur&at=45.7812,6.9852,1708&heading=292&pitch=-8' },
  {
    name: 'crans-montana',
    query: 'resort=crans-montana&at=46.2980,7.4631,2005&heading=16&pitch=-8',
  },
  { name: 'livigno', query: 'resort=livigno&at=46.5440,10.1295,2328&heading=125&pitch=-8' },
  {
    name: 'madonna-di-campiglio',
    query: 'resort=madonna-di-campiglio&at=46.2325,10.8148,2013&heading=112&pitch=-8',
  },
  { name: 'kronplatz', query: 'resort=kronplatz&at=46.7025,11.9427,1702&heading=244&pitch=-8' },
  { name: 'via-lattea', query: 'resort=via-lattea&at=44.9449,6.8831,2485&heading=325&pitch=-8' },
  {
    name: 'via-lattea-montgenevre',
    query: 'resort=via-lattea&at=44.9200,6.7500,2300&heading=250&pitch=-8',
  },
  {
    name: 'zillertal-mayrhofen',
    query: 'resort=zillertal-3000&at=47.1581,11.8747,1151&heading=299&pitch=-8',
  },
  {
    name: 'zillertal-hintertux',
    query: 'resort=zillertal-3000&at=47.1000,11.6900,2300&heading=230&pitch=-8',
  },
  { name: 'stubai-glacier', query: 'resort=stubai&at=47.0000,11.1500,2900&heading=240&pitch=-8' },
  {
    name: 'engelberg-titlis',
    query: 'resort=engelberg-titlis&at=46.8268,8.4026,1504&heading=176&pitch=-8',
  },
  { name: 'bansko', query: 'resort=bansko&at=41.8150,23.4700,1900&heading=200&pitch=-8' },
  // Lift stations up close: a detachable chair's hood, a fixed-grip bullwheel, a gondola hall.
  {
    name: 'station-chair-detachable',
    query: 'at=45.34308,6.57994,2403&heading=135&pitch=-8',
  },
  { name: 'station-chair-fixed', query: 'at=45.32557,6.53075,1662&heading=4&pitch=-8' },
  { name: 'station-gondola', query: 'at=45.273097,6.605492,2820&heading=118&pitch=-6' },
  // Lift crossings: one line passes over the other on a pair of taller towers.
  { name: 'crossing-moutiere', query: 'at=45.29289,6.56499,2134&heading=239&pitch=0' },
  // Moraine's bottom station, set into a building in Val Thorens: the walkway to its door.
  { name: 'station-moraine-bottom', query: 'at=45.287546,6.583018,2354&heading=76&pitch=-4' },
  // Crossings beside a station (once left alone): Plein Sud over Cairn, Mont de la Chambre
  // over Sunny Express, Chenus over Loze.
  { name: 'crossing-plein-sud', query: 'at=45.298041,6.576651,2302&heading=45&pitch=-2' },
  { name: 'crossing-chambre', query: 'at=45.319308,6.555960,2257&heading=45&pitch=-2' },
  { name: 'crossing-chenus', query: 'at=45.413214,6.629542,1817&heading=45&pitch=-2' },
  // Crossings an exit angle once held short (the other tower makes up the rest): TC10
  // Tarter over TSF4 Pi de Migdia, Totalp over Furka Zipper.
  {
    name: 'crossing-grandvalira-tarter',
    query: 'resort=grandvalira&at=42.568876,1.642786,2096&heading=37&pitch=-3',
  },
  {
    name: 'crossing-davos-totalp',
    query: 'resort=davos-klosters&at=46.848921,9.824171,2218&heading=130&pitch=-3',
  },
  // Lines meeting at their stations, not crossing: left as they are.
  {
    name: 'stations-salzburg-kogelalm',
    query: 'resort=snow-space-salzburg&at=47.324872,13.346581,1882&heading=14&pitch=-10',
  },
  {
    name: 'stations-engelberg-rugisbalm',
    query: 'resort=engelberg-titlis&at=46.851694,8.362425,903&heading=195&pitch=-23',
  },
  {
    name: 'stations-verbier-ours',
    query: 'resort=verbier-4-vallees&at=46.180516,7.367020,2168&heading=213&pitch=-39',
  },
  // Rope sag, side on: a long chairlift span (Becca, 195 m, 4.3 m of sag) and a gondola
  // span (Télécabine d'Orelle, 306 m, 8.4 m), carriers riding down into the dip.
  { name: 'lift-sag-chair', query: 'at=45.327757,6.560274,2402&heading=340&pitch=2' },
  { name: 'lift-sag-gondola', query: 'at=45.239545,6.564279,2311&heading=114&pitch=3' },
  { name: 'tower-chair', query: 'at=45.33980,6.57504,2644&heading=297&pitch=2' },
  { name: 'tower-gondola', query: 'at=45.28142,6.59322,2528&heading=199&pitch=2' },
  // Snow parks: VT Park's halfpipe from below and the side, and Open Park's meandering lines.
  { name: 'park-halfpipe', query: 'at=45.27925,6.57367,2511&heading=136&pitch=-4' },
  { name: 'park-halfpipe-side', query: 'at=45.27908,6.57497,2544&heading=226&pitch=-18' },
  { name: 'park-lines', query: 'at=45.35213,6.57983,2301&heading=170&pitch=-22' },
];

for (const view of VIEWS) {
  test(view.name, async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));

    // Views are of the 3 Vallées unless they pick a resort.
    const resort = view.query.includes('resort=') ? '' : 'resort=les-3-vallees&';
    await page.goto(`/?${resort}${view.query}`);
    await page.waitForFunction(() => (window.__sim?.frames ?? 0) > 30, null, { timeout: 90_000 });
    // Hide the start overlay so the scene is visible.
    await page.evaluate(() => document.body.classList.add('flying'));
    await page.waitForTimeout(500);
    await page.screenshot({ path: `test-results/views/${view.name}.png` });

    expect(errors).toEqual([]);
  });
}

test('snowmobile', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  // On the sled in the chase view, parked on a gentle piste below the village (the low altitude drops it onto the snow).
  await page.addInitScript(() => {
    localStorage.setItem('ski-sim.mode', 'sled');
    localStorage.setItem('ski-sim.view', 'chase');
    Object.defineProperty(Document.prototype, 'pointerLockElement', {
      get: () => document.querySelector('#scene'),
    });
  });
  await page.goto('/?resort=les-3-vallees&at=45.29515,6.58412,2000&heading=300&pitch=-12');
  await page.waitForFunction(() => (window.__sim?.frames ?? 0) > 30, null, { timeout: 90_000 });
  await page.evaluate(() => document.body.classList.add('flying'));
  // Swing the chase camera round to a three-quarter view from the front.
  await page.evaluate(() =>
    document.dispatchEvent(new MouseEvent('mousemove', { movementX: -1300 } as MouseEventInit)),
  );
  await page.waitForTimeout(500);
  await page.screenshot({ path: 'test-results/views/snowmobile.png' });
  expect(errors).toEqual([]);
});

test('snowmobile-night', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  // 22:00, clock paused: the headlight lights the piste ahead.
  await page.addInitScript(() => {
    localStorage.setItem('ski-sim.mode', 'sled');
    localStorage.setItem('ski-sim.view', 'chase');
    localStorage.setItem('ski-sim.time-of-day', JSON.stringify({ seconds: 22 * 3600, rate: 0 }));
  });
  await page.goto('/?resort=les-3-vallees&at=45.29515,6.58412,2000&heading=140&pitch=-8');
  await page.waitForFunction(() => (window.__sim?.frames ?? 0) > 30, null, { timeout: 90_000 });
  await page.evaluate(() => document.body.classList.add('flying'));
  await page.waitForTimeout(500);
  await page.screenshot({ path: 'test-results/views/snowmobile-night.png' });
  expect(errors).toEqual([]);
});

test('labels for places behind the camera stay hidden', async ({ page }) => {
  // Facing NNE from Cime de Caron: the Orelle sector (Rocher Blanc, Télécabine d'Orelle)
  // is directly behind.
  await page.goto('/?resort=les-3-vallees&at=45.2632,6.5610,3210&heading=25&pitch=0');
  await page.waitForFunction(() => (window.__sim?.frames ?? 0) > 30, null, { timeout: 90_000 });
  const shown = await page.locator('#labels .label:not([hidden]) .label-name').allTextContents();
  expect(shown).toContain('Mont Blanc / Monte Bianco');
  expect(shown).not.toContain('Rocher Blanc');
  expect(shown).not.toContain("Télécabine d'Orelle");
});

test('signposts load and the readout shows the sign ahead', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  // 12 m back from a three-way fork, facing it.
  await page.goto('/?resort=les-2-alpes&at=45.010725,6.108724,2056.7&heading=46.6&pitch=-1');
  await page.waitForFunction(() => (window.__sim?.frames ?? 0) > 30, null, { timeout: 90_000 });
  const stats = await page.evaluate(
    () => (window.__sim as unknown as { signposts: { stats: { faces: number } } }).signposts.stats,
  );
  expect(stats.faces).toBeGreaterThan(0);
  // The fork 12 m ahead has its text redrawn at full resolution.
  const near = await page.evaluate(
    () => (window.__sim as unknown as { signposts: { near: number[] } }).signposts.near,
  );
  expect(near.length).toBeGreaterThan(0);
  // The readout names the sign ahead (within 45 m, in front).
  const hint = page.locator('#signpost-hint');
  await expect(hint).toBeVisible();
  expect(await hint.locator('.sh-row').count()).toBeGreaterThan(0);
  expect(errors).toEqual([]);
});

// Weather (C) set directly, Open-Meteo mocked (weather-mock.ts): clear, overcast, in
// cloud, heavy snow, blizzard and rain at 11:00, from above Val Thorens and on skis on a
// piste (the low altitude puts you on the snow). HUD and labels off: the scene alone.
for (const [name, hours] of Object.entries(SCENES)) {
  test(`weather-${name}`, async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
    await withWeather(page, '2023-01-15', (url) => answer(url, hours));
    for (const [suffix, pose] of [
      ['', 'at=45.2985,6.5830,2450&heading=215&pitch=5'],
      ['-slope', 'at=45.2830,6.5760,2000&heading=27&pitch=-6'],
    ] as const) {
      if (suffix) await page.evaluate(() => localStorage.setItem('ski-sim.mode', 'ski'));
      await page.goto(`/?resort=les-3-vallees&${pose}`);
      await page.waitForFunction(() => (window.__sim?.frames ?? 0) > 30, null, {
        timeout: 90_000,
      });
      await page.evaluate(() => document.body.classList.add('flying'));
      // The weather has arrived and the snow has filled its box.
      await page.waitForFunction(
        () =>
          (window.__sim as unknown as { weather: { status: string } }).weather.status === 'ready',
      );
      await page.waitForTimeout(1200);
      await page.screenshot({ path: `test-results/views/weather-${name}${suffix}.png` });
    }
    expect(errors).toEqual([]);
  });
}
