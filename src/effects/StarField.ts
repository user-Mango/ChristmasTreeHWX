import { AdditiveBlending, BufferAttribute, BufferGeometry, Color, Points, ShaderMaterial } from 'three';
import { clamp01, gaussian, mulberry32, TAU } from '../core/math';
import { PALETTE } from '../core/palette';
import type { QualityPreset, SceneModule } from '../core/types';
import { MILKY_WAY_FRAME } from './AuroraSky';

/**
 * 星空：天球上的加色点云。
 *
 * - 数量取自 quality.stars；位置分三批：均匀铺满上半球、贴着地平线加密、
 *   撒在银河带里（默认视角只看得到地平线以上 12°，所以低空必须够密）。
 * - 亮度按幂律分布（多数很暗，少数很亮），并带随机的色温。
 * - 每颗星有自己的闪烁频率与幅度，在顶点着色器里用正弦调制亮度与大小。
 * - 最亮的一批用带四条衍射尖的大精灵（aKind 区分片元形状）。
 *
 * 亮度标定（重要）：这条管线的景深会对远景做「只暗不亮」的半分辨率柔化，
 * 比柔化核更小的点光源会被削低，并在周围留下一圈圆形折痕。
 * 所以星星自带相近尺度的高斯轮廓（σ ≈ 3.2px），柔化前后形状一致；
 * 峰值按幂律分布（0.015 → 0.5），柔化后多数只剩隐约的微光，少数是明亮的星点。
 *
 * 渲染顺序：透明队列里排在地面（-20）之前、天空之后（-30）。
 * 地面不写深度，挡不住地平线以下的星，所以星星先画，再由 alpha = 1 的地面把
 * 地平线以下盖掉；星星本身也只分布在地平线以上。深度测试保持开启：
 * 山体写深度，山后面的星不会透出来。
 */

const RADIUS = 380;
/** 尺寸的基准视口高度：点大小按视口等比缩放，星星的角大小才与分辨率无关 */
const BASE_VIEWPORT = 900;
/** 透明队列里的绘制顺序：星空 → 地面（-20）→ 其余加色粒子 */
const RENDER_ORDER = -30;
/** 地平线以上的最小 sin(仰角)：地面圆盘之外、山脚附近不露星 */
const MIN_ELEVATION = 0.006;
/** 最亮的多少比例用带衍射尖的精灵 */
const SPIKE_FRACTION = 0.003;
const MIN_SPIKES = 14;

/** 普通星：20px 的精灵、σ ≈ 3.2px 的高斯；峰值 0.015 → 0.5 随幂律变化 */
const ROUND_SIZE = 20;
/** 亮星：48px 的精灵 = 稳定的宽光晕 + 紧致的核心 + 四条衍射尖（数值为线性峰值） */
const SPIKE_SIZE = 48;
const SPIKE_HALO = 0.75;
const SPIKE_CORE = 1.7;
const SPIKE_ARM = 1.9;

const VERTEX_SHADER = /* glsl */ `
  attribute float aSize;
  attribute vec3 aColor;
  attribute vec4 aTwinkle;   // x 频率(Hz)  y 相位  z 幅度  w 第二分量相位
  attribute float aKind;     // 0 圆点  1 带衍射尖
  uniform float uTime;
  uniform float uViewportHeight;
  uniform float uIntensity;
  varying vec3 vColor;
  varying float vKind;

  void main() {
    // 两个不成整数比的频率叠加，闪烁不至于像规则的心跳
    float w1 = sin(uTime * aTwinkle.x * 6.2831853 + aTwinkle.y);
    float w2 = sin(uTime * (aTwinkle.x * 2.37 + 0.7) * 6.2831853 + aTwinkle.w * 6.2831853);
    float tw = 1.0 - aTwinkle.z * (0.22 + 0.17 * w1 + 0.11 * w2);
    // 大小只随亮度小幅变化：闪烁主要体现为明暗，而不是忽大忽小
    gl_PointSize = aSize * (0.9 + 0.1 * tw) * uViewportHeight / ${BASE_VIEWPORT.toFixed(1)};
    vColor = aColor * tw * uIntensity;
    vKind = aKind;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const FRAGMENT_SHADER = /* glsl */ `
  varying vec3 vColor;
  varying float vKind;

  void main() {
    vec2 q = gl_PointCoord - 0.5;
    float r2 = dot(q, q) * 4.0;                 // 0 圆心 → 1 外缘
    float light;
    if (vKind > 0.5) {
      // 亮星：宽光晕（本身就跟柔化核同尺度）+ 紧致的核心 + 四条细长的衍射尖（到精灵边缘平滑收尾）
      float halo = exp(-r2 * 13.6);
      float core = exp(-r2 * 112.5);
      float ax = exp(-abs(q.x) * 36.9) * pow(max(0.0, 1.0 - abs(q.y) * 2.0), 1.5);
      float ay = exp(-abs(q.y) * 36.9) * pow(max(0.0, 1.0 - abs(q.x) * 2.0), 1.5);
      light = halo * ${SPIKE_HALO.toFixed(2)} + core * ${SPIKE_CORE.toFixed(2)} + (ax + ay) * ${SPIKE_ARM.toFixed(2)};
    } else {
      light = exp(-r2 * 4.88) * (1.0 - smoothstep(0.7, 1.0, r2));
    }
    gl_FragColor = vec4(vColor * light, 1.0);
  }
`;

interface StarBuffers {
  readonly positions: Float32Array;
  readonly colors: Float32Array;
  readonly sizes: Float32Array;
  readonly twinkle: Float32Array;
  readonly kinds: Float32Array;
}

/** 三种色温的线性色：蓝白 / 白 / 暖白 */
const TINT_COLD = new Color(PALETTE.silverWhite).lerp(new Color(PALETTE.iceBlue), 0.6);
const TINT_WHITE = new Color(PALETTE.silverWhite).lerp(new Color(PALETTE.starWarm), 0.12);
const TINT_WARM = new Color(PALETTE.starWarm);

/**
 * 生成一批星星。全部随机性来自固定种子的 mulberry32，布局每次加载一致。
 */
function buildStars(count: number): StarBuffers {
  const rng = mulberry32(0x57a2);
  const positions = new Float32Array(count * 3);
  const colors = new Float32Array(count * 3);
  const sizes = new Float32Array(count);
  const twinkle = new Float32Array(count * 4);
  const kinds = new Float32Array(count);
  const { t0, t1, normal } = MILKY_WAY_FRAME;
  const tint = new Color();
  // b = u^2.4（u 均匀分布）：最亮的 share 比例对应 u > 1 - share，即 b > (1 - share)^2.4
  const spikeShare = Math.min(0.5, Math.max(MIN_SPIKES / Math.max(1, count), SPIKE_FRACTION));
  const spikeThreshold = Math.pow(1 - spikeShare, 2.4);

  for (let i = 0; i < count; i++) {
    // ---- 位置 ----
    const zone = rng();
    let x: number;
    let y: number;
    let z: number;
    if (zone < 0.46) {
      // 均匀铺在上半球
      const s = MIN_ELEVATION + rng() * (1 - MIN_ELEVATION);
      const a = rng() * TAU;
      const r = Math.sqrt(Math.max(0, 1 - s * s));
      x = r * Math.cos(a);
      y = s;
      z = r * Math.sin(a);
    } else if (zone < 0.82) {
      // 贴地平线的一圈：默认视角里的天空主要在这里
      const s = MIN_ELEVATION + rng() * 0.33;
      const a = rng() * TAU;
      const r = Math.sqrt(Math.max(0, 1 - s * s));
      x = r * Math.cos(a);
      y = s;
      z = r * Math.sin(a);
    } else {
      // 银河带：沿大圆取一点，再按正态分布在法线方向上散开；落到地平线以下就翻上来
      const a = rng() * TAU;
      const off = gaussian(rng) * 0.075;
      const ca = Math.cos(a) * Math.cos(off);
      const sa = Math.sin(a) * Math.cos(off);
      const sn = Math.sin(off);
      x = ca * t0.x + sa * t1.x + sn * normal.x;
      y = Math.abs(ca * t0.y + sa * t1.y + sn * normal.y) + MIN_ELEVATION;
      z = ca * t0.z + sa * t1.z + sn * normal.z;
      const inv = 1 / Math.hypot(x, y, z);
      x *= inv;
      y *= inv;
      z *= inv;
    }
    positions[i * 3] = x * RADIUS;
    positions[i * 3 + 1] = y * RADIUS;
    positions[i * 3 + 2] = z * RADIUS;

    // ---- 亮度：幂律，多数很暗、少数很亮 ----
    const b = Math.pow(rng(), 2.4);
    let peak: number;
    if (b > spikeThreshold) {
      // 越靠前的越亮：0.75 → 1.0
      const rank = (b - spikeThreshold) / Math.max(1e-4, 1 - spikeThreshold);
      sizes[i] = SPIKE_SIZE * (0.85 + 0.15 * rank);
      kinds[i] = 1;
      peak = 0.75 + 0.25 * rank;
    } else {
      sizes[i] = ROUND_SIZE;
      kinds[i] = 0;
      peak = 0.015 + 0.5 * Math.pow(b, 2.4);
    }

    // ---- 色温 ----
    const warmth = rng();
    if (warmth < 0.3) tint.copy(TINT_COLD);
    else if (warmth < 0.75) tint.copy(TINT_WHITE);
    else tint.copy(TINT_WARM);
    colors[i * 3] = tint.r * peak;
    colors[i * 3 + 1] = tint.g * peak;
    colors[i * 3 + 2] = tint.b * peak;

    // ---- 闪烁：越暗的星闪得越厉害 ----
    twinkle[i * 4] = 0.8 + 3.2 * rng();
    twinkle[i * 4 + 1] = rng() * TAU;
    twinkle[i * 4 + 2] = kinds[i] > 0.5 ? 0.08 + 0.08 * rng() : 0.16 + 0.5 * Math.pow(1 - b, 0.7) * rng();
    twinkle[i * 4 + 3] = rng();
  }
  return { positions, colors, sizes, twinkle, kinds };
}

function toGeometry(stars: StarBuffers): BufferGeometry {
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(stars.positions, 3));
  geometry.setAttribute('aColor', new BufferAttribute(stars.colors, 3));
  geometry.setAttribute('aSize', new BufferAttribute(stars.sizes, 1));
  geometry.setAttribute('aTwinkle', new BufferAttribute(stars.twinkle, 4));
  geometry.setAttribute('aKind', new BufferAttribute(stars.kinds, 1));
  return geometry;
}

export class StarField implements SceneModule {
  readonly object3D: Points;

  private readonly material: ShaderMaterial;
  private geometry: BufferGeometry;
  private count: number;

  constructor(quality: QualityPreset) {
    this.material = new ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uViewportHeight: { value: BASE_VIEWPORT * Math.min(1.75, window.devicePixelRatio || 1) },
        uIntensity: { value: 1 },
      },
      vertexShader: VERTEX_SHADER,
      fragmentShader: FRAGMENT_SHADER,
      // 加色、不写深度；保留深度测试，山体挡住的星星要被正确剔除
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: AdditiveBlending,
    });
    this.count = quality.stars;
    this.geometry = toGeometry(buildStars(this.count));
    this.object3D = new Points(this.geometry, this.material);
    this.object3D.renderOrder = RENDER_ORDER;
    this.object3D.frustumCulled = false;
  }

  update(_dt: number, elapsed: number): void {
    this.material.uniforms.uTime.value = elapsed;
  }

  /** 点大小以视口像素计：分辨率或像素比变化时要同步，否则星星会忽大忽小 */
  resize(_width: number, height: number, pixelRatio: number): void {
    this.material.uniforms.uViewportHeight.value = Math.max(1, height * pixelRatio);
  }

  setQuality(quality: QualityPreset): void {
    if (quality.stars === this.count) return;
    this.count = quality.stars;
    this.geometry.dispose();
    this.geometry = toGeometry(buildStars(this.count));
    this.object3D.geometry = this.geometry;
  }

  /** 整体强度（0..1）：片头 / 聚焦照片时调暗星空用 */
  setIntensity(value: number): void {
    this.material.uniforms.uIntensity.value = clamp01(value);
  }

  dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
  }
}
