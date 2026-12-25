import { ICONS } from './icons';
import type { CameraDeviceInfo, UiActions, UiState } from './types';
import type { CameraStatus } from '../camera/types';
import type { HandFrame, HandObservation, TrackerPhase } from '../gesture/types';

type Delegate = NonNullable<UiState['delegate']>;

/** MediaPipe 手部骨架连线（关键点索引对） */
const CONNECTIONS: Array<[number, number]> = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8],
  [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16],
  [13, 17], [17, 18], [18, 19], [19, 20],
  [0, 17],
];
const TIPS = new Set([4, 8, 12, 16, 20]);

const TRACKER_TEXT: Record<TrackerPhase, string> = {
  off: '未启动',
  loading: '正在加载手势模型…',
  searching: '寻找手…',
  tracking: '追踪中',
};

/** 摄像头预览窗口：镜像视频 + 骨骼叠加 + 状态胶囊 + 骨骼/关闭按钮 */
export class CameraPreview {
  readonly root: HTMLElement;
  readonly video: HTMLVideoElement;

  private readonly actions: UiActions;
  private readonly overlay: HTMLCanvasElement;
  private readonly context: CanvasRenderingContext2D | null;
  private readonly idle: HTMLElement;
  private readonly idleTitle: HTMLElement;
  private readonly idleText: HTMLElement;
  /** 未开启 / 出错状态下显示的主按钮（启动 / 重试） */
  private readonly cameraButton: HTMLButtonElement;
  private readonly trackerChip: HTMLElement;
  private readonly trackerText: HTMLElement;
  private readonly privacy: HTMLElement;
  private readonly skeletonButton: HTMLButtonElement;
  private readonly stopButton: HTMLButtonElement;
  private readonly deviceSelect: HTMLSelectElement;
  private showSkeleton: boolean;
  private hands: readonly (HandFrame | null)[] = [];
  /** 原始观测（未滤波）：预览骨骼用它们画，保证线条跟手零延迟 */
  private rawHands: readonly HandObservation[] = [];

  constructor(actions: UiActions, options: { skeleton: boolean }) {
    this.actions = actions;
    this.showSkeleton = options.skeleton;

    this.root = document.createElement('aside');
    this.root.className = 'preview glass';
    this.root.dataset.testid = 'camera-preview';
    this.root.innerHTML = `
      <div class="preview__stage">
        <video class="preview__video" playsinline muted autoplay></video>
        <canvas class="preview__overlay"></canvas>
        <div class="preview__idle" data-interactive>
          <div class="preview__art">${ICONS.orbit}</div>
          <p class="preview__idle-title">用手势控制这片星河</p>
          <p class="preview__idle-text">握拳聚合、张开扩散、捏合看照片</p>
          <button class="btn btn--primary" type="button" data-testid="btn-camera">${ICONS.camera}<span>启动摄像头</span></button>
        </div>
      </div>
      <div class="preview__bar">
        <div class="preview__tracker" data-testid="tracker-chip"><i></i><span>手势识别未启动</span></div>
        <div class="preview__tools">
          <button class="icon-btn" type="button" data-testid="btn-skeleton" title="显示 / 隐藏手部骨骼" aria-label="显示或隐藏手部骨骼" aria-pressed="true"></button>
          <button class="icon-btn icon-btn--danger" type="button" data-testid="btn-camera-stop" title="关闭摄像头" aria-label="关闭摄像头">${ICONS.cameraOff}</button>
        </div>
      </div>
      <div class="preview__foot">
        <select class="preview__device" data-testid="camera-device" aria-label="选择摄像头" hidden></select>
        <p class="preview__privacy">画面仅在本地处理，不会上传</p>
      </div>
    `;

    this.video = this.root.querySelector('.preview__video') as HTMLVideoElement;
    this.deviceSelect = this.root.querySelector('[data-testid="camera-device"]') as HTMLSelectElement;
    this.overlay = this.root.querySelector('.preview__overlay') as HTMLCanvasElement;
    this.idle = this.root.querySelector('.preview__idle') as HTMLElement;
    this.idleTitle = this.root.querySelector('.preview__idle-title') as HTMLElement;
    this.idleText = this.root.querySelector('.preview__idle-text') as HTMLElement;
    this.trackerChip = this.root.querySelector('.preview__tracker') as HTMLElement;
    this.trackerText = this.trackerChip.querySelector('span') as HTMLElement;
    this.privacy = this.root.querySelector('.preview__privacy') as HTMLElement;
    this.skeletonButton = this.root.querySelector('[data-testid="btn-skeleton"]') as HTMLButtonElement;
    this.stopButton = this.root.querySelector('[data-testid="btn-camera-stop"]') as HTMLButtonElement;
    this.context = this.overlay.getContext('2d');

    this.cameraButton = this.root.querySelector('[data-testid="btn-camera"]') as HTMLButtonElement;
    this.cameraButton.addEventListener('click', () => this.actions.startCamera());
    this.skeletonButton.addEventListener('click', () => this.setSkeleton(!this.showSkeleton));
    this.stopButton.addEventListener('click', () => this.actions.stopCamera());
    this.deviceSelect.addEventListener('change', () => {
      if (this.deviceSelect.value) this.actions.selectCamera(this.deviceSelect.value);
    });
    this.setSkeleton(this.showSkeleton);
    this.setCamera('idle');
  }

  get skeletonVisible(): boolean {
    return this.showSkeleton;
  }

  setSkeleton(value: boolean): void {
    this.showSkeleton = value;
    this.skeletonButton.innerHTML = value ? ICONS.eye : ICONS.eyeOff;
    this.skeletonButton.setAttribute('aria-pressed', String(value));
    this.overlay.classList.toggle('is-hidden', !value);
    if (!value) this.clear();
  }

  setCamera(status: CameraStatus, message?: string): void {
    this.root.dataset.camera = status;
    const streaming = status === 'streaming';
    this.idle.classList.toggle('is-hidden', streaming);
    this.root.classList.toggle('is-live', streaming);

    switch (status) {
      case 'idle':
        this.idleTitle.textContent = '用手势控制这片星河';
        this.idleText.textContent = '握拳聚合、张开扩散、捏合看照片';
        this.cameraButton.innerHTML = `${ICONS.camera}<span>启动摄像头</span>`;
        break;
      case 'starting':
        this.idleTitle.textContent = '正在启动摄像头…';
        this.idleText.textContent = '请留意浏览器弹出的授权窗口，选择「允许」';
        this.cameraButton.innerHTML = `${ICONS.camera}<span>启动中…</span>`;
        break;
      case 'denied':
        this.idleTitle.textContent = '没有获得摄像头权限';
        this.idleText.textContent = '点击地址栏旁的摄像头图标选择「允许」，然后再试一次';
        this.cameraButton.innerHTML = `${ICONS.camera}<span>重试</span>`;
        break;
      case 'unavailable':
        this.idleTitle.textContent = '没有找到摄像头';
        this.idleText.textContent = '请连接摄像头，或检查它是否被其他程序占用';
        this.cameraButton.innerHTML = `${ICONS.camera}<span>重试</span>`;
        break;
      case 'error':
        this.idleTitle.textContent = '摄像头启动失败';
        this.idleText.textContent = message ?? '请检查摄像头是否被其他程序占用';
        this.cameraButton.innerHTML = `${ICONS.camera}<span>重试</span>`;
        break;
      default:
        break;
    }
    this.cameraButton.disabled = status === 'starting';
    // 设备选择框只在出画面时出现：设备名要等授权之后才拿得到，由 App 在启动成功后再填进来
    if (!streaming) this.deviceSelect.hidden = true;
    if (!streaming) {
      this.clear();
      this.hands = [];
    }
  }

  /**
   * 可选的摄像头列表。只有两台及以上、且都拿得到设备名时才显示——
   * 有的机器默认设备是虚拟摄像头（OBS / DroidCam），不让用户选的话画面里永远不是真实的镜头。
   */
  setDevices(devices: readonly CameraDeviceInfo[], currentLabel: string): void {
    const select = this.deviceSelect;
    const usable = this.root.classList.contains('is-live') && devices.length > 1 && devices.every((device) => device.label !== '');
    if (!usable) {
      select.hidden = true;
      select.replaceChildren();
      return;
    }
    select.replaceChildren(
      ...devices.map((device) => {
        const option = document.createElement('option');
        option.value = device.deviceId;
        option.textContent = device.label;
        option.selected = device.label === currentLabel;
        return option;
      }),
    );
    select.hidden = false;
  }

  setTracker(phase: TrackerPhase, gestureText: string, handCount: number): void {
    this.root.dataset.tracker = phase;
    this.trackerChip.classList.toggle('is-tracking', phase === 'tracking');
    this.trackerChip.classList.toggle('is-loading', phase === 'loading');
    if (phase === 'loading') this.trackerText.textContent = TRACKER_TEXT.loading;
    else if (phase === 'tracking') this.trackerText.textContent = gestureText || TRACKER_TEXT.tracking;
    else if (phase === 'searching') this.trackerText.textContent = handCount > 0 ? '追踪中' : TRACKER_TEXT.searching;
    else this.trackerText.textContent = '手势识别未启动';
  }

  setMeta(delegate: Delegate | null, inferenceFps: number, threaded = false): void {
    // 后台线程是「识别不拖累渲染」的关键，所以把它一并写出来：出问题时一眼能看出走的是哪条路径
    const thread = threaded ? '后台线程' : '主线程';
    this.privacy.textContent =
      delegate && inferenceFps > 0
        ? `本地识别 · ${delegate} · ${thread} · ${inferenceFps.toFixed(0)} 次/秒 · 不上传`
        : '画面仅在本地处理，不会上传';
  }

  setHands(hands: readonly (HandFrame | null)[]): void {
    this.hands = hands;
    this.draw();
  }

  /**
   * 喂入原始观测（每次推理的 MediaPipe 原始关键点，未经过滤波）。
   * 预览骨骼线条用它画——滤波会带来「手缓慢移动时线条跟不上」的延迟，原始坐标则零延迟跟手。
   */
  setRawHands(observations: readonly HandObservation[]): void {
    this.rawHands = observations;
    this.draw();
  }

  private clear(): void {
    this.rawHands = [];
    this.context?.clearRect(0, 0, this.overlay.width, this.overlay.height);
  }

  private draw(): void {
    const context = this.context;
    if (!context || !this.showSkeleton) return;
    const rect = this.overlay.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    const width = Math.round(rect.width * ratio);
    const height = Math.round(rect.height * ratio);
    if (this.overlay.width !== width || this.overlay.height !== height) {
      this.overlay.width = width;
      this.overlay.height = height;
    }
    context.clearRect(0, 0, width, height);

    // object-fit: cover 的坐标映射：视频宽高比和预览窗（4:3）不一致时，画面会被等比放大后
    // 左右或上下裁切。关键点归一化坐标是相对「视频帧」的，直接乘宽高会和画面错位——
    // 越靠画面边缘偏得越多，骨骼看起来就「识别不准」。这里按 cover 的裁切量做同样的换算。
    const vw = this.video.videoWidth;
    const vh = this.video.videoHeight;
    // 未镜像帧上的显示位置；再翻一次 x 得到镜像后的屏幕位置（视频是 CSS scaleX(-1)）
    const cover =
      vw > 0 && vh > 0
        ? (() => {
            const scale = Math.max(width / vw, height / vh);
            const dispW = vw * scale;
            const dispH = vh * scale;
            return {
              offX: (width - dispW) / 2,
              offY: (height - dispH) / 2,
              dispW,
              dispH,
            };
          })()
        : { offX: 0, offY: 0, dispW: width, dispH: height };
    // 归一化坐标（视频帧系）→ 镜像后的屏幕坐标
    const toScreen = (nx: number, ny: number): { x: number; y: number } => ({
      x: width - (cover.offX + nx * cover.dispW),
      y: cover.offY + ny * cover.dispH,
    });

    // 骨骼线条优先用原始观测坐标（零延迟）；没有原始数据时退回滤波后的 HandFrame（例如回放测试）
    if (this.rawHands.length > 0) {
      for (const obs of this.rawHands) {
        if (!obs || obs.landmarks.length !== 21) continue;
        const color = obs.handedness === 'Left' ? '#4ff0d0' : '#ffd27a';
        // 原始观测未镜像，这里在屏幕映射里一并镜像回去对齐画面
        const points = obs.landmarks.map((p) => toScreen(p.x, p.y));
        this.strokeSkeleton(context, color, points, ratio);
      }
    } else {
      for (const hand of this.hands) {
        if (!hand) continue;
        const color = hand.hand === 'Left' ? '#4ff0d0' : '#ffd27a';
        // HandFrame 的关键点已经镜像过（x' = 1 - x），换算时先翻回视频帧系
        const points = hand.landmarks.map((p) => toScreen(1 - p.x, p.y));
        if (points.length < 21) continue;
        this.strokeSkeleton(context, color, points, ratio);
      }
    }

    // 捏合时在指针处画一个高亮圆环（用滤波后的稳定判定，不受原始抖动影响）
    for (const hand of this.hands) {
      if (!hand || !hand.pinching) continue;
      const p = toScreen(1 - hand.x, hand.y);
      context.strokeStyle = '#ffffff';
      context.lineWidth = 1.4 * ratio;
      context.beginPath();
      context.arc(p.x, p.y, 7 * ratio, 0, Math.PI * 2);
      context.stroke();
    }
    context.globalAlpha = 1;
    context.shadowBlur = 0;
  }

  /** 画一条手的骨骼线 + 关键点 */
  private strokeSkeleton(
    context: CanvasRenderingContext2D,
    color: string,
    points: Array<{ x: number; y: number }>,
    ratio: number,
  ): void {
    context.lineCap = 'round';
    context.lineJoin = 'round';
    context.shadowColor = color;
    context.shadowBlur = 6 * ratio;
    context.strokeStyle = color;
    context.globalAlpha = 0.85;
    context.lineWidth = 1.6 * ratio;
    context.beginPath();
    for (const [a, b] of CONNECTIONS) {
      context.moveTo(points[a].x, points[a].y);
      context.lineTo(points[b].x, points[b].y);
    }
    context.stroke();

    context.fillStyle = '#ffffff';
    for (let i = 0; i < points.length; i++) {
      const tip = TIPS.has(i);
      context.beginPath();
      context.arc(points[i].x, points[i].y, (tip ? 3 : 1.9) * ratio, 0, Math.PI * 2);
      context.fill();
    }
  }

  dispose(): void {
    this.clear();
  }
}
