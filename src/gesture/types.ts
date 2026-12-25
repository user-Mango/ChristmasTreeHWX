/**
 * 手势子系统对外的数据契约。
 *
 * 数据流向：HandTracker（MediaPipe）→ HandObservation[] → GestureController → GestureOutput。
 * GestureController.update() 是纯函数式的（只依赖传入的观测与时间戳），
 * 因此可以在 Node 里用合成/录制的关键点做回放测试。
 */

export type Handedness = 'Left' | 'Right';

export type GestureLabel = 'none' | 'fist' | 'open' | 'pinch' | 'point';

export interface Landmark {
  x: number;
  y: number;
  z: number;
}

/** 一次原始检测：坐标为模型输出的归一化图像坐标（原点左上、未镜像），21 个关键点 */
export interface HandObservation {
  /**
   * MediaPipe 原始输出。实测（@mediapipe/tasks-vision 1.3.0，真实手部照片，见 tests/e2e/footage.spec.ts
   * 与 docs/evidence/mediapipe-handedness.txt）：直接传入未镜像的画面时，'Right' 就是照片里那只真实的右手
   * （测试集里的两只右手都输出 Right、两只左手都输出 Left，置信度 0.94～0.97）；把画面水平镜像后标签互换。
   * 本项目的摄像头画面不做镜像（只有预览窗用 CSS 翻转），所以 'Right' 即用户本人的右手。
   */
  handedness: Handedness;
  handednessScore: number;
  landmarks: Landmark[];
  /** 以米为单位的三维世界坐标（原点在手心几何中心），角度类判据优先使用它 */
  worldLandmarks?: Landmark[];
}

export interface Landmark2D {
  x: number;
  y: number;
}

/** 经过平滑、去抖后的单手状态 */
export interface HandFrame {
  /** 稳定的追踪 id（同一只手持续追踪期间不变） */
  id: number;
  /** 已按镜像预览语义校正：'Right' 表示用户的右手 */
  hand: Handedness;
  gesture: GestureLabel;
  /** 指针位置（拇指尖与食指尖中点），归一化 0..1，已镜像：x 向右为正、y 向下为正，与用户在屏幕上看到的一致 */
  x: number;
  y: number;
  /** 指针速度（归一化单位 / 秒） */
  vx: number;
  vy: number;
  speed: number;
  /** 手掌张开程度 0..1（0 = 握拳，1 = 完全张开），连续量 */
  openness: number;
  /** 捏合强度 0..1（1 = 拇指与食指完全贴合），连续量 */
  pinch: number;
  /** 去抖后的捏合开关（带迟滞） */
  pinching: boolean;
  /** 21 个关键点（已镜像、归一化），供预览窗口绘制骨骼 */
  landmarks: Landmark2D[];
  /** 追踪置信度 0..1 */
  confidence: number;
}

export type GestureEvent =
  /** 快速挥手：x/y 为挥手方向（屏幕空间，y 向上为正），speed 为速度大小 */
  | { type: 'burst'; x: number; y: number; speed: number }
  /** 去抖后的手势切换（仅在状态稳定后发出） */
  | { type: 'gesture'; hand: Handedness; gesture: GestureLabel }
  | { type: 'pinchStart'; x: number; y: number }
  | { type: 'pinchEnd'; x: number; y: number }
  | { type: 'handsChange'; count: number };

/** 每次推理产出的聚合输出，渲染循环只读这份快照 */
export interface GestureOutput {
  /** [0] = 左手，[1] = 右手；未检测到为 null */
  hands: [HandFrame | null, HandFrame | null];
  handCount: number;
  /**
   * 粒子扩散目标 0..1（0 = 聚合成圣诞树，1 = 散成星河），由手里最张开的那只连续驱动。
   *
   * 接管带迟滞：识别到「张开手掌」才接管；接管期间从握拳退出线到张开进入线之间连续可调；
   * 握到握拳退出线以下交还（目标 0）。没接管时，停在中间地带的手（自然放松、指向、比 V）不驱动。
   *
   * 没有手、或者有手但停在中间地带又没接管时为 null，由场景决定是否保持 / 缓慢回归。
   */
  morphTarget: number | null;
  /**
   * 单手导航：本帧指针位移（归一化单位），dx 向右为正、dy 向上为正。
   * 以下情况 active 为 false 且位移为 0：捏合中（抓照片优先）、双手模式中、追踪不稳定。
   *
   * 这是「每次推理输出一份」的增量：消费方对每份输出只能施加一次，
   * 不能在渲染循环里拿着最新输出逐帧施加（渲染帧率远高于推理帧率，会成倍放大）。
   */
  nav: { active: boolean; dx: number; dy: number };
  /**
   * 双手缩放：双手都被稳定追踪时激活，scale 为相对进入双手模式时的距离比值（进入瞬间为 1）。
   */
  pinchZoom: { active: boolean; scale: number };
  /** 照片指针：主操作手（优先捏合中的手）的指针位置 */
  pointer: { active: boolean; x: number; y: number; pinching: boolean };
  /** 本帧产生的事件（已去抖），由消费方读取后清空 */
  events: GestureEvent[];
}

export type TrackerPhase = 'off' | 'loading' | 'searching' | 'tracking';

/** 手势的中文名称（UI 展示用） */
export const GESTURE_LABEL_ZH: Record<GestureLabel, string> = {
  none: '未检测到手',
  fist: '握拳',
  open: '张开手掌',
  pinch: '捏合',
  point: '指向',
};
