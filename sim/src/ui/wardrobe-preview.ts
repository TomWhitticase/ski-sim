/**
 * The Wardrobe's live preview: your skier standing on a disc of snow, turning slowly (drag
 * to turn it yourself), in a small renderer of its own made when the tab opens and freed
 * when it closes. Loaded on demand, so the menu costs nothing until you open it.
 */
import {
  ACESFilmicToneMapping,
  CircleGeometry,
  Color,
  DirectionalLight,
  HemisphereLight,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  Scene,
  Vector3,
  WebGPURenderer,
} from 'three/webgpu';

import { jacketColour, type Outfit } from '../controls/outfit';
import { SkierModel } from '../controls/ski-model';
import { initialStance } from '../controls/ski-stance';

/** The narrowest width / height that shows the skis whole from the standard distance. */
const FIT_ASPECT = 0.85;

export async function createPreview(
  canvas: HTMLCanvasElement,
  outfit: Outfit,
  /** Your party colour (null: the default teal), for a jacket in the player colour. */
  player: string | null,
  /** Still on show? (The tab or hub closed: stop and free the renderer.) */
  alive: () => boolean,
): Promise<{ dispose(): void; dress(o: Outfit): void; setPlayerColour(c: string | null): void }> {
  // WebGL keeps the preview off the world's WebGPU device (a second one would compete).
  const renderer = new WebGPURenderer({ canvas, antialias: true, alpha: true, forceWebGL: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.toneMapping = ACESFilmicToneMapping;
  renderer.toneMappingExposure = 0.9;
  await renderer.init();

  const scene = new Scene();
  scene.add(new HemisphereLight(new Color(0xdfe9f5), new Color(0xb9c2cc), 1.6));
  const sun = new DirectionalLight(0xfff4e6, 2.4);
  sun.position.set(2, 4, 3);
  scene.add(sun);
  const snow = new Mesh(
    new CircleGeometry(1.1, 48),
    new MeshStandardMaterial({ color: 0xf4f7fb, roughness: 0.9 }),
  );
  snow.rotation.x = -Math.PI / 2;
  scene.add(snow);

  const camera = new PerspectiveCamera(26, 1, 0.1, 50);
  camera.position.set(0, 1.3, 5.4);
  camera.lookAt(0, 0.88, 0);
  const skier = new SkierModel();
  skier.lodViewer = camera.position;
  skier.setOutfit(outfit);
  let playerColour = player;
  skier.setJacket(player);
  scene.add(skier.root);
  const stance = { ...initialStance(), crouch: 0.15 };

  let yaw = Math.PI - 0.6; // facing you, turned a little
  let dragging: number | null = null;
  const down = (e: PointerEvent) => {
    dragging = e.clientX;
    canvas.setPointerCapture(e.pointerId);
  };
  const move = (e: PointerEvent) => {
    if (dragging === null) return;
    yaw += (e.clientX - dragging) * 0.012;
    dragging = e.clientX;
  };
  const up = () => (dragging = null);
  canvas.addEventListener('pointerdown', down);
  canvas.addEventListener('pointermove', move);
  canvas.addEventListener('pointerup', up);
  canvas.addEventListener('pointercancel', up);

  let running = true;
  let last = performance.now();
  const size = new Vector3();
  const frame = () => {
    if (!running) return;
    if (!alive()) return dispose();
    const now = performance.now();
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    if (dragging === null) yaw += dt * 0.45;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (w && h && (size.x !== w || size.y !== h)) {
      size.set(w, h, 0);
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      // Frame the whole skier, skis and all, in any shape of panel: a narrow one (an upright
      // tablet, a landscape phone's column) backs the camera off so the skis aren't cut.
      const back = 5.4 * Math.max(1, FIT_ASPECT / camera.aspect);
      camera.position.set(0, 0.88 + 0.42 * (back / 5.4), back);
      camera.lookAt(0, 0.88, 0);
      camera.updateProjectionMatrix();
    }
    skier.root.rotation.y = yaw;
    skier.root.updateMatrixWorld(true);
    skier.apply(stance);
    renderer.render(scene, camera);
    // For tests: frames drawn, and whether the body it shows is the one asked for.
    canvas.dataset.frames = String(Number(canvas.dataset.frames ?? 0) + 1);
    canvas.dataset.body = skier.human ? (skier.human.isReady ? skier.human.kind : '') : 'classic';
    canvas.dataset.jacket = jacketColour(skier.currentOutfit, playerColour) ?? 'teal';
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);

  function dispose(): void {
    if (!running) return;
    running = false;
    canvas.removeEventListener('pointerdown', down);
    canvas.removeEventListener('pointermove', move);
    canvas.removeEventListener('pointerup', up);
    canvas.removeEventListener('pointercancel', up);
    renderer.dispose();
    skier.human?.dispose();
  }
  return {
    dispose,
    dress: (o) => skier.setOutfit(o),
    setPlayerColour: (c) => {
      playerColour = c;
      skier.setJacket(c);
    },
  };
}
