/**
 * 测试用的序列构造与回放工具。
 *
 * Scenario 用「保持 / 过渡 / 逐帧回调」三种方式拼出一段带时间戳的观测序列，
 * 既可以喂给 GestureController（replaySequence），也可以直接落成 fixture JSON。
 */
import type { GestureController } from '../../src/gesture/GestureController';
import type { GestureEvent, GestureOutput, HandObservation } from '../../src/gesture/types';
import { classifyHand } from '../../src/gesture/GestureClassifier';
import { mulberry32, type Rng } from '../../src/core/math';
import type { RecordedFrame } from '../../src/camera/HandRecording';
import {
  lerpPose,
  synthHand,
  synthHandMixed,
  uniformPose,
  type HandPlacement,
  type HandPose,
} from './syntheticHand';

export const FRAME_MS = 1000 / 30;
export const FRAME_INTERVALS = (frames: number): number => frames * FRAME_MS;

/** 测试里默认的摆放：手背朝镜头，手在画面中央，尺度取真实摄像头的常见值 */
export const CENTER: HandPlacement = { x: 0.5, y: 0.5, scale: 0.24, rotation: { yaw: 180 } };

const smooth = (t: number): number => t * t * (3 - 2 * t);

export class Scenario {
  readonly frames: RecordedFrame[] = [];
  private time = 0;
  private readonly rng: Rng;

  constructor(
    readonly fps = 30,
    seed = 1,
  ) {
    this.rng = mulberry32(seed);
  }

  /** 已累计的时长（毫秒） */
  get elapsed(): number {
    return this.time;
  }

  /** 这个序列用的随机数发生器（固定种子）。需要在一帧里自己摆几只手时用它，保证整段序列可复现 */
  random(): Rng {
    return this.rng;
  }

  /** 逐帧由回调给出观测。t 是该帧的时间戳 */
  add(count: number, frame: (index: number, t: number) => HandObservation[]): this {
    for (let index = 0; index < count; index++) {
      this.frames.push({ t: this.time, observations: frame(index, this.time) });
      this.time += 1000 / this.fps;
    }
    return this;
  }

  /** 画面里没有手 */
  none(count = 1): this {
    return this.add(count, () => []);
  }

  /** 保持一个姿态 */
  hold(pose: HandPose, count: number, placement: HandPlacement = {}): this {
    return this.add(count, () => [synthHand(pose, placement, this.rng)]);
  }

  /** 姿态逐帧由回调给出（例如捏合时指尖的轻微抖动），位置保持不变 */
  vary(count: number, pose: (index: number) => HandPose, placement: HandPlacement = {}): this {
    return this.add(count, (index) => [synthHand(pose(index), placement, this.rng)]);
  }

  /** 在两个姿态之间过渡（smoothstep 缓动） */
  transition(a: HandPose, b: HandPose, count: number, placement: HandPlacement = {}, ease: (t: number) => number = smooth): this {
    return this.add(count, (index) => {
      const t = ease(count > 1 ? index / (count - 1) : 1);
      const pose = lerpPose(a, b, t);
      return [pose ? synthHand(pose, placement, this.rng) : synthHandMixed(a, b, t, placement, this.rng)];
    });
  }

  build(): RecordedFrame[] {
    return this.frames;
  }
}

export interface TimestampedEvent {
  t: number;
  frame: number;
  event: GestureEvent;
}

export interface ReplayResult {
  outputs: GestureOutput[];
  events: TimestampedEvent[];
}

/**
 * 把一段序列回放给控制器：逐帧 update，收集每帧的输出与（带时间戳的）事件。
 * 输出里的 events 每帧都会清空，所以必须在这里就取出来。
 */
export function replaySequence(
  controller: GestureController,
  frames: RecordedFrame[],
  onFrame?: (output: GestureOutput, frame: RecordedFrame, index: number) => void,
): ReplayResult {
  const outputs: GestureOutput[] = [];
  const events: TimestampedEvent[] = [];
  frames.forEach((frame, index) => {
    const output = controller.update(frame.observations, frame.t);
    outputs.push(output);
    for (const event of output.events) events.push({ t: frame.t, frame: index, event });
    onFrame?.(output, frame, index);
  });
  return { outputs, events };
}

export interface TickedReplay extends ReplayResult {
  /** tick() 的输出，按时间顺序（不含 update 的输出） */
  tickOutputs: GestureOutput[];
}

/**
 * 回放一段序列，并在每两帧推理之间插入 ticks 次 tick()——模拟「渲染帧率高于推理帧率、
 * 渲染循环每个渲染帧都调一次 tick()」的调用方（165fps 渲染对 30Hz 推理，两次推理之间约 5 次）。
 *
 * outputs 只含 update() 的输出，tick() 的输出单独放在 tickOutputs；两者的事件都按时间顺序收进 events。
 * 用法：同一段序列分别用 ticks = 0 与 ticks > 0 跑一遍，识别结果（事件、id、标签、速度读数）必须一致。
 */
export function replayWithTicks(controller: GestureController, frames: RecordedFrame[], ticks: number): TickedReplay {
  const outputs: GestureOutput[] = [];
  const tickOutputs: GestureOutput[] = [];
  const events: TimestampedEvent[] = [];
  frames.forEach((frame, index) => {
    const collect = (output: GestureOutput): void => {
      for (const event of output.events) events.push({ t: frame.t, frame: index, event });
    };
    const output = controller.update(frame.observations, frame.t);
    outputs.push(output);
    collect(output);
    for (let k = 1; k <= ticks; k++) {
      const ticked = controller.tick(frame.t + (FRAME_MS * k) / (ticks + 1));
      tickOutputs.push(ticked);
      collect(ticked);
    }
  });
  return { outputs, events, tickOutputs };
}

/* --------------------------------- 按目标 openness 找姿态 --------------------------------- */

let opennessTable: Array<{ curl: number; openness: number }> | null = null;

/** uniformPose 的弯曲度与 openness 的对应表（无噪声，201 个采样点） */
function table(): Array<{ curl: number; openness: number }> {
  if (!opennessTable) {
    const rng = mulberry32(99);
    opennessTable = [];
    for (let i = 0; i <= 200; i++) {
      const curl = i / 200;
      const features = classifyHand(synthHand(uniformPose(curl), { rotation: { yaw: 180 } }, rng));
      opennessTable.push({ curl, openness: features?.openness ?? 0 });
    }
  }
  return opennessTable;
}

/**
 * 找出一个 uniformPose，使它的 openness 等于目标值（线性插值，误差 < 0.005）。
 * openness 随弯曲度增大而减小。
 */
export function curlForOpenness(target: number): number {
  const samples = table();
  const goal = Math.min(1, Math.max(0, target));
  for (let i = 0; i < samples.length; i++) {
    if (samples[i].openness <= goal) {
      const hi = samples[i];
      const lo = samples[i - 1] ?? hi;
      const span = lo.openness - hi.openness;
      const t = span > 1e-9 ? (lo.openness - goal) / span : 0;
      return lo.curl + (hi.curl - lo.curl) * Math.min(1, Math.max(0, t));
    }
  }
  return 1;
}
