import type { UiToastInput } from './types';

/** 顶部居中的轻提示堆栈（玻璃质感 + 左侧状态色条） */
export class Toasts {
  private readonly region: HTMLElement;
  private readonly timers = new Map<HTMLElement, number>();

  constructor(region: HTMLElement) {
    this.region = region;
  }

  show(input: UiToastInput | string): void {
    const options = typeof input === 'string' ? { message: input } : input;
    const kind = options.kind ?? 'info';
    const node = document.createElement('div');
    node.className = `toast toast--${kind}`;
    node.setAttribute('role', kind === 'error' ? 'alert' : 'status');
    node.textContent = options.message;
    // 同一条提示重复出现时，刷新前一条的计时而不是堆叠
    for (const existing of Array.from(this.region.children) as HTMLElement[]) {
      if (existing.textContent === node.textContent) {
        window.clearTimeout(this.timers.get(existing) ?? 0);
        existing.remove();
      }
    }
    this.region.append(node);
    while (this.region.children.length > 4) this.region.firstElementChild?.remove();

    const timer = window.setTimeout(() => this.dismiss(node), options.duration ?? 3200);
    this.timers.set(node, timer);
  }

  private dismiss(node: HTMLElement): void {
    window.clearTimeout(this.timers.get(node) ?? 0);
    this.timers.delete(node);
    node.classList.add('toast--leaving');
    window.setTimeout(() => node.remove(), 260);
  }

  clear(): void {
    for (const timer of this.timers.values()) window.clearTimeout(timer);
    this.timers.clear();
    this.region.replaceChildren();
  }
}
