import { BufferAttribute, BufferGeometry, Color, DoubleSide, Group, Mesh, ShaderMaterial, Vector3 } from 'three';
import { clamp01, mulberry32, smoothstep, TAU } from '../core/math';
import type { Rng } from '../core/math';
import { PALETTE } from '../core/palette';
import type { QualityPreset, SceneModule } from '../core/types';
import { ENV_NOISE_GLSL } from './AuroraSky';

/**
 * 远山剪影：两圈围绕全场的山脊，相机在圈内，看到的是朝内的坡面。
 *
 * - 山脊线在 CPU 上生成：低频的「山系」包络决定哪些方位是高山，再乘上由粗到细的尖脊噪声
 *   （支脊与细齿）；关键构图上的两座主峰显式给出，保证默认视角里树的两侧各有一座雪峰、
 *   树尖正后方留一个垭口。噪声沿方位角周期化，所以整圈无缝。
 * - 远圈更高更雾，近圈更低更黑，两圈的峰彼此错开，环绕时形成视差。
 * - 着色不依赖灯光：山体深蓝近黑，越靠山脊越亮，顶部一条被噪声打碎的雪线，
 *   山脚向地平线雾色渐隐。
 *
 * 高度刻意压得比「真实大山」低：默认相机在 6.6 高处俯视，远圈主峰只到约 4.5° 仰角，
 * 这样山脊上方的天空带仍然留给了极光（主帘幕下缘在 2°–8°）。
 */

const SEGMENTS = 1024;
const ROWS = 10;
/** 山脚略微抬离地面，避免与地面圆盘共面闪烁 */
const FOOT_Y = 0.3;
/** 正后方（树背后、默认相机的对面）的水平方向：极光最强，峰顶的冷光也最亮 */
const BACK_DIRECTION = new Vector3(0, 0, -1);

/** 一座显式安排的主峰：方位角（弧度，atan2(z, x) 约定）、相对高度 0..1、山脚半宽（弧度） */
interface Summit {
  readonly azimuth: number;
  readonly height: number;
  readonly width: number;
}

interface RingConfig {
  readonly seed: number;
  /** 山脊半径 / 山脚半径 */
  readonly ridgeRadius: number;
  readonly footRadius: number;
  readonly minHeight: number;
  readonly maxHeight: number;
  /** 主峰：噪声包络的最大值未必与尖峰重合，所以关键构图上的大山直接显式给出 */
  readonly summits: readonly Summit[];
  /** 山脊各倍频在一圈里的周期数（由粗到细），决定山形的嶙峋程度 */
  readonly ribCycles: readonly number[];
  /** 空气透视：越大越融入雾色 */
  readonly haze: number;
  /** 雪线（相对山体高度 0..1） */
  readonly snowLine: number;
  /** 雪的覆盖强度 0..1 */
  readonly snowAmount: number;
}

const HALF_PI = Math.PI / 2;

const RINGS: readonly RingConfig[] = [
  // 远圈：更高、更雾（融进地平线色）、雪更多。
  // 两座主峰分列树的左右（约 -105° 与 -73°），树尖正后方留一个垭口，极光的下缘从那里露出
  {
    seed: 0x1f3a5c,
    ridgeRadius: 140,
    footRadius: 128.5,
    minHeight: 5,
    maxHeight: 20,
    summits: [
      { azimuth: -HALF_PI - 0.26, height: 0.94, width: 0.075 },
      { azimuth: -HALF_PI + 0.3, height: 0.82, width: 0.062 },
    ],
    ribCycles: [14, 31, 67],
    haze: 0.26,
    snowLine: 0.74,
    snowAmount: 0.6,
  },
  // 近圈：更低、更黑，是一层更清楚的剪影。主峰放在默认视野之外（约 -142° 与 -30°），
  // 默认视角里它是贴着地平线的一线矮脊，不挡远圈；环绕到另一侧时换成它当主角
  {
    seed: 0x7b2d91,
    ridgeRadius: 104,
    footRadius: 95.5,
    minHeight: 2.5,
    maxHeight: 11,
    summits: [
      { azimuth: -HALF_PI - 0.91, height: 0.92, width: 0.08 },
      { azimuth: -HALF_PI + 1.05, height: 0.84, width: 0.07 },
    ],
    ribCycles: [16, 37, 79],
    haze: 0.08,
    snowLine: 0.8,
    snowAmount: 0.42,
  },
];

/** 沿方位角周期化的 value noise：一圈恰好 cycles 个格子，首尾相接 */
function periodicNoise(rng: Rng, cycles: number): (a: number) => number {
  const values = new Float32Array(cycles);
  for (let i = 0; i < cycles; i++) values[i] = rng();
  return (a: number): number => {
    const x = (((a / TAU) * cycles) % cycles + cycles) % cycles;
    const i = Math.floor(x);
    const f = x - i;
    const u = f * f * (3 - 2 * f);
    return values[i] * (1 - u) + values[(i + 1) % cycles] * u;
  };
}

/** 两个方位角之间的最短角差（弧度，带符号） */
function angleDelta(a: number, b: number): number {
  return ((a - b + Math.PI) % TAU + TAU) % TAU - Math.PI;
}

function buildRidgeHeights(config: RingConfig): Float32Array {
  const rng = mulberry32(config.seed);
  // 山系：一圈 3 个周期的低频包络，决定哪些方位是高山、哪些只是丘陵
  const massif = periodicNoise(rng, 3);
  // 山脊：噪声穿过中线的地方折成尖峰，由粗到细的倍频给出主峰、支脊、细齿
  const ribs = config.ribCycles.map((cycles) => periodicNoise(rng, cycles));
  const teeth = periodicNoise(rng, 191);

  const heights = new Float32Array(SEGMENTS);
  for (let i = 0; i < SEGMENTS; i++) {
    const a = (i / SEGMENTS) * TAU;
    const m = smoothstep(0.15, 0.85, massif(a));
    let ridge = 0;
    let amp = 1;
    let norm = 0;
    for (const noise of ribs) {
      ridge += (1 - Math.abs(noise(a) * 2 - 1)) * amp;
      norm += amp;
      amp *= 0.55;
    }
    // 基础山脊：高山区里起伏大，丘陵区里整体压低，但都保留完整的山形
    let shape = 0.08 + 0.72 * (0.3 + 0.7 * m) * Math.pow(ridge / norm, 1.15);
    // 显式主峰：峰体不是光滑的钟形——支脊噪声在主峰两侧造成不对称的肩台与缺口
    for (const summit of config.summits) {
      const d = Math.abs(angleDelta(a, summit.azimuth)) / summit.width;
      const crest = 0.78 + 0.22 * (ridge / norm);
      shape = Math.max(shape, summit.height * Math.exp(-Math.pow(d, 1.35)) * crest);
    }
    heights[i] = config.minHeight + (config.maxHeight - config.minHeight) * clamp01(shape + (teeth(a) - 0.5) * 0.035 * m);
  }
  return heights;
}

function buildRingGeometry(config: RingConfig): BufferGeometry {
  const heights = buildRidgeHeights(config);
  const rng = mulberry32(config.seed ^ 0x9e3779b9);
  const spurA = periodicNoise(rng, 37);
  const spurB = periodicNoise(rng, 89);
  const bump = periodicNoise(rng, 53);

  const count = SEGMENTS * ROWS;
  const positions = new Float32Array(count * 3);
  const uvs = new Float32Array(count * 2);
  const rel = new Float32Array(count);
  const run = config.ridgeRadius - config.footRadius;

  for (let i = 0; i < SEGMENTS; i++) {
    const a = (i / SEGMENTS) * TAU;
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    const h = heights[i];
    for (let j = 0; j < ROWS; j++) {
      const s = j / (ROWS - 1);
      // 山脚与山脊处为 0、半坡处为 1：让坡面的凹凸只在中间出现，轮廓线保持干净
      const bell = s * (1 - s) * 4;
      // 支脊（向外凸）与沟谷（向内凹）：坡面不是一张直溜溜的斜面
      const meander = a + (s - 0.5) * 0.03;
      const spur = (spurA(meander) - 0.5) * 1.6 + (spurB(meander) - 0.5) * 0.6;
      const radius = config.footRadius + run * s - spur * bell * 1.6;
      const relHeight = Math.pow(s, 1.45);
      const y = h * relHeight + (bump(meander) - 0.5) * bell * 0.5;
      const v = i * ROWS + j;
      positions[v * 3] = ca * radius;
      positions[v * 3 + 1] = FOOT_Y + y;
      positions[v * 3 + 2] = sa * radius;
      // 坡面展开后的「米」制坐标：沿方位角的弧长 × 高度，用来贴岩石与雪的噪声
      uvs[v * 2] = a * config.ridgeRadius;
      uvs[v * 2 + 1] = y;
      rel[v] = relHeight;
    }
  }

  const indices: number[] = [];
  for (let i = 0; i < SEGMENTS; i++) {
    const next = (i + 1) % SEGMENTS;
    for (let j = 0; j < ROWS - 1; j++) {
      const a = i * ROWS + j;
      const b = next * ROWS + j;
      const c = a + 1;
      const d = b + 1;
      // 从场内看：方位角增大朝屏幕右、上坡朝屏幕上 → 这个环绕方向正对着相机
      indices.push(a, b, d, a, d, c);
    }
  }

  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(positions, 3));
  geometry.setAttribute('aUv', new BufferAttribute(uvs, 2));
  geometry.setAttribute('aH', new BufferAttribute(rel, 1));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

const VERTEX_SHADER = /* glsl */ `
  attribute vec2 aUv;
  attribute float aH;
  varying vec3 vWorld;
  varying vec3 vNormal;
  varying vec2 vUv;
  varying float vH;

  void main() {
    vec4 world = modelMatrix * vec4(position, 1.0);
    vWorld = world.xyz;
    vNormal = normalize(mat3(modelMatrix) * normal);
    vUv = aUv;
    vH = aH;
    gl_Position = projectionMatrix * viewMatrix * world;
  }
`;

const FRAGMENT_SHADER = /* glsl */ `
  uniform vec3 uBody;
  uniform vec3 uRim;
  uniform vec3 uFog;
  uniform vec3 uAurora;
  uniform vec3 uBack;
  uniform float uHaze;
  uniform float uSnowLine;
  uniform float uSnowAmount;
  varying vec3 vWorld;
  varying vec3 vNormal;
  varying vec2 vUv;
  varying float vH;

  ${ENV_NOISE_GLSL}

  void main() {
    vec2 radial = vWorld.xz * inversesqrt(max(dot(vWorld.xz, vWorld.xz), 1e-4));
    vec3 n = normalize(vNormal);
    // 只画朝向场内（相机一侧）的面：法线朝外就翻回来
    if (dot(n.xz, radial) > 0.0) n = -n;

    // 伪光照：朝上的面接到更多来自极光与天顶的冷光。只做温和的明暗，
    // 法线来自坡面的凹凸，对比太强会在坡面上留下像「眼睛」一样的暗斑
    float up = clamp(n.y * 2.0, 0.0, 1.0);
    // 纹理噪声在展开的坡面上各向同性（不在坡向上拉长）：拉长的沟槽会在峰顶变成划痕
    float folds = envFbm2(vUv * 0.45);
    float grain = envNoise(vUv * 3.1);
    // 山体：越靠山脊越亮（高处接到更多天光）
    float lift = 0.4 + 2.0 * pow(vH, 1.25);
    vec3 color = uBody * lift * (0.82 + 0.36 * up) * (0.8 + 0.3 * folds) * (0.88 + 0.24 * grain);

    // 雪线：上部积雪，下缘被噪声打碎
    float sn = envNoise(vUv * 0.7) * 0.6 + envNoise(vUv * 2.3) * 0.4;
    float line = uSnowLine - (sn - 0.5) * 0.3;
    float snow = smoothstep(line - 0.07, line + 0.1, vH);
    color = mix(color, uRim, snow * uSnowAmount * (0.75 + 0.25 * up));

    // 山脚向地平线雾色渐隐，再叠整圈的空气透视（远圈更雾 → 与近圈分出层次）
    float fog = smoothstep(0.55, 0.08, vH);
    color = mix(color, uFog, fog);
    color = mix(color, uFog, uHaze);

    // 山脊背后的极光把峰顶勾出一线冷光（正后方最明显）
    float back = clamp(dot(radial, uBack.xz), 0.0, 1.0);
    color += uAurora * smoothstep(0.955, 1.0, vH) * (0.3 + 0.7 * back) * 0.06;

    gl_FragColor = vec4(color, 1.0);
  }
`;

/**
 * 两圈远山。不透明、写深度：星空与地面以它为遮挡依据。
 */
export class Mountains implements SceneModule {
  readonly object3D: Group;

  private readonly geometries: BufferGeometry[] = [];
  private readonly materials: ShaderMaterial[] = [];

  constructor(_quality: QualityPreset) {
    this.object3D = new Group();
    this.object3D.name = 'mountains';
    for (const ring of RINGS) {
      const geometry = buildRingGeometry(ring);
      const material = new ShaderMaterial({
        uniforms: {
          uBody: { value: new Color(PALETTE.mountain) },
          uRim: { value: new Color(PALETTE.mountainRim).lerp(new Color(PALETTE.auroraTeal), 0.18) },
          uFog: { value: new Color(PALETTE.spaceHorizon).lerp(new Color(PALETTE.spaceZenith), 0.25) },
          uAurora: { value: new Color(PALETTE.auroraTeal).lerp(new Color(PALETTE.auroraGreen), 0.4) },
          uBack: { value: BACK_DIRECTION },
          uHaze: { value: ring.haze },
          uSnowLine: { value: ring.snowLine },
          uSnowAmount: { value: ring.snowAmount },
        },
        vertexShader: VERTEX_SHADER,
        fragmentShader: FRAGMENT_SHADER,
        // 双面 + 着色器里按径向翻转法线：不依赖环绕方向的约定
        side: DoubleSide,
      });
      const mesh = new Mesh(geometry, material);
      mesh.frustumCulled = false;
      this.object3D.add(mesh);
      this.geometries.push(geometry);
      this.materials.push(material);
    }
  }

  update(_dt: number, _elapsed: number): void {
    // 山是静止的；时间参数留给集成方（例如让雪线随极光呼吸），这里没有动画
  }

  setQuality(_quality: QualityPreset): void {
    // 两圈山合计不到 4 万个三角形，没有随画质增减的量
  }

  dispose(): void {
    for (const g of this.geometries) g.dispose();
    for (const m of this.materials) m.dispose();
    this.geometries.length = 0;
    this.materials.length = 0;
  }
}
