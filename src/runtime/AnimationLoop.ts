/**
 * 渲染循环。与手势识别循环相互解耦：
 * 这里只负责每帧更新场景并渲染；手势识别由独立的循环按摄像头帧率驱动。
 *
 * 渲染帧率上限（maxFps）：摄像头开着时场景会主动限帧，把显卡让给识别——两者抢同一块显卡时
 * 两边都慢（实测：不限帧时单次推理 29.6ms，显卡 3D 占用 73%～77%；限帧后推理明显变快）。
 * 只在需要时跳帧：requestAnimationFrame 照常每拍都跑（要拿它测 vsync），到期才真正渲染。
 */
export class AnimationLoop {
  /** 每帧回调 */
  onTick: ((dt: number, elapsed: number) => void) | null = null;
  /** 页面长时间隐藏后重新可见时触发（用于避免 dt 突变造成的跳帧） */
  onResume: (() => void) | null = null;

  elapsed = 0;
  running = false;

  /** 渲染帧率上限（0 = 不限）。改动即时生效 */
  maxFps = 0;
  /** 实测的 vsync 间隔（毫秒，滑动平均）；还没测出来时为 0 */
  vsyncMs = 0;

  private frame = 0;
  /** 上一次真正渲染的时刻（0 = 还没渲染过） */
  private last = 0;
  /** 上一次 requestAnimationFrame 的时刻，只用来测 vsync */
  private lastRaf = 0;

  private readonly tick = (now: number): void => {
    if (!this.running) return;
    this.measureVsync(now);

    const interval = this.maxFps > 0 ? 1000 / this.maxFps : 0;
    if (interval > 0 && this.last !== 0) {
      // 容忍半个 vsync 的抖动。不容忍的话，165Hz 屏上 40fps 的上限会落成 33fps
      // （25ms 的间隔永远差一点点，只能等下一个 30.3ms 的格子），60Hz 屏上 45fps 会落成 30fps
      const tolerance = Math.min(this.vsyncMs * 0.5, interval * 0.25);
      if (now - this.last < interval - tolerance) {
        this.frame = requestAnimationFrame(this.tick);
        return;
      }
    }

    // 标签页被挂起后 now - last 可能很大，钳制到 50ms 保证动画连续而不是「瞬移」
    const dt = this.last === 0 ? 1 / 60 : Math.min(0.05, Math.max(0, (now - this.last) / 1000));
    this.last = now;
    this.elapsed += dt;
    this.onTick?.(dt, this.elapsed);
    this.frame = requestAnimationFrame(this.tick);
  };

  private measureVsync(now: number): void {
    if (this.lastRaf === 0) {
      this.lastRaf = now;
      return;
    }
    const interval = now - this.lastRaf;
    this.lastRaf = now;
    // 只认像是 vsync 的间隔（页签被挂起、切到后台回来时会有几秒的间隔）
    if (interval <= 0 || interval > 100) return;
    this.vsyncMs = this.vsyncMs === 0 ? interval : this.vsyncMs + (interval - this.vsyncMs) * 0.1;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.last = 0;
    this.lastRaf = 0;
    this.frame = requestAnimationFrame(this.tick);
  }

  stop(): void {
    this.running = false;
    cancelAnimationFrame(this.frame);
  }

  /** 在不渲染的情况下快进一段时间（截图 / 自动化测试用） */
  advance(seconds: number, step = 1 / 60): void {
    const n = Math.max(0, Math.min(3600, Math.round(seconds / step)));
    for (let i = 0; i < n; i++) {
      this.elapsed += step;
      this.onTick?.(step, this.elapsed);
    }
  }
}
