/**
 * One Euro Filter（Casiez, Escudier Poulhès, Reveret 2012）的一维 / 二维实现。
 *
 * 取舍：简单低通只能在「抖动小」和「跟得紧」之间二选一；One Euro 用速度自适应的截止频率
 * 同时拿到两者——手几乎不动时截止频率低（指针稳得住），快速移动时截止频率升高（不拖影）。
 *
 * 约定：信号单位任意（这里用于归一化坐标 0..1），速度单位是「信号单位 / 秒」，所以 beta 的量纲是 Hz/(单位/秒)。
 */
export interface OneEuroConfig {
  /** 低速时的截止频率（Hz）。越小平滑越强、静止时越稳，但跟手越慢 */
  minCutoff: number;
  /** 速度自适应系数：截止频率 = minCutoff + beta·有效速度 */
  beta: number;
  /** 速度估计自身的低通截止频率（Hz），默认 1。越大对加速 / 阶跃反应越快，但速度估计越毛糙 */
  dCutoff?: number;
  /**
   * 噪声阈值（信号单位 / 秒）：估计速度先减去它再参与自适应（低于它按 0 计）。
   * 没有这个死区时，静止时的噪声会被 beta 当成「速度」抬高截止频率，削弱平滑；
   * 默认 0 即退化为经典 One Euro。
   */
  noiseThreshold?: number;
}

const TAU = Math.PI * 2;
/** 两帧间隔超过它就认为轨迹中断（手离开又回来），重新初始化而不是从旧位置慢慢追过去 */
const MAX_GAP_SECONDS = 0.5;

/** 采样间隔 dt 下、截止频率 fc 的一阶低通系数（α 越大越信任新样本） */
function smoothingFactor(cutoff: number, dt: number): number {
  const tau = 1 / (TAU * cutoff);
  return 1 / (1 + tau / dt);
}

export class OneEuroFilter {
  private readonly minCutoff: number;
  private readonly beta: number;
  private readonly dCutoff: number;
  private readonly noiseThreshold: number;
  private initialized = false;
  private prevTime = 0;
  private prevValue = 0;
  private prevDerivative = 0;

  constructor(config: OneEuroConfig) {
    this.minCutoff = config.minCutoff;
    this.beta = config.beta;
    this.dCutoff = config.dCutoff ?? 1;
    this.noiseThreshold = config.noiseThreshold ?? 0;
  }

  /** 最近一次输出；尚未喂入任何样本时为 NaN */
  get value(): number {
    return this.prevValue;
  }

  get ready(): boolean {
    return this.initialized;
  }

  /** 下一个样本直接作为初值（不经过过渡），例如换了一只手或轨迹被判定中断 */
  reset(): void {
    this.initialized = false;
    this.prevDerivative = 0;
  }

  /** 强制把内部状态设为指定值与时刻 */
  snap(value: number, timestampMs: number): void {
    this.prevValue = value;
    this.prevTime = timestampMs;
    this.prevDerivative = 0;
    this.initialized = true;
  }

  filter(x: number, timestampMs: number): number {
    if (!Number.isFinite(x) || !Number.isFinite(timestampMs)) return this.prevValue;
    if (!this.initialized) {
      this.snap(x, timestampMs);
      return x;
    }
    const dt = (timestampMs - this.prevTime) / 1000;
    // 同一时间戳被重复调用、或时间倒退：不推进状态，返回上一个输出
    if (!(dt > 0)) return this.prevValue;
    // 长时间没有新样本：旧位置已经没有参考价值，重新初始化
    if (dt > MAX_GAP_SECONDS) {
      this.snap(x, timestampMs);
      return x;
    }

    // 速度估计：用「新样本 − 上一个输出」，比原始差分更抗噪；再按 dCutoff 低通
    const dx = (x - this.prevValue) / dt;
    const dHat =
      this.prevDerivative + smoothingFactor(this.dCutoff, dt) * (dx - this.prevDerivative);
    // 噪声死区：静止时不会因为抖动而抬高截止频率
    const speed = Math.max(0, Math.abs(dHat) - this.noiseThreshold);
    const cutoff = this.minCutoff + this.beta * speed;
    const value = this.prevValue + smoothingFactor(cutoff, dt) * (x - this.prevValue);

    this.prevTime = timestampMs;
    this.prevValue = value;
    this.prevDerivative = dHat;
    return value;
  }
}

/** 两个独立的 One Euro（x / y 各一个）；时间戳相同，行为等价于逐轴滤波 */
export class OneEuroFilter2D {
  private readonly fx: OneEuroFilter;
  private readonly fy: OneEuroFilter;

  constructor(config: OneEuroConfig) {
    this.fx = new OneEuroFilter(config);
    this.fy = new OneEuroFilter(config);
  }

  get x(): number {
    return this.fx.value;
  }

  get y(): number {
    return this.fy.value;
  }

  get ready(): boolean {
    return this.fx.ready;
  }

  reset(): void {
    this.fx.reset();
    this.fy.reset();
  }

  snap(x: number, y: number, timestampMs: number): void {
    this.fx.snap(x, timestampMs);
    this.fy.snap(y, timestampMs);
  }

  filter(x: number, y: number, timestampMs: number): { x: number; y: number } {
    return { x: this.fx.filter(x, timestampMs), y: this.fy.filter(y, timestampMs) };
  }
}
