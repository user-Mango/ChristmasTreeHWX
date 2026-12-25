/**
 * 「手势巡演」：一段脚本化的合成手序列，张开 → 握拳 → 捏合 → 双手缩放 → 挥手。
 *
 * 它是 tests/gesture/replay.test.ts 的数据源：落成 fixtures/gesture-tour.json 之后，
 * 测试回放的是硬盘上的 JSON（而不是现算的观测），所以手势管线里任何一处改动
 * 导致结论变化，都会在这份「录像」上暴露出来。序列本身改了，就用
 * `UPDATE_FIXTURES=1` 重新生成，测试会提示。
 *
 * 录制格式与联调页的「录制」完全相同（src/camera/HandRecording.ts），
 * 所以真实摄像头录下来的片段也可以用同一套回放测试做回归。
 */
import { appendFrame, createRecording, type HandRecording, type RecordedFrame } from '../../src/camera/HandRecording';
import { Scenario } from './sequences';
import { POSE, pinchPose, synthHand, type HandPlacement } from './syntheticHand';

export type TourPhaseName = 'open' | 'fist' | 'pinch' | 'zoom' | 'wave';

export interface TourPhase {
  name: TourPhaseName;
  /** 帧范围 [from, to) */
  from: number;
  to: number;
}

export interface GestureTour {
  recording: HandRecording;
  phases: TourPhase[];
}

export const TOUR_FPS = 30;
export const TOUR_FIXTURE_NAME = 'gesture-tour.json';
/** 巡演里挥手那一段的速度（归一化单位 / 秒） */
export const TOUR_WAVE_SPEED = 2.2;

const LOOK = { rotation: { yaw: 180 } };
const at = (x: number, extra: HandPlacement = {}): HandPlacement => ({ ...LOOK, scale: 0.24, anchor: 'pointer', x, y: 0.5, ...extra });
const jitter = { noise: 0.004 };

/**
 * 构造巡演。全部随机数来自固定种子的 mulberry32，所以同一份代码每次调用都得到同一份观测。
 * 开场留 5 帧空画面；各阶段之间手会离开画面再进来，阶段之间互不串扰。
 */
export function buildGestureTour(): GestureTour {
  const scenario = new Scenario(TOUR_FPS, 2026);
  const phases: TourPhase[] = [];
  const mark = (name: TourPhaseName): void => {
    phases.push({ name, from: scenario.frames.length, to: 0 });
  };
  const center = at(0.5, jitter);

  scenario.none(5);

  mark('open');
  scenario.hold(POSE.open, 22, center);

  mark('fist');
  scenario.transition(POSE.open, POSE.fist, 8, center);
  scenario.hold(POSE.fist, 17, center);

  mark('pinch');
  scenario.transition(POSE.fist, POSE.prePinch, 8, center);
  scenario.transition(POSE.prePinch, POSE.pinch, 6, center);
  // 捏住不动，指尖带一点抖动（12 帧）
  scenario.vary(12, (index) => pinchPose(0.1 + 0.03 * Math.sin(index * 1.7)), center);
  scenario.transition(POSE.pinch, POSE.open, 6, center);
  scenario.none(8);

  mark('zoom');
  const rng = scenario.random();
  const pair = (offset: number, handedness: 'Left' | 'Right'): HandPlacement => at(0.5, { x: 0.5 + offset, handedness, noise: 0.004 });
  const both = (offset: number): ReturnType<typeof synthHand>[] => [
    synthHand(POSE.pinch, pair(-offset, 'Left'), rng),
    synthHand(POSE.pinch, pair(offset, 'Right'), rng),
  ];
  // 距离 0.25 → 0.5
  scenario.add(12, () => both(0.125));
  scenario.add(20, (index) => {
    const t = index / 19;
    const eased = t * t * (3 - 2 * t);
    return both(0.125 + 0.125 * eased);
  });
  scenario.add(10, () => both(0.25));
  scenario.none(6);

  mark('wave');
  const from = 0.2;
  const to = 0.7;
  scenario.hold(POSE.open, 8, at(0.5, { x: from, ...jitter }));
  const frames = Math.round(((to - from) / TOUR_WAVE_SPEED) * TOUR_FPS);
  scenario.add(frames, (index) => {
    const t = (index + 1) / frames;
    return [synthHand(POSE.open, at(0.5, { x: from + (to - from) * t, ...jitter }), rng)];
  });
  scenario.hold(POSE.open, 9, at(0.5, { x: to, ...jitter }));

  phases.forEach((phase, index) => {
    phase.to = phases[index + 1]?.from ?? scenario.frames.length;
  });

  // 不写 createdAt：fixture 的内容必须只由序列决定
  const recording = createRecording({ source: 'synthetic:script', fps: TOUR_FPS, aspect: 1, createdAt: undefined });
  delete recording.createdAt;
  for (const frame of scenario.frames) appendFrame(recording, frame.t, frame.observations);
  return { recording, phases };
}

/** 一帧一行地序列化：便于在 diff 里看出是哪一帧变了 */
export function serializeRecording(recording: HandRecording): string {
  const { frames, ...head } = recording;
  const lines = frames.map((frame) => JSON.stringify(frame));
  return `${JSON.stringify(head).slice(0, -1)},"frames":[\n${lines.join(',\n')}\n]}\n`;
}

type Point = { x: number; y: number; z: number };

/** 两份录制是否一致（坐标容差 1e-5：不同机器上的浮点末位差异不算漂移） */
export function recordingsMatch(a: HandRecording, b: HandRecording): boolean {
  const near = (x: number | undefined, y: number | undefined): boolean =>
    x === y || (x !== undefined && y !== undefined && Math.abs(x - y) <= 1e-5);
  const samePoints = (p: Point[] | undefined, q: Point[] | undefined): boolean =>
    p?.length === q?.length && (p ?? []).every((point, i) => near(point.x, q![i].x) && near(point.y, q![i].y) && near(point.z, q![i].z));
  const sameFrame = (left: RecordedFrame, right: RecordedFrame): boolean => {
    if (!near(left.t, right.t) || left.observations.length !== right.observations.length) return false;
    return left.observations.every((observation, index) => {
      const other = right.observations[index];
      return (
        observation.handedness === other.handedness &&
        near(observation.handednessScore, other.handednessScore) &&
        samePoints(observation.landmarks, other.landmarks) &&
        samePoints(observation.worldLandmarks, other.worldLandmarks)
      );
    });
  };
  return a.frames.length === b.frames.length && a.frames.every((frame, index) => sameFrame(frame, b.frames[index]));
}
