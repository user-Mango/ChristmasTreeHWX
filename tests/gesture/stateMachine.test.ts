/**
 * 状态机的定量验收（任务书第 2 项：迟滞）+ 各个小部件的单元测试。
 *
 * 核心主张：阈值附近的轻微抖动绝不能让标签来回切换。做法分两层验证：
 *  - 部件级：直接给 GestureVote / HysteresisFlag / HandStateMachine 喂脚本化的数值序列；
 *  - 管线级：用合成手让 openness 真的在阈值附近波动，跑完整的 GestureController。
 */
import { describe, expect, it } from 'vitest';
import { mulberry32, type Rng } from '../../src/core/math';
import type { GestureLabel } from '../../src/gesture/types';
import { GestureController, DEFAULT_GESTURE_OPTIONS } from '../../src/gesture/GestureController';
import type { HandFeatures } from '../../src/gesture/GestureClassifier';
import {
  BurstDetector,
  ExponentialAverage,
  GestureVote,
  HandStateMachine,
  HysteresisFlag,
  SmoothedValue,
  VelocityTracker,
} from '../../src/gesture/GestureStateMachine';
import { Scenario, curlForOpenness, replaySequence } from '../helpers/sequences';
import { POSE, pinchPose, synthHand, uniformPose } from '../helpers/syntheticHand';

const VOTE = { minFrames: 3, minDurationMs: 60, windowSize: 4, minShare: 0.7, minConfidence: 0.4 };
const FRAME = 1000 / 30;
const LOOK = { rotation: { yaw: 180 } };

/** 构造一份「张开手掌」的特征，按需覆盖字段 */
function features(overrides: Partial<HandFeatures> = {}): HandFeatures {
  return {
    gesture: 'open',
    openness: 1,
    pinch: 0,
    confidence: 0.95,
    shape: 'open',
    pinchRatio: 1,
    fingerExtension: [1, 1, 1, 1],
    straight: [true, true, true, true],
    straightCount: 4,
    indexStraight: true,
    thumbExtension: 1,
    thumbStraight: true,
    indexOut: true,
    plausibility: 1,
    scale: 0.09,
    source: 'world',
    ...overrides,
  };
}

/** 四根手指都没伸直。标上类型让数组按只读元组推断（否则展开进 features() 时类型对不上） */
const NO_FINGERS: Partial<HandFeatures> = { straight: [false, false, false, false], straightCount: 0, indexStraight: false, thumbStraight: false, thumbExtension: 0 };

const machine = (): HandStateMachine =>
  new HandStateMachine({
    classifier: DEFAULT_GESTURE_OPTIONS.classifier,
    vote: VOTE,
    pinchConfirmFrames: 2,
    pinchConfirmMs: 0,
    pinchReleaseFrames: 3,
    pinchGuardMs: 250,
    pinchAlpha: 0.4,
  });

/**
 * 把一串特征喂给状态机，返回每一步之后的稳定标签（不含预热）。
 * warmup 用来把状态机先带到起始标签。
 */
function runStates(list: HandFeatures[], warmup: HandFeatures[] = []): GestureLabel[] {
  const state = machine();
  let time = 0;
  let previous = state.gesture;
  for (const item of warmup) {
    state.update(item, previous, time);
    previous = state.gesture;
    time += FRAME;
  }
  return list.map((item) => {
    state.update(item, previous, time);
    previous = state.gesture;
    time += FRAME;
    return state.gesture;
  });
}

/** 标签一旦离开当前值就不再回去：返回 false 表示出现了 A→B→A */
function neverRevisits(labels: GestureLabel[]): boolean {
  let current = labels[0];
  const left = new Set<GestureLabel>();
  for (const label of labels) {
    if (label === current) continue;
    if (left.has(label)) return false;
    left.add(current);
    current = label;
  }
  return true;
}

describe('GestureVote · 标签去抖', () => {
  it('候选标签要连续 3 帧且窗口占比 ≥ 70% 才切换', () => {
    const vote = new GestureVote(VOTE);
    expect(vote.push('open', 0.9, 0)).toBe(false);
    expect(vote.push('fist', 0.9, FRAME)).toBe(false);
    expect(vote.push('fist', 0.9, FRAME * 2)).toBe(false);
    expect(vote.label).toBe('none');
    expect(vote.push('fist', 0.9, FRAME * 3)).toBe(true);
    expect(vote.label).toBe('fist');
  });

  it('来回跳动的候选永远不会切换', () => {
    const vote = new GestureVote(VOTE);
    for (let i = 0; i < 200; i++) vote.push(i % 2 ? 'fist' : 'open', 0.9, i * FRAME);
    expect(vote.label).toBe('none');
  });

  it('置信度低于门槛的帧不参与投票：既不支持也不反对', () => {
    // 低置信度帧夹在中间：run 不增长，但也不清零
    const vote = new GestureVote(VOTE);
    vote.push('fist', 0.9, 0);
    vote.push('fist', 0.9, FRAME);
    vote.push('fist', 0.1, FRAME * 2);
    vote.push('fist', 0.1, FRAME * 3);
    expect(vote.label).toBe('none');
    vote.push('fist', 0.9, FRAME * 4);
    expect(vote.label).toBe('fist');
    // 全是低置信度：永远不切
    const blind = new GestureVote(VOTE);
    for (let i = 0; i < 50; i++) blind.push('open', 0.39, i * FRAME);
    expect(blind.label).toBe('none');
  });

  it('窗口占比不足 70% 不切换；候选中断后重新计数', () => {
    // open, fist, fist, fist → 75%：切
    const a = new GestureVote(VOTE);
    a.push('open', 0.9, 0);
    a.push('fist', 0.9, FRAME);
    a.push('fist', 0.9, FRAME * 2);
    expect(a.push('fist', 0.9, FRAME * 3)).toBe(true);

    // fist, none, fist, fist：fist 的连续计数在第 3 帧被 none 打断，从第 3 帧重新数
    const b = new GestureVote(VOTE);
    b.push('fist', 0.9, 0);
    b.push('none', 0.9, FRAME);
    b.push('fist', 0.9, FRAME * 2);
    expect(b.push('fist', 0.9, FRAME * 3)).toBe(false);
    // 第 4 帧：连续 3 帧，窗口 [none, fist, fist, fist] = 75% → 切
    expect(b.push('fist', 0.9, FRAME * 4)).toBe(true);

    // 候选才连续 2 帧（窗口 [open, open, fist, fist] 只有 50%）：不切
    const c = new GestureVote(VOTE);
    for (let i = 0; i < 3; i++) c.push('open', 0.9, FRAME * i);
    c.push('fist', 0.9, FRAME * 3);
    expect(c.push('fist', 0.9, FRAME * 4)).toBe(false);

    // 交替出现：run 永远到不了 3
    const d = new GestureVote(VOTE);
    for (let i = 0; i < 40; i++) d.push(i % 2 ? 'none' : 'fist', 0.9, i * FRAME);
    expect(d.label).toBe('none');
  });

  it('有最短持续时间：60Hz 下连续 3 帧只有 33ms，不够', () => {
    const vote = new GestureVote(VOTE);
    const interval = 1000 / 60;
    vote.push('fist', 0.9, 0);
    vote.push('fist', 0.9, interval);
    vote.push('fist', 0.9, interval * 2);
    expect(vote.label).toBe('none');
    vote.push('fist', 0.9, interval * 3);
    expect(vote.label).toBe('none'); // 50ms：刚好不够
    expect(vote.push('fist', 0.9, interval * 4)).toBe(true);
  });
});

describe('HysteresisFlag · 迟滞开关', () => {
  const options = { enterBelow: 0.2, exitAbove: 0.3, confirmFrames: 2, releaseFrames: 3 };

  it('进入用低阈值、退出用高阈值，且各需连续帧数确认', () => {
    const flag = new HysteresisFlag(options);
    expect(flag.update(0.25, true)).toBeNull(); // 在迟滞带内：不进入
    expect(flag.value).toBe(false);
    expect(flag.update(0.19, true)).toBeNull(); // 第 1 帧
    expect(flag.update(0.19, true)).toBe('on');
    expect(flag.update(0.25, true)).toBeNull(); // 在迟滞带内：不退出
    expect(flag.update(0.29, true)).toBeNull();
    expect(flag.value).toBe(true);
    expect(flag.update(0.31, true)).toBeNull(); // 第 1 帧
    expect(flag.update(0.31, true)).toBeNull(); // 第 2 帧
    expect(flag.update(0.31, true)).toBe('off');
  });

  it('绕着单个阈值 ±0.06 抖动最多翻转一次，不会来回', () => {
    const periods = [2, 3, 4, 6, 8, 13, 21];
    for (const center of [0.2, 0.3]) {
      for (const period of periods) {
        // 中心是进入阈值时从「关」开始，中心是退出阈值时从「开」开始
        const flag = new HysteresisFlag(options);
        if (center === 0.3) {
          flag.update(0.1, true);
          flag.update(0.1, true);
        }
        let flips = 0;
        for (let i = 0; i < 240; i++) {
          if (flag.update(center + 0.06 * Math.sin((i * 2 * Math.PI) / period), true)) flips++;
        }
        expect(flips, `center=${center} period=${period}`).toBeLessThanOrEqual(1);
      }
    }
  });

  it('前提不成立时视同不满足：连续 3 帧后关闭', () => {
    const flag = new HysteresisFlag(options);
    flag.update(0.1, true);
    flag.update(0.1, true);
    expect(flag.value).toBe(true);
    expect(flag.update(0.1, false)).toBeNull();
    expect(flag.update(0.1, false)).toBeNull();
    expect(flag.update(0.1, false)).toBe('off');
  });

  it('时间下限：帧数不够表达时长时（高帧率），开启还要持续满指定时长；中途断一次就重新计时', () => {
    // 60Hz 下 confirmFrames = 1：光看帧数下一帧就开了，加上 250ms 的下限后要等满时长
    const quick = { ...options, confirmFrames: 1 };
    const step = 1000 / 60;
    const flag = new HysteresisFlag(quick);
    let turnedOnAt = -1;
    for (let i = 0; i < 30; i++) {
      if (flag.update(0.1, true, i * step, 250) === 'on') {
        turnedOnAt = i * step;
        break;
      }
    }
    expect(turnedOnAt).toBeGreaterThanOrEqual(250);
    expect(turnedOnAt).toBeLessThan(250 + step);
    const again = new HysteresisFlag(quick);
    again.update(0.1, true, 0, 250);
    expect(again.update(0.1, true, 200, 250)).toBeNull();
    expect(again.value).toBe(false);
    again.update(0.5, true, 210, 250); // 断开一次
    expect(again.update(0.1, true, 220, 250)).toBeNull(); // 重新计时：才 10ms
    expect(again.update(0.1, true, 400, 250)).toBeNull(); // 180ms：还不够
    expect(again.update(0.1, true, 480, 250)).toBe('on'); // 260ms
  });
});

describe('VelocityTracker · 跳变门控的速度', () => {
  it('返回滑动平均速度；第一帧没有速度', () => {
    const tracker = new VelocityTracker({ windowMs: 70, jumpThreshold: 0.2 });
    expect(tracker.update(0.5, 0.5, 0)).toBeNull();
    const v = tracker.update(0.52, 0.5, FRAME) as { vx: number; vy: number; speed: number };
    expect(v.vx).toBeCloseTo(0.6, 9);
    expect(v.speed).toBeCloseTo(0.6, 9);
  });

  it('单帧跳变不进入平均，也不打断速度估计', () => {
    const tracker = new VelocityTracker({ windowMs: 70, jumpThreshold: 0.2 });
    expect(tracker.update(0.5, 0.5, 0)).toBeNull();
    tracker.update(0.52, 0.5, FRAME); // 速度 0.6/s
    expect(tracker.update(0.95, 0.5, FRAME * 2)).toBeNull(); // 跳变帧：丢弃
    // 下一帧回到原位：相对于上一次「有效」位置求速度，这一段位移为 0；
    // 平均里是「跳变前的 0.6」和「现在的 0」，没有被连累成第二次跳变
    const after = tracker.update(0.52, 0.5, FRAME * 3) as { speed: number };
    expect(after.speed).toBeCloseTo(0.3, 9);
  });

  it('rebase 之后从新位置重新起算', () => {
    const tracker = new VelocityTracker({ windowMs: 70, jumpThreshold: 0.2 });
    tracker.update(0.5, 0.5, 0);
    tracker.update(0.52, 0.5, FRAME);
    tracker.rebase(0.9, 0.5, FRAME * 2); // 轨迹确认了一次真实跳变：历史清空、基准换成新位置
    // 相对基准位移 0：不是跳变，速度样本为 0
    const v = tracker.update(0.9, 0.5, FRAME * 3) as { speed: number };
    expect(v.speed).toBe(0);
    // 新样本 0.9/s 与上一帧的 0 取平均
    const moved = tracker.update(0.93, 0.5, FRAME * 4) as { vx: number };
    expect(moved.vx).toBeCloseTo(0.45, 9);
  });

  it('时间没有推进时不产生速度样本', () => {
    const tracker = new VelocityTracker({ windowMs: 70, jumpThreshold: 0.2 });
    expect(tracker.update(0.5, 0.5, 100)).toBeNull();
    expect(tracker.update(0.7, 0.5, 100)).toBeNull(); // 同一时间戳
  });

  it('按时间窗平均，与帧率无关：30Hz 下窗口里是 3 个样本，15Hz 下是 2 个', () => {
    const run = (fps: number, speeds: number[]) => {
      const tracker = new VelocityTracker({ windowMs: 70, jumpThreshold: 0.2 });
      const step = 1000 / fps;
      let x = 0.5;
      tracker.update(x, 0.5, 0);
      const out: number[] = [];
      speeds.forEach((speed, i) => {
        x += speed * (step / 1000);
        out.push((tracker.update(x, 0.5, (i + 1) * step) as { speed: number }).speed);
      });
      return out;
    };
    // 速度序列：1.0 → 2.0 → 2.0。30Hz 的窗口跨 3 帧（含起步前的 1.0），15Hz 只跨 2 帧
    expect(run(30, [1, 2, 2]).map((v) => Number(v.toFixed(6)))).toEqual([1, 1.5, 1.666667]);
    expect(run(15, [1, 2, 2]).map((v) => Number(v.toFixed(6)))).toEqual([1, 1.5, 2]);
    // 60Hz：窗口里是 4 个样本（70ms ≈ 4.2 帧）
    expect(run(60, [2, 2, 2, 2]).at(-1)).toBeCloseTo(2, 9);
  });
});

describe('BurstDetector · 快速挥手', () => {
  const options = { speed: 1.7, minFrames: 3, minDurationMs: 60, cooldownMs: 1200 };

  it('速度超过阈值并连续 3 帧才触发；之后进入冷却', () => {
    const burst = new BurstDetector(options);
    expect(burst.update(2.2, 0, 0, true)).toBeNull();
    expect(burst.update(2.2, 0, FRAME, true)).toBeNull();
    const hit = burst.update(2.2, 0, FRAME * 2, true);
    expect(hit?.x).toBeCloseTo(1, 9);
    expect(hit?.y).toBeCloseTo(0, 9);
    expect(hit?.speed).toBeCloseTo(2.2, 9);
    // 冷却期内：连续快速移动也不会再触发
    for (let i = 3; i < 20; i++) expect(burst.update(2.2, 0, FRAME * i, true)).toBeNull();
  });

  it('帧率变了判定不变：15Hz 下两帧（67ms）就触发，60Hz 下仍要持续到 67ms', () => {
    // 15Hz：一段 230ms 的挥手只有三四个采样，还要等第 3 帧就错过了
    const slow = new BurstDetector(options);
    const step15 = 1000 / 15;
    expect(slow.update(2.2, 0, 0, true)).toBeNull();
    expect(slow.update(2.2, 0, step15, true)?.speed).toBeCloseTo(2.2, 9);
    // 60Hz：第 3 帧才过了 33ms，不够；第 5 帧（67ms）才触发
    const fast = new BurstDetector(options);
    const step60 = 1000 / 60;
    let hitAt = -1;
    for (let i = 0; i < 6; i++) {
      if (fast.update(2.2, 0, i * step60, true)) {
        hitAt = i;
        break;
      }
    }
    expect(hitAt).toBe(4);
    // 时间没推进时连着几帧也不算「持续」
    const stuck = new BurstDetector(options);
    expect(stuck.update(2.2, 0, 0, true)).toBeNull();
    expect(stuck.update(2.2, 0, 0, true)).toBeNull();
  });

  it('方向用屏幕空间（y 向上为正）', () => {
    const burst = new BurstDetector(options);
    for (let i = 0; i < 2; i++) burst.update(0, 3, FRAME * i, true);
    const hit = burst.update(0, 3, FRAME * 2, true); // 指针 y 在增大 = 向下移动
    expect(hit?.x).toBeCloseTo(0, 9);
    expect(hit?.y).toBeCloseTo(-1, 9);
  });

  it('低于阈值或不满足前提时重新计数', () => {
    const slow = new BurstDetector(options);
    for (let i = 0; i < 100; i++) slow.update(0.8, 0, FRAME * i, true);
    expect(slow.cooldownUntilMs).toBe(-Infinity);

    const gated = new BurstDetector(options);
    gated.update(2.2, 0, 0, true);
    gated.update(2.2, 0, FRAME, true);
    expect(gated.update(2.2, 0, FRAME * 2, false)).toBeNull(); // 本帧不允许（例如开始捏合）
    expect(gated.update(2.2, 0, FRAME * 3, true)).toBeNull();
    expect(gated.update(2.2, 0, FRAME * 4, true)).toBeNull();
    expect(gated.update(2.2, 0, FRAME * 5, true)).not.toBeNull();
  });
});

describe('平滑量', () => {
  it('SmoothedValue：第一个样本直接作为初值，之后按时间常数收敛', () => {
    const value = new SmoothedValue(12);
    expect(value.update(0.8, 0)).toBe(0.8);
    const after = value.update(1, FRAME * 10);
    expect(after).toBeGreaterThan(0.8);
    expect(after).toBeLessThan(1);
    // 从指定初值出发：本帧不动
    value.reset(0);
    expect(value.update(1, 5000)).toBe(0);
    expect(value.update(1, 5050)).toBeGreaterThan(0);
    // 非法目标不推进
    const before = value.current;
    expect(value.update(Number.NaN, 5100)).toBe(before);
  });

  it('ExponentialAverage：按帧收敛', () => {
    const average = new ExponentialAverage(0.5);
    expect(average.update(1)).toBe(1);
    expect(average.update(0)).toBe(0.5);
    expect(average.update(Number.NaN)).toBe(0.5);
  });
});

describe('HandStateMachine · 单手状态', () => {
  it('捏合开关翻转时标签随之变为 pinch / 恢复为底层手型', () => {
    const state = machine();
    const hooked = features({ openness: 0.3, ...NO_FINGERS });
    // 底层手型是 none（手指都没伸直），先稳定下来
    for (let i = 0; i < 5; i++) state.update(hooked, 'none', i * FRAME);
    expect(state.gesture).toBe('none');
    const closed = { ...hooked, pinchRatio: 0.1 };
    expect(state.update(closed, 'none', FRAME * 5)?.pinchChanged).toBeNull(); // 连续 2 帧确认：第 1 帧
    expect(state.update(closed, 'none', FRAME * 6)?.pinchChanged).toBe('start');
    expect(state.gesture).toBe('pinch');
    // 迟滞带内保持
    state.update({ ...hooked, pinchRatio: 0.25 }, 'pinch', FRAME * 7);
    expect(state.pinching).toBe(true);
    // 连续 3 帧超过退出阈值才结束
    const open = { ...hooked, pinchRatio: 0.4 };
    for (let i = 0; i < 2; i++) state.update(open, 'pinch', FRAME * (8 + i));
    expect(state.pinching).toBe(true);
    expect(state.update(open, 'pinch', FRAME * 10)?.pinchChanged).toBe('end');
    expect(state.gesture).toBe('none');
  });

  it('刚松开拳头时，捏合形状要保持满 pinchGuardMs 才算开始；从张开的手捏合不受影响', () => {
    const state = machine();
    const fist = features({ openness: 0.05, ...NO_FINGERS, pinchRatio: 0.45, indexOut: false });
    for (let i = 0; i < 5; i++) state.update(fist, 'none', i * FRAME);
    expect(state.gesture).toBe('fist');
    // 松开途中：几何上就是捏合的形状（食指伸出、指尖相触），底层手型随之不再是握拳
    const passing = features({ openness: 0.12, ...NO_FINGERS, pinchRatio: 0.15, indexOut: true });
    let previous = state.gesture;
    let leftFistAt = -1;
    let startedAt = -1;
    for (let i = 0; i < 20; i++) {
      const time = FRAME * (5 + i);
      const change = state.update(passing, previous, time);
      previous = state.gesture;
      if (leftFistAt < 0 && state.gesture !== 'fist') leftFistAt = time;
      if (change?.pinchChanged === 'start') {
        startedAt = time;
        break;
      }
    }
    expect(leftFistAt).toBeGreaterThan(0);
    // 帧数早就够了（2 帧），是时间下限在把关：捏合形状从第 5 帧起连续保持满 250ms 才开始
    const shapeSince = FRAME * 5;
    expect(startedAt).toBeGreaterThanOrEqual(shapeSince + 250);
    expect(startedAt).toBeLessThan(shapeSince + 250 + FRAME);
    // 对照：从张开的手捏合，2 帧就开始
    const fresh = machine();
    for (let i = 0; i < 5; i++) fresh.update(features({ openness: 1 }), 'none', i * FRAME);
    expect(fresh.gesture).toBe('open');
    const pinch = features({ openness: 0.3, ...NO_FINGERS, pinchRatio: 0.1, indexOut: true });
    expect(fresh.update(pinch, 'open', FRAME * 5)?.pinchChanged).toBeNull();
    expect(fresh.update(pinch, 'none', FRAME * 6)?.pinchChanged).toBe('start');
  });

  it('没有新观测的帧状态不变；forceRelease 返回之前是否在捏合', () => {
    const state = machine();
    state.update(features({ pinchRatio: 0.1 }), 'none', 0);
    state.update(features({ pinchRatio: 0.1 }), 'none', FRAME);
    expect(state.pinching).toBe(true);
    expect(state.update(null, 'pinch', FRAME * 2)).toBeNull();
    expect(state.pinching).toBe(true);
    expect(state.forceRelease()).toBe(true);
    expect(state.forceRelease()).toBe(false);
  });

  it('指尖在单个阈值附近 ±0.06 抖动，openness 类标签最多离开一次，不会来回切换', () => {
    const periods = [2, 3, 4, 6, 8, 13, 21, 34];
    const fistLike = (openness: number): HandFeatures => features({ openness, ...NO_FINGERS, pinchRatio: 0.5 });
    const openLike = (openness: number): HandFeatures => features({ openness });
    const cases: Array<{ name: string; center: number; start: GestureLabel; make: (openness: number) => HandFeatures; warm: HandFeatures }> = [
      { name: '握拳退出阈值 0.32', center: 0.32, start: 'fist', make: fistLike, warm: fistLike(0.05) },
      { name: '握拳进入阈值 0.18', center: 0.18, start: 'none', make: fistLike, warm: fistLike(0.3) },
      { name: '张开退出阈值 0.58', center: 0.58, start: 'open', make: openLike, warm: openLike(1) },
      { name: '张开进入阈值 0.72', center: 0.72, start: 'none', make: openLike, warm: openLike(0.65) },
    ];
    for (const item of cases) {
      for (const period of periods) {
        const stream: HandFeatures[] = [];
        for (let i = 0; i < 240; i++) stream.push(item.make(item.center + 0.06 * Math.sin((i * 2 * Math.PI) / period)));
        const labels = runStates(stream, Array(5).fill(item.warm));
        expect(labels[0], `${item.name} period=${period}`).toBe(item.start);
        const switches = labels.filter((label, index) => index > 0 && label !== labels[index - 1]).length;
        expect(switches, `${item.name} period=${period}`).toBeLessThanOrEqual(1);
        expect(neverRevisits(labels), `${item.name} period=${period}`).toBe(true);
      }
    }
  });
});

/* ------------------------------------- 管线级（合成手） ------------------------------------- */

/** 往序列里追加一段「openness 围绕 center 波动」的帧（经合成手 → 完整管线） */
function appendOpennessOscillation(scenario: Scenario, center: number, amplitude: number, period: number, frames: number, noise = 0.01): void {
  const rng: Rng = mulberry32(100 + period);
  scenario.add(frames, (index) => {
    const openness = center + amplitude * Math.sin((index * 2 * Math.PI) / period);
    return [synthHand(uniformPose(curlForOpenness(openness)), { ...LOOK, noise }, rng)];
  });
}

/** 每帧的主手标签 */
function labelTrack(outputs: Array<{ hands: Array<{ gesture: GestureLabel } | null> }>): GestureLabel[] {
  return outputs.map((output) => (output.hands[0] ?? output.hands[1])?.gesture ?? 'none');
}

describe('迟滞（任务书第 2 项）· 合成手跑完整管线', () => {
  it('openness 在 0.5 附近以 ±0.08 抖动的 120 帧：标签切换次数 ≤ 2', () => {
    const periods = [2, 3, 5, 8, 13, 21, 34];
    for (const period of periods) {
      const scenario = new Scenario(30, 11);
      // 先稳定在「张开」，再进入抖动区
      scenario.hold(POSE.open, 12, { ...LOOK, noise: 0.01 });
      appendOpennessOscillation(scenario, 0.5, 0.08, period, 120);
      const labels = labelTrack(replaySequence(new GestureController(), scenario.frames).outputs);
      const switches = labels.filter((label, index) => index > 0 && label !== labels[index - 1]).length;
      expect(switches, `period=${period}：${labels.join('→')}`).toBeLessThanOrEqual(2);
    }
  });

  it('这一段实际测到的 openness 确实在 0.42 ~ 0.58 之间，并且稳定在 none', () => {
    const scenario = new Scenario(30, 11);
    scenario.hold(POSE.open, 12, { ...LOOK, noise: 0.01 });
    appendOpennessOscillation(scenario, 0.5, 0.08, 8, 120, 0);
    const { outputs } = replaySequence(new GestureController(), scenario.frames);
    // 单手 openness 有约 50ms 的平滑：跳过从「张开」落下来的前几帧
    const zone = outputs.slice(18);
    const openness = zone.map((output) => (output.hands[0] ?? output.hands[1])?.openness ?? Number.NaN);
    const values = openness.map((value) => Number(value.toFixed(4)));
    const span = Math.max(...values) - Math.min(...values);
    console.log(`[hysteresis] 抖动区实测 openness：${Math.min(...values)} ~ ${Math.max(...values)}（原始 0.42 ~ 0.58，平滑后幅度保留 ${(span / 0.16).toFixed(2)}）`);
    expect(Math.min(...values)).toBeGreaterThan(0.42);
    expect(Math.max(...values)).toBeLessThan(0.58);
    expect(span).toBeGreaterThan(0.08); // 确实在波动
    expect(new Set(labelTrack(zone))).toEqual(new Set(['none']));
  });

  it('握拳 / 张开的退出阈值附近 ±0.06 抖动：一旦离开就不再回去', () => {
    const cases = [
      { name: '握拳', pose: POSE.fist, label: 'fist' as GestureLabel, center: 0.32 },
      { name: '张开', pose: POSE.open, label: 'open' as GestureLabel, center: 0.58 },
    ];
    for (const item of cases) {
      for (const period of [2, 3, 5, 8, 13, 21]) {
        const scenario = new Scenario(30, 5);
        scenario.hold(item.pose, 12, { ...LOOK, noise: 0.01 });
        appendOpennessOscillation(scenario, item.center, 0.06, period, 120);
        const { outputs, events } = replaySequence(new GestureController(), scenario.frames);
        const labels = labelTrack(outputs);
        expect(labels[11], `${item.name} period=${period}`).toBe(item.label);
        const after = labels.slice(12);
        // 快抖动时可能一直不离开；只要离开了，后面就不再出现原来的标签
        const firstChange = after.findIndex((label) => label !== item.label);
        if (firstChange >= 0) expect(after.slice(firstChange).some((label) => label === item.label), `${item.name} period=${period}`).toBe(false);
        const gestureEvents = events.filter((entry) => entry.event.type === 'gesture');
        expect(gestureEvents.length, `${item.name} period=${period}`).toBeLessThanOrEqual(2);
      }
    }
  });

  it('捏合：两指距离在进入 / 退出阈值附近 ±0.06 抖动，pinchStart / pinchEnd 不会成对反复出现', () => {
    const rng: Rng = mulberry32(17);
    for (const center of [0.2, 0.3]) {
      for (const period of [2, 3, 5, 8, 13, 21]) {
        const scenario = new Scenario(30, 23);
        // 中心是进入阈值：从未捏合开始；中心是退出阈值：从已经捏合开始
        scenario.hold(pinchPose(center === 0.3 ? 0.1 : 0.5), 10, { ...LOOK, noise: 0.008 });
        scenario.add(120, (index) => {
          const gap = center + 0.06 * Math.sin((index * 2 * Math.PI) / period);
          return [synthHand(pinchPose(gap), { ...LOOK, noise: 0.008 }, rng)];
        });
        const { outputs, events } = replaySequence(new GestureController(), scenario.frames);
        const flips = events
          .filter((entry) => entry.event.type === 'pinchStart' || entry.event.type === 'pinchEnd')
          .map((entry) => entry.event.type);
        // 翻转序列只能是 []、[start]、[start, end]：最多进入一次、最多退出一次，且不会 start → end → start
        expect(flips.length <= 2 && flips.every((type, index) => type === (index % 2 === 0 ? 'pinchStart' : 'pinchEnd')), `center=${center} period=${period}：${flips.join('→')}`).toBe(true);
        const finalPinching = (outputs[outputs.length - 1].hands[0] ?? outputs[outputs.length - 1].hands[1])?.pinching ?? false;
        if (center === 0.3) {
          // 从已经捏合开始：快抖动（连续不够 3 帧超过退出阈值）就一直保持捏合
          expect(flips[0], `center=${center} period=${period}`).toBe('pinchStart');
          expect(finalPinching, `center=${center} period=${period}`).toBe(flips.length === 1);
        } else {
          // 围绕进入阈值：最多进入一次，进入后不会退出（到不了退出阈值）
          expect(finalPinching, `center=${center} period=${period}`).toBe(flips.length === 1);
        }
      }
    }
  });
});
