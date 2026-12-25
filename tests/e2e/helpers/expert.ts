/**
 * 脚本化的「测试者」：根据验收器当前阶段的提示，用参数化合成手做出对应动作。
 * 供验收器的自检（vitest）与验收页的端到端测试（Playwright）共用——
 * 两处都要回答同一个问题：一个照着提示做对动作的人，能不能被真实手势管线判为成功。
 */

import type { GestureOutput, HandObservation } from '../../../src/gesture/types';
import type { GestureSpec } from '../../../src/tools/AcceptanceRunner';
import { makeHandFrame, seededRandom, type HandPose } from './hand';

/** 验收器暴露给测试者的最小状态 */
export interface RunnerView {
  phase: string;
  prompt: string;
}

export interface PerformerMemory {
  x: number;
  y: number;
  gap: number;
  random: () => number;
}

export const createMemory = (seed = 101): PerformerMemory => ({ x: 0.3, y: 0.5, gap: 0.07, random: seededRandom(seed) });

const READY_POSE: Record<string, HandPose> = {
  fist: 'open',
  open: 'fist',
  pinch: 'open',
  pinchMove: 'open',
  burst: 'relax',
  rotate: 'relax',
  tilt: 'relax',
};

/** 照着提示做出正确动作的测试者 */
export function expertFrames(spec: GestureSpec | null, runner: RunnerView, memory: PerformerMemory): HandObservation[] {
  const one = (pose: HandPose, x = 0.5, y = 0.5, handedness: 'Right' | 'Left' = 'Right') => [
    makeHandFrame({ pose, pointer: { x, y }, jitter: 0.0015, rng: memory.random, handedness }),
  ];
  if (!spec) return one('relax', 0.3, 0.5);
  if (spec.id === 'zoom') {
    if (runner.phase !== 'action') memory.gap = 0.07;
    else memory.gap = Math.min(0.4, memory.gap + 0.008);
    return [...one('open', 0.5 - memory.gap, 0.5, 'Left'), ...one('open', 0.5 + memory.gap, 0.5, 'Right')];
  }
  if (runner.phase !== 'action') {
    // 起始 / 休息阶段：回到原位摆好起始手型
    memory.x = 0.3;
    memory.y = 0.5;
    return one(READY_POSE[spec.id] ?? 'relax', memory.x, memory.y);
  }
  switch (spec.id) {
    case 'fist':
      return one('fist', 0.5, 0.5);
    case 'open':
      return one('open', 0.5, 0.5);
    case 'pinch':
      return one('pinch', 0.5, 0.5);
    case 'pinchMove':
      if (runner.prompt.startsWith('拇指与食指捏合')) return one('pinch', 0.5, 0.5);
      if (runner.prompt.startsWith('保持捏合')) {
        memory.x += 0.02;
        return one('pinch', memory.x, 0.5);
      }
      return one('open', memory.x, 0.5);
    case 'burst':
      memory.x = memory.x >= 0.85 ? 0.15 : memory.x + 0.07;
      return one('open', memory.x, 0.5);
    case 'rotate':
      // 提示里的「向右」是镜像画面里的右，对应未镜像的摄像头画面 x 减小
      memory.x = Math.max(0.1, memory.x - 0.012);
      return one('relax', memory.x, 0.5);
    case 'tilt':
      memory.y = Math.max(0.1, memory.y - 0.012);
      return one('relax', 0.5, memory.y);
    default:
      return one('relax', 0.3, 0.5);
  }
}

/** 什么都不做的测试者：一直举着张开的手 */
export function idleFrames(memory: PerformerMemory): HandObservation[] {
  return [makeHandFrame({ pose: 'open', pointer: { x: 0.5, y: 0.5 }, jitter: 0.0015, rng: memory.random })];
}

/** 控制器的最小接口：自检用真实的 GestureController，端到端测试里可以替换成页面内的桥接 */
export interface GesturePipeline {
  update(observations: HandObservation[], timestampMs: number): GestureOutput;
}
