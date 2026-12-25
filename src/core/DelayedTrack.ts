/**
 * 延迟回放（delayed replay）：把「每秒十几次」的输入变成「每个渲染帧都在动」的输出。
 *
 * 手势识别每秒只更新二十来次（30fps 的摄像头 + 30Hz 的推理上限，真机实测 23 次/秒），
 * 而渲染每秒几十到一百多帧。若把「每次推理一份」的位移直接施加到场景上，画面就会一格一格地跳：
 * 实测 66 帧/秒的渲染里只有约 35% 的帧角度在变化，人眼看到的就是卡顿。
 *
 * 这里按时间戳把输入存进缓冲，每个渲染帧取「当前时间 − 延迟」处的插值，
 * 于是每个渲染帧都能分到一小段位移，画面连续。代价是手势到画面多了一个固定延迟
 * （约 1.8 倍输入间隔，钳在 60～220ms），这是换平滑必须付的账。
 *
 * 输入用「累计量」而不是增量：累计量单调、可插值，增量在两次推理之间是脉冲，插值没有意义。
 */

/** 延迟下限（毫秒）：太小会把输入的抖动放大成画面的抖动 */
const MIN_DELAY_MS = 60;
/** 延迟上限（毫秒）：再大用户就能明显感觉到「手过去了、画面还没到」 */
const MAX_DELAY_MS = 220;
/**
 * 延迟 = 输入间隔 × 这个系数。必须大于 1，否则插值会追到最新样本之外、变成一格一格地跳；
 * 但也没必要留太多余量——每多 0.1 就多几毫秒的手势延迟（实测 1.8 时约 90ms，1.4 时约 70ms）。
 */
const DELAY_PER_INTERVAL = 1.4;
/** 参与间隔统计的样本数 */
const INTERVAL_WINDOW = 8;
/** 缓冲保留时长（毫秒）：只为插值服务，更老的数据没有用 */
const KEEP_MS = 1000;
/** 缓冲样本上限（防御性上限：极端帧率下也不会无限增长） */
const MAX_SAMPLES = 240;
/** 间隔超过这个值就不计入统计（手停下再动、页面从后台回来，都不是「输入节奏」） */
const MAX_INTERVAL_MS = 400;

export interface TrackPoint {
  x: number;
  y: number;
}

export class DelayedTrack {
  private readonly times: number[] = [];
  private readonly xs: number[] = [];
  private readonly ys: number[] = [];
  private readonly intervals: number[] = [];
  private delay = MIN_DELAY_MS;

  /** 当前使用的回放延迟（毫秒） */
  get delayMs(): number {
    return this.delay;
  }

  /** 缓冲里的样本数（调试 / 测试用） */
  get size(): number {
    return this.times.length;
  }

  /** 追加一个样本。t 与 sample() 用同一个时钟（performance.now()） */
  push(t: number, x: number, y: number): void {
    if (!Number.isFinite(t) || !Number.isFinite(x) || !Number.isFinite(y)) return;
    const last = this.times.length > 0 ? this.times[this.times.length - 1] : NaN;
    if (Number.isFinite(last)) {
      const interval = t - last;
      // 时间倒退（时钟被重置）就整体重来，别让缓冲里留下非单调的时间戳
      if (interval <= 0) {
        this.reset();
      } else if (interval <= MAX_INTERVAL_MS) {
        this.intervals.push(interval);
        if (this.intervals.length > INTERVAL_WINDOW) this.intervals.shift();
        this.delay = clampDelay(median(this.intervals) * DELAY_PER_INTERVAL);
      }
    }

    this.times.push(t);
    this.xs.push(x);
    this.ys.push(y);
    // 只保留插值需要的窗口
    while (this.times.length > 2 && t - this.times[0] > KEEP_MS) {
      this.times.shift();
      this.xs.shift();
      this.ys.shift();
    }
    while (this.times.length > MAX_SAMPLES) {
      this.times.shift();
      this.xs.shift();
      this.ys.shift();
    }
  }

  /**
   * 取 now − delay 处的插值。缓冲为空时返回 false。
   * 目标时间落在缓冲之外时取端点值：既不做外推（会冲过头），也不跳变。
   */
  sample(now: number, out: TrackPoint): boolean {
    const n = this.times.length;
    if (n === 0) return false;
    if (n === 1) {
      out.x = this.xs[0];
      out.y = this.ys[0];
      return true;
    }

    const target = now - this.delay;
    if (target <= this.times[0]) {
      out.x = this.xs[0];
      out.y = this.ys[0];
      return true;
    }
    if (target >= this.times[n - 1]) {
      out.x = this.xs[n - 1];
      out.y = this.ys[n - 1];
      return true;
    }

    // 线性查找：窗口最多几百个样本，而且时间戳单调、每帧的落点几乎不往回走
    let i = this.lastIndex;
    if (i < 0 || i >= n - 1) i = 0;
    while (i > 0 && this.times[i] > target) i--;
    while (i < n - 2 && this.times[i + 1] < target) i++;
    this.lastIndex = i;

    const t0 = this.times[i];
    const t1 = this.times[i + 1];
    const span = t1 - t0;
    const k = span > 0 ? (target - t0) / span : 0;
    out.x = this.xs[i] + (this.xs[i + 1] - this.xs[i]) * k;
    out.y = this.ys[i] + (this.ys[i + 1] - this.ys[i]) * k;
    return true;
  }

  reset(): void {
    this.times.length = 0;
    this.xs.length = 0;
    this.ys.length = 0;
    this.intervals.length = 0;
    this.delay = MIN_DELAY_MS;
    this.lastIndex = -1;
  }

  /** 上一次插值落点（线性查找的起点） */
  private lastIndex = -1;
}

function clampDelay(value: number): number {
  return Math.min(MAX_DELAY_MS, Math.max(MIN_DELAY_MS, value));
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}
