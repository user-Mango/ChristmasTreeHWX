/**
 * GestureController 的定量验收（任务书第 4 ~ 12 项）。
 * 全部走合成手 → 完整管线（分类 → 追踪 → 滤波 → 状态机 → 聚合输出）。
 */
import { describe, expect, it } from 'vitest';
import { mulberry32, smoothstep, type Rng } from '../../src/core/math';
import { DEFAULT_CLASSIFIER_THRESHOLDS } from '../../src/gesture/GestureClassifier';
import { GestureController } from '../../src/gesture/GestureController';
import type { GestureEvent, GestureOutput, HandFrame, HandObservation } from '../../src/gesture/types';
import { FRAME_MS, Scenario, curlForOpenness, replaySequence, replayWithTicks, type ReplayResult, type TimestampedEvent } from '../helpers/sequences';
import { POSE, pinchPose, randomPose, synthHand, uniformPose, type HandPlacement, type HandPose } from '../helpers/syntheticHand';

/** 手背朝镜头（最常见的使用姿态） */
const LOOK = { rotation: { yaw: 180 } };
/** 把指针放在镜像屏幕坐标 (x, y) 上；默认画面正中 */
const at = (x: number, extra: HandPlacement = {}): HandPlacement => ({ ...LOOK, scale: 0.24, anchor: 'pointer', x, y: 0.5, ...extra });
const noise = (sigma: number): HandPlacement => ({ noise: sigma });

const ofType = (events: TimestampedEvent[], type: GestureEvent['type']): GestureEvent[] =>
  events.filter((entry) => entry.event.type === type).map((entry) => entry.event);

/** 单手场景里唯一的那只手。契约：[0] = 左手、[1] = 右手，所以单只右手待在 [1] */
const sole = (output: GestureOutput): HandFrame | null => output.hands[0] ?? output.hands[1];

const hand = (outputs: GestureOutput[]): Array<HandFrame | null> => outputs.map(sole);

const morph = (outputs: GestureOutput[]): Array<number | null> => outputs.map((output) => output.morphTarget);

describe('任务 4 · 握拳 60 帧', () => {
  it('morphTarget 单调趋近 0，没有 pinch 事件，最终 gesture = fist', () => {
    const scenario = new Scenario(30, 3);
    scenario.hold(POSE.open, 15, LOOK);
    scenario.hold(POSE.fist, 60, LOOK);
    const { outputs, events } = replaySequence(new GestureController(), scenario.frames);
    const curve = morph(outputs) as number[];
    // 最后一个张开帧已接近 1，之后（握拳段）逐帧单调下降
    expect(curve[14]).toBeGreaterThan(0.95);
    for (let i = 16; i < curve.length; i++) expect(curve[i], `第 ${i} 帧`).toBeLessThanOrEqual(curve[i - 1]);
    expect(curve[curve.length - 1]).toBeLessThan(0.02);
    expect(ofType(events, 'pinchStart')).toHaveLength(0);
    expect(ofType(events, 'pinchEnd')).toHaveLength(0);
    expect(hand(outputs).at(-1)?.gesture).toBe('fist');
    console.log(`[morph] 张开→握拳 60 帧：${curve[14].toFixed(3)} → ${curve.at(-1)?.toFixed(4)}，握拳段严格单调递减`);
  });

  it('带噪声时同样趋近 0，且不会有超过 0.01 的回升', () => {
    const scenario = new Scenario(30, 4);
    scenario.hold(POSE.open, 15, noise(0.01));
    scenario.hold(POSE.fist, 60, { ...LOOK, ...noise(0.01) });
    const { outputs, events } = replaySequence(new GestureController(), scenario.frames);
    const curve = morph(outputs).slice(15) as number[];
    for (let i = 1; i < curve.length; i++) expect(curve[i]).toBeLessThanOrEqual(curve[i - 1] + 0.01);
    expect(curve.at(-1)).toBeLessThan(0.05);
    expect(ofType(events, 'pinchStart')).toHaveLength(0);
    expect(ofType(events, 'pinchEnd')).toHaveLength(0);
    expect(hand(outputs).at(-1)?.gesture).toBe('fist');
  });
});

describe('任务 5 · 张开 60 帧', () => {
  it('morphTarget 从 0 平滑趋近 1，gesture = open', () => {
    const scenario = new Scenario(30, 5);
    scenario.hold(POSE.open, 60, noise(0.01));
    const { outputs, events } = replaySequence(new GestureController(), scenario.frames);
    const curve = morph(outputs) as Array<number | null>;
    // 第一帧还在确认（防止单帧离群点变成一只手），此时没有输出
    expect(curve[0]).toBeNull();
    // 标签确认（约 3 帧）之前不驱动：识别到「张开手掌」才开始扩散，与状态栏显示的手势一致
    const first = curve.findIndex((value, index) => index > 0 && value !== null);
    expect(first).toBeGreaterThanOrEqual(2);
    expect(first).toBeLessThanOrEqual(5);
    expect(curve[first]).toBe(0);
    for (let i = first + 1; i < curve.length; i++) expect(curve[i]).toBeGreaterThanOrEqual((curve[i - 1] as number) - 0.01);
    // 识别到手势后 250ms 内到位
    expect(curve[first + 8]).toBeGreaterThan(0.9);
    expect(curve.at(-1)).toBeGreaterThan(0.97);
    expect(curve.at(-1)).toBeLessThanOrEqual(1);
    expect(hand(outputs).at(-1)?.gesture).toBe('open');
    // 只有一次手势切换事件（none → open）
    expect(ofType(events, 'gesture')).toHaveLength(1);
    expect(ofType(events, 'handsChange').map((event) => (event as { count: number }).count)).toEqual([1]);
    console.log(`[morph] 张开 60 帧：第 ${first} 帧开始驱动，第 ${first + 8} 帧 ${(curve[first + 8] as number).toFixed(3)}，最终 ${(curve.at(-1) as number).toFixed(3)}`);
  });
});

describe('任务 6 · 张开 → 逐渐握拳 90 帧', () => {
  it('morphTarget 连续下降：相邻帧变化 < 0.08，最终握拳', () => {
    const scenario = new Scenario(30, 6);
    const rng: Rng = mulberry32(61);
    // 先让张开态稳定下来（morphTarget 从 0 爬升的那一段不算在「渐握」里）
    scenario.hold(uniformPose(0), 15, { ...LOOK, noise: 0.01 });
    scenario.add(90, (index) => [synthHand(uniformPose(index / 89), { ...LOOK, noise: 0.01 }, rng)]);
    scenario.hold(uniformPose(1), 12, { ...LOOK, noise: 0.01 });
    const { outputs, events } = replaySequence(new GestureController(), scenario.frames);
    const curve = (morph(outputs) as Array<number | null>).slice(15) as number[];
    let maxStep = 0;
    for (let i = 2; i < curve.length; i++) maxStep = Math.max(maxStep, Math.abs(curve[i] - curve[i - 1]));
    expect(maxStep).toBeLessThan(0.08);
    // 任意 5 帧窗口内都在下降（留出噪声余量：手型几乎没变的头几帧只差千分之几）
    for (let i = 5; i < curve.length; i++) expect(curve[i], `第 ${i} 帧`).toBeLessThanOrEqual(curve[i - 5] + 0.005);
    expect(curve[5]).toBeGreaterThan(0.85);
    expect(curve.at(-1)).toBeLessThan(0.1);
    expect(hand(outputs).at(-1)?.gesture).toBe('fist');
    expect(ofType(events, 'pinchStart')).toHaveLength(0);
    expect(ofType(events, 'pinchEnd')).toHaveLength(0);
    console.log(`[morph] 90 帧渐握：相邻帧最大变化 ${maxStep.toFixed(4)}，第 20 帧 ${curve[20].toFixed(3)}，最终 ${curve.at(-1)?.toFixed(3)}`);
  });
});

describe('扩散接管的迟滞（自然放松的手不驱动扩散）', () => {
  const { fistExit, openEnter } = DEFAULT_CLASSIFIER_THRESHOLDS;
  /** 张开程度停在某个值上的手（与真实照片里同类手型的实测值对齐） */
  const handAt = (openness: number): HandPose => uniformPose(curlForOpenness(openness));
  const curveOf = (scenario: Scenario): Array<number | null> => morph(replaySequence(new GestureController(), scenario.frames).outputs);

  it('指向、捏合、自然放松的手都不驱动扩散；张开手掌后趋近 1', () => {
    const scenario = new Scenario(30, 62);
    scenario.hold(POSE.point, 30, LOOK);
    scenario.hold(POSE.prePinch, 30, LOOK);
    scenario.hold(POSE.pinch, 30, LOOK);
    scenario.hold(POSE.relaxed, 30, LOOK);
    scenario.hold(POSE.open, 30, LOOK);
    const { outputs } = replaySequence(new GestureController(), scenario.frames);
    const curve = morph(outputs);
    const openness = (index: number): number => sole(outputs[index])?.openness ?? Number.NaN;
    // 指向、预备捏合、捏合：手收着（握拳一侧）→ 目标停在 0，树保持聚合
    expect(openness(29)).toBeLessThan(fistExit);
    expect(openness(59)).toBeLessThan(fistExit);
    expect(openness(89)).toBeLessThan(fistExit);
    for (let i = 1; i < 90; i++) expect(curve[i], `第 ${i} 帧`).toBe(0);
    // 自然放松（手指只弯三分之一，张开程度不低，但没被识别成张开手掌）→ 不驱动，输出 null
    expect(openness(100)).toBeGreaterThan(openEnter);
    expect(hand(outputs)[100]?.gesture).not.toBe('open');
    for (let i = 90; i < 120; i++) expect(curve[i], `第 ${i} 帧`).toBeNull();
    // 张开手掌 → 接管，趋近 1
    expect(hand(outputs)[149]?.gesture).toBe('open');
    expect(curve.at(-1)).toBeGreaterThan(0.97);
    console.log(
      `[morph] 不驱动的手型（张开程度 / 标签）：指向 ${openness(29).toFixed(2)} ${hand(outputs)[29]?.gesture}、` +
        `捏合 ${openness(89).toFixed(2)} pinch、放松 ${openness(100).toFixed(2)} ${hand(outputs)[100]?.gesture}；` +
        `张开 30 帧后 morphTarget ${curve.at(-1)?.toFixed(3)}`,
    );
  });

  it('真实照片里非手势手型的张开程度（指向 0.41、剪刀手 0.53）落在不驱动的中间地带', () => {
    for (const openness of [0.41, 0.53]) {
      const scenario = new Scenario(30, 70);
      scenario.hold(handAt(openness), 45, LOOK);
      const { outputs } = replaySequence(new GestureController(), scenario.frames);
      expect(sole(outputs.at(-1)!)?.openness).toBeCloseTo(openness, 1);
      expect(outputs.slice(1).every((output) => output.morphTarget === null), `张开程度 ${openness}`).toBe(true);
    }
  });

  it('接管之后连续可调：目标跟随「握拳退出线 → 张开进入线」的平滑曲线', () => {
    const samples: Array<{ openness: number; target: number }> = [];
    for (const openness of [1, 0.8, 0.67, 0.53, 0.39, 0.2, 0]) {
      const scenario = new Scenario(30, 63);
      scenario.hold(POSE.open, 12, LOOK);
      scenario.hold(handAt(openness), 45, LOOK);
      const last = replaySequence(new GestureController(), scenario.frames).outputs.at(-1)!;
      samples.push({ openness: sole(last)?.openness ?? Number.NaN, target: last.morphTarget ?? Number.NaN });
    }
    for (const [index, sample] of samples.entries()) {
      expect(sample.target, `第 ${index} 档（张开程度 ${sample.openness.toFixed(3)}）`).toBeCloseTo(smoothstep(fistExit, openEnter, sample.openness), 1);
      // 越不张开目标越低
      if (index > 0) expect(sample.target).toBeLessThanOrEqual(samples[index - 1].target + 1e-6);
    }
    console.log(`[morph] 接管后的连续曲线：${samples.map((sample) => `${sample.openness.toFixed(2)}→${sample.target.toFixed(2)}`).join('  ')}`);
  });

  it('同一个半张开的手：一出手时不驱动；张开之后再回到它，才是连续控制', () => {
    const half = handAt(0.5);
    // 一出手就是半张开
    expect(curveOf(new Scenario(30, 64).hold(half, 45, LOOK)).slice(1).every((value) => value === null)).toBe(true);
    // 先张开手掌，再收到半张开
    const session = new Scenario(30, 64);
    session.hold(POSE.open, 15, LOOK);
    session.hold(half, 45, LOOK);
    session.hold(handAt(0.2), 15, LOOK);
    session.hold(half, 30, LOOK);
    const curve = curveOf(session);
    expect(curve[59]).toBeCloseTo(smoothstep(fistExit, openEnter, 0.5), 1);
    // 握到握拳退出线以下 → 交还（聚合）；之后回到半张开也不再驱动
    expect(curve[74]).toBeLessThan(0.01);
    expect(curve.slice(76).every((value) => value === null)).toBe(true);
  });

  it('手短暂丢失（2 秒内）再出现时保留接管；离开久了要重新张开手掌', () => {
    const half = handAt(0.5);
    const scenario = new Scenario(30, 65);
    scenario.hold(POSE.open, 15, LOOK);
    scenario.hold(half, 30, LOOK);
    scenario.none(15);
    scenario.hold(half, 30, LOOK);
    scenario.none(75);
    scenario.hold(half, 30, LOOK);
    scenario.hold(POSE.open, 15, LOOK);
    const curve = curveOf(scenario);
    const halfWay = smoothstep(fistExit, openEnter, 0.5);
    // 第 45 ~ 59 帧没有手；第 60 帧回来时从半程接着走
    expect(curve.slice(45, 51).every((value) => value === null || value > 0.4)).toBe(true);
    expect(curve[89]).toBeCloseTo(halfWay, 1);
    // 离开 2.5 秒后回来：同一个姿态不再驱动
    expect(curve.slice(165, 195).every((value) => value === null)).toBe(true);
    // 重新张开手掌：接管，趋近 1
    expect(curve.at(-1)).toBeGreaterThan(0.95);
    console.log(
      `[morph] 接管保持：丢失前 ${curve[44]?.toFixed(2)}，短暂丢失后回来 ${curve[89]?.toFixed(2)}（连续控制应为 ${halfWay.toFixed(2)}），` +
        `长时间离开后回来 ${curve[180] === null ? 'null' : curve[180]}，重新张开 ${curve.at(-1)?.toFixed(2)}`,
    );
  });

  it('接管期间收着的手（握拳一侧，包括收着手指的捏合）等于聚合；再张开手掌重新接管', () => {
    const scenario = new Scenario(30, 66);
    scenario.hold(POSE.open, 30, LOOK);
    scenario.hold(POSE.pinch, 30, LOOK);
    scenario.hold(POSE.open, 15, LOOK);
    const { outputs } = replaySequence(new GestureController(), scenario.frames);
    const curve = morph(outputs);
    expect(curve[29]).toBeGreaterThan(0.97);
    expect(hand(outputs)[59]?.gesture).toBe('pinch');
    // 收着的捏合手：目标回到 0，全程都是数值（连续）
    for (let i = 30; i < 60; i++) expect(curve[i], `第 ${i} 帧`).not.toBeNull();
    expect(curve[59]).toBeLessThan(0.02);
    expect(curve.at(-1)).toBeGreaterThan(0.97);
  });

  it('「三指伸直、拇指食指捏拢」的手型既不会接管扩散，也不会把星河收掉', () => {
    const okSign: HandPose = { curl: [0.54, 0.05, 0.05, 0.08], spread: 0.3, indexAdduct: 24, thumb: { mode: 'reach', gap: 0.1 } };
    const scenario = new Scenario(30, 67);
    scenario.hold(okSign, 45, LOOK);
    scenario.hold(handAt(0.6), 30, LOOK);
    const { outputs } = replaySequence(new GestureController(), scenario.frames);
    const pinching = sole(outputs[44]!);
    // 光看张开程度，这个手型会被当成张开手掌
    expect(pinching?.openness).toBeGreaterThan(openEnter);
    expect(pinching?.gesture).toBe('pinch');
    for (let i = 1; i < outputs.length; i++) expect(outputs[i].morphTarget, `第 ${i} 帧`).toBeNull();
  });

  it('星河保持期间手离开很久再张开手掌：目标不会先掉到 0 再爬回来', () => {
    const scenario = new Scenario(30, 68);
    scenario.hold(POSE.open, 20, LOOK);
    scenario.none(90);
    scenario.hold(POSE.open, 20, LOOK);
    const curve = curveOf(scenario);
    expect(curve[19]).toBeGreaterThan(0.97);
    const back = curve.slice(110).filter((value): value is number => value !== null);
    expect(back.length).toBeGreaterThan(10);
    expect(Math.min(...back)).toBeGreaterThan(0.97);
  });

  it('seedMorph：场景被手动切到星河后，手一接管不会先朝 0 抖一下', () => {
    const controller = new GestureController();
    controller.seedMorph(1);
    const scenario = new Scenario(30, 69);
    scenario.hold(POSE.open, 10, LOOK);
    const curve = morph(replaySequence(controller, scenario.frames).outputs);
    const driven = curve.slice(1).filter((value): value is number => value !== null);
    expect(driven.length).toBeGreaterThan(5);
    expect(Math.min(...driven)).toBeGreaterThan(0.99);
  });
});
describe('任务 7 · 捏合保持 40 帧（带抖动）', () => {
  /**
   * 预备 → 捏合 → 保持 40 帧（指尖在抖）→ 松开。holdStart / holdEnd 是保持段的帧范围。
   * 过渡取 18 帧（0.6 秒，从容的捏合速度）：预备手型接近松拳，捏合开始要等「刚松开拳头」的守卫（200ms），
   * 较松的捏合（指腹相贴，d/s ≈ 0.17）还要等指尖距离稳定落到进入阈值以下
   */
  const run = (gap: number): ReplayResult & { holdStart: number; holdEnd: number } => {
    const scenario = new Scenario(30, 8);
    const rng: Rng = mulberry32(71);
    scenario.hold(POSE.prePinch, 10, at(0.5, noise(0.01)));
    scenario.transition(POSE.prePinch, POSE.pinch, 18, at(0.5, noise(0.01)));
    const holdStart = scenario.frames.length;
    scenario.add(40, (index) => [synthHand(pinchPose(gap + 0.03 * Math.sin(index * 1.7)), at(0.5, noise(0.012)), rng)]);
    const holdEnd = scenario.frames.length;
    scenario.transition(pinchPose(gap), POSE.prePinch, 6, at(0.5, noise(0.01)));
    scenario.hold(POSE.prePinch, 12, at(0.5, noise(0.01)));
    return { ...replaySequence(new GestureController(), scenario.frames), holdStart, holdEnd };
  };

  it.each([
    ['贴紧', 0.08],
    ['较松（指腹相贴）', 0.17],
  ])('%s：恰好 1 次 pinchStart，期间 ≥ 95% 为捏合且无 pinchEnd，松开恰好 1 次 pinchEnd', (name, gap) => {
    const result = run(gap);
    const hold = result.outputs.slice(result.holdStart, result.holdEnd);
    const pinching = hold.filter((output) => sole(output)?.pinching).length;
    const startFrame = result.events.find((entry) => entry.event.type === 'pinchStart')?.frame ?? -1;
    const endEntry = result.events.find((entry) => entry.event.type === 'pinchEnd');
    expect(ofType(result.events, 'pinchStart')).toHaveLength(1);
    expect(ofType(result.events, 'pinchEnd')).toHaveLength(1);
    // 进入发生在保持段之前或之初
    expect(startFrame).toBeGreaterThanOrEqual(0);
    expect(startFrame).toBeLessThanOrEqual(result.holdStart + 1);
    // 松开发生在保持段结束之后、松开动作的 6 ~ 8 帧之内
    expect(endEntry!.frame).toBeGreaterThanOrEqual(result.holdEnd);
    expect(endEntry!.frame - result.holdEnd).toBeLessThanOrEqual(8);
    expect(pinching / hold.length).toBeGreaterThanOrEqual(0.95);
    expect(sole(result.outputs.at(-1)!)?.pinching).toBe(false);
    expect(sole(result.outputs.at(-1)!)?.gesture).not.toBe('pinch');
    console.log(`[pinch] ${name}（间距 ${gap}）：保持段捏合比例 ${((pinching / hold.length) * 100).toFixed(1)}%，pinchStart 1 次（第 ${startFrame} 帧），pinchEnd 1 次（第 ${endEntry!.frame} 帧）`);
  });

  it('单帧「像捏合」的离群点不会触发 pinchStart', () => {
    const scenario = new Scenario(30, 9);
    scenario.hold(POSE.open, 12, noise(0.008));
    scenario.hold(POSE.pinch, 1, noise(0.008)); // 只有一帧
    scenario.hold(POSE.open, 20, noise(0.008));
    const { events } = replaySequence(new GestureController(), scenario.frames);
    expect(ofType(events, 'pinchStart')).toHaveLength(0);
  });

  it.each([6, 12, 24, 40])('握拳后用 %i 帧松开到预备捏合：不产生 pinchStart；随后真的捏合只开始 1 次', (frames) => {
    // 松拳途中拇指尖会扫过食指尖，有几帧几何上就是捏合的形状；这是最常见的「假捏合」来源
    for (let seed = 1; seed <= 4; seed++) {
      const label = `${frames} 帧 · 第 ${seed} 种握拳`;
      const fist = randomPose('fist', mulberry32(400 + seed));
      const scenario = new Scenario(30, 120 + seed);
      scenario.hold(fist, 12, at(0.5, noise(0.008)));
      scenario.transition(fist, POSE.prePinch, frames, at(0.5, noise(0.008)));
      scenario.hold(POSE.prePinch, 12, at(0.5, noise(0.008)));
      const released = replaySequence(new GestureController(), scenario.frames);
      expect(ofType(released.events, 'pinchStart'), label).toHaveLength(0);
      expect(ofType(released.events, 'pinchEnd'), label).toHaveLength(0);
      expect(sole(released.outputs.at(-1)!)?.gesture, label).not.toBe('pinch');
      // 松开之后真的捏合：正常开始，而且只开始一次
      scenario.transition(POSE.prePinch, POSE.pinch, 6, at(0.5, noise(0.008)));
      scenario.hold(POSE.pinch, 10, at(0.5, noise(0.008)));
      const full = replaySequence(new GestureController(), scenario.frames);
      expect(ofType(full.events, 'pinchStart'), label).toHaveLength(1);
      expect(sole(full.outputs.at(-1)!)?.pinching, label).toBe(true);
    }
  });
});

describe('任务 8 · 双手捏合并拉开', () => {
  /** 距离 0.25（各偏 0.125）→ 0.5（各偏 0.25），沿 x 或 y 方向 */
  const build = (direction: 'x' | 'y'): Scenario => {
    const scenario = new Scenario(30, 10);
    const rng: Rng = mulberry32(81);
    const place = (offset: number, handedness: 'Left' | 'Right'): HandPlacement =>
      at(0.5, { x: 0.5 + (direction === 'x' ? offset : 0), y: 0.5 + (direction === 'y' ? offset : 0), handedness, noise: 0.004 });
    scenario.add(12, () => [synthHand(POSE.pinch, place(-0.125, 'Left'), rng), synthHand(POSE.pinch, place(0.125, 'Right'), rng)]);
    scenario.add(20, (index) => {
      const t = index / 19;
      const offset = 0.125 + 0.125 * t * t * (3 - 2 * t);
      return [synthHand(POSE.pinch, place(-offset, 'Left'), rng), synthHand(POSE.pinch, place(offset, 'Right'), rng)];
    });
    scenario.add(12, () => [synthHand(POSE.pinch, place(-0.25, 'Left'), rng), synthHand(POSE.pinch, place(0.25, 'Right'), rng)]);
    return scenario;
  };

  it.each(['x', 'y'] as const)('沿 %s 方向：pinchZoom.active，scale ≈ 2，期间 nav 不 active', (direction) => {
    const { outputs, events } = replaySequence(new GestureController(), build(direction).frames);
    // 两只手都被观测到第 4 帧时激活（稳定追踪 ≥ 4 帧），进入瞬间为 1
    const activeFrom = outputs.findIndex((output) => output.pinchZoom.active);
    expect(activeFrom).toBe(3);
    expect(outputs[activeFrom].pinchZoom.scale).toBeCloseTo(1, 9);
    for (const output of outputs.slice(activeFrom)) {
      expect(output.pinchZoom.active).toBe(true);
      expect(output.nav).toEqual({ active: false, dx: 0, dy: 0 });
    }
    expect(ofType(events, 'burst')).toHaveLength(0);
    const scale = outputs.at(-1)?.pinchZoom.scale ?? 0;
    expect(scale).toBeGreaterThan(1.8);
    expect(scale).toBeLessThan(2.2);
    console.log(`[zoom] ${direction} 方向拉开：最终 scale = ${scale.toFixed(3)}`);
  });

  it('hands 数组 [0] = 左手、[1] = 右手；id 稳定；任一手离开即失活并复位为 1', () => {
    const scenario = build('x');
    scenario.none(15);
    const { outputs, events } = replaySequence(new GestureController(), scenario.frames);
    const both = outputs.slice(6, 44);
    for (const output of both) {
      expect(output.handCount).toBe(2);
      expect(output.hands[0]?.hand).toBe('Left');
      expect(output.hands[1]?.hand).toBe('Right');
      expect(output.hands[0]?.pinching).toBe(true);
      expect(output.hands[1]?.pinching).toBe(true);
    }
    const leftIds = new Set(both.map((output) => output.hands[0]?.id));
    const rightIds = new Set(both.map((output) => output.hands[1]?.id));
    expect(leftIds.size).toBe(1);
    expect(rightIds.size).toBe(1);
    expect([...leftIds][0]).not.toBe([...rightIds][0]);

    // 离开后的短暂保持期内 zoom 仍然 active（指针冻结），判定丢失后：失活、复位、handsChange(0)
    expect(outputs[48].pinchZoom.active).toBe(true);
    expect(outputs[49].pinchZoom).toEqual({ active: false, scale: 1 });
    expect(ofType(events, 'handsChange').map((event) => (event as { count: number }).count)).toEqual([2, 0]);
    // 两只手都在捏合：各发一次 pinchEnd
    expect(ofType(events, 'pinchEnd')).toHaveLength(2);
  });
});

describe('任务 9 · 快速挥手', () => {
  /** 指针从 from 匀速移动到 to；返回用的帧数 */
  const wave = (scenario: Scenario, from: { x: number; y: number }, to: { x: number; y: number }, speed: number, pose: HandPose = POSE.open): number => {
    const distance = Math.hypot(to.x - from.x, to.y - from.y);
    const frames = Math.max(1, Math.round((distance / speed) * 30));
    const rng: Rng = mulberry32(91);
    scenario.add(frames, (index) => {
      const t = (index + 1) / frames;
      return [synthHand(pose, at(0.5, { x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t, noise: 0.004 }), rng)];
    });
    return frames;
  };

  it('速度 2.2 的序列恰好触发 1 次 burst，方向正确', () => {
    const cases = [
      { name: '向右', from: { x: 0.15, y: 0.5 }, to: { x: 0.74, y: 0.5 }, axis: 'x', sign: 1 },
      { name: '向左', from: { x: 0.7, y: 0.5 }, to: { x: 0.2, y: 0.5 }, axis: 'x', sign: -1 },
      { name: '向上', from: { x: 0.5, y: 0.8 }, to: { x: 0.5, y: 0.28 }, axis: 'y', sign: 1 },
      { name: '向下', from: { x: 0.5, y: 0.3 }, to: { x: 0.5, y: 0.8 }, axis: 'y', sign: -1 },
    ];
    for (const item of cases) {
      const scenario = new Scenario(30, 12);
      scenario.hold(POSE.open, 10, at(0.5, { ...item.from, noise: 0.004 }));
      wave(scenario, item.from, item.to, 2.2);
      scenario.hold(POSE.open, 10, at(0.5, { ...item.to, noise: 0.004 }));
      const { events } = replaySequence(new GestureController(), scenario.frames);
      const bursts = ofType(events, 'burst') as Array<{ x: number; y: number; speed: number }>;
      expect(bursts, item.name).toHaveLength(1);
      // 主方向接近 ±1，垂直方向的分量很小；整体是单位向量
      const main = item.axis === 'x' ? bursts[0].x : bursts[0].y;
      const cross = item.axis === 'x' ? bursts[0].y : bursts[0].x;
      expect(main, item.name).toBeCloseTo(item.sign, 1);
      expect(Math.abs(cross), item.name).toBeLessThan(0.15);
      expect(Math.hypot(bursts[0].x, bursts[0].y), item.name).toBeCloseTo(1, 6);
      expect(bursts[0].speed, item.name).toBeGreaterThan(1.8);
      expect(bursts[0].speed, item.name).toBeLessThan(2.6);
      if (item.name === '向右') {
        console.log(`[burst] 速度 2.2 向右：方向 (${bursts[0].x.toFixed(3)}, ${bursts[0].y.toFixed(3)})，speed = ${bursts[0].speed.toFixed(3)}`);
      }
    }
  });

  it('速度 0.8 的序列 0 次（正常旋转视角的缓慢移动绝不触发）', () => {
    for (const [from, to] of [
      [{ x: 0.2, y: 0.5 }, { x: 0.84, y: 0.5 }],
      [{ x: 0.5, y: 0.8 }, { x: 0.5, y: 0.3 }],
    ] as const) {
      const scenario = new Scenario(30, 13);
      scenario.hold(POSE.open, 10, at(0.5, { ...from, noise: 0.004 }));
      wave(scenario, from, to, 0.8);
      scenario.hold(POSE.open, 10, at(0.5, { ...to, noise: 0.004 }));
      const { events } = replaySequence(new GestureController(), scenario.frames);
      expect(ofType(events, 'burst')).toHaveLength(0);
    }
  });

  it('冷却期内第二次快速挥手不触发；冷却结束后可以再次触发', () => {
    const scenario = new Scenario(30, 14);
    const left = { x: 0.2, y: 0.5 };
    const right = { x: 0.62, y: 0.5 };
    scenario.hold(POSE.open, 10, at(0.5, { ...left, noise: 0.004 }));
    wave(scenario, left, right, 2.2); // 第一次挥手
    scenario.hold(POSE.open, 10, at(0.5, { ...right, noise: 0.004 })); // 停 333ms
    wave(scenario, right, left, 2.2); // 冷却期内的第二次挥手：不触发
    scenario.hold(POSE.open, 16, at(0.5, { ...left, noise: 0.004 })); // 等到冷却结束
    wave(scenario, left, right, 2.2); // 第三次：触发
    scenario.hold(POSE.open, 6, at(0.5, { ...right, noise: 0.004 }));
    const { events } = replaySequence(new GestureController(), scenario.frames);
    const bursts = events.filter((entry) => entry.event.type === 'burst');
    expect(bursts).toHaveLength(2);
    expect(bursts[1].t - bursts[0].t).toBeGreaterThanOrEqual(1200);
  });

  it('捏合中、双手模式下快速移动都不触发', () => {
    const pinching = new Scenario(30, 15);
    pinching.hold(POSE.prePinch, 8, at(0.5, noise(0.004)));
    pinching.transition(POSE.prePinch, POSE.pinch, 6, at(0.5, noise(0.004)));
    wave(pinching, { x: 0.2, y: 0.5 }, { x: 0.75, y: 0.5 }, 2.2, POSE.pinch);
    const a = replaySequence(new GestureController(), pinching.frames);
    expect(ofType(a.events, 'burst')).toHaveLength(0);
    expect(sole(a.outputs.at(-1)!)?.pinching).toBe(true);

    const two = new Scenario(30, 16);
    const rng: Rng = mulberry32(95);
    two.add(10, () => [
      synthHand(POSE.open, at(0.5, { x: 0.2, noise: 0.004 }), rng),
      synthHand(POSE.open, at(0.5, { x: 0.2, noise: 0.004, handedness: 'Left' }), rng),
    ]);
    two.add(8, (index) => [
      synthHand(POSE.open, at(0.5, { x: 0.2 + index * 0.073, noise: 0.004 }), rng),
      synthHand(POSE.open, at(0.5, { x: 0.2 + index * 0.073, noise: 0.004, handedness: 'Left' }), rng),
    ]);
    const b = replaySequence(new GestureController(), two.frames);
    expect(b.outputs[12].handCount).toBe(2);
    expect(ofType(b.events, 'burst')).toHaveLength(0);
  });

  it.each([15, 60])('推理 %iHz：同一段挥手仍然恰好触发 1 次、速度读数一致；慢速移动仍然 0 次', (fps) => {
    // 速度平均与「连续帧数」都按时间而不是按帧计：推理降频（弱设备）或升频都不改变判定
    const run = (speed: number) => {
      const scenario = new Scenario(fps, 190 + Math.round(speed * 10));
      const rng: Rng = mulberry32(190 + fps);
      const from = { x: 0.2, y: 0.5 };
      const to = { x: 0.79, y: 0.5 };
      const frames = Math.round(((to.x - from.x) / speed) * fps);
      scenario.add(Math.round(fps / 3), () => [synthHand(POSE.open, at(0.5, { ...from, noise: 0.004 }), rng)]);
      scenario.add(frames, (index) => [synthHand(POSE.open, at(0.5, { x: from.x + (to.x - from.x) * ((index + 1) / frames), y: 0.5, noise: 0.004 }), rng)]);
      scenario.add(Math.round(fps / 3), () => [synthHand(POSE.open, at(0.5, { ...to, noise: 0.004 }), rng)]);
      return ofType(replaySequence(new GestureController(), scenario.frames).events, 'burst') as Array<{ speed: number }>;
    };
    const fast = run(2.2);
    expect(fast, `${fps}Hz 2.2`).toHaveLength(1);
    expect(fast[0].speed, `${fps}Hz 2.2 的速度读数`).toBeGreaterThan(1.8);
    expect(fast[0].speed, `${fps}Hz 2.2 的速度读数`).toBeLessThan(2.7);
    expect(run(0.8), `${fps}Hz 0.8`).toHaveLength(0);
  });
});

describe('任务 10 · 手离开画面', () => {
  /** 预备捏合并保持 30 帧。返回保持段最后一帧的下标 */
  const pinchHold = (scenario: Scenario): number => {
    const rng: Rng = mulberry32(101);
    scenario.hold(POSE.prePinch, 10, at(0.5, noise(0.01)));
    scenario.transition(POSE.prePinch, POSE.pinch, 8, at(0.5, noise(0.01)));
    scenario.add(30, (index) => [synthHand(pinchPose(0.1 + 0.03 * Math.sin(index)), at(0.5, noise(0.012)), rng)]);
    return scenario.frames.length - 1;
  };

  it('推理继续但没有手（update([])）：150 ~ 250ms 内发出 pinchEnd 与 handsChange，nav 增量为 0', () => {
    const scenario = new Scenario(30, 17);
    const lastSeenIndex = pinchHold(scenario);
    scenario.none(15);
    const { outputs, events } = replaySequence(new GestureController(), scenario.frames);
    const lastSeen = scenario.frames[lastSeenIndex].t;
    const pinchEnd = events.find((entry) => entry.event.type === 'pinchEnd');
    const handsChange = events.find((entry) => entry.event.type === 'handsChange' && entry.frame > lastSeenIndex);
    expect(pinchEnd).toBeDefined();
    expect(handsChange).toBeDefined();
    for (const entry of [pinchEnd!, handsChange!]) {
      expect(entry.t - lastSeen).toBeGreaterThanOrEqual(150);
      expect(entry.t - lastSeen).toBeLessThanOrEqual(250);
    }
    // 同一帧发出，且先 pinchEnd 后 handsChange
    expect(pinchEnd!.frame).toBe(handsChange!.frame);
    expect(events.indexOf(pinchEnd!)).toBeLessThan(events.indexOf(handsChange!));
    // 那一帧的输出：手已清空，没有任何位移
    const atLoss = outputs[handsChange!.frame];
    expect(atLoss.hands).toEqual([null, null]);
    expect(atLoss.handCount).toBe(0);
    expect(atLoss.morphTarget).toBeNull();
    expect(atLoss.nav).toEqual({ active: false, dx: 0, dy: 0 });
    expect(atLoss.pinchZoom).toEqual({ active: false, scale: 1 });
    expect(atLoss.pointer.active).toBe(false);
    // 手消失之后 nav 一直是 0，指针停在最后看到的位置
    const before = outputs[lastSeenIndex];
    for (const output of outputs.slice(lastSeenIndex + 1)) expect(output.nav).toEqual({ active: false, dx: 0, dy: 0 });
    expect(atLoss.pointer.x).toBeCloseTo(before.pointer.x, 6);
    expect(atLoss.pointer.y).toBeCloseTo(before.pointer.y, 6);
    // 刚消失时：手保持原位（不跳动），捏合状态维持到判定丢失为止
    expect(outputs[lastSeenIndex + 1].handCount).toBe(1);
    expect(sole(outputs[lastSeenIndex + 1])?.pinching).toBe(true);
    console.log(`[leave] 推理继续但没有手：消失后 ${(pinchEnd!.t - lastSeen).toFixed(0)}ms 发出 pinchEnd 与 handsChange`);
  });

  it('推理完全停止（只靠 tick）：同样在 150 ~ 250ms 内体面离开', () => {
    const scenario = new Scenario(30, 18);
    const lastSeenIndex = pinchHold(scenario);
    const controller = new GestureController();
    const { outputs } = replaySequence(controller, scenario.frames);
    const lastSeen = scenario.frames[lastSeenIndex].t;
    expect(controller.phase).toBe('tracking');
    const collected: GestureEvent[] = [];
    let lossAt = Number.NaN;
    for (let elapsed = 50; elapsed <= 400; elapsed += 50) {
      const output = controller.tick(lastSeen + elapsed);
      collected.push(...output.events);
      if (Number.isNaN(lossAt) && output.handCount === 0) lossAt = lastSeen + elapsed;
    }
    expect(collected.map((event) => event.type)).toEqual(['pinchEnd', 'handsChange']);
    expect(lossAt - lastSeen).toBeGreaterThanOrEqual(150);
    expect(lossAt - lastSeen).toBeLessThanOrEqual(250);
    const final = controller.output;
    expect(final.hands).toEqual([null, null]);
    expect(final.morphTarget).toBeNull();
    expect(final.nav).toEqual({ active: false, dx: 0, dy: 0 });
    expect(final.pinchZoom).toEqual({ active: false, scale: 1 });
    expect(final.pointer.x).toBeCloseTo(outputs.at(-1)?.pointer.x ?? 0, 6);
    expect(controller.phase).toBe('searching');
    console.log(`[leave] 只靠 tick：消失后 ${(lossAt - lastSeen).toFixed(0)}ms 发出 pinchEnd 与 handsChange`);
  });

  it('没有捏合的手离开：只有 handsChange，没有 pinchEnd；隔一小会儿回来 id 是新的、状态干净', () => {
    const scenario = new Scenario(30, 19);
    scenario.hold(POSE.open, 12, at(0.5, noise(0.008)));
    scenario.none(12);
    scenario.hold(POSE.fist, 12, at(0.5, noise(0.008)));
    const { outputs, events } = replaySequence(new GestureController(), scenario.frames);
    expect(ofType(events, 'pinchEnd')).toHaveLength(0);
    expect(ofType(events, 'handsChange').map((event) => (event as { count: number }).count)).toEqual([1, 0, 1]);
    const firstId = sole(outputs[11])?.id;
    const secondId = sole(outputs.at(-1)!)?.id;
    expect(secondId).not.toBe(firstId);
    expect(sole(outputs.at(-1)!)?.gesture).toBe('fist');
  });

  it.each([15, 30, 60])(
    '推理 %iHz：捏着离开后，判定丢失的延迟都在 150 ~ 250ms；紧接着入画的手是干净的新轨迹，不会被残留轨迹吞掉',
    (fps) => {
      // 丢失判定按时间而不是按帧数：数帧数的话 15Hz 下 5 帧就是 333ms，
      // 残留轨迹会匹配上下一只入画的手，把捏合状态带到它身上
      const scenario = new Scenario(fps, 191 + fps);
      const place = (x: number) => at(0.5, { x, noise: 0.008 });
      scenario.hold(POSE.open, Math.round(fps / 2), place(0.5));
      scenario.transition(POSE.open, POSE.pinch, Math.round(fps / 2), place(0.5));
      scenario.hold(POSE.pinch, fps, place(0.5));
      const lastSeenIndex = scenario.frames.length - 1;
      scenario.none(Math.ceil(fps / 4)); // 离开约 250ms
      // 新的手出现在旧轨迹的匹配半径内（偏 0.05）：如果旧轨迹还活着就会被它接住
      scenario.hold(POSE.open, fps, place(0.45));
      const { outputs, events } = replaySequence(new GestureController(), scenario.frames);
      const lastSeen = scenario.frames[lastSeenIndex].t;
      const oldId = sole(outputs[lastSeenIndex])!.id;
      expect(ofType(events, 'pinchStart')).toHaveLength(1);
      for (const entry of events.filter((item) => item.frame > lastSeenIndex && item.frame <= lastSeenIndex + Math.ceil(fps / 4) + 1)) {
        expect(entry.t - lastSeen, `${fps}Hz ${entry.event.type}`).toBeGreaterThanOrEqual(150);
        expect(entry.t - lastSeen, `${fps}Hz ${entry.event.type}`).toBeLessThanOrEqual(250);
      }
      // 丢失 → 新手入画 → 新手的标签稳定为张开
      expect(events.filter((entry) => entry.frame > lastSeenIndex).map((entry) => entry.event.type)).toEqual([
        'pinchEnd',
        'handsChange',
        'handsChange',
        'gesture',
      ]);
      // 后来的那只手：新的 id，从一开始就不在捏合（标签照常经过几帧投票才稳定为张开）
      const after = outputs.slice(lastSeenIndex + 1).filter((output) => output.handCount > 0);
      const fresh = after.filter((output) => sole(output)?.id !== oldId);
      expect(fresh.length).toBeGreaterThan(fps / 2);
      expect(fresh.every((output) => sole(output)?.pinching === false && sole(output)?.gesture !== 'pinch')).toBe(true);
      expect(sole(fresh.at(-1)!)?.gesture).toBe('open');
    },
  );
});

describe('任务 11 · 双手交叉', () => {
  type Profile = 'eased' | 'linear';
  /**
   * 右手在屏幕左边（x = 0.3）、左手在屏幕右边（x = 0.7），用 frames 帧互换位置。
   * profile：eased = smoothstep（起步与到位时速度为 0）；linear = 匀速穿过。
   * labels = false 时两只手报同一个左右标签（检测分不清左右），追踪只能靠几何
   */
  const crossing = (frames: number, yGap: number, seed: number, profile: Profile = 'eased', labels = true): Scenario => {
    const scenario = new Scenario(30, seed);
    const rng: Rng = mulberry32(seed);
    const raw = (hand: 'Left' | 'Right'): 'Left' | 'Right' => (labels ? hand : 'Right');
    const place = (x: number, y: number, handedness: 'Left' | 'Right'): HandPlacement => at(0.5, { x, y, handedness: raw(handedness), noise: 0.004 });
    scenario.add(10, () => [synthHand(POSE.open, place(0.3, 0.5 - yGap, 'Right'), rng), synthHand(POSE.open, place(0.7, 0.5 + yGap, 'Left'), rng)]);
    scenario.add(frames, (index) => {
      const t = profile === 'linear' ? (index + 1) / frames : index / frames;
      const eased = t * t * (3 - 2 * t);
      return [
        synthHand(POSE.open, place(0.3 + 0.4 * eased, 0.5 - yGap, 'Right'), rng),
        synthHand(POSE.open, place(0.7 - 0.4 * eased, 0.5 + yGap, 'Left'), rng),
      ];
    });
    scenario.add(10, () => [synthHand(POSE.open, place(0.7, 0.5 - yGap, 'Right'), rng), synthHand(POSE.open, place(0.3, 0.5 + yGap, 'Left'), rng)]);
    return scenario;
  };

  it.each([
    ['同一高度 · 60 帧', 60, 0, 'eased', true],
    ['高度错开 0.02 · 60 帧', 60, 0.02, 'eased', true],
    ['同一高度 · 快速（20 帧）', 20, 0, 'eased', true],
    ['同一高度 · 很快（12 帧）', 12, 0, 'eased', true],
    ['同一高度 · 匀速 30 帧', 30, 0, 'linear', true],
    ['同一高度 · 60 帧 · 左右标签不可用', 60, 0, 'eased', false],
    ['同一高度 · 匀速 30 帧 · 左右标签不可用', 30, 0, 'linear', false],
  ] as const)('%s：两只手的 id 与标签全程不变，指针逐帧连续（推理之间有没有 tick 都一样）', (name, frames, yGap, profile, labels) => {
    // ticks = 5：模拟 165fps 渲染对 30Hz 推理——每两帧推理之间渲染循环调了 5 次 tick()
    for (const ticks of [0, 5]) {
      const tag = `${name} · 推理之间 tick ${ticks} 次`;
      const { outputs } = replayWithTicks(new GestureController(), crossing(frames, yGap, 20 + frames, profile, labels).frames, ticks);
      const both = outputs.filter((output) => output.handCount === 2);
      // 第二只手在第 2 帧被确认，之后一直有两只手
      expect(both.length, `${tag}：两只手同时在场的帧数`).toBe(outputs.length - 1);
      const byId = new Map<number, { labels: Set<string>; xs: number[]; maxStep: number; last: { x: number; y: number } | null }>();
      for (const output of both) {
        for (const frame of output.hands) {
          if (!frame) continue;
          const record = byId.get(frame.id) ?? { labels: new Set(), xs: [], maxStep: 0, last: null };
          record.labels.add(frame.hand);
          record.xs.push(frame.x);
          if (record.last) record.maxStep = Math.max(record.maxStep, Math.hypot(frame.x - record.last.x, frame.y - record.last.y));
          record.last = { x: frame.x, y: frame.y };
          byId.set(frame.id, record);
        }
      }
      expect(byId.size, `${tag}：出现过的 id 数`).toBe(2);
      // 逐帧位移不超过运动本身的峰值（smoothstep 是均速的 1.5 倍）× 2.2 + 0.01：
      // 穿过对方时指针会原地停 1 帧，下一步要追上两帧的位移（很快时实测 0.088）。
      // id 是否互换由下面「起点在左边的最后到了右边」与标签检查把关
      const stepLimit = (0.4 / frames) * (profile === 'eased' ? 1.5 : 1) * 2.2 + 0.01;
      for (const [id, record] of byId) {
        expect(record.labels.size, `${tag} id ${id} 的标签`).toBe(1);
        expect(record.maxStep, `${tag} id ${id} 逐帧最大位移`).toBeLessThan(stepLimit);
      }
      // 按起点分：先在左边的那只最后到了右边，反之亦然
      const bySide = [...byId.values()].sort((a, b) => a.xs[0] - b.xs[0]);
      expect(bySide[0].xs.at(-1)!, tag).toBeGreaterThan(0.5);
      expect(bySide[1].xs.at(-1)!, tag).toBeLessThan(0.5);
      // 槽位按左右手落位；标签不可用（两只都报 Right）时各守原槽位，不来回跳
      const last = both.at(-1)!;
      expect(last.hands[0]?.hand, tag).toBe(labels ? 'Left' : 'Right');
      expect(last.hands[0]?.x, tag).toBeLessThan(0.5);
      expect(last.hands[1]?.x, tag).toBeGreaterThan(0.5);
    }
  });

  type Pair = ReturnType<typeof synthHand>[];
  /** 两只手相向而行、在中间停住 holdFrames 帧、再各自退回原位（没有穿过对方） */
  const meeting = (holdFrames: number): Scenario => {
    const scenario = new Scenario(30, 60);
    const rng: Rng = mulberry32(60);
    const pair = (right: number): Pair => [
      synthHand(POSE.open, at(0.5, { x: right, handedness: 'Right', noise: 0.004 }), rng),
      synthHand(POSE.open, at(0.5, { x: 1 - right, handedness: 'Left', noise: 0.004 }), rng),
    ];
    const leg = (from: number, to: number, frames: number) => (index: number): Pair => pair(from + (to - from) * ((index + 1) / frames));
    scenario.add(10, () => pair(0.3));
    scenario.add(24, leg(0.3, 0.5, 24));
    scenario.add(holdFrames, () => pair(0.5));
    scenario.add(24, leg(0.5, 0.3, 24));
    scenario.add(10, () => pair(0.3));
    return scenario;
  };

  it.each([0, 5])('两手贴在一起停住再各自退回：id 不变（左右标签否决了「穿过去」的错误交换）；推理之间 tick %i 次', (ticks) => {
    // 「刚从重叠里出来」这个标记只在下一帧有效：中间夹着 tick 也不能把它冲掉，否则标签罚分失效
    const { outputs } = replayWithTicks(new GestureController(), meeting(20).frames, ticks);
    const both = outputs.filter((output) => output.handCount === 2);
    expect(both.length).toBe(outputs.length - 1);
    const leftIds = new Set(both.map((output) => output.hands[0]?.id));
    const rightIds = new Set(both.map((output) => output.hands[1]?.id));
    expect(leftIds.size).toBe(1);
    expect(rightIds.size).toBe(1);
    const last = both.at(-1)!;
    // 右手回到了左半边，左手回到了右半边
    expect(last.hands[1]?.x).toBeLessThan(0.5);
    expect(last.hands[0]?.x).toBeGreaterThan(0.5);
    // 没有任何超过一个「重叠半径 + 滤波余量」的指针位移
    let maxStep = 0;
    let previous: HandFrame | null = null;
    for (const output of both) {
      const frame = output.hands[1];
      if (previous) maxStep = Math.max(maxStep, Math.hypot(frame!.x - previous.x, frame!.y - previous.y));
      previous = frame;
    }
    expect(maxStep).toBeLessThan(0.1);
  });

  it('两手快速拍一下（相向 → 掌心最近 0.05 → 弹回）：全程连续追踪，id 不变，不依赖左右标签', () => {
    const scenario = new Scenario(30, 61);
    const rng: Rng = mulberry32(61);
    // 两只手都报 Right：这个场景只能靠几何
    const pair = (right: number): Pair => [
      synthHand(POSE.open, at(0.5, { x: right, handedness: 'Right', noise: 0.004 }), rng),
      synthHand(POSE.open, at(0.5, { x: 1 - right, handedness: 'Right', noise: 0.004 }), rng),
    ];
    // 速度约 0.44 / 秒；最近时掌心相距 0.05（真实拍手时掌心并不会重合）
    scenario.add(10, () => pair(0.3));
    scenario.add(25, (index) => pair(0.3 + 0.175 * (1 - Math.abs((index - 12) / 12))));
    scenario.add(10, () => pair(0.3));
    const { outputs } = replaySequence(new GestureController(), scenario.frames);
    const both = outputs.filter((output) => output.handCount === 2);
    expect(both.length).toBe(outputs.length - 1);
    expect(new Set(both.map((output) => output.hands[0]?.id)).size).toBe(1);
    expect(new Set(both.map((output) => output.hands[1]?.id)).size).toBe(1);
    // [1] 里始终是开局在左边的那只手（右手，两只同标签时先入场的待在 [1]）
    const first = both[0];
    expect(first.hands[1]!.x).toBeLessThan(0.5);
    const last = both.at(-1)!;
    expect(last.hands[1]?.id).toBe(first.hands[1]?.id);
    expect(last.hands[1]?.x).toBeLessThan(0.5);
    expect(last.hands[0]?.x).toBeGreaterThan(0.5);
  });
});

describe('任务 12 · 跳变抑制', () => {
  /** 12 帧稳定后指针从 0.4 开始缓慢右移（nav 激活），第 10 帧起整只手被瞬移 size，持续 jumpFrames 帧 */
  const build = (jumpFrames: number, size: number): Scenario => {
    const scenario = new Scenario(30, 30);
    scenario.hold(POSE.open, 12, at(0.5, { x: 0.4, noise: 0.004 }));
    scenario.add(20, (index) => {
      const moved = index >= 10 && index < 10 + jumpFrames;
      return [synthHand(POSE.open, at(0.5, { x: 0.4 + index * 0.004, jump: moved ? { x: size } : undefined, noise: 0.004 }), mulberry32(300 + index))];
    });
    return scenario;
  };

  it('单帧 0.4 的离群跳变：nav 增量不超过钳制值且整帧为 0，指针不跳，不产生幽灵手 / 挥手', () => {
    const { outputs, events } = replaySequence(new GestureController(), build(1, 0.4).frames);
    let maxDelta = 0;
    outputs.forEach((output, index) => {
      expect(Math.abs(output.nav.dx), `第 ${index} 帧 dx`).toBeLessThanOrEqual(0.06);
      expect(Math.abs(output.nav.dy), `第 ${index} 帧 dy`).toBeLessThanOrEqual(0.06);
      maxDelta = Math.max(maxDelta, Math.abs(output.nav.dx));
    });
    // 跳变那一帧（下标 12 + 10）：既不产生增量，指针也不动
    expect(outputs[22].nav).toEqual({ active: false, dx: 0, dy: 0 });
    expect(sole(outputs[22])?.id).toBe(sole(outputs[21])?.id);
    expect(outputs[22].pointer.x).toBeCloseTo(outputs[21].pointer.x, 6);
    // 全程只有一只手（离群点不会变成第二只「幽灵手」），也没有挥手
    expect(outputs.every((output) => output.handCount <= 1)).toBe(true);
    expect(new Set(outputs.filter((output) => output.handCount > 0).map((output) => sole(output)?.id)).size).toBe(1);
    expect(ofType(events, 'burst')).toHaveLength(0);
    expect(ofType(events, 'handsChange')).toHaveLength(1);
    // 指针逐帧连续：没有任何超过 0.02 的位移
    let maxStep = 0;
    for (let i = 2; i < outputs.length; i++) {
      maxStep = Math.max(maxStep, Math.hypot(outputs[i].pointer.x - outputs[i - 1].pointer.x, outputs[i].pointer.y - outputs[i - 1].pointer.y));
    }
    expect(maxStep).toBeLessThan(0.02);
    console.log(`[jump] 单帧 0.4 离群：指针逐帧最大位移 ${maxStep.toFixed(4)}，nav 最大 |dx| ${maxDelta.toFixed(4)}（钳制 0.06）`);
  });

  it('真实的位移（连续多帧停在新位置）：扣留一帧确认后吸附，吸附帧的 nav 增量为 0，之后继续', () => {
    const { outputs } = replaySequence(new GestureController(), build(20, 0.21).frames);
    // 第 22 帧出现位移 → 扣留；第 23 帧仍在新位置 → 确认，吸附
    expect(outputs[22].nav).toEqual({ active: false, dx: 0, dy: 0 });
    expect(outputs[23].nav).toEqual({ active: false, dx: 0, dy: 0 });
    expect(outputs[23].pointer.x - outputs[22].pointer.x).toBeGreaterThan(0.15);
    expect(outputs[24].nav.active).toBe(true);
    expect(Math.abs(outputs[24].nav.dx)).toBeLessThan(0.02);
    expect(sole(outputs[24])?.id).toBe(sole(outputs[21])?.id);
  });

  it('更大的瞬移（超出匹配半径）被当成新出现的手：旧轨迹体面退出，指针不会瞬移过去再弹回', () => {
    const { outputs } = replaySequence(new GestureController(), build(1, 0.6).frames);
    for (const output of outputs) {
      expect(Math.abs(output.nav.dx)).toBeLessThanOrEqual(0.06);
      expect(Math.abs(output.nav.dy)).toBeLessThanOrEqual(0.06);
    }
    expect(outputs[22].nav).toEqual({ active: false, dx: 0, dy: 0 });
    // 下一帧回到原位：还是原来那只手
    expect(sole(outputs[23])?.id).toBe(sole(outputs[21])?.id);
  });
});

describe('tick() 与调用节奏解耦', () => {
  // 背景：调用方可能在渲染循环里每个渲染帧调一次 tick()（165fps 渲染对 30Hz 推理，
  // 两次推理之间约 5 次）。tick() 只推进时间：任何「连续几帧」的判定都不能被它打断，
  // 识别结果必须与完全不调 tick 时一致
  const TICKS = 5;
  /** smoothstep */
  const smoothT = (t: number): number => t * t * (3 - 2 * t);
  const burstsOf = (result: ReplayResult): Array<{ x: number; y: number; speed: number }> =>
    ofType(result.events, 'burst') as Array<{ x: number; y: number; speed: number }>;

  it('两次推理之间被 tick 多次：挥手仍然恰好触发 1 次，方向与速度读数不变', () => {
    // 主应用集成时发现的复现：静止 12 帧 → 每帧位移 0.12（约 3.6 / 秒）的挥手 6 帧
    const fast = new Scenario(30, 211);
    const rng: Rng = mulberry32(211);
    fast.add(12, () => [synthHand(POSE.open, at(0.5, { x: 0.1, noise: 0.004 }), rng)]);
    fast.add(6, (index) => [synthHand(POSE.open, at(0.5, { x: 0.22 + 0.12 * index, noise: 0.004 }), rng)]);
    fast.add(8, () => [synthHand(POSE.open, at(0.5, { x: 0.82, noise: 0.004 }), rng)]);
    const plain = replayWithTicks(new GestureController(), fast.frames, 0);
    const ticked = replayWithTicks(new GestureController(), fast.frames, TICKS);
    expect(burstsOf(plain)).toHaveLength(1);
    const bursts = burstsOf(ticked);
    expect(bursts).toHaveLength(1);
    // 向右，且与不插 tick 时是同一帧、同一个读数
    expect(bursts[0].x).toBeGreaterThan(0.95);
    expect(bursts[0].speed).toBeGreaterThan(1.7);
    const plainBurst = plain.events.find((entry) => entry.event.type === 'burst')!;
    const tickedBurst = ticked.events.find((entry) => entry.event.type === 'burst')!;
    expect(tickedBurst.frame).toBe(plainBurst.frame);
    expect(bursts[0].speed).toBeCloseTo(burstsOf(plain)[0].speed, 9);
    console.log(`[tick] 推理之间 tick ${TICKS} 次：挥手在第 ${tickedBurst.frame} 帧触发，speed = ${bursts[0].speed.toFixed(3)}（不插 tick 时 ${burstsOf(plain)[0].speed.toFixed(3)}）`);

    // 慢速移动（0.8 / 秒）照旧不触发：tick 不会凭空制造速度
    const slow = new Scenario(30, 212);
    const slowRng: Rng = mulberry32(212);
    const frames = Math.round((0.64 / 0.8) * 30);
    slow.add(12, () => [synthHand(POSE.open, at(0.5, { x: 0.2, noise: 0.004 }), slowRng)]);
    slow.add(frames, (index) => [synthHand(POSE.open, at(0.5, { x: 0.2 + 0.64 * ((index + 1) / frames), noise: 0.004 }), slowRng)]);
    slow.add(8, () => [synthHand(POSE.open, at(0.5, { x: 0.84, noise: 0.004 }), slowRng)]);
    expect(burstsOf(replayWithTicks(new GestureController(), slow.frames, TICKS))).toHaveLength(0);
  });

  it('冷却期内的第二次挥手不触发：推理之间有 tick 也一样', () => {
    const rng: Rng = mulberry32(213);
    // 从 from 以 2.2 / 秒匀速移动到 to（约 6 帧），返回用的帧数
    const move = (from: number, to: number) => {
      const frames = Math.max(1, Math.round((Math.abs(to - from) / 2.2) * 30));
      return {
        frames,
        at: (index: number): HandObservation[] => [
          synthHand(POSE.open, at(0.5, { x: from + ((to - from) * (index + 1)) / frames, y: 0.5, noise: 0.004 }), rng),
        ],
      };
    };
    const rest = (x: number) => (): HandObservation[] => [synthHand(POSE.open, at(0.5, { x, y: 0.5, noise: 0.004 }), rng)];
    const left = 0.2;
    const right = 0.62;
    const scenario = new Scenario(30, 213);
    scenario.add(10, rest(left));
    scenario.add(move(left, right).frames, move(left, right).at); // 第一次挥手
    scenario.add(10, rest(right)); // 停 333ms
    scenario.add(move(right, left).frames, move(right, left).at); // 冷却期内：不触发
    scenario.add(16, rest(left)); // 等到冷却结束
    scenario.add(move(left, right).frames, move(left, right).at); // 第三次：触发
    scenario.add(6, rest(right));
    const bursts = replayWithTicks(new GestureController(), scenario.frames, TICKS).events.filter((entry) => entry.event.type === 'burst');
    expect(bursts).toHaveLength(2);
    expect(bursts[1].t - bursts[0].t).toBeGreaterThanOrEqual(1200);
  });

  it('双手缩放：推理之间被 tick，锚点照样固定，scale ≈ 2', () => {
    // 修复前：tick 也被当成「本帧有手没匹配上」的扰动，缩放锚点的计时每拍都被重置，scale 永远钉在 1
    const scenario = new Scenario(30, 214);
    const rng: Rng = mulberry32(214);
    const place = (offset: number, handedness: 'Left' | 'Right'): HandPlacement =>
      at(0.5, { x: 0.5 + offset, handedness, noise: 0.004 });
    scenario.add(12, () => [synthHand(POSE.pinch, place(-0.125, 'Left'), rng), synthHand(POSE.pinch, place(0.125, 'Right'), rng)]);
    scenario.add(20, (index) => {
      const offset = 0.125 + 0.125 * smoothT((index + 1) / 20);
      return [synthHand(POSE.pinch, place(-offset, 'Left'), rng), synthHand(POSE.pinch, place(offset, 'Right'), rng)];
    });
    scenario.add(12, () => [synthHand(POSE.pinch, place(-0.25, 'Left'), rng), synthHand(POSE.pinch, place(0.25, 'Right'), rng)]);
    const { outputs, tickOutputs, events } = replayWithTicks(new GestureController(), scenario.frames, TICKS);
    const activeFrom = outputs.findIndex((output) => output.pinchZoom.active);
    expect(activeFrom).toBe(3);
    // 推理帧的输出，以及缩放激活之后每一拍 tick 的输出
    for (const output of [...outputs.slice(activeFrom), ...tickOutputs.slice(activeFrom * TICKS)]) {
      expect(output.pinchZoom.active).toBe(true);
      expect(output.nav).toEqual({ active: false, dx: 0, dy: 0 });
    }
    expect(ofType(events, 'burst')).toHaveLength(0);
    const scale = outputs.at(-1)?.pinchZoom.scale ?? 0;
    expect(scale).toBeGreaterThan(1.8);
    expect(scale).toBeLessThan(2.2);
    console.log(`[tick] 推理之间 tick ${TICKS} 次：双手拉开后的 scale = ${scale.toFixed(3)}`);
  });

  it('tick 的输出：nav 模式沿用上一帧、增量恒为 0；手的指针与关键点不动，速度为 0', () => {
    const scenario = new Scenario(30, 215);
    const rng: Rng = mulberry32(215);
    scenario.add(12, () => [synthHand(POSE.open, at(0.5, { x: 0.4, noise: 0.004 }), rng)]);
    scenario.add(20, (index) => [synthHand(POSE.open, at(0.5, { x: 0.4 + 0.012 * (index + 1), noise: 0.004 }), rng)]);
    const { outputs, tickOutputs } = replayWithTicks(new GestureController(), scenario.frames, TICKS);
    expect(tickOutputs).toHaveLength(scenario.frames.length * TICKS);
    // 每个推理帧后面的那几个 tick
    outputs.forEach((output, index) => {
      for (const ticked of tickOutputs.slice(index * TICKS, (index + 1) * TICKS)) {
        expect(ticked.handCount, `第 ${index} 帧之后的 tick`).toBe(output.handCount);
        if (!output.nav.active) {
          // 还没稳定下来：tick 不会让它「变成激活」
          expect(ticked.nav).toEqual({ active: false, dx: 0, dy: 0 });
          continue;
        }
        expect(ticked.nav).toEqual({ active: true, dx: 0, dy: 0 });
        expect(ticked.pointer.x).toBe(output.pointer.x);
        expect(ticked.pointer.y).toBe(output.pointer.y);
        expect(ticked.pointer.active).toBe(true);
        expect(sole(ticked)?.x).toBe(sole(output)?.x);
        expect(sole(ticked)?.speed).toBe(0);
      }
    });
    // 稳定之后导航一直是激活的，而且增量只来自推理帧：加起来就是指针的总位移
    const active = outputs.filter((output) => output.nav.active);
    expect(active.length).toBeGreaterThan(20);
    const travelled = active.at(-1)!.pointer.x - active[0].pointer.x + active[0].nav.dx;
    expect(active.reduce((sum, output) => sum + output.nav.dx, 0)).toBeCloseTo(travelled, 9);
  });

  it('只有 tick 在推进时：手在 150 ~ 250ms 内离开，之后 nav 失活、不再有任何输出变化', () => {
    const scenario = new Scenario(30, 216);
    const rng: Rng = mulberry32(216);
    scenario.add(20, () => [synthHand(POSE.open, at(0.5, { x: 0.4, noise: 0.004 }), rng)]);
    const controller = new GestureController();
    const { outputs } = replaySequence(controller, scenario.frames);
    expect(outputs.at(-1)?.nav.active).toBe(true);
    const lastSeen = scenario.frames.at(-1)!.t;
    // 每 6ms 一次 tick（165fps 渲染）：150ms 时手还在、模式保持；200ms 时已离开
    let lostAt = Number.NaN;
    for (let elapsed = 6; elapsed <= 300; elapsed += 6) {
      const output = controller.tick(lastSeen + elapsed);
      expect(output.nav).toEqual({ active: output.handCount === 1, dx: 0, dy: 0 });
      if (output.handCount === 0 && Number.isNaN(lostAt)) lostAt = elapsed;
    }
    expect(lostAt).toBeGreaterThanOrEqual(150);
    expect(lostAt).toBeLessThanOrEqual(250);
    expect(controller.output.hands).toEqual([null, null]);
    expect(controller.output.pointer.x).toBe(outputs.at(-1)?.pointer.x);
  });
});

describe('契约细节', () => {
  it('输出坐标是镜像后的：指针与关键点的 x 都与屏幕一致', () => {
    const scenario = new Scenario(30, 40);
    scenario.hold(POSE.open, 8, at(0.5, { x: 0.25, noise: 0 }));
    const { outputs } = replaySequence(new GestureController(), scenario.frames);
    const frame = sole(outputs.at(-1)!);
    // placement.x 是镜像屏幕坐标；原始画面坐标是 1 - x
    expect(frame?.x).toBeCloseTo(0.25, 6);
    expect(frame?.landmarks).toHaveLength(21);
    // 拇指尖(4) 与食指尖(8) 的中点就是指针
    expect((frame!.landmarks[4].x + frame!.landmarks[8].x) / 2).toBeCloseTo(frame!.x, 6);
  });

  it('handednessConvention：默认 subject（原始 Right = 用户的右手）；viewer 会翻转', () => {
    const raw = synthHand(POSE.open, at(0.5, { handedness: 'Right', noise: 0 }), mulberry32(1));
    for (const [convention, expected] of [
      ['subject', 'Right'],
      ['viewer', 'Left'],
    ] as const) {
      const controller = new GestureController({ handednessConvention: convention });
      for (let i = 0; i < 5; i++) controller.update([raw], i * FRAME_MS);
      const slot = controller.output.hands[0] ? 0 : 1;
      expect(controller.output.hands[0]?.hand ?? controller.output.hands[1]?.hand, convention).toBe(expected);
      // [0] = 左手，[1] = 右手
      expect(slot, convention).toBe(expected === 'Left' ? 0 : 1);
    }
  });

  it('双手缩放的锚点在滤波收敛后才固定：第二只手入画、旧轨迹滑向新位置，不会造成虚假缩放', () => {
    const rng: Rng = mulberry32(53);
    const palmOf = (observation: ReturnType<typeof synthHand>) => {
      let x = 0;
      for (const index of [0, 5, 9, 13, 17]) x += (1 - observation.landmarks[index].x) / 5;
      return x;
    };
    const relax = synthHand(POSE.relaxed, at(0.5, { x: 0.3, noise: 0 }), rng);
    const probe = synthHand(POSE.open, at(0.5, { x: 0.5, noise: 0 }), rng);
    // 把新出现的右手沿 x 放到「掌心离旧掌心 0.13」的位置：在匹配半径内、又不到跳变阈值，
    // 旧轨迹会经 One Euro 平滑地滑过去（而不是吸附或新建轨迹）——这正是锚点漂移的触发条件
    const near = 0.5 + (palmOf(relax) + 0.13 - palmOf(probe));
    const far = near + 0.14;
    const scenario = new Scenario(30, 53);
    scenario.hold(POSE.relaxed, 12, at(0.5, { x: 0.3, noise: 0.003 }));
    scenario.add(45, () => [
      synthHand(POSE.open, at(0.5, { x: near, handedness: 'Right', noise: 0.003 }), rng),
      synthHand(POSE.open, at(0.5, { x: far, handedness: 'Left', noise: 0.003 }), rng),
    ]);
    const { outputs } = replaySequence(new GestureController(), scenario.frames);
    // 旧轨迹接住了新出现的右手（id 延续），另一只是新轨迹
    expect(sole(outputs[11])?.id).toBe(outputs[16].hands[1]?.id);
    const active = outputs.filter((output) => output.pinchZoom.active);
    expect(active.length).toBeGreaterThan(30);
    // 两只手入画后全程静止：scale 始终 ≈ 1。锚点若在激活瞬间采集，
    // 会把旧轨迹还没走完的那段位移当成缩放（实测 1.05 ~ 1.5）
    const worst = Math.max(...active.map((output) => Math.abs(output.pinchZoom.scale - 1)));
    expect(worst).toBeLessThan(0.01);
    console.log(`[zoom] 第二只手入画后静止：|scale - 1| 最大 ${worst.toFixed(4)}`);
  });

  it('追踪不依赖左右手标签：标签中途翻错也不会换 id', () => {
    const rng: Rng = mulberry32(44);
    const scenario = new Scenario(30, 41);
    // 只改上报的标签，手的几何完全不变（真实的标签翻转就是这样的）
    scenario.add(20, (index) => {
      const observation = synthHand(POSE.open, at(0.5, { handedness: 'Right', noise: 0.004 }), rng);
      return [{ ...observation, handedness: index < 10 ? ('Right' as const) : ('Left' as const) }];
    });
    const { outputs } = replaySequence(new GestureController(), scenario.frames);
    expect(new Set(outputs.filter((output) => output.handCount > 0).map((output) => sole(output)?.id)).size).toBe(1);
    // 标签按生命周期内的多数投票，要领先 10% 才翻转：20 帧里一半一半，保持最初的一方
    expect(sole(outputs.at(-1)!)?.hand).toBe('Right');
  });

  it('宽高比只影响两手距离：16:9 下两手从左右并排变成上下叠放，缩放比是物理比值', () => {
    const aspect = 16 / 9;
    const rng: Rng = mulberry32(45);
    const scenario = new Scenario(30, 42);
    const place = (x: number, y: number, handedness: 'Left' | 'Right'): HandPlacement => at(0.5, { x, y, handedness, aspect, noise: 0.003 });
    // 锚点：左右相距 0.3（画面宽度）
    scenario.add(12, () => [synthHand(POSE.pinch, place(0.35, 0.5, 'Left'), rng), synthHand(POSE.pinch, place(0.65, 0.5, 'Right'), rng)]);
    // 终点：上下相距 0.6（画面高度）= 0.6 / 1.778 ≈ 0.3375（画面宽度）→ 物理缩放 1.125
    scenario.add(20, (index) => {
      const t = index / 19;
      return [
        synthHand(POSE.pinch, place(0.35 + 0.15 * t, 0.5 - 0.3 * t, 'Left'), rng),
        synthHand(POSE.pinch, place(0.65 - 0.15 * t, 0.5 + 0.3 * t, 'Right'), rng),
      ];
    });
    scenario.add(12, () => [synthHand(POSE.pinch, place(0.5, 0.2, 'Left'), rng), synthHand(POSE.pinch, place(0.5, 0.8, 'Right'), rng)]);
    const corrected = replaySequence(new GestureController({ aspectRatio: aspect }), scenario.frames).outputs.at(-1)?.pinchZoom.scale ?? 0;
    const naive = replaySequence(new GestureController(), scenario.frames).outputs.at(-1)?.pinchZoom.scale ?? 0;
    expect(corrected).toBeCloseTo(1.125, 1);
    expect(naive).toBeCloseTo(2, 1);
    // 改宽高比不会打断正在追踪的手
    const controller = new GestureController();
    replaySequence(controller, scenario.frames.slice(0, 20));
    const idBefore = controller.output.hands[0]?.id;
    expect(controller.setAspectRatio(aspect)).toBe(true);
    controller.update(scenario.frames[20].observations, scenario.frames[20].t);
    expect(controller.output.handCount).toBe(2);
    expect(controller.output.hands[0]?.id).toBe(idBefore);
    console.log(`[aspect] 16:9 两手由并排变叠放：校正后 scale = ${corrected.toFixed(3)}，不校正 = ${naive.toFixed(3)}`);
  });

  it('宽高比不影响挥手阈值：16:9 画面里横向 / 纵向 1.0 的缓慢移动都不触发', () => {
    const aspect = 16 / 9;
    const rng: Rng = mulberry32(46);
    for (const axis of ['x', 'y'] as const) {
      const scenario = new Scenario(30, 43);
      scenario.add(10, () => [synthHand(POSE.open, at(0.5, { x: 0.3, y: 0.85, aspect, noise: 0.003 }), rng)]);
      scenario.add(24, (index) => [
        synthHand(POSE.open, at(0.5, { x: 0.3 + (axis === 'x' ? (index + 1) / 30 : 0), y: axis === 'y' ? 0.85 - (index + 1) / 30 : 0.85, aspect, noise: 0.003 }), rng),
      ]);
      const { outputs, events } = replaySequence(new GestureController({ aspectRatio: aspect }), scenario.frames);
      expect(ofType(events, 'burst')).toHaveLength(0);
      // 但缓慢移动确实在驱动导航
      expect(outputs.some((output) => output.nav.active)).toBe(true);
    }
  });

  it('reset()：如果之前有手，产出带 pinchEnd / handsChange 的空输出，阶段回到 off', () => {
    const scenario = new Scenario(30, 47);
    scenario.hold(POSE.prePinch, 8, at(0.5, noise(0.008)));
    scenario.transition(POSE.prePinch, POSE.pinch, 14, at(0.5, noise(0.008)));
    scenario.hold(POSE.pinch, 6, at(0.5, noise(0.008)));
    const controller = new GestureController();
    replaySequence(controller, scenario.frames);
    expect(controller.phase).toBe('tracking');
    expect(sole(controller.output)?.pinching).toBe(true);
    controller.reset();
    expect(controller.output.events.map((event) => event.type)).toEqual(['pinchEnd', 'handsChange']);
    expect(controller.output.handCount).toBe(0);
    expect(controller.output.morphTarget).toBeNull();
    expect(controller.output.nav).toEqual({ active: false, dx: 0, dy: 0 });
    expect(controller.phase).toBe('off');
    // 再次 reset：不会再发事件
    controller.reset();
    expect(controller.output.events).toHaveLength(0);
    // 时间戳倒退、非法观测都不会出错
    expect(controller.update([], 0).handCount).toBe(0);
    expect(controller.update([null as unknown as Parameters<typeof controller.update>[0][0]], 10).handCount).toBe(0);
    expect(controller.update([{ handedness: 'Left', handednessScore: 1, landmarks: [] }], 20).handCount).toBe(0);
  });

  it('主操作手：正在捏合的那只优先；否则唯一的那只；否则右手', () => {
    const rng: Rng = mulberry32(48);
    // 两只手：左手捏合、右手张开 → 指针跟随捏合的那只
    const scenario = new Scenario(30, 48);
    scenario.add(14, () => [
      synthHand(POSE.pinch, at(0.5, { x: 0.3, y: 0.6, handedness: 'Left', noise: 0.004 }), rng),
      synthHand(POSE.open, at(0.5, { x: 0.7, y: 0.4, handedness: 'Right', noise: 0.004 }), rng),
    ]);
    const last = replaySequence(new GestureController(), scenario.frames).outputs.at(-1)!;
    expect(last.pointer.active).toBe(true);
    expect(last.pointer.pinching).toBe(true);
    expect(last.pointer.x).toBeCloseTo(0.3, 1);
    expect(last.pointer.y).toBeCloseTo(0.6, 1);
    // 只有一只手：就是它
    const single = replaySequence(new GestureController(), new Scenario(30, 49).hold(POSE.fist, 8, at(0.5, { x: 0.8, noise: 0 })).frames).outputs.at(-1)!;
    expect(single.pointer.x).toBeCloseTo(0.8, 3);
    // 都不捏合：右手
    const both = new Scenario(30, 50);
    both.add(14, () => [
      synthHand(POSE.fist, at(0.5, { x: 0.3, y: 0.6, handedness: 'Left', noise: 0.004 }), rng),
      synthHand(POSE.fist, at(0.5, { x: 0.7, y: 0.4, handedness: 'Right', noise: 0.004 }), rng),
    ]);
    const right = replaySequence(new GestureController(), both.frames).outputs.at(-1)!;
    expect(right.pointer.pinching).toBe(false);
    expect(right.pointer.x).toBeCloseTo(0.7, 1);
    // 没有手：指针 inactive，位置保留
    expect(replaySequence(new GestureController(), []).outputs).toHaveLength(0);
  });

  it('同一条手短暂丢失又回来（2 帧）：id 不变，捏合保持，不多发任何事件', () => {
    const scenario = new Scenario(30, 51);
    scenario.hold(POSE.prePinch, 8, at(0.5, noise(0.008)));
    scenario.transition(POSE.prePinch, POSE.pinch, 14, at(0.5, noise(0.008)));
    scenario.hold(POSE.pinch, 6, at(0.5, noise(0.008)));
    scenario.none(2);
    scenario.hold(POSE.pinch, 10, at(0.5, noise(0.008)));
    const { outputs, events } = replaySequence(new GestureController(), scenario.frames);
    expect(new Set(outputs.filter((output) => output.handCount > 0).map((output) => sole(output)?.id)).size).toBe(1);
    const lostFrom = 28;
    // 丢失之前已经在捏合
    expect(sole(outputs[lostFrom - 1])?.pinching).toBe(true);
    // 丢失的两帧：手保持原位，捏合状态不变
    expect(outputs[lostFrom].handCount).toBe(1);
    expect(sole(outputs[lostFrom])?.pinching).toBe(true);
    expect(outputs[lostFrom + 1].handCount).toBe(1);
    expect(sole(outputs[lostFrom + 1])?.pinching).toBe(true);
    expect(sole(outputs[lostFrom + 2])?.pinching).toBe(true);
    expect(sole(outputs.at(-1)!)?.pinching).toBe(true);
    expect(ofType(events, 'pinchEnd')).toHaveLength(0);
    expect(ofType(events, 'pinchStart')).toHaveLength(1);
    expect(ofType(events, 'handsChange')).toHaveLength(1);
  });

  it('检测掉一帧不会让导航停顿（稳定是粘性的）', () => {
    const scenario = new Scenario(30, 52);
    const rng: Rng = mulberry32(52);
    scenario.add(12, (index) => [synthHand(POSE.open, at(0.5, { x: 0.4 + index * 0.004, noise: 0.003 }), rng)]);
    scenario.none(1);
    scenario.add(6, (index) => [synthHand(POSE.open, at(0.5, { x: 0.4 + (12 + index) * 0.004, noise: 0.003 }), rng)]);
    const { outputs } = replaySequence(new GestureController(), scenario.frames);
    expect(outputs[11].nav.active).toBe(true);
    expect(outputs[12].nav).toEqual({ active: false, dx: 0, dy: 0 }); // 丢失的那一帧
    expect(outputs[13].nav.active).toBe(true); // 回来的那一帧立即恢复
    // 位移没有丢：回来那一帧的增量覆盖了两帧的位移
    expect(outputs[13].nav.dx).toBeGreaterThan(outputs[11].nav.dx * 1.5);
  });
});

describe('照片抓取优先于场景旋转', () => {
  it('单手捏合并移动：指针跟着走，但不产生导航；松开后同一只手移动才旋转场景', () => {
    const scenario = new Scenario(30, 215);
    const rng: Rng = mulberry32(215);
    // 稳定 12 帧 → 捏合并向右移动 20 帧 → 松开（3 帧过渡）→ 张开继续向右移动 16 帧
    scenario.add(12, () => [synthHand(POSE.open, at(0.3, { noise: 0.004 }), rng)]);
    scenario.add(20, (index) => [synthHand(POSE.pinch, at(0.3 + index * 0.01, { noise: 0.004 }), rng)]);
    scenario.add(4, (index) => [synthHand(POSE.prePinch, at(0.5 + index * 0.01, { noise: 0.004 }), rng)]);
    scenario.add(16, (index) => [synthHand(POSE.open, at(0.54 + index * 0.01, { noise: 0.004 }), rng)]);
    const { outputs, events } = replaySequence(new GestureController(), scenario.frames);
    const pinching = outputs.map((output, index) => (sole(output)?.pinching ? index : -1)).filter((index) => index >= 0);
    expect(pinching.length).toBeGreaterThan(10);
    for (const index of pinching) {
      expect(outputs[index].nav, `第 ${index} 帧`).toEqual({ active: false, dx: 0, dy: 0 });
      expect(outputs[index].pointer.pinching, `第 ${index} 帧`).toBe(true);
    }
    // 捏合期间指针确实在移动（否则上面的断言说明不了问题）
    const moved = (sole(outputs[pinching.at(-1)!])?.x ?? 0) - (sole(outputs[pinching[0]])?.x ?? 0);
    expect(moved).toBeGreaterThan(0.1);
    // 松开之后：导航恢复，位移累计明显
    const after = outputs.slice(pinching.at(-1)! + 6);
    expect(after.some((output) => output.nav.active)).toBe(true);
    const total = after.reduce((sum, output) => sum + Math.abs(output.nav.dx), 0);
    expect(total).toBeGreaterThan(0.05);
    // 速度远低于挥手阈值：整段没有爆发
    expect(ofType(events, 'burst')).toHaveLength(0);
  });
});
