import {
  cameraPosition,
  dot,
  exp,
  float,
  Fn,
  mix,
  output,
  positionWorld,
  pow,
  uniform,
  vec3,
  vec4,
} from 'three/tsl';
import { Color, Vector3 } from 'three/webgpu';

import { HAZE } from '../render/look';

/** What the haze follows, set by `Environment` whenever the light or the weather changes. */
export class HazeUniforms {
  readonly sunDir = uniform(new Vector3(0, 1, 0));
  /** The warm forward lobe's colour (`hazeSunColour`). */
  readonly sunColour = uniform(new Color());
  /** The horizon / fog colour (`Environment`'s fog colour). */
  readonly colour = uniform(new Color());
  /** 0..1: the clear-sky aerial perspective's share (`hazeShare`). */
  readonly share = uniform(1);
  /** The exp² fog density laid on top (`weatherFogDensity`, 1/m). */
  readonly fogDensity = uniform(0);
}

/**
 * Aerial perspective as the scene's fog node: per-channel extinction (Rayleigh, so distant
 * ranges go blue and lose contrast) plus a neutral aerosol haze, both thinning with height and
 * integrated along the ray (a valley 40 km off is hazier than a summit at the same range). The
 * in-scattered light is paler than the horizon colour, with a warm lobe toward the sun. The
 * weather's exp² fog (visibility, whiteout, in cloud) is laid on top exactly as before, and as
 * the weather greys the sky the aerial part hands over to it (`share`).
 */
export function aerialHaze(u: HazeUniforms) {
  const rayleigh = vec3(...HAZE.rayleigh);
  const mie = float(HAZE.mie);
  /** Mean density over the ray, relative to sea level, for an exponential atmosphere. */
  const meanDensity = (height: number) => {
    const h0 = cameraPosition.y;
    const k = positionWorld.y.sub(h0).div(height);
    // (1 - e^-k) / k, → 1 as k → 0.
    const avg = k.abs().lessThan(1e-3).select(float(1), exp(k.negate()).oneMinus().div(k));
    return exp(h0.div(-height)).mul(avg);
  };
  return Fn(() => {
    const toPoint = positionWorld.sub(cameraPosition);
    const d = toPoint.length();
    const view = toPoint.div(d.max(1e-3));
    const tau = rayleigh
      .mul(meanDensity(HAZE.rayleighHeight))
      .add(vec3(mie.mul(meanDensity(HAZE.mieHeight))))
      .mul(d)
      .mul(u.share);
    // Only part of the extinction is per channel: in full, bright surfaces far off (a sea of
    // cloud, sunlit snow) lost their blue to the haze and went tan. The blue is the light's.
    const tc = exp(tau.negate());
    const t = mix(vec3(tc.x.add(tc.y).add(tc.z).div(3)), tc, HAZE.chroma);
    const cosSun = dot(view, u.sunDir).max(0);
    const lobe = pow(cosSun, 12).mul(HAZE.lobe[0]).add(pow(cosSun, 96).mul(HAZE.lobe[1]));
    const c = u.colour;
    const grey = vec3(c.r.mul(0.2126).add(c.g.mul(0.7152)).add(c.b.mul(0.0722)));
    const light = mix(c, grey, HAZE.pale).mul(HAZE.inscatter).add(u.sunColour.mul(lobe));
    const aerial = output.rgb.mul(t).add(light.mul(t.oneMinus()));
    const fd = u.fogDensity.mul(d);
    const fog = exp(fd.mul(fd).negate()).oneMinus();
    return vec4(mix(aerial, c, fog), output.a);
  })();
}
