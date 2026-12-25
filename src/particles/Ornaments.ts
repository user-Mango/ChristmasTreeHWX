import {
  AdditiveBlending,
  BufferAttribute,
  BufferGeometry,
  Color,
  DynamicDrawUsage,
  Group,
  InstancedMesh,
  Matrix4,
  MeshStandardMaterial,
  Points,
  ShaderMaterial,
  SphereGeometry,
  Vector3,
} from 'three';
import { clamp01, easeOutBack, mulberry32 } from '../core/math';
import { PALETTE } from '../core/palette';
import type { QualityPreset, SceneModule } from '../core/types';
import { getViewScale } from '../scene/ViewScale';
import type { RevealDriven } from './contracts';
import { branchPoint, TREE } from './treeShape';

const COUNT = 28;

const KINDS = [
  { color: PALETTE.ornamentGold, emissive: 0xff9a1f, share: 0.46 },
  { color: PALETTE.ornamentRed, emissive: 0xff2d33, share: 0.3 },
  { color: PALETTE.ornamentIce, emissive: 0x66c8ff, share: 0.24 },
] as const;

const GLOW_VERTEX = /* glsl */ `
  attribute float aScale;
  attribute float aReveal;
  attribute vec3 aColor;
  uniform float uViewScale;
  uniform float uFlash;
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    float s = max(aReveal, 0.0001);
    gl_PointSize = clamp(aScale * 5.2 * s * uViewScale / -mv.z, 0.0, 120.0);
    vColor = aColor * (0.9 + uFlash * 1.6);
    vAlpha = 0.5 * s;
    gl_Position = projectionMatrix * mv;
  }
`;

const GLOW_FRAGMENT = /* glsl */ `
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    float d = length(gl_PointCoord - 0.5);
    float a = smoothstep(0.5, 0.0, d);
    gl_FragColor = vec4(vColor * a * a, a * a * vAlpha);
  }
`;

interface Item {
  kind: number;
  position: Vector3;
  scale: number;
  order: number;
  shown: number;
  indexInKind: number;
}

/**
 * 装饰球：挂在各层枝梢附近的金 / 红 / 冰三色小球（实例化网格，会被场景灯光照亮），
 * 每颗带一圈加色光晕。`setReveal(0 → 1)` 时按「自下而上 + 少量随机」的顺序逐颗弹出亮起。
 */
export class Ornaments implements SceneModule, RevealDriven {
  readonly object3D = new Group();

  private readonly items: Item[] = [];
  private readonly meshes: InstancedMesh<SphereGeometry, MeshStandardMaterial>[] = [];
  private readonly materials: MeshStandardMaterial[] = [];
  private readonly glow: Points<BufferGeometry, ShaderMaterial>;
  private readonly glowReveal: BufferAttribute;
  private readonly glowUniforms;
  private readonly dummy = new Matrix4();
  private readonly geometry = new SphereGeometry(1, 20, 14);
  private revealTarget = 1;
  private presence = 1;
  private presenceTarget = 1;
  private flash = 0;

  constructor(_quality: QualityPreset) {
    const rng = mulberry32(7123);
    const perKind = [0, 0, 0];
    for (let i = 0; i < COUNT; i++) {
      // 低层枝子更大更稀疏：按高度加权选枝层
      const pick = Math.pow(rng(), 1.35);
      const tier = Math.min(TREE.tiers - 1, Math.floor(pick * TREE.tiers));
      const angle = rng() * Math.PI * 2;
      const s = 0.7 + rng() * 0.22;
      const position = branchPoint(tier, angle, s);
      // 小球垂在枝条下方一点
      position.y -= 0.11 + rng() * 0.07;

      const roll = rng();
      let kind = 0;
      let acc = 0;
      for (let k = 0; k < KINDS.length; k++) {
        acc += KINDS[k].share;
        if (roll <= acc) {
          kind = k;
          break;
        }
      }
      const height = (position.y - TREE.baseY) / (TREE.topY - TREE.baseY);
      this.items.push({
        kind,
        position,
        scale: 0.115 + rng() * 0.055,
        order: clamp01(height * 0.62 + rng() * 0.38),
        shown: 1,
        indexInKind: perKind[kind]++,
      });
    }

    for (const item of KINDS) {
      const count = perKind[KINDS.indexOf(item)];
      const material = new MeshStandardMaterial({
        color: item.color,
        emissive: item.emissive,
        emissiveIntensity: 0.85,
        metalness: 0.6,
        roughness: 0.32,
      });
      const mesh = new InstancedMesh(this.geometry, material, Math.max(1, count));
      mesh.instanceMatrix.setUsage(DynamicDrawUsage);
      mesh.frustumCulled = false;
      this.materials.push(material);
      this.meshes.push(mesh);
      this.object3D.add(mesh);
    }

    const glowGeometry = new BufferGeometry();
    const positions = new Float32Array(COUNT * 3);
    const scales = new Float32Array(COUNT);
    const reveals = new Float32Array(COUNT);
    const colors = new Float32Array(COUNT * 3);
    const tint = new Color();
    this.items.forEach((item, i) => {
      positions.set([item.position.x, item.position.y, item.position.z], i * 3);
      scales[i] = item.scale;
      tint.setHex(KINDS[item.kind].emissive);
      colors.set([tint.r, tint.g, tint.b], i * 3);
    });
    this.glowReveal = new BufferAttribute(reveals, 1);
    glowGeometry.setAttribute('position', new BufferAttribute(positions, 3));
    glowGeometry.setAttribute('aScale', new BufferAttribute(scales, 1));
    glowGeometry.setAttribute('aReveal', this.glowReveal);
    glowGeometry.setAttribute('aColor', new BufferAttribute(colors, 3));
    this.glowUniforms = { uViewScale: { value: 600 }, uFlash: { value: 0 } };
    this.glow = new Points(
      glowGeometry,
      new ShaderMaterial({
        uniforms: this.glowUniforms,
        vertexShader: GLOW_VERTEX,
        fragmentShader: GLOW_FRAGMENT,
        transparent: true,
        depthWrite: false,
        blending: AdditiveBlending,
      }),
    );
    this.glow.frustumCulled = false;
    this.glow.renderOrder = 6;
    this.object3D.add(this.glow);
  }

  get count(): number {
    return COUNT;
  }

  setReveal(value: number): void {
    this.revealTarget = clamp01(value);
  }

  /**
   * 装饰球是否「在场」（0..1 的目标值，内部平滑过渡）。
   * 树散成星河、或爆发后粒子飞散时，球不能独自留在原地——那会剩下一棵由彩球组成的「幽灵树」。
   */
  setPresence(value: number): void {
    this.presenceTarget = clamp01(value);
  }

  pulse(strength: number): void {
    this.flash = Math.max(this.flash, strength);
  }

  update(dt: number): void {
    this.flash *= Math.exp(-4.5 * dt);
    this.presence += (this.presenceTarget - this.presence) * (1 - Math.exp(-11 * dt));
    for (const material of this.materials) material.emissiveIntensity = 0.85 * (1 + this.flash * 2.2);
    this.glowUniforms.uFlash.value = this.flash;
    this.glowUniforms.uViewScale.value = getViewScale();

    const reveals = this.glowReveal.array as Float32Array;
    this.items.forEach((item, i) => {
      // 每颗球在自己的时间窗口内亮起
      const target = clamp01((this.revealTarget - item.order * 0.88) / 0.12);
      if (this.revealTarget <= 0) {
        // 整体退回「未点亮」不做缓动：回弹式缓动会让小球在树建成之前先悬在半空，
        // 成为一棵只剩彩球的幽灵树。点亮过程仍然逐颗弹出。
        item.shown = 0;
      } else {
        item.shown += (target - item.shown) * (1 - Math.exp(-9 * dt));
      }
      const pop = item.shown <= 0 ? 0 : easeOutBack(item.shown);
      // 退场 / 回场按高度错开一点，不要整齐划一地同时消失
      const presence = clamp01((this.presence - item.order * 0.25) / 0.75);
      const scale = Math.max(0.0001, item.scale * pop * presence);
      this.dummy.makeScale(scale, scale, scale).setPosition(item.position);
      this.meshes[item.kind].setMatrixAt(item.indexInKind, this.dummy);
      reveals[i] = item.shown * presence;
    });
    for (const mesh of this.meshes) mesh.instanceMatrix.needsUpdate = true;
    this.glowReveal.needsUpdate = true;
  }

  dispose(): void {
    this.geometry.dispose();
    for (const mesh of this.meshes) mesh.dispose();
    for (const material of this.materials) material.dispose();
    this.glow.geometry.dispose();
    this.glow.material.dispose();
  }
}
