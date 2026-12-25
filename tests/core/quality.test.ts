import { describe, expect, it } from 'vitest';
import { QUALITY_PRESETS, nextTier } from '../../src/core/quality';
import { PerformanceMonitor } from '../../src/runtime/PerformanceMonitor';

describe('quality · 画质预设', () => {
  it('三档粒子数落在目标范围内：高 30k–60k、中 15k–30k、低更低', () => {
    const { high, medium, low } = QUALITY_PRESETS;
    expect(high.treeParticles).toBeGreaterThanOrEqual(30000);
    expect(high.treeParticles).toBeLessThanOrEqual(60000);
    expect(medium.treeParticles).toBeGreaterThanOrEqual(15000);
    expect(medium.treeParticles).toBeLessThanOrEqual(30000);
    expect(low.treeParticles).toBeLessThan(medium.treeParticles);
    expect(low.tier).toBe('low');
  });

  it('其余数量随档位一起变化，且每项都是正数', () => {
    for (const preset of Object.values(QUALITY_PRESETS)) {
      for (const value of Object.values(preset)) {
        if (typeof value === 'number') expect(value).toBeGreaterThan(0);
      }
    }
    expect(QUALITY_PRESETS.high.stars).toBeGreaterThan(QUALITY_PRESETS.low.stars);
    expect(QUALITY_PRESETS.high.auroraLayers).toBeGreaterThan(QUALITY_PRESETS.low.auroraLayers);
  });

  it('档位升降不会越界', () => {
    expect(nextTier('low', -1)).toBe('low');
    expect(nextTier('low', 1)).toBe('medium');
    expect(nextTier('medium', 1)).toBe('high');
    expect(nextTier('high', 1)).toBe('high');
    expect(nextTier('high', -1)).toBe('medium');
  });
});

describe('PerformanceMonitor · 自适应画质', () => {
  /** 以固定帧率喂入若干秒 */
  const feed = (monitor: PerformanceMonitor, fps: number, seconds: number): void => {
    const frames = Math.round(fps * seconds);
    for (let i = 0; i < frames; i++) monitor.sample(1 / fps);
  };

  it('帧率足够时保持档位不变', () => {
    const monitor = new PerformanceMonitor(QUALITY_PRESETS.high);
    const changes: string[] = [];
    monitor.onTierChange = (tier) => changes.push(tier);
    feed(monitor, 60, 15);
    expect(monitor.tier).toBe('high');
    expect(changes).toEqual([]);
  });

  it('持续低帧率时降一档，并且只降一次', () => {
    const monitor = new PerformanceMonitor(QUALITY_PRESETS.high);
    const changes: string[] = [];
    monitor.onTierChange = (tier) => changes.push(tier);
    feed(monitor, 20, 9);
    expect(monitor.tier).toBe('medium');
    expect(changes).toEqual(['medium']);
  });

  it('帧率恢复后允许升回一档，且不留下封顶', () => {
    const monitor = new PerformanceMonitor(QUALITY_PRESETS.high);
    feed(monitor, 20, 9);
    expect(monitor.tier).toBe('medium');
    feed(monitor, 60, 30);
    expect(monitor.tier).toBe('high');
    expect(monitor.capped).toBeNull();
  });

  it('升档后很快又掉帧：封顶该档位，之后不再升回', () => {
    const monitor = new PerformanceMonitor(QUALITY_PRESETS.high);
    feed(monitor, 20, 9);
    expect(monitor.tier).toBe('medium');
    // 升档发生在约 19.5 秒处；紧接着（20 秒窗口内）再次掉帧
    feed(monitor, 60, 12);
    expect(monitor.tier).toBe('high');
    feed(monitor, 20, 9);
    expect(monitor.tier).toBe('medium');
    expect(monitor.capped).toBe('high');
    feed(monitor, 60, 40);
    expect(monitor.tier).toBe('medium');
  });

  it('手动模式不自动降档', () => {
    const monitor = new PerformanceMonitor(QUALITY_PRESETS.high);
    monitor.setPreset(QUALITY_PRESETS.high, false);
    feed(monitor, 15, 20);
    expect(monitor.tier).toBe('high');
  });

  it('未触及阈值时帧率读数跟随输入', () => {
    const monitor = new PerformanceMonitor(QUALITY_PRESETS.medium);
    feed(monitor, 30, 10);
    expect(monitor.fps).toBeGreaterThan(24);
    expect(monitor.fps).toBeLessThan(36);
  });

  it('摄像头开着主动限帧（有手时 35 帧/秒）不会被当成「带不动」而降档', () => {
    // 限帧是故意的：判定阈值跟着上限走，否则一开摄像头画质就被降到低档
    const monitor = new PerformanceMonitor(QUALITY_PRESETS.high);
    const changes: string[] = [];
    monitor.onTierChange = (tier) => changes.push(tier);
    const frames = 33 * 20;
    for (let i = 0; i < frames; i++) monitor.sample(1 / 33, 35);
    expect(monitor.tier).toBe('high');
    expect(changes).toEqual([]);
    expect(monitor.lowFps).toBeLessThan(30);
  });

  it('限帧期间真的掉到上限之下（例如机器带不动）仍然降档', () => {
    const monitor = new PerformanceMonitor(QUALITY_PRESETS.high);
    const changes: string[] = [];
    monitor.onTierChange = (tier) => changes.push(tier);
    const frames = 20 * 9;
    for (let i = 0; i < frames; i++) monitor.sample(1 / 20, 35);
    expect(monitor.tier).toBe('medium');
    expect(changes).toEqual(['medium']);
  });

  it('限帧上限低于升档线时不会反复升档', () => {
    const monitor = new PerformanceMonitor(QUALITY_PRESETS.medium);
    const frames = 40 * 20;
    for (let i = 0; i < frames; i++) monitor.sample(1 / 33, 35);
    expect(monitor.tier).toBe('medium');
  });
});
