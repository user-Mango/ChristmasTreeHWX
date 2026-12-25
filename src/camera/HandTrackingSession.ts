/**
 * 手部追踪会话：把 <video> + 推理后端 + GestureController 串成一个与渲染循环解耦的识别循环。
 *
 * 推理后端有两种，接口一致、可以随时互换：
 *  - 后台线程（WorkerBackend，默认）：推理在 Worker 里跑，主线程只截一帧位图交过去。
 *    单次推理十几到几十毫秒完全不占主线程，渲染不会因为识别而掉帧；
 *  - 主线程（HandTracker）：环境不支持 Worker、或它起不来时退回。这时推理同步阻塞主线程。
 *
 * 调度策略：
 *  - 优先用 requestVideoFrameCallback（每个新摄像头帧触发一次），没有时退回 setInterval(33ms)；
 *  - 最高约 30Hz：推理比帧率更频繁没有意义，只会抢主线程；
 *  - 后台线程后端：上一帧还没回来就丢掉这一帧，绝不排队（排队只会让手势延迟越积越大）；
 *  - 动态降级：单次推理的滑动平均超过 45ms 就隔帧推理（超过 90ms 每 3 帧一次），恢复后自动升回；
 *  - 页面隐藏时暂停。
 *
 * 手的丢失不依赖「下一次推理」：会话里有一个 50ms 的看门狗，当视频帧停了（摄像头被夺走、画面卡住、
 * 刚从后台回来）就驱动 controller.tick()，让手在 180ms 内体面地离开并发出 pinchEnd / handsChange。
 * 推理正常进行时看门狗什么都不做。
 *
 * 关于首帧预热与统计（真机实测的结论）：新建 landmarker 后的第一次推理远慢于之后的（GPU 要编译着色器、
 * 分配缓冲，实测一台 Arc 显卡的机器上约 3.5 秒，之后单帧约 10ms）。所以
 *  - 预热完成之前阶段保持 loading：这时模型其实还没准备好，「正在找手」并不属实；
 *  - 第一次推理不计入统计、也不参与降档判断（单独记在 warmupMs）；
 *  - 之后耗时取中位数、帧率只看最近 1 秒：运行中偶发的一次卡顿（比如第一次检测到手时子图才真正跑起来）
 *    不会把读数带偏、更不会让识别莫名其妙地降到每 3 帧一次。
 */
import type { GestureOutput, HandObservation, TrackerPhase } from '../gesture/types';
import { GestureController, type GestureControllerOptions } from '../gesture/GestureController';
import { HandTracker, type Delegate, type HandTrackerOptions, type HandTrackerTimings } from './HandTracker';
import { WorkerBackend, type BackendLatency } from './WorkerBackend';

export interface SessionOptions {
  video: HTMLVideoElement;
  wasmBaseUrl: string;
  modelUrl: string;
  /** 期望的推理后端，默认 GPU（失败自动回退 CPU，实际使用的通过 onDelegate 通知） */
  delegate?: Delegate;
  /** 每次推理后输出的聚合结果 */
  onOutput: (output: GestureOutput) => void;
  onPhase?: (phase: TrackerPhase) => void;
  onDelegate?: (delegate: Delegate) => void;
  /** 推理或初始化出错时调用（已自动尝试恢复，恢复失败时阶段会回到 off） */
  onError?: (error: unknown) => void;
  /** 每次推理的原始检测（录制 / 调试用）。坐标是未镜像的原始画面坐标 */
  onObservations?: (observations: HandObservation[], timestampMs: number) => void;
  /** 每次推理的耗时（联调 / 性能分析用）。预热的那一次也在这里报告，warmup = true */
  onInference?: (info: InferenceInfo) => void;
  /** 传给 MediaPipe 的其余选项（手数、置信度、创建超时） */
  tracker?: Pick<
    HandTrackerOptions,
    'numHands' | 'minHandDetectionConfidence' | 'minHandPresenceConfidence' | 'minTrackingConfidence' | 'createTimeoutMs'
  >;
  /** 手势控制器的配置（阈值、滤波等） */
  gesture?: GestureControllerOptions;
  /** 推理帧率上限，默认 30 */
  maxFps?: number;
  /** 单次推理滑动平均超过它（毫秒）就隔帧推理，默认 45 */
  slowInferenceMs?: number;
  /**
   * 推理后端：'auto'（默认，优先后台线程，起不来就退回主线程）、'worker'（强制后台线程，失败即抛出）、
   * 'inline'（强制主线程）。?tracker=inline 用的就是这个。
   */
  backend?: 'auto' | 'worker' | 'inline';
}

/** 两个后端共有的接口：HandTracker（主线程）与 WorkerBackend（后台线程） */
type InferenceEngine = HandTracker | WorkerBackend;

/** 单次推理的耗时信息（onInference 的参数） */
export interface InferenceInfo {
  /** 这次推理开始的时刻（performance.now() 时钟） */
  at: number;
  /** 同步执行的耗时（毫秒）。预热的那一次可能长达数秒，期间主线程被占着 */
  elapsedMs: number;
  /** 是否为新建 landmarker 之后的第一次推理（预热） */
  warmup: boolean;
}

/** 看门狗间隔。要保证手在 150～250ms 内离开：180ms 判定 + 最多 50ms 的延迟 */
const WATCHDOG_INTERVAL_MS = 50;
/** 超过这么久没有新的视频帧就认为画面停了，交给 controller.tick() 处理超时 */
const STALL_MS = 150;
/** 参与统计的推理次数上限 */
const INFERENCE_WINDOW = 30;
/** 帧率只看最近这么久（毫秒）：一次几秒的卡顿之后，读数 1 秒内就恢复 */
const FPS_WINDOW_MS = 1000;
/** 帧率门禁容忍的抖动上限（毫秒），见 frameDue */
const FPS_JITTER_MS = 6;
/** 连续失败这么多次就重建 landmarker（GPU 出问题时会自动落到 CPU） */
const FAILURE_LIMIT = 3;

export class HandTrackingSession {
  readonly controller: GestureController;

  private readonly options: SessionOptions;
  private readonly maxFps: number;
  private readonly slowInferenceMs: number;
  private engine: InferenceEngine | null = null;
  private requestedDelegate: Delegate;
  /** 后台线程后端：已派发但还没回来的一帧（同一时刻只允许一帧在飞） */
  private inFlight = false;
  /** start / stop / 切换后端的代数：作废过期的异步结果 */
  private generation = 0;
  private isActive = false;
  private loading = false;
  private recovering = false;
  private frameCallbackId: number | null = null;
  private intervalId: ReturnType<typeof setInterval> | null = null;
  private watchdogId: ReturnType<typeof setInterval> | null = null;
  /** 最近一次看到新视频帧的时刻 */
  private lastFrameTime = NaN;
  private lastInferenceAt = NaN;
  /** 推理帧率网格上的下一格（见 frameDue） */
  private nextInferenceAt = Number.NEGATIVE_INFINITY;
  private lastTimestamp = -Infinity;
  private lastVideoTime = -1;
  private frameParity = 0;
  private strideValue = 1;
  private consecutiveFailures = 0;
  private readonly inferenceTimes: number[] = [];
  private readonly inferenceStamps: number[] = [];
  private inferenceFpsValue = 0;
  private inferenceMsValue = 0;
  /** 当前 landmarker 是否已经完成第一次推理（预热） */
  private warmedUp = false;
  private warmupMsValue: number | null = null;
  private phaseValue: TrackerPhase = 'off';
  private videoWidth = 0;
  private videoHeight = 0;
  private lastEmittedHandCount = 0;
  private timings: HandTrackerTimings | null = null;

  constructor(options: SessionOptions) {
    this.options = options;
    this.requestedDelegate = options.delegate ?? 'GPU';
    this.maxFps = options.maxFps && options.maxFps > 0 ? options.maxFps : 30;
    this.slowInferenceMs = options.slowInferenceMs ?? 45;
    this.controller = new GestureController(options.gesture);
  }

  /** 加载模型并开始识别循环 */
  static async start(options: SessionOptions): Promise<HandTrackingSession> {
    const session = new HandTrackingSession(options);
    await session.start();
    return session;
  }

  /** 实际使用的推理后端（加载完成前是期望值） */
  get delegate(): Delegate {
    return this.engine?.delegate ?? this.requestedDelegate;
  }

  /** 推理是否真的在后台线程里进行 */
  get threaded(): boolean {
    return this.engine?.threaded ?? false;
  }

  /** 当前后端实例（后台线程时带 latencies，性能测量脚本会读它） */
  get backend(): InferenceEngine | null {
    return this.engine;
  }

  /** 后台线程后端的耗时分解；主线程推理时为 null */
  get latencies(): readonly BackendLatency[] | null {
    return this.engine?.latencies ?? null;
  }

  /** 实际后端是否与期望的不同（自动回退到了 CPU） */
  get fellBack(): boolean {
    return this.engine?.fellBack ?? false;
  }

  /** 实际推理帧率（最近 1 秒内的推理） */
  get inferenceFps(): number {
    return this.inferenceFpsValue;
  }

  /** 单次推理耗时（毫秒）：最近 30 次（至多最近 1 秒）的中位数，不含预热 */
  get inferenceMs(): number {
    return this.inferenceMsValue;
  }

  /** 新建 landmarker 后第一次推理（预热）的耗时（毫秒）；还没预热时为 null */
  get warmupMs(): number | null {
    return this.warmupMsValue;
  }

  /** 当前隔帧步长：1 = 每帧，2 = 隔帧，3 = 每 3 帧 */
  get stride(): number {
    return this.strideValue;
  }

  get running(): boolean {
    return this.isActive;
  }

  /** 模型加载各阶段耗时（毫秒） */
  get loadTimings(): HandTrackerTimings | null {
    return this.timings;
  }

  get videoSize(): { width: number; height: number } {
    return { width: this.videoWidth, height: this.videoHeight };
  }

  /** 加载模型并开始循环。stop() 之后可以再次调用 */
  async start(): Promise<void> {
    if (this.isActive || this.loading) return;
    const generation = ++this.generation;
    this.loading = true;
    this.setPhase('loading');
    try {
      const engine = await this.createEngine(this.requestedDelegate, true);
      if (generation !== this.generation) {
        // 加载期间被 stop()：不要把模型留在内存里
        engine.close();
        throw new Error('手势识别会话在加载期间被停止');
      }
      this.engine = engine;
      this.timings = engine.timings;
      this.resetStatistics();
      this.loading = false;
      this.isActive = true;
      this.lastTimestamp = -Infinity;
      // 退路（setInterval）只在画面时间变化时推理：从当前时间起算，启动后的第一拍不会白跑一次
      this.lastVideoTime = Number.isFinite(this.video.currentTime) ? this.video.currentTime : -1;
      this.syncVideoSize();
      this.options.onDelegate?.(engine.delegate);
      this.options.onOutput(this.controller.output);
      // 第一帧到来之前不让看门狗误判为「画面停了」
      this.lastFrameTime = performance.now();
      this.scheduleFrame();
      this.watchdogId = setInterval(this.onWatchdog, WATCHDOG_INTERVAL_MS);
      document.addEventListener('visibilitychange', this.onVisibilityChange);
      this.syncPhase();
    } catch (error) {
      this.loading = false;
      if (generation === this.generation) this.setPhase('off');
      throw error;
    }
  }

  /**
   * 取消循环、关闭 landmarker；之后可以再次 start()。
   * 没在运行（也没在加载）时什么都不做：重复调用不会多推一份复位输出
   */
  async stop(): Promise<void> {
    if (!this.isActive && !this.loading) return;
    this.isActive = false;
    this.loading = false;
    this.generation++;
    this.cancelFrameLoop();
    this.stopWatchdog();
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    const engine = this.engine;
    this.engine = null;
    this.inFlight = false;
    engine?.close();
    this.resetStatistics();
    // 带着 pinchEnd / handsChange 的空输出，场景才能把手松开
    this.controller.reset();
    this.setPhase('off');
    this.options.onOutput(this.controller.output);
    this.lastEmittedHandCount = 0;
  }

  /**
   * 手动切换推理后端。失败时会抛出（会话继续用原来的后端运行）。
   * 会话尚未启动时只记录期望值，下次 start() 生效。
   */
  async switchDelegate(delegate: Delegate): Promise<void> {
    this.requestedDelegate = delegate;
    if (!this.isActive) return;
    if (this.recovering) throw new Error('识别正在恢复中，请稍后再切换');
    const generation = this.generation;
    this.cancelFrameLoop();
    this.setPhase('loading');
    try {
      // 手动切换不自动回退：调用方需要知道想要的后端到底能不能用
      const engine = await this.createEngine(delegate, false);
      if (generation !== this.generation) {
        engine.close();
        return;
      }
      this.engine?.close();
      this.engine = engine;
      this.inFlight = false;
      this.timings = engine.timings;
      this.resetStatistics();
      this.options.onDelegate?.(engine.delegate);
    } finally {
      if (this.isActive) {
        this.lastFrameTime = performance.now();
        this.scheduleFrame();
        this.syncPhase();
      }
    }
  }

  /* ------------------------------------- 识别循环 ------------------------------------- */

  /** 创建一个推理后端：优先后台线程，起不来时按配置退回主线程 */
  private async createEngine(delegate: Delegate, autoFallback: boolean): Promise<InferenceEngine> {
    const mode = this.options.backend ?? 'auto';
    const options: HandTrackerOptions = { ...this.trackerOptions(delegate), autoFallback };
    if (mode !== 'inline' && typeof Worker === 'function') {
      try {
        return await WorkerBackend.create(options);
      } catch (error) {
        if (mode === 'worker') throw error;
        // 后台线程起不来（浏览器不支持、CSP 拦了、显卡上下文冲突）：退回主线程，功能不受影响
        console.warn('[手势识别] 后台线程不可用，改在主线程推理：', error);
      }
    }
    return HandTracker.create(options);
  }

  private trackerOptions(delegate: Delegate = this.requestedDelegate): HandTrackerOptions {
    const { wasmBaseUrl, modelUrl, tracker } = this.options;
    return {
      wasmBaseUrl,
      modelUrl,
      delegate,
      numHands: tracker?.numHands,
      minHandDetectionConfidence: tracker?.minHandDetectionConfidence,
      minHandPresenceConfidence: tracker?.minHandPresenceConfidence,
      minTrackingConfidence: tracker?.minTrackingConfidence,
      createTimeoutMs: tracker?.createTimeoutMs,
    };
  }

  private scheduleFrame(): void {
    if (!this.isActive) return;
    if (typeof this.video.requestVideoFrameCallback === 'function') {
      this.frameCallbackId = this.video.requestVideoFrameCallback(this.onVideoFrame);
    } else if (this.intervalId === null) {
      this.intervalId = setInterval(this.onIntervalTick, 1000 / this.maxFps);
    }
  }

  private cancelFrameLoop(): void {
    if (this.frameCallbackId !== null && typeof this.video.cancelVideoFrameCallback === 'function') {
      this.video.cancelVideoFrameCallback(this.frameCallbackId);
    }
    this.frameCallbackId = null;
    if (this.intervalId !== null) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
  }

  private stopWatchdog(): void {
    if (this.watchdogId !== null) {
      clearInterval(this.watchdogId);
      this.watchdogId = null;
    }
  }

  private get video(): HTMLVideoElement {
    return this.options.video;
  }

  /** requestVideoFrameCallback：每个新摄像头帧一次 */
  private onVideoFrame = (): void => {
    this.frameCallbackId = null;
    if (!this.isActive) return;
    this.lastFrameTime = performance.now();
    this.infer();
    this.scheduleFrame();
  };

  /** 没有 requestVideoFrameCallback 时的退路：只在 currentTime 变化时推理 */
  private onIntervalTick = (): void => {
    if (!this.isActive) return;
    const time = this.video.currentTime;
    if (!(time > this.lastVideoTime)) return;
    this.lastVideoTime = time;
    this.lastFrameTime = performance.now();
    this.infer();
  };

  private infer(): void {
    const engine = this.engine;
    const video = this.video;
    if (!engine || document.hidden) return;
    if (video.readyState < 2 || video.videoWidth === 0) return;

    const now = performance.now();
    if (!this.frameDue(now)) return;
    // 动态降级：推理太慢时隔帧，把中间的帧让给渲染循环
    if (this.strideValue > 1 && (this.frameParity = (this.frameParity + 1) % this.strideValue) !== 0) return;
    // 后台线程后端：上一帧还没回来就丢掉这一帧。排队只会让手势延迟越积越大
    if (engine.threaded && this.inFlight) return;

    this.syncVideoSize();
    // performance.now() 单调递增；+1 兜底，MediaPipe 要求 timestamp 严格递增
    const timestamp = Math.max(now, this.lastTimestamp + 1);
    this.lastTimestamp = timestamp;
    this.lastInferenceAt = now;
    const minInterval = 1000 / this.maxFps;
    // 推理之后理想网格上的下一格：帧来晚了就把网格往后挪，来早了（容忍范围内）不往前挪
    this.nextInferenceAt = Math.max(this.nextInferenceAt + minInterval, now + minInterval - fpsJitterMs(this.maxFps));

    let outcome: HandObservation[] | Promise<HandObservation[]>;
    try {
      outcome = engine.detect(video, timestamp);
    } catch (error) {
      this.handleInferenceError(error);
      return;
    }

    if (outcome instanceof Promise) {
      this.inFlight = true;
      outcome.then(
        (observations) => {
          this.inFlight = false;
          // 期间换了后端 / 被 stop()：这份结果已经没有意义
          if (this.engine !== engine) return;
          this.completeInference(observations, now, performance.now(), timestamp);
        },
        (error: unknown) => {
          this.inFlight = false;
          if (this.engine !== engine) return;
          this.handleInferenceError(error);
        },
      );
      return;
    }

    this.completeInference(outcome, now, performance.now(), timestamp);
  }

  /** 一帧推理结束后的收尾：统计、观测回调、控制器更新、阶段同步。同步 / 异步后端共用 */
  private completeInference(observations: HandObservation[], startedAt: number, finished: number, timestamp: number): void {
    this.consecutiveFailures = 0;
    // 新建 landmarker 后的第一次推理是预热（着色器编译、缓冲分配）：只记录，不进统计、不参与降档
    const warmup = !this.warmedUp;
    if (warmup) {
      this.warmedUp = true;
      this.warmupMsValue = finished - startedAt;
    } else {
      this.recordInference(startedAt, finished - startedAt);
    }
    this.options.onInference?.({ at: startedAt, elapsedMs: finished - startedAt, warmup });
    this.options.onObservations?.(observations, timestamp);
    this.emit(this.controller.update(observations, finished));
    this.syncPhase();
  }

  /**
   * 帧率上限（含抖动容忍）：这一帧要不要推理。
   *
   * 不能简单用「距上次推理 ≥ 1000/maxFps」做门禁。真机实测：30fps 的摄像头，帧间隔在 33ms 附近抖动，
   * 略早于 33ms 的帧全被判成「太早」而跳过，下一帧又接着跳——实际推理只剩 15~20fps。
   * 这里容忍几毫秒的抖动，同时用「理想网格」兜底：高频摄像头（60 / 100Hz）仍然被压在 maxFps 附近，
   * 不会因为容忍抖动而超过上限（最坏情况是摄像头本身略快于 maxFps，那就按它的实际帧率来）。
   */
  private frameDue(now: number): boolean {
    if (Number.isNaN(this.lastInferenceAt)) return true;
    const minInterval = 1000 / this.maxFps;
    const tolerance = fpsJitterMs(this.maxFps);
    return now - this.lastInferenceAt >= minInterval - tolerance && now >= this.nextInferenceAt - tolerance;
  }

  private recordInference(at: number, elapsedMs: number): void {
    this.inferenceTimes.push(elapsedMs);
    this.inferenceStamps.push(at);
    // 帧率只看最近 1 秒：窗口里若留着一次几秒的卡顿，读数要过很久才恢复（耗时样本跟着一起出窗，保持对齐）
    while (this.inferenceStamps.length > 2 && at - this.inferenceStamps[0] > FPS_WINDOW_MS) {
      this.inferenceTimes.shift();
      this.inferenceStamps.shift();
    }
    if (this.inferenceTimes.length > INFERENCE_WINDOW) {
      this.inferenceTimes.shift();
      this.inferenceStamps.shift();
    }
    // 取中位数而不是平均：偶发的一次卡顿不会把读数带偏，更不会让降档判断误触发
    this.inferenceMsValue = median(this.inferenceTimes);

    const first = this.inferenceStamps[0];
    const last = this.inferenceStamps[this.inferenceStamps.length - 1];
    this.inferenceFpsValue = last > first ? ((this.inferenceStamps.length - 1) * 1000) / (last - first) : 0;

    // 步长带迟滞：慢了降档容易，恢复后升档要明显变快，避免在阈值附近来回切
    const slow = this.slowInferenceMs;
    if (this.strideValue === 1 && this.inferenceMsValue > slow) this.strideValue = 2;
    else if (this.strideValue === 2 && this.inferenceMsValue > slow * 2) this.strideValue = 3;
    else if (this.strideValue === 3 && this.inferenceMsValue < slow * 1.6) this.strideValue = 2;
    else if (this.strideValue === 2 && this.inferenceMsValue < slow * 0.8) this.strideValue = 1;
  }

  /** 每次（重新）创建 landmarker 之后调用：统计与预热状态一起归零 */
  private resetStatistics(): void {
    this.inferenceTimes.length = 0;
    this.inferenceStamps.length = 0;
    this.inferenceFpsValue = 0;
    this.inferenceMsValue = 0;
    this.strideValue = 1;
    this.frameParity = 0;
    this.consecutiveFailures = 0;
    this.lastInferenceAt = NaN;
    this.nextInferenceAt = Number.NEGATIVE_INFINITY;
    this.warmedUp = false;
    this.warmupMsValue = null;
    this.inFlight = false;
  }

  /** 把画面宽高比交给控制器（只影响双手缩放时两手距离的算法） */
  private syncVideoSize(): void {
    const { videoWidth, videoHeight } = this.video;
    if (videoWidth === this.videoWidth && videoHeight === this.videoHeight) return;
    if (!(videoWidth > 0 && videoHeight > 0)) return;
    this.videoWidth = videoWidth;
    this.videoHeight = videoHeight;
    this.controller.setAspectRatio(videoWidth / videoHeight);
  }

  private handleInferenceError(error: unknown): void {
    this.consecutiveFailures++;
    this.options.onError?.(error);
    // GPU 上下文丢失、wasm 崩溃这类错误连续出现时，重建 landmarker（GPU 仍不行会自动落到 CPU）
    if (this.consecutiveFailures >= FAILURE_LIMIT) void this.recover();
  }

  private async recover(): Promise<void> {
    if (this.recovering || !this.isActive) return;
    this.recovering = true;
    const generation = this.generation;
    this.cancelFrameLoop();
    this.setPhase('loading');
    try {
      const engine = await this.createEngine(this.requestedDelegate, true);
      if (generation !== this.generation) {
        engine.close();
        return;
      }
      this.engine?.close();
      this.engine = engine;
      this.inFlight = false;
      this.resetStatistics();
      this.options.onDelegate?.(engine.delegate);
    } catch (error) {
      // 重建也失败：停下来并通知。摄像头本身由调用方管理
      this.isActive = false;
      // 触发重建的那一帧在 infer() 返回后又注册了一次帧回调，这里要一并取消
      this.cancelFrameLoop();
      this.stopWatchdog();
      this.controller.reset();
      this.options.onOutput(this.controller.output);
      this.setPhase('off');
      this.options.onError?.(error);
    } finally {
      this.recovering = false;
      if (this.isActive) {
        this.lastFrameTime = performance.now();
        this.scheduleFrame();
        this.syncPhase();
      }
    }
  }

  /** 看门狗：视频帧停了的时候由它推进 controller 的超时逻辑 */
  private onWatchdog = (): void => {
    if (!this.isActive || !this.engine || this.recovering || document.hidden) return;
    const now = performance.now();
    if (now - this.lastFrameTime < STALL_MS) return;
    this.emit(this.controller.tick(now), true);
    this.syncPhase();
  };

  private onVisibilityChange = (): void => {
    if (document.hidden || !this.isActive) return;
    // 回到前台：先把离开期间残留的手处理掉（手离开了就要发 pinchEnd），再让识别循环继续
    const now = performance.now();
    this.emit(this.controller.tick(now), true);
    this.syncPhase();
    this.lastFrameTime = now;
  };

  /** 输出给消费方。onlyIfChanged 用于看门狗：没有事件、手数也没变时不重复推送 */
  private emit(output: GestureOutput, onlyIfChanged = false): void {
    const changed = output.events.length > 0 || output.handCount !== this.lastEmittedHandCount;
    this.lastEmittedHandCount = output.handCount;
    if (!onlyIfChanged || changed) this.options.onOutput(output);
  }

  private currentPhase(): TrackerPhase {
    if (this.loading || this.recovering) return 'loading';
    if (!this.isActive) return 'off';
    // 第一次推理（预热）还没跑完：模型其实还没准备好，对用户来说仍是「正在加载」
    if (!this.warmedUp) return 'loading';
    // 控制器还没收到过观测时是 off，对用户来说就是「正在找手」
    return this.controller.phase === 'off' ? 'searching' : this.controller.phase;
  }

  private syncPhase(): void {
    this.setPhase(this.currentPhase());
  }

  private setPhase(phase: TrackerPhase): void {
    if (phase === this.phaseValue) return;
    this.phaseValue = phase;
    this.options.onPhase?.(phase);
  }
}

/** 中位数（样本数为偶数时取中间两个的平均）。样本为空时为 0 */
function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** 帧率门禁容忍的抖动（毫秒）：6ms，或帧间隔的 20%，取小 */
function fpsJitterMs(maxFps: number): number {
  return Math.min(FPS_JITTER_MS, (1000 / maxFps) * 0.2);
}
