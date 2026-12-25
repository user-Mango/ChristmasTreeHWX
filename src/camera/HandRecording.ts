/**
 * 手部观测的录制格式：联调页「录制 / 回放」与测试 fixture 共用同一份 JSON 结构，
 * 所以真实摄像头录下来的片段可以直接丢进 vitest 做回归测试（tests/gesture/replay.test.ts）。
 *
 * 只存原始的 HandObservation（未镜像的画面坐标），不存图像。坐标保留 6 位小数，
 * 对归一化坐标（约 0.4 像素）和米制坐标（约 1 微米）都足够。
 */
import type { HandObservation, Landmark } from '../gesture/types';

export interface RecordedFrame {
  /** 推理时间戳（毫秒，performance.now() 时钟） */
  t: number;
  /** 这一帧推理出的手（0 ~ 2 只） */
  observations: HandObservation[];
}

export interface HandRecording {
  version: 1;
  /** 来源说明，例如 'camera' 或 'synthetic:script' */
  source: string;
  /** ISO 时间 */
  createdAt?: string;
  /** 录制时画面的宽 / 高。回放时控制器需要同样的宽高比 */
  aspect?: number;
  /** 平均推理帧率（仅供参考） */
  fps?: number;
  frames: RecordedFrame[];
}

export const RECORDING_VERSION = 1 as const;

const PRECISION = 6;

const round = (value: number): number => Math.round(value * 10 ** PRECISION) / 10 ** PRECISION;

function roundPoints(points: Landmark[] | undefined): Landmark[] | undefined {
  return points?.map((point) => ({ x: round(point.x), y: round(point.y), z: round(point.z) }));
}

/** 把一帧观测保留到 6 位小数（不修改原对象） */
export function roundObservation(observation: HandObservation): HandObservation {
  return {
    handedness: observation.handedness,
    handednessScore: round(observation.handednessScore),
    landmarks: roundPoints(observation.landmarks) ?? [],
    worldLandmarks: roundPoints(observation.worldLandmarks),
  };
}

export function createRecording(meta: Pick<HandRecording, 'source'> & Partial<HandRecording> = { source: 'camera' }): HandRecording {
  return {
    version: RECORDING_VERSION,
    createdAt: new Date().toISOString(),
    ...meta,
    frames: [],
  };
}

/** 追加一帧 */
export function appendFrame(recording: HandRecording, t: number, observations: HandObservation[]): void {
  recording.frames.push({ t: round(t), observations: observations.map(roundObservation) });
}

/** 平均帧率（按首尾时间戳估算）；帧数不足时为 0 */
export function recordingFps(recording: HandRecording): number {
  const { frames } = recording;
  if (frames.length < 2) return 0;
  const duration = frames[frames.length - 1].t - frames[0].t;
  return duration > 0 ? ((frames.length - 1) * 1000) / duration : 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * 校验并解析一段录制 JSON。结构不对时抛出带说明的 Error（而不是带着坏数据静默跑下去）。
 */
export function parseRecording(value: unknown): HandRecording {
  if (!isRecord(value)) throw new Error('录制文件不是一个 JSON 对象');
  if (value.version !== RECORDING_VERSION) throw new Error(`不支持的录制版本：${String(value.version)}`);
  if (!Array.isArray(value.frames)) throw new Error('录制文件缺少 frames 数组');
  const frames: RecordedFrame[] = value.frames.map((raw, index) => {
    if (!isRecord(raw) || !Array.isArray(raw.observations) || typeof raw.t !== 'number' || !Number.isFinite(raw.t)) {
      throw new Error(`第 ${index} 帧格式不对`);
    }
    const observations = raw.observations.map((entry): HandObservation => {
      if (!isRecord(entry) || !Array.isArray(entry.landmarks) || entry.landmarks.length !== 21) {
        throw new Error(`第 ${index} 帧里有不完整的手部关键点`);
      }
      const points = (entry.landmarks as unknown[]).map((point) => {
        if (!isRecord(point) || ![point.x, point.y, point.z].every((n) => typeof n === 'number' && Number.isFinite(n))) {
          throw new Error(`第 ${index} 帧里有非法的关键点坐标`);
        }
        return { x: point.x as number, y: point.y as number, z: point.z as number };
      });
      const observation: HandObservation = {
        handedness: entry.handedness === 'Left' ? 'Left' : 'Right',
        handednessScore: typeof entry.handednessScore === 'number' ? entry.handednessScore : 0,
        landmarks: points,
      };
      // 三维关键点缺失时退回归一化坐标，但「有、却不完整」不能悄悄忽略：那是损坏的文件
      if (entry.worldLandmarks != null) {
        if (!Array.isArray(entry.worldLandmarks) || entry.worldLandmarks.length !== 21) {
          throw new Error(`第 ${index} 帧里的三维关键点不完整`);
        }
        observation.worldLandmarks = entry.worldLandmarks.map((point) => {
          if (!isRecord(point) || ![point.x, point.y, point.z].every((n) => typeof n === 'number' && Number.isFinite(n))) {
            throw new Error(`第 ${index} 帧里有非法的三维关键点`);
          }
          return { x: point.x as number, y: point.y as number, z: point.z as number };
        });
      }
      return observation;
    });
    return { t: raw.t, observations };
  });
  const recording: HandRecording = {
    version: RECORDING_VERSION,
    source: typeof value.source === 'string' ? value.source : 'unknown',
    frames,
  };
  if (typeof value.createdAt === 'string') recording.createdAt = value.createdAt;
  if (typeof value.aspect === 'number' && value.aspect > 0) recording.aspect = value.aspect;
  if (typeof value.fps === 'number') recording.fps = value.fps;
  return recording;
}
