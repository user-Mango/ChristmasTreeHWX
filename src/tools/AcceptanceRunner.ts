/**
 * 手势验收器（纯逻辑，不依赖 DOM 与摄像头）。
 *
 * 任务书要求「每个核心手势至少 20 次重复测试、成功率 ≥ 90%，并记录真实结果」。
 * 真人重复测试只能由人来完成，所以把它做成工具：每项手势是一个「起始状态 → 目标动作」的判定，
 * 验收器把识别管线的输出逐帧喂进来，如实记录每次尝试的成功 / 超时 / 中断与识别延迟，
 * 最后汇总成可以粘贴进验收报告的 JSON。判定只依赖 GestureOutput，因此同一套逻辑
 * 既能接真实摄像头（acceptance.html），也能在 Node 里用合成手回放做自检。
 *
 * 一次尝试（trial）的流程：
 *   ready  —— 等待测试者摆出起始状态并保持 READY_FRAMES 帧（不计时，提示会一直显示）
 *   action —— 从提示目标动作开始计时，在 windowMs 内判定成功；中途判定失败或超时都如实记录
 *   rest   —— 短暂休息后进入下一次尝试
 */

import type { GestureEvent, GestureLabel, GestureOutput, HandFrame } from '../gesture/types';

/** 起始状态需要连续保持的帧数（约 30Hz 下 200ms） */
export const READY_FRAMES = 6;
/** 每次尝试之间的休息时长（毫秒） */
export const REST_MS = 900;

export type Verdict = 'pending' | 'ok' | 'fail';

export interface TrialContext {
  output: GestureOutput;
  events: readonly GestureEvent[];
  now: number;
  /** 动作阶段开始时刻 */
  startedAt: number;
}

export interface TrialCheck {
  /** 当前阶段的动作提示（分多个阶段的动作会变化） */
  readonly prompt: string;
  update(ctx: TrialContext): Verdict;
}

export interface GestureSpec {
  id: string;
  title: string;
  /** 操作说明（给测试者看） */
  guide: string;
  /** 起始状态提示 */
  readyPrompt: string;
  /** 动作阶段的第一个提示 */
  actionPrompt: string;
  /** 是否处于起始状态 */
  isReady(output: GestureOutput): boolean;
  create(): TrialCheck;
  /** 动作阶段的时间上限（毫秒） */
  windowMs: number;
}

const firstHand = (output: GestureOutput): HandFrame | null => output.hands[0] ?? output.hands[1];

/** 单手、未捏合、处于指定手型 */
const singleHand = (output: GestureOutput, label?: GestureLabel): HandFrame | null => {
  if (output.handCount !== 1) return null;
  const hand = firstHand(output);
  if (!hand || hand.pinching) return null;
  return label === undefined || hand.gesture === label ? hand : null;
};

/** 指定手型连续保持若干帧 */
function holdGesture(label: GestureLabel, frames: number, prompt: string): TrialCheck {
  let count = 0;
  return {
    prompt,
    update({ output }) {
      count = singleHand(output, label) ? count + 1 : 0;
      return count >= frames ? 'ok' : 'pending';
    },
  };
}

/** 捏合连续保持若干帧 */
function holdPinch(frames: number, prompt: string): TrialCheck {
  let count = 0;
  return {
    prompt,
    update({ output }) {
      const hand = firstHand(output);
      count = output.handCount === 1 && hand?.pinching ? count + 1 : 0;
      return count >= frames ? 'ok' : 'pending';
    },
  };
}

/** 捏合 → 保持捏合移动 → 松开：三个阶段依次完成 */
function pinchMoveRelease(): TrialCheck {
  const prompts = ['拇指与食指捏合（抓住照片）', '保持捏合，把手移动一段距离', '松开手指（照片放回）'];
  let stage = 0;
  let hold = 0;
  let path = 0;
  let lastX = 0;
  let lastY = 0;
  return {
    get prompt(): string {
      return prompts[stage];
    },
    update({ output }) {
      const hand = firstHand(output);
      if (!hand) return 'pending';
      if (stage === 0) {
        hold = hand.pinching ? hold + 1 : 0;
        if (hold >= 3) {
          stage = 1;
          lastX = hand.x;
          lastY = hand.y;
        }
        return 'pending';
      }
      if (stage === 1) {
        // 还没移动够就松开：这次尝试判为中断，而不是继续等
        if (!hand.pinching) return 'fail';
        path += Math.hypot(hand.x - lastX, hand.y - lastY);
        lastX = hand.x;
        lastY = hand.y;
        if (path >= 0.12) stage = 2;
        return 'pending';
      }
      return hand.pinching ? 'pending' : 'ok';
    },
  };
}

/** 单手平移：沿指定轴累计位移达到阈值（dx 向右为正，dy 向上为正） */
function moveAxis(axis: 'x' | 'y', amount: number, prompt: string): TrialCheck {
  let sum = 0;
  return {
    prompt,
    update({ output }) {
      if (!output.nav.active) return 'pending';
      sum += axis === 'x' ? output.nav.dx : output.nav.dy;
      return sum >= amount ? 'ok' : 'pending';
    },
  };
}

/** 事件驱动：窗口内出现指定事件 */
function waitForEvent(type: GestureEvent['type'], prompt: string): TrialCheck {
  return {
    prompt,
    update({ events }) {
      return events.some((event) => event.type === type) ? 'ok' : 'pending';
    },
  };
}

/** 核心手势清单。顺序即测试顺序：先易后难，双手项放在最后 */
export const ACCEPTANCE_GESTURES: readonly GestureSpec[] = [
  {
    id: 'fist',
    title: '握拳 → 粒子聚合',
    guide: '先张开手掌，看到「保持」提示后握拳并保持约 1 秒。',
    readyPrompt: '张开手掌，举到镜头前',
    actionPrompt: '握拳',
    isReady: (output) => singleHand(output, 'open') !== null,
    create: () => holdGesture('fist', 5, '握拳'),
    windowMs: 3000,
  },
  {
    id: 'open',
    title: '张开手掌 → 粒子扩散成星河',
    guide: '先握拳，看到「保持」提示后张开手掌并保持约 1 秒。',
    readyPrompt: '握拳，举到镜头前',
    actionPrompt: '张开手掌',
    isReady: (output) => singleHand(output, 'fist') !== null,
    create: () => holdGesture('open', 5, '张开手掌，五指分开'),
    windowMs: 3000,
  },
  {
    id: 'pinch',
    title: '拇指食指捏合 → 抓取',
    guide: '先张开手掌，看到「保持」提示后让拇指与食指的指腹相贴。',
    readyPrompt: '张开手掌，举到镜头前',
    actionPrompt: '捏合拇指与食指',
    isReady: (output) => singleHand(output, 'open') !== null,
    create: () => holdPinch(3, '拇指与食指捏合'),
    windowMs: 3000,
  },
  {
    id: 'pinchMove',
    title: '捏住移动 → 跟随，松开 → 放回',
    guide: '张开手掌 → 捏合 → 保持捏合移动手掌 → 松开。三个提示依次完成。',
    readyPrompt: '张开手掌，举到镜头前',
    actionPrompt: '拇指与食指捏合（抓住照片）',
    isReady: (output) => singleHand(output, 'open') !== null,
    create: pinchMoveRelease,
    windowMs: 9000,
  },
  {
    id: 'burst',
    title: '快速挥手 → 定向粒子爆发',
    guide: '单手举到镜头前保持不动，看到提示后水平快速挥动（像挥手打招呼）。',
    readyPrompt: '单手举到镜头前，保持不动',
    actionPrompt: '水平快速挥手',
    isReady: (output) => singleHand(output) !== null,
    create: () => waitForEvent('burst', '水平快速挥手'),
    windowMs: 4000,
  },
  {
    id: 'rotate',
    title: '手掌左右移动 → 场景旋转',
    guide: '单手举到镜头前保持不动（不要捏合），看到提示后缓慢向右移动约 20 厘米。',
    readyPrompt: '单手举到镜头前，保持不动（不捏合）',
    actionPrompt: '手掌缓慢向右移动',
    isReady: (output) => output.handCount === 1 && output.nav.active && !output.pinchZoom.active,
    create: () => moveAxis('x', 0.12, '手掌缓慢向右移动'),
    windowMs: 4000,
  },
  {
    id: 'tilt',
    title: '手掌上下移动 → 场景倾斜',
    guide: '单手举到镜头前保持不动（不要捏合），看到提示后缓慢向上移动约 20 厘米。',
    readyPrompt: '单手举到镜头前，保持不动（不捏合）',
    actionPrompt: '手掌缓慢向上移动',
    isReady: (output) => output.handCount === 1 && output.nav.active && !output.pinchZoom.active,
    create: () => moveAxis('y', 0.1, '手掌缓慢向上移动'),
    windowMs: 4000,
  },
  {
    id: 'zoom',
    title: '双手拉开 → 场景放大',
    guide: '双手同时举到镜头前并靠拢，看到「保持」提示后把双手向两侧拉开。',
    readyPrompt: '双手举到镜头前，相互靠拢',
    actionPrompt: '双手向两侧拉开',
    isReady: (output) => output.handCount === 2 && output.pinchZoom.active,
    create: () => {
      // 以动作开始时的比值为基准：刚进入双手模式时指针滤波还在收敛，绝对比值不一定恰好是 1
      let baseline = 0;
      return {
        prompt: '双手向两侧拉开',
        update({ output }) {
          if (!output.pinchZoom.active) return 'pending';
          if (baseline === 0) baseline = output.pinchZoom.scale;
          return output.pinchZoom.scale >= baseline * 1.3 ? 'ok' : 'pending';
        },
      };
    },
    windowMs: 4000,
  },
];

export interface TrialRecord {
  gesture: string;
  repetition: number;
  success: boolean;
  /** 动作阶段：从提示到判定成功的耗时（失败时为 null） */
  latencyMs: number | null;
  /** 起始状态等待耗时 */
  readyMs: number;
  /** 失败原因：超时 / 中途判定失败 */
  reason: 'timeout' | 'broken' | null;
  /** 动作阶段里出现过的手型计数（看误识别成了什么） */
  labels: Partial<Record<GestureLabel, number>>;
  /** 动作阶段里完全没有检测到手的帧数 */
  lostFrames: number;
}

export interface GestureSummary {
  id: string;
  title: string;
  total: number;
  success: number;
  rate: number;
  avgLatencyMs: number | null;
  medianLatencyMs: number | null;
  timeouts: number;
  broken: number;
  /** 动作阶段里出现次数最多的其它手型 */
  topConfusion: GestureLabel | null;
  lostFrames: number;
}

export interface AcceptanceReport {
  generatedAt: string;
  repetitions: number;
  threshold: number;
  complete: boolean;
  passed: boolean;
  total: number;
  success: number;
  rate: number;
  gestures: GestureSummary[];
  trials: TrialRecord[];
  /** 运行环境（后端、推理帧率、设备等），由调用方补充 */
  meta: Record<string, unknown>;
}

export type RunnerPhase = 'idle' | 'ready' | 'action' | 'rest' | 'done';

const median = (values: number[]): number | null => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

const GESTURE_ORDER: GestureLabel[] = ['none', 'fist', 'open', 'pinch', 'point'];

export class AcceptanceRunner {
  readonly records: TrialRecord[] = [];
  /** 状态每帧变化后回调（驱动界面） */
  onChange: (() => void) | null = null;
  /** 每完成一次尝试回调 */
  onTrial: ((record: TrialRecord) => void) | null = null;

  private phaseValue: RunnerPhase = 'idle';
  private specIndex = 0;
  private repetition = 0;
  private now = 0;
  private phaseSince = 0;
  private readyFrames = 0;
  private actionSince = 0;
  private check: TrialCheck | null = null;
  private record: TrialRecord | null = null;

  constructor(
    readonly specs: readonly GestureSpec[] = ACCEPTANCE_GESTURES,
    readonly repetitions = 20,
    /** 每项手势的最低成功率 */
    readonly threshold = 0.9,
    private readonly restMs = REST_MS,
  ) {}

  get phase(): RunnerPhase {
    return this.phaseValue;
  }

  get spec(): GestureSpec | null {
    return this.specIndex < this.specs.length ? this.specs[this.specIndex] : null;
  }

  /** 当前手势内的第几次尝试（从 1 开始） */
  get trialNumber(): number {
    return this.repetition + 1;
  }

  /** 已完成的尝试数 */
  get doneCount(): number {
    return this.records.length;
  }

  get totalCount(): number {
    return this.specs.length * this.repetitions;
  }

  /** 起始状态是否已满足（用于界面上的「保持」提示） */
  get isReadyHeld(): boolean {
    return this.phaseValue === 'ready' && this.readyFrames > 0;
  }

  /** 当前应显示的动作提示 */
  get prompt(): string {
    switch (this.phaseValue) {
      case 'ready':
        return this.spec?.readyPrompt ?? '';
      case 'action':
        return this.check?.prompt ?? this.spec?.actionPrompt ?? '';
      case 'rest':
        return '休息一下…';
      default:
        return '';
    }
  }

  /** 当前阶段剩余时间占窗口的比例（动作阶段用于倒计时条） */
  get remaining(): number {
    if (this.phaseValue !== 'action' || !this.spec) return 1;
    return Math.max(0, 1 - (this.now - this.actionSince) / this.spec.windowMs);
  }

  start(): void {
    this.records.length = 0;
    this.specIndex = 0;
    this.repetition = 0;
    this.beginTrial(this.now);
  }

  /** 跳过当前手势剩余的尝试 */
  skipGesture(): void {
    if (this.phaseValue === 'done' || this.phaseValue === 'idle') return;
    this.specIndex++;
    this.repetition = 0;
    this.beginTrial(this.now);
  }

  abort(): void {
    if (this.phaseValue === 'idle' || this.phaseValue === 'done') return;
    this.phaseValue = 'done';
    this.check = null;
    this.record = null;
    this.onChange?.();
  }

  /** 每次识别输出调用一次 */
  update(output: GestureOutput, now: number): void {
    this.now = now;
    switch (this.phaseValue) {
      case 'rest':
        if (now - this.phaseSince >= this.restMs) this.beginTrial(now);
        break;
      case 'ready': {
        this.readyFrames = this.spec!.isReady(output) ? this.readyFrames + 1 : 0;
        if (this.readyFrames >= READY_FRAMES) {
          this.phaseValue = 'action';
          this.phaseSince = now;
          this.actionSince = now;
          this.check = this.spec!.create();
          this.record = { gesture: this.spec!.id, repetition: this.repetition + 1, success: false, latencyMs: null, readyMs: now - this.readySince, reason: null, labels: {}, lostFrames: 0 };
        }
        break;
      }
      case 'action': {
        const record = this.record!;
        if (output.handCount === 0) record.lostFrames++;
        for (const hand of output.hands) {
          if (hand) record.labels[hand.gesture] = (record.labels[hand.gesture] ?? 0) + 1;
        }
        const verdict = this.check!.update({ output, events: output.events, now, startedAt: this.actionSince });
        if (verdict === 'ok') this.finishTrial(true, now - this.actionSince, null);
        else if (verdict === 'fail') this.finishTrial(false, null, 'broken');
        else if (now - this.actionSince > this.spec!.windowMs) this.finishTrial(false, null, 'timeout');
        break;
      }
      default:
        return;
    }
    this.onChange?.();
  }

  private readySince = 0;

  private beginTrial(now: number): void {
    if (this.specIndex >= this.specs.length) {
      this.phaseValue = 'done';
      this.check = null;
      this.record = null;
      this.onChange?.();
      return;
    }
    this.phaseValue = 'ready';
    this.phaseSince = now;
    this.readySince = now;
    this.readyFrames = 0;
    this.check = null;
    this.record = null;
    this.onChange?.();
  }

  private finishTrial(success: boolean, latencyMs: number | null, reason: TrialRecord['reason']): void {
    const record = this.record!;
    record.success = success;
    record.latencyMs = latencyMs;
    record.reason = reason;
    this.records.push(record);
    this.onTrial?.(record);
    this.record = null;
    this.check = null;
    this.repetition++;
    if (this.repetition >= this.repetitions) {
      this.specIndex++;
      this.repetition = 0;
    }
    if (this.specIndex >= this.specs.length) {
      this.phaseValue = 'done';
    } else {
      this.phaseValue = 'rest';
      this.phaseSince = this.now;
    }
  }

  /** 汇总成验收报告。complete 表示所有尝试都已完成（没有被中断或跳过） */
  report(meta: Record<string, unknown> = {}): AcceptanceReport {
    const gestures: GestureSummary[] = this.specs.map((spec) => {
      const trials = this.records.filter((record) => record.gesture === spec.id);
      const success = trials.filter((record) => record.success);
      const latencies = success.map((record) => record.latencyMs as number);
      const labels: Partial<Record<GestureLabel, number>> = {};
      let lostFrames = 0;
      for (const record of trials) {
        lostFrames += record.lostFrames;
        for (const label of GESTURE_ORDER) labels[label] = (labels[label] ?? 0) + (record.labels[label] ?? 0);
      }
      const topConfusion = GESTURE_ORDER.filter((label) => label !== 'none' && label !== spec.id).sort((a, b) => (labels[b] ?? 0) - (labels[a] ?? 0))[0] ?? null;
      return {
        id: spec.id,
        title: spec.title,
        total: trials.length,
        success: success.length,
        rate: trials.length ? success.length / trials.length : 0,
        avgLatencyMs: latencies.length ? latencies.reduce((sum, value) => sum + value, 0) / latencies.length : null,
        medianLatencyMs: median(latencies),
        timeouts: trials.filter((record) => record.reason === 'timeout').length,
        broken: trials.filter((record) => record.reason === 'broken').length,
        topConfusion: topConfusion && (labels[topConfusion] ?? 0) > 0 ? topConfusion : null,
        lostFrames,
      };
    });
    const success = this.records.filter((record) => record.success).length;
    const complete = this.records.length === this.totalCount;
    return {
      generatedAt: new Date().toISOString(),
      repetitions: this.repetitions,
      threshold: this.threshold,
      complete,
      // 必须全部完成，且每一项的成功率都不低于阈值
      passed: complete && gestures.every((gesture) => gesture.rate >= this.threshold),
      total: this.records.length,
      success,
      rate: this.records.length ? success / this.records.length : 0,
      gestures,
      trials: this.records.map((record) => ({ ...record })),
      meta,
    };
  }
}
