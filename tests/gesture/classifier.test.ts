/**
 * 分类器的定量验收（任务书第 1 项）+ 各种不变性。
 *
 * 样本由合成手生成：每种手势 200 个，带随机位置 / 尺度 / 三维旋转 / 左右手，
 * 叠加 σ = 0.015·s 的关键点噪声（MediaPipe 在 640×480 下的典型抖动量级）。
 */
import { describe, expect, it } from 'vitest';
import { mulberry32, type Rng } from '../../src/core/math';
import {
  classifyHand,
  DEFAULT_CLASSIFIER_THRESHOLDS,
  type HandFeatures,
} from '../../src/gesture/GestureClassifier';
import type { HandObservation } from '../../src/gesture/types';
import {
  POSE,
  pinchPose,
  randomPlacement,
  randomPose,
  synthHand,
  synthHandMixed,
  uniformPose,
  type HandPlacement,
  type HandPose,
} from '../helpers/syntheticHand';

type GestureName = 'fist' | 'open' | 'pinch' | 'point';
const GESTURES: GestureName[] = ['fist', 'open', 'pinch', 'point'];
const SAMPLES_PER_GESTURE = 200;
const TYPICAL_NOISE = 0.015;
const STRESS_NOISE = 0.025;

interface Tally {
  correct: number;
  total: number;
  confusion: Record<string, number>;
}

function evaluate(noise: number, seed: number): Record<GestureName, Tally> {
  const rng = mulberry32(seed);
  const result = {} as Record<GestureName, Tally>;
  for (const label of GESTURES) {
    const tally: Tally = { correct: 0, total: 0, confusion: {} };
    for (let i = 0; i < SAMPLES_PER_GESTURE; i++) {
      const observation = synthHand(randomPose(label, rng), { ...randomPlacement(rng), noise }, rng);
      const predicted = classifyHand(observation)?.gesture ?? 'invalid';
      tally.total++;
      if (predicted === label) tally.correct++;
      else tally.confusion[predicted] = (tally.confusion[predicted] ?? 0) + 1;
    }
    result[label] = tally;
  }
  return result;
}

function randomCloud(rng: Rng, scale = 0.1): HandObservation {
  const point = (): { x: number; y: number; z: number } => ({ x: rng() * scale, y: rng() * scale, z: rng() * scale });
  return {
    handedness: 'Right',
    handednessScore: 0.98,
    landmarks: Array.from({ length: 21 }, point),
    worldLandmarks: Array.from({ length: 21 }, point),
  };
}

describe('GestureClassifier · 准确率', () => {
  it('四种手势各 200 个带噪声样本，准确率 ≥ 97%', () => {
    const result = evaluate(TYPICAL_NOISE, 2026);
    for (const label of GESTURES) {
      const { correct, total, confusion } = result[label];
      const accuracy = correct / total;
      console.log(
        `[classifier] ${label.padEnd(5)} ${(accuracy * 100).toFixed(1)}%（${correct}/${total}）` +
          (Object.keys(confusion).length ? `  误判：${JSON.stringify(confusion)}` : ''),
      );
      expect(accuracy).toBeGreaterThanOrEqual(0.97);
    }
  });

  it('握拳绝不判为 pinch，捏合绝不判为 fist（典型与压力噪声下都是）', () => {
    for (const [noise, seed] of [
      [TYPICAL_NOISE, 2026],
      [STRESS_NOISE, 77],
      [0.035, 5150],
    ] as const) {
      const result = evaluate(noise, seed);
      expect(result.fist.confusion.pinch ?? 0).toBe(0);
      expect(result.pinch.confusion.fist ?? 0).toBe(0);
    }
  });

  it('压力工况 σ = 0.025·s：准确率仍 ≥ 90%', () => {
    const result = evaluate(STRESS_NOISE, 77);
    for (const label of GESTURES) {
      const accuracy = result[label].correct / result[label].total;
      console.log(`[classifier] 压力 σ=0.025 ${label.padEnd(5)} ${(accuracy * 100).toFixed(1)}%`);
      expect(accuracy).toBeGreaterThanOrEqual(0.9);
    }
  });
});

describe('GestureClassifier · 不变性', () => {
  const placements: HandPlacement[] = [0.12, 0.4].map((scale) => ({ scale }));

  it('尺度与位置无关：同一姿态在不同大小下标签与连续量一致', () => {
    for (const label of GESTURES) {
      const pose = randomPose(label, mulberry32(1));
      const baseline = classifyHand(synthHand(pose, placements[0], mulberry32(2))) as HandFeatures;
      for (const placement of placements) {
        const features = classifyHand(synthHand(pose, { ...placement, x: 0.15, y: 0.8 }, mulberry32(2))) as HandFeatures;
        expect(features.gesture).toBe(baseline.gesture);
        expect(features.openness).toBeCloseTo(baseline.openness, 5);
        expect(features.pinchRatio).toBeCloseTo(baseline.pinchRatio, 5);
      }
    }
  });

  it('旋转无关：随机三维旋转下标签不变', () => {
    const rng = mulberry32(9);
    for (const label of GESTURES) {
      for (let i = 0; i < 40; i++) {
        const pose = randomPose(label, rng);
        const expected = classifyHand(synthHand(pose, {}, rng))?.gesture;
        const rotated = classifyHand(synthHand(pose, randomPlacement(rng), rng))?.gesture;
        expect(rotated).toBe(expected);
        expect(expected).toBe(label);
      }
    }
  });

  it('只有归一化坐标（没有 worldLandmarks）时，双手 × 3 种旋转 × 2 种尺寸 × 3 种宽高比都分类正确', () => {
    const rng = mulberry32(31);
    const rotations = [undefined, { yaw: 180, roll: 40 }, { yaw: 55, pitch: -40, roll: -120 }];
    const sizes = [0.16, 0.34];
    const aspects = [1, 4 / 3, 16 / 9];
    for (const label of GESTURES) {
      const pose = randomPose(label, rng);
      const expected = classifyHand(synthHand(pose, {}, rng))?.gesture;
      expect(expected).toBe(label);
      for (const handedness of ['Left', 'Right'] as const) {
        for (const rotation of rotations) {
          for (const scale of sizes) {
            for (const aspect of aspects) {
              const observation = synthHand(pose, { rotation, scale, aspect, handedness }, rng);
              delete observation.worldLandmarks;
              const features = classifyHand(observation, DEFAULT_CLASSIFIER_THRESHOLDS, aspect) as HandFeatures;
              expect(features.source, `${label} ${handedness} ${JSON.stringify({ rotation, scale, aspect })}`).toBe('image');
              expect(features.gesture, `${label} ${handedness} ${JSON.stringify({ rotation, scale, aspect })}`).toBe(label);
            }
          }
        }
      }
    }
  });

  it('左右手镜像不改变标签与连续量', () => {
    const rng = mulberry32(21);
    for (const label of GESTURES) {
      const pose = randomPose(label, rng);
      const right = classifyHand(synthHand(pose, { handedness: 'Right' }, rng)) as HandFeatures;
      const left = classifyHand(synthHand(pose, { handedness: 'Left' }, rng)) as HandFeatures;
      expect(left.gesture).toBe(right.gesture);
      expect(left.openness).toBeCloseTo(right.openness, 6);
      expect(left.pinchRatio).toBeCloseTo(right.pinchRatio, 6);
    }
  });
});

describe('GestureClassifier · 判据与阈值', () => {
  const clean = (pose: HandPose): HandFeatures => classifyHand(synthHand(pose, { rotation: { yaw: 180 } }, mulberry32(4))) as HandFeatures;
  const th = DEFAULT_CLASSIFIER_THRESHOLDS;

  it('四个基准姿态各自的几何量落在阈值的安全一侧', () => {
    const fist = clean(POSE.fist);
    const open = clean(POSE.open);
    const pinch = clean(POSE.pinch);
    const point = clean(POSE.point);
    console.log(
      `[classifier] 基准姿态 d/s：握拳 ${fist.pinchRatio.toFixed(3)}、指向 ${point.pinchRatio.toFixed(3)}、捏合 ${pinch.pinchRatio.toFixed(3)}、张开 ${open.pinchRatio.toFixed(3)}；openness（握拳/张开/捏合/指向）：${[fist, open, pinch, point].map((f) => f.openness.toFixed(3)).join(' / ')}`,
    );
    expect(fist.gesture).toBe('fist');
    expect(open.gesture).toBe('open');
    expect(pinch.gesture).toBe('pinch');
    expect(point.gesture).toBe('point');

    // 捏合：贴合时明显低于进入阈值，且食指是伸出的
    expect(pinch.pinchRatio).toBeLessThan(th.pinchEnterRatio * 0.75);
    expect(pinch.indexOut).toBe(true);
    expect(pinch.pinch).toBeGreaterThan(0.9);
    // 握拳：两指距离仍高于捏合进入线（不会被比例判据吸进去），且食指缩回掌心（主防线）
    expect(fist.pinchRatio).toBeGreaterThan(th.pinchEnterRatio);
    expect(fist.indexOut).toBe(false);
    expect(fist.openness).toBeLessThan(th.fistEnter);
    // 张开
    expect(open.openness).toBeGreaterThan(th.openEnter);
    expect(open.straightCount).toBe(4);
    expect(open.thumbStraight).toBe(true);
    // 指向：只有食指伸直
    expect(point.indexStraight).toBe(true);
    expect(point.straightCount).toBe(1);
  });

  it('捏合距离比可以精确控制：d/s 从 0.5 收到 0.1 的过程中连续量 pinch 单调上升到 1', () => {
    let previous = -1;
    for (const gap of [0.5, 0.4, 0.3, 0.25, 0.2, 0.15, 0.1, 0.05]) {
      const features = clean(pinchPose(gap));
      // 两骨 IK 让拇指尖恰好落在食指尖外 gap 处（误差 < 0.01 s）
      expect(features.pinchRatio).toBeCloseTo(gap, 1);
      expect(features.pinch).toBeGreaterThanOrEqual(previous);
      expect(features.indexOut).toBe(true);
      previous = features.pinch;
    }
    expect(previous).toBeGreaterThan(0.95);
  });

  it('张开 → 握拳的过渡路径上不会出现「捏合手型」（拇指尖不会扫过食指尖）', () => {
    let minRatioWhileOut = Infinity;
    let lastPinch = -1;
    for (let i = 0; i <= 100; i++) {
      const features = clean(uniformPose(i / 100));
      if (features.indexOut) minRatioWhileOut = Math.min(minRatioWhileOut, features.pinchRatio);
      if (features.gesture === 'pinch') lastPinch = i;
    }
    console.log(`[classifier] 闭合路径上食指伸出时的最小 d/s = ${minRatioWhileOut.toFixed(3)}（进入阈值 ${th.pinchEnterRatio}）`);
    expect(lastPinch).toBe(-1);
    expect(minRatioWhileOut).toBeGreaterThan(th.pinchEnterRatio * 1.15);
  });

  it('松拳途中（随机握拳姿态 → 预备捏合）「像捏合」的形状至多连续出现有限帧', () => {
    // 拇指尖在松拳途中会扫过食指尖。捏合进入线放宽到 0.30（覆盖「两指留空隙的轻捏」）后，
    // 过渡途中落在带内的单帧形态大幅增多（实测 300 种握拳里 277 种出现过、最长连续 7/40 步）——
    // 这在**单帧几何**层面是预期的，真正的防线在时间维度上：
    //   GestureStateMachine 的捏合确认（连续 3 帧 + 100ms）与松拳守卫（握拳释放后 200ms），
    //   controller.test.ts 的「握拳后用 N 帧松开到预备捏合」用真实时序验证零假捏合。
    // 这里只守护「不会无限连续」：超过 12 步（≈400ms）的连续捏合形态说明几何判据彻底失效。
    const steps = 40;
    const fists = 300;
    let longest = 0;
    let withAny = 0;
    for (let trial = 0; trial < fists; trial++) {
      const fist = randomPose('fist', mulberry32(1000 + trial));
      const target: HandPose = { ...POSE.prePinch };
      let run = 0;
      let any = false;
      for (let step = 0; step <= steps; step++) {
        const features = classifyHand(
          synthHandMixed(fist, target, step / steps, { rotation: { yaw: 180 } }, mulberry32(5000 + trial * 1000 + step)),
        );
        if (!features) continue;
        const pinchLike = features.pinchRatio < th.pinchEnterRatio && features.indexOut;
        run = pinchLike ? run + 1 : 0;
        longest = Math.max(longest, run);
        any = any || pinchLike;
      }
      if (any) withAny++;
    }
    console.log(`[classifier] 松拳途中：${fists} 种握拳姿态里 ${withAny} 种出现过捏合形状，最长连续 ${longest}/${steps} 步`);
    expect(longest).toBeLessThanOrEqual(12);
  });

  it('openness 随弯曲度单调下降，两端分别判为 open 与 fist', () => {
    const rng = mulberry32(8);
    let previous = Infinity;
    const samples: number[] = [];
    for (let i = 0; i <= 50; i++) {
      const features = classifyHand(synthHand(uniformPose(i / 50), { rotation: { yaw: 180 } }, rng)) as HandFeatures;
      samples.push(features.openness);
      expect(features.openness).toBeLessThanOrEqual(previous + 1e-9);
      previous = features.openness;
    }
    expect(samples[0]).toBeGreaterThan(0.95);
    expect(samples[samples.length - 1]).toBeLessThan(0.05);
    expect(classifyHand(synthHand(uniformPose(0.1), {}, rng))?.gesture).toBe('open');
    expect(classifyHand(synthHand(uniformPose(0.95), {}, rng))?.gesture).toBe('fist');
  });

  it('连续量在基准姿态上的数值合理', () => {
    expect(clean(POSE.open).openness).toBeGreaterThan(0.99);
    expect(clean(POSE.fist).openness).toBeLessThan(0.05);
    // 握拳的 d/s（0.416）落在连续带的远端：连续量很小但不为 0（zero 放宽到 0.50 后）；
    // 握拳不会误触发捏合由 indexOut 与时间确认保证，不依赖连续量归零
    expect(clean(POSE.fist).pinch).toBeLessThan(0.3);
    expect(clean(POSE.open).pinch).toBe(0);
  });

  it('置信度：合成手接近检测分；随机点云的关键点合理度明显偏低', () => {
    const rng = mulberry32(12);
    const hand = classifyHand(synthHand(POSE.open, { noise: 0.015 }, rng)) as HandFeatures;
    expect(hand.confidence).toBeGreaterThan(0.85);
    let cloudPlausibility = 0;
    for (let i = 0; i < 50; i++) {
      const cloud = classifyHand(randomCloud(rng)) as HandFeatures;
      cloudPlausibility += cloud.plausibility / 50;
    }
    console.log(`[classifier] 关键点合理度：合成手 ${hand.plausibility.toFixed(3)}，随机点云平均 ${cloudPlausibility.toFixed(3)}`);
    expect(cloudPlausibility).toBeLessThan(0.6);
  });

  it('worldLandmarks 与归一化坐标两条路径给出的几何量一致', () => {
    const rng = mulberry32(5);
    for (const label of GESTURES) {
      const pose = randomPose(label, rng);
      const aspect = 16 / 9;
      const observation = synthHand(pose, { aspect, rotation: { yaw: 180, pitch: 25 } }, rng);
      const fromWorld = classifyHand(observation) as HandFeatures;
      delete observation.worldLandmarks;
      const fromImage = classifyHand(observation, DEFAULT_CLASSIFIER_THRESHOLDS, aspect) as HandFeatures;
      expect(fromWorld.gesture).toBe(fromImage.gesture);
      expect(fromWorld.openness).toBeCloseTo(fromImage.openness, 2);
      expect(fromWorld.pinchRatio).toBeCloseTo(fromImage.pinchRatio, 2);
    }
  });

  it('不合法的输入返回 null；只缺一套坐标时用另一套', () => {
    const rng = mulberry32(6);
    const good = synthHand(POSE.open, {}, rng);
    // 两套坐标都不完整
    expect(classifyHand({ ...good, landmarks: good.landmarks.slice(0, 20), worldLandmarks: undefined })).toBeNull();
    expect(classifyHand({ ...good, landmarks: [], worldLandmarks: undefined })).toBeNull();
    // 有三维坐标时，图像坐标缺失也可以分类
    expect(classifyHand({ ...good, landmarks: good.landmarks.slice(0, 20) })).not.toBeNull();
    // 只有图像坐标
    expect(classifyHand({ ...good, worldLandmarks: undefined })).not.toBeNull();
    // 关键点里有 NaN
    const broken = synthHand(POSE.open, {}, rng);
    broken.worldLandmarks![3].x = Number.NaN;
    expect(classifyHand(broken)).toBeNull();
    const brokenImage = synthHand(POSE.open, {}, rng);
    delete brokenImage.worldLandmarks;
    brokenImage.landmarks[5].y = Number.POSITIVE_INFINITY;
    expect(classifyHand(brokenImage)).toBeNull();
    // 检测分非法：按 0 处理，不影响几何
    expect(classifyHand({ ...good, handednessScore: Number.NaN })?.gesture).toBe('open');
    expect(classifyHand({ ...good, handednessScore: Number.NaN })?.confidence).toBe(0);
  });
});
