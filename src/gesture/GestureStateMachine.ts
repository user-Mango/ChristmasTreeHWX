/**
 * 手势状态机：把「单帧几何」变成「时间上稳定的状态」。
 *
 * 这一层由几个互不依赖、可单独测试的小部件组成：
 *  - GestureVote     姿态标签去抖：候选标签连续出现 ≥ N 帧且在窗口里占比 ≥ P 才切换；
 *  - HysteresisFlag  带迟滞带 + 确认 / 释放帧数的布尔开关（捏合用它）；
 *  - VelocityTracker 跳变门控的指针速度（滑动平均）；
 *  - BurstDetector   快速挥手检测（速度阈值 + 连续帧数 + 冷却）；
 *  - HandStateMachine 把上面几件组装成「一只手」的状态。
 *
 * 约定：所有部件都按「帧」计数，时间戳只用于速度与冷却；不带新观测的帧（手暂时丢失）
 * 不要喂进来，它们由 GestureController 的超时逻辑统一处理。
 */
import type { GestureLabel } from './types';
import { clamp, damp } from '../core/math';
import { deriveShape, type ClassifierThresholds, type HandFeatures } from './GestureClassifier';

/* ---------------------------------------- 标签投票 ---------------------------------------- */

export interface GestureVoteOptions {
  /** 候选标签至少连续出现几帧才允许切换 */
  minFrames: number;
  /** 候选标签至少持续多久才允许切换（与 minFrames 同时满足）。
   *  推理降到 15Hz 时 3 帧就是 200ms、升到 60Hz 时只有 50ms，加上时长下限后延迟基本与帧率无关 */
  minDurationMs: number;
  /** 投票窗口大小（帧） */
  windowSize: number;
  /** 候选标签在窗口里至少占多少比例 */
  minShare: number;
  /** 置信度低于它的帧不参与投票（既不支持也不反对） */
  minConfidence: number;
}

export class GestureVote {
  private stable: GestureLabel = 'none';
  private candidate: GestureLabel = 'none';
  private run = 0;
  private runStart = 0;
  private readonly window: GestureLabel[] = [];

  constructor(private readonly options: GestureVoteOptions) {}

  get label(): GestureLabel {
    return this.stable;
  }

  reset(label: GestureLabel = 'none'): void {
    this.stable = label;
    this.candidate = label;
    this.run = 0;
    this.runStart = 0;
    this.window.length = 0;
  }

  /** 喂入一帧候选标签；返回 true 表示稳定标签在本帧发生切换 */
  push(label: GestureLabel, confidence: number, timestampMs: number): boolean {
    if (!(confidence >= this.options.minConfidence)) return false;
    if (label === this.candidate) this.run++;
    else {
      this.candidate = label;
      this.run = 1;
      this.runStart = timestampMs;
    }
    this.window.push(label);
    while (this.window.length > this.options.windowSize) this.window.shift();
    if (this.candidate === this.stable || this.run < this.options.minFrames) return false;
    if (timestampMs - this.runStart < this.options.minDurationMs) return false;
    let count = 0;
    for (const entry of this.window) if (entry === this.candidate) count++;
    if (count / this.window.length < this.options.minShare) return false;
    this.stable = this.candidate;
    return true;
  }
}

/* ---------------------------------------- 迟滞开关 ---------------------------------------- */

export interface HysteresisOptions {
  /** 数值低于它才进入 */
  enterBelow: number;
  /** 已经开启时，数值高于它才退出（必须大于 enterBelow） */
  exitAbove: number;
  /** 连续满足几帧才开启 */
  confirmFrames: number;
  /** 连续不满足几帧才关闭 */
  releaseFrames: number;
}

/**
 * 「数值越小越满足」的布尔开关。两条独立的防线保证阈值附近的抖动不会来回翻转：
 * 迟滞带（进入 / 退出用不同阈值）和帧数去抖（确认 / 释放都要求连续若干帧）。
 */
export class HysteresisFlag {
  private active = false;
  private pending = 0;
  /** 本轮「与当前状态相反」的条件是从什么时候开始连续满足的 */
  private pendingSince = Number.NaN;

  constructor(private readonly options: HysteresisOptions) {}

  get value(): boolean {
    return this.active;
  }

  reset(value = false): void {
    this.active = value;
    this.pending = 0;
    this.pendingSince = Number.NaN;
  }

  /**
   * @param value     本帧数值
   * @param allowed   结构性前提（例如捏合要求食指是伸出的）；为 false 时视同「不满足」
   * @param timestampMs 本帧时间戳；与 minHoldMs 配合使用，不需要时间下限时可以不传
   * @param minHoldMs 开启额外要求的时间下限：条件不仅要连续满足 confirmFrames 帧，还要持续够久。
   *                  帧数在高帧率下不够用（60Hz 下 3 帧只有 50ms），需要按时间把关的地方用它
   * @returns 本帧是否发生翻转：'on' / 'off' / null
   */
  update(value: number, allowed: boolean, timestampMs = Number.NaN, minHoldMs = 0): 'on' | 'off' | null {
    const threshold = this.active ? this.options.exitAbove : this.options.enterBelow;
    const holds = allowed && value < threshold;
    if (holds === this.active) {
      this.pending = 0;
      this.pendingSince = Number.NaN;
      return null;
    }
    this.pending++;
    if (!Number.isFinite(this.pendingSince)) this.pendingSince = timestampMs;
    const framesNeeded = this.active ? this.options.releaseFrames : this.options.confirmFrames;
    if (this.pending < framesNeeded) return null;
    if (!this.active && minHoldMs > 0 && timestampMs - this.pendingSince + 1e-6 < minHoldMs) return null;
    this.active = !this.active;
    this.pending = 0;
    this.pendingSince = Number.NaN;
    return this.active ? 'on' : 'off';
  }
}

/* ---------------------------------------- 速度估计 ---------------------------------------- */

export interface VelocityOptions {
  /**
   * 平均的时间窗（毫秒）。按时间而不是按帧数：推理帧率从 30Hz 掉到 15Hz 时
   * 「3 帧平均」会跨 200ms，一段 230ms 的快速挥手只有三四个采样，速度被稀释到阈值以下，挥手就丢了。
   * 70ms 在 30Hz 下恰好是 3 帧（与原来的行为一致），15Hz 下是 2 帧
   */
  windowMs: number;
  /** 单帧位移超过它（任一轴）视为追踪跳变：不进入平均，并清空历史 */
  jumpThreshold: number;
}

/** 指针的原始差分速度（归一化单位 / 秒），在时间窗内做平均；跳变帧不参与 */
export class VelocityTracker {
  private prevX = NaN;
  private prevY = NaN;
  private prevTime = NaN;
  private readonly samples: Array<{ vx: number; vy: number; t: number }> = [];

  constructor(private readonly options: VelocityOptions) {}

  reset(): void {
    this.prevX = NaN;
    this.prevY = NaN;
    this.prevTime = NaN;
    this.samples.length = 0;
  }

  /** 让下一帧从指定位置重新起算（例如轨迹确认了一次真实跳变） */
  rebase(x: number, y: number, timestampMs: number): void {
    this.prevX = x;
    this.prevY = y;
    this.prevTime = timestampMs;
    this.samples.length = 0;
  }

  /**
   * @returns 本帧的平均速度；第一帧或跳变帧返回 null
   */
  update(x: number, y: number, timestampMs: number): { vx: number; vy: number; speed: number } | null {
    const known = Number.isFinite(this.prevX) && timestampMs > this.prevTime;
    const jump =
      known &&
      (Math.abs(x - this.prevX) > this.options.jumpThreshold || Math.abs(y - this.prevY) > this.options.jumpThreshold);
    // 跳变帧什么都不动：既不进入平均，也不更新基准位置。
    // 这样单帧离群点之后的那一帧仍然是相对于「上一次有效位置」求速度，不会被连累成第二次跳变。
    if (jump) return null;
    if (!known) {
      this.prevX = x;
      this.prevY = y;
      this.prevTime = timestampMs;
      return null;
    }
    this.samples.push({ vx: (x - this.prevX) / ((timestampMs - this.prevTime) / 1000), vy: (y - this.prevY) / ((timestampMs - this.prevTime) / 1000), t: timestampMs });
    // 只保留时间窗内的样本；窗外的从队头丢掉（样本按时间递增入队）
    while (this.samples.length > 1 && timestampMs - this.samples[0].t > this.options.windowMs) this.samples.shift();
    this.prevX = x;
    this.prevY = y;
    this.prevTime = timestampMs;
    if (this.samples.length === 0) return null;
    let vx = 0;
    let vy = 0;
    for (const sample of this.samples) {
      vx += sample.vx;
      vy += sample.vy;
    }
    vx /= this.samples.length;
    vy /= this.samples.length;
    return { vx, vy, speed: Math.hypot(vx, vy) };
  }
}

/* ---------------------------------------- 挥手检测 ---------------------------------------- */

export interface BurstOptions {
  /** 平均速度超过它视为快速挥手（归一化单位 / 秒） */
  speed: number;
  /** 连续满足至少几帧才触发——指 30Hz 下的帧数；其它帧率按它折算出的时长把关 */
  minFrames: number;
  /**
   * 连续满足至少多久才触发（至少两帧）。不传时按 minFrames 在 30Hz 下对应的时长折算。
   * 只数帧数的话帧率一变判定就变：推理降到 15Hz 时两帧就已有 67ms，再等第 3 帧一段 230ms 的挥手已经过去了
   */
  minDurationMs?: number;
  /** 触发后的冷却时间 */
  cooldownMs: number;
}

export interface BurstResult {
  /** 屏幕空间单位方向（y 向上为正） */
  x: number;
  y: number;
  speed: number;
}

export class BurstDetector {
  private streak = 0;
  private streakStart = Number.NaN;
  private cooldownUntil = -Infinity;
  private readonly minDurationMs: number;

  constructor(private readonly options: BurstOptions) {
    this.minDurationMs = options.minDurationMs ?? ((options.minFrames - 1) * 1000) / 30;
  }

  reset(): void {
    this.streak = 0;
  }

  /** 冷却结束的时刻（时间戳与 update() 使用同一时钟） */
  get cooldownUntilMs(): number {
    return this.cooldownUntil;
  }

  /**
   * @param eligible 本帧是否允许触发（单手、非捏合、非双手模式）
   * @returns 本帧触发的挥手事件，或 null
   */
  update(vx: number, vy: number, timestampMs: number, eligible: boolean): BurstResult | null {
    const speed = Math.hypot(vx, vy);
    if (!eligible || speed < this.options.speed) {
      this.streak = 0;
      return null;
    }
    if (this.streak === 0) this.streakStart = timestampMs;
    this.streak++;
    // 至少两帧才谈得上「持续」；30Hz 下 3 帧就是 67ms，与「连续 3 帧」等价，15Hz 下两帧即可
    const lasted = timestampMs - this.streakStart;
    if (this.streak < 2 || lasted + 1e-6 < this.minDurationMs) return null;
    // 连续快速移动只算一次挥手：触发条件达成后重新计数，
    // 即使用户一直快速甩动，也要等下一次「连续 N 帧」才有机会再触发
    this.streak = 0;
    if (timestampMs < this.cooldownUntil) return null;
    this.cooldownUntil = timestampMs + this.options.cooldownMs;
    return { x: vx / speed, y: -vy / speed, speed };
  }
}

/* ---------------------------------------- 平滑量 ---------------------------------------- */

/** 与帧率无关的一阶平滑（damp）。没有样本时为 NaN，第一个样本直接作为初值 */
export class SmoothedValue {
  private value = NaN;
  private lastTime = NaN;

  constructor(private readonly lambda: number) {}

  get current(): number {
    return this.value;
  }

  reset(value = NaN): void {
    this.value = value;
    this.lastTime = NaN;
  }

  /** 直接跳到目标值，不做过渡 */
  snap(value: number): void {
    this.value = value;
  }

  update(target: number, timestampMs: number, lambda = this.lambda): number {
    if (!Number.isFinite(target)) return this.value;
    if (!Number.isFinite(this.value)) {
      this.value = target;
      this.lastTime = timestampMs;
      return target;
    }
    if (!Number.isFinite(this.lastTime)) {
      // 从 reset(value) 指定的初值出发：本帧不动，下一帧开始过渡
      this.lastTime = timestampMs;
      return this.value;
    }
    // 间隔钳制：页面切到后台再回来时不应该一步跳到位
    const dt = clamp((timestampMs - this.lastTime) / 1000, 0, 0.2);
    this.lastTime = timestampMs;
    this.value = damp(this.value, target, lambda, dt);
    return this.value;
  }
}

/** 指数滑动平均（按帧），用于置信度、捏合强度这类不需要时间常数的量 */
export class ExponentialAverage {
  private value = NaN;

  constructor(private readonly alpha: number) {}

  get current(): number {
    return this.value;
  }

  reset(value = NaN): void {
    this.value = value;
  }

  update(sample: number): number {
    if (!Number.isFinite(sample)) return this.value;
    this.value = Number.isFinite(this.value) ? this.value + (sample - this.value) * this.alpha : sample;
    return this.value;
  }
}

/* ------------------------------------- 单手状态机 ------------------------------------- */

export interface HandStateMachineOptions {
  classifier: ClassifierThresholds;
  vote: GestureVoteOptions;
  /** 捏合：连续满足几帧才开启、连续不满足几帧才关闭 */
  pinchConfirmFrames: number;
  pinchReleaseFrames: number;
  /** 捏合形状至少保持多久才开启（帧数在 60Hz 下只有 50ms，需要按时间兜底） */
  pinchConfirmMs: number;
  /**
   * 握拳中、以及稳定标签离开握拳之后的这段时间内，捏合形状要保持满这么久才算开始。
   * 松拳途中拇指尖会扫过食指尖，有几帧几何上就是捏合的形状（几何判据只能把它们压短、压稀少）；
   * 而一个真实的「握拳 → 捏合」会保持下去，所以用时间把它们分开。
   * 代价：握拳之后紧接着捏合，开始要多等这么久
   */
  pinchGuardMs: number;
  /** 捏合连续量的平滑系数（按帧） */
  pinchAlpha: number;
}

/** HandStateMachine.update() 的返回：本帧发生了哪些变化 */
export interface HandStateChange {
  /** 稳定标签发生变化（已经应用） */
  labelChanged: boolean;
  /** 捏合开关翻转：'start' / 'end' / null */
  pinchChanged: 'start' | 'end' | null;
}

export class HandStateMachine {
  readonly vote: GestureVote;
  readonly pinch: HysteresisFlag;
  readonly pinchAmount: ExponentialAverage;

  constructor(readonly options: HandStateMachineOptions) {
    this.vote = new GestureVote(options.vote);
    this.pinch = new HysteresisFlag({
      enterBelow: options.classifier.pinchEnterRatio,
      exitAbove: options.classifier.pinchExitRatio,
      confirmFrames: options.pinchConfirmFrames,
      releaseFrames: options.pinchReleaseFrames,
    });
    this.pinchAmount = new ExponentialAverage(options.pinchAlpha);
  }

  /** 稳定标签最近一次从「握拳」切走的时间；从未握过拳为 -Infinity */
  private fistReleasedAt = -Infinity;

  /** 对外呈现的标签：捏合优先于底层手型 */
  get gesture(): GestureLabel {
    return this.pinch.value ? 'pinch' : this.vote.label;
  }

  get pinching(): boolean {
    return this.pinch.value;
  }

  reset(): void {
    this.vote.reset();
    this.pinch.reset();
    this.pinchAmount.reset();
    this.fistReleasedAt = -Infinity;
  }

  /** 强制结束捏合（例如手离开画面）；返回是否原本处于捏合 */
  forceRelease(): boolean {
    const was = this.pinch.value;
    this.pinch.reset();
    return was;
  }

  /** 喂入一帧特征。返回 null 表示该帧没有有效数据，状态保持不变 */
  update(features: HandFeatures | null, previousGesture: GestureLabel, now: number): HandStateChange | null {
    if (!features) return null;
    const result: HandStateChange = { labelChanged: false, pinchChanged: null };
    // 捏合期间标签锁定为 pinch，底层手型继续在后台投票，松手后立即恢复为已经稳定的那个
    const wasPinching = this.pinch.value;
    const before = this.vote.label;
    const shapeChanged = this.vote.push(
      deriveShape(features, this.options.classifier, before),
      features.confidence,
      now,
    );
    if (shapeChanged && before === 'fist') this.fistReleasedAt = now;
    // 握拳中、或刚松开拳头：此时的「捏合形状」多半只是拇指尖扫过食指尖，要保持够久才算数
    const guarded = this.vote.label === 'fist' || now - this.fistReleasedAt < this.options.pinchGuardMs;
    const pinchFlip = this.pinch.update(
      features.pinchRatio,
      features.indexOut,
      now,
      this.pinching ? 0 : (guarded ? Math.max(this.options.pinchGuardMs, this.options.pinchConfirmMs) : this.options.pinchConfirmMs),
    );
    this.pinchAmount.update(features.pinch);
    result.labelChanged = shapeChanged && !wasPinching && !this.pinch.value;
    if (pinchFlip === 'on') {
      result.pinchChanged = 'start';
      result.labelChanged = previousGesture !== 'pinch';
    } else if (pinchFlip === 'off') {
      result.pinchChanged = 'end';
      result.labelChanged = previousGesture !== this.vote.label;
    }
    return result;
  }
}
