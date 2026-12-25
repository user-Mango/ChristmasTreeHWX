import { describe, expect, it } from 'vitest';
import { BURST_GLSL, BURST_TIMELINE, BURST_TOTAL, burstLocal, burstPhase } from '../../src/particles/burstTimeline';

describe('burstTimeline · 能量爆发时间线', () => {
  it('四个阶段依次推进', () => {
    const { charge, hold, flight, regather } = BURST_TIMELINE;
    expect(burstPhase(-1)).toBe('idle');
    expect(burstPhase(0)).toBe('charge');
    expect(burstPhase(charge - 0.001)).toBe('charge');
    expect(burstPhase(charge)).toBe('hold');
    expect(burstPhase(charge + hold - 0.001)).toBe('hold');
    expect(burstPhase(charge + hold)).toBe('flight');
    expect(burstPhase(charge + hold + flight - 0.001)).toBe('flight');
    expect(burstPhase(charge + hold + flight)).toBe('regather');
    expect(burstPhase(BURST_TOTAL - 0.001)).toBe('regather');
    expect(burstPhase(BURST_TOTAL)).toBe('idle');
    expect(burstPhase(99)).toBe('idle');
  });

  it('每个阶段内的进度从 0 单调增长到 1', () => {
    const { charge, hold, flight, regather } = BURST_TIMELINE;
    const starts = [0, charge, charge + hold, charge + hold + flight];
    const ends = [charge, charge + hold, charge + hold + flight, BURST_TOTAL];
    for (let phase = 0; phase < starts.length; phase++) {
      let previous = -1;
      for (let i = 0; i <= 50; i++) {
        // 取到阶段末尾时留一点余量，避免落到下一阶段的开头
        const t = Math.min(starts[phase] + ((ends[phase] - starts[phase]) * i) / 50, ends[phase] - 1e-9);
        const local = burstLocal(t);
        expect(local).toBeGreaterThanOrEqual(0);
        expect(local).toBeLessThanOrEqual(1);
        expect(local).toBeGreaterThanOrEqual(previous - 1e-9);
        previous = local;
      }
    }
    expect(burstLocal(-1)).toBe(1);
    expect(burstLocal(BURST_TOTAL + 1)).toBe(1);
  });

  it('总时长等于各阶段之和', () => {
    const { charge, hold, flight, regather } = BURST_TIMELINE;
    expect(BURST_TOTAL).toBeCloseTo(charge + hold + flight + regather, 9);
  });

  it('GLSL 常量与 TypeScript 保持一致', () => {
    for (const value of Object.values(BURST_TIMELINE)) {
      expect(BURST_GLSL).toContain(value.toFixed(3));
    }
    expect(BURST_GLSL).toContain('float burstCharge(float t)');
    expect(BURST_GLSL).toContain('float burstFlash(float t)');
  });
});
