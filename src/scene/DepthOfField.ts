import {
  HalfFloatType,
  LinearFilter,
  ShaderMaterial,
  Texture,
  Vector2,
  WebGLRenderer,
  WebGLRenderTarget,
} from 'three';
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';

const BLUR_VERTEX = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

/** 可分离的 9 点高斯模糊（用线性采样优化成 5 次取数） */
const BLUR_FRAGMENT = /* glsl */ `
  uniform sampler2D tMap;
  uniform vec2 uTexel;
  uniform vec2 uDirection;
  varying vec2 vUv;

  void main() {
    vec2 step = uTexel * uDirection;
    vec3 c = texture2D(tMap, vUv).rgb * 0.2270270270;
    c += texture2D(tMap, vUv + step * 1.3846153846).rgb * 0.3162162162;
    c += texture2D(tMap, vUv - step * 1.3846153846).rgb * 0.3162162162;
    c += texture2D(tMap, vUv + step * 3.2307692308).rgb * 0.0702702703;
    c += texture2D(tMap, vUv - step * 3.2307692308).rgb * 0.0702702703;
    gl_FragColor = vec4(c, 1.0);
  }
`;

const COMPOSITE_FRAGMENT = /* glsl */ `
  uniform sampler2D tColor;
  uniform sampler2D tBlurA;
  uniform sampler2D tBlurB;
  uniform sampler2D tDepth;
  uniform sampler2D tMask;
  uniform float uNear;
  uniform float uFar;
  uniform float uFocus;
  uniform float uAperture;
  uniform float uMaxFar;
  uniform float uEnabled;
  uniform float uVignette;
  uniform float uTime;
  varying vec2 vUv;

  float viewDistance(vec2 uv) {
    float d = texture2D(tDepth, uv).x;
    // 透视投影的深度可逆化，得到沿视轴的正距离
    return (uNear * uFar) / (uFar - d * (uFar - uNear));
  }

  float hash(vec2 p) {
    return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453);
  }

  void main() {
    vec3 sharp = texture2D(tColor, vUv).rgb;
    vec3 color = sharp;

    // 照片卡片涂在掩码里（SceneManager 单独渲染卡片层生成）：这些像素永远保持锐利。
    // 卡片绕到树后面时视轴距离超过焦平面，会被下面的远景柔化糊掉——观感像「画面发虚」，
    // 但卡片上的内容恰恰是用户要看的东西，不该被景深吞掉。
    float keepSharp = texture2D(tMask, vUv).r;

    if (uEnabled > 0.5 && keepSharp < 0.5) {
      float z = viewDistance(vUv);
      float lum = max(max(sharp.r, sharp.g), sharp.b);
      float behind = (z - uFocus) / (uFocus * uAperture);
      // 近景虚化只留给明显比焦点近的物体（凑到镜头前的雪花等）；
      // 环绕到相机一侧的照片、被抓起抬向相机的照片都仍在清晰范围内。
      float front = (uFocus * 0.62 - z) / (uFocus * 0.25);

      vec3 a = texture2D(tBlurA, vUv).rgb;
      vec3 b = texture2D(tBlurB, vUv).rgb;

      if (behind > 0.0) {
        // 不写深度的加色粒子 / 星空 / 极光读到的都是远平面清除值：一律保持锐利。
        // 否则 1~2px 的细尘会被 σ≈3.6px 的高斯摊掉大半亮度，整棵树发灰。
        // 远景柔化只留给真正写深度的物体（山脉、天空球）。
        float k = z > 0.9 * uFar ? 0.0 : smoothstep(0.0, 0.35, clamp(behind, 0.0, uMaxFar));
        // 加色粒子之间的暗隙也可能读到山脉的深度，直接模糊会把亮星点的光晕抹进暗隙——
        // 所以限制模糊结果不能比原像素更亮。
        color = min(mix(sharp, a, k), sharp + vec3(0.03));
      } else if (lum < 0.9) {
        // 近景：真正的焦外虚化（凑近的雪花、照片），越近越糊
        float coc = clamp(front, 0.0, 1.0);
        color = mix(sharp, a, smoothstep(0.0, 0.4, coc));
        color = mix(color, b, smoothstep(0.3, 1.0, coc));
      }
    }

    // 电影感暗角 + 极轻微颗粒
    vec2 q = vUv - 0.5;
    float vig = 1.0 - uVignette * smoothstep(0.25, 0.95, dot(q, q) * 2.2);
    color *= vig;
    color += (hash(vUv * 1024.0 + uTime) - 0.5) * 0.012;

    gl_FragColor = vec4(max(color, 0.0), 1.0);
  }
`;

/**
 * 轻量景深：直接复用场景渲染时附带的深度纹理（无需额外的深度 pass），
 * 用两级降采样的可分离高斯（1/2 与 1/4 分辨率）按弥散圆混合。
 * 前景（离焦平面更近）模糊得更厉害，远景只轻微柔化，形成空间层次。
 */
export class DepthOfField {
  readonly material: ShaderMaterial;
  /** 是否启用景深模糊（关闭时仍然做暗角与颗粒） */
  enabled = true;
  aperture = 0.9;
  maxFar = 0.42;
  vignette = 0.42;

  private readonly blurMaterial: ShaderMaterial;
  private readonly quad: FullScreenQuad;
  private readonly halfA: WebGLRenderTarget;
  private readonly halfB: WebGLRenderTarget;
  private readonly quarterA: WebGLRenderTarget;
  private readonly quarterB: WebGLRenderTarget;
  private width = 1;
  private height = 1;

  constructor() {
    const options = { type: HalfFloatType, depthBuffer: false, stencilBuffer: false, minFilter: LinearFilter, magFilter: LinearFilter } as const;
    this.halfA = new WebGLRenderTarget(1, 1, options);
    this.halfB = new WebGLRenderTarget(1, 1, options);
    this.quarterA = new WebGLRenderTarget(1, 1, options);
    this.quarterB = new WebGLRenderTarget(1, 1, options);

    this.blurMaterial = new ShaderMaterial({
      uniforms: { tMap: { value: null as Texture | null }, uTexel: { value: new Vector2() }, uDirection: { value: new Vector2() } },
      vertexShader: BLUR_VERTEX,
      fragmentShader: BLUR_FRAGMENT,
      depthTest: false,
      depthWrite: false,
    });
    this.material = new ShaderMaterial({
      uniforms: {
        tColor: { value: null as Texture | null },
        tBlurA: { value: null as Texture | null },
        tBlurB: { value: null as Texture | null },
        tDepth: { value: null as Texture | null },
        tMask: { value: null as Texture | null },
        uNear: { value: 0.1 },
        uFar: { value: 1000 },
        uFocus: { value: 15 },
        uAperture: { value: this.aperture },
        uMaxFar: { value: this.maxFar },
        uEnabled: { value: 1 },
        uVignette: { value: this.vignette },
        uTime: { value: 0 },
      },
      vertexShader: BLUR_VERTEX,
      fragmentShader: COMPOSITE_FRAGMENT,
      depthTest: false,
      depthWrite: false,
    });
    this.quad = new FullScreenQuad(this.blurMaterial);
  }

  setSize(width: number, height: number): void {
    this.width = Math.max(1, width);
    this.height = Math.max(1, height);
    const hw = Math.max(1, Math.floor(this.width / 2));
    const hh = Math.max(1, Math.floor(this.height / 2));
    const qw = Math.max(1, Math.floor(this.width / 4));
    const qh = Math.max(1, Math.floor(this.height / 4));
    this.halfA.setSize(hw, hh);
    this.halfB.setSize(hw, hh);
    this.quarterA.setSize(qw, qh);
    this.quarterB.setSize(qw, qh);
  }

  setFocus(distance: number): void {
    this.material.uniforms.uFocus.value = Math.max(0.01, distance);
  }

  private blur(
    renderer: WebGLRenderer,
    source: Texture,
    target: WebGLRenderTarget,
    sourceSize: Vector2,
    directionX: number,
    directionY: number,
    spread: number,
  ): void {
    const u = this.blurMaterial.uniforms;
    u.tMap.value = source;
    u.uTexel.value.set(1 / sourceSize.x, 1 / sourceSize.y);
    u.uDirection.value.set(directionX * spread, directionY * spread);
    // 四边形在合成步骤会换成合成材质，这里每次都要换回模糊材质，否则会带着旧的纹理绑定写入目标
    this.quad.material = this.blurMaterial;
    renderer.setRenderTarget(target);
    this.quad.render(renderer);
  }

  /**
   * 合成到 output。`mask` 是「保持锐利」掩码（SceneManager 单独渲染照片卡片层生成，
   * 卡片像素为白、其余为黑）：掩码内不做模糊，暗角与颗粒照常。
   * 景深关闭时掩码不会被读（shader 由 uEnabled 短路），传什么都可以。
   */
  render(renderer: WebGLRenderer, color: Texture, depth: Texture, mask: Texture, output: WebGLRenderTarget): void {
    const halfSize = new Vector2(this.halfA.width, this.halfA.height);
    const quarterSize = new Vector2(this.quarterA.width, this.quarterA.height);
    const fullSize = new Vector2(this.width, this.height);

    // 半分辨率：小半径模糊
    this.blur(renderer, color, this.halfA, fullSize, 0, 0, 0);
    this.blur(renderer, this.halfA.texture, this.halfB, halfSize, 1, 0, 1.1);
    this.blur(renderer, this.halfB.texture, this.halfA, halfSize, 0, 1, 1.1);
    // 四分之一分辨率：大半径模糊
    this.blur(renderer, this.halfA.texture, this.quarterA, halfSize, 0, 0, 0);
    this.blur(renderer, this.quarterA.texture, this.quarterB, quarterSize, 1, 0, 2.2);
    this.blur(renderer, this.quarterB.texture, this.quarterA, quarterSize, 0, 1, 2.2);

    const u = this.material.uniforms;
    u.tColor.value = color;
    u.tBlurA.value = this.halfA.texture;
    u.tBlurB.value = this.quarterA.texture;
    u.tDepth.value = depth;
    u.tMask.value = mask;
    u.uEnabled.value = this.enabled ? 1 : 0;
    u.uAperture.value = this.aperture;
    u.uMaxFar.value = this.maxFar;
    u.uVignette.value = this.vignette;
    u.uTime.value = performance.now() % 1000;

    this.quad.material = this.material;
    renderer.setRenderTarget(output);
    this.quad.render(renderer);
  }

  dispose(): void {
    this.halfA.dispose();
    this.halfB.dispose();
    this.quarterA.dispose();
    this.quarterB.dispose();
    this.blurMaterial.dispose();
    this.material.dispose();
    this.quad.dispose();
  }
}
