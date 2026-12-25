import { AdditiveBlending, Color, Group, Mesh, PlaneGeometry, ShaderMaterial } from 'three';
import { PALETTE } from '../core/palette';
import { damp } from '../core/math';
import type { QualityPreset, SceneModule } from '../core/types';
import { BILLBOARD_VERTEX } from './glsl';
import type { Ignitable } from './contracts';
import { TREE } from './treeShape';

const VERTEX = /* glsl */ `
  uniform float uSize;
  varying vec2 vUv;
  ${BILLBOARD_VERTEX}
  void main() {
    vUv = uv;
    vec4 center = modelViewMatrix * vec4(0.0, 0.0, 0.0, 1.0);
    gl_Position = billboard(center, uv - 0.5, uSize);
  }
`;

const FRAGMENT = /* glsl */ `
  uniform float uTime;
  uniform float uIgnite;
  uniform float uFlash;
  uniform vec3 uColor;
  varying vec2 vUv;

  void main() {
    vec2 q = (vUv - 0.5) * 2.0;
    float r = length(q);
    float a = atan(q.y, q.x);

    // 五角星轮廓：五个瓣，尖端朝上
    float lobes = 0.5 + 0.5 * cos(a * 5.0 - 1.5708);
    float starR = 0.11 + 0.17 * pow(lobes, 2.6);
    float body = 1.0 - smoothstep(starR - 0.045, starR + 0.012, r);

    // 六道衍射光芒：水平与竖直最长，对角线较短（幅度压低：光芒只做点缀，不能盖过星体轮廓）
    vec2 qd = vec2(q.x + q.y, q.y - q.x) * 0.7071;
    float rays = pow(max(0.0, 1.0 - abs(q.x) * 1.1), 6.0)
               + pow(max(0.0, 1.0 - abs(q.y) * 1.1), 6.0)
               + 0.42 * (pow(max(0.0, 1.0 - abs(qd.x) * 2.2), 6.0) + pow(max(0.0, 1.0 - abs(qd.y) * 2.2), 6.0));
    rays *= 1.0 - smoothstep(0.15, 1.0, r);
    float shimmer = 0.72 + 0.28 * sin(uTime * 0.9 + a * 3.0);

    float core = exp(-r * 9.5);
    float halo = exp(-r * 2.6) * 0.045;

    // 亮度整体压低：核心与光芒过亮时整颗星晕成一团白雾，五角星的形状反而看不清
    vec3 c = uColor * (body * 0.32 + core * 0.62 + halo) + vec3(1.0, 0.96, 0.86) * rays * 0.26 * shimmer;
    c *= 1.0 + uFlash * 1.6;
    float alpha = (body * 0.6 + core * 0.45 + halo + rays * 0.38) * uIgnite;
    gl_FragColor = vec4(c, alpha);
  }
`;

/**
 * 树顶星：一颗面向相机的五角星 + 六道衍射光芒，持续呼吸脉动。
 * `setIgnite(0 → 1)` 时从无到有弹出并闪光；爆发时 `pulse()` 让它亮一下。
 */
export class TreeStar implements SceneModule, Ignitable {
  readonly object3D = new Group();

  private readonly mesh: Mesh<PlaneGeometry, ShaderMaterial>;
  private readonly uniforms;
  private igniteTarget = 1;
  private shown = 1;
  private flash = 0;

  constructor(_quality: QualityPreset) {
    this.object3D.position.set(0, TREE.starY, 0);
    this.uniforms = {
      uTime: { value: 0 },
      uSize: { value: 1.9 },
      uIgnite: { value: 1 },
      uFlash: { value: 0 },
      uColor: { value: new Color(PALETTE.starWarm) },
    };
    const material = new ShaderMaterial({
      uniforms: this.uniforms,
      vertexShader: VERTEX,
      fragmentShader: FRAGMENT,
      transparent: true,
      depthWrite: false,
      blending: AdditiveBlending,
    });
    this.mesh = new Mesh(new PlaneGeometry(1, 1), material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 12;
    this.object3D.add(this.mesh);
  }

  setIgnite(value: number): void {
    this.igniteTarget = Math.min(1, Math.max(0, value));
  }

  pulse(strength: number): void {
    this.flash = Math.max(this.flash, strength);
  }

  update(dt: number, elapsed: number): void {
    // 熄灭不做缓动：片头 / 重播从「完整」回到「未构建」时星星要立刻消失，
    // 否则它会先在树顶悬着一团虚影，等到螺旋盘上去了才散
    this.shown = this.igniteTarget <= 0 ? 0 : damp(this.shown, this.igniteTarget, 5, dt);
    this.flash *= Math.exp(-4.5 * dt);
    // 点燃过程中先过冲再回落，像被一口气吹亮
    const overshoot = Math.sin(Math.PI * Math.min(1, this.shown)) * 0.35;
    this.uniforms.uTime.value = elapsed;
    this.uniforms.uSize.value = 1.9 * (1 + 0.035 * Math.sin(elapsed * 1.6)) * (this.shown + overshoot);
    this.uniforms.uIgnite.value = Math.min(1, this.shown * 1.6);
    this.uniforms.uFlash.value = this.flash + 5 * this.shown * (1 - this.shown);
    this.object3D.visible = this.shown > 0.004;
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
  }
}
