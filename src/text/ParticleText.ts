import {
  AdditiveBlending,
  BufferAttribute,
  BufferGeometry,
  Color,
  Group,
  PerspectiveCamera,
  Points,
  ShaderMaterial,
} from 'three';
import { PALETTE } from '../core/palette';
import type { QualityPreset } from '../core/types';
import type { SceneModule } from '../core/types';
import { gaussian, mulberry32, TAU } from '../core/math';
import type { RevealDriven } from '../particles/contracts';

const VERTEX = /* glsl */ `
  attribute vec3 aTarget;
  attribute vec3 aStart;
  attribute vec4 aSeed;
  attribute vec3 aColor;
  attribute float aSize;
  attribute float aKind;

  uniform float uTime;
  uniform float uReveal;
  uniform float uViewScale;
  uniform float uPulse;
  uniform float uOpacity;

  varying vec3 vColor;
  varying float vAlpha;
  varying float vKind;

  void main() {
    // 按从左到右的顺序错峰飞入，aSeed.x 就是文字上的横向位置
    float k = smoothstep(0.0, 1.0, clamp((uReveal * 1.45 - aSeed.x * 0.45) / 1.0, 0.0, 1.0));
    float e = 1.0 - pow(1.0 - k, 3.0);

    vec3 p = mix(aStart, aTarget, e);
    // 就位后的轻微波动：一道沿文字横向传播的波
    p.y += sin(p.x * 1.1 - uTime * 1.4 + aSeed.y * TAU) * 0.018 * k;
    p.x += sin(uTime * 0.6 + aSeed.z * TAU) * 0.008 * k;

    // 每隔一段时间有一道高光从左到右扫过（幅度压低：只做轻微的呼吸感，不做刺眼扫光）
    float sweep = fract(aSeed.x * 0.7 - uTime * 0.055);
    float glint = smoothstep(0.08, 0.0, sweep) * step(0.72, aSeed.w);
    float twinkle = 0.72 + 0.28 * sin(uTime * (1.6 + aSeed.y * 2.6) + aSeed.z * TAU);

    vec4 mv = modelViewMatrix * vec4(p, 1.0);
    float size = aSize * (0.9 + 0.3 * twinkle) * (1.0 + glint * 0.6 + uPulse * 0.6);
    gl_PointSize = clamp(size * uViewScale / -mv.z, 1.0, 64.0);

    // 整体亮度压住：字形要靠轮廓读出来，加色叠加下亮过头就是一团白雾
    vColor = aColor * (0.72 + 0.32 * twinkle + glint * 0.9 + uPulse * 0.8);
    vAlpha = k * uOpacity;
    vKind = aKind;
    gl_Position = projectionMatrix * mv;
  }
`;

const FRAGMENT = /* glsl */ `
  varying vec3 vColor;
  varying float vAlpha;
  varying float vKind;

  void main() {
    vec2 q = gl_PointCoord - 0.5;
    float d = length(q);
    if (d > 0.5) discard;
    // 字形需要「实」：边缘只留很窄的柔化，光晕交给 Bloom
    float a = smoothstep(0.5, 0.16, d);
    if (vKind > 1.5) {
      // 四芒星：细长的十字
      float spikes = max(0.0, 1.0 - abs(q.x) * 34.0) + max(0.0, 1.0 - abs(q.y) * 34.0);
      a = max(a * 0.8, spikes * (1.0 - d * 2.0) * 0.9);
    }
    gl_FragColor = vec4(vColor * a, a * vAlpha);
  }
`;

export interface ParticleTextOptions {
  text?: string;
  /** 文字的世界宽度 */
  width?: number;
  fontFamily?: string;
  position?: [number, number, number];
}

/**
 * 由粒子组成的标题文字。字形在离屏画布上光栅化后按网格采样成粒子，
 * 揭示时粒子从四周飞入、从左到右逐字成形，之后持续闪烁并周期性有高光扫过。
 */
export class ParticleText implements SceneModule, RevealDriven {
  readonly object3D = new Group();
  private readonly camera: PerspectiveCamera;
  private quality: QualityPreset;
  private readonly options: Required<ParticleTextOptions>;
  private points: Points | null = null;
  private geometry: BufferGeometry | null = null;
  private readonly material: ShaderMaterial;
  private targetReveal = 0;
  private pulseValue = 0;
  private opacity = 1;

  constructor(camera: PerspectiveCamera, quality: QualityPreset, options: ParticleTextOptions = {}) {
    this.camera = camera;
    this.quality = quality;
    this.options = {
      text: 'Merry Christmas',
      width: 11.8,
      fontFamily: "'Playfair Display', 'Georgia', 'Times New Roman', serif",
      position: [0, 9.2, 0],
      ...options,
    };
    this.object3D.position.set(...this.options.position);
    this.object3D.renderOrder = 20;
    this.material = new ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uReveal: { value: 0 },
        uViewScale: { value: 600 },
        uPulse: { value: 0 },
        uOpacity: { value: 1 },
      },
      vertexShader: `const float TAU = ${TAU.toFixed(7)};\n${VERTEX}`,
      fragmentShader: FRAGMENT,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: AdditiveBlending,
    });
  }

  get particleCount(): number {
    return this.points?.geometry.getAttribute('position').count ?? 0;
  }

  get reveal(): number {
    return this.material.uniforms.uReveal.value;
  }

  setReveal(value: number): void {
    this.targetReveal = Math.min(1, Math.max(0, value));
  }

  pulse(strength: number): void {
    this.pulseValue = Math.max(this.pulseValue, strength);
  }

  setOpacity(value: number): void {
    this.opacity = Math.min(1, Math.max(0, value));
  }

  /** 切换画质：粒子预算随档位变化，需要重新采样字形 */
  setQuality(quality: QualityPreset): void {
    if (quality.tier === this.quality.tier) return;
    this.quality = quality;
    if (this.points) this.rebuild();
  }

  /** 加载字体、采样字形并上传粒子（可重复调用以更换文字） */
  async build(text = this.options.text): Promise<void> {
    const font = `900 240px ${this.options.fontFamily}`;
    try {
      await Promise.all([document.fonts.load(font, text), document.fonts.ready]);
    } catch {
      // 字体加载失败时退回系统衬线字体，文字依然可见
    }
    this.options.text = text;
    this.rebuild();
  }

  private rebuild(): void {
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return;

    canvas.width = 2400;
    canvas.height = 520;
    // 按画布宽度自适应字号
    let fontPx = 300;
    const setFont = (): void => {
      context.font = `900 ${fontPx}px ${this.options.fontFamily}`;
      if ('letterSpacing' in context) context.letterSpacing = `${Math.round(fontPx * 0.015)}px`;
    };
    setFont();
    const metrics = context.measureText(this.options.text);
    const stretch = Math.min(1, 2200 / Math.max(1, metrics.width));
    fontPx = Math.floor(fontPx * stretch);
    setFont();
    context.textAlign = 'center';
    context.textBaseline = 'middle';
    context.fillStyle = '#fff';
    context.fillText(this.options.text, canvas.width / 2, canvas.height / 2);

    const image = context.getImageData(0, 0, canvas.width, canvas.height).data;
    const budget: Record<string, number> = { high: 7200, medium: 4800, low: 2800 };
    const maxParticles = budget[this.quality.tier] ?? 4800;
    const step = 4;
    const candidates: Array<[number, number]> = [];
    for (let y = 0; y < canvas.height; y += step) {
      for (let x = 0; x < canvas.width; x += step) {
        if (image[(y * canvas.width + x) * 4 + 3] > 120) candidates.push([x, y]);
      }
    }

    const rng = mulberry32(20261224);
    // 粒子过密时做等距抽样，保证字形边缘均匀
    const stride = Math.max(1, candidates.length / maxParticles);
    const count = Math.max(1, Math.min(maxParticles, Math.floor(candidates.length / stride)));
    const target = new Float32Array(count * 3);
    const start = new Float32Array(count * 3);
    const seed = new Float32Array(count * 4);
    const color = new Float32Array(count * 3);
    const size = new Float32Array(count);
    const kind = new Float32Array(count);
    const position = new Float32Array(count * 3);

    // 先算出字形的横向范围，用来把像素坐标映射成世界坐标
    let minX = Infinity;
    let maxX = -Infinity;
    for (const [x] of candidates) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
    }
    const scale = this.options.width / Math.max(1, maxX - minX);
    const cx = (minX + maxX) / 2;
    const cy = canvas.height / 2;

    const silver = new Color(PALETTE.silverWhite);
    const ice = new Color(PALETTE.iceBlue);
    const gold = new Color(PALETTE.gold);
    const tint = new Color();

    for (let i = 0; i < count; i++) {
      const [px, py] = candidates[Math.min(candidates.length - 1, Math.floor(i * stride + rng() * stride))];
      const jx = (rng() - 0.5) * step;
      const jy = (rng() - 0.5) * step;
      const x = (px + jx - cx) * scale;
      const y = -(py + jy - cy) * scale;

      target[i * 3] = x;
      target[i * 3 + 1] = y;
      target[i * 3 + 2] = gaussian(rng) * 0.035;

      // 起点：文字四周一个扁椭球壳里的随机点
      const theta = rng() * TAU;
      const cosPhi = rng() * 2 - 1;
      const sinPhi = Math.sqrt(1 - cosPhi * cosPhi);
      const radius = 9 + rng() * 14;
      start[i * 3] = Math.cos(theta) * sinPhi * radius * 1.5;
      start[i * 3 + 1] = cosPhi * radius * 0.45;
      start[i * 3 + 2] = Math.sin(theta) * sinPhi * radius * 0.6;

      seed[i * 4] = Math.min(1, Math.max(0, (x / this.options.width + 0.5) * 0.82 + rng() * 0.18));
      seed[i * 4 + 1] = rng();
      seed[i * 4 + 2] = rng();
      seed[i * 4 + 3] = rng();

      const pick = rng();
      const isSparkle = pick > 0.975;
      const isGold = !isSparkle && pick > 0.88;
      tint.copy(isGold ? gold : silver).lerp(ice, isGold ? rng() * 0.25 : 0.15 + rng() * 0.6);
      // 字形粒子保持克制：靠轮廓而不是亮度来读字。加色叠加下每像素会累加 2～4 颗，
      // 单颗亮度必须远低于 1，否则整片糊白；只让少数四芒星被 Bloom 点亮。
      const brightness = isSparkle ? 1.3 : 0.17 + rng() * 0.15;
      color[i * 3] = tint.r * brightness;
      color[i * 3 + 1] = tint.g * brightness;
      color[i * 3 + 2] = tint.b * brightness;

      size[i] = isSparkle ? 0.1 + rng() * 0.05 : 0.036 + rng() * 0.02;
      kind[i] = isSparkle ? 2 : 0;
      // position 是 three.js 要求的必需属性；实际位置在着色器里由 aStart / aTarget 计算
      position[i * 3] = x;
      position[i * 3 + 1] = y;
      position[i * 3 + 2] = 0;
    }

    this.geometry?.dispose();
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new BufferAttribute(position, 3));
    geometry.setAttribute('aTarget', new BufferAttribute(target, 3));
    geometry.setAttribute('aStart', new BufferAttribute(start, 3));
    geometry.setAttribute('aSeed', new BufferAttribute(seed, 4));
    geometry.setAttribute('aColor', new BufferAttribute(color, 3));
    geometry.setAttribute('aSize', new BufferAttribute(size, 1));
    geometry.setAttribute('aKind', new BufferAttribute(kind, 1));
    geometry.boundingSphere = null;
    this.geometry = geometry;

    if (this.points) {
      this.points.geometry = geometry;
    } else {
      this.points = new Points(geometry, this.material);
      this.points.frustumCulled = false;
      this.object3D.add(this.points);
    }
  }

  update(dt: number, elapsed: number): void {
    const u = this.material.uniforms;
    u.uTime.value = elapsed;
    u.uReveal.value += (this.targetReveal - u.uReveal.value) * (1 - Math.exp(-2.2 * dt));
    u.uOpacity.value = this.opacity;
    this.pulseValue *= Math.exp(-5 * dt);
    u.uPulse.value = this.pulseValue;
    // 始终正对相机，文字才会像悬浮在天空中的字幕
    this.object3D.quaternion.copy(this.camera.quaternion);
  }

  resize(_width: number, height: number, pixelRatio: number): void {
    const fov = (this.camera.fov * Math.PI) / 180;
    this.material.uniforms.uViewScale.value = (0.5 * height * pixelRatio) / Math.tan(fov / 2);
  }

  dispose(): void {
    this.geometry?.dispose();
    this.material.dispose();
    this.points = null;
    this.geometry = null;
  }
}
