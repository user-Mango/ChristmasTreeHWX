import { BackSide, Color, Mesh, ShaderMaterial, SphereGeometry, Vector3 } from 'three';
import { clamp01, damp } from '../core/math';
import { PALETTE } from '../core/palette';
import type { QualityPreset, SceneModule } from '../core/types';

/**
 * 天空穹顶：垂直渐变 + 程序化极光帘幕 + 地平线辉光 + 淡银河。
 *
 * 极光不是贴图，而是片元着色器里按「世界方向」实时算出来的：每层帘幕有一条沿方位角
 * 起伏的下缘，下缘以上拖出竖直条纹（极光的「垂丝」）并逐渐消散。噪声全部自己实现。
 *
 * 几何前提（决定了帘幕的高度分布）：相机默认在 (0, 6.6, 16.8) 俯视 8.9°，
 * 地平线落在画面约 30% 高度处，画面顶缘只有仰角 12.1°——默认视角看得到的天空是 0°–12°。
 * 所以最亮的主帘幕下缘平均压在 4.9°（随方位起伏约 2°–8°，即距顶部 10%–24% 高度），
 * 第二层平均 10°（约 5°–15°），贴着顶缘；更高的几层留给竖屏（顶缘约 32°）、平视和仰视。
 */

/** 远小于相机远裁面（1000），又远于所有场景物体，保证永远垫在最底层 */
const RADIUS = 420;
const MAX_LAYERS = 4;
const DEG = Math.PI / 180;

const fbmSource = (name: string, octaves: number): string => {
  // 各倍频振幅 0.5, 0.25, … 之和，用来把结果归一化到 0..1
  const norm = (1 - Math.pow(0.5, octaves)).toFixed(5);
  return `
  float ${name}(vec2 p) {
    float v = 0.0;
    float a = 0.5;
    for (int k = 0; k < ${octaves}; k++) {
      v += a * envNoise(p);
      p = ENV_ROT * p * 2.03 + 19.19;
      a *= 0.5;
    }
    return v / ${norm};
  }`;
};

/**
 * 环境模块共用的噪声库（hash / value noise / fbm）。不引入外部库；
 * 天、山、地共用同一套实现，纹理的「颗粒感」才一致。
 */
export const ENV_NOISE_GLSL: string = /* glsl */ `
  const mat2 ENV_ROT = mat2(0.80, 0.60, -0.60, 0.80);

  float envHash(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
  }

  float envNoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    float a = envHash(i);
    float b = envHash(i + vec2(1.0, 0.0));
    float c = envHash(i + vec2(0.0, 1.0));
    float d = envHash(i + vec2(1.0, 1.0));
    return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
  }
${[2, 3, 4, 5].map((n) => fbmSource(`envFbm${n}`, n)).join('\n')}
`;

/**
 * 极光帘幕下缘的高度（按 sin(仰角) 计）。天空与地面共用：地面用它算出极光的倒影。
 *
 * 采样点取「单位水平方向」在噪声平面里画出的圆——沿圆连续，所以整圈无缝；
 * 随时间平移采样圆，波形于是缓慢地起伏、迁移，而不是原地闪变。
 */
export const AURORA_BASE_GLSL: string = /* glsl */ `
  float envAuroraBase(vec2 c, float fi, float t, float base, float amp) {
    vec2 p = c * (1.6 + 0.2 * fi) + vec2(t * (0.021 + 0.006 * fi), -t * 0.013) + fi * 37.0;
    return base + amp * (envFbm3(p) * 2.0 - 1.0);
  }
`;

/** 单层帘幕的几何参数：下缘基准高度、波动幅度、竖直尺度高度（均为 sin(仰角) 单位） */
export interface AuroraLayerProfile {
  readonly base: number;
  readonly amp: number;
  readonly scale: number;
}

/**
 * 各层数量下帘幕下缘的基准高度（sin(仰角)）。下标 = 层数 - 1。
 * 第 0 层约 4.9°、第 1 层约 10°，对齐默认视角里可见的天空带；更高层给竖屏 / 仰视。
 */
const LAYER_BASES: ReadonlyArray<ReadonlyArray<number>> = [
  [0.12],
  [0.085, 0.22],
  [0.085, 0.19, 0.46],
  [0.085, 0.175, 0.315, 0.5],
];

/**
 * 按层数给出每层帘幕的几何参数。波幅与尺度高度都随基准高度增长：
 * 低的帘幕离得近、带子窄，高的帘幕离得远、拖得更长。
 */
export function auroraLayerProfiles(count: number): AuroraLayerProfile[] {
  const n = Math.max(1, Math.min(MAX_LAYERS, Math.round(count)));
  const bases = LAYER_BASES[n - 1];
  const out: AuroraLayerProfile[] = [];
  for (let i = 0; i < MAX_LAYERS; i++) {
    const base = bases[Math.min(i, bases.length - 1)];
    out.push({ base, amp: 0.02 + 0.36 * base, scale: 0.07 + 0.3 * base });
  }
  return out;
}

/**
 * 银河带：一条倾斜的大圆。升交点（与地平线的交点）在左后方，向右上方升起，
 * 竖屏时恰好斜穿画面；星空模块把一部分星星撒在同一条带上。
 */
export const MILKY_WAY_FRAME = (() => {
  const node = -118 * DEG;
  const tilt = 30 * DEG;
  const t0 = new Vector3(Math.cos(node), 0, Math.sin(node));
  const t1 = new Vector3(
    Math.cos(tilt) * Math.cos(node + Math.PI / 2),
    Math.sin(tilt),
    Math.cos(tilt) * Math.sin(node + Math.PI / 2),
  );
  const normal = new Vector3().crossVectors(t0, t1).normalize();
  return { t0, t1, normal };
})();

const VERTEX_SHADER = /* glsl */ `
  varying vec3 vDir;
  void main() {
    // 穹顶球心在原点，局部坐标即世界方向
    vDir = position;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const FRAGMENT_SHADER = /* glsl */ `
  uniform float uTime;
  uniform float uPulse;
  uniform float uLayers;
  uniform float uBaseH[${MAX_LAYERS}];
  uniform float uAmp[${MAX_LAYERS}];
  uniform float uScale[${MAX_LAYERS}];
  uniform vec3 uZenith;
  uniform vec3 uHorizon;
  uniform vec3 uFog;
  uniform vec3 uGreen;
  uniform vec3 uTeal;
  uniform vec3 uCyan;
  uniform vec3 uBlue;
  uniform vec3 uViolet;
  uniform vec3 uSilver;
  uniform vec3 uWarm;
  uniform vec3 uMwT0;
  uniform vec3 uMwT1;
  uniform vec3 uMwNormal;
  uniform vec3 uBack;
  varying vec3 vDir;

  ${ENV_NOISE_GLSL}
  ${AURORA_BASE_GLSL}

  // 各层亮度：最低的一层最亮，越高的越淡
  const float ENV_PEAK[${MAX_LAYERS}] = float[${MAX_LAYERS}](1.0, 0.78, 0.6, 0.46);

  vec2 envRot(vec2 p, float a) {
    float c = cos(a);
    float s = sin(a);
    return vec2(c * p.x - s * p.y, s * p.x + c * p.y);
  }

  /** 亮丝的开关曲线：噪声和从中位值里挑出清楚的亮丝，其余压成暗缝 */
  float envRayMask(float s) {
    return smoothstep(0.34, 0.84, s);
  }

  /**
   * 极光帘幕。亮度刻意压在 Bloom 阈值（0.80）以下：这条管线里超过阈值的像素
   * 会被整体放大约 5 倍，大面积越线就会发白、并把光晕糊到地面上。
   * 所以只有下缘的少数波峰接近阈值，主体靠饱和度而不是亮度取胜。
   */
  vec3 envAurora(vec2 c, float e, float t, float gain) {
    vec3 sum = vec3(0.0);
    // 「主角扇区」与层无关，只算一次：以正后方为中心，越靠近中心帘幕越亮
    float arc = acos(clamp(dot(c, uBack.xz), -1.0, 1.0));
    float hero = exp(-arc * arc * 1.8);

    for (int i = 0; i < ${MAX_LAYERS}; i++) {
      if (float(i) >= uLayers) break;
      float fi = float(i);
      float base = uBaseH[i];
      float amp = uAmp[i];
      float h = envAuroraBase(c, fi, t, base, amp);
      float p = (e - h) / uScale[i];
      // 离这一层的带子太远就不必再算（p < 0 表示下缘以下）
      if (p > 7.0 || p < -1.2) continue;

      // 褶皱：下缘在某处越陡，说明帘幕在那里折向视线，看到的「厚度」更大 → 更亮。
      // 只在下缘附近有意义，光尾远处不算。褶皱足够亮，一条带才会断成一串明亮的「帘角」而不是平直的一条。
      float fold = 0.0;
      if (p > -0.8 && p < 2.5) {
        float h2 = envAuroraBase(envRot(c, 0.035), fi, t, base, amp);
        fold = min(abs(h2 - h) / (amp * 0.14), 1.5);
      }

      // 竖直条纹：三个尺度叠加，细尺度权重更大 → 多而细的垂丝。
      // 整层沿方位角缓慢横移（相邻层方向相反，层间有相对运动），同时在原地慢慢生灭；
      // p 的那一项让条纹随高度略微倾斜，避免呆板。
      float ang = (fi - 1.5) * 0.010 * t + (0.012 + 0.006 * fi) * max(p, 0.0);
      // 光丝的边缘顺着高度慢慢摆一点：否则每条光丝都是一条笔直的竖线，放大看像折痕。
      // 摆动量取「水平方向」的噪声（沿整圈连续），与极光下缘用同一套无缝采样。
      float sway = (envNoise(vec2(dot(c, vec2(7.0, 5.0)), p * 0.9 + fi * 5.0 + t * 0.03)) - 0.5)
        * 0.014 * clamp(p + 0.6, 0.0, 2.0);
      vec2 rc = envRot(c, ang + sway);
      vec2 q = rc * (21.0 + 5.0 * fi) + fi * 23.0;
      float r1 = envNoise(q + vec2(t * 0.050, -t * 0.030));
      float r2 = envNoise(q * 2.3 + vec2(-t * 0.040, t * 0.060) + 11.0);
      float r3 = envNoise(q * 4.9 + vec2(-t * 0.030, t * 0.050) + 29.0);
      // 亮丝：smoothstep 把中位值压成暗缝，只剩下清楚的竖丝
      float ray = envRayMask(r1 * 0.40 + r2 * 0.32 + r3 * 0.28);
      // 帘幕本体：只看粗尺度的两个倍频（没有细缝），作为亮丝的下限。
      // 亮丝团里的缝如果全黑，一条 4px 宽、笔直的缝在画面上就是一道划痕（管线的景深只暗不亮，不会把它填掉）；
      // 而粗尺度本来就暗的区域里，稀疏的光丝仍然清楚。不多花一次噪声采样。
      float glow = smoothstep(0.30, 0.75, (r1 * 0.40 + r2 * 0.32) * (1.0 / 0.72));
      ray = max(ray, glow * 0.4);

      // 沿方位角的明暗包络：宽包络决定「哪一段帘幕亮」，中等尺度再拆成几束
      float broad = envFbm2(c * 1.7 + fi * 11.0 + vec2(t * 0.004, -t * 0.003));
      float bundle = envNoise(rc * 6.5 + fi * 5.0 + vec2(-t * 0.010, t * 0.008));
      float env = smoothstep(0.22, 0.78, broad * 0.62 + bundle * 0.38);
      env = (0.12 + 0.88 * env) * (0.55 + 0.45 * hero);

      // 竖直剖面：下缘以下很锐利地熄灭；以上拖出光尾，强条纹拖得更长
      float below = exp(-p * p * 30.0);
      float above = exp(-p * 1.7 / (0.45 + 1.15 * ray));
      float profile = p < 0.0 ? below : above;
      // 下缘的亮边：极光照片里最亮、最清楚的一条线
      float rim = exp(-p * p * 220.0);
      // 光尾上部是蓝紫色，亮度感低，这里补回去，否则顶端看起来是黑的
      float lift = 1.0 + 1.3 * smoothstep(0.3, 1.2, p);
      float k = gain * env * ENV_PEAK[i]
        * (profile * (0.04 + 0.46 * ray) * (1.0 + 0.9 * fold) * lift + rim * (0.10 + 0.38 * ray));

      // 颜色随高度：下缘青绿 → 中部青蓝 → 上部蓝紫；高层的配色整体更靠蓝
      float cp = p + fi * 0.08;
      vec3 col = mix(uGreen, uTeal, r2);
      col = mix(col, uCyan, smoothstep(0.0, 0.45, cp));
      col = mix(col, uBlue, smoothstep(0.40, 1.1, cp));
      col = mix(col, uViolet, smoothstep(1.0, 2.2, cp));
      sum += col * k;
    }
    return sum;
  }

  vec3 envMilkyWay(vec3 d) {
    float dist = dot(d, uMwNormal);            // 到大圆的角距离（弧度）
    float band = exp(-dist * dist * 700.0);    // 半宽约 2.2°
    if (band < 0.01) return vec3(0.0);
    vec2 q = vec2(dot(d, uMwT0), dot(d, uMwT1));
    float along = dot(d, uMwT0);
    float bulge = exp(-pow((along - 0.9) / 0.25, 2.0));             // 靠近升交点的那段更亮更宽
    float clouds = envFbm4(q * 12.0 + 3.0);
    float dust = smoothstep(0.42, 0.70, envFbm3(q * 26.0 + 31.0));
    float lane = exp(-dist * dist * 2200.0) * dust;                 // 中缝的尘埃带
    float k = band * (0.25 + clouds * clouds) * (0.55 + 0.45 * bulge) * (1.0 - 0.85 * lane);
    return mix(uSilver, uWarm, 0.25 + 0.5 * bulge) * k * 0.05;
  }

  void main() {
    vec3 d = normalize(vDir);
    float e = d.y;
    float t = uTime;

    // 1) 垂直渐变：地平线的深蓝按指数向天顶的近黑收敛
    vec3 color = mix(uZenith, uHorizon, exp(-max(e, 0.0) / 0.16));
    // 地平线以下：地面圆盘之外可能露出穹顶，向雾色收敛，避免出现一条亮缝
    color = mix(color, uFog, smoothstep(0.0, -0.09, e));

    if (e > -0.03) {
      vec2 c = d.xz * inversesqrt(max(dot(d.xz, d.xz), 1e-5));
      // 树的后方（-Z）最强，前方收敛到约 0.4
      float gain = mix(0.4, 1.0, smoothstep(0.4, -0.4, d.z));

      // 2) 地平线辉光：很淡的青绿色一圈
      float glow = exp(-pow((e - 0.05) / 0.04, 2.0));
      float glowAz = 0.7 + 0.3 * envNoise(c * 4.0 + 7.0);
      color += mix(uTeal, uGreen, 0.45) * glow * glowAz * (0.012 + 0.022 * gain);

      // 3) 极光帘幕（爆发时整体上浮）
      color += envAurora(c, e, t, gain) * (1.0 + uPulse);

      // 4) 银河
      color += envMilkyWay(d);
    }

    gl_FragColor = vec4(color, 1.0);
  }
`;

/**
 * 天空穹顶模块。挂在场景的最底层：不透明队列里最先渲染、不写深度。
 */
export class AuroraSky implements SceneModule {
  readonly object3D: Mesh;

  private readonly geometry: SphereGeometry;
  private readonly material: ShaderMaterial;
  private pulseLevel = 0;

  constructor(quality: QualityPreset) {
    this.geometry = new SphereGeometry(RADIUS, 64, 40);
    this.material = new ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uPulse: { value: 0 },
        uLayers: { value: quality.auroraLayers },
        uBaseH: { value: new Array<number>(MAX_LAYERS).fill(0.1) },
        uAmp: { value: new Array<number>(MAX_LAYERS).fill(0.03) },
        uScale: { value: new Array<number>(MAX_LAYERS).fill(0.1) },
        uZenith: { value: new Color(PALETTE.spaceZenith) },
        uHorizon: { value: new Color(PALETTE.spaceHorizon).lerp(new Color(PALETTE.auroraTeal), 0.06) },
        uFog: { value: new Color(PALETTE.spaceHorizon).lerp(new Color(PALETTE.spaceZenith), 0.25) },
        uGreen: { value: new Color(PALETTE.auroraGreen) },
        uTeal: { value: new Color(PALETTE.auroraTeal) },
        uCyan: { value: new Color(PALETTE.auroraCyan) },
        uBlue: { value: new Color(PALETTE.auroraBlue) },
        uViolet: { value: new Color(PALETTE.auroraViolet) },
        uSilver: { value: new Color(PALETTE.silverWhite) },
        uWarm: { value: new Color(PALETTE.starWarm) },
        uMwT0: { value: MILKY_WAY_FRAME.t0 },
        uMwT1: { value: MILKY_WAY_FRAME.t1 },
        uMwNormal: { value: MILKY_WAY_FRAME.normal },
        uBack: { value: new Vector3(0, 0, -1) },
      },
      vertexShader: VERTEX_SHADER,
      fragmentShader: FRAGMENT_SHADER,
      side: BackSide,
      depthWrite: false,
    });
    this.object3D = new Mesh(this.geometry, this.material);
    this.object3D.renderOrder = -1000;
    this.object3D.frustumCulled = false;
    this.object3D.matrixAutoUpdate = false;
    this.setQuality(quality);
  }

  update(dt: number, elapsed: number): void {
    const u = this.material.uniforms;
    u.uTime.value = elapsed;
    if (this.pulseLevel > 0.0004) {
      this.pulseLevel = damp(this.pulseLevel, 0, 3.2, dt);
    } else {
      this.pulseLevel = 0;
    }
    u.uPulse.value = this.pulseLevel;
  }

  /** 爆发时极光整体亮度短暂上浮约 30%，随后按帧率无关的指数回落 */
  pulse(strength: number): void {
    this.pulseLevel = Math.max(this.pulseLevel, 0.3 * clamp01(strength));
  }

  setQuality(quality: QualityPreset): void {
    const u = this.material.uniforms;
    u.uLayers.value = quality.auroraLayers;
    const profiles = auroraLayerProfiles(quality.auroraLayers);
    // 只改数组内容、不换引用：uniform 的上传路径不需要重建
    for (let i = 0; i < MAX_LAYERS; i++) {
      (u.uBaseH.value as number[])[i] = profiles[i].base;
      (u.uAmp.value as number[])[i] = profiles[i].amp;
      (u.uScale.value as number[])[i] = profiles[i].scale;
    }
  }

  dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
  }
}
