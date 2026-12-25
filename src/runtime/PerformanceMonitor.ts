import { QUALITY_PRESETS, nextTier } from '../core/quality';
import type { QualityPreset, QualityTier } from '../core/types';

/** 不限帧时：低于它就降档、高于它才升档 */
const LOW_FPS = 34;
const HIGH_FPS = 57;
/** 限帧时：低于上限的这个比例才算「带不动」 */
const CAP_LOW_RATIO = 0.82;

/**
 * 帧率监测 + 自适应画质。
 *
 * 规则（带迟滞，避免在阈值附近反复切换）：
 *   - 连续 3.5 秒低于 34 FPS 且不是最低档 → 降一档；
 *   - 连续 8 秒高于 57 FPS 且不是最高档 → 升一档；
 *   - 升档后 20 秒内又触发降档，说明该档位此设备带不动，记为「封顶」，本次运行不再升回去。
 *
 * 摄像头开着时渲染会主动限帧（有手时 35 帧/秒）。那是**故意的**，不是「跑不动」：
 * 所以判定阈值跟着上限走（低于上限的 82% 才算掉帧），否则一开摄像头就会被降档到低画质。
 */
export class PerformanceMonitor {
  fps = 60;
  /** 帧时间滑动平均（毫秒） */
  frameMs = 16.7;
  /** 本次运行出现过的最低 1 秒平均帧率 */
  minFps = Infinity;

  onTierChange: ((tier: QualityTier) => void) | null = null;

  /** 帧率低于这个值就降档（随渲染上限变化） */
  lowFps = LOW_FPS;
  /** 帧率高于这个值才升档 */
  highFps = HIGH_FPS;

  private readonly samples: number[] = [];
  private lowSince = -1;
  private highSince = -1;
  private lastChangeAt = -1;
  private cappedTier: QualityTier | null = null;
  /** 最近一次自动升档的时刻（-1 表示本次运行还没有升过档） */
  private upgradedAt = -1;
  private now = 0;
  private auto: boolean;
  private _preset: QualityPreset;

  constructor(initial: QualityPreset, options: { auto?: boolean } = {}) {
    this._preset = initial;
    this.auto = options.auto !== false;
  }

  get preset(): QualityPreset {
    return this._preset;
  }

  get tier(): QualityTier {
    return this._preset.tier;
  }

  get isAuto(): boolean {
    return this.auto;
  }

  get capped(): QualityTier | null {
    return this.cappedTier;
  }

  /** 手动切换档位（手动模式不自动升降） */
  setPreset(preset: QualityPreset, auto = false): void {
    this._preset = preset;
    this.auto = auto;
    this.lowSince = this.highSince = -1;
    this.lastChangeAt = this.now;
  }

  /** 回到自动模式：从当前档位开始重新评估 */
  setAuto(): void {
    this.auto = true;
    this.lastChangeAt = this.now;
  }

  sample(dt: number, capFps = 0): void {
    const ms = dt * 1000;
    this.now += dt;
    this.frameMs += (ms - this.frameMs) * 0.06;
    this.fps = 1000 / Math.max(0.01, this.frameMs);
    if (this.now > 2) this.minFps = Math.min(this.minFps, this.fps);
    this.applyThresholds(capFps);

    this.samples.push(this.fps);
    if (this.samples.length > 30) this.samples.shift();
    const avg = this.samples.reduce((a, b) => a + b, 0) / this.samples.length;
    if (this.samples.length < 30) return;

    // 刚切换过档位时留出稳定时间
    if (this.now - this.lastChangeAt < 4) return;

    if (avg < this.lowFps) {
      if (this.lowSince < 0) this.lowSince = this.now;
      this.highSince = -1;
      if (this.auto && this.now - this.lowSince > 3.5 && this._preset.tier !== 'low') {
        // 升档后没多久就又撑不住：说明这个档位该设备确实带不动，本次运行不再尝试
        if (this.upgradedAt >= 0 && this.now - this.upgradedAt < 20) this.cappedTier = this._preset.tier;
        this.switchTo(nextTier(this._preset.tier, -1));
      }
    } else if (avg > this.highFps) {
      if (this.highSince < 0) this.highSince = this.now;
      this.lowSince = -1;
      const upper = nextTier(this._preset.tier, 1);
      if (this.auto && this.now - this.highSince > 8 && upper !== this._preset.tier && upper !== this.cappedTier) {
        this.upgradedAt = this.now;
        this.switchTo(upper);
      }
    } else {
      this.lowSince = this.highSince = -1;
    }
  }

  /** 阈值跟着渲染上限走：限帧是主动选择，不能当成「带不动」 */
  private applyThresholds(capFps: number): void {
    if (!(capFps > 0)) {
      this.lowFps = LOW_FPS;
      this.highFps = HIGH_FPS;
      return;
    }
    this.lowFps = Math.min(LOW_FPS, capFps * CAP_LOW_RATIO);
    // 上限本身低于升档线时，就不该再升档（升上去也看不到差别，只会白白多花显卡）
    this.highFps = Math.max(this.lowFps + 1, Math.min(HIGH_FPS, capFps * 0.95));
  }

  private switchTo(tier: QualityTier): void {
    this._preset = QUALITY_PRESETS[tier];
    this.samples.length = 0;
    this.lowSince = this.highSince = -1;
    this.lastChangeAt = this.now;
    this.onTierChange?.(tier);
  }
}
