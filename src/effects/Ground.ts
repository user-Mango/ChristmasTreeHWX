import { CircleGeometry, Color, Mesh, ShaderMaterial, Vector3 } from 'three';
import { clamp01, damp } from '../core/math';
import { PALETTE } from '../core/palette';
import type { QualityPreset, SceneModule } from '../core/types';
import { AURORA_BASE_GLSL, ENV_NOISE_GLSL, auroraLayerProfiles } from './AuroraSky';

/**
 * 雪原 / 冰面地面：半径 160 的圆盘，y = 0。
 *
 * 着色器按世界坐标逐片元计算，不依赖灯光：
 *   - 深蓝底色 + 低频雪丘带来的柔和坡向明暗（极光挂在后方，朝它倾斜的坡更亮）；
 *   - 树下一片光滑的冰面，向外被噪声打碎地过渡成雪原；
 *   - 掠射角下对天空的微弱镜面反射（渐变 + 地平线辉光 + 最低一层极光的模糊像），
 *     所以远处的冰面会透出一点青绿色；
 *   - 树下冰蓝色光池（随 pulse 闪动）、稀疏的雪面微闪、远处渐隐到地平线雾色。
 *
 * 树本身的倒影由粒子树模块用镜像点云（加色、depthTest: true、不写深度）实现，要透过地面显示。
 * 所以地面是一张「看起来不透明、但不写深度」的面：透明队列里排在最前（renderOrder = -20），
 * 先用 alpha = 1 把地平线以下铺满，之后倒影、光轨、雪花再依次叠加在它上面。
 * 它仍然开启深度测试：被山体挡住的部分不会画出来。
 */

const RADIUS = 160;
/** 光池的半径 */
const POOL_RADIUS = 6.5;
/** 透明队列里排在一切加色粒子之前；星空排在更前（见 StarField） */
const RENDER_ORDER = -20;

const VERTEX_SHADER = /* glsl */ `
  varying vec3 vWorld;
  void main() {
    vWorld = (modelMatrix * vec4(position, 1.0)).xyz;
    gl_Position = projectionMatrix * viewMatrix * vec4(vWorld, 1.0);
  }
`;

const FRAGMENT_SHADER = /* glsl */ `
  uniform float uTime;
  uniform float uPulse;
  uniform vec3 uSnow;
  uniform vec3 uIce;
  uniform vec3 uTeal;
  uniform vec3 uGreen;
  uniform vec3 uHorizon;
  uniform vec3 uZenith;
  uniform vec3 uFog;
  // 最低一层极光的 (基准高度, 波幅, 尺度高度)：与天空保持一致，倒影才对得上
  uniform vec3 uAuroraLayer0;
  varying vec3 vWorld;

  ${ENV_NOISE_GLSL}
  ${AURORA_BASE_GLSL}

  // 地平线附近的天空色，只供地面反射采样：渐变 + 辉光 + 最低一层极光的模糊像。
  // 粗糙的冰面会把像摊开，所以极光只取大尺度的下缘、剖面放宽两倍多，不画细条纹。
  vec3 envSkyReflection(vec3 dir, float t) {
    float e = max(dir.y, 0.0);
    vec3 c = mix(uZenith, uHorizon, exp(-e / 0.16));
    vec2 h = dir.xz * inversesqrt(max(dot(dir.xz, dir.xz), 1e-5));
    float gain = mix(0.4, 1.0, smoothstep(0.4, -0.4, dir.z));
    c += mix(uTeal, uGreen, 0.45) * exp(-pow((dir.y - 0.05) / 0.05, 2.0)) * (0.010 + 0.016 * gain);
    float base = envAuroraBase(h, 0.0, t, uAuroraLayer0.x, uAuroraLayer0.y);
    float p = (dir.y - base) / (uAuroraLayer0.z * 2.4);
    float body = p < 0.0 ? exp(-p * p * 26.0) : exp(-p * 1.6);
    c += mix(uGreen, uTeal, 0.5) * body * 0.14 * gain;
    return c;
  }

  void main() {
    vec2 xz = vWorld.xz;
    float r = length(xz);
    vec3 V = normalize(cameraPosition - vWorld);
    float grazing = 1.0 - clamp(V.y, 0.0, 1.0);

    // ---- 雪丘的柔和明暗：对一张低频高度场做有限差分求坡度 ----
    float d0 = envFbm3(xz * 0.075);
    float dX = envFbm3(xz * 0.075 + vec2(0.09, 0.0));
    float dZ = envFbm3(xz * 0.075 + vec2(0.0, 0.09));
    vec2 slope = vec2(dX - d0, dZ - d0) * 9.0;
    vec3 L = normalize(vec3(-0.15, 0.55, -0.82));
    float ndl = clamp(dot(normalize(vec3(-slope.x, 1.0, -slope.y)), L), 0.0, 1.0);
    float shading = 0.45 + 1.1 * ndl;
    float grain = envNoise(xz * 2.3);
    float broad = envFbm2(xz * 0.02 + 9.0);
    // 风吹出来的雪堆：中等尺度的明暗斑，俯视时地面不至于是一张平涂的色块
    float drifts = envFbm3(xz * 0.5 + 23.0);

    // ---- 冰面：树下一片光滑的冰，向外被噪声打碎地过渡成雪原 ----
    float iceMask = max(smoothstep(14.0, 6.0, r), smoothstep(0.6, 0.76, envFbm3(xz * 0.045 + 41.0)) * 0.7);

    // 雪原是深蓝底色带柔和的坡向明暗与细颗粒；冰面的漫反射压得很低，亮度让给镜面——
    // 这样树的倒影（由粒子树模块以镜像点云画出）落在近黑的冰上才够醒目
    vec3 color = uSnow * (0.85 + 0.3 * broad) * (0.88 + 0.24 * drifts) * shading * (0.84 + 0.32 * grain);
    color *= 1.0 - 0.72 * iceMask;

    // ---- 天空与极光的微弱倒影：只有掠射角才明显 ----
    vec3 R = vec3(-V.x, V.y, -V.z);
    float g2 = grazing * grazing;
    float fresnel = 0.03 + 0.97 * g2 * g2 * grazing;
    color += envSkyReflection(R, uTime) * fresnel * mix(0.08, 0.36, iceMask);

    // ---- 树下光池：淡暖金光晕（与地面金色环带同色系），峰值远低于 Bloom 阈值 ----
    float pool = exp(-pow(r / ${POOL_RADIUS.toFixed(1)}, 2.2));
    float breathe = 0.9 + 0.1 * envNoise(xz * 0.35 + vec2(uTime * 0.03, -uTime * 0.02));
    color += (uIce * 0.1 + vec3(1.0, 0.72, 0.38) * 0.05 * pool) * pool * breathe * (1.0 + 1.6 * uPulse);

    // ---- 雪面微闪：每个格子掷一次骰子，约 6% 的格子会闪，其余永远不闪 ----
    // 亮点做成约 3px 的高斯（而不是亚像素的尖点）：管线的景深会把远景柔化约 3.7px，
    // 自带柔化的光点柔化前后形状一致，不会在周围留下一圈圆形折痕。
    // 峰值封顶在 0.38（线性亮度）：远低于 Bloom 阈值 0.80，微闪只是雪面的细节，不该抢戏。
    // 树下 3 以内不闪（留给树的倒影）；远处格子不足一个像素时淡出，免得变成闪烁的噪点。
    // 掠射角下地面沿视线方向被透视压扁，亮点会被拉成横线：沿视线方向的距离按 sqrt(1/V.y) 补偿一半
    // （全部补偿会让亮点跨出格子、被格边切断），太平视时干脆不闪。
    vec2 sc = xz * 2.6;
    vec2 cell = floor(sc);
    float hs = envHash(cell);
    // 亮点放在格子中央一带，给拉长后的光斑留出边距
    vec2 spot = 0.35 + 0.3 * vec2(envHash(cell + 7.1), envHash(cell + 3.7));
    vec2 toCam = xz - cameraPosition.xz;
    toCam *= inversesqrt(max(dot(toCam, toCam), 1e-4));
    vec2 delta = fract(sc) - spot;
    vec2 bent = vec2(dot(delta, toCam) * inversesqrt(max(V.y, 0.05)), dot(delta, vec2(-toCam.y, toCam.x)));
    float d = length(bent);
    float flash = pow(max(sin(uTime * (1.2 + 2.6 * hs) + hs * 43.0), 0.0), 8.0);
    float sparkle = exp(-d * d * 36.0) * smoothstep(0.94, 0.995, hs) * flash * 0.38
      * smoothstep(3.0, 7.0, r)
      * smoothstep(0.3, 0.5, V.y)
      * (1.0 - smoothstep(20.0, 45.0, distance(cameraPosition.xz, xz)));
    color += vec3(0.8, 0.9, 1.0) * sparkle;

    // ---- 远处渐隐到地平线雾色 ----
    color = mix(color, uFog, smoothstep(60.0, 150.0, r));

    gl_FragColor = vec4(color, 1.0);
  }
`;

/**
 * 地面模块。不写深度、保留深度测试，renderOrder = -20：
 * 透明队列里最先绘制，镜像的倒影粒子与地轨才能按顺序叠加在地面上。
 * 山脉与地面之间仍靠深度缓冲互相遮挡。
 */
export class Ground implements SceneModule {
  /** 集成方挂载时应保持的渲染顺序语义（构造时已写到 object3D.renderOrder） */
  readonly renderOrder = RENDER_ORDER;

  readonly object3D: Mesh;

  private readonly geometry: CircleGeometry;
  private readonly material: ShaderMaterial;
  private pulseLevel = 0;

  constructor(quality: QualityPreset) {
    this.geometry = new CircleGeometry(RADIUS, 128);
    // 圆盘默认立在 XY 平面，转到地面并让正面朝上
    this.geometry.rotateX(-Math.PI / 2);
    this.material = new ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uPulse: { value: 0 },
        uSnow: { value: new Color(PALETTE.ground).multiplyScalar(2.0).lerp(new Color(PALETTE.iceBlue), 0.03) },
        uIce: { value: new Color(PALETTE.iceBlue) },
        uTeal: { value: new Color(PALETTE.auroraTeal) },
        uGreen: { value: new Color(PALETTE.auroraGreen) },
        uHorizon: { value: new Color(PALETTE.spaceHorizon).lerp(new Color(PALETTE.auroraTeal), 0.06) },
        uZenith: { value: new Color(PALETTE.spaceZenith) },
        uFog: { value: new Color(PALETTE.spaceHorizon).lerp(new Color(PALETTE.spaceZenith), 0.25) },
        uAuroraLayer0: { value: new Vector3(0.085, 0.029, 0.0955) },
      },
      vertexShader: VERTEX_SHADER,
      fragmentShader: FRAGMENT_SHADER,
      // 片元 alpha 恒为 1：看起来是不透明的实体面，但不写深度（倒影粒子要透过它显示）
      transparent: true,
      depthWrite: false,
      depthTest: true,
    });
    this.object3D = new Mesh(this.geometry, this.material);
    this.object3D.renderOrder = this.renderOrder;
    this.object3D.frustumCulled = false;
    this.setQuality(quality);
  }

  update(dt: number, elapsed: number): void {
    const u = this.material.uniforms;
    u.uTime.value = elapsed;
    if (this.pulseLevel > 0.0004) {
      this.pulseLevel = damp(this.pulseLevel, 0, 3.6, dt);
    } else {
      this.pulseLevel = 0;
    }
    u.uPulse.value = this.pulseLevel;
  }

  /** 爆发时树下的光池闪一下，随后按帧率无关的指数回落 */
  pulse(strength: number): void {
    this.pulseLevel = Math.max(this.pulseLevel, clamp01(strength));
  }

  setQuality(quality: QualityPreset): void {
    // 倒影要和天空对得上：跟随极光层数变化时最低一层的几何参数
    const first = auroraLayerProfiles(quality.auroraLayers)[0];
    (this.material.uniforms.uAuroraLayer0.value as Vector3).set(first.base, first.amp, first.scale);
  }

  dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
  }
}
