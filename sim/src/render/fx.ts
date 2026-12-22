/**
 * Dev-only look prototypes for the visual-style report (issue #19), switched on with
 * `?fx=` (see `fx-flags.ts`). Loaded with a dynamic import only when a flag is set, so the
 * normal render path (`renderer.render(scene, camera)`) and the production bundle are
 * untouched. Everything here is a prototype: tuned by eye on the 3 Vallées at 11:00 and at
 * golden hour, not hardened for weather, night or mobile.
 */
import { ao } from 'three/addons/tsl/display/GTAONode.js';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { denoise } from 'three/addons/tsl/display/DenoiseNode.js';
import { fxaa } from 'three/addons/tsl/display/FXAANode.js';
import { smaa } from 'three/addons/tsl/display/SMAANode.js';
import { SkyMesh } from 'three/addons/objects/SkyMesh.js';
import {
  cameraPosition,
  colorToDirection,
  directionToColor,
  dot,
  exp,
  float,
  Fn,
  fract,
  mix,
  mrt,
  normalView,
  output,
  pass,
  positionWorld,
  pow,
  renderOutput,
  sample,
  screenCoordinate,
  sin,
  smoothstep,
  uniform,
  uv,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';
import {
  ACESFilmicToneMapping,
  AgXToneMapping,
  BackSide,
  Color,
  type FogExp2,
  type HemisphereLight,
  Mesh,
  MeshBasicNodeMaterial,
  NeutralToneMapping,
  type Node,
  type PerspectiveCamera,
  PMREMGenerator,
  RenderPipeline,
  type RenderTarget,
  Scene,
  SphereGeometry,
  Vector3,
  type WebGPURenderer,
} from 'three/webgpu';

import { CAMERA } from '../config';
import { type Environment, sunDirection } from '../env/environment';
import { FX, fxOn, fxValue } from './fx-flags';

/** Clear-sky exp² density in `Environment`: anything above it is weather. */
const CLEAR_DENSITY = 0.000011;

export class LookFx {
  private readonly pipeline: RenderPipeline | null = null;
  private readonly sunDir = uniform(new Vector3(0, 1, 0));
  private readonly sunColour = uniform(new Color(1, 1, 1));
  private readonly fogColour = uniform(new Color());
  private readonly fogDensity = uniform(CLEAR_DENSITY);
  /** Sky-light image: a second, cloudless sky with a snowfield below, prefiltered. */
  private readonly ibl: {
    pmrem: PMREMGenerator;
    scene: Scene;
    sky: SkyMesh;
    target: RenderTarget | null;
    lastSun: Vector3;
    hemi: HemisphereLight[];
  } | null = null;

  constructor(
    private readonly renderer: WebGPURenderer,
    private readonly scene: Scene,
    private readonly camera: PerspectiveCamera,
    private readonly environment: Environment,
  ) {
    const exposure = fxValue('exp', NaN);
    if (fxOn('aces')) renderer.toneMapping = ACESFilmicToneMapping;
    if (fxOn('agx')) {
      renderer.toneMapping = AgXToneMapping;
      renderer.toneMappingExposure = 0.9;
    }
    if (fxOn('neutral')) {
      renderer.toneMapping = NeutralToneMapping;
      renderer.toneMappingExposure = 0.72;
    }
    if (Number.isFinite(exposure)) renderer.toneMappingExposure = exposure;

    if (fxOn('aerial')) this.scene.fogNode = this.aerialFog();
    if (fxOn('ibl')) this.ibl = this.createIbl();

    const post = ['ao', 'nomsaa', 'bloom', 'grade', 'vignette', 'grain', 'smaa', 'fxaa'].some(fxOn);
    if (post) this.pipeline = this.createPipeline();
  }

  /**
   * Aerial perspective: per-channel extinction (Rayleigh, so distant ranges go blue) plus a
   * neutral haze, both thinning with height (8 km and 1.2 km scale heights) and integrated
   * along the ray, so a valley 40 km off is hazier than a summit at the same range. The
   * in-scattered light is the horizon sky's colour, with a warm forward lobe toward the sun.
   * Weather fog (density above the clear-sky value) is laid on top as before.
   */
  private aerialFog() {
    const strength = fxValue('aerial', 1);
    const inscatter = fxValue('haze', 1.5);
    const { sunDir, sunColour, fogColour, fogDensity } = this;
    // Sea-level coefficients (1/m): Rayleigh at 680/550/440 nm and a clean-alpine aerosol.
    const rayleigh = vec3(5.8e-6, 13.5e-6, 33.1e-6).mul(strength);
    const mie = float(4e-6 * strength);
    /** Mean density over the ray, relative to sea level, for an exponential atmosphere. */
    const meanDensity = (scale: number) => {
      const h0 = cameraPosition.y;
      const dh = positionWorld.y.sub(h0);
      const k = dh.div(scale);
      // (1 - e^-k) / k, → 1 as k → 0.
      const avg = k.abs().lessThan(1e-3).select(float(1), exp(k.negate()).oneMinus().div(k));
      return exp(h0.div(-scale)).mul(avg);
    };
    return Fn(() => {
      const toPoint = positionWorld.sub(cameraPosition);
      const d = toPoint.length();
      const view = toPoint.div(d);
      const tau = rayleigh
        .mul(meanDensity(8000))
        .add(vec3(mie.mul(meanDensity(1200))))
        .mul(d);
      const t = exp(tau.negate());
      // Henyey-Greenstein-ish forward lobe toward the sun for the aerosol part.
      const cosSun = dot(view, sunDir).max(0);
      const lobe = pow(cosSun, 12).mul(0.12).add(pow(cosSun, 96).mul(0.35));
      // Haze is paler than the sky's blue: part white, part the horizon colour.
      const horizon = mix(
        fogColour,
        vec3(fogColour.r.mul(0.2126).add(fogColour.g.mul(0.7152)).add(fogColour.b.mul(0.0722))),
        0.4,
      );
      const light = horizon.mul(inscatter).add(sunColour.mul(lobe));
      const aerial = output.rgb.mul(t).add(light.mul(t.oneMinus()));
      // Weather: the old exp² fog for whatever density is above the clear sky's.
      const extra = fogDensity.sub(CLEAR_DENSITY).max(0).mul(d);
      const fog = exp(extra.mul(extra).negate()).oneMinus();
      return vec4(mix(aerial, fogColour, fog), output.a);
    })();
  }

  private createIbl() {
    const pmrem = new PMREMGenerator(this.renderer);
    const scene = new Scene();
    const sky = new SkyMesh();
    sky.scale.setScalar(50);
    // Hazier than the visible sky: the light it gives is whiter (a deep-blue Preetham zenith
    // turned all the snow cyan), as real skylight on snow reads.
    sky.turbidity.value = fxValue('turbidity', 6);
    sky.rayleigh.value = fxValue('rayleigh', 0.45);
    sky.mieCoefficient.value = 0.004;
    sky.mieDirectionalG.value = 0.8;
    sky.cloudCoverage.value = 0;
    // The sun's own light is the directional light; keep its disc out of the sky light.
    sky.showSunDisc.value = 0;
    scene.add(sky);
    // A sunlit snowfield below the horizon: what lights the undersides and walls.
    const ground = new MeshBasicNodeMaterial({ side: BackSide, fog: false });
    const snowLight = uniform(new Color(0.5, 0.52, 0.56));
    ground.colorNode = snowLight;
    const lower = new Mesh(
      new SphereGeometry(40, 32, 16, 0, Math.PI * 2, Math.PI / 2 + 0.02, Math.PI / 2),
      ground,
    );
    scene.add(lower);
    scene.userData.snowLight = snowLight;
    const hemi: HemisphereLight[] = [];
    this.scene.traverse((o) => {
      if ((o as HemisphereLight).isHemisphereLight) hemi.push(o as HemisphereLight);
    });
    this.scene.environmentIntensity = fxValue('ibl', 0.5);
    return { pmrem, scene, sky, target: null, lastSun: new Vector3(), hemi };
  }

  private createPipeline(): RenderPipeline {
    const renderer = this.renderer;
    // GTAO can't read a multisampled depth buffer: with AO the scene renders without MSAA
    // (pair it with `smaa`). `nomsaa` does the same without AO, to measure AO alone.
    const scenePass = pass(
      this.scene,
      this.camera,
      fxOn('ao') || fxOn('nomsaa') ? { samples: 0 } : {},
    );
    let colour: Node<'vec3'> = scenePass.getTextureNode('output').rgb;
    if (fxOn('ao')) {
      scenePass.setMRT(mrt({ output, normal: directionToColor(normalView) }));
      const normal = scenePass.getTextureNode('normal');
      const depth = scenePass.getTextureNode('depth');
      const normalDir = sample((at: Node<'vec2'>) => colorToDirection(normal.sample(at)));
      const gtao = ao(depth, normalDir, this.camera);
      gtao.resolutionScale = 0.5;
      gtao.radius.value = fxValue('aoRadius', 2.5);
      gtao.distanceExponent.value = 1;
      gtao.thickness.value = fxValue('aoThick', 2);
      gtao.scale.value = fxValue('ao', 1.3);
      gtao.samples.value = 16;
      // Edge-aware blur: raw GTAO is a per-pixel noise pattern meant to be denoised.
      const smoothed = denoise(gtao.getTextureNode(), depth, normalDir, this.camera);
      // Reversed depth: the sky is 0 (GTAO doesn't skip it), and view distance is near/depth.
      // AO is for contact and crevices close by; the 4 m terrain far off only gets noise.
      const dist = float(CAMERA.near).div(depth.r.max(1e-9));
      const reach = smoothstep(fxValue('aoFar', 500), 80, dist);
      const sky = depth.r.lessThan(1e-7);
      const occlusion = sky.select(
        float(1),
        mix(float(1), (smoothed as unknown as Node<'vec4'>).r, reach),
      );
      colour = colour.mul(occlusion);
    }
    if (fxOn('bloom')) {
      // The sky's sun disc is thousands of times brighter than snow: clamp what feeds the
      // bloom, or it spreads a milky veil over the whole frame.
      const glow = bloom(
        vec4(colour.min(vec3(fxValue('bloomClamp', 12))), 1),
        fxValue('bloom', 0.12),
        fxValue('bloomRadius', 0.25),
        fxValue('bloomThreshold', 3),
      );
      colour = colour.add(glow.rgb);
    }
    if (fxOn('grade')) colour = grade(colour);
    // Display-referred from here: tone map and encode, then lens effects and AA.
    let display = renderOutput(vec4(colour, 1)).rgb;
    if (fxOn('vignette')) {
      const r = uv().sub(0.5).mul(vec2(1.6, 1)).length();
      display = display.mul(
        smoothstep(1.05, 0.35, r)
          .mul(fxValue('vignette', 0.22))
          .add(1 - fxValue('vignette', 0.22)),
      );
    }
    if (fxOn('grain')) {
      const n = fract(sin(dot(screenCoordinate.xy, vec2(12.9898, 78.233))).mul(43758.5453));
      display = display.add(n.sub(0.5).mul(fxValue('grain', 0.025)));
    }
    let out: Node = vec4(display, 1);
    if (fxOn('smaa')) out = smaa(out);
    else if (fxOn('fxaa')) out = fxaa(out);
    const pipeline = new RenderPipeline(renderer, out);
    pipeline.outputColorTransform = false;
    return pipeline;
  }

  /** Per frame, before `render`: follow the sun and the haze. */
  update(): void {
    const sun = sunDirection(this.environment.sun);
    this.sunDir.value.copy(sun);
    const fog = this.scene.fog as FogExp2 | null;
    if (fog) {
      this.fogColour.value.copy(fog.color);
      this.fogDensity.value = fog.density;
    }
    // Sun colour for the haze lobe: white high, orange low, gone below the horizon.
    const el = this.environment.sun.elevation;
    const warm = Math.min(1, Math.max(0, (25 - el) / 23));
    const up = Math.min(1, Math.max(0, (el + 1) / 7));
    this.sunColour.value.setRGB(1, 0.92 - 0.3 * warm, 0.82 - 0.5 * warm).multiplyScalar(1.2 * up);
    if (this.ibl) this.updateIbl(sun);
  }

  private updateIbl(sun: Vector3): void {
    const ibl = this.ibl!;
    for (const h of ibl.hemi) h.visible = false;
    // A low sun's warm light should win over the (still bright blue) sky, as at golden hour.
    const el = this.environment.sun.elevation;
    const high = Math.min(1, Math.max(0, (el - 3) / 25));
    this.scene.environmentIntensity = fxValue('ibl', 0.5) * (0.45 + 0.55 * high);
    if (ibl.target && ibl.lastSun.distanceTo(sun) < 0.005) return;
    ibl.lastSun.copy(sun);
    ibl.sky.sunPosition.value.copy(sun);
    // The snowfield's brightness follows the sun's height (lit snow, albedo ~0.9).
    const lit = (Math.max(0, sun.y) * 0.9 + 0.12) * fxValue('bounce', 1.8);
    (ibl.scene.userData.snowLight as { value: Color }).value.setRGB(
      0.6 * lit,
      0.61 * lit,
      0.63 * lit,
    );
    ibl.target?.dispose();
    ibl.target = ibl.pmrem.fromScene(ibl.scene, 0.04, 0.1, 200);
    this.scene.environment = ibl.target.texture;
  }

  render(): void {
    if (this.pipeline) this.pipeline.render();
    else this.renderer.render(this.scene, this.camera);
    if (fxOn('gpu')) this.timeGpu();
  }

  /** `?fx=gpu`: GPU time per frame (ms) from timestamp queries, for the report's costs. */
  readonly gpuMs: number[] = [];
  private gpuFrames = 0;
  private gpuBusy = false;
  private timeGpu(): void {
    this.gpuFrames++;
    if (this.gpuBusy) return;
    this.gpuBusy = true;
    const frames = this.gpuFrames;
    this.gpuFrames = 0;
    void this.renderer.resolveTimestampsAsync('render').then((ms) => {
      if (typeof ms === 'number' && frames > 0) this.gpuMs.push(ms / frames);
      if (this.gpuMs.length > 600) this.gpuMs.shift();
      this.gpuBusy = false;
    });
  }
}

/**
 * A filmic grade in linear light: a touch more saturation, slightly cool shadows and warm
 * highlights (the split every outdoor game uses), and contrast round mid-grey.
 */
function grade(c: Node<'vec3'>): Node<'vec3'> {
  const sat = fxValue('sat', 1.08);
  const contrast = fxValue('contrast', 1.08);
  const lum = dot(c, vec3(0.2126, 0.7152, 0.0722));
  const saturated = mix(vec3(lum), c, sat);
  const w = smoothstep(0.02, 0.6, lum);
  const toned = saturated.mul(mix(vec3(0.99, 1.0, 1.02), vec3(1.035, 1.0, 0.955), w));
  // Contrast in log space about 0.18.
  return pow(toned.max(1e-5).div(0.18), vec3(contrast)).mul(0.18);
}

export function describeFx(): string {
  return [...FX.flags, ...[...FX.values].map(([k, v]) => `${k}=${v}`)].join(',');
}
