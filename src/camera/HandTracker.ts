/**
 * MediaPipe HandLandmarker 的薄封装：加载、推理、释放，以及 GPU → CPU 的自动回退。
 *
 * 隐私（必须保留的顺序）：`@mediapipe/tasks-vision` 1.x 内置了向 Google 上报使用指标的逻辑，
 * 没有开关。所以必须在 `import()` 这个库 **之前** 调用 installNetworkGuard() 接管网络，
 * 保证识别全程不出网（库在第一次上报被拒后会自己停掉）。
 *
 * 这个库只在用户真的启动摄像头时才用动态 import 加载，不进首屏包。
 */
import type { HandObservation } from '../gesture/types';
import { installNetworkGuard } from './NetworkGuard';
import { toObservations } from './observations';

export type Delegate = 'GPU' | 'CPU';

/** 创建 landmarker 的选项 */
export interface HandTrackerOptions {
  /** wasm 运行时所在目录，例如 `${BASE_URL}mediapipe/wasm`（末尾带不带斜杠都可以） */
  wasmBaseUrl: string;
  /**
   * 用 ES 模块版 wasm 运行时（vision_wasm_module_internal.js）。
   * 后台线程里必须是 true：那个版本会把 ModuleFactory / custom_dbg 挂到 globalThis 上，
   * 而经典版（vision_wasm_internal.js）依赖严格模式下的非法写法，当成模块加载会直接报错。
   */
  wasmModule?: boolean;
  /** 模型文件地址，例如 `${BASE_URL}models/hand_landmarker.task` */
  modelUrl: string;
  /** 期望的推理后端，默认 GPU */
  delegate?: Delegate;
  /** 最多追踪几只手，默认 2 */
  numHands?: number;
  /** 手掌检测置信度下限，默认 0.6 */
  minHandDetectionConfidence?: number;
  /** 「手存在」置信度下限，默认 0.6；低于它会重新触发手掌检测 */
  minHandPresenceConfidence?: number;
  /** 相邻帧手部包围框的 IoU 阈值，默认 0.5 */
  minTrackingConfidence?: number;
  /** GPU 创建失败（抛异常或超时）时自动回退到 CPU，默认 true。手动切换时传 false，才能知道 GPU 是否可用 */
  autoFallback?: boolean;
  /** 创建 landmarker 的超时（毫秒），默认 15000 */
  createTimeoutMs?: number;
}

/** 各阶段的耗时（毫秒），联调与性能定位用 */
export interface HandTrackerTimings {
  /** 动态 import（首次包含下载与解析） */
  importMs: number;
  /** 创建 landmarker（wasm 编译 + 模型加载 + 后端初始化） */
  createMs: number;
}

type VisionModule = typeof import('@mediapipe/tasks-vision');
/** HandLandmarker 的实例类型。它的构造函数是 private 的（类还是 abstract），
 *  InstanceType<> 用不了，直接取 createFromOptions 的返回类型最稳 */
type Landmarker = Awaited<ReturnType<VisionModule['HandLandmarker']['createFromOptions']>>;

/** 所有后端都创建失败时抛出，errors 按尝试顺序排列 */
export class HandTrackerCreateError extends Error {
  readonly errors: unknown[];

  constructor(errors: unknown[]) {
    super(`手部识别模型初始化失败：${errors.map((error) => describe(error)).join('；')}`);
    this.name = 'HandTrackerCreateError';
    this.errors = errors;
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

/** 动态 import 的结果。模块系统本身会缓存，这里只是保证只发起一次 */
let visionModule: Promise<VisionModule> | null = null;

function loadVisionModule(): Promise<VisionModule> {
  if (!visionModule) visionModule = import('@mediapipe/tasks-vision');
  return visionModule;
}

/**
 * 给创建过程加超时。超时后原 Promise 如果稍后才成功，立刻把创建出来的对象关掉，
 * 否则会留下一个没人用的 WebGL 上下文 / wasm 计算图。
 */
function withTimeout<T extends { close?: () => void }>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`${label}在 ${timeoutMs}ms 内没有完成`));
    }, timeoutMs);
    promise.then(
      (value) => {
        if (settled) {
          value?.close?.();
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

export class HandTracker {
  /** 推理是否在后台线程里进行：主线程推理为 false（WorkerBackend 为 true） */
  readonly threaded = false;
  /** 后台线程后端的耗时分解；主线程推理不提供 */
  readonly latencies = null;

  private landmarker: Landmarker | null;
  private lastTimestamp = -Infinity;

  private constructor(
    landmarker: Landmarker,
    readonly delegate: Delegate,
    readonly requestedDelegate: Delegate,
    private readonly numHands: number,
    readonly timings: HandTrackerTimings,
  ) {
    this.landmarker = landmarker;
  }

  /** 实际后端与期望的不同（发生了自动回退） */
  get fellBack(): boolean {
    return this.delegate !== this.requestedDelegate;
  }

  /** 是否已经 close() */
  get closed(): boolean {
    return this.landmarker === null;
  }

  /**
   * 加载 wasm 运行时与模型并创建 landmarker。
   * GPU 优先；GPU 抛异常或创建超时会自动回退 CPU（autoFallback = false 时不回退，直接抛出）。
   */
  static async create(options: HandTrackerOptions): Promise<HandTracker> {
    // 顺序不能变：先接管网络，再加载带指标上报的库
    installNetworkGuard();

    const timeoutMs = options.createTimeoutMs ?? 15000;
    const importStarted = performance.now();
    const vision = await loadVisionModule();
    const importMs = performance.now() - importStarted;

    // forVisionTasks 用 `${basePath}/vision_wasm_internal.js` 拼路径，末尾多余的斜杠去掉。
    // 第二个参数 useModule = true 时改用 vision_wasm_module_internal.js（ES 模块版，见 wasmModule 说明）
    const base = (options.wasmBaseUrl ?? '').replace(/\/+$/, '');
    const fileset = await vision.FilesetResolver.forVisionTasks(base, options.wasmModule === true);

    const requested: Delegate = options.delegate ?? 'GPU';
    const numHands = options.numHands ?? 2;
    const attempts: Delegate[] = requested === 'GPU' && options.autoFallback !== false ? ['GPU', 'CPU'] : [requested];
    const errors: unknown[] = [];

    for (const delegate of attempts) {
      const createStarted = performance.now();
      try {
        const landmarker = await withTimeout(
          vision.HandLandmarker.createFromOptions(fileset, {
            baseOptions: { modelAssetPath: options.modelUrl, delegate },
            runningMode: 'VIDEO',
            numHands,
            minHandDetectionConfidence: options.minHandDetectionConfidence ?? 0.6,
            minHandPresenceConfidence: options.minHandPresenceConfidence ?? 0.6,
            minTrackingConfidence: options.minTrackingConfidence ?? 0.5,
          }),
          timeoutMs,
          `手部识别模型（${delegate}）初始化`,
        );
        return new HandTracker(landmarker, delegate, requested, numHands, {
          importMs,
          createMs: performance.now() - createStarted,
        });
      } catch (error) {
        errors.push(error);
      }
    }
    throw new HandTrackerCreateError(errors);
  }

  /**
   * 对一帧视频做推理，返回最多 numHands 只手的原始检测。
   * timestamp 必须严格递增，这里兜底保证（相同或倒退时自动 +1）。
   * video 还没有可用画面时返回空数组。
   */
  detect(video: HTMLVideoElement, timestampMs: number): HandObservation[] {
    // HAVE_CURRENT_DATA 以下时画面还没解码出来，推理没有意义
    if (!video || video.readyState < 2 || video.videoWidth === 0) return [];
    return this.detectSource(video, timestampMs);
  }

  /**
   * 对任意图像源做推理（<video>、ImageBitmap、OffscreenCanvas 都行）。
   * 后台线程版本拿到的是一张已经截好的位图，没有 readyState / videoWidth 可查，
   * 就绪判断由调用方负责。
   */
  detectSource(source: TexImageSource, timestampMs: number): HandObservation[] {
    const landmarker = this.landmarker;
    if (!landmarker || !source) return [];

    const timestamp = Number.isFinite(timestampMs) && timestampMs > this.lastTimestamp ? timestampMs : this.lastTimestamp + 1;
    this.lastTimestamp = timestamp;
    const result = landmarker.detectForVideo(source, timestamp);
    return toObservations(result, this.numHands);
  }

  /** 释放 wasm 计算图与 GPU 资源。可重复调用 */
  close(): void {
    const landmarker = this.landmarker;
    this.landmarker = null;
    if (!landmarker) return;
    try {
      landmarker.close();
    } catch {
      // 已被释放过：忽略
    }
  }
}
