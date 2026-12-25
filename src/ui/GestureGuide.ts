import { ICONS } from './icons';

interface GuideRow {
  icon: string;
  gesture: string;
  effect: string;
}

const ROWS: GuideRow[] = [
  { icon: ICONS.fist, gesture: '握拳', effect: '粒子聚合成完整的圣诞树' },
  { icon: ICONS.palm, gesture: '张开手掌', effect: '粒子散开，化成璀璨星河' },
  { icon: ICONS.pinch, gesture: '拇指与食指捏合', effect: '随机展示一张照片，张开手收回' },
  { icon: ICONS.pinchZoom, gesture: '双手拉开 / 靠近', effect: '放大 / 缩小照片或整个场景' },
  { icon: ICONS.orbit, gesture: '移动手掌', effect: '左右旋转、上下倾斜整个场景' },
  { icon: ICONS.wave, gesture: '快速挥手', effect: '触发能量爆发，粒子定向扩散' },
];

/** 首次访问的操作引导：一张玻璃卡片讲清 6 个手势 */
export class GestureGuide {
  readonly root: HTMLElement;
  private readonly closeButton: HTMLButtonElement;
  private readonly startButton: HTMLButtonElement;

  constructor(onClose: () => void) {
    this.root = document.createElement('div');
    this.root.className = 'guide';
    this.root.dataset.testid = 'guide';
    this.root.setAttribute('role', 'dialog');
    this.root.setAttribute('aria-modal', 'true');
    this.root.setAttribute('aria-label', '手势操作说明');
    this.root.innerHTML = `
      <div class="guide__scrim" data-interactive data-testid="guide-scrim"></div>
      <div class="guide__card glass" data-interactive>
        <button class="icon-btn guide__close" type="button" data-testid="btn-guide-close" aria-label="关闭说明">${ICONS.close}</button>
        <p class="guide__kicker">GESTURE GUIDE</p>
        <h2 class="guide__title">3 秒学会用手操作</h2>
        <p class="guide__lead">点击「启动摄像头」并允许访问，然后把手举到镜头前。画面只在你的电脑上识别，不会上传。</p>
        <ul class="guide__list">
          ${ROWS.map(
            (row) => `
            <li class="guide__row">
              <span class="guide__icon">${row.icon}</span>
              <b>${row.gesture}</b>
              <span>${row.effect}</span>
            </li>`,
          ).join('')}
        </ul>
        <button class="btn btn--primary guide__start" type="button" data-testid="btn-guide-start">开始体验</button>
        <p class="guide__foot">没有摄像头？鼠标拖动旋转、滚轮缩放，右下角按钮同样可以切换所有效果。</p>
      </div>
    `;
    this.closeButton = this.root.querySelector('[data-testid="btn-guide-close"]') as HTMLButtonElement;
    this.startButton = this.root.querySelector('[data-testid="btn-guide-start"]') as HTMLButtonElement;
    this.closeButton.addEventListener('click', onClose);
    this.startButton.addEventListener('click', onClose);
    (this.root.querySelector('[data-testid="guide-scrim"]') as HTMLElement).addEventListener('click', onClose);
    this.setVisible(false);
  }

  get visible(): boolean {
    return this.root.classList.contains('is-visible');
  }

  setVisible(visible: boolean): void {
    this.root.classList.toggle('is-visible', visible);
    this.root.setAttribute('aria-hidden', String(!visible));
  }
}
