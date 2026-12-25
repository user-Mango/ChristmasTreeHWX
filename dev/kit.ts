/**
 * 开发预览工具（仅用于 dev/*.html 预览页，不进入正式构建）。
 *
 * 用法：
 *   import { createHarness } from '../dev/kit';
 *   const h = createHarness({ title: '粒子树' });
 *   const tree = new ParticleTree(h.quality);
 *   h.add(tree.object3D);
 *   h.onTick((dt, t) => tree.update(dt, t));
 *
 * URL 参数：
 *   ?q=high|medium|low     画质档位
 *   ?t=秒                  先不渲染快进指定秒数再出图（截图对比用）
 *   ?cam=方位角,极角,距离  相机位置，例如 ?cam=0.6,1.2,13
 *   ?orbit=1               缓慢环绕
 */
import type { Object3D } from 'three';
import { QUALITY_PRESETS } from '../src/core/quality';
import type { QualityPreset, QualityTier } from '../src/core/types';
import { AnimationLoop } from '../src/runtime/AnimationLoop';
import { PointerControls } from '../src/scene/PointerControls';
import { SceneManager } from '../src/scene/SceneManager';
import '../src/app.css';

export interface HarnessOptions {
  title?: string;
  quality?: QualityTier;
  orbit?: boolean;
  bloom?: boolean;
}

export interface Harness {
  readonly manager: SceneManager;
  readonly scene: SceneManager['scene'];
  readonly camera: SceneManager['camera'];
  readonly renderer: SceneManager['renderer'];
  readonly rig: SceneManager['rig'];
  readonly params: URLSearchParams;
  quality: QualityPreset;
  readonly loop: AnimationLoop;
  add(...objects: Object3D[]): void;
  onTick(fn: (dt: number, elapsed: number) => void): void;
  setQuality(tier: QualityTier): void;
}

const style = `
  #dev-hud{position:fixed;left:12px;top:12px;z-index:50;padding:8px 12px;border-radius:10px;
    background:rgba(6,12,30,.62);border:1px solid rgba(160,210,255,.18);color:#dcecff;
    font:12px/1.5 ui-monospace,Consolas,monospace;pointer-events:none;white-space:pre;backdrop-filter:blur(8px)}
  #dev-hud b{color:#ffd27a;font-weight:600}
  #dev-title{position:fixed;left:50%;bottom:14px;transform:translateX(-50%);z-index:50;color:rgba(220,236,255,.7);
    font:600 13px/1 'Segoe UI',sans-serif;letter-spacing:.14em;pointer-events:none;text-transform:uppercase}
`;

export function createHarness(options: HarnessOptions = {}): Harness {
  const params = new URLSearchParams(location.search);
  const canvas = document.createElement('canvas');
  canvas.id = 'scene';
  document.body.replaceChildren(canvas);

  const styleTag = document.createElement('style');
  styleTag.textContent = style;
  document.head.append(styleTag);

  const hud = document.createElement('div');
  hud.id = 'dev-hud';
  const title = document.createElement('div');
  title.id = 'dev-title';
  title.textContent = options.title ?? document.title;
  document.body.append(hud, title);

  const tier = (params.get('q') as QualityTier | null) ?? options.quality ?? 'high';
  const manager = new SceneManager({ canvas, quality: QUALITY_PRESETS[tier], bloom: options.bloom });
  const loop = new AnimationLoop();
  const controls = new PointerControls(canvas, manager.rig);
  controls.attach();

  const cam = params.get('cam')?.split(',').map(Number);
  if (cam && cam.length >= 3 && cam.every((n) => Number.isFinite(n))) {
    manager.rig.theta = cam[0];
    manager.rig.phi = cam[1];
    manager.rig.snapRadius(cam[2]);
  }

  const ticks: Array<(dt: number, elapsed: number) => void> = [];
  let frames = 0;
  let fpsWindowStart = performance.now();
  let fps = 0;

  const harness: Harness = {
    manager,
    scene: manager.scene,
    camera: manager.camera,
    renderer: manager.renderer,
    rig: manager.rig,
    params,
    loop,
    get quality() {
      return manager.quality;
    },
    add(...objects: Object3D[]): void {
      manager.scene.add(...objects);
    },
    onTick(fn): void {
      ticks.push(fn);
    },
    setQuality(t): void {
      manager.setQuality(QUALITY_PRESETS[t]);
    },
  };

  const resize = (): void => manager.resize(window.innerWidth, window.innerHeight);
  resize();
  window.addEventListener('resize', resize);

  let glRenderer = '';
  try {
    const gl = manager.renderer.getContext();
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    glRenderer = String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
  } catch {
    glRenderer = 'unknown';
  }
  (window as unknown as { __glRenderer: string }).__glRenderer = glRenderer;

  const orbit = params.get('orbit') === '1' || options.orbit === true;

  loop.onTick = (dt, elapsed) => {
    if (orbit) {
      manager.rig.orbit(dt * 0.05, 0);
      manager.rig.idleTimeReset();
    }
    for (const fn of ticks) fn(dt, elapsed);
    manager.rig.update(dt);
    manager.render(elapsed);

    frames++;
    const now = performance.now();
    if (now - fpsWindowStart >= 500) {
      fps = (frames * 1000) / (now - fpsWindowStart);
      frames = 0;
      fpsWindowStart = now;
      const info = manager.renderer.info;
      hud.textContent = [
    `${options.title ?? 'harness'}  fps ${fps.toFixed(0)}  ${manager.quality.tier}`,
    `粒子 ${manager.quality.treeParticles}  像素比 ${manager.renderer.getPixelRatio().toFixed(2)}`,
    `draw ${info.render.calls}  tris ${info.render.triangles}  t ${elapsed.toFixed(1)}s`,
    glRenderer.slice(0, 56),
      ].join('\n');
      (window as unknown as { __fps: number }).__fps = fps;
      (window as unknown as { __ready: boolean }).__ready = true;
    }
  };

  const skip = Number(params.get('t') ?? '0');
  if (Number.isFinite(skip) && skip > 0) loop.advance(skip);

  loop.start();
  return harness;
}
