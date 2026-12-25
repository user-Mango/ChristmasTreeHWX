import '@fontsource/playfair-display/700-italic.css';
import './ui.css';
import type { QualityTier } from '../core/types';
import type { GestureLabel, HandFrame, HandObservation } from '../gesture/types';
import { CameraPreview } from './CameraPreview';
import { GestureGuide } from './GestureGuide';
import { ICONS } from './icons';
import { Toasts } from './Toast';
import type { CameraDeviceInfo, UI, UiActions, UiOptions, UiState, UiToastInput } from './types';

const TIER_ZH: Record<QualityTier, string> = { high: '高画质', medium: '中画质', low: '低画质' };
const GESTURE_ZH: Record<GestureLabel, string> = {
  none: '未检测到手',
  fist: '握拳',
  open: '张开手掌',
  pinch: '捏合',
  point: '指向',
};
/** 画质按钮的循环顺序 */
const QUALITY_CYCLE: Array<'auto' | QualityTier> = ['auto', 'high', 'medium', 'low'];
const GUIDE_KEY = 'aurora.guideSeen';

const HINTS = [
  { icon: ICONS.fist, name: '握拳', effect: '聚合成圣诞树' },
  { icon: ICONS.palm, name: '张开', effect: '散成星河' },
  { icon: ICONS.pinch, name: '捏合', effect: '展示照片' },
  { icon: ICONS.pinchZoom, name: '双手拉开 / 靠近', effect: '放大 / 缩小' },
  { icon: ICONS.orbit, name: '移动手掌', effect: '旋转场景' },
  { icon: ICONS.wave, name: '快速挥手', effect: '能量爆发' },
];

const INITIAL_STATE: UiState = {
  camera: 'idle',
  cameraMessage: '',
  tracker: 'off',
  gesture: 'none',
  gestureText: GESTURE_ZH.none,
  handCount: 0,
  morph: 0,
  morphTarget: null,
  fps: 0,
  tier: 'high',
  qualityMode: 'auto',
  musicOn: false,
  focused: false,
  delegate: null,
  inferenceFps: 0,
  trackerThreaded: false,
  renderCapped: false,
  intro: 'playing',
};

class UiController implements UI {
  readonly root: HTMLElement;
  private readonly actions: UiActions;
  private state: UiState = INITIAL_STATE;

  private readonly preview: CameraPreview;
  private readonly guide: GestureGuide;
  private readonly toasts: Toasts;
  private readonly titleSub: HTMLElement;
  private readonly skipButton: HTMLButtonElement;
  private readonly qualityChip: HTMLElement;
  private readonly fpsChip: HTMLElement;
  private readonly computeChip: HTMLElement;
  private readonly meter: HTMLElement;
  private readonly meterDot: HTMLElement;
  private readonly gestureLabel: HTMLElement;
  private readonly hints: HTMLElement;
  private readonly focusLayer: HTMLElement;
  private readonly qualityButton: HTMLButtonElement;
  private readonly musicButton: HTMLButtonElement;

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape' && this.guide.visible) this.closeGuide();
  };

  constructor(root: HTMLElement, actions: UiActions, options?: UiOptions) {
    this.root = root;
    this.actions = actions;
    root.classList.add('ui');
    root.innerHTML = `
      <header class="brand">
        <span class="brand__mark">${ICONS.tree}</span>
        <span class="brand__text"><strong>Aurora Tree</strong><em>极光粒子圣诞树</em></span>
        <span class="brand__meta">
          <span class="chip" data-testid="quality-chip">高画质</span>
          <span class="chip" data-testid="fps-chip">— FPS</span>
          <span class="chip chip--dim" data-testid="compute-chip">WebGL</span>
        </span>
      </header>

      <div class="title-sub" data-testid="title-sub">
        <p class="title-sub__cn">用双手，点亮圣诞</p>
        <p class="title-sub__en">Gesture · Controlled · Particle · Art</p>
      </div>

      <nav class="panel glass" aria-label="效果控制">
        <input class="panel__file" type="file" accept="image/png,image/jpeg,image/webp" multiple data-testid="file-input" />
        <button class="tool" type="button" data-testid="btn-upload" data-tip="上传照片，生成拍立得卡片"></button>
        <button class="tool" type="button" data-testid="btn-replay" data-tip="重播开场构建（R）"></button>
        <button class="tool" type="button" data-testid="btn-morph-tree" data-tip="聚合成圣诞树（T）"></button>
        <button class="tool" type="button" data-testid="btn-morph-galaxy" data-tip="散成星河（G）"></button>
        <button class="tool" type="button" data-testid="btn-burst" data-tip="能量爆发（B）"></button>
        <button class="tool" type="button" data-testid="btn-music" data-tip="背景音乐（M）" aria-pressed="false"></button>
        <button class="tool" type="button" data-testid="btn-screenshot" data-tip="保存画面截图（S）"></button>
        <button class="tool" type="button" data-testid="btn-quality" data-tip="画质：自动"></button>
        <button class="tool" type="button" data-testid="btn-guide" data-tip="手势说明" aria-label="手势说明">${ICONS.help}</button>
      </nav>

      <button class="skip" type="button" data-testid="btn-skip-intro">跳过开场 ${ICONS.skip}</button>

      <div class="meter" data-testid="morph-meter">
        <span class="meter__label">聚合</span>
        <span class="meter__track"><i class="meter__dot"></i></span>
        <span class="meter__label">扩散</span>
        <span class="meter__gesture" data-testid="gesture-label">未检测到手</span>
      </div>

      <div class="hints" aria-label="手势提示">
        ${HINTS.map(
          (hint) => `
          <div class="hint">
            <span class="hint__icon">${hint.icon}</span>
            <b>${hint.name}</b><span>${hint.effect}</span>
          </div>`,
        ).join('')}
      </div>

      <div class="focus-layer" data-testid="focus-layer">
        <div class="focus-layer__scrim" data-interactive></div>
        <button class="focus-layer__close" type="button" data-testid="btn-focus-close" aria-label="关闭照片展示">${ICONS.close}</button>
        <p class="focus-layer__hint">双手靠近 或 点击空白处，回到星河</p>
      </div>

      <div class="toasts" data-testid="toast-region" aria-live="polite"></div>
    `;

    const pick = <T extends HTMLElement>(selector: string): T => root.querySelector(selector) as T;
    this.titleSub = pick('[data-testid="title-sub"]');
    this.skipButton = pick('[data-testid="btn-skip-intro"]');
    this.qualityChip = pick('[data-testid="quality-chip"]');
    this.fpsChip = pick('[data-testid="fps-chip"]');
    this.computeChip = pick('[data-testid="compute-chip"]');
    this.meter = pick('[data-testid="morph-meter"]');
    this.meterDot = pick('.meter__dot');
    this.gestureLabel = pick('[data-testid="gesture-label"]');
    this.hints = pick('.hints');
    this.focusLayer = pick('[data-testid="focus-layer"]');
    this.qualityButton = pick('[data-testid="btn-quality"]');
    this.musicButton = pick('[data-testid="btn-music"]');

    this.preview = new CameraPreview(actions, { skeleton: options?.skeleton ?? true });
    root.insertBefore(this.preview.root, pick('.panel'));
    this.toasts = new Toasts(pick('[data-testid="toast-region"]'));
    this.guide = new GestureGuide(() => this.closeGuide());
    root.append(this.guide.root);

    this.wireToolbar();
    this.skipButton.addEventListener('click', () => actions.skipIntro());
    pick('[data-testid="btn-focus-close"]').addEventListener('click', () => actions.closeFocus());
    pick('.focus-layer__scrim').addEventListener('click', () => actions.closeFocus());
    window.addEventListener('keydown', this.onKeyDown);

    this.render(INITIAL_STATE, () => true);
  }

  get video(): HTMLVideoElement {
    return this.preview.video;
  }

  get skeletonVisible(): boolean {
    return this.preview.skeletonVisible;
  }

  private wireToolbar(): void {
    const root = this.root;
    const button = (id: string): HTMLButtonElement => root.querySelector(`[data-testid="${id}"]`) as HTMLButtonElement;
    const setIcon = (id: string, icon: string, label: string): void => {
      const node = button(id);
      node.innerHTML = icon;
      node.setAttribute('aria-label', label);
    };
    setIcon('btn-upload', ICONS.upload, '上传照片');
    setIcon('btn-morph-tree', ICONS.tree, '聚合成圣诞树');
    setIcon('btn-morph-galaxy', ICONS.galaxy, '散成星河');
    setIcon('btn-burst', ICONS.burst, '能量爆发');
    setIcon('btn-replay', ICONS.replay, '重播开场构建');
    setIcon('btn-music', ICONS.music, '背景音乐');
    setIcon('btn-screenshot', ICONS.screenshot, '保存画面截图');
    setIcon('btn-quality', ICONS.gauge, '切换画质');

    const fileInput = root.querySelector('[data-testid="file-input"]') as HTMLInputElement;
    button('btn-upload').addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', () => {
      const files = Array.from(fileInput.files ?? []);
      fileInput.value = '';
      if (files.length) this.actions.uploadPhotos(files);
    });
    button('btn-morph-tree').addEventListener('click', () => this.actions.setMorph('tree'));
    button('btn-morph-galaxy').addEventListener('click', () => this.actions.setMorph('galaxy'));
    button('btn-burst').addEventListener('click', () => this.actions.burst());
    button('btn-replay').addEventListener('click', () => this.actions.replayBuild());
    button('btn-music').addEventListener('click', () => void this.actions.toggleMusic());
    button('btn-screenshot').addEventListener('click', () => this.actions.screenshot());
    button('btn-quality').addEventListener('click', () => {
      const index = QUALITY_CYCLE.indexOf(this.state.qualityMode);
      this.actions.setQuality(QUALITY_CYCLE[(index + 1) % QUALITY_CYCLE.length]);
    });
    button('btn-guide').addEventListener('click', () => this.guide.setVisible(true));
  }

  private closeGuide(): void {
    this.guide.setVisible(false);
    try {
      sessionStorage.setItem(GUIDE_KEY, '1');
    } catch {
      /* 隐私模式下 sessionStorage 不可用，忽略 */
    }
  }

  update(partial: Partial<UiState>): void {
    const prev = this.state;
    const next: UiState = { ...prev, ...partial };
    this.state = next;
    this.render(next, (key) => partial[key] !== undefined && partial[key] !== prev[key]);
  }

  /** 把状态写到 DOM；changed 用来跳过没有变化的部分 */
  private render(next: UiState, changed: (key: keyof UiState) => boolean): void {
    if (changed('camera') || changed('cameraMessage')) this.preview.setCamera(next.camera, next.cameraMessage);
    if (changed('tracker') || changed('gestureText') || changed('handCount')) {
      this.preview.setTracker(next.tracker, next.gestureText, next.handCount);
    }
    if (changed('delegate') || changed('inferenceFps') || changed('trackerThreaded')) {
      this.preview.setMeta(next.delegate, next.inferenceFps, next.trackerThreaded);
    }

    if (changed('gestureText') && next.gestureText !== this.gestureLabel.textContent) {
      this.gestureLabel.textContent = next.gestureText;
    }
    if (changed('morph')) {
      const value = Math.min(1, Math.max(0, next.morph));
      this.meterDot.style.left = `${value * 100}%`;
      this.meter.dataset.morph = value > 0.66 ? 'galaxy' : value < 0.33 ? 'tree' : 'mix';
    }
    if (changed('fps') || changed('renderCapped')) {
      const capped = next.renderCapped ? ' · 限帧' : '';
      this.fpsChip.textContent = next.fps >= 0 ? `${next.fps} FPS${capped}` : '— FPS';
      this.fpsChip.title = next.renderCapped ? '摄像头开着：主动限帧，把显卡让给手势识别' : '';
    }
    if (changed('tier') || changed('qualityMode')) {
      const auto = next.qualityMode === 'auto';
      this.qualityChip.textContent = `${TIER_ZH[next.tier]}${auto ? ' · 自动' : ''}`;
      this.qualityButton.dataset.tip = `画质：${auto ? '自动' : '手动'} · ${TIER_ZH[next.tier]}`;
    }
    if (changed('delegate')) this.computeChip.textContent = next.delegate ? `推理 ${next.delegate}` : 'WebGL';
    if (changed('musicOn')) {
      this.musicButton.innerHTML = next.musicOn ? ICONS.music : ICONS.musicOff;
      this.musicButton.setAttribute('aria-pressed', String(next.musicOn));
      this.musicButton.classList.toggle('is-on', next.musicOn);
    }
    if (changed('focused')) {
      this.focusLayer.classList.toggle('is-visible', next.focused);
      this.root.classList.toggle('is-focused', next.focused);
      // 用户已经在端详照片了（比如开着摄像头时直接用手势聚焦）：操作引导不该再盖在照片上
      if (next.focused && this.guide.visible) this.closeGuide();
    }
    if (changed('intro')) {
      const done = next.intro === 'done';
      this.skipButton.classList.toggle('is-visible', !done);
      this.titleSub.classList.toggle('is-visible', done);
      // 第一次看完开场时弹出操作引导（已经开始用摄像头或伸手了就不打扰）
      const busy = next.handCount > 0 || next.camera === 'streaming' || next.camera === 'starting';
      if (done && !busy && !sessionStorage.getItem(GUIDE_KEY)) this.guide.setVisible(true);
    }
    if (changed('camera') || changed('intro')) {
      const live = next.camera === 'streaming' || next.camera === 'starting';
      this.root.dataset.cameraOn = live ? '1' : '0';
      this.meter.classList.toggle('is-visible', live);
      this.hints.classList.toggle('is-dim', !live);
    }
  }

  setHands(hands: readonly (HandFrame | null)[]): void {
    this.preview.setHands(hands);
  }

  /** 原始观测（未滤波）直接喂给预览画骨骼，零延迟 */
  setRawHands(observations: readonly HandObservation[]): void {
    this.preview.setRawHands(observations);
  }

  setCameraDevices(devices: readonly CameraDeviceInfo[], currentLabel: string): void {
    this.preview.setDevices(devices, currentLabel);
  }

  toast(input: UiToastInput | string): void {
    this.toasts.show(input);
  }

  dispose(): void {
    window.removeEventListener('keydown', this.onKeyDown);
    this.toasts.clear();
    this.preview.dispose();
    this.root.classList.remove('ui', 'is-focused');
    this.root.replaceChildren();
  }
}

export function createUI(root: HTMLElement, actions: UiActions, options?: UiOptions): UI {
  return new UiController(root, actions, options);
}

export { GESTURE_ZH };
