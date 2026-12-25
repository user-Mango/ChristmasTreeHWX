import {
  AdditiveBlending,
  BufferAttribute,
  BufferGeometry,
  Color,
  DoubleSide,
  Group,
  Mesh,
  PlaneGeometry,
  Points,
  ShaderMaterial,
  Vector3,
} from 'three';
import { clamp01, mulberry32, TAU } from '../core/math';
import { PALETTE } from '../core/palette';
import type { QualityPreset, SceneModule } from '../core/types';
import { getViewScale } from '../scene/ViewScale';
import type { BuildDriven, Dimmable } from './contracts';
import { BILLBOARD_VERTEX, TREE_GLSL } from './glsl';
import { SPIRAL_STRANDS, SPIRAL_TURNS, strandCometT, strandPhase, spiralPoint } from './treeShape';

const SEGMENTS = 480;
const STRAND_COLORS = [PALETTE.gold, PALETTE.iceBlue, PALETTE.ringTeal] as const;

const RIBBON_VERTEX = /* glsl */ `
  attribute float aT;
  attribute float aSide;
  varying float vT;
  varying float vSide;
  void main() {
    vT = aT;
    vSide = aSide;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const RIBBON_FRAGMENT = /* glsl */ `
  uniform float uProgress;
  uniform float uTime;
  uniform float uIntensity;
  uniform vec3 uColor;
  varying float vT;
  varying float vSide;

  void main() {
    // 彗星还没扫到的部分不显示
    float front = uProgress - vT;
    if (front < 0.0) discard;

    float edge = pow(1.0 - abs(vSide), 0.7);
    // 彗星头部白热，往尾部渐变
    float head = exp(-front * 26.0);
    float tail = 0.35 + 0.65 * exp(-front * 2.2);
    // 构建完成后：常驻光带，带内有两道向上流动的能量脉冲
    float done = smoothstep(0.94, 1.0, uProgress);
    float pulse = pow(0.5 + 0.5 * sin(vT * 18.85 - uTime * 2.4), 8.0);
    float base = mix(tail, uIntensity * (0.4 + 0.8 * pulse), done);
    float alpha = edge * base;

    vec3 c = mix(uColor, vec3(1.0, 0.98, 0.92), head * 0.8) * (0.9 + head * 3.2);
    gl_FragColor = vec4(c * alpha, alpha);
  }
`;

const COMET_VERTEX = /* glsl */ `
  uniform float uSize;
  varying vec2 vUv;
  ${BILLBOARD_VERTEX}
  void main() {
    vUv = uv;
    vec4 center = modelViewMatrix * vec4(0.0, 0.0, 0.0, 1.0);
    gl_Position = billboard(center, uv - 0.5, uSize);
  }
`;

const COMET_FRAGMENT = /* glsl */ `
  uniform float uAlpha;
  uniform float uTime;
  uniform vec3 uColor;
  varying vec2 vUv;
  void main() {
    vec2 q = (vUv - 0.5) * 2.0;
    float r = length(q);
    float core = exp(-r * 9.0);
    float glow = exp(-r * 3.2) * 0.4;
    vec2 qd = vec2(q.x + q.y, q.y - q.x) * 0.7071;
    float spikes = pow(max(0.0, 1.0 - abs(q.x) * 1.6), 5.0) + pow(max(0.0, 1.0 - abs(q.y) * 1.6), 5.0)
                 + 0.5 * (pow(max(0.0, 1.0 - abs(qd.x) * 3.0), 5.0) + pow(max(0.0, 1.0 - abs(qd.y) * 3.0), 5.0));
    spikes *= 1.0 - smoothstep(0.2, 1.0, r);
    float twinkle = 0.85 + 0.15 * sin(uTime * 18.0);
    vec3 c = mix(uColor, vec3(1.0), 0.7) * core * 1.7 + uColor * glow + vec3(1.0, 0.98, 0.92) * spikes * 0.75 * twinkle;
    gl_FragColor = vec4(c, (core + glow + spikes * 0.8) * uAlpha);
  }
`;

const FLOW_VERTEX = /* glsl */ `
  attribute float aStrand;
  attribute float aPhase;
  attribute vec3 aOffset;
  attribute float aSize;
  attribute vec4 aSeed;
  uniform float uTime;
  uniform float uBuild;
  uniform float uViewScale;
  uniform float uIntensity;
  varying vec3 vColor;
  varying float vAlpha;
  ${TREE_GLSL}

  void main() {
    // 每颗粒子沿自己那条光带向上流动，速度略有差异
    float speed = 0.028 + aSeed.x * 0.022;
    float t = fract(aPhase + uTime * speed);
    float prog = strandCometTG(aStrand, uBuild);
    vec3 p = spiralPointG(aStrand, t) + aOffset * (0.5 + 0.5 * sin(uTime * 2.0 + aSeed.y * 6.2831853));

    vec4 mv = modelViewMatrix * vec4(p, 1.0);
    float twinkle = 0.7 + 0.3 * sin(uTime * (3.0 + aSeed.z * 4.0) + aSeed.w * 6.2831853);
    gl_PointSize = clamp(aSize * twinkle * uViewScale / -mv.z, 1.0, 24.0);

    // 只在彗星已经扫过的区段可见；紧贴头部处更亮
    float visible = step(t, prog) * step(0.001, prog);
    float nearHead = exp(-max(prog - t, 0.0) * 30.0);
    vec3 tint = aStrand < 0.5 ? vec3(1.0, 0.74, 0.36) : (aStrand < 1.5 ? vec3(0.5, 0.8, 1.0) : vec3(0.28, 0.95, 0.8));
    vColor = mix(tint, vec3(1.0, 0.98, 0.92), nearHead) * (1.1 + nearHead * 2.4);
    // 整体亮度随光带一起退让：成型后只剩稀疏的流动微光
    vAlpha = visible * (0.75 + 0.25 * twinkle) * min(uIntensity, 1.0);
    gl_Position = projectionMatrix * mv;
  }
`;

const FLOW_FRAGMENT = /* glsl */ `
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    float d = length(gl_PointCoord - 0.5);
    if (d > 0.5) discard;
    float a = smoothstep(0.5, 0.05, d);
    gl_FragColor = vec4(vColor * a, a * vAlpha);
  }
`;

interface Strand {
  mesh: Mesh<BufferGeometry, ShaderMaterial>;
  comet: Mesh<PlaneGeometry, ShaderMaterial>;
}

/**
 * 螺旋光带：三条自底部向上盘旋的光带。
 * - 构建时每条光带由一颗明亮的「彗星」领头，边走边点亮身后的光带；
 * - 大量细小粒子沿光带向上流动，并且只出现在彗星已扫过的区段；
 * - 构建完成后光带常驻，内部有向上流动的能量脉冲。
 */
export class SpiralBuilder implements SceneModule, BuildDriven, Dimmable {
  readonly object3D = new Group();

  private readonly strands: Strand[] = [];
  private readonly flow: Points<BufferGeometry, ShaderMaterial>;
  private readonly flowUniforms;
  private readonly cometPosition = new Vector3();
  private buildValue = 1;
  private intensity = 1;
  private completeFired = true;
  private readonly listeners: Array<() => void> = [];

  constructor(quality: QualityPreset) {
    for (let k = 0; k < SPIRAL_STRANDS; k++) {
      const color = new Color(STRAND_COLORS[k]);
      const geometry = this.buildRibbon(k);
      const material = new ShaderMaterial({
        uniforms: { uProgress: { value: 1 }, uTime: { value: 0 }, uIntensity: { value: 1 }, uColor: { value: color } },
        vertexShader: RIBBON_VERTEX,
        fragmentShader: RIBBON_FRAGMENT,
        transparent: true,
        depthWrite: false,
        side: DoubleSide,
        blending: AdditiveBlending,
      });
      const mesh = new Mesh(geometry, material);
      mesh.frustumCulled = false;
      mesh.renderOrder = 8;

      const cometMaterial = new ShaderMaterial({
        uniforms: { uSize: { value: 0.5 }, uAlpha: { value: 0 }, uTime: { value: 0 }, uColor: { value: color.clone() } },
        vertexShader: COMET_VERTEX,
        fragmentShader: COMET_FRAGMENT,
        transparent: true,
        depthWrite: false,
        side: DoubleSide,
        blending: AdditiveBlending,
      });
      const comet = new Mesh(new PlaneGeometry(1, 1), cometMaterial);
      comet.frustumCulled = false;
      comet.renderOrder = 13;
      comet.visible = false;

      this.strands.push({ mesh, comet });
      this.object3D.add(mesh, comet);
    }

    // 沿光带流动的细小粒子
    const count = Math.max(1, quality.spiralParticles);
    const rng = mulberry32(4242);
    const aStrand = new Float32Array(count);
    const aPhase = new Float32Array(count);
    const aOffset = new Float32Array(count * 3);
    const aSize = new Float32Array(count);
    const aSeed = new Float32Array(count * 4);
    const position = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      const strand = i % SPIRAL_STRANDS;
      aStrand[i] = strand;
      aPhase[i] = rng();
      aOffset[i * 3] = (rng() - 0.5) * 0.16;
      aOffset[i * 3 + 1] = (rng() - 0.5) * 0.12;
      aOffset[i * 3 + 2] = (rng() - 0.5) * 0.16;
      aSize[i] = 0.022 + Math.pow(rng(), 2) * 0.04;
      for (let k = 0; k < 4; k++) aSeed[i * 4 + k] = rng();
      // 初始位置放在光带起点，真实位置在顶点着色器里算
      const start = spiralPoint(strand, 0);
      position.set([start.x, start.y, start.z], i * 3);
    }
    const flowGeometry = new BufferGeometry();
    flowGeometry.setAttribute('position', new BufferAttribute(position, 3));
    flowGeometry.setAttribute('aStrand', new BufferAttribute(aStrand, 1));
    flowGeometry.setAttribute('aPhase', new BufferAttribute(aPhase, 1));
    flowGeometry.setAttribute('aOffset', new BufferAttribute(aOffset, 3));
    flowGeometry.setAttribute('aSize', new BufferAttribute(aSize, 1));
    flowGeometry.setAttribute('aSeed', new BufferAttribute(aSeed, 4));
    this.flowUniforms = { uTime: { value: 0 }, uBuild: { value: 1 }, uViewScale: { value: 600 }, uIntensity: { value: 1 } };
    this.flow = new Points(
      flowGeometry,
      new ShaderMaterial({
        uniforms: this.flowUniforms,
        vertexShader: FLOW_VERTEX,
        fragmentShader: FLOW_FRAGMENT,
        transparent: true,
        depthWrite: false,
        blending: AdditiveBlending,
      }),
    );
    this.flow.frustumCulled = false;
    this.flow.renderOrder = 7;
    this.object3D.add(this.flow);
  }

  get build(): number {
    return this.buildValue;
  }

  on(event: 'buildComplete', callback: () => void): () => void {
    if (event !== 'buildComplete') return () => undefined;
    this.listeners.push(callback);
    return () => {
      const index = this.listeners.indexOf(callback);
      if (index >= 0) this.listeners.splice(index, 1);
    };
  }

  setBuild(progress: number): void {
    const next = clamp01(progress);
    // 从未完成状态第一次到达 1：构建完成
    if (next >= 1 && this.buildValue < 1 && !this.completeFired) {
      this.completeFired = true;
      for (const listener of this.listeners) listener();
    }
    if (next < 1) this.completeFired = false;
    this.buildValue = next;
  }

  setIntensity(value: number): void {
    this.intensity = Math.max(0, value);
  }

  /** 沿螺旋路径生成一条十字截面的发光带（径向一片 + 竖直一片），任何角度看都有宽度 */
  private buildRibbon(strand: number): BufferGeometry {
    const verticesPerStrip = (SEGMENTS + 1) * 2;
    const position = new Float32Array(verticesPerStrip * 2 * 3);
    const aT = new Float32Array(verticesPerStrip * 2);
    const aSide = new Float32Array(verticesPerStrip * 2);
    const indices: number[] = [];
    const point = new Vector3();
    const halfWidth = 0.075;

    for (let strip = 0; strip < 2; strip++) {
      for (let i = 0; i <= SEGMENTS; i++) {
        const t = i / SEGMENTS;
        spiralPoint(strand, t, point);
        const phi = strandPhase(strand) + TAU * SPIRAL_TURNS * t;
        // strip 0：径向略向上翘的水平带；strip 1：竖直带
        const sx = strip === 0 ? Math.cos(phi) * halfWidth : 0;
        const sz = strip === 0 ? Math.sin(phi) * halfWidth : 0;
        const sy = strip === 0 ? 0.3 * halfWidth : halfWidth;
        const base = strip * verticesPerStrip + i * 2;
        position[base * 3] = point.x - sx;
        position[base * 3 + 1] = point.y - sy;
        position[base * 3 + 2] = point.z - sz;
        position[(base + 1) * 3] = point.x + sx;
        position[(base + 1) * 3 + 1] = point.y + sy;
        position[(base + 1) * 3 + 2] = point.z + sz;
        aT[base] = aT[base + 1] = t;
        aSide[base] = -1;
        aSide[base + 1] = 1;
        if (i < SEGMENTS) indices.push(base, base + 1, base + 2, base + 1, base + 3, base + 2);
      }
    }

    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new BufferAttribute(position, 3));
    geometry.setAttribute('aT', new BufferAttribute(aT, 1));
    geometry.setAttribute('aSide', new BufferAttribute(aSide, 1));
    geometry.setIndex(indices);
    return geometry;
  }

  update(_dt: number, elapsed: number): void {
    this.flowUniforms.uTime.value = elapsed;
    this.flowUniforms.uBuild.value = this.buildValue;
    this.flowUniforms.uViewScale.value = getViewScale();
    this.flowUniforms.uIntensity.value = this.intensity;

    for (let k = 0; k < this.strands.length; k++) {
      const { mesh, comet } = this.strands[k];
      const uniforms = mesh.material.uniforms;
      const progress = strandCometT(k, this.buildValue);
      uniforms.uProgress.value = progress;
      uniforms.uTime.value = elapsed;
      uniforms.uIntensity.value = this.intensity;

      // 彗星头部：0 < progress < 1 时可见，首尾各留一点淡入淡出
      const visible = progress > 0 && progress < 1;
      comet.visible = visible;
      if (visible) {
        spiralPoint(k, progress, this.cometPosition);
        comet.position.copy(this.cometPosition);
        const cometUniforms = comet.material.uniforms;
        cometUniforms.uAlpha.value = Math.min(1, progress * 12, (1 - progress) * 12);
        cometUniforms.uTime.value = elapsed;
      }
    }
  }

  dispose(): void {
    for (const { mesh, comet } of this.strands) {
      mesh.geometry.dispose();
      mesh.material.dispose();
      comet.geometry.dispose();
      comet.material.dispose();
    }
    this.flow.geometry.dispose();
    this.flow.material.dispose();
  }
}
