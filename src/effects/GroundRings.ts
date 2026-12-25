import { AdditiveBlending, Group, Mesh, PlaneGeometry, ShaderMaterial, Vector3 } from 'three';
import { clamp01, damp } from '../core/math';
import type { BurstSource, QualityPreset, SceneModule } from '../core/types';
import { BURST_TIMELINE } from '../particles/burstTimeline';
import type { RevealDriven } from '../particles/contracts';

const VERTEX = /* glsl */ `
  varying vec2 vP;
  void main() {
    vP = position.xy;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const FRAGMENT = /* glsl */ `
  uniform float uTime;
  uniform float uReveal;
  uniform float uShock;
  uniform float uFlash;
  uniform float uStrength;
  varying vec2 vP;

  void main() {
    float r = length(vP);
    float a = atan(vP.y, vP.x);
    vec3 c = vec3(0.0);

    // 六层同心光环：各有不同速度、不同方向的亮弧与流动刻度。
    // 金色系（参考图：由内到外的金色粒子环带），环上叠一层沿圆周的「颗粒」调制，
    // 让环读起来是无数金色小点串成的，而不是光滑的霓虹管。
    for (int i = 0; i < 6; i++) {
      float fi = float(i);
      float local = clamp((uReveal - fi * 0.11) / 0.3, 0.0, 1.0);
      if (local <= 0.0) continue;
      float baseR = 3.3 + fi * 0.8;
      float R = baseR * mix(0.25, 1.0, 1.0 - pow(1.0 - local, 3.0));
      float w = 0.085 - fi * 0.007;
      float ring = smoothstep(w, 0.0, abs(r - R));
      float dir = mod(fi, 2.0) < 1.0 ? 1.0 : -1.0;
      float arcs = pow(max(0.0, cos(a * (2.0 + mod(fi, 3.0)) - uTime * (0.35 + fi * 0.08) * dir * 6.2831853)), 48.0);
      float ticks = smoothstep(0.72, 1.0, sin(a * (30.0 + fi * 9.0) + uTime * 0.5 * dir));
      // 沿圆周的高频颗粒：密而细碎，随时间缓慢流动，像环带上的金色沙粒
      float beads = 0.55 + 0.45 * pow(0.5 + 0.5 * sin(a * (90.0 + fi * 34.0) + uTime * 0.9 * dir), 1.6);
      float fade = 1.0 - smoothstep(7.6, 10.5, r);
      vec3 tint = mix(vec3(1.0, 0.8, 0.42), vec3(1.0, 0.62, 0.22), mod(fi, 2.0));
      c += tint * ring * (0.2 + arcs * 1.5 + ticks * 0.28) * beads * local * fade;
    }

    // 树下的淡光晕（暖金，与环带同色系）
    c += vec3(1.0, 0.72, 0.38) * exp(-r * 0.85) * 0.12 * uReveal;

    // 爆发冲击波：一圈从中心扩散到外围并衰减（暖白金色）
    if (uShock > 0.0 && uShock < 1.0) {
      float R = uShock * 9.5;
      float w = 0.5 * (1.0 - uShock) + 0.04;
      float wave = smoothstep(w, 0.0, abs(r - R));
      c += vec3(1.0, 0.85, 0.58) * wave * pow(1.0 - uShock, 1.6) * 2.6 * uStrength;
    }

    c *= 1.0 + uFlash * 1.4;
    gl_FragColor = vec4(c, 1.0);
  }
`;

/**
 * 地面多层环绕光轨 + 爆发冲击波。整块地面面片上用片元着色器画出全部光环，
 * `setReveal(0 → 1)` 时由内向外依次展开；`burst()` 触发一圈扩散的冲击波。
 */
export class GroundRings implements SceneModule, BurstSource, RevealDriven {
  readonly object3D = new Group();

  private readonly mesh: Mesh<PlaneGeometry, ShaderMaterial>;
  private readonly uniforms;
  private revealTarget = 1;
  private time = -1;
  private strength = 1;
  private flash = 0;

  constructor(_quality: QualityPreset) {
    this.uniforms = { uTime: { value: 0 }, uReveal: { value: 1 }, uShock: { value: -1 }, uFlash: { value: 0 }, uStrength: { value: 1 } };
    const material = new ShaderMaterial({
      uniforms: this.uniforms,
      vertexShader: VERTEX,
      fragmentShader: FRAGMENT,
      transparent: true,
      depthWrite: false,
      blending: AdditiveBlending,
    });
    this.mesh = new Mesh(new PlaneGeometry(22, 22), material);
    this.mesh.rotation.x = -Math.PI / 2;
    this.mesh.position.y = 0.02;
    this.mesh.renderOrder = 3;
    this.mesh.frustumCulled = false;
    this.object3D.add(this.mesh);
  }

  get burstTime(): number {
    return this.time;
  }

  setReveal(value: number): void {
    this.revealTarget = clamp01(value);
  }

  burst(_direction: Vector3, strength = 1): void {
    this.time = 0;
    this.strength = strength;
  }

  pulse(strength: number): void {
    this.flash = Math.max(this.flash, strength);
  }

  update(dt: number, elapsed: number): void {
    if (this.time >= 0) {
      this.time += dt;
      if (this.time > 3) this.time = -1;
    }
    this.flash *= Math.exp(-4.5 * dt);
    const liftoff = BURST_TIMELINE.charge + BURST_TIMELINE.hold;
    const sinceLiftoff = this.time - liftoff;
    this.uniforms.uTime.value = elapsed;
    // 收回「未展开」不做缓动：片头 / 重播复位时光轨要立刻消失（展开时仍由内向外依次铺开）
    this.uniforms.uReveal.value =
      this.revealTarget <= 0 ? 0 : damp(this.uniforms.uReveal.value, this.revealTarget, 7, dt);
    // 冲击波只在起爆后的 1.3 秒内有效，其余时间传 -1 让着色器跳过
    this.uniforms.uShock.value = sinceLiftoff >= 0 && sinceLiftoff < 1.3 ? sinceLiftoff / 1.3 : -1;
    this.uniforms.uFlash.value = this.flash;
    this.uniforms.uStrength.value = this.strength;
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
  }
}
