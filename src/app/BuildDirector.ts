import type { GroundRings } from '../effects/GroundRings';
import type { EnergyCore } from '../particles/EnergyCore';
import type { Ornaments } from '../particles/Ornaments';
import type { ParticleTree } from '../particles/ParticleTree';
import type { SpiralBuilder } from '../particles/SpiralBuilder';
import type { TreeStar } from '../particles/TreeStar';
import { BUILD_TIMELINE } from '../particles/treeShape';
import type { PhotoManager } from '../photos/PhotoManager';
import type { ParticleText } from '../text/ParticleText';
import { clamp01, easeInOutCubic, easeOutCubic } from '../core/math';

export interface BuildDirectorDeps {
  tree: ParticleTree;
  spiral: SpiralBuilder;
  star: TreeStar;
  ornaments: Ornaments;
  core: EnergyCore;
  rings: GroundRings;
  text: ParticleText;
  photos: PhotoManager;
}

const range = (value: number, lo: number, hi: number): number => clamp01((value - lo) / (hi - lo));

/**
 * 片头构建导演：按统一时间线驱动各个模块，形成有节奏的开场——
 *
 *   场景中心的高亮星出现 → 一道轨迹射向树底 → 螺旋光带自底部向上盘旋、粒子随之浮现
 *   → 树顶星星点燃 → 装饰物依次亮起 → 地面光轨展开 → 标题粒子成字 → 照片卡片从树心飞出
 *
 * 每个模块只响应归一化的进度值，导演负责节奏，因此模块之间天然同步。
 */
export class BuildDirector {
  /** 三个阶段的时长（秒）：螺旋构建 / 标题成字 / 照片飞出后的收尾 */
  static readonly DURATION = { build: 9.5, text: 2.0, photos: 1.7, settle: 0.9 } as const;

  onDone: (() => void) | null = null;
  onPhotosReveal: (() => void) | null = null;

  private readonly deps: BuildDirectorDeps;
  private time = 0;
  private playing = false;
  private photosReleased = false;
  private doneFired = true;
  /** 每次播放 / 释放照片时递增，用来作废过期的重试 */
  private revealToken = 0;

  constructor(deps: BuildDirectorDeps) {
    this.deps = deps;
  }

  get isPlaying(): boolean {
    return this.playing;
  }

  /** 螺旋构建进度 0..1（1 表示树已完整） */
  get progress(): number {
    return clamp01(this.time / BuildDirector.DURATION.build);
  }

  /** 从头播放片头：先把所有模块复位到未构建状态 */
  play(): void {
    const { tree, spiral, star, ornaments, core, rings, text, photos } = this.deps;
    photos.unfocus();
    photos.release();
    photos.object3D.visible = false;
    tree.setBuild(0);
    spiral.setBuild(0);
    star.setIgnite(0);
    ornaments.setReveal(0);
    rings.setReveal(0);
    core.setGenesis(0);
    text.setReveal(0);
    this.time = 0;
    this.playing = true;
    this.photosReleased = false;
    this.doneFired = false;
    // 作废上一次播放遗留的「等卡片就绪再飞出」请求
    this.revealToken++;
  }

  /** 跳过片头：直接切到最终状态（照片仍然从树心飞出，保持连贯） */
  skip(): void {
    if (!this.playing) return;
    this.playing = false;
    const { tree, spiral, star, ornaments, core, rings, text } = this.deps;
    tree.setBuild(1);
    spiral.setBuild(1);
    star.setIgnite(1);
    ornaments.setReveal(1);
    rings.setReveal(1);
    core.setGenesis(1);
    text.setReveal(1);
    if (!this.photosReleased) this.releasePhotos(0);
    this.finish();
  }

  /**
   * 让照片从树心飞出。默认卡片是异步生成的，跳过片头时可能还没就绪——
   * 此时不丢弃这次请求，而是等卡片出现后再飞出。
   */
  private releasePhotos(delay: number): void {
    const { photos } = this.deps;
    this.photosReleased = true;
    const token = ++this.revealToken;
    const attempt = (): void => {
      if (token !== this.revealToken) return;
      if (this.deps.photos.cards.length === 0) {
        window.setTimeout(attempt, 120);
        return;
      }
      photos.object3D.visible = true;
      photos.reveal(delay);
      this.onPhotosReveal?.();
    };
    attempt();
  }

  update(dt: number): void {
    if (!this.playing) return;
    this.time += dt;
    this.apply(this.time);
  }

  private apply(t: number): void {
    const { tree, spiral, star, ornaments, core, rings, text } = this.deps;
    const { build, text: textDuration, settle } = BuildDirector.DURATION;
    const tl = BUILD_TIMELINE;

    // 螺旋构建：整体匀速推进（彗星沿光带等速运动），开头 0.4 秒做一点缓入
    const raw = clamp01(t / build);
    const p = raw < 0.05 ? easeOutCubic(raw / 0.05) * 0.05 : 0.05 + ((raw - 0.05) / 0.95) * 0.95;
    tree.setBuild(p);
    spiral.setBuild(p);
    // 中心星：在螺旋开始前出现并把轨迹射向树底
    core.setGenesis(easeOutCubic(range(p, tl.genesis[0], tl.streak[1])));
    star.setIgnite(easeOutCubic(range(p, tl.starIgnite[0], tl.starIgnite[1])));
    ornaments.setReveal(range(p, tl.ornaments[0], tl.ornaments[1]));
    rings.setReveal(easeOutCubic(range(p, tl.rings[0], tl.rings[1])));

    if (t >= build && !this.photosReleased) this.releasePhotos(0.35);
    text.setReveal(easeInOutCubic(range(t, build - 0.2, build - 0.2 + textDuration)));

    if (t >= build + Math.max(textDuration, 0.35 + 1.7) + settle) {
      this.playing = false;
      this.finish();
    }
  }

  private finish(): void {
    if (this.doneFired) return;
    this.doneFired = true;
    this.onDone?.();
  }
}
