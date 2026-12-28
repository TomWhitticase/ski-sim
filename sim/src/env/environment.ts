import { CSMShadowNode } from 'three/addons/csm/CSMShadowNode.js';
import { SkyMesh } from 'three/addons/objects/SkyMesh.js';
import { mix, normalWorld, smoothstep as smooth, uniform } from 'three/tsl';
import {
  BackSide,
  type Camera,
  Color,
  DirectionalLight,
  FogExp2,
  HemisphereLight,
  Mesh,
  MeshBasicNodeMaterial,
  type OrthographicCamera,
  type Renderer,
  type Scene,
  SphereGeometry,
  Vector3,
} from 'three/webgpu';

import {
  CLEAR_FOG_DENSITY,
  godRayColour,
  godRayStrength,
  hazeShare,
  hazeSunColour,
  type Rgb,
  skyLightColours,
  skyShare,
  weatherFogDensity,
} from '../render/look';
import { aerialHaze, HazeUniforms } from './aerial-haze';
import {
  type CascadeMap,
  cascadeDepth,
  cascadeSplits,
  cascadeStale,
  FAR_SHADOW_LAYER,
  type LightBox,
  lightBasis,
  mapFor,
  scaledBias,
  sliceBox,
  STATIC_SHADOW_LAYER,
} from './shadow-cadence';
import { SkyLight } from './sky-light';
import { type SunPosition, sunPosition } from './sun-position';
import { CLEAR, type Conditions } from './weather';

const RAD = Math.PI / 180;
/** The sun's shadow depth bias over the full `SHADOW_FAR` range (cascades scale it). */
const SHADOW_BIAS = -0.0003;
/** How much wider than CSM sizes them the cached cascades' maps are drawn. */
const CACHED_WIDEN = 1.15;
/** The deepest a cascade's shadow camera goes (m). */
const SHADOW_FAR = 80_000;

/** Unit vector toward the sun in world axes (x east, y up, z south). */
export function sunDirection({ azimuth, elevation }: SunPosition): Vector3 {
  const az = azimuth * RAD;
  const el = elevation * RAD;
  return new Vector3(Math.sin(az) * Math.cos(el), Math.sin(el), -Math.cos(az) * Math.cos(el));
}

const smoothstep = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

const SUN_NOON = new Color(0xfff6ec);
const SUN_LOW = new Color(0xffa060);
const SKY_DAY = new Color(0xa8c8f0);
const SKY_NIGHT = new Color(0x7088c8);
const FOG_DAY = new Color(0xb9d0ea);
const FOG_DUSK = new Color(0xd8a890);
const FOG_NIGHT = new Color(0x0b1220);
const GROUND = new Color(0xdfe6ee);
/** The sun light never comes from lower than this, so shadows stay sane at dusk. */
const MIN_LIGHT_ELEVATION = 2;

/**
 * Light levels for a sun elevation (degrees). The sun light fades out as the sun sets
 * and goes warm near the horizon; after dusk a dim blue "moonlight" sky light remains so
 * the slopes stay readable. Pure, so it's unit-tested.
 */
export function daylight(elevation: number) {
  const day = smoothstep(-8, 10, elevation);
  const low = 1 - smoothstep(2, 25, elevation);
  return {
    /** Directional sun intensity. */
    sun: 3.2 * smoothstep(-1, 6, elevation),
    /** 0 noon colour → 1 sunset orange. */
    warmth: low,
    /** Hemisphere sky light: 0.9 by day, 0.5 (in moonlight blue) at night. */
    ambient: 0.5 + 0.4 * day,
    day,
    /** How much the fog takes the sunset tint. */
    dusk: low * smoothstep(-6, 2, elevation),
    /** Need for artificial light (headlights): from just before sunset, full once it's down. */
    dark: 1 - smoothstep(-3, 4, elevation),
    /** Floodlit runs: on as the sun sets, full once it's down. */
    floodlights: 1 - smoothstep(-3, 3, elevation),
  };
}

const CLOUD_GREY = new Color(0xb4bac3);
const CLOUD_DARK = new Color(0x7d848f);
const WHITEOUT = new Color(0xdfe3e8);
const FOG_CLEAR_DENSITY = CLEAR_FOG_DENSITY;

/** How the weather changes the light, sky and haze. Pure, so it's unit-tested. */
export interface WeatherLook {
  /** Multiplies the sun light. */
  sun: number;
  /** Multiplies the hemisphere sky light. */
  ambient: number;
  /** 0..1: the hemisphere's ground colour toward its sky colour (no shading by facing). */
  flat: number;
  /** 0..1: the grey cloud dome over the sky. */
  dome: number;
  /** 0..1: dome, fog and sky light toward the cloud's grey/white. */
  grey: number;
  /** 0 grey overcast … 1 bright whiteout white. */
  white: number;
  /** FogExp2 density (1/m). */
  fogDensity: number;
  /** Broken cloud drawn in the sky (SkyMesh coverage). */
  cloudCoverage: number;
}

/**
 * The weather's light. `sunlit` (0..1) is whether a passing cloud is off the sun right now
 * (broken cloud lets it through some of the time).
 */
export function weatherLook(c: Conditions, sunlit = 1): WeatherLook {
  const broken = Math.min(1, c.cloud * 1.2);
  // A broken sky: the sun comes and goes; overcast: it's gone.
  const sun = (1 - c.overcast) * (1 - 0.75 * broken * (1 - sunlit));
  const flat = Math.max(c.overcast * 0.6, c.whiteout);
  // Koschmieder: 2 % contrast left at the visibility; exp² fog reaches that at 1.98 / V.
  const fogDensity = Math.max(FOG_CLEAR_DENSITY, 1.98 / c.visibility);
  return {
    sun: Math.max(0, sun),
    // Diffuse skylight from a bright overcast; the snow lights itself in a whiteout.
    ambient: 1 + 1.6 * c.overcast + 1.2 * c.whiteout,
    flat,
    dome: Math.max(smoothstep(0.35, 0.95, c.overcast) * 0.97, smoothstep(3000, 300, c.visibility)),
    grey: Math.max(c.overcast, smoothstep(20_000, 1500, c.visibility)),
    white: c.whiteout,
    fogDensity,
    cloudCoverage: c.overcast > 0.9 ? 0 : Math.min(0.9, c.cloud * 0.9),
  };
}

/** Bluebird conditions, or the weather's: sun placed for the time of day. */
export class Environment {
  sun: SunPosition;
  private readonly sky = new SkyMesh();
  private readonly sunLight = new DirectionalLight(0xfff6ec, 3.2);
  private readonly skyLight = new HemisphereLight(0xa8c8f0, GROUND, 0.9);
  private readonly fog = new FogExp2(0xb9d0ea, FOG_CLEAR_DENSITY);
  /** 0..1: how strongly floodlit runs and their masts glow (shader uniform). */
  readonly floodlights = uniform(0);
  /**
   * 0..1 luminous boost for the piste overlay (shader uniform): how dark or foggy it is,
   * so the coloured edges self-light at dusk, at night, in deep shade and in fog. Darkness
   * dominates; overcast and whiteout add a smaller amount (the lines need contrast then too).
   */
  readonly pisteGlow = uniform(0);
  /**
   * 0..1 how strongly lit windows (and a faint village glow) show through, from just before
   * sunset to full once the sun is down — the same `daylight().dark` the headlights use, so
   * buildings light up as dusk falls. Shader uniform read by the building material.
   */
  readonly windowLight = uniform(0);
  /** The grey cloud dome inside the sky: an overcast or a fog, merging with the haze. */
  private readonly dome: Mesh;
  private readonly domeHorizon = uniform(new Color());
  private readonly domeZenith = uniform(new Color());
  private readonly domeOpacity = uniform(0);
  private weather: Conditions = CLEAR;
  private sunlit = 1;
  /** The aerial haze (the scene's fog node) follows these. */
  private readonly haze = new HazeUniforms();
  /** Ambient light from an image of the sky, by day under a clear sky (null: hemisphere only). */
  private readonly skyImage: SkyLight | null;

  constructor(
    scene: Scene,
    time: Date,
    private readonly lat: number,
    private readonly lon: number,
    /**
     * Shadow budget (`render/quality.ts`): map size, cascades, how far they reach (m), and
     * how far the first, every-frame cascade reaches (m; 0: CSM's own split).
     */
    shadows = { mapSize: 2048, cascades: 3, distance: 30_000, near: 0 },
    /** For the sky light's bake; without one, the hemisphere light alone lights the shade. */
    renderer?: Renderer,
  ) {
    this.sun = sunPosition(time, lat, lon);

    const sky = this.sky;
    sky.scale.setScalar(300_000);
    sky.turbidity.value = 1.6;
    sky.rayleigh.value = 1.1;
    sky.mieCoefficient.value = 0.002;
    sky.mieDirectionalG.value = 0.85;
    sky.cloudCoverage.value = 0;
    sky.renderOrder = -1;
    sky.frustumCulled = false;
    scene.add(sky);

    // Inside the sky box, outside everything else: drawn over the sky only (terrain is
    // nearer, and depth-tested), fading to the haze colour at the horizon.
    const domeMaterial = new MeshBasicNodeMaterial({
      side: BackSide,
      transparent: true,
      depthWrite: false,
      fog: false,
    });
    const up = normalWorld.y.negate(); // back faces: the normal points in
    domeMaterial.colorNode = mix(this.domeHorizon, this.domeZenith, smooth(0, 0.5, up));
    domeMaterial.opacityNode = this.domeOpacity;
    this.dome = new Mesh(new SphereGeometry(250_000, 32, 16), domeMaterial);
    this.dome.name = 'cloud-dome';
    this.dome.frustumCulled = false;
    this.dome.renderOrder = -1;
    this.dome.visible = false;
    scene.add(this.dome);

    // Cascaded shadow maps: sharp shadows close up, coarser out to `shadows.distance`.
    // Light direction is target - position, so the target sits at the origin.
    const sunLight = this.sunLight;
    sunLight.castShadow = true;
    sunLight.shadow.mapSize.set(shadows.mapSize, shadows.mapSize);
    sunLight.shadow.bias = SHADOW_BIAS;
    sunLight.shadow.normalBias = 1.5;
    // Each cascade clones this camera; its depth range must span lightMargin plus the
    // cascade's own depth, so the 500 m default is far too short. Each cascade's is then
    // fitted to its slice as it's drawn (`fitCascade`).
    sunLight.shadow.camera.near = 1;
    sunLight.shadow.camera.far = SHADOW_FAR;
    this.nearCascade = shadows.near;
    sunLight.shadow.shadowNode = new CSMShadowNode(sunLight, {
      cascades: shadows.cascades,
      maxFar: shadows.distance,
      mode: 'custom',
      customSplitsCallback: (cascades: number, near: number, far: number, breaks: number[]) => {
        breaks.push(...cascadeSplits(cascades, near, far, shadows.near));
      },
      // Ridges well outside the view still cast long shadows into it.
      lightMargin: 6000,
    });
    scene.add(sunLight, sunLight.target);
    scene.add(this.skyLight);

    // Aerial perspective (`aerial-haze.ts`): blue, height-thinned haze on a clear day, the
    // weather's exp² fog on top. `fog` keeps the colour and density it's built from.
    scene.fog = this.fog;
    scene.fogNode = aerialHaze(this.haze);
    this.skyImage = renderer ? new SkyLight(renderer, scene) : null;
    this.setTime(time);
  }

  /** Moves the sun (sky, light, shadows) and sets light and haze for that time. */
  setTime(time: Date): void {
    this.sun = sunPosition(time, this.lat, this.lon);
    this.sky.sunPosition.value.copy(sunDirection(this.sun));
    this.sunLight.position.copy(
      sunDirection({
        azimuth: this.sun.azimuth,
        elevation: Math.max(this.sun.elevation, MIN_LIGHT_ELEVATION),
      }),
    );
    this.apply();
  }

  /**
   * The weather where the camera is (`CLEAR` for none). `sunlit` is 0..1: whether a
   * passing cloud is off the sun just now.
   */
  setWeather(conditions: Conditions, sunlit = 1): void {
    this.weather = conditions;
    this.sunlit = sunlit;
    this.apply();
  }

  /** Light levels from the sun's height and the weather. */
  private apply(): void {
    const light = daylight(this.sun.elevation);
    const look = weatherLook(this.weather, this.sunlit);
    this.sunLight.intensity = light.sun * look.sun;
    this.sunLight.color.lerpColors(SUN_NOON, SUN_LOW, light.warmth * (1 - look.grey));
    this.skyLight.intensity = light.ambient * look.ambient;
    // Cloud light: grey overcast, near-white in a whiteout; dimmed with the day.
    // Lit cloud is as bright as the snow it lights (tone mapping brings it back to white).
    const tint = this.cloudTint.lerpColors(CLOUD_GREY, WHITEOUT, look.white);
    const cloud = this.cloudColour.copy(tint).multiplyScalar(1.2 + 0.8 * look.white);
    const night = this.nightColour.lerpColors(FOG_NIGHT, cloud, light.day);
    // The sky light takes the cloud's hue, not its greyness (its intensity is `ambient`).
    const hue = tint.multiplyScalar(1 / Math.max(tint.r, tint.g, tint.b));
    this.skyLight.color.lerpColors(SKY_NIGHT, SKY_DAY, light.day).lerp(hue, look.grey * 0.8);
    this.skyLight.groundColor.lerpColors(GROUND, this.skyLight.color, look.flat);
    this.fog.color
      .lerpColors(FOG_NIGHT, FOG_DAY, light.day)
      .lerp(FOG_DUSK, light.dusk * 0.6 * (1 - look.grey))
      .lerp(night, look.grey);
    this.fog.density = look.fogDensity;
    const share = hazeShare(look.grey);
    const sun = sunDirection(this.sun);
    this.haze.share.value = share;
    this.haze.fogDensity.value = weatherFogDensity(look.fogDensity, share);
    this.haze.colour.value.copy(this.fog.color);
    this.haze.sunDir.value.copy(sun);
    this.haze.sunColour.value.setRGB(...hazeSunColour(this.sun.elevation)).multiplyScalar(look.sun);
    this.rays.direction.copy(sun);
    this.rays.colour = godRayColour(this.sun.elevation);
    this.rays.strength = godRayStrength(this.sun.elevation, look.grey, look.sun);
    if (this.skyImage) {
      // By day under a clear sky the shade is lit by the sky's image; the hemisphere light
      // keeps night (moonlight) and weather (flat light) as they were.
      const image = skyShare(this.sun.elevation, look.grey);
      this.skyImage.share = image * light.ambient * look.ambient;
      this.skyLight.intensity *= 1 - image;
      const c = this.sunLight.color;
      const i = this.sunLight.intensity;
      this.skyImage.set(sun, skyLightColours(this.sun.elevation, [c.r * i, c.g * i, c.b * i]));
    }
    this.floodlights.value = light.floodlights;
    this.windowLight.value = light.dark;
    // Luminous piste lines: mostly how dark it is, with a smaller boost from fog/overcast so
    // they keep contrast in flat light and whiteouts.
    this.pisteGlow.value = Math.min(1, Math.max(light.dark, look.grey * 0.6, look.white * 0.5));
    this.sky.cloudCoverage.value = look.cloudCoverage;
    this.sky.showSunDisc.value = look.dome > 0.85 ? 0 : 1;
    // The dome: the haze colour at the horizon, a darker cloud base overhead (less so in fog).
    this.dome.visible = look.dome > 0.01;
    this.domeOpacity.value = look.dome;
    this.domeHorizon.value.copy(this.fog.color);
    this.domeZenith.value
      .lerpColors(CLOUD_DARK, cloud, Math.max(look.white, 1 - this.weather.overcast * 0.6))
      .multiplyScalar(0.25 + 0.75 * light.day)
      .lerp(this.fog.color, smoothstep(2000, 200, this.weather.visibility));
  }

  /** Per frame: the sky follows the camera; the sky light re-bakes if the sky has changed. */
  update(camera: Camera, dt = 0): void {
    this.sky.position.copy(camera.position);
    this.dome.position.copy(camera.position);
    this.skyImage?.update(dt);
    this.updateShadows(camera);
  }

  /**
   * The god rays' sun (`render/post.ts` `setSun`): its direction, colour and 0..1 strength for
   * the sun's height and the weather (`godRayStrength`), set with the light.
   */
  readonly rays = { direction: new Vector3(0, 1, 0), colour: [1, 1, 1] as Rgb, strength: 0 };

  /** Off: every cascade, with every caster, every frame (as before; for A/B profiling). */
  cachedShadows = true;
  /** Off: every cascade's shadow camera as deep as `SHADOW_FAR` (as before; for A/B). */
  fitShadowDepth = true;
  /** Cached cascades re-rendered this frame, and how many of each since loading (profiling). */
  farCascadesDrawn = 0;
  readonly cascadeDraws: number[] = [];
  /** How far the every-frame first cascade reaches (m; 0: CSM's split). */
  private readonly nearCascade: number;
  private shadowFrame = 0;
  private readonly cascadeMaps: (CascadeMap | null)[] = [];
  private readonly corners = Array.from({ length: 8 }, () => new Vector3());
  private readonly toSun = new Vector3();
  private slicedFov = -1;
  private slicedAspect = 0;
  /** Each cascade's map width as CSM sized it (cached ones are drawn wider). */
  private readonly mapWidths: number[] = [];

  /**
   * The cached cascades (`shadow-cadence.ts`): only static casters, re-rendered once the
   * slice of the view each lights leaves its map. Their cascade lights exist once the first
   * frame has built the shadow node.
   */
  private updateShadows(camera: Camera): void {
    const node = this.sunLight.shadow.shadowNode as CSMShadowNode | null;
    const lights = node?.lights ?? [];
    this.shadowFrame++;
    this.farCascadesDrawn = 0;
    if (!node || !this.sunLight.castShadow || lights.length < 2) return;
    camera.updateMatrixWorld();
    // CSM fits its slices to the camera once; refit them when the view's shape changes (the
    // speed widening of the field of view, a resized window), or they no longer match it.
    const persp = camera as Camera & { fov?: number; aspect?: number };
    const fov = persp.fov ?? 0;
    const aspect = persp.aspect ?? 1;
    if (Math.abs(fov - this.slicedFov) > 0.25 || Math.abs(aspect - this.slicedAspect) > 1e-3) {
      if (this.slicedFov >= 0) node.updateFrustums();
      this.slicedFov = fov;
      this.slicedAspect = aspect;
      this.mapWidths.length = 0;
    }
    const toSun = this.toSun.copy(this.sunLight.position).normalize();
    const basis = lightBasis(toSun);
    const boxes = lights.map((_, i) => this.slice(node, i, camera, basis));
    if (!this.cachedShadows) {
      for (let i = 0; i < lights.length; i++) {
        lights[i]!.shadow!.autoUpdate = true;
        lights[i]!.shadow!.camera.layers.set(0);
        const box = boxes[i];
        if (box) this.fitCascade(node, i, box);
      }
      this.cascadeMaps.length = 0;
      return;
    }
    const first = boxes[0];
    if (first) this.fitCascade(node, 0, first);
    // At most one cached cascade a frame, the one drawn longest ago (a turn can make all of
    // them stale at once; drawing two in one frame was a dropped frame): the others are drawn
    // in the next frames, and their old maps are still right where they cover.
    let pick = -1;
    for (let i = 1; i < lights.length; i++) {
      const shadow = lights[i]!.shadow!;
      if (shadow.autoUpdate) {
        shadow.autoUpdate = false;
        shadow.camera.layers.set(FAR_SHADOW_LAYER);
        // The cascade after a near one also takes the static things too small for further out.
        if (i === 1 && this.nearCascade > 0) shadow.camera.layers.enable(STATIC_SHADOW_LAYER);
      }
      const map = this.cascadeMaps[i] ?? null;
      const box = boxes[i];
      if (!box || !cascadeStale(i, map, box, toSun, this.shadowFrame)) continue;
      const age = map ? this.shadowFrame - map.frame : Infinity;
      const best = this.cascadeMaps[pick];
      if (pick < 0 || age > (best ? this.shadowFrame - best.frame : Infinity)) pick = i;
    }
    if (pick > 0) {
      const shadow = lights[pick]!.shadow!;
      shadow.needsUpdate = true;
      const box = boxes[pick]!;
      const depth = this.fitCascade(node, pick, box);
      const cam = shadow.camera as OrthographicCamera;
      this.cascadeMaps[pick] = mapFor(
        box,
        cam.right - cam.left,
        shadow.mapSize.width,
        node.lightMargin,
        depth,
        toSun,
        this.shadowFrame,
      );
      this.farCascadesDrawn = 1;
      this.cascadeDraws[pick] = (this.cascadeDraws[pick] ?? 0) + 1;
    }
  }

  /** Cascade `index`'s slice of the view, in the light's frame. */
  private slice(
    node: CSMShadowNode,
    index: number,
    camera: Camera,
    basis: ReturnType<typeof lightBasis>,
  ): LightBox | null {
    const frustum = node.frustums[index];
    if (!frustum) return null;
    const { near, far } = frustum.vertices;
    for (let k = 0; k < 4; k++) {
      this.corners[k]!.copy(near[k]!).applyMatrix4(camera.matrixWorld);
      this.corners[k + 4]!.copy(far[k]!).applyMatrix4(camera.matrixWorld);
    }
    return sliceBox(this.corners, basis);
  }

  /**
   * A cascade's shadow camera only as deep as its slice of the view needs (`cascadeDepth`),
   * with the bias scaled to stay the same in metres; returns the depth. Only for a cascade
   * drawn this frame: its map is read with the matrices it was drawn with.
   */
  private fitCascade(node: CSMShadowNode, index: number, box: LightBox): number {
    const shadow = node.lights[index]!.shadow!;
    const cam = shadow.camera as OrthographicCamera;
    // A cached map is kept while the view moves and turns: drawn a little wider than its
    // slice needs, so it covers the slice for longer.
    const width = (this.mapWidths[index] ??= cam.right - cam.left) * (index ? CACHED_WIDEN : 1);
    if (Math.abs(cam.right - cam.left - width) > 1e-3) {
      cam.left = cam.bottom = -width / 2;
      cam.right = cam.top = width / 2;
      cam.updateProjectionMatrix();
    }
    // A cached map is kept while the view moves, so it reaches further than its slice.
    const slack = index === 0 ? 200 : Math.max(1000, (box.maxZ - box.minZ) * 0.25);
    const depth = this.fitShadowDepth
      ? Math.min(SHADOW_FAR, cascadeDepth(box, node.lightMargin, slack))
      : SHADOW_FAR;
    if (Math.abs(cam.far - depth) < 1) return cam.far;
    cam.far = depth;
    cam.updateProjectionMatrix();
    shadow.bias = scaledBias(SHADOW_BIAS, cam.near, SHADOW_FAR, cam.near, depth);
    return depth;
  }

  private readonly cloudTint = new Color();
  private readonly cloudColour = new Color();
  private readonly nightColour = new Color();
}
