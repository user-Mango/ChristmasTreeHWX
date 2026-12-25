/**
 * One Euro Filter 的定量验收（任务书第 3 项）：
 *  - 对 σ = 0.004 的抖动，滤波后方差下降 ≥ 60%；
 *  - 对 0.3 的阶跃，达到 90% 的时间 < 100ms。
 * 参数取 GestureController 的默认值，保证测的就是线上用的那一组。
 */
import { describe, expect, it } from 'vitest';
import { gaussian, mulberry32 } from '../../src/core/math';
import { OneEuroFilter, OneEuroFilter2D, type OneEuroConfig } from '../../src/gesture/OneEuroFilter';
import { DEFAULT_GESTURE_OPTIONS } from '../../src/gesture/GestureController';

const CONFIG = DEFAULT_GESTURE_OPTIONS.filter;
const FRAME = 1000 / 30;

const mean = (values: number[]): number => values.reduce((sum, value) => sum + value, 0) / values.length;
const variance = (values: number[]): number => {
  const m = mean(values);
  return values.reduce((sum, value) => sum + (value - m) ** 2, 0) / values.length;
};

/** 静止在 0.5、叠加白噪声：返回（原始方差, 滤波后方差） */
function jitter(config: OneEuroConfig, sigma: number, hz: number, samples = 3000): { raw: number; filtered: number } {
  const rng = mulberry32(7);
  const filter = new OneEuroFilter(config);
  const raw: number[] = [];
  const filtered: number[] = [];
  const interval = 1000 / hz;
  for (let i = 0; i < samples; i++) {
    const x = 0.5 + gaussian(rng) * sigma;
    const y = filter.filter(x, i * interval);
    // 丢掉前 1/5 的收敛段
    if (i >= samples / 5) {
      raw.push(x - 0.5);
      filtered.push(y - 0.5);
    }
  }
  return { raw: variance(raw), filtered: variance(filtered) };
}

/** 从 0.4 阶跃到 0.7，返回输出达到各比例所用的时间（毫秒） */
function stepResponse(config: OneEuroConfig, hz: number, size = 0.3): { t50: number; t90: number; t99: number; overshoot: number } {
  const filter = new OneEuroFilter(config);
  const interval = 1000 / hz;
  let time = 0;
  for (let i = 0; i < hz * 2; i++, time += interval) filter.filter(0.4, time);
  const start = time;
  const result = { t50: -1, t90: -1, t99: -1, overshoot: 0 };
  for (let i = 0; i < hz * 2; i++, time += interval) {
    const value = filter.filter(0.4 + size, time);
    const ratio = (value - 0.4) / size;
    result.overshoot = Math.max(result.overshoot, value - (0.4 + size));
    if (result.t50 < 0 && ratio >= 0.5) result.t50 = time - start;
    if (result.t90 < 0 && ratio >= 0.9) result.t90 = time - start;
    if (result.t99 < 0 && ratio >= 0.99) result.t99 = time - start;
  }
  return result;
}

/** 以速度 v 匀速移动 2 秒：返回稳态滞后 */
function rampLag(config: OneEuroConfig, v: number, hz: number): number {
  const filter = new OneEuroFilter(config);
  const interval = 1000 / hz;
  const lags: number[] = [];
  for (let i = 0; i < hz * 2; i++) {
    const t = i * interval;
    const x = 0.2 + (v * t) / 1000;
    const y = filter.filter(x, t);
    if (t >= 1000) lags.push(x - y);
  }
  return mean(lags);
}

describe('OneEuroFilter', () => {
  it('σ = 0.004 的抖动：滤波后方差下降 ≥ 60%', () => {
    const { raw, filtered } = jitter(CONFIG, 0.004, 30);
    const reduction = 1 - filtered / raw;
    console.log(`[one-euro] 30Hz 静止抖动 σ=0.004：原始方差 ${raw.toExponential(3)} → 滤波后 ${filtered.toExponential(3)}，下降 ${(reduction * 100).toFixed(1)}%`);
    expect(reduction).toBeGreaterThanOrEqual(0.6);
  });

  it('0.3 的阶跃：达到 90% 的时间 < 100ms', () => {
    const { t50, t90, t99, overshoot } = stepResponse(CONFIG, 30);
    console.log(`[one-euro] 30Hz 阶跃 0.3：t50 = ${t50.toFixed(0)}ms，t90 = ${t90.toFixed(0)}ms，t99 = ${t99.toFixed(0)}ms，过冲 ${overshoot.toExponential(2)}`);
    expect(t90).toBeGreaterThan(0);
    expect(t90).toBeLessThan(100);
    // 一阶滤波不应该过冲
    expect(overshoot).toBeLessThan(0.005);
  });

  it('不同采样率下都成立（60Hz / 15Hz）', () => {
    const limit: Record<number, number> = { 60: 100, 15: 140 };
    for (const hz of [60, 15]) {
      const { raw, filtered } = jitter(CONFIG, 0.004, hz);
      const { t90 } = stepResponse(CONFIG, hz);
      const reduction = 1 - filtered / raw;
      console.log(`[one-euro] ${hz}Hz：方差下降 ${(reduction * 100).toFixed(1)}%，t90 = ${t90.toFixed(0)}ms`);
      expect(reduction).toBeGreaterThanOrEqual(0.6);
      expect(t90).toBeLessThanOrEqual(limit[hz]);
    }
  });

  it('匀速移动时滞后很小：缓慢旋转视角（0.5 / 1.0 / 秒）< 0.06，快速挥手（2.2 / 秒）< 0.08', () => {
    const lag05 = rampLag(CONFIG, 0.5, 30);
    const lag10 = rampLag(CONFIG, 1.0, 30);
    const lag22 = rampLag(CONFIG, 2.2, 30);
    console.log(`[one-euro] 匀速滞后：0.5/s → ${lag05.toFixed(4)}，1.0/s → ${lag10.toFixed(4)}，2.2/s → ${lag22.toFixed(4)}`);
    expect(lag05).toBeLessThan(0.06);
    expect(lag10).toBeLessThan(0.06);
    expect(lag22).toBeLessThan(0.08);
  });

  it('参数方向正确：minCutoff 越小越稳但越慢；beta 越大跟得越紧', () => {
    const steady = jitter({ minCutoff: 0.5, beta: 0 }, 0.004, 30).filtered;
    const loose = jitter({ minCutoff: 4, beta: 0 }, 0.004, 30).filtered;
    expect(steady).toBeLessThan(loose);
    expect(stepResponse({ minCutoff: 0.5, beta: 0 }, 30).t90).toBeGreaterThan(stepResponse({ minCutoff: 4, beta: 0 }, 30).t90);

    const smallBeta = { minCutoff: 1, beta: 0.035, dCutoff: 3 };
    const largeBeta = { minCutoff: 1, beta: 6, dCutoff: 3 };
    // beta 大 → 速度一上来就放宽截止频率 → 阶跃更快，代价是噪声更容易透过来
    expect(stepResponse(largeBeta, 30).t90).toBeLessThan(stepResponse(smallBeta, 30).t90);
    expect(jitter(largeBeta, 0.004, 30).filtered).toBeGreaterThan(jitter(smallBeta, 0.004, 30).filtered);
  });

  it('为什么默认值不是任务书给的起点：beta = 0.035 抖动也小，但阶跃要 100ms 以上', () => {
    const startingPoint = { minCutoff: 1.3, beta: 0.035, dCutoff: 1 };
    const { raw, filtered } = jitter(startingPoint, 0.004, 30);
    const { t90, t99 } = stepResponse(startingPoint, 30);
    console.log(
      `[one-euro] 参照（minCutoff 1.3 / beta 0.035）：方差下降 ${((1 - filtered / raw) * 100).toFixed(1)}%，t90 = ${t90.toFixed(0)}ms，t99 = ${t99.toFixed(0)}ms`,
    );
    expect(1 - filtered / raw).toBeGreaterThanOrEqual(0.6);
    expect(t90).toBeGreaterThanOrEqual(100);
  });

  it('噪声阈值：静止时不会被噪声抬高截止频率（比不设阈值更稳）', () => {
    const withThreshold = jitter({ minCutoff: 1, beta: 3, dCutoff: 3, noiseThreshold: 0.15 }, 0.004, 30);
    const without = jitter({ minCutoff: 1, beta: 3, dCutoff: 3, noiseThreshold: 0 }, 0.004, 30);
    expect(withThreshold.filtered).toBeLessThan(without.filtered);
  });

  it('边界：重复时间戳不推进、NaN 被忽略、长时间中断后重新初始化', () => {
    const filter = new OneEuroFilter(CONFIG);
    expect(filter.filter(0.2, 1000)).toBe(0.2);
    expect(filter.filter(0.5, 1000)).toBe(0.2); // 同一时间戳
    expect(filter.filter(0.5, 900)).toBe(0.2); // 时间倒退
    expect(filter.filter(Number.NaN, 1100)).toBe(0.2); // 非法样本
    const moved = filter.filter(0.9, 1200);
    expect(moved).toBeGreaterThan(0.2);
    expect(moved).toBeLessThan(0.9);
    // 中断 1 秒后再出现：不追旧值，直接落在新位置
    expect(filter.filter(0.3, 2200)).toBe(0.3);
    filter.reset();
    expect(filter.ready).toBe(false);
    expect(filter.filter(0.7, 2300)).toBe(0.7);
  });

  it('二维滤波：两轴独立，结果与逐轴一维一致', () => {
    const rng = mulberry32(3);
    const two = new OneEuroFilter2D(CONFIG);
    const oneX = new OneEuroFilter(CONFIG);
    const oneY = new OneEuroFilter(CONFIG);
    for (let i = 0; i < 200; i++) {
      const t = i * FRAME;
      const x = gaussian(rng);
      const y = gaussian(rng);
      const result = two.filter(x, y, t);
      expect(result.x).toBeCloseTo(oneX.filter(x, t), 12);
      expect(result.y).toBeCloseTo(oneY.filter(y, t), 12);
    }
    two.reset();
    expect(two.ready).toBe(false);
  });
});
