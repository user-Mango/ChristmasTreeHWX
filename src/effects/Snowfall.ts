import { AdditiveBlending, BufferAttribute, BufferGeometry, Color, Points, ShaderMaterial } from 'three';
import { clamp01, mulberry32, TAU } from '../core/math';
import { PALETTE } from '../core/palette';
import type { QualityPreset, SceneModule } from '../core/types';

/**
 * 雪花：以树为中心的圆柱区域（半径 22，高 0–18）内的加色点云，数量取自 quality.snow。
 *
 * 运动全部在顶点着色器里由时间推出（不保存逐粒子状态）：
 *   - 每片有自己的下落速度（0.3–0.9）、尺寸（0.02–0.06）与相位，大片落得更快；
 *   - 两组不同频率的正弦叠加出左右摇摆；风向随时间缓慢转动，雪片沿落程整体横漂；
 *   - 落到底部后从顶部循环回来，两端各有一段淡入淡出，循环的瞬间不可见。
 *
 * 这样 ?t=30 这类「快进到某一时刻」的结果与实时播放完全一致，便于截图对比。
 */

const RADIUS = 22;
const HEIGHT = 18;
/** 点大小按视口等比缩放的基准高度 */
const BASE_VIEWPORT = 900;
/** 贴到镜头前的雪片不能糊成一大团 */
const MAX_POINT_SIZE = 30;
/**
 * 片元自带高斯的最小 σ（像素）。管线的景深会把远景柔化约 3.7px，并且只允许变暗、
 * 不允许邻域变亮：比它更小的亮点会被削低、周围留下一圈圆形折痕（像肥皂泡）。
 * 让雪片自带相近尺度的柔边，柔化前后形状一致。
 */
const MIN_SIGMA = 2.6;

const VERTEX_SHADER = /* glsl */ `
  attribute vec4 aSeed;    // x 随机相位  y 速度与尺寸的公共因子  z 摆动频率  w 摆动相位
  attribute float aSize;
  uniform float uTime;
  uniform float uViewportHeight;
  uniform vec3 uIce;
  uniform vec3 uWhite;
  uniform float uBrightness;
  varying vec3 vColor;
  varying float vAlpha;
  varying float vSigma;    // 高斯 σ 占精灵半宽的比例

  void main() {
    float t = uTime;
    float speed = mix(0.3, 0.9, aSeed.y);
    // 连续的下落相位（可为负；fract 对负数同样正确）
    float cycle = (position.y - t * speed) / ${HEIGHT.toFixed(1)};
    float fall = fract(cycle);
    float y = fall * ${HEIGHT.toFixed(1)};

    // 落程内的摇摆：频率取 cycle 的整数倍 → 从底部回到顶部时位移连续
    float ph = cycle * 6.2831853 + aSeed.w * 6.2831853;
    float driftX = sin(ph) * 0.5 + sin(ph * 2.0 + aSeed.x * 6.2831853) * 0.16;
    float driftZ = cos(ph * 2.0 + aSeed.x * 6.2831853) * 0.32;

    // 更快的轻摆：只与时间有关，与循环无关
    float swayX = sin(t * (0.45 + aSeed.z * 0.8) + aSeed.w * 6.2831853) * 0.14
                + sin(t * (1.1 + aSeed.z * 1.3) + aSeed.x * 6.2831853) * 0.05;
    float swayZ = cos(t * (0.38 + aSeed.z * 0.7) + aSeed.x * 6.2831853) * 0.13;

    // 缓慢变向的横风：方向绕着圈慢慢转，落得越久漂得越远
    vec2 windDir = vec2(cos(t * 0.05 + 1.0), sin(t * 0.043 + 0.3));
    float windStrength = 2.0 + 0.8 * sin(t * 0.07 + 0.4);
    vec2 wind = windDir * fall * windStrength;

    vec3 p = vec3(position.x + driftX + swayX + wind.x, y, position.z + driftZ + swayZ + wind.y);
    vec4 mv = modelViewMatrix * vec4(p, 1.0);
    float dist = max(-mv.z, 0.05);

    // 世界尺寸 → 视口像素：用投影矩阵的纵轴尺度，竖屏放大视场时仍然正确
    float size = mix(0.02, 0.06, aSize);
    float px = size * uViewportHeight * 0.5 * projectionMatrix[1][1] / dist;
    // 近处的大颗用自己的尺寸（略模糊的大圆点），远处的小颗不小于 MIN_SIGMA
    float sigma = max(px * 0.3, ${MIN_SIGMA.toFixed(1)});
    float sprite = min(max(px, sigma * 6.0), ${MAX_POINT_SIZE.toFixed(1)});
    gl_PointSize = max(sprite, 1.0);
    vSigma = sigma / sprite;

    // 顶部淡入、落地前淡出；离镜头太近的雪片会占满画面，尽早淡出；
    // 远处的雪片在透视下全都挤到地平线附近，密密地排成一条点带，所以离镜头远了也淡出
    float edge = smoothstep(0.0, 1.4, y) * (1.0 - smoothstep(${HEIGHT.toFixed(1)} - 2.2, ${HEIGHT.toFixed(1)}, y));
    vAlpha = edge * smoothstep(3.0, 8.0, dist) * (1.0 - smoothstep(24.0, 34.0, dist));
    // 淡白偏蓝；大片略亮一点
    vColor = mix(uIce, uWhite, 0.35 + 0.65 * aSeed.x) * uBrightness * (0.6 + 0.8 * aSize);
    gl_Position = projectionMatrix * mv;
  }
`;

const FRAGMENT_SHADER = /* glsl */ `
  varying vec3 vColor;
  varying float vAlpha;
  varying float vSigma;

  void main() {
    vec2 q = gl_PointCoord - 0.5;
    float r2 = dot(q, q) * 4.0;
    // 高斯圆点；末端再用一段平滑窗口收掉，精灵边界处不可见
    float a = exp(-r2 / (8.0 * vSigma * vSigma)) * (1.0 - smoothstep(0.55, 1.0, r2));
    gl_FragColor = vec4(vColor, a * vAlpha);
  }
`;

function buildSnow(count: number): BufferGeometry {
  const rng = mulberry32(0x51f0);
  const positions = new Float32Array(count * 3);
  const seeds = new Float32Array(count * 4);
  const sizes = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    // sqrt 使面积上均匀，否则雪片会向圆柱轴心堆积
    const r = RADIUS * Math.sqrt(rng());
    const a = rng() * TAU;
    positions[i * 3] = Math.cos(a) * r;
    positions[i * 3 + 1] = rng() * HEIGHT;
    positions[i * 3 + 2] = Math.sin(a) * r;
    const speedFactor = rng();
    seeds[i * 4] = rng();
    seeds[i * 4 + 1] = speedFactor;
    seeds[i * 4 + 2] = rng();
    seeds[i * 4 + 3] = rng();
    // 大片落得快：尺寸与速度相关，但不完全绑定
    sizes[i] = clamp01(speedFactor * 0.55 + rng() * 0.5);
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(positions, 3));
  geometry.setAttribute('aSeed', new BufferAttribute(seeds, 4));
  geometry.setAttribute('aSize', new BufferAttribute(sizes, 1));
  return geometry;
}

export class Snowfall implements SceneModule {
  readonly object3D: Points;

  private readonly material: ShaderMaterial;
  private geometry: BufferGeometry;
  private count: number;

  constructor(quality: QualityPreset) {
    this.material = new ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uViewportHeight: { value: BASE_VIEWPORT * Math.min(1.75, window.devicePixelRatio || 1) },
        uIce: { value: new Color(PALETTE.iceBlue) },
        uWhite: { value: new Color(PALETTE.silverWhite) },
        uBrightness: { value: 0.16 },
      },
      vertexShader: VERTEX_SHADER,
      fragmentShader: FRAGMENT_SHADER,
      // 柔和圆点、加色、不写深度；保留深度测试，山与地面后面的雪不透出来
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: AdditiveBlending,
    });
    this.count = quality.snow;
    this.geometry = buildSnow(this.count);
    this.object3D = new Points(this.geometry, this.material);
    this.object3D.frustumCulled = false;
  }

  update(_dt: number, elapsed: number): void {
    this.material.uniforms.uTime.value = elapsed;
  }

  resize(_width: number, height: number, pixelRatio: number): void {
    this.material.uniforms.uViewportHeight.value = Math.max(1, height * pixelRatio);
  }

  setQuality(quality: QualityPreset): void {
    if (quality.snow === this.count) return;
    this.count = quality.snow;
    this.geometry.dispose();
    this.geometry = buildSnow(this.count);
    this.object3D.geometry = this.geometry;
  }

  dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
  }
}
