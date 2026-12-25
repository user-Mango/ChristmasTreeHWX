/**
 * MediaPipe 结果 → 契约里的 HandObservation。
 *
 * 主线程推理（HandTracker）与后台线程推理（handWorker）都要用同一份映射，
 * 所以单独放在这里：两边的输出必须逐字节一致，否则切换后端会改变手势行为。
 */
import type { HandObservation, Landmark } from '../gesture/types';

/** 只保留 x / y / z（契约里的 Landmark），不把 visibility / presence 等字段带进录制与回放 */
export function toLandmark(point: { x: number; y: number; z: number }): Landmark {
  return { x: point.x, y: point.y, z: point.z };
}

/** MediaPipe 一帧结果里我们关心的部分（两个后端传进来的都是这个形状） */
export interface RawHandResult {
  landmarks?: Array<Array<{ x: number; y: number; z: number }>>;
  worldLandmarks?: Array<Array<{ x: number; y: number; z: number }> | undefined>;
  handedness?: Array<Array<{ categoryName?: string; score?: number }> | undefined>;
}

/** 把一帧原始结果映射成最多 numHands 只手的观测 */
export function toObservations(result: RawHandResult | null | undefined, numHands: number): HandObservation[] {
  const hands = result?.landmarks;
  const handedness = result?.handedness;
  const count = Math.min(hands?.length ?? 0, handedness?.length ?? 0, numHands);
  const observations: HandObservation[] = [];
  for (let i = 0; i < count; i++) {
    const points = hands?.[i];
    const category = handedness?.[i]?.[0];
    if (!points || points.length !== 21) continue;
    const observation: HandObservation = {
      // 标签只有 Left / Right 两种；万一出现空标签按 Right 处理（追踪逻辑不依赖它）
      handedness: category?.categoryName === 'Left' ? 'Left' : 'Right',
      handednessScore: category?.score ?? 0,
      landmarks: points.map(toLandmark),
    };
    const world = result?.worldLandmarks?.[i];
    if (world?.length === 21) observation.worldLandmarks = world.map(toLandmark);
    observations.push(observation);
  }
  return observations;
}
