/**
 * 主线程 ↔ 识别 Worker 的消息契约。
 *
 * 主线程负责取帧（createImageBitmap）并把位图**转移**（transfer，零拷贝）给 Worker；
 * Worker 负责全部推理，只把 21 个关键点回传。这样单次推理的十几到几十毫秒不再占住主线程，
 * 渲染循环不会被推理卡住——这是「摄像头一开就掉帧」的根因。
 */
import type { HandObservation } from '../gesture/types';
import type { Delegate } from './HandTracker';

export interface WorkerInitRequest {
  type: 'init';
  wasmBaseUrl: string;
  modelUrl: string;
  delegate: Delegate;
  /** GPU 创建失败时是否自动回退 CPU */
  autoFallback: boolean;
  numHands: number;
  minHandDetectionConfidence: number;
  minHandPresenceConfidence: number;
  minTrackingConfidence: number;
  createTimeoutMs: number;
}

export interface WorkerFrameRequest {
  type: 'frame';
  /** 单调递增的请求号：主线程据此把结果对回等待中的 Promise */
  id: number;
  /** 已截好的一帧画面（转移所有权） */
  bitmap: ImageBitmap;
  /** 严格递增的时间戳（MediaPipe 的视频模式用它做时序追踪） */
  timestamp: number;
}

export interface WorkerCloseRequest {
  type: 'close';
}

export type WorkerRequest = WorkerInitRequest | WorkerFrameRequest | WorkerCloseRequest;

export type WorkerResponse =
  /** 模型就绪：实际后端、是否回退、加载各阶段耗时 */
  | { type: 'ready'; delegate: Delegate; fellBack: boolean; importMs: number; createMs: number }
  | { type: 'init-error'; message: string }
  /** 一帧的结果。warmup = 这是新建 landmarker 之后的第一次推理（着色器编译，可能长达数秒） */
  | { type: 'result'; id: number; observations: HandObservation[]; engineMs: number; warmup: boolean }
  | { type: 'error'; id: number; message: string };
