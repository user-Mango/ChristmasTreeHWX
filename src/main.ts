import '@fontsource/playfair-display/900.css';
import './app.css';
import { App } from './app/App';
import type { QualityTier } from './core/types';

/**
 * 脚本加载期间页面上挂着一块「正在加载 / 打不开怎么办」的说明（index.html 里的 #boot）。
 * 应用起来之后把它撤掉；出错时也要先撤掉，否则它会把错误提示盖住。
 */
function dismissBoot(): void {
  document.getElementById('boot')?.remove();
}

function showFatal(message: string): void {
  dismissBoot();
  const root = document.getElementById('ui-root');
  if (!root) return;
  const panel = document.createElement('div');
  panel.setAttribute('role', 'alert');
  panel.style.cssText =
    'position:fixed;inset:0;display:grid;place-items:center;padding:24px;pointer-events:auto;' +
    'color:#eaf2ff;font:16px/1.7 "Microsoft YaHei",sans-serif;text-align:center;background:#02040f';
  panel.textContent = message;
  root.replaceChildren(panel);
}

const canvas = document.getElementById('scene') as HTMLCanvasElement | null;
const uiRoot = document.getElementById('ui-root');
if (!canvas || !uiRoot) {
  showFatal('页面结构不完整，请刷新后重试。');
} else {
  const params = new URLSearchParams(location.search);
  const qualityParam = params.get('q');
  const quality: QualityTier | undefined =
    qualityParam === 'low' || qualityParam === 'medium' || qualityParam === 'high' ? qualityParam : undefined;
  // ?renderfps=N 改摄像头开着时的渲染帧率上限（0 = 不限）：对比手感、排查卡顿时用
  const renderFpsParam = params.get('renderfps');
  const renderFps = renderFpsParam === null ? undefined : Number(renderFpsParam);
  // ?tracker=inline 强制在主线程推理（默认在后台线程）
  const trackerParam = params.get('tracker');
  const tracker = trackerParam === 'inline' || trackerParam === 'worker' ? trackerParam : undefined;
  const app = new App({ canvas, uiRoot, skipIntro: params.has('skipIntro'), quality, renderFps, tracker });
  app.start().then(
    () => dismissBoot(),
    (error: unknown) => {
      console.error(error);
      showFatal('无法启动三维场景：当前浏览器或设备可能不支持 WebGL。\n请使用最新版 Chrome / Edge，并在设置中开启硬件加速后重试。');
    },
  );
}
