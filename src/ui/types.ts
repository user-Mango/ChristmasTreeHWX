import type { CameraStatus } from '../camera/types';
import type { GestureLabel, HandFrame, HandObservation, TrackerPhase } from '../gesture/types';
import type { QualityTier } from '../core/types';

/** 可选的摄像头设备（来自 navigator.mediaDevices.enumerateDevices()；设备名要授权之后才拿得到） */
export interface CameraDeviceInfo {
  deviceId: string;
  label: string;
}

/** UI → App 的全部操作入口（UI 不直接碰三维场景与摄像头） */
export interface UiActions {
  startCamera(): void;
  stopCamera(): void;
  /** 切换到指定的摄像头（deviceId）；摄像头没开时只记住，下次启动时使用 */
  selectCamera(deviceId: string): void;
  uploadPhotos(files: File[]): void;
  /** 鼠标备用操作：强制聚合成树 / 散成星河 */
  setMorph(mode: 'tree' | 'galaxy'): void;
  burst(): void;
  replayBuild(): void;
  toggleMusic(): void;
  screenshot(): void;
  setQuality(mode: 'auto' | QualityTier): void;
  closeFocus(): void;
  skipIntro(): void;
}

/** App → UI 的只读状态快照（每次只传变化的部分） */
export interface UiState {
  camera: CameraStatus;
  cameraMessage: string;
  tracker: TrackerPhase;
  gesture: GestureLabel;
  gestureText: string;
  handCount: number;
  /** 当前粒子扩散程度 0..1 */
  morph: number;
  morphTarget: number | null;
  fps: number;
  tier: QualityTier;
  qualityMode: 'auto' | QualityTier;
  musicOn: boolean;
  focused: boolean;
  delegate: 'GPU' | 'CPU' | null;
  inferenceFps: number;
  /** 推理是否在后台线程（Worker）里进行 */
  trackerThreaded: boolean;
  /** 渲染是否正在主动限帧（摄像头开着时把显卡让给识别） */
  renderCapped: boolean;
  intro: 'playing' | 'done';
}

export interface UiToastInput {
  message: string;
  kind?: 'info' | 'success' | 'error';
  /** 自动消失毫秒数，默认 3200 */
  duration?: number;
}

export interface UI {
  readonly root: HTMLElement;
  /** 预览窗口内的视频元素（App 把摄像头流接到这里，并交给手势识别） */
  readonly video: HTMLVideoElement;
  /** 更新状态面板；内部做 diff，只有变化才改 DOM */
  update(state: Partial<UiState>): void;
  /** 每次推理后推送最新的手部关键点，用于绘制骨骼（传空数组即清空） */
  setHands(hands: readonly (HandFrame | null)[]): void;
  /** 推送原始观测（未滤波），预览骨骼用它画以保证线条零延迟跟手 */
  setRawHands(observations: readonly HandObservation[]): void;
  /** 更新可选的摄像头列表；摄像头没开、或只有一台时不显示选择框 */
  setCameraDevices(devices: readonly CameraDeviceInfo[], currentLabel: string): void;
  toast(input: UiToastInput | string): void;
  /** 是否绘制手部骨骼与关键点 */
  readonly skeletonVisible: boolean;
  dispose(): void;
}

export interface UiOptions {
  /** 骨架显示的初始状态 */
  skeleton?: boolean;
}
