/**
 * 摄像头生命周期管理：申请、状态广播、彻底释放。
 *
 * 状态流转：idle → starting → streaming；失败时落到 denied / unavailable / error 并通过 onStatus 广播中文提示。
 * 画面交给谁使用由调用方决定（这里只往传入的 <video> 上挂流），识别由 HandTrackingSession 负责。
 *
 * 两个容易被忽略的点：
 *  - 启动是异步的，用户可能在授权弹窗还没关时就点了「停止」。每次 start / stop 都让代数 +1，
 *    晚到的 getUserMedia 结果如果已经过期，立刻停掉所有 track，不能让摄像头悄悄开着。
 *  - 摄像头被系统或其他程序夺走时 track 会触发 ended，此时也要清干净并通知 UI，而不是留一个黑画面。
 */
import { CAMERA_STATUS_ZH, type CameraStatus, type CameraStatusInfo } from './types';

/** 启动失败时抛出的错误，status 可直接用于 UI 状态 */
export class CameraManagerError extends Error {
  readonly status: CameraStatus;

  constructor(status: CameraStatus, message: string) {
    super(message);
    this.name = 'CameraManagerError';
    this.status = status;
  }
}

/** 等待首帧可用的超时：正常摄像头 1 秒内就有画面 */
const VIDEO_READY_TIMEOUT_MS = 10000;

type StatusListener = (info: CameraStatusInfo) => void;

/** 把 getUserMedia 的异常名映射到状态码与中文提示 */
export function classifyCameraError(error: unknown): { status: CameraStatus; message: string } {
  const name = (error as { name?: string } | null)?.name ?? '';
  switch (name) {
    case 'NotAllowedError':
    case 'PermissionDeniedError':
    case 'SecurityError':
      return { status: 'denied', message: CAMERA_STATUS_ZH.denied };
    case 'NotFoundError':
    case 'DevicesNotFoundError':
    case 'OverconstrainedError':
    case 'ConstraintNotSatisfiedError':
      return { status: 'unavailable', message: CAMERA_STATUS_ZH.unavailable };
    default:
      // NotReadableError / TrackStartError（被其他程序占用、驱动异常）以及未知错误
      return { status: 'error', message: CAMERA_STATUS_ZH.error };
  }
}

export interface CameraManagerOptions {
  /**
   * 指定摄像头的 deviceId（navigator.mediaDevices.enumerateDevices() 里 kind 为 'videoinput' 的设备）。
   * 不传时用浏览器的默认摄像头。有的机器默认设备是虚拟摄像头（比如 DroidCam），
   * 画面里并不是真实的镜头，所以设置界面与联调需要能指定
   */
  deviceId?: string;
  /** 期望的画面尺寸。默认 640×480：MediaPipe 在这个尺寸下最稳——够识别、推理量小 */
  width?: number;
  height?: number;
}

/** 默认画面尺寸 */
const DEFAULT_WIDTH = 640;
const DEFAULT_HEIGHT = 480;

export class CameraManager {
  readonly video: HTMLVideoElement;
  private deviceId: string | undefined;
  private readonly width: number;
  private readonly height: number;
  private current: CameraStatus = 'idle';
  private stream: MediaStream | null = null;
  /** start / stop 的代数：用来作废过期的异步结果 */
  private generation = 0;
  /** 取消正在进行的「等待首帧」；null 表示没有在等 */
  private cancelFirstFrame: (() => void) | null = null;
  private readonly listeners = new Set<StatusListener>();

  constructor(video: HTMLVideoElement, options: CameraManagerOptions = {}) {
    this.video = video;
    this.deviceId = options.deviceId || undefined;
    this.width = options.width && options.width > 0 ? options.width : DEFAULT_WIDTH;
    this.height = options.height && options.height > 0 ? options.height : DEFAULT_HEIGHT;
    // 摄像头画面必须静音 + 内联播放，否则移动端会全屏接管、桌面端可能被自动播放策略拦下
    video.muted = true;
    video.playsInline = true;
  }

  get status(): CameraStatus {
    return this.current;
  }

  /** 是否正在出画面 */
  get active(): boolean {
    return this.current === 'streaming' && this.stream !== null;
  }

  /** 当前在用的摄像头名称（来自 track.label）；没开时为空字符串 */
  get label(): string {
    return this.stream?.getVideoTracks()[0]?.label ?? '';
  }

  /** 下次 start() 将使用的约束 */
  get constraints(): MediaStreamConstraints {
    const size = { width: { ideal: this.width }, height: { ideal: this.height } };
    // 指定了设备就只认设备（facingMode 与 deviceId 同时给，拔掉外接摄像头后会约束冲突）
    const video: MediaTrackConstraints = this.deviceId ? { deviceId: { exact: this.deviceId }, ...size } : { facingMode: 'user', ...size };
    return { video, audio: false };
  }

  /**
   * 指定下次启动用的摄像头（null = 浏览器默认）。正在出画面的流不受影响，下次 start() 生效。
   * deviceId 来自 enumerateDevices()；设备被拔掉后用旧的 id 启动会以 unavailable 失败，调用方应回退到默认设备
   */
  setDevice(deviceId: string | null): void {
    this.deviceId = deviceId || undefined;
  }

  /** 订阅状态变化。返回取消订阅函数 */
  onStatus(cb: StatusListener): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  /**
   * 打开摄像头并等待首帧。失败时广播对应状态并以 CameraManagerError 拒绝（error.status 为状态码）。
   * 已经在 streaming 时直接返回。
   */
  async start(): Promise<void> {
    if (this.active) return;
    this.release();
    const generation = ++this.generation;
    this.setStatus('starting');

    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      return this.fail(new CameraManagerError('error', '当前环境无法访问摄像头（需要 HTTPS 或 localhost）'));
    }

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia(this.constraints);
    } catch (error) {
      const { status, message } = classifyCameraError(error);
      return this.fail(new CameraManagerError(status, message));
    }

    // 等待授权期间用户点了停止：这次的流已经没人要了，立刻释放
    if (generation !== this.generation) {
      stopTracks(stream);
      return this.fail(new CameraManagerError('idle', '摄像头启动已取消'), false);
    }

    this.stream = stream;
    for (const track of stream.getVideoTracks()) track.addEventListener('ended', this.onTrackEnded);
    this.video.srcObject = stream;
    try {
      await waitForFirstFrame(this.video, () => generation !== this.generation, VIDEO_READY_TIMEOUT_MS, (cancel) => {
        this.cancelFirstFrame = cancel;
      });
    } catch (error) {
      // 等首帧期间被 stop()：这次启动已经没人要了。不能把它当成「启动失败」——
      // 否则用户停止之后，10 秒超时还会广播一条「摄像头启动失败」
      if (generation !== this.generation) return this.fail(new CameraManagerError('idle', '摄像头启动已取消'), false);
      const reason = error instanceof Error ? error.message : String(error);
      return this.fail(new CameraManagerError('error', reason || CAMERA_STATUS_ZH.error));
    } finally {
      this.cancelFirstFrame = null;
    }
    if (generation !== this.generation) return; // 期间已被 stop() 接管

    this.setStatus('streaming');
  }

  /** 停止所有 track、清空 srcObject，彻底释放摄像头。可重复调用 */
  stop(): void {
    this.release();
    if (this.current !== 'idle') this.setStatus('idle');
  }

  /** 释放摄像头并清空所有订阅 */
  dispose(): void {
    this.stop();
    this.listeners.clear();
  }

  /* ------------------------------------- 内部 ------------------------------------- */

  /** 把流从 video 上摘下来并停掉所有 track（不广播状态） */
  private release(): void {
    this.generation++;
    // 正在等首帧的话立刻停等：start() 会以「已取消」拒绝，而不是等到超时
    this.cancelFirstFrame?.();
    this.cancelFirstFrame = null;
    const stream = this.stream;
    this.stream = null;
    this.video.pause();
    this.video.srcObject = null;
    try {
      // 重置媒体元素，避免释放后仍停留着最后一帧
      this.video.load();
    } catch {
      /* 某些环境下 load() 会抛，忽略 */
    }
    if (!stream) return;
    for (const track of stream.getTracks()) {
      track.removeEventListener('ended', this.onTrackEnded);
      track.stop();
    }
  }

  private setStatus(status: CameraStatus, message: string = CAMERA_STATUS_ZH[status]): void {
    this.current = status;
    const info: CameraStatusInfo = { status, message };
    for (const listener of this.listeners) {
      try {
        listener(info);
      } catch {
        // 监听器里的异常不应该打断摄像头流程
      }
    }
  }

  private fail(error: CameraManagerError, recover = true): never {
    if (recover) {
      this.release();
      this.setStatus(error.status, error.message);
    }
    throw error;
  }

  /** 摄像头被系统或其他程序夺走：清干净并提示 */
  private onTrackEnded = (): void => {
    if (!this.stream) return;
    this.release();
    this.setStatus('unavailable', '摄像头连接已断开，请检查设备后重试');
  };
}

function stopTracks(stream: MediaStream): void {
  for (const track of stream.getTracks()) track.stop();
}

/** 等待首帧被取消（等待期间摄像头被停掉） */
class FirstFrameWaitCancelled extends Error {
  constructor() {
    super('摄像头启动已取消');
    this.name = 'FirstFrameWaitCancelled';
  }
}

/**
 * 等到 video 有可用的第一帧（readyState ≥ HAVE_CURRENT_DATA）。
 * registerCancel 收到一个取消函数：调用后以「已取消」拒绝，不用等到超时。
 */
function waitForFirstFrame(
  video: HTMLVideoElement,
  isStale: () => boolean,
  timeoutMs: number,
  registerCancel: (cancel: () => void) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let timer = 0;
    let finished = false;
    const cleanup = (): void => {
      window.clearTimeout(timer);
      video.removeEventListener('loadeddata', onLoadedData);
      video.removeEventListener('error', onMediaError);
    };
    const done = (): void => {
      finished = true;
      cleanup();
      resolve();
    };
    const failWith = (error: Error): void => {
      if (finished) return;
      finished = true;
      cleanup();
      reject(error);
    };
    const onLoadedData = (): void => {
      if (isStale()) return failWith(new FirstFrameWaitCancelled());
      if (video.readyState >= 2) done();
    };
    const onMediaError = (): void => failWith(new Error('摄像头画面无法解码'));
    timer = window.setTimeout(() => failWith(new Error(CAMERA_STATUS_ZH.error)), timeoutMs);
    registerCancel(() => failWith(new FirstFrameWaitCancelled()));

    if (video.readyState >= 2) return done();
    video.addEventListener('loadeddata', onLoadedData);
    video.addEventListener('error', onMediaError);
    // 流是活的，必须 play() 才会持续出帧。静音视频不受自动播放策略限制
    video.play().catch((error: unknown) => {
      if (isStale()) return;
      const name = (error as { name?: string } | null)?.name ?? '';
      if (name === 'AbortError') return; // 被 pause()/load() 打断，属于正常情况
      failWith(new Error(name === 'NotAllowedError' ? '浏览器阻止了摄像头画面播放，请再点一次启动' : CAMERA_STATUS_ZH.error));
    });
  });
}
