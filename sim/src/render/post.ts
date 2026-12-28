import { ao } from 'three/addons/tsl/display/GTAONode.js';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { denoise } from 'three/addons/tsl/display/DenoiseNode.js';
import { smaa } from 'three/addons/tsl/display/SMAANode.js';
import {
  dot,
  exp,
  Fn,
  float,
  getNormalFromDepth,
  If,
  int,
  interleavedGradientNoise,
  Loop,
  mix,
  pass,
  pow,
  renderOutput,
  rtt,
  screenCoordinate,
  uniform,
  smoothstep,
  uv,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';
import {
  type Camera,
  HalfFloatType,
  NearestFilter,
  type Node,
  RenderPipeline,
  type Scene,
  type TextureNode,
  Vector2,
  Vector3,
  Vector4,
  type WebGPURenderer,
} from 'three/webgpu';

import { CAMERA } from '../config';
import { AO, BLOOM, GOD_RAYS, GRADE, type LookEffects, type Rgb, sunOnScreen } from './look';

/**
 * The screen effects (`lookEffects`): with none, `render()` is the plain
 * `renderer.render(scene, camera)` (MSAA from the renderer), exactly as before. Otherwise one
 * `RenderPipeline`: the scene pass (single-sampled with AO, which can't read a multisampled
 * depth), GTAO at full resolution with its edge-aware denoise (faint occlusion dropped), god
 * rays (the sky round the sun smeared toward it at half resolution), a bloom fed only by
 * what's far brighter than sunlit snow, the colour grade, then tone mapping and sRGB, the
 * vignette and SMAA. Everything draws to the canvas, so F2 screenshots get the finished image. `configure`
 * rebuilds it live (Options → Graphics).
 */
export class PostFx {
  private pipeline: RenderPipeline | null = null;
  private effects: LookEffects | null = null;
  /** The passes' own render targets, freed when the pipeline is rebuilt. */
  private disposables: { dispose(): void }[] = [];
  /** 0..1 × the ambient occlusion (`aoStrength`: lighter in the dark, where lamps light). */
  private readonly aoStrength = uniform(1);
  /** The sun on the screen (uv, v down as the passes' textures) for the god rays. */
  private readonly raySun = uniform(new Vector2(0.5, 0.5));
  /** The rays' colour × strength × the on-screen fade (black: none, and the march is skipped). */
  private readonly rayColour = uniform(new Vector3(0, 0, 0));
  private readonly rayAspect = uniform(16 / 9);
  private readonly clip = new Vector4();
  private readonly toSun = new Vector3();
  private readonly size = new Vector2();

  constructor(
    private readonly renderer: WebGPURenderer,
    private readonly scene: Scene,
    private readonly camera: Camera,
    /** The canvas is multisampled (the renderer was made with `antialias`). */
    private readonly canvasMsaa: boolean,
  ) {}

  configure(effects: LookEffects): void {
    const e = this.effects;
    if (
      e &&
      e.post === effects.post &&
      e.ao === effects.ao &&
      e.bloom === effects.bloom &&
      e.grade === effects.grade &&
      e.godRays === effects.godRays &&
      e.smaa === effects.smaa &&
      e.samples === effects.samples
    )
      return;
    this.effects = { ...effects };
    this.pipeline?.dispose();
    for (const d of this.disposables) d.dispose();
    this.disposables = [];
    // No effects but MSAA wanted on a canvas made without it (the effects were switched off
    // live): a pipeline of just the multisampled scene pass.
    const msaaOnly = !effects.post && effects.samples > 0 && !this.canvasMsaa;
    this.pipeline = effects.post || msaaOnly ? this.build(effects) : null;
  }

  /** How strongly the AO darkens (0..1), e.g. from the daylight. */
  set occlusion(strength: number) {
    this.aoStrength.value = strength;
  }

  /**
   * The sun for the god rays, each frame: its direction (world, unit), and its colour ×
   * strength (`godRayColour` × `godRayStrength`; 0 for none). Faded as it leaves the screen
   * (`sunOnScreen`), and nothing at all behind the camera.
   */
  setSun(direction: Vector3, colour: Rgb, strength: number): void {
    if (!this.effects?.godRays) return;
    const cam = this.camera;
    const p = this.toSun.copy(direction).multiplyScalar(1e4).add(cam.position);
    const c = this.clip.set(p.x, p.y, p.z, 1).applyMatrix4(cam.matrixWorldInverse);
    c.applyMatrix4(cam.projectionMatrix);
    const size = this.renderer.getDrawingBufferSize(this.size);
    const aspect = size.x / Math.max(1, size.y);
    const sun = sunOnScreen([c.x, c.y, c.w], aspect);
    this.raySun.value.set(sun.u, 1 - sun.v);
    this.rayAspect.value = aspect;
    const k = strength * sun.fade * GOD_RAYS.strength;
    this.rayColour.value.set(colour[0] * k, colour[1] * k, colour[2] * k);
  }

  render(): void {
    if (this.pipeline) this.pipeline.render();
    else this.renderer.render(this.scene, this.camera);
  }

  private build(effects: LookEffects): RenderPipeline {
    const scenePass = pass(this.scene, this.camera, { samples: effects.samples });
    this.disposables.push(scenePass);
    let colour: Node<'vec3'> = scenePass.getTextureNode('output').rgb;
    if (effects.ao) {
      // Normals from the depth buffer, not an MRT normal target: transparent things (snow
      // flakes, glass, the guide beam) write no depth but would write their normals, and
      // GTAO then outlined every flake's quad. Only what's in the depth buffer occludes.
      const depth = scenePass.getTextureNode('depth');
      // GTAO's denoise rebuilt the normal from depth (9 depth reads) at each of its 16
      // samples a pixel, ~150 reads a pixel. The same normals, rebuilt once a pixel into a
      // texture read nearest (the texel `getNormalFromDepth` would load), cost one each.
      const projectionInverse = uniform(this.camera.projectionMatrixInverse);
      const cut = CAMERA.near / AO.far[1];
      const normals = rtt(
        Fn(() => {
          const n = vec4(0, 0, 0, 0).toVar();
          // Beyond AO's reach and in the sky: none (a zero normal, which the denoise skips).
          If(depth.r.greaterThanEqual(cut), () => {
            n.assign(
              vec4(getNormalFromDepth(uv(), depth.value as unknown as Node, projectionInverse), 1),
            );
          });
          return n;
        })(),
        null,
        null,
        { type: HalfFloatType, magFilter: NearestFilter, minFilter: NearestFilter },
      );
      this.disposables.push(normals);
      const gtao = ao(depth, normals, this.camera);
      // GTAO and its denoise skip a pixel whose depth reads 1 (they assume depth 1 is the far
      // plane; reversed-Z puts the sky at 0), so the sky and all the ground beyond AO's reach
      // (where `reach` below is 0) ran the full 16 samples for nothing. They read this view
      // of the depth instead: 1 there, the real depth elsewhere.
      const reachDepth = withinReach(depth);
      gtao.depthNode = reachDepth;
      gtao.resolutionScale = AO.resolution;
      gtao.radius.value = AO.radius;
      gtao.distanceExponent.value = 1;
      gtao.thickness.value = AO.thickness;
      gtao.scale.value = AO.scale;
      gtao.samples.value = AO.samples;
      // Raw GTAO is a per-pixel noise pattern meant to be denoised (edge-aware).
      const smoothed = denoise(gtao.getTextureNode(), depth, normals, this.camera);
      smoothed.depthNode = reachDepth;
      this.disposables.push(gtao, smoothed);
      // Reversed depth: the sky is 0, and the view distance is near / depth.
      const dist = float(CAMERA.near).div(depth.r.max(1e-9));
      const reach = smoothstep(AO.far[1], AO.far[0], dist)
        .mul(smoothstep(AO.near[0], AO.near[1], dist))
        .mul(this.aoStrength);
      // Drop faint occlusion (open slopes), keep contact shadow: 1 - max(0, occ - floor) / (1 - floor).
      const raw = (smoothed as unknown as Node<'vec4'>).r;
      const strong = float(1).sub(
        float(1)
          .sub(raw)
          .sub(AO.floor)
          .max(0)
          .div(1 - AO.floor),
      );
      const occlusion = depth.r.lessThan(1e-7).select(float(1), mix(float(1), strong, reach));
      colour = colour.mul(occlusion as Node<'float'>);
    }
    if (effects.godRays) colour = colour.add(this.godRays(scenePass.getTextureNode('depth')));
    if (effects.bloom) {
      // The sun's disc is thousands of times brighter than snow: clamp what feeds the bloom,
      // or it spreads a milky veil over the whole frame.
      const glow = bloom(
        vec4(colour.min(vec3(BLOOM.clamp)), 1),
        BLOOM.strength,
        BLOOM.radius,
        BLOOM.threshold,
      );
      this.disposables.push(glow);
      colour = colour.add(glow.rgb);
    }
    if (effects.grade) colour = grade(colour);
    // Display-referred from here: tone map and encode, then the vignette and anti-aliasing.
    let display = renderOutput(vec4(colour, 1)).rgb;
    if (effects.grade) {
      const r = uv().sub(0.5).mul(vec2(1.6, 1)).length();
      display = display.mul(
        smoothstep(1.05, 0.35, r)
          .mul(GRADE.vignette)
          .add(1 - GRADE.vignette),
      );
    }
    let out: Node = vec4(display, 1);
    if (effects.smaa) {
      const aa = smaa(out);
      this.disposables.push(aa);
      out = aa;
    }
    const pipeline = new RenderPipeline(this.renderer, out);
    pipeline.outputColorTransform = false;
    return pipeline;
  }

  /**
   * Screen-space light shafts (`GOD_RAYS`): a mask of the open sky round the sun (reversed-Z:
   * the sky's depth is 0), then each pixel marches toward the sun summing the mask, both at
   * `GOD_RAYS.resolution`. Whatever stands in front of the sky (a ridge, a peak, trees) leaves
   * dark gaps between bright shafts. Linear light to add to the scene, faded out
   * `GOD_RAYS.reach` screen heights from the sun. With the sun gone (`rayColour` black) the
   * march is skipped, so the pass is two cheap fills.
   */
  private godRays(depth: TextureNode): Node<'vec3'> {
    const sun = this.raySun;
    const aspect = this.rayAspect;
    const scale = vec2(aspect, 1);
    const active = this.rayColour.x.add(this.rayColour.y).greaterThan(0);
    const options = {
      type: HalfFloatType,
      resolutionScale: GOD_RAYS.resolution,
    };
    const mask = rtt(
      Fn(() => {
        const off = uv().sub(sun).mul(scale);
        const glow = exp(dot(off, off).div(-(GOD_RAYS.glow * GOD_RAYS.glow)));
        const sky = depth.sample(uv()).r.lessThan(1e-7);
        return vec4(sky.select(glow, float(0)), 0, 0, 1);
      })(),
      null,
      null,
      options,
    );
    const n = GOD_RAYS.samples;
    const rays = rtt(
      Fn(() => {
        const sum = float(0).toVar();
        If(active, () => {
          const p = uv().toVar();
          const step = sun
            .sub(p)
            .mul(GOD_RAYS.density / n)
            .toConst();
          // A per-pixel start offset against banding (the steps are coarse at half resolution).
          p.addAssign(step.mul(interleavedGradientNoise(screenCoordinate)));
          const w = float(1).toVar();
          Loop({ start: int(0), end: int(n), type: 'int', condition: '<' }, () => {
            sum.addAssign(mask.sample(p).r.mul(w));
            w.mulAssign(GOD_RAYS.decay);
            p.addAssign(step);
          });
          sum.divAssign(n);
        });
        return vec4(sum, 0, 0, 1);
      })(),
      null,
      null,
      options,
    );
    this.disposables.push(mask, rays);
    const d = uv().sub(sun).mul(scale).length();
    const fade = smoothstep(GOD_RAYS.reach, 0, d).mul(
      depth.sample(uv()).r.lessThan(1e-7).select(float(GOD_RAYS.sky), float(1)),
    );
    return this.rayColour.mul(rays.sample(uv()).r.mul(fade)) as Node<'vec3'>;
  }
}

/**
 * A view of the scene's depth texture for GTAO and its denoise: 1 (which they skip) for the
 * sky and anything further than `AO.far[1]`, else the depth itself. They only `sample()` it
 * (and read its texture for normals, which is the real one).
 */
function withinReach(depth: TextureNode): TextureNode {
  // Reversed depth: the view distance is near / depth.
  const cut = CAMERA.near / AO.far[1];
  const view = Object.create(depth) as TextureNode;
  view.sample = (uvNode) => {
    const d = depth.sample(uvNode).r;
    return vec4(d.lessThan(cut).select(float(1), d)) as unknown as TextureNode;
  };
  return view;
}

/** The grade (`GRADE`), in linear light before tone mapping. */
function grade(c: Node<'vec3'>): Node<'vec3'> {
  const lum = dot(c, vec3(0.2126, 0.7152, 0.0722));
  const saturated = mix(vec3(lum), c, GRADE.saturation);
  const w = smoothstep(0.02, 0.6, lum);
  const [sr, sg, sb] = GRADE.shadows;
  const [hr, hg, hb] = GRADE.highlights;
  const toned: Node<'vec3'> = saturated.mul(mix(vec3(sr, sg, sb), vec3(hr, hg, hb), w));
  // Contrast in log space about 0.18.
  return pow(toned.max(1e-5).div(0.18), float(GRADE.contrast)).mul(0.18) as Node<'vec3'>;
}
