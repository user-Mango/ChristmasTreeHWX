import { AdditiveBlending, BufferAttribute, BufferGeometry, DoubleSide, Group, Mesh, PlaneGeometry, ShaderMaterial, Vector3 } from 'three';
import { clamp01 } from '../core/math';
import type { QualityPreset, SceneModule } from '../core/types';
import type { BurstSource } from '../core/types';
import { BURST_GLSL } from './burstTimeline';
import { BILLBOARD_VERTEX } from './glsl';
import { TREE_CENTER, spiralPoint } from './treeShape';

const CORE_VERTEX = /* glsl */ `
  uniform float uSize;
  varying vec2 vUv;
  ${BILLBOARD_VERTEX}
  void main() {
    vUv = uv;
    vec4 center = modelViewMatrix * vec4(0.0, 0.0, 0.0, 1.0);
    gl_Position = billboard(center, uv - 0.5, uSize);
  }
`;

const CORE_FRAGMENT = /* glsl */ `
  uniform float uTime;
  uniform float uBurstTime;
  uniform float uGenesis;
  uniform float uStrength;
  varying vec2 vUv;
  ${BURST_GLSL}

  void main() {
    vec2 q = (vUv - 0.5) * 2.0;
    float r = length(q);
    float a = atan(q.y, q.x);
    vec3 c = vec3(0.0);
    float alpha = 0.0;

    // ---- 爆发：聚能球膨胀变亮 + 向内收缩的涡环 + 起爆闪光 ----
    if (uBurstTime >= 0.0) {
      float charge = burstCharge(uBurstTime);
      float radius = 0.1 + 0.42 * charge;
      float glow = exp(-pow(r / max(radius, 0.02), 2.0) * 2.2) * (0.5 + 3.2 * charge * charge);
      // 涡环：半径随聚能收缩，带六个旋转的亮瓣
      float ringR = 0.62 - 0.5 * charge;
      float lobes = 0.55 + 0.45 * sin(a * 6.0 - uTime * 9.0);
      float ring = exp(-pow((r - ringR) / 0.035, 2.0)) * lobes * charge * uStrength;
      c += vec3(0.62, 0.86, 1.0) * glow + vec3(0.45, 0.95, 1.0) * ring * 1.6;
      alpha += glow * 0.8 + ring * 0.9;
      // 起爆闪光
      float flash = burstFlash(uBurstTime);
      c += vec3(1.0, 0.97, 0.9) * flash * (exp(-r * 2.4) * 3.4 + exp(-r * 9.0) * 4.0);
      alpha += flash * (exp(-r * 2.4) + exp(-r * 9.0));
    }

    // ---- 片头：场景中心先出现一颗高亮星 ----
    if (uGenesis > 0.0 && uGenesis < 1.0) {
      float grow = smoothstep(0.0, 0.55, uGenesis);
      float fade = 1.0 - smoothstep(0.8, 1.0, uGenesis);
      float k = grow * fade;
      float core = exp(-r * 17.0);
      vec2 qd = vec2(q.x + q.y, q.y - q.x) * 0.7071;
      float rays = pow(max(0.0, 1.0 - abs(q.x) * 1.2), 5.0) + pow(max(0.0, 1.0 - abs(q.y) * 1.2), 5.0)
                 + 0.5 * (pow(max(0.0, 1.0 - abs(qd.x) * 2.4), 5.0) + pow(max(0.0, 1.0 - abs(qd.y) * 2.4), 5.0));
      rays *= 1.0 - smoothstep(0.1, 1.0, r);
      float twinkle = 0.8 + 0.2 * sin(uTime * 7.0);
      c += (vec3(0.85, 0.95, 1.0) * core * 2.0 + vec3(0.75, 0.9, 1.0) * rays * 0.95 * twinkle) * k;
      alpha += (core * 0.9 + rays * 0.75) * k;
    }

    gl_FragColor = vec4(c, min(alpha, 1.5));
  }
`;

const BEAM_VERTEX = /* glsl */ `
  attribute float aS;
  attribute float aW;
  uniform vec3 uStart;
  uniform vec3 uEnd;
  uniform float uWidth;
  varying float vS;
  varying float vW;
  void main() {
    vS = aS;
    vW = aW;
    vec3 s = (modelViewMatrix * vec4(uStart, 1.0)).xyz;
    vec3 e = (modelViewMatrix * vec4(uEnd, 1.0)).xyz;
    // 在视空间里让光束始终以正面朝向相机
    vec3 side = normalize(cross(vec3(0.0, 0.0, 1.0), e - s));
    vec3 p = mix(s, e, aS) + side * aW * uWidth;
    gl_Position = projectionMatrix * vec4(p, 1.0);
  }
`;

const BEAM_FRAGMENT = /* glsl */ `
  uniform float uHead;
  varying float vS;
  varying float vW;
  void main() {
    if (uHead <= 0.0 || vS > uHead) discard;
    // 头部最亮，拖出一条渐隐的尾迹
    float tail = smoothstep(uHead, uHead - 0.4, vS);
    float head = exp(-(uHead - vS) * 40.0);
    float across = 1.0 - abs(vW);
    vec3 c = vec3(0.6, 0.92, 1.0) * (tail * 0.9 + head * 2.6) * across;
    gl_FragColor = vec4(c, across * (tail + head));
  }
`;

/**
 * 树心的能量核心（位于 `TREE_CENTER`）。
 * - 片头 `setGenesis(0 → 1)`：一颗高亮星出现、增亮到顶、坍缩，同时一道发光轨迹射向树底；
 * - 爆发：聚能阶段膨胀变亮并出现收缩的涡环，起爆瞬间闪光，随后熄灭。
 */
export class EnergyCore implements SceneModule, BurstSource {
  readonly object3D = new Group();

  private readonly core: Mesh<PlaneGeometry, ShaderMaterial>;
  private readonly beam: Mesh<BufferGeometry, ShaderMaterial>;
  private readonly uniforms;
  private readonly beamUniforms;
  private time = -1;
  private strength = 1;
  private genesis = 0;

  constructor(_quality: QualityPreset) {
    this.object3D.position.copy(TREE_CENTER);
    this.uniforms = { uTime: { value: 0 }, uSize: { value: 5 }, uBurstTime: { value: -1 }, uGenesis: { value: 0 }, uStrength: { value: 1 } };
    const coreMaterial = new ShaderMaterial({
      uniforms: this.uniforms,
      vertexShader: CORE_VERTEX,
      fragmentShader: CORE_FRAGMENT,
      transparent: true,
      depthWrite: false,
      depthTest: false,
      side: DoubleSide,
      blending: AdditiveBlending,
    });
    this.core = new Mesh(new PlaneGeometry(1, 1), coreMaterial);
    this.core.frustumCulled = false;
    this.core.renderOrder = 14;

    // 光束：24 段的窄条带，从树心指向第一条光带的起点（树底）
    const segments = 24;
    const s = new Float32Array((segments + 1) * 2);
    const w = new Float32Array((segments + 1) * 2);
    const position = new Float32Array((segments + 1) * 2 * 3);
    const indices: number[] = [];
    for (let i = 0; i <= segments; i++) {
      s[i * 2] = s[i * 2 + 1] = i / segments;
      w[i * 2] = -1;
      w[i * 2 + 1] = 1;
      if (i < segments) {
        const a = i * 2;
        indices.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
      }
    }
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new BufferAttribute(position, 3));
    geometry.setAttribute('aS', new BufferAttribute(s, 1));
    geometry.setAttribute('aW', new BufferAttribute(w, 1));
    geometry.setIndex(indices);
    this.beamUniforms = {
      uStart: { value: new Vector3(0, 0, 0) },
      uEnd: { value: spiralPoint(0, 0).sub(TREE_CENTER) },
      uWidth: { value: 0.05 },
      uHead: { value: 0 },
    };
    const beamMaterial = new ShaderMaterial({
      uniforms: this.beamUniforms,
      vertexShader: BEAM_VERTEX,
      fragmentShader: BEAM_FRAGMENT,
      transparent: true,
      depthWrite: false,
      side: DoubleSide,
      blending: AdditiveBlending,
    });
    this.beam = new Mesh(geometry, beamMaterial);
    this.beam.frustumCulled = false;
    this.beam.renderOrder = 14;

    this.object3D.add(this.core, this.beam);
    this.object3D.visible = false;
  }

  get burstTime(): number {
    return this.time;
  }

  burst(_direction: Vector3, strength = 1): void {
    this.time = 0;
    this.strength = strength;
  }

  setGenesis(value: number): void {
    this.genesis = clamp01(value);
  }

  update(dt: number, elapsed: number): void {
    if (this.time >= 0) {
      this.time += dt;
      if (this.time >= 1.4) this.time = -1;
    }
    this.uniforms.uTime.value = elapsed;
    this.uniforms.uBurstTime.value = this.time;
    this.uniforms.uStrength.value = this.strength;
    // 起爆后核心球快速放大并熄灭；片头中心星则保持较小的尺寸，看起来是一颗星而不是一团雾
    const flashScale = 1 + 0.65 * (1 - Math.exp(-Math.max(0, this.time - 0.55) * 3));
    this.uniforms.uSize.value = (this.time >= 0 ? 3.4 : 2.4) * flashScale;

    const g = this.genesis;
    this.uniforms.uGenesis.value = g;
    // 0.8 → 1：星光坍缩的同时，光束从树心射向树底
    this.beamUniforms.uHead.value = clamp01((g - 0.8) / 0.2);
    this.beam.visible = g > 0.8 && g < 1;
    this.core.visible = this.time >= 0 || (g > 0 && g < 1);
    this.object3D.visible = this.core.visible || this.beam.visible;
  }

  dispose(): void {
    this.core.geometry.dispose();
    this.core.material.dispose();
    this.beam.geometry.dispose();
    this.beam.material.dispose();
  }
}
