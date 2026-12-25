import { Group, Vector3 } from 'three';
import { HolidayMusic } from '../audio/Music';
import { CameraManager } from '../camera/CameraManager';
import { HandTrackingSession } from '../camera/HandTrackingSession';
import type { SessionOptions } from '../camera/HandTrackingSession';
import type { Delegate } from '../camera/HandTracker';
import type { CameraStatus } from '../camera/types';
import { DelayedTrack, type TrackPoint } from '../core/DelayedTrack';
import { damp, smoothstep } from '../core/math';
import { QUALITY_PRESETS, detectQualityTier } from '../core/quality';
import type { QualityPreset, QualityTier, SceneModule } from '../core/types';
import { AuroraSky } from '../effects/AuroraSky';
import { Ground } from '../effects/Ground';
import { GroundRings } from '../effects/GroundRings';
import { Mountains } from '../effects/Mountains';
import { MeteorShower } from '../effects/Meteors';
import { Snowfall } from '../effects/Snowfall';
import { StarField } from '../effects/StarField';
import { GestureController } from '../gesture/GestureController';
import type { GestureEvent, GestureLabel, GestureOutput, HandObservation, TrackerPhase } from '../gesture/types';
import { BURST_TIMELINE } from '../particles/burstTimeline';
import { EnergyCore } from '../particles/EnergyCore';
import { Ornaments } from '../particles/Ornaments';
import { ParticleTree } from '../particles/ParticleTree';
import { SpiralBuilder } from '../particles/SpiralBuilder';
import { TreeStar } from '../particles/TreeStar';
import type { PhotoCard } from '../photos/PhotoCard';
import { PhotoManager } from '../photos/PhotoManager';
import {
  uploadLibraryPhotos,
  listLibraryPhotos,
  type LibraryPhoto,
} from '../photos/photoLibrary';
import { AnimationLoop } from '../runtime/AnimationLoop';
import { PerformanceMonitor } from '../runtime/PerformanceMonitor';
import { PointerControls } from '../scene/PointerControls';
import { SceneManager } from '../scene/SceneManager';
import { ParticleText } from '../text/ParticleText';
import type { CameraDeviceInfo, UiActions, UiState } from '../ui/types';
import { createUI } from '../ui/UI';
import { BuildDirector } from './BuildDirector';

const MUSIC_PREF = 'aurora.music';
/** 上次在下拉框里选过的摄像头（存设备名；换一台机器或换接口时名字可能变，对不上就用默认设备） */
const CAMERA_PREF = 'aurora.camera';
/** 没有手之后，粒子保持当前形态多久再缓慢收回成树 */
const MORPH_HOLD_SECONDS = 3.5;

/**
 * 构建时把仓库根 `user-photos/` 里的图片打包进产物，作为纯静态部署（如 GitHub Pages）的照片清单。
 * 静态站点没有 `/api/photos/list` 接口，`listLibraryPhotos()` 因此回退到这份清单来展示用户放进仓库的照片；
 * dev / preview 下仍优先走本地接口（可上传落盘、按修改时间排序），行为不变。
 * 资源 URL 由 Vite 生成并自动带 base 前缀；按文件名排序，改文件名前缀即可调整展示顺序。
 */
const STATIC_LIBRARY_PHOTOS: readonly LibraryPhoto[] = Object.entries(
  import.meta.glob<string>('/user-photos/*.{png,jpg,jpeg,webp,gif,bmp,avif}', {
    eager: true,
    query: '?url',
    import: 'default',
  }),
)
  .map(([path, url]) => ({ name: path.slice(path.lastIndexOf('/') + 1), url, size: 0, mtime: 0 }))
  .sort((a, b) => a.name.localeCompare(b.name));

/**
 * 摄像头开着时的渲染帧率上限（0 = 不限）。
 *
 * 识别（MediaPipe）与场景渲染抢同一块显卡。实测（1080p、高画质、30fps 摄像头、画面里一只手）：
 *   不限帧 / 上限 60 → 显卡 3D 占用 73%～83%，单次推理涨到 67ms，手势到画面延迟 354ms；
 *   上限 40 → 推理 67ms，仍然抢不过来；
 *   上限 35 → 显卡 52%～59%，推理 26.5ms、23 次/秒，场景 33 帧/秒，**超过 25ms 的帧 0%**。
 * 所以有手时取 35：渲染足够连续，显卡留出余量给识别。没手时识别只跑手掌检测、便宜得多，
 * 就放回 60 帧/秒把画面还给用户。
 */
const CAMERA_RENDER_FPS_IDLE = 60;
const CAMERA_RENDER_FPS_HANDS = 35;
/** 指针移动超过这个距离（归一化）才重新做一次拾取：每帧都拾取会白跑一遍射线与矩阵更新 */
const PICK_EPSILON = 0.004;

const EMPTY_OUTPUT = (): GestureOutput => ({
  hands: [null, null],
  handCount: 0,
  morphTarget: null,
  nav: { active: false, dx: 0, dy: 0 },
  pinchZoom: { active: false, scale: 1 },
  pointer: { active: false, x: 0.5, y: 0.5, pinching: false },
  events: [],
});

/** 暴露给自动化测试与调试的只读快照 */
export interface AppSnapshot {
  morph: number;
  morphTarget: number | null;
  burstTime: number;
  build: number;
  intro: 'playing' | 'done';
  rig: { theta: number; phi: number; radius: number };
  camera: CameraStatus;
  /** 当前在用的摄像头名称（来自轨道的 label）；没开时为空字符串 */
  cameraLabel: string;
  tracker: TrackerPhase;
  delegate: Delegate | null;
  handCount: number;
  pointer: { x: number; y: number; active: boolean; pinching: boolean };
  photos: { focused: string | null; grabbed: string | null; hovered: string | null; count: number };
  fps: number;
  tier: QualityTier;
  qualityMode: 'auto' | QualityTier;
  musicOn: boolean;
  /** 渲染循环累计的动画时间（秒） */
  time: number;
}

export interface AppOptions {
  canvas: HTMLCanvasElement;
  uiRoot: HTMLElement;
  /** 跳过片头直接进入完成态 */
  skipIntro?: boolean;
  quality?: QualityTier;
  /** 摄像头开着时的渲染帧率上限（0 = 不限）；不传时按有没有手自动取 60 / 35 */
  renderFps?: number;
  /** 推理后端：'inline' 强制在主线程推理（排查问题用），默认优先后台线程 */
  tracker?: 'auto' | 'worker' | 'inline';
}

/**
 * 应用集成层：创建全部模块，把手势 / 鼠标 / UI 的输入翻译成对场景的操作。
 *
 * 优先级规则：
 *   1. 双手模式（缩放）> 单手导航；
 *   2. 捏住照片时，这只手只负责照片，不旋转场景；
 *   3. 有选中照片时双手缩放作用于照片，否则作用于整个场景；
 *   4. 有手时形态由手势决定，没有手时保留手动按钮的设定。
 */
export class App {
  private readonly canvas: HTMLCanvasElement;
  private readonly uiRoot: HTMLElement;
  private readonly options: AppOptions;

  private sm!: SceneManager;
  private ui!: ReturnType<typeof createUI>;
  private loop = new AnimationLoop();
  private perf!: PerformanceMonitor;
  private controls!: PointerControls;
  private music = new HolidayMusic();

  private tree!: ParticleTree;
  private spiral!: SpiralBuilder;
  private star!: TreeStar;
  private ornaments!: Ornaments;
  private core!: EnergyCore;
  private rings!: GroundRings;
  private aurora!: AuroraSky;
  private stars!: StarField;
  private mountains!: Mountains;
  private ground!: Ground;
  private snow!: Snowfall;
  private meteors!: MeteorShower;
  private photos!: PhotoManager;
  private text!: ParticleText;
  private director!: BuildDirector;
  private modules: SceneModule[] = [];
  private readonly treeRoot = new Group();

  private cameraManager!: CameraManager;
  private session: HandTrackingSession | null = null;
  private trackerPhase: TrackerPhase = 'off';
  private cameraStatus: CameraStatus = 'idle';
  private delegate: Delegate | null = null;
  private latest: GestureOutput = EMPTY_OUTPUT();
  private hadHands = false;
  private gestureCard: PhotoCard | null = null;
  private gesturePointerActive = false;
  private zoomWasActive = false;
  private lastZoomScale = 1;
  private morphSource: 'gesture' | 'manual' = 'manual';
  private idleMorph = 0;

  private mousePointers = 0;
  /**
   * 照片指针的延迟回放：卡片要跟着手连续地走，而不是每次推理跳一格。
   * （场景导航已改为「位置→速度」直接映射，不再需要延迟回放。）
   */
  private readonly pointerTrack = new DelayedTrack();
  private readonly pointerSample: TrackPoint = { x: 0, y: 0 };
  /** 上一次做拾取时的指针位置 */
  private lastPick: TrackPoint = { x: -1, y: -1 };
  private navActive = false;
  /** ?renderfps=N 指定的固定上限；null = 按有没有手自动取 */
  private readonly renderCapOverride: number | null;
  private readonly burstDirection = new Vector3(0, 0.3, 1);
  private exposureKick = 0;
  /** 螺旋光带当前亮度（阻尼追随目标值） */
  private spiralLevel = 1;
  private uiAccumulator = 0;
  private disposed = false;
  private startingCamera = false;
  /** 用户主动开 / 关 / 切换摄像头的次数：用来作废过期的自动重启 */
  private cameraIntent = 0;
  /** 当前指定的摄像头（null = 浏览器默认的那台）。设备名要授权之后才拿得到，所以总是先开默认设备再切换 */
  private cameraDeviceId: string | null = null;
  /** 想用的摄像头：设备名的关键词（不区分大小写），来自 ?camera= 或上次的选择 */
  private cameraPreference = readCameraPreference();

  private readonly actions: UiActions = {
    startCamera: () => void this.startCamera(),
    stopCamera: () => void this.stopCamera(),
    selectCamera: (deviceId) => void this.selectCamera(deviceId),
    uploadPhotos: (files) => void this.uploadPhotos(files),
    setMorph: (mode) => this.setMorph(mode),
    burst: () => this.requestBurst(0, 0),
    replayBuild: () => this.replay(),
    toggleMusic: () => void this.toggleMusic(),
    screenshot: () => this.screenshot(),
    setQuality: (mode) => this.setQuality(mode),
    closeFocus: () => this.photos?.unfocus(),
    skipIntro: () => this.director?.skip(),
  };

  constructor(options: AppOptions) {
    this.options = options;
    this.canvas = options.canvas;
    this.uiRoot = options.uiRoot;
    const cap = options.renderFps;
    this.renderCapOverride = typeof cap === 'number' && Number.isFinite(cap) && cap >= 0 ? Math.round(cap) : null;
  }

  async start(): Promise<void> {
    // 默认档位交给硬件探测（核显/集显会判到 medium 或 low），而不是硬编码 high——
    // 否则核显带不动 48000 粒子 + 1.75 pixelRatio + 景深 + Bloom，拖拽/点击整体卡顿。
    // 只有显式传了 ?q=high 才强制高画质。
    const preset = QUALITY_PRESETS[this.options.quality ?? detectQualityTier()];
    this.sm = new SceneManager({ canvas: this.canvas, quality: preset });

    // --- 环境层 ---
    this.aurora = new AuroraSky(preset);
    this.stars = new StarField(preset);
    this.mountains = new Mountains(preset);
    this.ground = new Ground(preset);
    this.snow = new Snowfall(preset);
    this.meteors = new MeteorShower(preset);
    // --- 树 ---
    this.tree = new ParticleTree(preset);
    this.spiral = new SpiralBuilder(preset);
    this.ornaments = new Ornaments(preset);
    this.core = new EnergyCore(preset);
    this.star = new TreeStar(preset);
    this.rings = new GroundRings(preset);
    // --- 前景层 ---
    this.photos = new PhotoManager({ camera: this.sm.camera, maxCards: 12 });
    this.text = new ParticleText(this.sm.camera, preset);

    this.modules = [
      this.aurora,
      this.stars,
      this.mountains,
      this.ground,
      this.snow,
      this.meteors,
      this.tree,
      this.spiral,
      this.ornaments,
      this.core,
      this.star,
      this.rings,
      this.photos,
      this.text,
    ];

    // 场景层级：环境 → 地面 → 树（整体缓慢自转）→ 地轨 / 能量核心 / 树顶星 / 照片 / 雪 / 标题
    this.treeRoot.add(this.tree.object3D, this.spiral.object3D, this.ornaments.object3D);
    this.sm.scene.add(
      this.aurora.object3D,
      this.stars.object3D,
      this.mountains.object3D,
      this.ground.object3D,
      this.meteors.object3D,
      this.tree.reflection,
      this.treeRoot,
      this.rings.object3D,
      this.core.object3D,
      this.star.object3D,
      this.photos.object3D,
      this.snow.object3D,
      this.text.object3D,
    );

    this.ui = createUI(this.uiRoot, this.actions);
    this.cameraManager = new CameraManager(this.ui.video);
    this.cameraManager.onStatus((info) => this.onCameraStatus(info.status, info.message));

    this.controls = new PointerControls(this.canvas, this.sm.rig);
    this.controls.onHover = (point) => this.onMouseHover(point);
    this.controls.onTap = (point) => this.onMouseTap(point);
    this.controls.capture = (point, phase) => this.onMouseCapture(point, phase);
    this.controls.attach();
    this.canvas.addEventListener('pointerdown', this.trackPointerDown);
    this.canvas.addEventListener('pointerup', this.trackPointerUp);
    this.canvas.addEventListener('pointercancel', this.trackPointerUp);
    this.canvas.addEventListener('webglcontextlost', this.onContextLost);
    this.canvas.addEventListener('webglcontextrestored', this.onContextRestored);
    window.addEventListener('resize', this.resize);
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('pointerdown', this.onFirstGesture, { passive: true });

    this.tree.on('burstPeak', () => this.onBurstPeak());
    this.photos.on('focus', () => this.onFocusChanged(true));
    this.photos.on('unfocus', () => this.onFocusChanged(false));

    this.perf = new PerformanceMonitor(preset, { auto: this.options.quality === undefined });
    this.perf.onTierChange = (tier) => this.applyQuality(QUALITY_PRESETS[tier]);

    this.director = new BuildDirector({
      tree: this.tree,
      spiral: this.spiral,
      star: this.star,
      ornaments: this.ornaments,
      core: this.core,
      rings: this.rings,
      text: this.text,
      photos: this.photos,
    });
    this.director.onDone = () => this.ui.update({ intro: 'done' });

    this.resize();
    void this.text.build();
    void this.initPhotos();

    this.ui.update({ intro: 'playing', tier: preset.tier, qualityMode: this.perf.isAuto ? 'auto' : preset.tier });
    this.director.play();
    if (this.options.skipIntro) this.director.skip();

    this.loop.onTick = (dt, elapsed) => this.tick(dt, elapsed);
    this.updateRenderCap();
    this.loop.start();

    this.exposeDebugApi();
  }

  dispose(): void {
    this.disposed = true;
    this.loop.stop();
    void this.stopCamera();
    window.removeEventListener('resize', this.resize);
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('pointerdown', this.onFirstGesture);
    this.canvas.removeEventListener('pointerdown', this.trackPointerDown);
    this.canvas.removeEventListener('pointerup', this.trackPointerUp);
    this.canvas.removeEventListener('pointercancel', this.trackPointerUp);
    this.canvas.removeEventListener('webglcontextlost', this.onContextLost);
    this.canvas.removeEventListener('webglcontextrestored', this.onContextRestored);
    this.controls.detach();
    for (const module of this.modules) module.dispose();
    this.cameraManager.dispose();
    this.music.dispose();
    this.ui.dispose();
    this.sm.dispose();
  }

  // ---------------------------------------------------------------------------
  // 主循环
  // ---------------------------------------------------------------------------

  private tick(dt: number, elapsed: number): void {
    this.director.update(dt);
    // 没有摄像头、但有通过调试接口注入的手：同样要推进控制器的超时逻辑，
    // 手「离开」后才会发出 pinchEnd 并让形态收回。与识别会话的看门狗一样，只在一段时间
    // 没有新数据时才推进——无新数据的 tick 会清空挥手检测器的连续帧计数，不能每帧都调。
    if (!this.session && this.injectController && this.hadHands && performance.now() - this.lastInjectTime > 120) {
      const output = this.injectController.tick(performance.now());
      if (output.events.length > 0 || output.handCount === 0) this.onGestureOutput(output);
    }
    this.applyGestureState(dt, performance.now());

    // 爆发后粒子飞散的区间：树「不在场」的东西（螺旋光带、装饰球）都要一起让位，
    // 重聚将完成时再回来；否则会剩下一圈光带弹簧和一棵彩球组成的「幽灵树」
    const burst = this.tree.burstTime;
    const flightStart = BURST_TIMELINE.charge + BURST_TIMELINE.hold;
    const scattering = burst >= flightStart && burst < flightStart + BURST_TIMELINE.flight - 0.9 ? 0 : 1;

    // 螺旋光带：构建时全力发光；成型后退为低亮度的流动微光，把画面让给粒子树；
    // 星河形态与爆发飞散时隐去；爆发起步的一瞬间回亮一下，呼应能量释放
    const burstFlash = burst >= 0 ? Math.max(0, 1 - burst / 1.1) : 0;
    const spiralTarget = this.director.isPlaying ? 1 : (0.3 + 0.7 * burstFlash) * (1 - this.tree.morph) * (0.06 + 0.94 * scattering);
    this.spiralLevel = damp(this.spiralLevel, spiralTarget, 5, dt);
    this.spiral.setIntensity(this.spiralLevel);

    this.ornaments.setPresence(scattering * (1 - smoothstep(0.05, 0.6, this.tree.morph)));

    for (const module of this.modules) module.update(dt, elapsed);
    // 整树缓慢自转：让分层枝叶与装饰球产生视差，画面保持「活着」
    this.treeRoot.rotation.y += dt * 0.045;

    // 聚焦照片时把景深对焦拉到照片上，背景被柔化；被抓到手前的卡片同样保持清晰
    const focusTarget = this.photos.focused ?? this.photos.grabbed;
    if (focusTarget) this.sm.setFocusDistance(this.sm.camera.position.distanceTo(focusTarget.object3D.position));

    this.exposureKick *= Math.exp(-4.5 * dt);
    this.sm.exposure = 1.0 + this.exposureKick * 0.75;
    this.sm.rig.update(dt);
    this.sm.render(elapsed);

    this.perf.sample(dt, this.loop.maxFps);
    this.pushUiState(dt);
  }

  private applyGestureState(dt: number, now: number): void {
    const out = this.latest;
    const rig = this.sm.rig;

    if (!this.director.isPlaying) {
      if (out.morphTarget !== null) {
        this.morphSource = 'gesture';
        this.idleMorph = 0;
        this.tree.setMorphTarget(out.morphTarget);
      } else if (this.morphSource === 'gesture') {
        // 手离开后先保持当前形态，再缓慢收回成树，避免任何突兀的跳变
        this.idleMorph += dt;
        if (this.idleMorph > MORPH_HOLD_SECONDS) this.tree.setMorphTarget(0);
      }
    }

    // 手势导航：用「手的绝对位置 → 角速度」直接映射（参考社区圣诞树项目的丝滑做法）。
    // 手偏离画面中心越远转速越快，手回中心转速归零；速度由 CameraRig 每帧连续施加并阻尼平滑，
    // 不再经过「位移增量 + 延迟回放」——那条链路带固定 60～220ms 延迟，手动了画面慢半拍才跟。
    // out.nav.active 复用控制器已有的「单手、稳定、未捏合、非双手」判定。
    if (out.nav.active) {
      // 指针位置 0..1（x 向右、y 向下）。偏移量 ∈ [-0.5, 0.5]，死区内的微小偏移视为「想停」
      const offX = out.pointer.x - 0.5;
      const offY = out.pointer.y - 0.5;
      const dead = 0.06; // 中心死区：手在中心附近画面保持静止，不因手部抖动而乱转
      const deadX = Math.abs(offX) < dead ? 0 : (offX - Math.sign(offX) * dead);
      const deadY = Math.abs(offY) < dead ? 0 : (offY - Math.sign(offY) * dead);
      // 增益：手从死区边缘滑到画面边缘，最高角速度约 0.9 弧度/秒（参考项目约 0.075*速度，量级相近）
      const GAIN = 2.2;
      // 方向（用户预期）：手向上移 → 仰视看树底（phi 增大）；手向下移 → 俯视看树顶（phi 减小）。
      // CameraRig 的 phi 是自 +Y 的极角：phi 增大 = 相机下沉到目标下方 = 仰视看树底。
      // 水平：手向右移 → theta 减小（树向右转，即视角看树的左侧），与鼠标拖拽方向一致。
      const omegaTheta = -deadX * GAIN;
      const omegaPhi = -deadY * GAIN;
      rig.setOrbitVelocity(omegaTheta, omegaPhi, true);
    } else {
      rig.setOrbitVelocity(0, 0, false);
    }
    this.sm.rig.dragging = this.navActive || this.mousePointers > 0;

    if (out.pinchZoom.active) {
      if (this.zoomWasActive) {
        const factor = out.pinchZoom.scale / this.lastZoomScale;
        if (Number.isFinite(factor) && factor > 0.5 && factor < 2) {
          if (this.photos.hasSelection()) this.photos.applyZoom(factor);
          else rig.zoom(factor);
        }
      }
      this.zoomWasActive = true;
      this.lastZoomScale = out.pinchZoom.scale;
    } else {
      this.zoomWasActive = false;
      this.lastZoomScale = 1;
    }

    if (this.gesturePointerActive && this.pointerTrack.sample(now, this.pointerSample)) {
      const point = this.pointerSample;
      const ndc = this.toNdc(point);
      if (this.gestureCard && this.photos.grabbed === this.gestureCard) {
        this.photos.dragTo(ndc.x, ndc.y);
      } else if (!this.photos.focused) {
        // 拾取要遍历卡片、更新世界矩阵、再做射线求交：指针没动就不必重复做
        const moved = Math.hypot(point.x - this.lastPick.x, point.y - this.lastPick.y);
        if (moved > PICK_EPSILON) {
          this.lastPick = { x: point.x, y: point.y };
          this.photos.setHovered(this.photos.pick(ndc.x, ndc.y));
        }
      }
    } else if (!out.pointer.active && this.gesturePointerActive) {
      this.gesturePointerActive = false;
      this.lastPick = { x: -1, y: -1 };
      if (this.photos.hovered) this.photos.setHovered(null);
    }
  }

  private onGestureOutput = (out: GestureOutput): void => {
    this.latest = out;
    const now = performance.now();
    // 导航改为「位置→速度」直接映射（见 applyGestureState），不再走位移增量回放，这里只保留激活标记。
    this.navActive = out.nav.active;
    if (out.pointer.active) {
      this.gesturePointerActive = true;
      this.pointerTrack.push(now, out.pointer.x, out.pointer.y);
    }
    for (const event of out.events) this.onGestureEvent(event);
    out.events.length = 0;
    if (out.handCount > 0 || this.hadHands) this.ui.setHands(out.hands);
    const handsChanged = (out.handCount > 0) !== this.hadHands;
    this.hadHands = out.handCount > 0;
    // 手出现 / 离开会改变渲染帧率上限（有手时把更多显卡让给识别）
    if (handsChanged) this.updateRenderCap();
    // 片头期间用户已经伸手操作：直接进入可交互状态，不让开场动画挡住用户
    if (this.director.isPlaying && (out.morphTarget ?? 0) > 0.6) this.director.skip();
  };

  private onGestureEvent(event: GestureEvent): void {
    switch (event.type) {
      case 'burst': {
        const length = Math.hypot(event.x, event.y) || 1;
        this.requestBurst(event.x / length, event.y / length);
        break;
      }
      case 'pinchStart': {
        if (this.director.isPlaying) this.director.skip();
        // 捏合 → 随机展示一张照片（参考项目 Timo8848 的做法：捏合即抓取，不必精确指到卡片）。
        // 张开手（pinchEnd）时取消展示——「捏住 = 看，松开 = 放回去」，跟真实抓取的动作一致。
        if (!this.photos.focused) {
          const card = this.pickRandomPhoto();
          if (card) this.photos.focus(card);
        }
        break;
      }
      case 'pinchEnd': {
        if (this.gestureCard && this.photos.grabbed === this.gestureCard) this.photos.release();
        this.gestureCard = null;
        // 张开手 → 收回正在展示的照片
        if (this.photos.focused) this.photos.unfocus();
        break;
      }
      case 'gesture':
      case 'handsChange':
        break;
    }
  }

  private toNdc(pointer: { x: number; y: number }): { x: number; y: number } {
    return { x: pointer.x * 2 - 1, y: 1 - pointer.y * 2 };
  }

  /** 随机挑一张当前可见（未被树完全挡住）的照片，用于捏合展示 */
  private pickRandomPhoto(): PhotoCard | null {
    const visible = this.photos.cards.filter((card) => card.pickable && !this.photos.isCovered(card));
    if (visible.length === 0) return this.photos.cards.find((card) => card.pickable) ?? null;
    return visible[Math.floor(Math.random() * visible.length)];
  }

  // ---------------------------------------------------------------------------
  // 能量爆发
  // ---------------------------------------------------------------------------

  private requestBurst(nx: number, ny: number): void {
    if (this.director.isPlaying) {
      this.director.skip();
      return;
    }
    if (this.photos.focused) return;
    // 聚能与扩散初期不接受新的爆发，避免两次爆发叠在一起互相打架
    if (this.tree.burstTime >= 0 && this.tree.burstTime < 1.4) return;

    const matrix = this.sm.camera.matrixWorld;
    const right = new Vector3().setFromMatrixColumn(matrix, 0);
    const up = new Vector3().setFromMatrixColumn(matrix, 1);
    const direction = this.burstDirection.copy(right).multiplyScalar(nx).addScaledVector(up, ny);
    if (direction.lengthSq() < 0.2) direction.set(0, 0.3, 1);
    direction.normalize();

    this.tree.burst(direction);
    this.core.burst(direction);
  }

  /** 扩散开始的一瞬间：所有系统同时对这次爆发做出反应 */
  private onBurstPeak(): void {
    const direction = this.burstDirection;
    this.rings.burst(direction);
    this.photos.scatter(direction);
    this.star.pulse(1);
    this.ornaments.pulse(1);
    this.ground.pulse(1);
    this.aurora.pulse(1);
    this.text.pulse(0.6);
    this.sm.rig.shake(0.14);
    this.exposureKick = 1;
    this.music.burst();
  }

  // ---------------------------------------------------------------------------
  // 鼠标 / 触摸备用操作
  // ---------------------------------------------------------------------------

  private trackPointerDown = (): void => {
    this.mousePointers++;
  };

  private trackPointerUp = (): void => {
    this.mousePointers = Math.max(0, this.mousePointers - 1);
  };

  private onMouseHover(point: { x: number; y: number }): void {
    if (this.gesturePointerActive) return;
    this.photos.setHovered(this.photos.focused ? null : this.photos.pick(point.x, point.y));
  }

  private onMouseTap(point: { x: number; y: number }): void {
    const card = this.photos.pick(point.x, point.y);
    if (card && card.state !== 'focused') this.photos.focus(card);
    else if (!card && this.photos.focused) this.photos.unfocus();
  }

  private onMouseCapture(point: { x: number; y: number }, phase: 'start' | 'move' | 'end'): boolean {
    if (this.photos.focused) return false;
    if (phase === 'start') {
      const card = this.photos.pick(point.x, point.y);
      if (!card) return false;
      this.dragOrigin = point;
      this.dragCard = card;
      this.dragMoved = false;
      this.photos.grab(card, point.x, point.y);
      return true;
    }
    if (!this.dragCard) return false;
    if (phase === 'move') {
      if (Math.hypot(point.x - this.dragOrigin.x, point.y - this.dragOrigin.y) > 0.03) this.dragMoved = true;
      this.photos.dragTo(point.x, point.y);
    } else {
      // 几乎没有位移：视为点选，进入独立展示
      if (!this.dragMoved) {
        this.photos.release();
        this.photos.focus(this.dragCard);
      } else {
        this.photos.release();
      }
      this.dragCard = null;
    }
    return true;
  }

  private dragOrigin = { x: 0, y: 0 };
  private dragCard: PhotoCard | null = null;
  private dragMoved = false;

  private onFocusChanged(focused: boolean): void {
    if (!focused) this.sm.setFocusDistance(null);
    this.ui.update({ focused });
    if (focused) this.music.chime();
  }

  // ---------------------------------------------------------------------------
  // 摄像头与手势
  // ---------------------------------------------------------------------------

  async startCamera(): Promise<void> {
    if (this.session || this.startingCamera) return;
    this.startingCamera = true;
    const intent = ++this.cameraIntent;
    try {
      await this.runCamera(intent);
    } finally {
      this.startingCamera = false;
    }
  }

  /** 打开摄像头并加载识别会话；指定的摄像头不可用时退回浏览器默认的那台再试一次 */
  private async runCamera(intent: number): Promise<void> {
    this.trackerPhase = 'loading';
    try {
      await this.openCamera(intent);
    } catch (error) {
      console.error('[摄像头]', error);
      this.trackerPhase = 'off';
      this.cameraManager.stop();
      // 之前选的摄像头打不开了（被拔掉、被别的程序占用）：忘掉它，换回默认摄像头
      if (this.cameraDeviceId === null || intent !== this.cameraIntent) return;
      this.ui.toast({ message: '之前选择的摄像头不可用，已改用默认摄像头', kind: 'info' });
      this.cameraDeviceId = null;
      this.cameraManager.setDevice(null);
      this.cameraPreference = '';
      rememberCamera(null);
      try {
        await this.openCamera(intent);
      } catch (retryError) {
        console.error('[摄像头]', retryError);
        this.trackerPhase = 'off';
        this.cameraManager.stop();
      }
    }
  }

  private async openCamera(intent: number): Promise<void> {
    await this.cameraManager.start();
    const base = import.meta.env.BASE_URL;
    const options: SessionOptions = {
      video: this.ui.video,
      wasmBaseUrl: `${base}mediapipe/wasm`,
      modelUrl: `${base}models/hand_landmarker.task`,
      onOutput: this.onGestureOutput,
      onObservations: (observations) => {
        // 预览骨骼线条用原始观测画（零延迟），不经过手势控制器的滤波
        this.ui.setRawHands(observations);
      },
      onPhase: (phase) => {
        this.trackerPhase = phase;
      },
      onDelegate: (delegate) => {
        this.delegate = delegate;
      },
      onError: (error) => {
        console.error('[手势识别]', error);
        this.ui.toast({ message: '手势识别出现问题，已尝试恢复', kind: 'error' });
      },
      backend: this.options.tracker ?? 'auto',
    };
    const session = await HandTrackingSession.start(options);
    if (this.disposed || intent !== this.cameraIntent) {
      // 加载期间用户关掉了摄像头：这份会话已经没人要了
      await session.stop();
      this.cameraManager.stop();
      return;
    }
    this.session = session;
    this.delegate = session.delegate;
    this.updateRenderCap();
    // 这里不把阶段改成 searching：模型加载完后的第一次推理要编译着色器（本机实测 2.5～4.8 秒），
    // 期间会话对外仍是 loading，等它预热完自己推过来
    await this.syncCameraDevices(intent);
  }

  /**
   * 摄像头出画面之后才拿得到设备名：刷新预览窗里的下拉框；如果偏好的是另一台
   * （?camera= 参数或上次的选择），重启到那一台。每回只自动切一次。
   */
  private async syncCameraDevices(intent: number): Promise<void> {
    const devices = await listVideoDevices();
    if (!this.session || intent !== this.cameraIntent) return;
    const current = this.cameraManager.label;
    this.ui.setCameraDevices(devices, current);
    const preference = this.cameraPreference;
    if (this.cameraDeviceId !== null || !preference || matchesCamera(current, preference)) return;
    const target = devices.find((device) => matchesCamera(device.label, preference));
    if (!target) return;
    this.cameraDeviceId = target.deviceId;
    this.cameraManager.setDevice(target.deviceId);
    await this.releaseCamera();
    if (intent !== this.cameraIntent) return;
    await this.runCamera(intent);
  }

  /** 用户在下拉框里选了另一台摄像头：记住它，并（如果摄像头开着）重启到那一台 */
  async selectCamera(deviceId: string): Promise<void> {
    const devices = await listVideoDevices();
    const target = devices.find((device) => device.deviceId === deviceId);
    this.cameraDeviceId = deviceId;
    this.cameraManager.setDevice(deviceId);
    const label = target?.label ?? '';
    this.cameraPreference = label.toLowerCase();
    rememberCamera(label || null);
    if (!this.cameraManager.active && !this.session) return;
    await this.stopCamera();
    await this.startCamera();
  }

  async stopCamera(): Promise<void> {
    this.cameraIntent++;
    await this.releaseCamera();
  }

  /** 停掉识别会话并彻底释放摄像头（不改用户的设备选择，也不作废进行中的自动切换） */
  private async releaseCamera(): Promise<void> {
    const session = this.session;
    this.session = null;
    this.trackerPhase = 'off';
    this.latest = EMPTY_OUTPUT();
    this.hadHands = false;
    this.gestureCard = null;
    // 手势停了：清空指针回放缓冲，并停止手势导航的角速度（否则画面还会「补转」一段）
    this.sm.rig.setOrbitVelocity(0, 0, false);
    this.pointerTrack.reset();
    this.lastPick = { x: -1, y: -1 };
    this.gesturePointerActive = false;
    this.ui.setHands([]);
    this.ui.setRawHands([]);
    this.cameraManager.stop();
    this.updateRenderCap();
    if (session) await session.stop();
  }

  /**
   * 摄像头开着时主动限帧，把显卡让给识别（两者抢同一块显卡时两边都慢）。
   * ?renderfps=N 给了固定值时以它为准（0 = 不限）；没给就按有没有手自动取 60 / 40。
   */
  private updateRenderCap(): void {
    if (this.renderCapOverride !== null) {
      this.loop.maxFps = this.renderCapOverride;
    } else if (!this.session) {
      this.loop.maxFps = 0;
    } else {
      this.loop.maxFps = this.latest.handCount > 0 ? CAMERA_RENDER_FPS_HANDS : CAMERA_RENDER_FPS_IDLE;
    }
    this.ui?.update({ renderCapped: this.loop.maxFps > 0 });
  }

  private onCameraStatus(status: CameraStatus, message: string): void {
    this.cameraStatus = status;
    this.ui.update({ camera: status, cameraMessage: message });
    if (status === 'denied') this.ui.toast({ message, kind: 'error', duration: 6000 });
    else if (status === 'streaming') this.ui.toast({ message: '摄像头已启动 · 把手举到镜头前试试', kind: 'success' });
    else if (status === 'unavailable' || status === 'error') this.ui.toast({ message, kind: 'error', duration: 6000 });
  }

  // ---------------------------------------------------------------------------
  // UI 动作
  // ---------------------------------------------------------------------------

  private setMorph(mode: 'tree' | 'galaxy'): void {
    if (this.director.isPlaying) this.director.skip();
    this.morphSource = 'manual';
    const target = mode === 'tree' ? 0 : 1;
    this.tree.setMorphTarget(target);
    // 手势的扩散平滑量从这个形态出发：之后手一接管，不会先朝着上一次手势留下的旧值抖一下
    this.session?.controller.seedMorph(target);
  }

  private replay(): void {
    this.setMorph('tree');
    this.morphSource = 'manual';
    this.ui.update({ intro: 'playing' });
    this.director.play();
  }

  /**
   * 照片卡片的来源二选一：项目 user-photos 目录里有图就只展示用户的图（不再加载内置示例），
   * 目录为空或静态部署也没有随构建打包的图片时，才加载内置的 6 张示例卡片。
   * 静态部署下接口不存在，回退到构建时打包进来的 user-photos 清单。
   */
  private async initPhotos(): Promise<void> {
    const items = await listLibraryPhotos(STATIC_LIBRARY_PHOTOS);
    if (items.length === 0 || this.photos.isDisposed) {
      void this.photos.loadDefaults();
      return;
    }
    // 列表接口按修改时间倒序（最新在前）。取最新的 12 张后反转成「旧 → 新」依次加载：
    // 最旧的图占第一个轨道位，最新上传的图排在最后；目录超过 12 张时最旧的（第一个）被挤掉，
    // 新图始终在队尾——队列语义，与上传时的行为一致
    await this.addLibraryCards(items.slice(0, 12).reverse());
  }

  /** 把本地照片库里的图片加载成卡片，逐张解码，失败的不打断整批 */
  private async addLibraryCards(items: LibraryPhoto[]): Promise<void> {
    for (const item of items) {
      if (this.photos.isDisposed) break;
      const bitmap = await this.fetchPhotoBitmap(item.url);
      if (!bitmap) continue;
      if (this.photos.isDisposed) {
        bitmap.close();
        break;
      }
      // 下方文字由 PhotoManager 按卡片顺序分配圣诞祝福
      this.photos.addImage(bitmap);
      bitmap.close();
    }
  }

  /** 从同源 URL 取图片并解码；失败返回 null，不打断整批加载 */
  private async fetchPhotoBitmap(url: string): Promise<ImageBitmap | null> {
    try {
      const response = await fetch(url, { cache: 'no-store' });
      if (!response.ok) return null;
      const blob = await response.blob();
      return await createImageBitmap(blob, { imageOrientation: 'from-image' });
    } catch {
      return null;
    }
  }

  private async uploadPhotos(files: File[]): Promise<void> {
    const list = files.filter((file) => /image\/(png|jpe?g|webp)/i.test(file.type));
    if (list.length === 0) {
      this.ui.toast({ message: '请选择 JPG、PNG 或 WebP 图片', kind: 'error' });
      return;
    }
    try {
      if (this.director.isPlaying) this.director.skip();
      // 先尝试保存到项目的 user-photos 目录；接口不可用时退回纯内存展示
      let saved: LibraryPhoto[] = [];
      try {
        saved = await uploadLibraryPhotos(list);
      } catch (error) {
        console.warn('[照片] 本地保存不可用，本次只在浏览器里显示：', error);
      }
      if (saved.length > 0) {
        let added = 0;
        for (const item of saved) {
          const bitmap = await this.fetchPhotoBitmap(item.url);
          if (!bitmap) continue;
          this.photos.addImage(bitmap);
          bitmap.close();
          added++;
        }
        if (added > 0) {
          this.ui.toast({ message: `已添加 ${added} 张照片，已保存到项目 user-photos 目录`, kind: 'success' });
          return;
        }
      }
      // 回退：直接从用户选中的文件解码，不落盘
      const cards = await this.photos.addFiles(list);
      this.ui.toast({ message: `已添加 ${cards.length} 张照片`, kind: 'success' });
    } catch (error) {
      console.error('[照片]', error);
      this.ui.toast({ message: '照片读取失败，请换一张试试', kind: 'error' });
    }
  }

  private async toggleMusic(): Promise<void> {
    const on = await this.music.toggle();
    localStorage.setItem(MUSIC_PREF, on ? '1' : '0');
    this.ui.update({ musicOn: on });
  }

  private onFirstGesture = (): void => {
    // 上次选择过开启音乐：新会话的第一次交互后自动恢复
    if (this.music.playing) return;
    if (localStorage.getItem(MUSIC_PREF) === '1') void this.toggleMusic();
  };

  private screenshot(): void {
    const url = this.sm.capture();
    const link = document.createElement('a');
    link.href = url;
    link.download = `aurora-tree-${new Date().toISOString().replace(/[:.]/g, '-')}.png`;
    link.click();
    this.ui.toast({ message: '截图已保存', kind: 'success' });
  }

  private setQuality(mode: 'auto' | QualityTier): void {
    if (mode === 'auto') this.perf.setAuto();
    else this.perf.setPreset(QUALITY_PRESETS[mode]);
    this.applyQuality(this.perf.preset);
  }

  private applyQuality(preset: QualityPreset): void {
    this.sm.setQuality(preset);
    for (const module of this.modules) module.setQuality?.(preset);
    this.resize();
    this.ui.update({ tier: preset.tier, qualityMode: this.perf.isAuto ? 'auto' : preset.tier });
  }

  private resize = (): void => {
    const width = window.innerWidth;
    const height = window.innerHeight;
    this.sm.resize(width, height);
    const ratio = this.sm.renderer.getPixelRatio();
    for (const module of this.modules) module.resize?.(width, height, ratio);
  };

  private pushUiState(dt: number): void {
    this.uiAccumulator += dt;
    if (this.uiAccumulator < 0.2) return;
    this.uiAccumulator = 0;
    const out = this.latest;
    const primary = out.hands.find((hand) => hand?.pinching) ?? out.hands.find(Boolean) ?? null;
    const state: Partial<UiState> = {
      camera: this.cameraStatus,
      tracker: this.trackerPhase,
      gesture: primary?.gesture ?? 'none',
      gestureText: primary ? `${primary.hand === 'Left' ? '左手' : '右手'} · ${this.gestureName(primary.gesture)}` : '未检测到手',
      handCount: out.handCount,
      morph: this.tree.morph,
      morphTarget: out.morphTarget,
      fps: Math.round(this.perf.fps),
      tier: this.perf.tier,
      qualityMode: this.perf.isAuto ? 'auto' : this.perf.tier,
      musicOn: this.music.playing,
      focused: this.photos.focused !== null,
      delegate: this.delegate,
      inferenceFps: this.session?.inferenceFps ?? 0,
      trackerThreaded: this.session?.threaded ?? false,
      renderCapped: this.loop.maxFps > 0,
    };
    this.ui.update(state);
  }

  private gestureName(gesture: GestureLabel): string {
    const names: Record<GestureLabel, string> = { none: '未检测到手', fist: '握拳', open: '张开手掌', pinch: '捏合', point: '指向' };
    return names[gesture];
  }

  private onKeyDown = (event: KeyboardEvent): void => {
    if (event.repeat || (event.target as HTMLElement | null)?.closest('input, textarea')) return;
    switch (event.code) {
      case 'KeyT':
        this.setMorph('tree');
        break;
      case 'KeyG':
        this.setMorph('galaxy');
        break;
      case 'KeyB':
        this.requestBurst(0, 0);
        break;
      case 'KeyR':
        this.replay();
        break;
      case 'KeyM':
        void this.toggleMusic();
        break;
      case 'KeyS':
        this.screenshot();
        break;
      case 'Escape':
        if (this.photos.focused) this.photos.unfocus();
        break;
      default:
        break;
    }
  };

  private onContextLost = (event: Event): void => {
    event.preventDefault();
    this.loop.stop();
    this.ui.toast({ message: '显卡渲染上下文已丢失，正在尝试恢复…', kind: 'error', duration: 6000 });
  };

  private onContextRestored = (): void => {
    this.loop.start();
    this.ui.toast({ message: '画面已恢复', kind: 'success' });
  };

  // ---------------------------------------------------------------------------
  // 调试 / 自动化测试接口
  // ---------------------------------------------------------------------------

  /** 当前状态的只读快照 */
  snapshot(): AppSnapshot {
    const out = this.latest;
    return {
      morph: this.tree?.morph ?? 0,
      morphTarget: out.morphTarget,
      burstTime: this.tree?.burstTime ?? -1,
      build: this.tree?.build ?? 0,
      intro: this.director?.isPlaying ? 'playing' : 'done',
      rig: { theta: this.sm?.rig.theta ?? 0, phi: this.sm?.rig.phi ?? 0, radius: this.sm?.rig.radius ?? 0 },
      camera: this.cameraStatus,
      cameraLabel: this.cameraManager?.label ?? '',
      tracker: this.trackerPhase,
      delegate: this.delegate,
      handCount: out.handCount,
      pointer: { x: out.pointer.x, y: out.pointer.y, active: out.pointer.active, pinching: out.pointer.pinching },
      photos: {
        focused: this.photos?.focused?.id ?? null,
        grabbed: this.photos?.grabbed?.id ?? null,
        hovered: this.photos?.hovered?.id ?? null,
        count: this.photos?.cards.length ?? 0,
      },
      fps: Math.round(this.perf?.fps ?? 0),
      tier: this.perf?.tier ?? 'high',
      qualityMode: this.perf?.isAuto ? 'auto' : (this.perf?.tier ?? 'high'),
      musicOn: this.music.playing,
      /** 渲染循环累计的动画时间（秒） */
      time: this.loop?.elapsed ?? 0,
    };
  }

  /**
   * 在没有摄像头的情况下，把一帧手部观测直接送进手势管线（走与真实摄像头完全相同的
   * 分类 → 滤波 → 状态机 → 输出路径）。用于自动化回放测试。
   */
  injectObservations(observations: HandObservation[], timestampMs = performance.now()): GestureOutput {
    const controller = this.session?.controller ?? (this.injectController ??= new GestureController());
    if (!this.session) this.lastInjectTime = performance.now();
    const output = controller.update(observations, timestampMs);
    this.onGestureOutput(output);
    return output;
  }

  private injectController: GestureController | null = null;
  private lastInjectTime = -Infinity;

  private exposeDebugApi(): void {
    const debug = {
      app: this,
      snapshot: () => this.snapshot(),
      inject: (observations: HandObservation[], timestampMs?: number) => this.injectObservations(observations, timestampMs),
      setMorph: (mode: 'tree' | 'galaxy') => this.setMorph(mode),
      burst: (x = 0, y = 0) => this.requestBurst(x, y),
      skipIntro: () => this.director.skip(),
      replay: () => this.replay(),
      focus: (index = 0) => {
        const card = this.photos.cards[index];
        if (card) this.photos.focus(card);
      },
      unfocus: () => this.photos.unfocus(),
      /** 每张卡片当前在屏幕上的归一化位置（原点左上），供测试把「手」放到卡片上 */
      cardPointers: () =>
        this.photos.cards.map((card) => {
          const world = card.object3D.position.clone();
          const distance = world.distanceTo(this.sm.camera.position);
          world.project(this.sm.camera);
          return { id: card.id, x: (world.x + 1) / 2, y: (1 - world.y) / 2, distance, state: card.state };
        }),
    };
    (window as unknown as { __aurora: typeof debug }).__aurora = debug;
  }
}

/**
 * 想用的摄像头（设备名关键词，小写）：?camera= 优先，其次上次在下拉框里选过的那台。
 * 有的机器默认设备是虚拟摄像头（OBS / DroidCam），不指定的话画面里并不是真实的镜头。
 */
function readCameraPreference(): string {
  const fromUrl = new URLSearchParams(location.search).get('camera')?.trim().toLowerCase();
  if (fromUrl) return fromUrl;
  try {
    return (localStorage.getItem(CAMERA_PREF) ?? '').trim().toLowerCase();
  } catch {
    return '';
  }
}

function rememberCamera(label: string | null): void {
  try {
    if (label) localStorage.setItem(CAMERA_PREF, label);
    else localStorage.removeItem(CAMERA_PREF);
  } catch {
    /* 隐私模式下 localStorage 不可用，忽略 */
  }
}

/** 设备名是否就是想用的那台：完整相等，或包含关键词 */
function matchesCamera(label: string, keyword: string): boolean {
  const name = label.trim().toLowerCase();
  return keyword !== '' && name !== '' && name.includes(keyword);
}

/** 列出视频输入设备。设备名要等摄像头授权之后才拿得到；没授权时可能是空字符串 */
async function listVideoDevices(): Promise<CameraDeviceInfo[]> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) return [];
  try {
    return (await navigator.mediaDevices.enumerateDevices())
      .filter((device) => device.kind === 'videoinput' && device.deviceId !== '')
      .map((device) => ({ deviceId: device.deviceId, label: device.label }));
  } catch {
    return [];
  }
}
