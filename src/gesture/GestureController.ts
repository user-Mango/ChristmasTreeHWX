/**
 * 手势子系统的大脑：观测 → 追踪 → 滤波 → 状态机 → GestureOutput。
 *
 * 它是纯计算（只依赖传入的观测与时间戳），不碰摄像头、不碰渲染循环，
 * 所以既能被 HandTrackingSession 在线驱动，也能在 Node 里用合成 / 录制的序列回放。
 *
 * 几条贯穿全局的约定：
 *  - 坐标：对外输出的所有 x 都是镜像后的（x = 1 - 原始 x），与用户在屏幕上看到的一致；y 向下为正。
 *    单位是「逐轴归一化」：x 按画面宽、y 按画面高。追踪距离、速度、挥手阈值、导航增量都用它。
 *  - 追踪靠「参考点（掌心与指针的中点）」的帧间最近邻维持 id，不依赖左右手标签。两只手叠在一起的那一瞬间「谁是谁」
 *    从几何上无法分辨：这时不强行关联，原地保持，等分开后再用
 *    「到运动预测位置的距离 + 运动方向是否一致」重新关联。
 *    左右手标签平时完全不参与；只在「刚从重叠里出来」这一刻用来否决与它矛盾的交换
 *    （两手贴住之后各自退回，与互相穿过，在几何上只差一个命名）。
 *  - 时间推进只认 timestampMs：手丢失的判定既看「连续未匹配帧数」也看「距上次看到的时间」，
 *    所以即使推理停了（摄像头卡住、页面切后台），只靠 tick() 也能让手体面地离开。
 *    tick() 只推进时间、不做任何新判定（见它的说明）：调用方按什么节奏调它都不改变识别结果。
 *  - 任何疑似追踪跳变（单帧位移 > 阈值）都不会直接进入输出，见 Track.feed() 的说明。
 */
import type {
  GestureEvent,
  GestureLabel,
  GestureOutput,
  HandFrame,
  HandObservation,
  Handedness,
  Landmark2D,
  TrackerPhase,
} from './types';
import { clamp, damp, smoothstep } from '../core/math';
import { OneEuroFilter2D, type OneEuroConfig } from './OneEuroFilter';
import { classifyHand, DEFAULT_CLASSIFIER_THRESHOLDS, type ClassifierThresholds, type HandFeatures } from './GestureClassifier';
import {
  BurstDetector,
  ExponentialAverage,
  HandStateMachine,
  SmoothedValue,
  VelocityTracker,
  type BurstOptions,
  type HandStateChange,
  type VelocityOptions,
} from './GestureStateMachine';

type Vec2 = Landmark2D;
type Velocity = { vx: number; vy: number; speed: number };

/* ---------------------------------------- 配置 ---------------------------------------- */

export interface TrackingSettings {
  /** 掌心与轨迹预测位置的最大匹配距离（归一化坐标） */
  maxMatchDistance: number;
  /**
   * 连续多少次推理没匹配到才允许判定丢失。只是防抖（单帧漏检不算），时长由 lostAfterMs 把关。
   * 不能把它当主判据：数帧数的话 15Hz 推理下 5 帧就是 333ms，手离开后迟迟不发 pinchEnd，
   * 残留的轨迹还会把下一只入画的手吞进去、把捏合状态带到别人身上
   */
  minMissedFrames: number;
  /** 距上次看到超过这么久也判定丢失（推理停止时靠它）。30Hz 下第 6 次未匹配（≈200ms），落在「150 ~ 250ms」里 */
  lostAfterMs: number;
  /** 无论帧数如何，超过这么久一定判定丢失 */
  hardLostAfterMs: number;
  /** 连续匹配多少帧才算「稳定追踪」（导航与双手缩放的前提） */
  minStableFrames: number;
  /** 相对运动预测位置的单帧残差（任一轴）超过它视为追踪跳变 */
  jumpThreshold: number;
  /** 被扣留的跳变在下一帧落在多远以内算「确认是真实移动」 */
  jumpConfirmDistance: number;
  /**
   * 两只手的观测靠得这么近时「谁是谁」不可靠（叠在一起的一瞬间）：
   * 两只手都不吃这一帧，原地保持，等分开再按各自的运动预测重新关联。
   * 取 0.02：大约是参考点噪声（σ ≈ 0.003）的 6 倍——比它远时两种分配的代价差已经明显大于噪声，
   * 由下面的代价比较 + 歧义余量来把关；比它近才一律暂停。半径小意味着暂停很短（交叉时 1 ~ 2 帧），
   * 重新关联时匀速外推的误差也很小；半径取大了反而会在暂停期间积累外推误差、让指针停顿更久
   */
  overlapDistance: number;
  /** 把观测换给另一只手的总代价差距小于它时视为歧义（约两倍噪声） */
  ambiguityMargin: number;
  /**
   * 暂停后重新关联时，左右手标签与分配不一致的罚分（折算成距离）。
   * 两手贴住停了一阵再各自退回时，几何上与「穿过去」只差一个命名，外推天然偏向后者；
   * 罚分要大于外推距离的上限（0.11）才能否决这种错误交换
   */
  labelTieBreakDistance: number;
  /** 指针速度平均的时间窗（毫秒）：30Hz 下 3 帧 */
  velocityWindowMs: number;
}

export interface GestureSettings {
  minFrames: number;
  /** 候选标签至少持续多久才允许切换（与 minFrames 同时满足） */
  minDurationMs: number;
  windowSize: number;
  minShare: number;
  minConfidence: number;
  /** 单手 openness 的平滑速率（/秒） */
  opennessLambda: number;
}

export interface PinchSettings {
  /** 连续几帧满足才开启 */
  confirmFrames: number;
  /** 捏合形状至少保持多久才开启（与 confirmFrames 同时满足） */
  confirmMs: number;
  /** 连续几帧不满足才关闭 */
  releaseFrames: number;
  /** 握拳中 / 刚松开拳头时，捏合形状要保持满多久才算开始 */
  guardMs: number;
  /** 捏合连续量的按帧平滑系数 */
  alpha: number;
}

export interface NavSettings {
  /** 单帧导航增量的钳制 */
  maxDelta: number;
}

export interface ZoomSettings {
  /** 缩放比的平滑速率（/秒） */
  lambda: number;
  /** 锚点距离的下限，防止两手几乎重合时除零放大 */
  minAnchorDistance: number;
  minScale: number;
  maxScale: number;
  /** 进入双手模式后，锚点至少跟随当前距离多久（给滤波留出收敛时间） */
  settleMs: number;
  /** 无论滤波是否收敛，最多这么久一定固定锚点 */
  settleMaxMs: number;
  /**
   * 滤波后的指针与最近的原始指针均值相差小于「当前两手距离 × 这个比例」时，认为滤波已经跟上。
   * 按比例而不是固定值：两手离得近时（距离 0.15），0.01 的残余位移就是 7% 的缩放误差
   */
  settleRatio: number;
}

export interface MorphSettings {
  /** morphTarget 的平滑速率（/秒） */
  lambda: number;
  /** 手消失后多久之内再出现，morphTarget 从上次的值继续而不是从 0 爬升 */
  resumeMs: number;
}

export interface GestureControllerOptions {
  handednessConvention?: 'subject' | 'viewer';
  /** 画面宽 / 高（默认 1 = 方形）。只用于双手缩放时的两手距离与「只有归一化坐标」时的分类 */
  aspectRatio?: number;
  classifier?: ClassifierThresholds;
  /** 指针 / 关键点的 One Euro 参数 */
  filter?: OneEuroConfig;
  tracking?: Partial<TrackingSettings>;
  gesture?: Partial<GestureSettings>;
  pinch?: Partial<PinchSettings>;
  nav?: Partial<NavSettings>;
  zoom?: Partial<ZoomSettings>;
  burst?: Partial<BurstOptions>;
  morph?: Partial<MorphSettings>;
}

/** 全部字段必有值的配置（DEFAULT_GESTURE_OPTIONS 的类型） */
export interface ResolvedGestureOptions {
  handednessConvention: 'subject' | 'viewer';
  aspectRatio: number;
  classifier: ClassifierThresholds;
  filter: Required<OneEuroConfig>;
  tracking: TrackingSettings;
  gesture: GestureSettings;
  pinch: PinchSettings;
  nav: NavSettings;
  zoom: ZoomSettings;
  burst: BurstOptions;
  morph: MorphSettings;
}

/**
 * 默认参数。调参依据（30Hz、归一化坐标）：
 *  - filter：minCutoff 1.0 / beta 3 / dCutoff 3 时，σ=0.004 的抖动方差下降约 90%，
 *    0.3 的阶跃 33ms 到 90%。任务书给的起点 beta = 0.035 抖动抑制相近，但阶跃要 267ms 才到 90%；
 *  - tracking：30Hz 下第 6 次未匹配（≈200ms）判丢失，落在「150～250ms 内发出 pinchEnd」的要求里；
 *  - burst：1.7 / 秒介于正常旋转视角（0.3～1.0）与刻意挥手（> 2）之间。
 */
export const DEFAULT_GESTURE_OPTIONS: ResolvedGestureOptions = {
  handednessConvention: 'subject',
  aspectRatio: 1,
  classifier: DEFAULT_CLASSIFIER_THRESHOLDS,
  filter: { minCutoff: 1.0, beta: 3.0, dCutoff: 3.0, noiseThreshold: 0.15 },
  tracking: {
    maxMatchDistance: 0.22,
    minMissedFrames: 2,
    lostAfterMs: 180,
    hardLostAfterMs: 350,
    minStableFrames: 4,
    jumpThreshold: 0.2,
    jumpConfirmDistance: 0.1,
    overlapDistance: 0.02,
    ambiguityMargin: 0.015,
    labelTieBreakDistance: 0.12,
    velocityWindowMs: 70,
  },
  // 3 帧 @30Hz ≈ 67ms；60ms 的时长下限让 60Hz 推理也要到第 5 帧才切，而不是 3 帧的 33ms
  gesture: { minFrames: 3, minDurationMs: 60, windowSize: 4, minShare: 0.7, minConfidence: 0.4, opennessLambda: 20 },
  // 捏合：连续 3 帧且满 100ms 才开始（30Hz 下约 100ms）。2 帧不够：松拳途中拇指尖扫过食指尖的形状
  // 能连续 2 ~ 3 帧；时间下限让 60Hz 推理下的判定与 30Hz 一致。
  // 守卫 200ms：握拳之后紧接着捏合，要多等一会儿——极慢地松拳时过渡形态可以持续上百毫秒
  pinch: { confirmFrames: 3, confirmMs: 100, releaseFrames: 3, guardMs: 200, alpha: 0.4 },
  nav: { maxDelta: 0.06 },
  zoom: { lambda: 18, minAnchorDistance: 0.05, minScale: 0.25, maxScale: 4, settleMs: 150, settleMaxMs: 350, settleRatio: 0.004 },
  // burst：1.7 / 秒介于正常旋转视角（0.3～1.0）与刻意挥手（> 2）之间。
  //       「连续 3 帧」在 30Hz 下是 67ms；这里直接按 60ms 的时长把关，推理降到 15Hz（两帧）或升到 60Hz 判定都不变
  burst: { speed: 1.7, minFrames: 3, minDurationMs: 60, cooldownMs: 1200 },
  morph: { lambda: 12, resumeMs: 2000 },
};

/** 把用户传入的部分配置与默认值合并（深一层） */
export function resolveGestureOptions(options: GestureControllerOptions = {}): ResolvedGestureOptions {
  return {
    handednessConvention: options.handednessConvention ?? DEFAULT_GESTURE_OPTIONS.handednessConvention,
    aspectRatio: normalizeAspectRatio(options.aspectRatio),
    classifier: { ...DEFAULT_GESTURE_OPTIONS.classifier, ...options.classifier },
    filter: { ...DEFAULT_GESTURE_OPTIONS.filter, ...options.filter },
    tracking: { ...DEFAULT_GESTURE_OPTIONS.tracking, ...options.tracking },
    gesture: { ...DEFAULT_GESTURE_OPTIONS.gesture, ...options.gesture },
    pinch: { ...DEFAULT_GESTURE_OPTIONS.pinch, ...options.pinch },
    nav: { ...DEFAULT_GESTURE_OPTIONS.nav, ...options.nav },
    zoom: { ...DEFAULT_GESTURE_OPTIONS.zoom, ...options.zoom },
    burst: { ...DEFAULT_GESTURE_OPTIONS.burst, ...options.burst },
    morph: { ...DEFAULT_GESTURE_OPTIONS.morph, ...options.morph },
  };
}

/* ---------------------------------------- 小工具 ---------------------------------------- */

interface PreparedObservation {
  features: HandFeatures;
  /**
   * 追踪参考点：掌心与指针（拇指尖-食指尖中点）的中点。
   * 只用掌心不够——两手指尖相对（双手捏合）时两只手的掌心可以几乎重合而指尖相距很远，
   * 按掌心判断就成了「两手叠在一起」；只用指尖也不行，手型一变它就相对掌心移动。
   * 取两者中点：手型变化时它移动不到 0.05，而两只手无论什么姿态都不会在它上面无故重合
   */
  center: Vec2;
  /** 镜像后的原始指针（拇指尖与食指尖中点） */
  pointer: Vec2;
  /** 镜像后的 21 个关键点 */
  landmarks: Vec2[];
  hand: Handedness;
  handScore: number;
}

const PALM_INDICES = [0, 5, 9, 13, 17];

function emptyOutput(): GestureOutput {
  return {
    hands: [null, null],
    handCount: 0,
    morphTarget: null,
    nav: { active: false, dx: 0, dy: 0 },
    pinchZoom: { active: false, scale: 1 },
    pointer: { active: false, x: 0, y: 0, pinching: false },
    events: [],
  };
}

/** 非法宽高比一律按方形处理 */
function normalizeAspectRatio(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : 1;
}

/**
 * 把一次原始检测整理成控制器内部使用的形式；不合法时返回 null。
 *
 * 坐标单位与对外输出一致：x 按画面宽、y 按画面高分别归一化（「逐轴归一化」）。
 * 追踪距离、指针速度、挥手阈值、导航增量都用这套单位——契约里的「归一化单位 / 秒」指的就是它。
 * 画面宽高比只在「两手之间的距离」上需要校正，见 buildOutput 的双手缩放。
 */
function prepare(observation: HandObservation, settings: ResolvedGestureOptions): PreparedObservation | null {
  if (observation.landmarks?.length !== 21) return null;
  for (const point of observation.landmarks) {
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return null;
  }
  const features = classifyHand(observation, settings.classifier, settings.aspectRatio);
  if (!features) return null;
  const landmarks: Vec2[] = new Array(21);
  let cx = 0;
  let cy = 0;
  for (let i = 0; i < 21; i++) {
    const x = 1 - observation.landmarks[i].x;
    const y = observation.landmarks[i].y;
    landmarks[i] = { x, y };
    if (PALM_INDICES.includes(i)) {
      cx += x / 5;
      cy += y / 5;
    }
  }
  const raw = observation.handedness === 'Left' ? 'Left' : 'Right';
  const hand: Handedness = settings.handednessConvention === 'subject' ? raw : raw === 'Left' ? 'Right' : 'Left';
  const pointer = { x: (landmarks[4].x + landmarks[8].x) / 2, y: (landmarks[4].y + landmarks[8].y) / 2 };
  return {
    features,
    center: { x: (cx + pointer.x) / 2, y: (cy + pointer.y) / 2 },
    pointer,
    landmarks,
    hand,
    handScore: clamp(observation.handednessScore, 0, 1),
  };
}

/* ---------------------------------------- 单条轨迹 ---------------------------------------- */

interface FeedResult {
  change: HandStateChange | null;
  velocity: Velocity | null;
}

/**
 * 一只手从出现到消失的完整状态，id 在整个生命周期内不变。
 *
 * 关于跳变：MediaPipe 偶尔会给出一帧完全跑偏的关键点。如果照单全收，指针会瞬移再弹回，
 * One Euro 对快速变化又是信任的，所以必须在入口拦住：
 *  1. 跑偏超过匹配半径的观测根本匹配不上已有轨迹，只会变成一条「临时的」新轨迹，
 *     下一帧没有后续就被丢弃，全程不会对外发布；
 *  2. 落在匹配半径内、但相对运动预测位置的残差超过 jumpThreshold 的观测先被扣留一帧，
 *     状态保持不变；下一帧仍在同一位置才算真实移动（直接吸附过去），否则整帧丢弃。
 */
class Track {
  readonly id: number;
  readonly machine: HandStateMachine;
  /** 第二次被观测到才对外发布 */
  confirmed = false;
  totalMatches = 0;
  /** 连续匹配帧数（丢一帧就清零） */
  streakMatches = 0;
  missStreak = 0;
  /** 本帧是否被观测到（含被扣留、外推的帧） */
  matched = false;
  /** 本帧发生了已确认的真实跳变 */
  jumped = false;
  /** 本帧观测被扣留，或因为两手重叠而改为外推：状态没有被观测更新 */
  held = false;
  /** 上一帧是否处于 held（用来识别「刚从重叠里出来、需要重新关联」） */
  wasHeld = false;
  lastSeenMs = -Infinity;
  /** 上一帧在 hands 数组里的位置；同标签时保持槽位稳定 */
  slot = -1;
  hand: Handedness = 'Right';
  gesture: GestureLabel = 'none';
  /**
   * 最近一次被接受的参考点（掌心与指针的中点）及其速度估计（单位 / 秒）；
   * 被扣留 / 暂停的帧不更新它，所以重新关联时外推的就是暂停之前的运动趋势
   */
  readonly center: Vec2 = { x: 0, y: 0 };
  centerTime = -Infinity;
  /** 滤波后的指针 */
  readonly pointer: Vec2 = { x: 0, y: 0 };
  /** 上一次输出时的滤波指针：nav 增量以它为基准 */
  readonly lastPointer: Vec2 = { x: 0, y: 0 };
  readonly landmarks: Vec2[] = [];

  private centerVx = 0;
  private centerVy = 0;
  private pending: Vec2 | null = null;
  private readonly votes = { Left: 0, Right: 0 };
  private readonly minStableFrames: number;
  private readonly maxExtrapolation: number;
  private stableReached = false;
  /** 原始指针的短时均值（约 3 帧）：抖动被平均掉，用来判断滤波是否已经跟上 */
  private readonly rawMean: Vec2 = { x: 0, y: 0 };
  private readonly pointerFilter: OneEuroFilter2D;
  private readonly landmarkFilters: OneEuroFilter2D[];
  private readonly velocity: VelocityTracker;
  private readonly openness: SmoothedValue;
  private readonly confidence = new ExponentialAverage(0.3);

  constructor(id: number, settings: ResolvedGestureOptions) {
    this.id = id;
    this.minStableFrames = settings.tracking.minStableFrames;
    this.maxExtrapolation = settings.tracking.maxMatchDistance * 0.5;
    this.pointerFilter = new OneEuroFilter2D(settings.filter);
    this.landmarkFilters = Array.from({ length: 21 }, () => new OneEuroFilter2D(settings.filter));
    for (let i = 0; i < 21; i++) this.landmarks.push({ x: 0, y: 0 });
    const velocityOptions: VelocityOptions = {
      windowMs: settings.tracking.velocityWindowMs,
      jumpThreshold: settings.tracking.jumpThreshold,
    };
    this.velocity = new VelocityTracker(velocityOptions);
    this.openness = new SmoothedValue(settings.gesture.opennessLambda);
    this.machine = new HandStateMachine({
      classifier: settings.classifier,
      vote: {
        minFrames: settings.gesture.minFrames,
        minDurationMs: settings.gesture.minDurationMs,
        windowSize: settings.gesture.windowSize,
        minShare: settings.gesture.minShare,
        minConfidence: settings.gesture.minConfidence,
      },
      pinchConfirmFrames: settings.pinch.confirmFrames,
      pinchConfirmMs: settings.pinch.confirmMs,
      pinchReleaseFrames: settings.pinch.releaseFrames,
      pinchGuardMs: settings.pinch.guardMs,
      pinchAlpha: settings.pinch.alpha,
    });
  }

  get stable(): boolean {
    // 粘性：一旦连续匹配够帧数就保持，直到这条轨迹被判定丢失。
    // 否则检测偶尔掉一帧就要重新数 4 帧，导航会跟着卡一下
    return this.stableReached;
  }

  get pinching(): boolean {
    return this.machine.pinching;
  }

  /**
   * 匹配用的参考位置：最近一次接受的参考点 + 速度外推。
   * 暂停期间参考点与速度都不更新，所以这里外推的就是「分开之前各自的运动趋势」。
   * 外推距离有上限：速度是旧的，推得太远不如不推。
   */
  prediction(now: number): Vec2 {
    const dt = clamp((now - this.centerTime) / 1000, 0, 0.5);
    let dx = this.centerVx * dt;
    let dy = this.centerVy * dt;
    const distance = Math.hypot(dx, dy);
    if (distance > this.maxExtrapolation) {
      dx *= this.maxExtrapolation / distance;
      dy *= this.maxExtrapolation / distance;
    }
    return { x: this.center.x + dx, y: this.center.y + dy };
  }

  /** 距轨迹的匹配代价：到预测位置与到「待确认跳变点」的较小者 */
  distanceTo(point: Vec2, now: number): number {
    const prediction = this.prediction(now);
    let distance = Math.hypot(point.x - prediction.x, point.y - prediction.y);
    if (this.pending) distance = Math.min(distance, Math.hypot(point.x - this.pending.x, point.y - this.pending.y));
    return distance;
  }

  /**
   * 观测点是否顺着自己的运动方向。
   * 重新关联时速度还是重叠之前的：真实的那只手只会出现在「前进方向」上，
   * 需要先倒退才够得着的观测多半是另一只手。几乎没动的时候没有方向可言，不做约束。
   */
  followsMotion(point: Vec2): boolean {
    const speed = Math.hypot(this.centerVx, this.centerVy);
    if (speed < 0.08) return true;
    const along = ((point.x - this.center.x) * this.centerVx + (point.y - this.center.y) * this.centerVy) / speed;
    return along > -0.02;
  }

  /** 滤波后的指针是否已经跟上原始观测（双手缩放在此之前不固定锚点） */
  isSettled(tolerance: number): boolean {
    return Math.hypot(this.pointer.x - this.rawMean.x, this.pointer.y - this.rawMean.y) < tolerance;
  }

  beginFrame(): void {
    this.wasHeld = this.held;
    this.matched = false;
    this.jumped = false;
    this.held = false;
  }

  /** 本帧的观测不可信（两手叠在一起 / 分配有歧义）：按「手仍在原处」处理，不计未匹配 */
  hold(): void {
    this.matched = true;
    this.held = true;
  }

  /** 吃进一帧观测，返回状态变化与本帧速度（被扣留或跳变的帧速度为 null） */
  feed(obs: PreparedObservation, now: number, settings: ResolvedGestureOptions): FeedResult {
    this.matched = true;
    const first = this.totalMatches === 0;
    const tracking = settings.tracking;
    // 与「运动预测位置」比而不是与上一帧位置比：正常快速移动的残差很小，不会被误判成跳变；
    // 外推之后重新关联时，观测也是落在外推终点附近而不是「上一帧的旧位置」附近
    const prediction = this.prediction(now);
    const dx = obs.center.x - prediction.x;
    const dy = obs.center.y - prediction.y;
    if (!first && (Math.abs(dx) > tracking.jumpThreshold || Math.abs(dy) > tracking.jumpThreshold)) {
      const pending = this.pending;
      this.pending = { x: obs.center.x, y: obs.center.y };
      if (!pending || Math.hypot(obs.center.x - pending.x, obs.center.y - pending.y) > tracking.jumpConfirmDistance) {
        // 第一次看到疑似离群：先扣住这一帧，等下一帧确认
        this.held = true;
        return { change: null, velocity: null };
      }
      // 下一帧仍停在新位置附近：是真实跳变，直接吸附过去，不经过滤波过渡
      this.jumped = true;
      return this.accept(obs, now, true);
    }
    this.pending = null;
    return this.accept(obs, now, first);
  }

  private accept(obs: PreparedObservation, now: number, snap: boolean): FeedResult {
    const dt = (now - this.centerTime) / 1000;
    if (snap) {
      this.centerVx = 0;
      this.centerVy = 0;
    } else if (dt > 0 && Number.isFinite(dt)) {
      // 参考点速度用原始差分做指数平均：只用于匹配时的短距离外推
      this.centerVx += ((obs.center.x - this.center.x) / dt - this.centerVx) * 0.5;
      this.centerVy += ((obs.center.y - this.center.y) / dt - this.centerVy) * 0.5;
    }
    this.center.x = obs.center.x;
    this.center.y = obs.center.y;
    this.centerTime = now;

    if (snap) {
      this.pointerFilter.snap(obs.pointer.x, obs.pointer.y, now);
      for (let i = 0; i < 21; i++) this.landmarkFilters[i].snap(obs.landmarks[i].x, obs.landmarks[i].y, now);
      this.rawMean.x = obs.pointer.x;
      this.rawMean.y = obs.pointer.y;
    } else {
      this.pointerFilter.filter(obs.pointer.x, obs.pointer.y, now);
      for (let i = 0; i < 21; i++) this.landmarkFilters[i].filter(obs.landmarks[i].x, obs.landmarks[i].y, now);
      // 系数 0.3 ≈ 3 帧滑动平均：抖动被平均掉，又跟得上滤波的收敛过程
      this.rawMean.x += (obs.pointer.x - this.rawMean.x) * 0.3;
      this.rawMean.y += (obs.pointer.y - this.rawMean.y) * 0.3;
    }
    this.pointer.x = this.pointerFilter.x;
    this.pointer.y = this.pointerFilter.y;
    for (let i = 0; i < 21; i++) {
      this.landmarks[i].x = this.landmarkFilters[i].x;
      this.landmarks[i].y = this.landmarkFilters[i].y;
    }
    let velocity: Velocity | null = null;
    if (snap) this.velocity.rebase(this.pointer.x, this.pointer.y, now);
    else velocity = this.velocity.update(this.pointer.x, this.pointer.y, now);

    const change = this.machine.update(obs.features, this.gesture, now);
    this.gesture = this.machine.gesture;
    this.openness.update(obs.features.openness, now);
    this.confidence.update(obs.features.confidence);
    // 左右手：轨迹生命周期内按检测分加权投票；要领先 10% 才翻转，避免两只手标签抖动
    this.votes[obs.hand] += obs.handScore;
    const other: Handedness = this.hand === 'Left' ? 'Right' : 'Left';
    if (this.votes[other] > this.votes[this.hand] * 1.1) this.hand = other;

    this.totalMatches++;
    this.streakMatches++;
    this.missStreak = 0;
    if (this.streakMatches >= this.minStableFrames) this.stableReached = true;
    this.lastSeenMs = now;
    if (!this.confirmed && this.totalMatches >= 2) this.confirmed = true;
    return { change, velocity };
  }

  /** 本帧没有观测。live = 本帧有新推理（tick 没有）。返回 true 表示应当判定丢失 */
  miss(now: number, settings: ResolvedGestureOptions, live: boolean): boolean {
    // tick 不经过 beginFrame，matched 还是上一帧留下的：只有「有新推理」的帧才拿它判断
    if (live && this.matched) return false;
    const tracking = settings.tracking;
    const since = now - this.lastSeenMs;
    // 没有新推理时只看时间：这是「摄像头停了手也必须体面离开」的唯一依据
    if (!live) return since >= tracking.lostAfterMs;
    if (!this.confirmed) return true;
    this.missStreak++;
    this.streakMatches = 0;
    return (
      (this.missStreak >= tracking.minMissedFrames && since >= tracking.lostAfterMs) || since >= tracking.hardLostAfterMs
    );
  }

  /** 生成对外的单手状态 */
  toFrame(): HandFrame {
    return {
      id: this.id,
      hand: this.hand,
      gesture: this.gesture,
      x: this.pointer.x,
      y: this.pointer.y,
      vx: 0,
      vy: 0,
      speed: 0,
      openness: this.openness.current,
      pinch: this.machine.pinchAmount.current,
      pinching: this.machine.pinching,
      landmarks: this.landmarks.map((point) => ({ x: point.x, y: point.y })),
      confidence: this.confidence.current,
    };
  }
}

/* ---------------------------------------- 控制器 ---------------------------------------- */

/** 两种分配（保持 / 对调）的比较结果 */
type PairVerdict = 'keep' | 'swap' | 'hold';

export class GestureController {
  private readonly settings: ResolvedGestureOptions;
  private tracks: Track[] = [];
  private nextId = 1;
  private now = -Infinity;
  private lastOutputTime = -Infinity;
  private phaseValue: TrackerPhase = 'off';
  private readonly events: GestureEvent[] = [];
  private readonly burstDetector: BurstDetector;
  private readonly morph: SmoothedValue;
  private morphResumeUntil = -Infinity;
  /** 这只（或这几只）手当前是否接管了扩散：识别到张开手掌时接管，握到握拳退出线以下或长时间离开后交还 */
  private morphEngaged = false;
  private hadHands = false;
  private lastHandCount = 0;
  private zoomActive = false;
  private zoomSettled = false;
  private zoomStartedAt = -Infinity;
  private zoomScale = 1;
  private zoomAnchor = 1;
  private readonly pointerPosition: Vec2 = { x: 0, y: 0 };
  /** 上一次输出的 nav.active。没有新数据的 tick 沿用它：模式只由新观测或手丢失来改变 */
  private navActive = false;
  private lastOutput: GestureOutput = emptyOutput();

  constructor(options: GestureControllerOptions = {}) {
    this.settings = resolveGestureOptions(options);
    this.burstDetector = new BurstDetector(this.settings.burst);
    this.morph = new SmoothedValue(this.settings.morph.lambda);
    // 初值 0：第一次出手时扩散目标从 0 平滑爬升，而不是一出手就把粒子打散
    this.morph.reset(0);
  }

  /**
   * 场景在没有手势驱动的情况下被改成了别的形态（例如调试按钮切到星河）：
   * 让扩散的平滑量从这个值出发，手一接管时不会先朝着旧值抖一下。
   */
  seedMorph(value: number): void {
    if (Number.isFinite(value)) this.morph.snap(clamp(value, 0, 1));
  }

  /** 最近一次输出 */
  get output(): GestureOutput {
    return this.lastOutput;
  }

  get phase(): TrackerPhase {
    return this.phaseValue;
  }

  /** 实际生效的配置（含默认值），便于联调页展示与测试断言 */
  get options(): ResolvedGestureOptions {
    return this.settings;
  }

  /** 每次推理调用一次。events 每帧清空后重新填充，返回本帧输出 */
  update(observations: HandObservation[], timestampMs: number): GestureOutput {
    const inputs: PreparedObservation[] = [];
    if (Array.isArray(observations)) {
      for (const observation of observations) {
        if (!observation) continue;
        const prepared = prepare(observation, this.settings);
        if (prepared) inputs.push(prepared);
      }
    }
    return this.advance(timestampMs, inputs);
  }

  /**
   * 设置画面宽高比（宽 / 高）。会话在拿到视频尺寸后调用。
   * 它只影响双手缩放时「两手之间的距离」怎么算，不影响追踪、速度、导航与任何手势判定，
   * 所以随时可以改，不会打断正在追踪的手。返回是否发生了改变。
   */
  setAspectRatio(aspectRatio: number): boolean {
    const aspect = normalizeAspectRatio(aspectRatio);
    if (aspect === this.settings.aspectRatio) return false;
    this.settings.aspectRatio = aspect;
    return true;
  }

  /**
   * 没有新推理时推进时间（摄像头卡住、页面切后台、推理降频的间隙）。
   *
   * 它只处理「时间的流逝」：超过 lostAfterMs 没有新观测的手被移除并发出 pinchEnd / handsChange，
   * 平滑量（morphTarget、缩放比）继续收敛，没有新数据的手置信度随时间衰减。
   * 它不产生任何新的判定——挥手这类要数「连续几帧」的检测器只在 update() 时推进，
   * 本帧的匹配 / 扣留标记也原样留给下一次 update。所以调用节奏是自由的：
   * 渲染循环每个渲染帧都调一次（帧率远高于推理帧率），识别结果与完全不调 tick 时一致。
   *
   * 输出里 nav 的增量恒为 0（指针没有新数据就不会动），模式标志沿用上一次输出。
   */
  tick(timestampMs: number): GestureOutput {
    return this.advance(timestampMs, null);
  }

  /**
   * 清空全部状态。如果之前有手，会产出一份带 pinchEnd / handsChange 的空输出，
   * 调用方应把 controller.output 发给消费方，场景才能把手松开。
   */
  reset(): void {
    this.events.length = 0;
    for (const track of this.tracks) this.emitLost(track);
    this.tracks = [];
    this.burstDetector.reset();
    this.morph.reset(0);
    this.morphResumeUntil = -Infinity;
    this.morphEngaged = false;
    this.hadHands = false;
    this.zoomActive = false;
    this.zoomSettled = false;
    this.zoomScale = 1;
    this.navActive = false;
    this.lastOutput = this.buildOutput(this.now, new Map<Track, Velocity>(), false);
    // buildOutput 会按「当前没有手」把阶段置为 searching；重置后应回到 off，直到下一次 update
    this.phaseValue = 'off';
  }

  /* ------------------------------------- 内部流程 ------------------------------------- */

  /** 捏合翻转 + 稳定标签变化 → 事件 */
  private emitStateChange(track: Track, change: HandStateChange | null): void {
    if (!change) return;
    if (change.pinchChanged === 'start') this.events.push({ type: 'pinchStart', x: track.pointer.x, y: track.pointer.y });
    else if (change.pinchChanged === 'end') this.events.push({ type: 'pinchEnd', x: track.pointer.x, y: track.pointer.y });
    if (change.labelChanged) this.events.push({ type: 'gesture', hand: track.hand, gesture: track.gesture });
  }

  /** 轨迹被移除时的收尾事件（临时的轨迹从未发布，不需要收尾） */
  private emitLost(track: Track): void {
    if (!track.confirmed) return;
    if (track.machine.forceRelease()) this.events.push({ type: 'pinchEnd', x: track.pointer.x, y: track.pointer.y });
  }

  private advance(timestampMs: number, inputs: PreparedObservation[] | null): GestureOutput {
    this.events.length = 0;
    const now = Number.isFinite(timestampMs) ? Math.max(timestampMs, this.now) : this.now;
    // 从未拿到过有效时间戳：什么都做不了，原样返回（不重复带出上一帧的事件）
    if (!Number.isFinite(now)) return { ...this.lastOutput, events: [] };
    this.now = now;
    const live = inputs !== null;
    // 只在有新观测时翻到「下一帧」。beginFrame 会清掉本帧的匹配 / 扣留标记、并把 held 挪到 wasHeld；
    // tick 若也走一遍，两次推理之间插一次 tick 就会把「刚从重叠里出来」的标记冲掉
    if (live) for (const track of this.tracks) track.beginFrame();

    const velocities = inputs ? this.ingest(inputs, now) : new Map<Track, Velocity>();

    // 超时 / 丢失。先发 pinchEnd，handsChange 在 buildOutput 里按数量变化发出
    const survivors: Track[] = [];
    for (const track of this.tracks) {
      if (track.miss(now, this.settings, live)) this.emitLost(track);
      else survivors.push(track);
    }
    this.tracks = survivors;

    const output = this.buildOutput(now, velocities, live);
    this.lastOutputTime = now;
    this.lastOutput = output;
    return output;
  }

  /** 匹配 → 新建轨迹 → 两手之间的分配检查 → 喂入，返回本帧每条轨迹的速度 */
  private ingest(inputs: PreparedObservation[], now: number): Map<Track, Velocity> {
    const settings = this.settings;
    const assignment = this.matchTracks(inputs, now);

    // 没匹配上的观测尝试新建轨迹；最多同时保留两条
    assignment.forEach((track, index) => {
      if (track || this.tracks.length >= 2) return;
      const created = new Track(this.nextId++, settings);
      this.tracks.push(created);
      assignment[index] = created;
    });

    // 两只手之间的分配检查。贪心最近邻只回答了「哪个观测离哪条轨迹近」，
    // 没回答「这个观测是不是这只手的」：重叠与交叉都在这里处理
    const held = new Set<Track>();
    for (let i = 0; i < assignment.length; i++) {
      const a = assignment[i];
      if (!a?.confirmed) continue;
      for (let j = i + 1; j < assignment.length; j++) {
        const b = assignment[j];
        if (!b || b === a || held.has(a) || held.has(b)) continue;
        const verdict = this.resolvePair(a, inputs[i], b, inputs[j], now);
        if (verdict === 'hold') {
          held.add(a);
          if (b.confirmed) held.add(b);
        } else if (verdict === 'swap') {
          assignment[i] = b;
          assignment[j] = a;
        }
      }
    }

    const velocities = new Map<Track, Velocity>();
    const fed = new Set<Track>();
    assignment.forEach((track, index) => {
      if (!track || fed.has(track)) return;
      fed.add(track);
      if (held.has(track)) {
        track.hold();
        return;
      }
      const result = track.feed(inputs[index], now, settings);
      this.emitStateChange(track, result.change);
      if (result.velocity) velocities.set(track, result.velocity);
    });
    return velocities;
  }

  /** 参考点的帧间贪心最近邻匹配：按距离从小到大成交，每条轨迹与每个观测最多用一次 */
  private matchTracks(inputs: PreparedObservation[], now: number): Array<Track | null> {
    const maxDistance = this.settings.tracking.maxMatchDistance;
    const candidates: Array<{ cost: number; trackIndex: number; observationIndex: number }> = [];
    this.tracks.forEach((track, trackIndex) => {
      inputs.forEach((_obs, observationIndex) => {
        const distance = track.distanceTo(inputs[observationIndex].center, now);
        if (distance <= maxDistance) {
          // 已确认的轨迹比刚出现的更可信：近平局时优先给它
          candidates.push({ cost: distance + (track.confirmed ? 0 : 0.05), trackIndex, observationIndex });
        }
      });
    });
    candidates.sort((a, b) => a.cost - b.cost);
    const assignment: Array<Track | null> = inputs.map(() => null);
    const taken = new Set<Track>();
    for (const candidate of candidates) {
      const track = this.tracks[candidate.trackIndex];
      if (assignment[candidate.observationIndex] || taken.has(track)) continue;
      assignment[candidate.observationIndex] = track;
      taken.add(track);
    }
    return assignment;
  }

  /**
   * 两条轨迹各匹配到一个观测：这次分配可信吗？
   *
   * - 两只手的观测靠得很近（< overlapDistance）：无论怎么分配都只是猜测。两只手都不吃这一帧，
   *   原地保持；等它们分开，再按「到运动预测位置的距离」重新关联。半径很小，暂停只有一两帧，
   *   那时的预测误差远小于间距，分配是可靠的。
   * - 分开之后：比较「保持」与「对调」两种分配的总代价。逆着自己运动方向的分配要罚——
   *   重新关联时速度还是重叠之前的，真实的那只手只会出现在前进方向上。
   *   代价几乎打平就是歧义，同样外推等待。
   * - 标签：只在重新关联的这一刻、两只手报的左右不同且都可信时参与，用来否决与它矛盾的交换。
   */
  private resolvePair(
    a: Track,
    oa: PreparedObservation,
    b: Track,
    ob: PreparedObservation,
    now: number,
  ): PairVerdict {
    const tracking = this.settings.tracking;
    if (Math.hypot(oa.center.x - ob.center.x, oa.center.y - ob.center.y) < tracking.overlapDistance) return 'hold';
    // 另一条轨迹还没确认（第二只手刚出现）：没有可比较的两种分配，重叠检查就够了
    if (!b.confirmed) return 'keep';
    // 左右手标签只在「刚从重叠里出来」这一刻参与，而且要两只手报的不一样、都可信。
    // 原因：两手贴合之后各自退回（拍手）与互相穿过（交叉）在几何上只差一个命名，
    // 匀速外推天然偏向「穿过」，会把拍手判成交换；这种时候只有标签能作证。
    // 平时（两手分得开）几何证据压倒一切，标签完全不参与，所以检测把左右报反也不会让 id 乱跳
    const informative =
      (a.wasHeld || b.wasHeld) && oa.hand !== ob.hand && oa.handScore >= 0.7 && ob.handScore >= 0.7;
    const mismatch = (track: Track, obs: PreparedObservation) =>
      informative && obs.hand !== track.hand ? tracking.labelTieBreakDistance : 0;
    const straight =
      this.assignmentCost(a, oa, now) + this.assignmentCost(b, ob, now) + mismatch(a, oa) + mismatch(b, ob);
    const swapped =
      this.assignmentCost(a, ob, now) + this.assignmentCost(b, oa, now) + mismatch(a, ob) + mismatch(b, oa);
    if (Math.abs(straight - swapped) < tracking.ambiguityMargin) return 'hold';
    return swapped < straight ? 'swap' : 'keep';
  }

  private assignmentCost(track: Track, obs: PreparedObservation, now: number): number {
    const distance = track.distanceTo(obs.center, now);
    return track.followsMotion(obs.center) ? distance : distance + this.settings.tracking.overlapDistance;
  }

  /**
   * 聚合输出。live = 本帧有新推理；tick（live = false）只做「时间流逝」该做的事：
   * 平滑量继续收敛、陈旧数据的置信度衰减，所有需要新数据的判定（nav 增量、挥手、缩放锚点的扰动）
   * 一律不碰，沿用上一帧的结果。
   *
   * 关于 nav：dx / dy 是「每份输出一份」的增量（以 pointer 的帧间位移算出），消费方对每份输出只能施加一次，
   * 不要在渲染循环里逐帧施加——渲染帧率高于推理帧率时，同一段位移会被重复施加好几遍。
   */
  private buildOutput(now: number, velocities: Map<Track, Velocity>, live: boolean): GestureOutput {
    const settings = this.settings;
    const published = this.tracks.filter((track) => track.confirmed);
    // 先按标签、再按上一帧槽位、最后按 id 排序，保证同标签的两只手顺序稳定
    published.sort((a, b) => {
      if (a.hand !== b.hand) return a.hand === 'Left' ? -1 : 1;
      if (a.slot !== b.slot) return a.slot - b.slot;
      return a.id - b.id;
    });
    const hands: [HandFrame | null, HandFrame | null] = [null, null];
    // 契约：[0] = 左手、[1] = 右手。只有一只右手时它待在 [1]、[0] 留空；
    // 两只手标签相同（检测分不清左右）时各守上一帧的槽位，不来回跳
    const sameLabel = published.length === 2 && published[0].hand === published[1].hand;
    for (const track of published) {
      const preferred = track.hand === 'Left' ? 0 : 1;
      const keep = sameLabel && (track.slot === 0 || track.slot === 1) && !hands[track.slot];
      const index = keep ? track.slot : hands[preferred] ? 1 - preferred : preferred;
      track.slot = index;
      const frame = track.toFrame();
      const velocity = velocities.get(track);
      if (velocity) {
        frame.vx = velocity.vx;
        frame.vy = velocity.vy;
        frame.speed = velocity.speed;
      } else if (!live || !track.matched) {
        // 没有本帧的新数据（未被观测到，或只是 tick）：置信度随时间衰减，提示消费方这份数据正在变旧
        frame.confidence *= Math.exp(-(now - track.lastSeenMs) / 150);
      }
      hands[index] = frame;
    }

    /* ---------- 双手缩放 ---------- */
    const zoomCapable = published.length === 2 && published.every((track) => track.stable);
    if (zoomCapable) {
      const [first, second] = published;
      // 两手距离要按画面宽高比校正：x 按宽、y 按高归一化，16:9 下 0.1 的横向位移比纵向短 44%。
      // 不校正的话，两手从「左右并排」转成「上下叠放」时缩放比会凭空翻倍
      const distance = Math.hypot(
        (first.pointer.x - second.pointer.x) * settings.aspectRatio,
        first.pointer.y - second.pointer.y,
      );
      if (!this.zoomActive) {
        this.zoomActive = true;
        this.zoomSettled = false;
        this.zoomStartedAt = now;
        this.zoomAnchor = Math.max(settings.zoom.minAnchorDistance, distance);
        this.zoomScale = 1;
      }
      if (!this.zoomSettled) {
        // 锚点先跟着当前距离走，等滤波收敛再固定。
        // 刚被同时追踪到时，其中一只手的指针常常还在 One Euro 里滑向真实位置（第二只手刚入画、
        // 或者刚从重叠里重新关联）：这时采集的锚点会带着一段还没走完的位移，
        // 表现为两手明明没动、scale 却永远回不到 1——场景按帧间比值缩放，这一下就是用户没做的缩放。
        this.zoomAnchor = Math.max(settings.zoom.minAnchorDistance, distance);
        this.zoomScale = 1;
        // 「扰动」只认新观测。tick 不经过 beginFrame，matched 是上一帧的；若在这里把 tick 也当成扰动，
        // 两次推理之间定期 tick 就会让计时永远重新开始，锚点永远固定不下来
        const disturbed = live && published.some((track) => !track.matched || track.held || track.jumped);
        if (disturbed) this.zoomStartedAt = now;
        const elapsed = now - this.zoomStartedAt;
        // 收敛判据按当前两手距离取比例；距离太小时保底 0.0003，避免永远达不到
        const tolerance = Math.max(settings.zoom.settleRatio * distance, 0.0003);
        const converged = published.every((track) => track.isSettled(tolerance));
        if ((elapsed >= settings.zoom.settleMs && converged && !disturbed) || elapsed >= settings.zoom.settleMaxMs) {
          this.zoomSettled = true;
        }
      }
      const target = clamp(distance / this.zoomAnchor, settings.zoom.minScale, settings.zoom.maxScale);
      const dt = clamp((now - this.lastOutputTime) / 1000, 0, 0.2);
      this.zoomScale = damp(this.zoomScale, target, settings.zoom.lambda, dt);
    } else {
      this.zoomActive = false;
      this.zoomSettled = false;
      this.zoomScale = 1;
    }

    /* ---------- 单手导航 ---------- */
    // 只有一只手、没在捏合、不在双手模式、追踪稳定、且本帧有干净的新数据
    const single = published.length === 1 ? published[0] : null;
    // tick 没有新数据可言：模式沿用上一次输出的判断（stable / pinching / 双手模式在 tick 里都不会变，
    // 变的只可能是手被判定丢失，那时 single 自己就变了）
    const fresh = live
      ? Boolean(single && single.matched && !single.held && !single.jumped)
      : Boolean(single) && this.navActive;
    const ready = Boolean(single && fresh && single.stable && !single.pinching && !this.zoomActive);
    let dx = 0;
    let dy = 0;
    // tick 时 pointer 自上一次输出后没有动，算出来的增量自然是 0
    if (single && ready) {
      const rawDx = single.pointer.x - single.lastPointer.x;
      const rawDy = single.pointer.y - single.lastPointer.y;
      // 跳变帧的增量整帧丢弃；正常增量钳制，防止手快速一挥把视角甩出去
      if (Math.abs(rawDx) <= settings.tracking.jumpThreshold && Math.abs(rawDy) <= settings.tracking.jumpThreshold) {
        dx = clamp(rawDx, -settings.nav.maxDelta, settings.nav.maxDelta);
        // 横向移动时纵向增量取负会得到 -0：消费方做深比较（Object.is）或算术时它和 0 不一样，这里统一成 +0
        dy = rawDy === 0 ? 0 : -clamp(rawDy, -settings.nav.maxDelta, settings.nav.maxDelta);
      }
    }
    this.navActive = ready;

    /* ---------- 快速挥手 ---------- */
    if (live) {
      const velocity = single && ready ? velocities.get(single) : undefined;
      if (single && velocity) {
        const burst = this.burstDetector.update(velocity.vx, velocity.vy, now, true);
        if (burst) this.events.push({ type: 'burst', ...burst });
      } else {
        // 条件不满足就重新计数：捏合松开瞬间的指针弹跳凑不够连续帧数
        this.burstDetector.reset();
      }
    } else if (published.length === 0) {
      // tick 只在把手判丢了的时候才清计数：连续帧数没有跨过一次丢失延续的道理。
      // 其它 tick 一概不碰——两次推理之间被清零的话，渲染帧率高于推理帧率时永远凑不够 minFrames
      this.burstDetector.reset();
    }

    /* ---------- morphTarget ---------- */
    // 由手里最张开的那只连续驱动
    let openness = -1;
    let palmOpen = false;
    for (const hand of hands) {
      if (!hand) continue;
      // 接管还要求拇指食指没有并拢的趋势（捏合标签要三四帧才确认；捏合中的手不算张开手掌）：
      // 三指伸直、拇指食指捏拢的手型张开程度不低，但不能让它接管
      palmOpen = palmOpen || (hand.gesture === 'open' && hand.pinch < 0.2);
      openness = Math.max(openness, hand.openness);
    }
    let morphTarget: number | null = null;
    if (openness >= 0) {
      // 接管带迟滞（施密特触发），与离散手势一致：
      //  - 识别到「张开手掌」才接管（目标直接是 1，由平滑量爬上去）；
      //  - 接管期间，从握拳退出线到张开进入线之间连续可调——张开 ↔ 握拳是连续控制；
      //  - 握到握拳退出线以下交还，目标停在 0（聚合）。
      // 没接管的手停在中间地带（自然放松、指向、比 V）时不驱动，输出 null 由场景保持原状。
      // 实测这类手型的张开程度：竖大拇指 0.21、食指向上指 0.41、剪刀手 0.53；
      // 直接按张开程度映射的话，手一抬起来树就散掉一半。
      const { fistExit, openEnter } = settings.classifier;
      if (!this.morphEngaged && palmOpen) this.morphEngaged = true;
      else if (this.morphEngaged && openness < fistExit) this.morphEngaged = false;
      if (this.morphEngaged) morphTarget = this.morph.update(smoothstep(fistExit, openEnter, openness), now);
      else if (openness < fistExit) morphTarget = this.morph.update(0, now);
      this.hadHands = true;
    } else {
      if (this.hadHands) this.morphResumeUntil = now + settings.morph.resumeMs;
      this.hadHands = false;
      // 手离开超过 resumeMs 再出现算一次新的操作：要重新张开手掌才接管，不能接着上一次的半程
      if (now > this.morphResumeUntil) this.morphEngaged = false;
    }

    /* ---------- 主操作手 ---------- */
    let primary: Track | null = null;
    if (published.length === 1) primary = published[0];
    else if (published.length === 2) {
      const pinching = published.filter((track) => track.pinching);
      // 正在捏合的那只优先；否则右手
      primary = pinching.length === 1 ? pinching[0] : (published.find((track) => track.hand === 'Right') ?? published[0]);
    }
    if (primary) {
      this.pointerPosition.x = primary.pointer.x;
      this.pointerPosition.y = primary.pointer.y;
    }

    /* ---------- 事件 ---------- */
    if (published.length !== this.lastHandCount) this.events.push({ type: 'handsChange', count: published.length });
    this.lastHandCount = published.length;
    this.phaseValue = published.length > 0 ? 'tracking' : 'searching';

    // nav 增量永远以「上一次输出」为基准，所以放在最后统一推进
    for (const track of this.tracks) {
      track.lastPointer.x = track.pointer.x;
      track.lastPointer.y = track.pointer.y;
    }

    return {
      hands,
      handCount: published.length,
      morphTarget,
      nav: { active: ready, dx, dy },
      pinchZoom: { active: this.zoomActive, scale: this.zoomScale },
      pointer: {
        active: primary !== null,
        x: this.pointerPosition.x,
        y: this.pointerPosition.y,
        pinching: primary ? primary.pinching : false,
      },
      events: this.events.slice(),
    };
  }
}
