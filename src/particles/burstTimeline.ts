/**
 * 能量爆发的时间线——粒子树、能量核心、地面冲击波、照片飞散、镜头震动全部共用，
 * 保证各个系统在同一时刻做同一阶段的事情。
 *
 *   charge    聚能：粒子被吸入树心，能量核心膨胀变亮
 *   hold      蓄势：核心亮度到顶
 *   flight    扩散：粒子高速飞出，之后在空间中漂浮、旋转
 *   regather  重聚：粒子平滑回到当前目标形态（树或星河）
 */
export const BURST_TIMELINE = {
  charge: 0.55,
  hold: 0.12,
  flight: 2.6,
  regather: 1.4,
} as const;

export const BURST_TOTAL = BURST_TIMELINE.charge + BURST_TIMELINE.hold + BURST_TIMELINE.flight + BURST_TIMELINE.regather;

export type BurstPhase = 'idle' | 'charge' | 'hold' | 'flight' | 'regather';

/** 距爆发开始 t 秒时所处的阶段（t < 0 或超过总时长 → idle） */
export function burstPhase(t: number): BurstPhase {
  if (!(t >= 0) || t >= BURST_TOTAL) return 'idle';
  if (t < BURST_TIMELINE.charge) return 'charge';
  if (t < BURST_TIMELINE.charge + BURST_TIMELINE.hold) return 'hold';
  if (t < BURST_TIMELINE.charge + BURST_TIMELINE.hold + BURST_TIMELINE.flight) return 'flight';
  return 'regather';
}

/** 阶段内的归一化进度 0..1 */
export function burstLocal(t: number): number {
  const { charge, hold, flight, regather } = BURST_TIMELINE;
  if (!(t >= 0) || t >= BURST_TOTAL) return 1;
  // 浮点误差可能让结果略微越界，统一钳制
  if (t < charge) return clamp01(t / charge);
  if (t < charge + hold) return clamp01((t - charge) / hold);
  if (t < charge + hold + flight) return clamp01((t - charge - hold) / flight);
  return clamp01((t - charge - hold - flight) / regather);
}

const clamp01 = (value: number): number => (value < 0 ? 0 : value > 1 ? 1 : value);

/** 供 GLSL 使用的同一套常量与阶段函数 */
export const BURST_GLSL = /* glsl */ `
  const float BURST_CHARGE = ${BURST_TIMELINE.charge.toFixed(3)};
  const float BURST_HOLD = ${BURST_TIMELINE.hold.toFixed(3)};
  const float BURST_FLIGHT = ${BURST_TIMELINE.flight.toFixed(3)};
  const float BURST_REGATHER = ${BURST_TIMELINE.regather.toFixed(3)};
  const float BURST_TOTAL = BURST_CHARGE + BURST_HOLD + BURST_FLIGHT + BURST_REGATHER;
  const float BURST_LIFTOFF = BURST_CHARGE + BURST_HOLD;
  const float BURST_RECALL = BURST_LIFTOFF + BURST_FLIGHT;

  // t < 0 表示没有爆发
  float burstCharge(float t) { return t < 0.0 ? 0.0 : clamp(t / BURST_CHARGE, 0.0, 1.0); }
  float burstFlight(float t) { return t < BURST_LIFTOFF ? 0.0 : clamp((t - BURST_LIFTOFF) / BURST_FLIGHT, 0.0, 1.0); }
  float burstRecall(float t) { return t < BURST_RECALL ? 0.0 : clamp((t - BURST_RECALL) / BURST_REGATHER, 0.0, 1.0); }
  // 爆发开始瞬间的闪光强度（0..1，在 hold 结束时最大，随后快速衰减）
  float burstFlash(float t) {
    if (t < BURST_CHARGE) return 0.0;
    return exp(-(t - BURST_CHARGE) * 9.0);
  }
`;
