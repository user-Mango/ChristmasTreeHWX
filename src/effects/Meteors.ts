import { AdditiveBlending, BufferAttribute, BufferGeometry, Group, LineBasicMaterial, LineSegments, Vector3 } from 'three';
import { mulberry32, TAU } from '../core/math';
import type { QualityPreset, SceneModule } from '../core/types';

/**
 * 流星：偶发划过夜空的细长光痕。
 *
 * 实现是极轻量的：N 颗流星 × 每颗一条两顶点的线段（头亮尾暗），CPU 每帧只更新十几个顶点。
 * 颜色直接用顶点色乘亮度做淡入淡出（加色混合下亮度即透明度），不需要额外的 uniform。
 * 流星是点缀，密度必须克制：任意时刻天空中最多一两颗，几秒才有一次，不能抢了树的戏。
 */
export class MeteorShower implements SceneModule {
  readonly object3D = new Group();

  /** 同时存在的流星槽位；每颗流星划完后再等一个随机间隔才重新出发 */
  private readonly count: number;
  private readonly positions: Float32Array;
  private readonly colors: Float32Array;
  private readonly geometry: BufferGeometry;
  private readonly material: LineBasicMaterial;
  private readonly lines: LineSegments;

  private readonly start = new Vector3();
  private readonly dir = new Vector3();
  private readonly head = new Vector3();
  private readonly rng = mulberry32(20261225);
  private readonly state: Array<{
    age: number;
    duration: number;
    delay: number;
    speed: number;
    trail: number;
  }> = [];

  constructor(quality: QualityPreset) {
    this.count = quality.tier === 'low' ? 4 : 7;
    this.positions = new Float32Array(this.count * 2 * 3);
    this.colors = new Float32Array(this.count * 2 * 3);
    for (let i = 0; i < this.count; i++) {
      // 初始延迟错开 1.5 ~ 9 秒：开场不会一窝蜂地全是流星
      this.state.push({ age: 0, duration: 1, delay: 1.5 + this.rng() * 7.5, speed: 0, trail: 0 });
    }
    this.geometry = new BufferGeometry();
    this.geometry.setAttribute('position', new BufferAttribute(this.positions, 3));
    this.geometry.setAttribute('color', new BufferAttribute(this.colors, 3));
    this.material = new LineBasicMaterial({
      vertexColors: true,
      blending: AdditiveBlending,
      transparent: true,
      depthWrite: false,
    });
    this.lines = new LineSegments(this.geometry, this.material);
    this.lines.frustumCulled = false;
    this.lines.renderOrder = 4;
    this.object3D.add(this.lines);
  }

  /** 随机出一条新流星：从高处远空出发，斜向下划过，方向略带横向 */
  private respawn(slot: number): void {
    const rng = this.rng;
    const angle = rng() * TAU;
    const radius = 24 + rng() * 18;
    this.start.set(Math.cos(angle) * radius, 14 + rng() * 10, Math.sin(angle) * radius);
    // 方向：主分量朝下（略偏向圆心一侧），横向漂移较小——流星是斜斜地坠下来的
    const inward = Math.atan2(-this.start.z, -this.start.x);
    const drift = (rng() - 0.5) * 1.1;
    this.dir.set(Math.cos(inward + drift) * (0.25 + rng() * 0.3), -(0.5 + rng() * 0.25), Math.sin(inward + drift) * (0.25 + rng() * 0.3)).normalize();
    const s = this.state[slot];
    s.age = 0;
    s.duration = 0.9 + rng() * 0.7;
    s.speed = 26 + rng() * 14;
    s.trail = 3.5 + rng() * 2.5;
    s.delay = 0;
  }

  update(dt: number, _elapsed: number): void {
    for (let i = 0; i < this.count; i++) {
      const s = this.state[i];
      const headIdx = i * 6;

      if (s.delay > 0) {
        s.delay -= dt;
        if (s.delay > 0) {
          // 等待中：把这条线段藏起来（颜色为黑），渲染开销可忽略
          this.colors[headIdx] = this.colors[headIdx + 1] = this.colors[headIdx + 2] = 0;
          this.colors[headIdx + 3] = this.colors[headIdx + 4] = this.colors[headIdx + 5] = 0;
          continue;
        }
        // 等待结束：随机出一条新轨迹（首帧的初始延迟到期时也走这里完成初始化）
        this.respawn(i);
      }

      s.age += dt;
      const t = s.age / s.duration;
      if (t >= 1) {
        // 划完：先熄灭，再等 3 ~ 11 秒重新出发
        s.delay = 3 + this.rng() * 8;
        this.colors[headIdx] = this.colors[headIdx + 1] = this.colors[headIdx + 2] = 0;
        this.colors[headIdx + 3] = this.colors[headIdx + 4] = this.colors[headIdx + 5] = 0;
        continue;
      }

      // 淡入快、淡出慢：出现干脆，消失时尾巴自然收掉
      const fadeIn = Math.min(1, s.age / 0.18);
      const fadeOut = 1 - Math.max(0, (t - 0.6) / 0.4);
      const alpha = fadeIn * fadeOut * fadeOut;

      this.head.copy(this.start).addScaledVector(this.dir, s.speed * s.age);
      this.positions[headIdx] = this.head.x;
      this.positions[headIdx + 1] = this.head.y;
      this.positions[headIdx + 2] = this.head.z;
      this.positions[headIdx + 3] = this.head.x - this.dir.x * s.trail;
      this.positions[headIdx + 4] = this.head.y - this.dir.y * s.trail;
      this.positions[headIdx + 5] = this.head.z - this.dir.z * s.trail;

      // 暖白金：头亮，尾只剩一点余晖
      this.colors[headIdx] = 1.0 * alpha;
      this.colors[headIdx + 1] = 0.94 * alpha;
      this.colors[headIdx + 2] = 0.82 * alpha;
      this.colors[headIdx + 3] = 0.9 * alpha * 0.1;
      this.colors[headIdx + 4] = 0.8 * alpha * 0.1;
      this.colors[headIdx + 5] = 0.62 * alpha * 0.1;
    }
    this.geometry.attributes.position.needsUpdate = true;
    this.geometry.attributes.color.needsUpdate = true;
  }

  dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
  }
}
