/**
 * 任务 13 · 回放：一段脚本化序列（张开 → 握拳 → 捏合 → 双手缩放 → 挥手）录成 fixture，
 * 再从硬盘上的 JSON 回放给 GestureController，逐阶段验证结论。
 *
 * fixture 由 tests/helpers/tour.ts 用合成手生成。测试回放的是 JSON 文件而不是现算的观测，
 * 所以它既是「回放工具」的验收，也是整条手势管线的一份固定回归基线：
 * 分类、追踪、滤波、状态机、聚合输出里任何一处改动让结论变了，这里会先红。
 *
 * 真实摄像头的录制（联调页下载的 JSON）与 fixture 是同一种格式，
 * 把文件放进 fixtures/ 就能用同一套断言回放。
 */
import { describe, expect, it } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { GestureController } from '../../src/gesture/GestureController';
import type { GestureEvent, GestureOutput } from '../../src/gesture/types';
import { parseRecording, type HandRecording, type RecordedFrame } from '../../src/camera/HandRecording';
import { replaySequence, type ReplayResult, type TimestampedEvent } from '../helpers/sequences';
import {
  TOUR_FIXTURE_NAME,
  TOUR_WAVE_SPEED,
  buildGestureTour,
  recordingsMatch,
  serializeRecording,
  type TourPhaseName,
} from '../helpers/tour';

/** 可复用的回放工具：逐帧喂给控制器，收集每帧输出与带时间戳的事件（实现见 tests/helpers/sequences.ts） */
export { replaySequence };
export type { ReplayResult, TimestampedEvent };

const FIXTURE_DIR = fileURLToPath(new URL('./fixtures/', import.meta.url));
const FIXTURE_PATH = `${FIXTURE_DIR}${TOUR_FIXTURE_NAME}`;

const tour = buildGestureTour();
const phaseOf = (name: TourPhaseName) => tour.phases.find((phase) => phase.name === name)!;

/**
 * 读取硬盘上的 fixture。第一次运行时文件还不存在：设置了 UPDATE_FIXTURES 就先生成。
 * 不在模块顶层读，是为了让「生成」有机会先于「读取」发生。
 */
let fixtureCache: HandRecording | null = null;
function loadFixture(): HandRecording {
  if (fixtureCache) return fixtureCache;
  if (process.env.UPDATE_FIXTURES) {
    mkdirSync(FIXTURE_DIR, { recursive: true });
    writeFileSync(FIXTURE_PATH, serializeRecording(tour.recording));
  }
  fixtureCache = parseRecording(JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')));
  return fixtureCache;
}

const ofType = (events: TimestampedEvent[], type: GestureEvent['type']): TimestampedEvent[] =>
  events.filter((entry) => entry.event.type === type);

/** 某个阶段范围 [from, to) 内的输出与事件 */
function slicePhase(result: ReplayResult, name: TourPhaseName): { outputs: GestureOutput[]; events: TimestampedEvent[] } {
  const phase = phaseOf(name);
  return {
    outputs: result.outputs.slice(phase.from, phase.to),
    events: result.events.filter((entry) => entry.frame >= phase.from && entry.frame < phase.to),
  };
}

const sole = (output: GestureOutput) => output.hands[0] ?? output.hands[1];

/** 按时间戳抽取奇数帧，模拟推理降到 15Hz（时间戳不变，所以速度、超时都按真实时间走） */
const halfRate = (frames: RecordedFrame[]): RecordedFrame[] => frames.filter((_frame, index) => index % 2 === 0);

describe('任务 13 · 回放 fixture（张开 → 握拳 → 捏合 → 双手缩放 → 挥手）', () => {
  it('fixture 与脚本化序列一致（改了序列就用 UPDATE_FIXTURES=1 重新生成）', () => {
    const stored = loadFixture();
    expect(
      recordingsMatch(stored, tour.recording),
      'fixture 与脚本化序列不一致：如果是有意改了序列，用 UPDATE_FIXTURES=1 跑一次本文件重新生成；否则检查 tests/helpers/syntheticHand.ts 是否被改动',
    ).toBe(true);
    expect(stored.source).toBe('synthetic:script');
    expect(stored.frames.length).toBeGreaterThan(120);
    // 30Hz、时间戳严格单调递增
    for (let i = 1; i < stored.frames.length; i++) expect(stored.frames[i].t).toBeGreaterThan(stored.frames[i - 1].t);
    const duration = stored.frames[stored.frames.length - 1].t - stored.frames[0].t;
    expect(duration).toBeGreaterThan(4000);
    expect(duration).toBeLessThan(6500);
    console.log(`[replay] fixture：${stored.frames.length} 帧 / ${(duration / 1000).toFixed(2)}s，阶段 ${tour.phases.map((phase) => `${phase.name}[${phase.from},${phase.to})`).join(' ')}`);
  });

  it('回放 fixture：五个阶段的手势、morphTarget、捏合、缩放、挥手全部符合预期', () => {
    const stored = loadFixture();
    const { outputs, events } = replaySequence(new GestureController(), stored.frames);
    expect(outputs).toHaveLength(stored.frames.length);

    /* ---------- 张开 ---------- */
    const open = slicePhase({ outputs, events }, 'open');
    expect(sole(open.outputs.at(-1)!)?.gesture).toBe('open');
    expect(open.outputs.at(-1)?.morphTarget).toBeGreaterThan(0.97);
    expect(ofType(open.events, 'gesture').map((entry) => entry.event)).toEqual([
      { type: 'gesture', hand: 'Right', gesture: 'open' },
    ]);
    expect(ofType(open.events, 'pinchStart')).toHaveLength(0);

    /* ---------- 握拳 ---------- */
    const fist = slicePhase({ outputs, events }, 'fist');
    expect(sole(fist.outputs.at(-1)!)?.gesture).toBe('fist');
    expect(fist.outputs.at(-1)?.morphTarget).toBeLessThan(0.02);
    // morphTarget 在握拳段只降不升（噪声余量 0.005）
    const curve = fist.outputs.map((output) => output.morphTarget as number);
    for (let i = 1; i < curve.length; i++) expect(curve[i]).toBeLessThanOrEqual(curve[i - 1] + 0.005);
    expect(ofType(fist.events, 'gesture').map((entry) => entry.event)).toEqual([
      { type: 'gesture', hand: 'Right', gesture: 'fist' },
    ]);
    expect(ofType(fist.events, 'pinchStart')).toHaveLength(0);

    /* ---------- 捏合 ---------- */
    // 阶段内容：握拳 → 预备捏合（8 帧）→ 捏合（6 帧）→ 捏住不动（12 帧）→ 松开（6 帧）→ 手离开（8 帧）
    const pinch = slicePhase({ outputs, events }, 'pinch');
    const starts = ofType(pinch.events, 'pinchStart');
    const ends = ofType(pinch.events, 'pinchEnd');
    expect(starts).toHaveLength(1);
    expect(ends).toHaveLength(1);
    expect(ends[0].frame).toBeGreaterThan(starts[0].frame);
    const pinchFrom = phaseOf('pinch').from;
    const candidateFrame = pinchFrom + 12; // 第 64 帧：指尖距离第一次低于进入阈值
    const holdFrom = pinchFrom + 14; // 第 66 帧：指尖相触
    const holdTo = holdFrom + 12; // 捏住不动 [66, 78)
    // 捏住不动的那 12 帧：后半段全程 pinching（前几帧在等「刚松开拳头要保持满 250ms」的守卫）
    for (const output of pinch.outputs.slice(holdTo - pinchFrom - 6, holdTo - pinchFrom)) {
      expect(sole(output)?.pinching).toBe(true);
    }
    expect(starts[0].frame).toBeLessThan(holdTo);
    expect(starts[0].frame).toBeGreaterThanOrEqual(holdFrom);
    // 握拳之后紧接着捏合：开始要等满 200ms 的松拳守卫。守卫从「最后一次握拳帧」起算——
    // 进入阈值放宽后「ratio 首次低于阈值」的帧不再适合当守卫起点（预备捏合段的 d/s 本就高于阈值，
    // 真正低于阈值的帧就是守卫期满后立刻翻转的那一帧）。实测：最后 fist 帧 → pinchStart 恰好 6 帧（200ms）
    const lastFist = pinch.outputs.map((output) => sole(output)?.gesture === 'fist').lastIndexOf(true);
    expect(lastFist).toBeGreaterThan(0);
    const guard = (starts[0].t - stored.frames[pinchFrom + lastFist].t) / 1000;
    expect(guard).toBeGreaterThanOrEqual(0.19);
    expect(guard).toBeLessThan(0.3);
    // 松开之后才结束：在保持段结束之后的一两帧内
    expect(ends[0].frame).toBeGreaterThanOrEqual(holdTo);
    expect(ends[0].frame - holdTo).toBeLessThanOrEqual(6);
    expect(sole(pinch.outputs.at(-1)!)?.gesture).not.toBe('pinch');
    // 阶段末尾手离开画面
    expect(pinch.outputs.at(-1)?.handCount).toBe(0);
    expect(ofType(pinch.events, 'handsChange').map((entry) => (entry.event as { count: number }).count)).toEqual([0]);

    /* ---------- 双手缩放 ---------- */
    const zoom = slicePhase({ outputs, events }, 'zoom');
    const active = zoom.outputs.filter((output) => output.pinchZoom.active);
    expect(active.length).toBeGreaterThan(40);
    const peak = Math.max(...active.map((output) => output.pinchZoom.scale));
    expect(peak).toBeGreaterThan(1.8);
    expect(peak).toBeLessThan(2.2);
    expect(zoom.outputs.every((output) => !output.nav.active)).toBe(true);
    const two = zoom.outputs.filter((output) => output.handCount === 2);
    expect(two.length).toBeGreaterThan(40);
    for (const output of two) {
      expect(output.hands[0]?.hand).toBe('Left');
      expect(output.hands[1]?.hand).toBe('Right');
    }
    // 两只手的 id 全程稳定，左右槽位不互换
    expect(new Set(two.map((output) => output.hands[0]?.id)).size).toBe(1);
    expect(new Set(two.map((output) => output.hands[1]?.id)).size).toBe(1);
    // 两只手一入画就在捏合：各发一次 pinchStart，离开时各发一次 pinchEnd
    expect(ofType(zoom.events, 'pinchStart')).toHaveLength(2);
    expect(ofType(zoom.events, 'pinchEnd')).toHaveLength(2);
    expect(zoom.outputs.at(-1)?.pinchZoom).toEqual({ active: false, scale: 1 });

    /* ---------- 挥手 ---------- */
    const wave = slicePhase({ outputs, events }, 'wave');
    const bursts = ofType(wave.events, 'burst');
    expect(bursts).toHaveLength(1);
    const burst = bursts[0].event as { x: number; y: number; speed: number };
    // 向右挥：屏幕空间 x 分量接近 1
    expect(burst.x).toBeCloseTo(1, 1);
    expect(Math.abs(burst.y)).toBeLessThan(0.15);
    expect(burst.speed).toBeGreaterThan(1.8);
    expect(burst.speed).toBeLessThan(2.6);
    expect(sole(wave.outputs.at(-1)!)?.gesture).toBe('open');
    expect(wave.outputs.at(-1)?.morphTarget).toBeGreaterThan(0.97);

    /* ---------- 全程的事件顺序（固定回归基线） ---------- */
    expect(events.map((entry) => entry.event.type)).toEqual([
      'handsChange', // 张开的手入画
      'gesture', // open
      'gesture', // fist
      'gesture', // 离开握拳（预备捏合的手型算 none）
      'pinchStart',
      'gesture', // pinch
      'pinchEnd',
      'gesture', // 松开捏合回到 none
      'handsChange', // 手离开
      'handsChange', // 两只手入画
      'pinchStart', // 左手
      'gesture',
      'pinchStart', // 右手
      'gesture',
      'pinchEnd', // 两只手离开
      'pinchEnd',
      'handsChange',
      'handsChange', // 挥手的手入画
      'gesture', // open
      'burst',
    ]);
    const labels = (list: TimestampedEvent[]) => ofType(list, 'gesture').map((entry) => (entry.event as { gesture: string }).gesture);
    expect(labels(events)).toEqual(['open', 'fist', 'none', 'pinch', 'none', 'pinch', 'pinch', 'open']);
    expect(ofType(events, 'handsChange').map((entry) => (entry.event as { count: number }).count)).toEqual([1, 0, 2, 0, 1]);
    console.log(
      `[replay] morph 张开 ${open.outputs.at(-1)?.morphTarget?.toFixed(3)} → 握拳 ${fist.outputs.at(-1)?.morphTarget?.toFixed(3)}；` +
        `捏合第 ${starts[0].frame} 帧 → 第 ${ends[0].frame} 帧；缩放峰值 ${peak.toFixed(3)}；挥手速度 ${burst.speed.toFixed(2)}；事件 ${events.length} 个`,
    );
  });

  it('回放是确定性的：同一份 fixture 回放两次，逐帧输出完全一致', () => {
    const stored = loadFixture();
    const first = replaySequence(new GestureController(), stored.frames);
    const second = replaySequence(new GestureController(), stored.frames);
    expect(second.outputs).toEqual(first.outputs);
    expect(second.events).toEqual(first.events);
  });

  it('推理降到 15Hz（抽掉一半的帧）：五个阶段的结论都不变', () => {
    const stored = loadFixture();
    const frames = halfRate(stored.frames);
    const { outputs, events } = replaySequence(new GestureController(), frames);
    const hands = outputs.map(sole);
    expect(hands.some((hand) => hand?.gesture === 'open')).toBe(true);
    expect(hands.some((hand) => hand?.gesture === 'fist')).toBe(true);
    // 捏合、双手缩放、挥手：次数与 30Hz 相同
    expect(ofType(events, 'pinchStart')).toHaveLength(3);
    expect(ofType(events, 'pinchEnd')).toHaveLength(3);
    const active = outputs.filter((output) => output.pinchZoom.active);
    expect(active.length).toBeGreaterThan(15);
    expect(Math.max(...active.map((output) => output.pinchZoom.scale))).toBeGreaterThan(1.8);
    const bursts = ofType(events, 'burst');
    expect(bursts).toHaveLength(1);
    const slow = (bursts[0].event as { speed: number }).speed;
    // 速度按时间戳算，与帧率无关：抽帧前后测到的挥手速度接近
    const full = ofType(replaySequence(new GestureController(), stored.frames).events, 'burst')[0].event as { speed: number };
    expect(slow).toBeGreaterThan(1.8);
    expect(Math.abs(slow - full.speed)).toBeLessThan(0.4);
    console.log(`[replay] 15Hz：挥手速度 ${slow.toFixed(2)}（30Hz ${full.speed.toFixed(2)}），缩放峰值 ${Math.max(...active.map((output) => output.pinchZoom.scale)).toFixed(3)}`);
  });

  it('故意改变 fixture 里捏住不动的那 12 帧（换成张开的手）：不再有捏合', () => {
    // 证明回放的确在读硬盘上的数据，而不是脚本自己算出来的
    const stored = loadFixture();
    const frames: RecordedFrame[] = stored.frames.map((frame) => ({ t: frame.t, observations: frame.observations }));
    const pinchFrom = phaseOf('pinch').from;
    const openHand = stored.frames[phaseOf('open').to - 1].observations[0];
    for (let index = pinchFrom + 14; index < pinchFrom + 26; index++) {
      frames[index] = { t: frames[index].t, observations: [openHand] };
    }
    const changed = ofType(replaySequence(new GestureController(), frames).events, 'pinchStart');
    // 只剩双手缩放那两只手的两次，单手的那次捏合没有了
    expect(changed).toHaveLength(2);
    const untouched = ofType(replaySequence(new GestureController(), stored.frames).events, 'pinchStart');
    expect(untouched).toHaveLength(3);
  });
});

describe('录制文件的解析', () => {
  it('合法文件 round-trip；结构不对时抛出带说明的错误', () => {
    const stored = loadFixture();
    expect(recordingsMatch(parseRecording(JSON.parse(serializeRecording(stored))), stored)).toBe(true);
    const hand = { handedness: 'Left', handednessScore: 1, landmarks: Array.from({ length: 21 }, () => ({ x: 0, y: 0, z: 0 })) };
    const bad: Array<[unknown, RegExp]> = [
      [null, /JSON 对象/],
      [{ version: 2, frames: [] }, /版本/],
      [{ version: 1 }, /frames/],
      [{ version: 1, frames: [{ t: 0, observations: [] }, { t: 1 }] }, /第 1 帧/],
      [{ version: 1, frames: [{ t: 0, observations: [{ ...hand, landmarks: [] }] }] }, /关键点/],
      [{ version: 1, frames: [{ t: 0, observations: [{ ...hand, landmarks: [{ x: 0 }] }] }] }, /关键点/],
      // 三维关键点「有、但不完整」不能悄悄忽略
      [{ version: 1, frames: [{ t: 0, observations: [{ ...hand, worldLandmarks: [{ x: 0 }] }] }] }, /三维关键点/],
      [{ version: 1, frames: [{ t: 0, observations: [{ ...hand, worldLandmarks: Array.from({ length: 21 }, () => ({ x: 0, y: 0 })) }] }] }, /三维关键点/],
    ];
    for (const [value, pattern] of bad) expect(() => parseRecording(value), JSON.stringify(value)).toThrow(pattern);
    // 缺三维关键点是允许的（退回归一化坐标）；左右手标签只接受 Left / Right，其它一律当 Right
    const lenient = parseRecording({ version: 1, frames: [{ t: 0, observations: [{ ...hand, handedness: '??', handednessScore: undefined }] }] });
    expect(lenient.frames[0].observations[0].handedness).toBe('Right');
    expect(lenient.frames[0].observations[0].handednessScore).toBe(0);
    expect(lenient.frames[0].observations[0].worldLandmarks).toBeUndefined();
  });

  it('挥手速度由时间戳决定：fixture 里那一段的实际速度就是脚本设定的值（±0.1）', () => {
    const stored = loadFixture();
    const phase = phaseOf('wave');
    // 位移 0.5、速度 2.2 → 30Hz 下取整成 7 帧，每帧走 0.5 / 7
    const frames = Math.round((0.5 / TOUR_WAVE_SPEED) * 30);
    expect(frames).toBe(7);
    const moving = stored.frames.slice(phase.from + 8, phase.from + 8 + frames);
    const pointerX = (frame: RecordedFrame) => 1 - (frame.observations[0].landmarks[4].x + frame.observations[0].landmarks[8].x) / 2;
    const distance = pointerX(moving[moving.length - 1]) - pointerX(moving[0]);
    const seconds = (moving[moving.length - 1].t - moving[0].t) / 1000;
    expect(distance / seconds).toBeCloseTo(TOUR_WAVE_SPEED, 0);
    expect(Math.abs(distance / seconds - TOUR_WAVE_SPEED)).toBeLessThan(0.1);
  });
});
