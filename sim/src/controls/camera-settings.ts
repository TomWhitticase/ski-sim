/** Player camera preferences, adjusted in the settings menu (O) and kept in localStorage. */
export interface CameraSettings {
  /** Vertical field of view in first person (degrees): wider, as you're the camera. */
  fovFirst: number;
  /** Vertical field of view in third person (degrees). */
  fovThird: number;
  /** Extra field of view at full speed when skiing or sledding (degrees; 0 = off). */
  speedFov: number;
  /** Mouse look sensitivity (× the default). */
  sensitivity: number;
  invertY: boolean;
  /** Third-person camera distance (× each mode's default). */
  chaseDistance: number;
  /**
   * Camera motion skiing in third person (0 = off, the default; 1 = full): the chase camera
   * lags the skier's acceleration, rolls a little into the lean and shakes faintly at speed.
   * Off by default, as camera roll makes some players motion-sick.
   */
  cameraMotion: number;
  /**
   * What flies a plane or helicopter on a desktop: the mouse as the stick (the arrow keys
   * work too), or the arrow keys alone, the mouse then only looking round.
   */
  flyWith: 'mouse' | 'arrows';
}

export const DEFAULT_CAMERA: Readonly<CameraSettings> = {
  fovFirst: 85,
  fovThird: 70,
  speedFov: 10,
  sensitivity: 1,
  invertY: false,
  chaseDistance: 1,
  cameraMotion: 0,
  flyWith: 'mouse',
};

type NumericKey = Exclude<keyof CameraSettings, 'invertY' | 'flyWith'>;

export const CAMERA_RANGES: Record<NumericKey, { min: number; max: number; step: number }> = {
  fovFirst: { min: 50, max: 120, step: 1 },
  fovThird: { min: 50, max: 110, step: 1 },
  speedFov: { min: 0, max: 20, step: 1 },
  sensitivity: { min: 0.2, max: 3, step: 0.05 },
  chaseDistance: { min: 0.6, max: 2.5, step: 0.05 },
  cameraMotion: { min: 0, max: 1, step: 0.05 },
};

const KEY = 'ski-sim.camera';

/** The live settings every controller reads (mutated in place by the menu). */
export const cameraSettings: CameraSettings = { ...DEFAULT_CAMERA };

/** Keep numbers within range and fall back to defaults for anything missing or invalid. */
export function sanitizeCamera(raw: unknown): CameraSettings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const out = { ...DEFAULT_CAMERA };
  for (const key of Object.keys(CAMERA_RANGES) as NumericKey[]) {
    const v = r[key];
    if (typeof v === 'number' && Number.isFinite(v)) {
      const { min, max } = CAMERA_RANGES[key];
      out[key] = Math.min(max, Math.max(min, v));
    }
  }
  if (typeof r.invertY === 'boolean') out.invertY = r.invertY;
  if (r.flyWith === 'mouse' || r.flyWith === 'arrows') out.flyWith = r.flyWith;
  return out;
}

export function loadCamera(storage: Pick<Storage, 'getItem'>): CameraSettings {
  try {
    return Object.assign(
      cameraSettings,
      sanitizeCamera(JSON.parse(storage.getItem(KEY) ?? 'null')),
    );
  } catch {
    return Object.assign(cameraSettings, DEFAULT_CAMERA);
  }
}

export function saveCamera(storage: Pick<Storage, 'setItem'>): void {
  storage.setItem(KEY, JSON.stringify(cameraSettings));
}

/** Keyboard stick: full deflection after this long held (s), and back to centre on release. */
export const KEY_STICK = { rampTime: 0.6, reverse: 3, centre: 0.25 };

/**
 * One axis of a stick moved by two keys: held, it moves toward full deflection (full over
 * ~0.6 s, three times as fast when reversing), so a tap is a small correction; let go, it
 * springs back to centre in ~0.25 s. `dir` is -1, 0 or +1.
 */
export function keyStick(current: number, dir: number, dt: number): number {
  if (dir === 0) {
    const step = dt / KEY_STICK.centre;
    return Math.abs(current) <= step ? 0 : current - Math.sign(current) * step;
  }
  const reversing = current * dir < 0;
  const rate = (reversing ? KEY_STICK.reverse : 1) / KEY_STICK.rampTime;
  return Math.max(-1, Math.min(1, current + dir * rate * dt));
}
