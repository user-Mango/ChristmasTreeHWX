import type { CameraRig } from './CameraRig';
import type { NdcPoint } from '../core/types';

export type PressPhase = 'start' | 'move' | 'end';

/**
 * 鼠标 / 触摸备用操作（手势不可用时的兜底）：
 *   拖动 = 旋转场景    滚轮 / 双指捏合 = 缩放    单指轻点 = 点选
 *
 * 业务方可以设置 `capture`：按下时返回 true 表示「这次按压归我处理」
 * （例如鼠标按住了某张照片卡片要拖动它），轨道控制就不会介入。
 */
export class PointerControls {
  enabled = true;
  /** 每次指针移动（无论是否按下）都会回调，用于悬停高亮 */
  onHover: ((point: NdcPoint) => void) | null = null;
  /** 按下并抬起、且期间几乎没有位移时触发 */
  onTap: ((point: NdcPoint) => void) | null = null;
  /** 按下时返回 true 即捕获这次按压，之后 move / end 都回调这里 */
  capture: ((point: NdcPoint, phase: PressPhase) => boolean) | null = null;

  private readonly canvas: HTMLElement;
  private readonly rig: CameraRig;
  private readonly pointers = new Map<number, { x: number; y: number; startX: number; startY: number }>();
  private captured = false;
  private lastPinchDistance = 0;
  private readonly bound = {
    down: (e: PointerEvent) => this.onPointerDown(e),
    move: (e: PointerEvent) => this.onPointerMove(e),
    up: (e: PointerEvent) => this.onPointerUp(e),
    cancel: (e: PointerEvent) => this.onPointerUp(e),
    wheel: (e: WheelEvent) => this.onWheel(e),
  };

  constructor(canvas: HTMLElement, rig: CameraRig) {
    this.canvas = canvas;
    this.rig = rig;
  }

  attach(): void {
    const c = this.canvas;
    c.addEventListener('pointerdown', this.bound.down);
    c.addEventListener('pointermove', this.bound.move);
    c.addEventListener('pointerup', this.bound.up);
    c.addEventListener('pointercancel', this.bound.cancel);
    c.addEventListener('wheel', this.bound.wheel, { passive: false });
    c.style.touchAction = 'none';
  }

  detach(): void {
    const c = this.canvas;
    c.removeEventListener('pointerdown', this.bound.down);
    c.removeEventListener('pointermove', this.bound.move);
    c.removeEventListener('pointerup', this.bound.up);
    c.removeEventListener('pointercancel', this.bound.cancel);
    c.removeEventListener('wheel', this.bound.wheel);
    this.pointers.clear();
  }

  private toNdc(e: PointerEvent): NdcPoint {
    const rect = this.canvas.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1,
      y: -(((e.clientY - rect.top) / Math.max(1, rect.height)) * 2 - 1),
    };
  }

  private pinchDistance(): number {
    const [a, b] = [...this.pointers.values()];
    return Math.hypot(a.x - b.x, a.y - b.y);
  }

  private onPointerDown(e: PointerEvent): void {
    const point = this.toNdc(e);
    if (this.capture && this.capture(point, 'start')) {
      this.captured = true;
      this.canvas.classList.add('dragging');
      this.canvas.setPointerCapture?.(e.pointerId);
      return;
    }
    if (!this.enabled) return;
    this.pointers.set(e.pointerId, { ...point, startX: point.x, startY: point.y });
    this.rig.dragging = true;
    this.rig.idleTimeReset();
    if (this.pointers.size === 2) this.lastPinchDistance = this.pinchDistance();
    this.canvas.classList.add('dragging');
    this.canvas.setPointerCapture?.(e.pointerId);
  }

  private onPointerMove(e: PointerEvent): void {
    const point = this.toNdc(e);
    if (this.captured) {
      this.capture?.(point, 'move');
      return;
    }
    this.onHover?.(point);
    const prev = this.pointers.get(e.pointerId);
    if (!prev || !this.enabled) return;

    if (this.pointers.size >= 2) {
      // 双指：距离变化 = 缩放，中点位移 = 旋转
      prev.x = point.x;
      prev.y = point.y;
      const distance = this.pinchDistance();
      if (this.lastPinchDistance > 0) this.rig.zoom(distance / this.lastPinchDistance);
      this.lastPinchDistance = distance;
      return;
    }
    this.rig.orbit(point.x - prev.x, point.y - prev.y);
    prev.x = point.x;
    prev.y = point.y;
  }

  private onPointerUp(e: PointerEvent): void {
    if (this.captured) {
      this.capture?.(this.toNdc(e), 'end');
      this.captured = false;
      this.canvas.classList.remove('dragging');
      return;
    }
    const prev = this.pointers.get(e.pointerId);
    this.pointers.delete(e.pointerId);
    if (!prev) return;
    if (this.pointers.size === 0) {
      this.rig.dragging = false;
      this.canvas.classList.remove('dragging');
      const moved = Math.hypot(prev.x - prev.startX, prev.y - prev.startY);
      if (moved < 0.012) this.onTap?.(this.toNdc(e));
    } else if (this.pointers.size === 1) {
      this.lastPinchDistance = 0;
    }
  }

  private onWheel(e: WheelEvent): void {
    if (!this.enabled) return;
    e.preventDefault();
    this.rig.zoom(Math.exp(-e.deltaY * 0.0012));
  }
}
