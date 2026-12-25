import type { PerspectiveCamera } from 'three';

/**
 * 点精灵的透视换算系数：`gl_PointSize = 世界尺寸 * viewScale / 视距`，
 * 其中 `viewScale = 0.5 * 画布像素高度 / tan(视场角 / 2)`。
 *
 * 各个粒子模块只拿到 resize 的宽高，不知道相机的视场角（竖屏时会变），
 * 所以由 SceneManager 在每次调整尺寸 / 视场角后统一写入这里，模块在着色器里直接读取。
 */
let viewScale = 600;

export function updateViewScale(bufferHeight: number, camera: PerspectiveCamera): void {
  viewScale = (0.5 * Math.max(1, bufferHeight)) / Math.tan((camera.fov * Math.PI) / 360);
}

export function getViewScale(): number {
  return viewScale;
}
