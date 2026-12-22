import { dot, float, Fn, max, mix, positionLocal, pow, smoothstep, uniform } from 'three/tsl';
import {
  BackSide,
  Color,
  Mesh,
  MeshBasicNodeMaterial,
  PMREMGenerator,
  type RenderTarget,
  type Renderer,
  Scene,
  SphereGeometry,
  Vector3,
} from 'three/webgpu';

import { type Rgb, SKY_GLOW_POWER, type SkyLightColours } from '../render/look';

/** Re-bake when the sun has moved this far (rad, ~0.6°) or a colour this much. */
const SUN_MOVE = 0.01;
const COLOUR_MOVE = 0.01;
/** At most this many bakes a second (a ×600 clock moves the sun ~2.5° a second). */
const MIN_INTERVAL = 0.25;
/** The PMREM's cube face size: plenty for diffuse light and snow's rough reflections. */
const SIZE = 128;

/**
 * Ambient light from the sky (image-based): a small scene of a clear sky gradient, a bright
 * aureole round the sun and a sunlit snowfield below the horizon, prefiltered (PMREM) into
 * `scene.environment`. Shade then takes the sky's colour by facing (bluer toward the zenith,
 * brighter toward the sun's side, lit from below by the snow) and snow reflects the sky at
 * grazing angles. Baked into one reused render target, so materials never recompile; only
 * re-baked when the sun or the colours move (`MIN_INTERVAL` apart at most).
 */
export class SkyLight {
  private readonly pmrem: PMREMGenerator;
  private readonly bakeScene = new Scene();
  private readonly zenith = uniform(new Color());
  private readonly horizon = uniform(new Color());
  private readonly glow = uniform(new Color());
  private readonly ground = uniform(new Color());
  private readonly sun = uniform(new Vector3(0, 1, 0));
  private target: RenderTarget | null = null;
  private readonly baked = { sun: new Vector3(), colours: [] as number[] };
  private dirty = true;
  private sinceBake = Infinity;

  constructor(
    renderer: Renderer,
    private readonly scene: Scene,
  ) {
    this.pmrem = new PMREMGenerator(renderer);
    const material = new MeshBasicNodeMaterial({ side: BackSide, fog: false });
    material.colorNode = Fn(() => {
      const dir = positionLocal.normalize();
      const up = dir.y;
      const sky = mix(this.horizon, this.zenith, pow(up.max(0), 0.6)).add(
        this.glow.mul(pow(max(dot(dir, this.sun), 0), float(SKY_GLOW_POWER))),
      );
      // The snowfield, a little paler toward the horizon where it meets the haze.
      const snow = mix(this.ground, this.horizon.mul(0.9), smoothstep(-0.25, 0, up).mul(0.3));
      return mix(snow, sky, smoothstep(-0.02, 0.02, up));
    })();
    this.bakeScene.add(new Mesh(new SphereGeometry(10, 32, 16), material));
    scene.environmentIntensity = 0;
  }

  /** New sun direction and colours (cheap: the bake waits for `update`). */
  set(sun: Vector3, colours: SkyLightColours): void {
    this.sun.value.copy(sun);
    this.zenith.value.setRGB(...colours.zenith);
    this.horizon.value.setRGB(...colours.horizon);
    this.glow.value.setRGB(...colours.glow);
    this.ground.value.setRGB(...colours.ground);
    const flat = [colours.zenith, colours.horizon, colours.glow, colours.ground].flat();
    const moved =
      this.baked.sun.distanceTo(sun) > SUN_MOVE ||
      flat.some((v, i) => Math.abs(v - (this.baked.colours[i] ?? Infinity)) > COLOUR_MOVE);
    if (moved) this.dirty = true;
  }

  /** How much of the ambient light is the sky image (0 hands it all to the hemisphere). */
  set share(share: number) {
    // PMREM irradiance is π × the image; the colours are in hemisphere-light units.
    this.scene.environmentIntensity = share / Math.PI;
  }

  /** Per frame: re-bake if the sky has changed enough and the last bake isn't too recent. */
  update(dt: number): void {
    this.sinceBake += dt;
    if (!this.dirty || this.sinceBake < MIN_INTERVAL) return;
    this.dirty = false;
    this.sinceBake = 0;
    this.baked.sun.copy(this.sun.value);
    const c = (v: Color): Rgb => [v.r, v.g, v.b];
    this.baked.colours = [
      c(this.zenith.value),
      c(this.horizon.value),
      c(this.glow.value),
      c(this.ground.value),
    ].flat();
    this.target = this.pmrem.fromScene(this.bakeScene, 0, 0.1, 100, {
      size: SIZE,
      renderTarget: this.target,
    });
    this.scene.environment = this.target.texture;
  }
}
