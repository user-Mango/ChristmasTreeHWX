/**
 * 摄像头层：CameraManager（生命周期 / 状态广播 / 彻底释放）、HandTracker（加载、GPU → CPU 回退、
 * 结果映射）、HandTrackingSession（识别循环、帧率上限、动态降级、看门狗、可见性、停止与切换后端）。
 *
 * 全部在 Node 里跑：DOM、摄像头、MediaPipe 都是假的（vi.mock / 假对象），不触碰真实设备。
 * 真实摄像头的实测在联调页（dev/gesture.html）里做。
 *
 * 模块 mock 的两个注意点：
 *  - vi.mock 的模块实例在整个文件里是同一个（vi.resetModules 不会重建 mock）。所以用例里改过的
 *    mock 实现要在用例结束后恢复默认（resetVisionMocks），否则会泄漏到下一个用例；
 *  - 源码模块（含 HandTracker 里缓存的那一次动态 import）在每个用例前 resetModules，都是新的。
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { HandLandmarker } from '@mediapipe/tasks-vision';
import { mulberry32, type Rng } from '../../src/core/math';
import { CAMERA_STATUS_ZH, type CameraStatus } from '../../src/camera/types';
import type { CameraManagerError } from '../../src/camera/CameraManager';
import { POSE, synthHand } from '../helpers/syntheticHand';
import type { GestureOutput, HandObservation } from '../../src/gesture/types';

/** 不带噪声的合成手也要传一个随机源（不会被用到） */
const FIXED_RNG: Rng = mulberry32(20261206);

/** 记录「接管网络」与「加载库」的先后顺序 */
const order: string[] = [];
/** 当前 fake landmarker 的 detectForVideo 实现（null = 画面里没有手） */
let detectImpl: (() => unknown) | null = null;
/** 创建出来的所有 fake landmarker，按创建顺序 */
const landmarkers: HandLandmarker[] = [];

const emptyResult = (): { landmarks: never[][]; worldLandmarks: never[][]; handedness: never[][] } => ({
  landmarks: [],
  worldLandmarks: [],
  handedness: [],
});

/** fake landmarker：detectForVideo 的行为由 detectImpl 决定 */
function fakeLandmarker(delegate: string): HandLandmarker {
  const landmarker = {
    delegate,
    close: vi.fn(),
    detectForVideo: vi.fn(() => (detectImpl ? detectImpl() : emptyResult())),
  };
  landmarkers.push(landmarker as unknown as HandLandmarker);
  return landmarker as unknown as HandLandmarker;
}

const defaultCreate = async (_fileset: unknown, config: { baseOptions: { delegate: string } }): Promise<HandLandmarker> =>
  fakeLandmarker(config.baseOptions.delegate);
const defaultForVisionTasks = async (base: string): Promise<{ base: string }> => ({ base });

vi.mock('../../src/camera/NetworkGuard', () => ({
  installNetworkGuard: vi.fn(() => {
    order.push('guard');
    return () => {};
  }),
}));

vi.mock('@mediapipe/tasks-vision', () => {
  // 模块工厂在第一次 import 时才执行：把它发生的时刻记下来
  order.push('import');
  return {
    FilesetResolver: { forVisionTasks: vi.fn(defaultForVisionTasks) },
    HandLandmarker: { createFromOptions: vi.fn(defaultCreate) },
  };
});

let createMock: Mock | null = null;
let filesetMock: Mock | null = null;

/** 取 MediaPipe 的 mock 实例。第一次调用会触发模块工厂 */
async function visionMocks(): Promise<{ createFromOptions: Mock; forVisionTasks: Mock }> {
  const vision = await import('@mediapipe/tasks-vision');
  createMock ??= vi.mocked(vision.HandLandmarker.createFromOptions) as Mock;
  filesetMock ??= vi.mocked(vision.FilesetResolver.forVisionTasks) as Mock;
  return { createFromOptions: createMock, forVisionTasks: filesetMock };
}

/** 恢复 mock 的默认实现（每个用例之后） */
function resetVisionMocks(): void {
  createMock?.mockReset();
  createMock?.mockImplementation(defaultCreate);
  filesetMock?.mockReset();
  filesetMock?.mockImplementation(defaultForVisionTasks);
}

/* --------------------------------- 假的浏览器环境 --------------------------------- */

type Listener = () => void;

/** 一个最小的 EventTarget：记录监听器，测试可以手动触发事件 */
function makeTarget<T extends object>(extra: T = {} as T) {
  const listeners = new Map<string, Set<Listener>>();
  return {
    ...extra,
    addEventListener: (type: string, listener: Listener) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(listener);
    },
    removeEventListener: (type: string, listener: Listener) => {
      listeners.get(type)?.delete(listener);
    },
    fire: (type: string) => {
      for (const listener of [...(listeners.get(type) ?? [])]) listener();
    },
    listenerCount: (type: string) => listeners.get(type)?.size ?? 0,
  };
}

function makeTrack() {
  return makeTarget({ readyState: 'live', stop: vi.fn() });
}

function makeStream(track = makeTrack()) {
  return { track, getVideoTracks: () => [track], getTracks: () => [track] };
}

type FakeVideo = ReturnType<typeof makeTarget> & {
  muted: boolean;
  playsInline: boolean;
  readyState: number;
  srcObject: unknown;
  videoWidth: number;
  videoHeight: number;
  currentTime: number;
  pause: ReturnType<typeof vi.fn>;
  load: ReturnType<typeof vi.fn>;
  play: ReturnType<typeof vi.fn>;
};

function makeVideo(): FakeVideo {
  return makeTarget({
    muted: false,
    playsInline: false,
    readyState: 0,
    srcObject: null,
    videoWidth: 640,
    videoHeight: 480,
    currentTime: 0,
    pause: vi.fn(),
    load: vi.fn(),
    play: vi.fn(() => Promise.resolve()),
  });
}

/** 让出一个宏任务（真实定时器），等 start() 里 await 之后的同步代码跑完 */
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

const asVideo = (video: unknown): HTMLVideoElement => video as HTMLVideoElement;

const namedError = (name: string, message = name): Error => Object.assign(new Error(message), { name });

/** MediaPipe 返回的一帧结果（输入已经是契约里的 HandObservation） */
function frameResult(observations: HandObservation[]) {
  return {
    landmarks: observations.map((observation) => observation.landmarks),
    worldLandmarks: observations.map((observation) => observation.worldLandmarks),
    handedness: observations.map((observation) => [{ categoryName: observation.handedness, score: observation.handednessScore }]),
  };
}

/* --------------------------------- 假时钟 --------------------------------- */

let now = 1000;
/** performance.now() 由 now 给出；定时器交给 vi 的假定时器。两者一起推进 */
const advance = async (ms: number): Promise<void> => {
  now += ms;
  await vi.advanceTimersByTimeAsync(ms);
};
/** 在假定时器下让微任务与 0ms 定时器跑完 */
const settle = async (): Promise<void> => {
  await vi.advanceTimersByTimeAsync(0);
};

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  resetVisionMocks();
  order.length = 0;
  landmarkers.length = 0;
  detectImpl = null;
  now = 1000;
});

afterEach(() => {
  resetVisionMocks();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/* ----------------------------------- CameraManager ----------------------------------- */

describe('CameraManager · 生命周期', () => {
  let getUserMedia: ReturnType<typeof vi.fn>;
  let resolveStream: ((stream: ReturnType<typeof makeStream>) => void) | null = null;

  beforeEach(() => {
    getUserMedia = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveStream = resolve;
        }),
    );
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
    vi.stubGlobal('window', { setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms), clearTimeout });
  });

  /** 打开摄像头并让 getUserMedia 返回（停在「等待首帧」） */
  const open = async (video: FakeVideo, stream = makeStream()) => {
    const { CameraManager } = await import('../../src/camera/CameraManager');
    const manager = new CameraManager(asVideo(video));
    const statuses: CameraStatus[] = [];
    const messages: string[] = [];
    manager.onStatus((info) => {
      statuses.push(info.status);
      messages.push(info.message);
    });
    const starting = manager.start();
    expect(manager.status).toBe('starting');
    resolveStream!(stream);
    await flush();
    return { manager, starting, statuses, messages, stream };
  };

  it('正常启动：idle → starting → streaming，视频静音内联，约束为 640×480 前置、无音频', async () => {
    const video = makeVideo();
    const { manager, starting, statuses, messages } = await open(video);
    expect(video.muted).toBe(true);
    expect(video.playsInline).toBe(true);
    expect(video.play).toHaveBeenCalledTimes(1);
    // 等到首帧才算启动完成
    expect(manager.active).toBe(false);
    video.readyState = 4;
    video.fire('loadeddata');
    await starting;
    expect(manager.status).toBe('streaming');
    expect(manager.active).toBe(true);
    expect(statuses).toEqual(['starting', 'streaming']);
    expect(messages).toEqual([CAMERA_STATUS_ZH.starting, CAMERA_STATUS_ZH.streaming]);
    expect(getUserMedia).toHaveBeenCalledWith({
      video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } },
      audio: false,
    });
    // 已经在出画面：再次 start 不会重新申请
    await manager.start();
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    // 首帧已经就绪时不再等待事件
    const again = makeVideo();
    again.readyState = 4;
    const second = await open(again);
    await second.starting;
    expect(second.manager.status).toBe('streaming');
  });

  it('指定摄像头：约束里只认 deviceId（不再带 facingMode）；运行中改设备不影响当前的流，下次启动生效', async () => {
    // 真机实测时发现：有的机器默认摄像头是虚拟设备（DroidCam），画面里不是真实镜头，必须能指定
    const { CameraManager } = await import('../../src/camera/CameraManager');
    const video = makeVideo();
    const manager = new CameraManager(asVideo(video), { deviceId: 'camera-integrated', width: 1280, height: 720 });
    expect(manager.constraints).toEqual({
      video: { deviceId: { exact: 'camera-integrated' }, width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false,
    });
    expect(manager.label).toBe('');
    const stream = makeStream(makeTarget({ readyState: 'live', stop: vi.fn(), label: 'Integrated Camera' }));
    const starting = manager.start();
    resolveStream!(stream);
    await flush();
    expect(getUserMedia).toHaveBeenLastCalledWith(manager.constraints);
    video.readyState = 4;
    video.fire('loadeddata');
    await starting;
    expect(manager.label).toBe('Integrated Camera');
    // 运行中改设备：当前的流原样继续
    manager.setDevice(null);
    expect(manager.active).toBe(true);
    expect(manager.label).toBe('Integrated Camera');
    expect(manager.constraints).toEqual({
      video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false,
    });
    manager.stop();
    expect(manager.label).toBe('');
    // 空字符串的 deviceId、非法的尺寸都退回默认
    const fallback = new CameraManager(asVideo(makeVideo()), { deviceId: '', width: 0, height: -5 });
    expect(fallback.constraints).toEqual({
      video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } },
      audio: false,
    });
  });

  it('指定的摄像头不存在（被拔掉 / 换了机器）：以 unavailable 失败并给出中文提示；改回默认设备可以重试', async () => {
    const { CameraManager } = await import('../../src/camera/CameraManager');
    const manager = new CameraManager(asVideo(makeVideo()), { deviceId: 'gone' });
    getUserMedia.mockRejectedValueOnce(namedError('OverconstrainedError'));
    await expect(manager.start()).rejects.toMatchObject({
      name: 'CameraManagerError',
      status: 'unavailable',
      message: CAMERA_STATUS_ZH.unavailable,
    });
    expect(manager.status).toBe('unavailable');
    manager.setDevice(null);
    const retry = manager.start();
    expect(manager.status).toBe('starting');
    resolveStream!(makeStream());
    await flush();
    expect(getUserMedia).toHaveBeenLastCalledWith({
      video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } },
      audio: false,
    });
    void retry;
  });

  it('权限被拒绝 / 找不到设备 / 被占用：以 CameraManagerError 拒绝，广播对应的中文提示', async () => {
    const cases: Array<[string, CameraStatus]> = [
      ['NotAllowedError', 'denied'],
      ['NotFoundError', 'unavailable'],
      ['NotReadableError', 'error'],
    ];
    const { CameraManager } = await import('../../src/camera/CameraManager');
    for (const [name, status] of cases) {
      getUserMedia.mockRejectedValueOnce(namedError(name));
      const video = makeVideo();
      const manager = new CameraManager(asVideo(video));
      const infos: Array<{ status: CameraStatus; message: string }> = [];
      manager.onStatus((info) => infos.push(info));
      const message = CAMERA_STATUS_ZH[status];
      await expect(manager.start(), name).rejects.toMatchObject({ name: 'CameraManagerError', status, message });
      expect(manager.status, name).toBe(status);
      expect(manager.active, name).toBe(false);
      expect(infos.at(-1), name).toEqual({ status, message });
      expect(video.play, name).not.toHaveBeenCalled();
      // 面向用户的提示是中文
      expect(message, name).toMatch(/[\u4e00-\u9fff]/);
    }
  });

  it('等待授权期间用户点了停止：晚到的流立刻停掉所有 track，不留下悄悄开着的摄像头', async () => {
    const video = makeVideo();
    const { CameraManager } = await import('../../src/camera/CameraManager');
    const manager = new CameraManager(asVideo(video));
    const statuses: CameraStatus[] = [];
    manager.onStatus((info) => statuses.push(info.status));
    const starting = manager.start();
    manager.stop();
    const stream = makeStream();
    resolveStream!(stream);
    await expect(starting).rejects.toMatchObject({ status: 'idle' });
    expect(stream.track.stop).toHaveBeenCalledTimes(1);
    expect(video.srcObject).toBe(null);
    expect(video.play).not.toHaveBeenCalled();
    expect(statuses).toEqual(['starting', 'idle']);
  });

  it('等到首帧之前用户点了停止：立即以「已取消」拒绝，不会在 10 秒超时后广播一条「启动失败」', async () => {
    const video = makeVideo();
    const { manager, starting, statuses, messages, stream } = await open(video);
    manager.stop();
    await expect(starting).rejects.toMatchObject({ status: 'idle' });
    expect(stream.track.stop).toHaveBeenCalledTimes(1);
    expect(manager.status).toBe('idle');
    expect(statuses).toEqual(['starting', 'idle']);
    expect(messages).not.toContain(CAMERA_STATUS_ZH.error);
    // 迟到的首帧事件不会再改变状态
    video.readyState = 4;
    video.fire('loadeddata');
    await flush();
    expect(manager.status).toBe('idle');
    expect(statuses).toEqual(['starting', 'idle']);
    expect(video.listenerCount('loadeddata')).toBe(0);
  });

  it('等不到首帧（10 秒超时）或画面解码失败：报错并释放摄像头', async () => {
    vi.useFakeTimers();
    const { CameraManager } = await import('../../src/camera/CameraManager');
    // 拒绝发生在推进假定时器的过程中：先挂上处理器，免得被当成未处理的拒绝
    const outcome = (starting: Promise<void>) => starting.catch((error: CameraManagerError) => error);
    const timeoutVideo = makeVideo();
    const timeoutTrack = makeTrack();
    const first = new CameraManager(asVideo(timeoutVideo));
    const firstOutcome = outcome(first.start());
    resolveStream!(makeStream(timeoutTrack));
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(9999);
    expect(first.status).toBe('starting');
    await vi.advanceTimersByTimeAsync(1);
    expect(await firstOutcome).toMatchObject({ name: 'CameraManagerError', status: 'error', message: CAMERA_STATUS_ZH.error });
    expect(timeoutTrack.stop).toHaveBeenCalledTimes(1);
    expect(timeoutVideo.listenerCount('loadeddata')).toBe(0);

    const brokenVideo = makeVideo();
    const brokenTrack = makeTrack();
    const second = new CameraManager(asVideo(brokenVideo));
    const secondOutcome = outcome(second.start());
    resolveStream!(makeStream(brokenTrack));
    await vi.advanceTimersByTimeAsync(0);
    brokenVideo.fire('error');
    expect(await secondOutcome).toMatchObject({ name: 'CameraManagerError', status: 'error', message: '摄像头画面无法解码' });
    expect(brokenTrack.stop).toHaveBeenCalledTimes(1);
    expect(brokenVideo.listenerCount('loadeddata')).toBe(0);
  });

  it('stop()：停掉 track、摘掉流、状态回到 idle；可重复调用', async () => {
    const video = makeVideo();
    const { manager, starting, statuses, stream } = await open(video);
    video.readyState = 4;
    video.fire('loadeddata');
    await starting;
    manager.stop();
    expect(stream.track.stop).toHaveBeenCalledTimes(1);
    expect(video.srcObject).toBe(null);
    expect(video.pause).toHaveBeenCalled();
    expect(video.load).toHaveBeenCalled();
    expect(manager.status).toBe('idle');
    expect(manager.active).toBe(false);
    expect(statuses).toEqual(['starting', 'streaming', 'idle']);
    manager.stop();
    expect(stream.track.stop).toHaveBeenCalledTimes(1);
    expect(statuses).toHaveLength(3);
    // 停止之后监听器已经摘掉：track 再触发 ended 不会有动作
    stream.track.fire('ended');
    expect(statuses).toHaveLength(3);
  });

  it('摄像头被系统或其他程序夺走（track ended）：清干净并提示，不留黑画面', async () => {
    const video = makeVideo();
    const { manager, starting, statuses, messages, stream } = await open(video);
    video.readyState = 4;
    video.fire('loadeddata');
    await starting;
    stream.track.fire('ended');
    expect(manager.status).toBe('unavailable');
    expect(manager.active).toBe(false);
    expect(stream.track.stop).toHaveBeenCalledTimes(1);
    expect(video.srcObject).toBe(null);
    expect(statuses.at(-1)).toBe('unavailable');
    expect(messages.at(-1)).toBe('摄像头连接已断开，请检查设备后重试');
  });

  it('dispose() 清空订阅；环境不支持摄像头时给出中文提示', async () => {
    const { CameraManager } = await import('../../src/camera/CameraManager');
    const manager = new CameraManager(asVideo(makeVideo()));
    const statuses: CameraStatus[] = [];
    manager.onStatus((info) => statuses.push(info.status));
    manager.dispose();
    getUserMedia.mockRejectedValueOnce(namedError('NotAllowedError'));
    await expect(manager.start()).rejects.toMatchObject({ status: 'denied' });
    expect(statuses).toEqual([]);

    vi.stubGlobal('navigator', {});
    const bare = new CameraManager(asVideo(makeVideo()));
    await expect(bare.start()).rejects.toMatchObject({ status: 'error', message: expect.stringContaining('HTTPS') });
    expect(bare.status).toBe('error');
  });
});

/* ------------------------------------ HandTracker ------------------------------------ */

type TrackerOptions = Parameters<typeof import('../../src/camera/HandTracker').HandTracker.create>[0];

describe('HandTracker · 加载与回退', () => {
  const options: TrackerOptions = { wasmBaseUrl: 'http://localhost/mediapipe/wasm/', modelUrl: 'http://localhost/models/hand.task' };
  const load = async (extra: Partial<TrackerOptions> = {}) => {
    const { HandTracker } = await import('../../src/camera/HandTracker');
    return HandTracker.create({ ...options, ...extra });
  };
  const delegateOf = (call: unknown[]) => (call[1] as { baseOptions: { delegate: string } }).baseOptions.delegate;

  it('先接管网络，再加载会往外上报的库（顺序不能反）', async () => {
    // 这必须是本文件里第一个触发「库模块工厂」的用例：工厂只执行一次，它发生的时刻就是要验证的时刻
    const { HandTracker } = await import('../../src/camera/HandTracker');
    await HandTracker.create(options);
    expect(order).toEqual(['guard', 'import']);
    const { createFromOptions, forVisionTasks } = await visionMocks();
    expect(createFromOptions).toHaveBeenCalledTimes(1);
    // 第二个参数 useModule = false：主线程走经典版 wasm 运行时
    expect(forVisionTasks).toHaveBeenCalledWith('http://localhost/mediapipe/wasm', false);
    const guard = await import('../../src/camera/NetworkGuard');
    expect(guard.installNetworkGuard).toHaveBeenCalledTimes(1);
  });

  it('GPU 创建成功：delegate = GPU、没有回退，选项按约定传给 MediaPipe', async () => {
    const { createFromOptions, forVisionTasks } = await visionMocks();
    const tracker = await load({
      numHands: 1,
      minHandDetectionConfidence: 0.7,
      minHandPresenceConfidence: 0.55,
      minTrackingConfidence: 0.6,
    });
    expect(tracker.delegate).toBe('GPU');
    expect(tracker.requestedDelegate).toBe('GPU');
    expect(tracker.fellBack).toBe(false);
    expect(tracker.closed).toBe(false);
    // 末尾斜杠去掉（forVisionTasks 自己会拼 /vision_wasm_internal.js）
    expect(forVisionTasks).toHaveBeenCalledWith('http://localhost/mediapipe/wasm', false);
    expect(createFromOptions).toHaveBeenCalledTimes(1);
    const [fileset, config] = createFromOptions.mock.calls[0];
    expect(fileset).toEqual({ base: 'http://localhost/mediapipe/wasm' });
    expect(config).toMatchObject({
      baseOptions: { modelAssetPath: 'http://localhost/models/hand.task', delegate: 'GPU' },
      runningMode: 'VIDEO',
      numHands: 1,
      minHandDetectionConfidence: 0.7,
      minHandPresenceConfidence: 0.55,
      minTrackingConfidence: 0.6,
    });
    expect(tracker.timings.importMs).toBeGreaterThanOrEqual(0);
    expect(tracker.timings.createMs).toBeGreaterThanOrEqual(0);
  });

  it('wasmModule：后台线程要求用 ES 模块版 wasm 运行时', async () => {
    const { forVisionTasks } = await visionMocks();
    await load({ wasmModule: true });
    // 经典版（vision_wasm_internal.js）是非严格模式产物，当成 ES 模块加载会报 custom_dbg is not defined
    expect(forVisionTasks).toHaveBeenLastCalledWith('http://localhost/mediapipe/wasm', true);
  });

  it('默认值：GPU、最多 2 只手、置信度 0.6 / 0.6 / 0.5', async () => {
    await load();
    const { createFromOptions } = await visionMocks();
    expect(createFromOptions.mock.calls[0][1]).toMatchObject({
      runningMode: 'VIDEO',
      numHands: 2,
      minHandDetectionConfidence: 0.6,
      minHandPresenceConfidence: 0.6,
      minTrackingConfidence: 0.5,
    });
  });

  it('GPU 抛异常：自动回退到 CPU，fellBack = true', async () => {
    const { createFromOptions } = await visionMocks();
    createFromOptions.mockImplementationOnce(async () => {
      throw new Error('WebGL is not supported');
    });
    const tracker = await load();
    expect(tracker.delegate).toBe('CPU');
    expect(tracker.requestedDelegate).toBe('GPU');
    expect(tracker.fellBack).toBe(true);
    expect(createFromOptions).toHaveBeenCalledTimes(2);
    expect(createFromOptions.mock.calls.map(delegateOf)).toEqual(['GPU', 'CPU']);
  });

  it('GPU 创建超时：回退到 CPU；迟到的 GPU landmarker 一出来就被关掉，不留 WebGL 上下文', async () => {
    const { createFromOptions } = await visionMocks();
    let releaseGpu: ((landmarker: HandLandmarker) => void) | null = null;
    createFromOptions.mockImplementationOnce(
      () =>
        new Promise<HandLandmarker>((resolve) => {
          releaseGpu = resolve;
        }),
    );
    const tracker = await load({ createTimeoutMs: 30 });
    expect(tracker.delegate).toBe('CPU');
    expect(tracker.fellBack).toBe(true);
    const late = { close: vi.fn() } as unknown as HandLandmarker;
    releaseGpu!(late);
    await flush();
    expect(late.close).toHaveBeenCalledTimes(1);
    // 真正在用的那个没有被误关
    expect(landmarkers[0].close).not.toHaveBeenCalled();
  });

  it('autoFallback = false 时 GPU 失败直接抛出（手动切换需要知道真相）；明确要 CPU 时不试 GPU', async () => {
    const { createFromOptions } = await visionMocks();
    const { HandTrackerCreateError } = await import('../../src/camera/HandTracker');
    createFromOptions.mockImplementationOnce(async () => {
      throw namedError('Error', 'no webgl');
    });
    const attempt = load({ autoFallback: false });
    await expect(attempt).rejects.toBeInstanceOf(HandTrackerCreateError);
    await attempt.catch((error: { errors: unknown[]; message: string }) => {
      expect(error.errors).toHaveLength(1);
      expect(error.message).toContain('手部识别模型初始化失败');
      expect(error.message).toContain('no webgl');
    });
    expect(createFromOptions).toHaveBeenCalledTimes(1);

    const cpu = await load({ delegate: 'CPU' });
    expect(cpu.delegate).toBe('CPU');
    expect(cpu.fellBack).toBe(false);
    expect(createFromOptions.mock.calls.map(delegateOf)).toEqual(['GPU', 'CPU']);
  });

  it('GPU 和 CPU 都失败：HandTrackerCreateError 带着两次的错误', async () => {
    const { createFromOptions } = await visionMocks();
    createFromOptions
      .mockImplementationOnce(async () => {
        throw new Error('gpu down');
      })
      .mockImplementationOnce(async () => {
        throw new Error('cpu down');
      });
    const attempt = load();
    await expect(attempt).rejects.toMatchObject({ name: 'HandTrackerCreateError', errors: [expect.any(Error), expect.any(Error)] });
    await attempt.catch((error: Error) => expect(error.message).toContain('cpu down'));
  });
});

describe('HandTracker · 推理与释放', () => {
  const video = { readyState: 4, videoWidth: 640 } as HTMLVideoElement;
  const load = async (numHands = 2) => {
    const { HandTracker } = await import('../../src/camera/HandTracker');
    return HandTracker.create({ wasmBaseUrl: '/wasm', modelUrl: '/model.task', numHands });
  };

  it('把 MediaPipe 的结果映射成契约里的 HandObservation：只留 x / y / z，带三维关键点与左右标签', async () => {
    const observation = synthHand(POSE.open, { rotation: { yaw: 180 } }, FIXED_RNG);
    const extra = { x: 0.1, y: 0.2, z: 0.3, visibility: 0.9, presence: 0.8 };
    const world = observation.landmarks.map((point) => ({ x: point.x / 5, y: point.y / 5, z: 0.01 }));
    detectImpl = () => ({
      landmarks: [Array.from({ length: 21 }, () => extra), observation.landmarks, Array.from({ length: 10 }, () => extra)],
      worldLandmarks: [undefined, world, []],
      handedness: [[{ categoryName: 'Left', score: 0.91 }], [{ categoryName: 'Right', score: 0.7 }], []],
    });
    const tracker = await load();
    const result = tracker.detect(video, 1000);
    // 第三只手关键点不足 21 个，被丢弃
    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({ handedness: 'Left', handednessScore: 0.91, landmarks: Array.from({ length: 21 }, () => ({ x: 0.1, y: 0.2, z: 0.3 })) });
    expect(result[1]).toEqual({ handedness: 'Right', handednessScore: 0.7, landmarks: observation.landmarks, worldLandmarks: world });
    // 传给 MediaPipe 的时间戳原样透传
    expect(vi.mocked(landmarkers[0].detectForVideo).mock.calls[0][1]).toBe(1000);
  });

  it('时间戳必须严格递增：相同或倒退时自动 +1', async () => {
    const tracker = await load();
    const detect = vi.mocked(landmarkers[0].detectForVideo);
    tracker.detect(video, 1000);
    tracker.detect(video, 1000);
    tracker.detect(video, 500);
    tracker.detect(video, Number.NaN);
    tracker.detect(video, Number.POSITIVE_INFINITY);
    expect(detect.mock.calls.map((call) => call[1])).toEqual([1000, 1001, 1002, 1003, 1004]);
  });

  it('画面还没就绪（readyState < 2 或宽为 0）时不推理；空结果返回 []', async () => {
    const tracker = await load();
    const detect = vi.mocked(landmarkers[0].detectForVideo);
    expect(tracker.detect({ readyState: 1, videoWidth: 640 } as HTMLVideoElement, 1)).toEqual([]);
    expect(tracker.detect({ readyState: 4, videoWidth: 0 } as HTMLVideoElement, 2)).toEqual([]);
    detect.mockImplementationOnce(() => undefined as never);
    expect(tracker.detect(video, 3)).toEqual([]);
    expect(detect).toHaveBeenCalledTimes(1);
  });

  it('最多返回 numHands 只手', async () => {
    const observation = synthHand(POSE.open, { rotation: { yaw: 180 } }, FIXED_RNG);
    detectImpl = () => frameResult([observation, observation]);
    expect((await load(1)).detect(video, 1)).toHaveLength(1);
    expect((await load(2)).detect(video, 1)).toHaveLength(2);
  });

  it('close() 释放 landmarker，可重复调用；关闭后 detect 返回 []', async () => {
    const tracker = await load();
    tracker.close();
    tracker.close();
    expect(landmarkers[0].close).toHaveBeenCalledTimes(1);
    expect(tracker.closed).toBe(true);
    expect(tracker.detect(video, 1)).toEqual([]);
  });
});

/* --------------------------------- HandTrackingSession --------------------------------- */

describe('HandTrackingSession · 识别循环', () => {
  const OPEN = synthHand(POSE.open, { rotation: { yaw: 180 } }, FIXED_RNG);
  const PINCH = synthHand(POSE.pinch, { rotation: { yaw: 180 } }, FIXED_RNG);

  /**
   * 带可控帧回调的假 <video>：测试自己决定什么时候来一帧、帧间隔多长。
   * 摄像头按自己的节奏出帧，推理耗时不应该挤占帧间隔，所以帧时钟独立于 now
   */
  function makeVideo(withFrameCallback = true) {
    let callback: ((now: number) => void) | null = null;
    let scheduled = 0;
    let nextFrameAt = now;
    const video = {
      ...makeTarget({}),
      readyState: 4,
      videoWidth: 640,
      videoHeight: 480,
      currentTime: 0,
      requestVideoFrameCallback: undefined as unknown,
      cancelVideoFrameCallback: vi.fn(() => {
        callback = null;
      }),
      frame: (intervalMs = 1000 / 30) => {
        video.currentTime += intervalMs / 1000;
        nextFrameAt = Math.max(nextFrameAt + intervalMs, now);
        now = nextFrameAt;
        const pending = callback;
        callback = null;
        pending?.(now);
      },
      get pendingFrame(): boolean {
        return callback !== null;
      },
    };
    if (withFrameCallback) {
      video.requestVideoFrameCallback = (cb: (now: number) => void) => {
        callback = cb;
        return ++scheduled;
      };
    }
    return video;
  }

  type SessionVideo = ReturnType<typeof makeVideo>;

  let outputs: GestureOutput[];
  let phases: string[];
  let delegates: string[];
  let observed: Array<[HandObservation[], number]>;
  let errors: unknown[];
  let video: SessionVideo;
  let sessionModule: typeof import('../../src/camera/HandTrackingSession');

  const start = async (extra: Record<string, unknown> = {}) => {
    const session = new sessionModule.HandTrackingSession({
      video: asVideo(video),
      wasmBaseUrl: '/wasm',
      modelUrl: '/model.task',
      onOutput: (output: GestureOutput) => outputs.push(output),
      onPhase: (phase: string) => phases.push(phase),
      onDelegate: (delegate: string) => delegates.push(delegate),
      onError: (error: unknown) => errors.push(error),
      onObservations: (observations: HandObservation[], timestamp: number) => observed.push([observations, timestamp]),
      ...extra,
    });
    await session.start();
    return session;
  };

  /** 推理耗时 costMs 毫秒、返回 observations */
  const detect = (observations: HandObservation[], costMs = 10) => {
    detectImpl = () => {
      now += costMs;
      return frameResult(observations);
    };
  };
  const detectCalls = (index = landmarkers.length - 1) => vi.mocked(landmarkers[index].detectForVideo).mock.calls.length;
  /** 假的 document 上某个事件的监听器数量 */
  const documentListeners = (type: string) =>
    (globalThis.document as unknown as ReturnType<typeof makeTarget>).listenerCount(type);
  const fakeDocument = () => globalThis.document as unknown as ReturnType<typeof makeTarget> & { hidden: boolean };

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.stubGlobal('document', makeTarget({ hidden: false }));
    outputs = [];
    phases = [];
    delegates = [];
    observed = [];
    errors = [];
    video = makeVideo();
    sessionModule = await import('../../src/camera/HandTrackingSession');
  });

  it('启动：阶段 off → loading，第一次推理（预热）完成后才进入 searching；后端与加载耗时对外可见，画面宽高比交给控制器', async () => {
    detect([]);
    const session = await start({ tracker: { numHands: 1 }, gesture: { nav: { maxDelta: 0.03 } } });
    // 模型加载完但还没推理过：仍是 loading。预热可能长达数秒，这时说「正在找手」并不属实
    expect(phases).toEqual(['loading']);
    expect(session.running).toBe(true);
    expect(session.delegate).toBe('GPU');
    expect(session.fellBack).toBe(false);
    expect(delegates).toEqual(['GPU']);
    expect(session.loadTimings?.importMs).toBeGreaterThanOrEqual(0);
    expect(session.loadTimings?.createMs).toBeGreaterThanOrEqual(0);
    expect(session.videoSize).toEqual({ width: 640, height: 480 });
    // 只影响双手缩放的两手距离；调用方传的控制器配置生效
    expect(session.controller.options.aspectRatio).toBeCloseTo(640 / 480, 9);
    expect(session.controller.options.nav.maxDelta).toBe(0.03);
    expect(outputs).toHaveLength(1);
    expect(outputs[0].handCount).toBe(0);
    video.frame();
    expect(phases).toEqual(['loading', 'searching']);
    // 已经在跑：重复 start 不会重新加载
    await session.start();
    const { createFromOptions } = await visionMocks();
    expect(createFromOptions).toHaveBeenCalledTimes(1);
    await session.stop();
  });

  it('首帧预热：不计入统计、不触发降档；预热完成前阶段保持 loading', async () => {
    // 真机实测：新建 landmarker 后的第一次推理约 3.5 秒（GPU 编译着色器、分配缓冲），之后单帧约 10ms。
    // 修复前这次预热留在 30 帧的滑动平均里，识别被降到「每 3 帧一次」约 4 秒才恢复
    const inferences: Array<[number, boolean]> = [];
    let calls = 0;
    detectImpl = () => {
      calls++;
      now += calls === 1 ? 3486 : 10;
      return frameResult([]);
    };
    const session = await start({
      onInference: (info: { elapsedMs: number; warmup: boolean }) => inferences.push([info.elapsedMs, info.warmup]),
    });
    expect(session.warmupMs).toBeNull();
    expect(phases).toEqual(['loading']);
    video.frame();
    expect(phases).toEqual(['loading', 'searching']);
    expect(session.warmupMs).toBe(3486);
    // 预热之后统计是干净的：不降档、读数不被那 3.5 秒带偏
    expect(session.stride).toBe(1);
    expect(session.inferenceMs).toBe(0);
    expect(session.inferenceFps).toBe(0);
    for (let i = 0; i < 12; i++) video.frame();
    expect(session.stride).toBe(1);
    expect(session.inferenceMs).toBeCloseTo(10, 5);
    expect(session.inferenceFps).toBeGreaterThan(29);
    expect(session.inferenceFps).toBeLessThan(31);
    expect(inferences.slice(0, 3)).toEqual([
      [3486, true],
      [10, false],
      [10, false],
    ]);
    // 切换后端换了一个新的 landmarker：重新预热、重新记
    detectImpl = () => {
      now += 10;
      return frameResult([]);
    };
    await session.switchDelegate('CPU');
    expect(session.warmupMs).toBeNull();
    expect(phases.at(-1)).toBe('loading');
    video.frame();
    expect(session.warmupMs).toBe(10);
    expect(phases.at(-1)).toBe('searching');
    await session.stop();
  });

  it('运行中偶发的一次卡顿（如第一次检测到手时子图才真正跑起来）：不降档，读数 1 秒内恢复', async () => {
    let calls = 0;
    detectImpl = () => {
      calls++;
      now += calls === 20 ? 500 : 10;
      return frameResult([]);
    };
    const session = await start();
    for (let i = 0; i < 60; i++) {
      video.frame();
      expect(session.stride, `第 ${i + 1} 帧`).toBe(1);
    }
    expect(calls).toBeGreaterThanOrEqual(20);
    expect(session.inferenceMs).toBeCloseTo(10, 5);
    // 卡顿早已出窗（帧率只看最近 1 秒）：读数回到 30
    expect(session.inferenceFps).toBeGreaterThan(28);
    expect(session.inferenceFps).toBeLessThan(31);
    await session.stop();
  });

  it('GPU 不可用时自动落到 CPU：onDelegate 告知实际后端', async () => {
    const { createFromOptions } = await visionMocks();
    createFromOptions.mockImplementationOnce(async () => {
      throw new Error('no webgl');
    });
    detect([OPEN]);
    const session = await start();
    expect(delegates).toEqual(['CPU']);
    expect(session.delegate).toBe('CPU');
    expect(session.fellBack).toBe(true);
    video.frame();
    video.frame();
    expect(outputs.at(-1)?.handCount).toBe(1);
    await session.stop();
  });

  it('每个摄像头帧推理一次：输出、原始观测、帧率与耗时统计', async () => {
    detect([OPEN]);
    const session = await start();
    for (let i = 0; i < 12; i++) video.frame();
    expect(detectCalls(0)).toBe(12);
    // 启动时先推一次空输出，之后每帧一次
    expect(outputs).toHaveLength(13);
    expect(outputs.at(-1)?.handCount).toBe(1);
    expect(session.inferenceFps).toBeGreaterThan(29);
    expect(session.inferenceFps).toBeLessThan(31);
    expect(session.inferenceMs).toBeCloseTo(10, 5);
    expect(session.stride).toBe(1);
    expect(phases).toEqual(['loading', 'searching', 'tracking']);
    // 原始观测是未镜像的画面坐标（合成手的 landmarks），时间戳严格递增
    expect(observed).toHaveLength(12);
    expect(observed[0][0][0].landmarks).toEqual(OPEN.landmarks);
    for (let i = 1; i < observed.length; i++) expect(observed[i][1]).toBeGreaterThan(observed[i - 1][1]);
    await session.stop();
  });

  it('帧率上限 30Hz：100Hz 的摄像头不会推理 100 次 / 秒，但也不会被饿着', async () => {
    detect([]);
    const session = await start();
    for (let i = 0; i < 100; i++) video.frame(10);
    expect(detectCalls()).toBeGreaterThanOrEqual(27);
    expect(detectCalls()).toBeLessThanOrEqual(31);
    expect(session.stride).toBe(1);
    await session.stop();
  });

  it('30fps 的摄像头帧间隔有抖动（28 / 39ms 交替、伪随机 28~39ms）：每一帧都推理，不会被门禁跳掉', async () => {
    // 真机实测：门禁若按「距上次推理 ≥ 33.3ms − 1ms」卡，帧间隔在 33ms 附近抖动时略早的帧全被跳过，
    // 摄像头明明出 30fps，推理只剩 16~19fps
    detect([]);
    await start();
    let seed = 7;
    const random = (): number => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    const run = (intervals: number[]): { inferred: number; fps: number } => {
      const before = detectCalls();
      for (const interval of intervals) video.frame(interval);
      return { inferred: detectCalls() - before, fps: (detectCalls() - before) / (intervals.reduce((a, b) => a + b, 0) / 1000) };
    };
    // 交替：全部推理，平均约 30 次 / 秒
    const alternate = run(Array.from({ length: 300 }, (_, i) => (i % 2 ? 39 : 28)));
    expect(alternate.inferred).toBe(300);
    expect(alternate.fps).toBeGreaterThan(29);
    expect(alternate.fps).toBeLessThan(31);
    // 伪随机：偶尔连续几个偏早的帧会被理想网格挡掉一个，但绝大多数帧都推理，平均不超过 30 太多
    const jittered = run(Array.from({ length: 600 }, () => 28 + random() * 11));
    expect(jittered.inferred).toBeGreaterThanOrEqual(570);
    expect(jittered.fps).toBeLessThan(31);
    // 60Hz 的摄像头：240 帧 = 4 秒，仍然压在 30 次 / 秒（隔帧）
    const sixty = run(Array.from({ length: 240 }, () => 1000 / 60));
    expect(sixty.inferred).toBeGreaterThanOrEqual(116);
    expect(sixty.inferred).toBeLessThanOrEqual(124);
  });

  it('没有 requestVideoFrameCallback 时退回 setInterval，只在画面时间变化时推理', async () => {
    video = makeVideo(false);
    detect([]);
    const session = await start();
    await advance(33);
    await advance(33);
    expect(detectCalls()).toBe(0);
    video.currentTime = 0.1;
    await advance(33);
    video.currentTime = 0.13;
    await advance(33);
    expect(detectCalls()).toBe(2);
    // 画面时间没变：不重复推理同一帧
    await advance(33);
    expect(detectCalls()).toBe(2);
    await session.stop();
    await advance(100);
    video.currentTime = 0.5;
    await advance(100);
    expect(detectCalls()).toBe(2);
  });

  it('动态降级：推理太慢时隔帧（> 45ms）、每 3 帧（> 90ms），恢复后自动升回', async () => {
    const session = await start({ slowInferenceMs: 45 });
    // 每帧 60ms：平均耗时超过 45ms → 隔帧
    detect([], 60);
    for (let i = 0; i < 12; i++) video.frame();
    expect(session.stride).toBe(2);
    let before = detectCalls();
    for (let i = 0; i < 10; i++) video.frame();
    expect(detectCalls() - before).toBe(5);
    // 更慢：超过 90ms → 每 3 帧
    detect([], 100);
    for (let i = 0; i < 90; i++) video.frame();
    expect(session.stride).toBe(3);
    before = detectCalls();
    for (let i = 0; i < 9; i++) video.frame();
    expect(detectCalls() - before).toBe(3);
    // 恢复：耗时降到 10ms，平均值要明显低于阈值才升档（迟滞），最终回到每帧
    detect([], 10);
    for (let i = 0; i < 220; i++) video.frame();
    expect(session.stride).toBe(1);
    before = detectCalls();
    for (let i = 0; i < 10; i++) video.frame();
    expect(detectCalls() - before).toBe(10);
    expect(session.inferenceMs).toBeCloseTo(10, 5);
    await session.stop();
  });

  it('看门狗：视频帧停了（摄像头卡住 / 被夺走），手在 150 ~ 250ms 内体面离开并发出 pinchEnd', async () => {
    detect([PINCH]);
    const session = await start();
    for (let i = 0; i < 12; i++) video.frame();
    expect(outputs.at(-1)?.hands[1]?.pinching).toBe(true);
    // 画面停住：不再有帧回调
    const lastSeen = observed.at(-1)![1];
    const eventTypes: string[] = [];
    let lostAt = -1;
    outputs.length = 0;
    for (let i = 0; i < 8; i++) {
      await advance(50);
      for (const output of outputs) {
        for (const event of output.events) eventTypes.push(event.type);
        if (lostAt < 0 && output.handCount === 0) lostAt = now;
      }
      outputs.length = 0;
    }
    expect(eventTypes).toEqual(['pinchEnd', 'handsChange']);
    expect(lostAt - lastSeen).toBeGreaterThanOrEqual(150);
    expect(lostAt - lastSeen).toBeLessThanOrEqual(250);
    expect(phases.at(-1)).toBe('searching');
    expect(session.running).toBe(true);
    await session.stop();
  });

  it('推理正常进行时看门狗不重复推送', async () => {
    detect([OPEN]);
    const session = await start();
    for (let i = 0; i < 6; i++) {
      await advance(50);
      video.frame(0);
    }
    // 每 50ms 仍有一帧（间隔 < 150ms）：除了启动那次、确认手的第一帧，每帧恰好一次输出，没有多余推送
    expect(outputs).toHaveLength(7);
    expect(outputs.slice(2).every((output) => output.handCount === 1)).toBe(true);
    await session.stop();
  });

  it('页面隐藏时暂停推理；回到前台先把离开期间的手处理掉', async () => {
    detect([PINCH]);
    const session = await start();
    for (let i = 0; i < 12; i++) video.frame();
    const document = fakeDocument();
    document.hidden = true;
    const calls = detectCalls();
    video.frame();
    expect(detectCalls()).toBe(calls);
    await advance(500);
    // 隐藏期间看门狗不工作：手的状态原样保留
    expect(outputs.at(-1)?.handCount).toBe(1);
    expect(outputs).toHaveLength(13);
    // 回到前台：离开期间早就超过丢失时限，立即发出 pinchEnd + handsChange
    document.hidden = false;
    const count = outputs.length;
    document.fire('visibilitychange');
    expect(outputs.at(-1)?.events.map((event) => event.type)).toEqual(['pinchEnd', 'handsChange']);
    expect(outputs.at(-1)?.handCount).toBe(0);
    document.fire('visibilitychange');
    expect(outputs).toHaveLength(count + 1);
    // 循环恢复
    detect([OPEN]);
    video.frame();
    video.frame();
    expect(detectCalls()).toBe(calls + 2);
    expect(outputs.at(-1)?.handCount).toBe(1);
    await session.stop();
  });

  it('stop()：关掉 landmarker、停掉循环与看门狗，带着 pinchEnd 的空输出交给场景，之后可以重新启动', async () => {
    detect([PINCH]);
    const session = await start();
    for (let i = 0; i < 12; i++) video.frame();
    expect(video.pendingFrame).toBe(true);
    outputs.length = 0;
    await session.stop();
    expect(session.running).toBe(false);
    expect(landmarkers[0].close).toHaveBeenCalledTimes(1);
    expect(video.pendingFrame).toBe(false);
    expect(video.cancelVideoFrameCallback).toHaveBeenCalled();
    expect(documentListeners('visibilitychange')).toBe(0);
    expect(outputs).toHaveLength(1);
    expect(outputs.at(-1)?.events.map((event) => event.type)).toEqual(['pinchEnd', 'handsChange']);
    expect(outputs.at(-1)?.handCount).toBe(0);
    expect(phases.at(-1)).toBe('off');
    // 停止之后：帧回调和看门狗都不再产生输出
    await advance(500);
    expect(outputs).toHaveLength(1);
    await session.stop();
    expect(outputs).toHaveLength(1);
    // 重新启动：新的 landmarker，阶段照常流转
    detect([OPEN]);
    outputs.length = 0;
    phases.length = 0;
    await session.start();
    const { createFromOptions } = await visionMocks();
    expect(createFromOptions).toHaveBeenCalledTimes(2);
    video.frame();
    video.frame();
    expect(outputs.at(-1)?.handCount).toBe(1);
    expect(phases).toEqual(['loading', 'searching', 'tracking']);
    await session.stop();
  });

  it('加载期间被 stop()：模型一加载完就被关掉，不会留在内存里', async () => {
    const { createFromOptions } = await visionMocks();
    let release: ((landmarker: HandLandmarker) => void) | null = null;
    createFromOptions.mockImplementationOnce(
      () =>
        new Promise<HandLandmarker>((resolve) => {
          release = resolve;
        }),
    );
    const session = new sessionModule.HandTrackingSession({
      video: asVideo(video),
      wasmBaseUrl: '/wasm',
      modelUrl: '/m',
      onOutput: (output: GestureOutput) => outputs.push(output),
      onPhase: (phase: string) => phases.push(phase),
    });
    const starting = session.start();
    expect(phases).toEqual(['loading']);
    // 让 create() 走到创建 landmarker 那一步（它停在下面这个未完成的 Promise 上）
    await settle();
    expect(createFromOptions).toHaveBeenCalledTimes(1);
    await session.stop();
    const late = { close: vi.fn() } as unknown as HandLandmarker;
    release!(late);
    await expect(starting).rejects.toThrow(/停止/);
    expect(late.close).toHaveBeenCalledTimes(1);
    expect(session.running).toBe(false);
    expect(phases.at(-1)).toBe('off');
  });

  it('模型加载失败：阶段回到 off 并抛出', async () => {
    const { createFromOptions } = await visionMocks();
    createFromOptions.mockImplementation(async () => {
      throw new Error('gpu down');
    });
    const session = new sessionModule.HandTrackingSession({
      video: asVideo(video),
      wasmBaseUrl: '/wasm',
      modelUrl: '/m',
      onOutput: (output: GestureOutput) => outputs.push(output),
      onPhase: (phase: string) => phases.push(phase),
    });
    await expect(session.start()).rejects.toThrow(/初始化失败/);
    expect(session.running).toBe(false);
    expect(phases).toEqual(['loading', 'off']);
    expect(video.pendingFrame).toBe(false);
  });

  it('switchDelegate：成功时换后端；失败时抛出并继续用原来的后端；未启动时只记录期望', async () => {
    const { createFromOptions } = await visionMocks();
    detect([OPEN]);
    const session = await start();
    for (let i = 0; i < 3; i++) video.frame();
    await session.switchDelegate('CPU');
    expect(delegates).toEqual(['GPU', 'CPU']);
    expect(session.delegate).toBe('CPU');
    expect(landmarkers[0].close).toHaveBeenCalledTimes(1);
    // 手动切换不自动回退：这一次创建只尝试 CPU
    expect(createFromOptions.mock.calls.map((call) => (call[1] as { baseOptions: { delegate: string } }).baseOptions.delegate)).toEqual(['GPU', 'CPU']);
    expect(landmarkers).toHaveLength(2);
    // 循环继续
    video.frame();
    video.frame();
    expect(detectCalls(1)).toBe(2);
    expect(session.running).toBe(true);
    // GPU 不可用：抛出，会话继续用 CPU
    createFromOptions.mockImplementationOnce(async () => {
      throw new Error('no webgl');
    });
    await expect(session.switchDelegate('GPU')).rejects.toThrow(/初始化失败/);
    expect(session.delegate).toBe('CPU');
    expect(session.running).toBe(true);
    expect(phases.at(-1)).toBe('tracking');
    expect(video.pendingFrame).toBe(true);
    video.frame();
    expect(detectCalls(1)).toBe(3);
    await session.stop();
    // 未启动：只记录，下次 start 生效
    await session.switchDelegate('CPU');
    expect(createFromOptions).toHaveBeenCalledTimes(3);
    detect([OPEN]);
    await session.start();
    expect(session.delegate).toBe('CPU');
    expect(session.fellBack).toBe(false);
    await session.stop();
  });

  it('推理连续失败：自动重建 landmarker；重建也失败则停下、复位并通知', async () => {
    const { createFromOptions } = await visionMocks();
    const session = await start();
    detectImpl = () => {
      throw new Error('webgl context lost');
    };
    for (let i = 0; i < 3; i++) video.frame();
    // 每次失败都通知；连续 3 次触发重建，旧 landmarker 被关掉
    expect(errors).toHaveLength(3);
    expect(createFromOptions).toHaveBeenCalledTimes(1);
    await settle();
    expect(createFromOptions).toHaveBeenCalledTimes(2);
    expect(session.running).toBe(true);
    expect(landmarkers[0].close).toHaveBeenCalledTimes(1);
    // 新的 landmarker 正常工作
    detect([OPEN]);
    video.frame();
    video.frame();
    expect(outputs.at(-1)?.handCount).toBe(1);
    // 重建也失败：停下、阶段 off、控制器复位、再通知一次
    createFromOptions.mockImplementation(async () => {
      throw new Error('everything is broken');
    });
    detectImpl = () => {
      throw new Error('webgl context lost');
    };
    const created = landmarkers.length;
    const errorCount = errors.length;
    for (let i = 0; i < 3; i++) video.frame();
    await settle();
    expect(landmarkers).toHaveLength(created);
    expect(session.running).toBe(false);
    expect(phases.at(-1)).toBe('off');
    expect(errors).toHaveLength(errorCount + 4);
    expect(outputs.at(-1)?.handCount).toBe(0);
    expect(outputs.at(-1)?.events.map((event) => event.type)).toEqual(['handsChange']);
    expect(video.pendingFrame).toBe(false);
    await session.stop();
  });
});
