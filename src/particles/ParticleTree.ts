import type * as THREE from 'three';
import { AdditiveBlending, BufferAttribute, BufferGeometry, Matrix4, Points, Quaternion, ShaderMaterial, Sphere, Vector2, Vector3 } from 'three';
import { clamp, damp } from '../core/math';
import { QUALITY_PRESETS } from '../core/quality';
import type { BurstSource, QualityPreset, SceneModule } from '../core/types';
import { BURST_TIMELINE, BURST_TOTAL } from './burstTimeline';
import { PARTICLE_FRAGMENT, PARTICLE_VERTEX } from './shaders';
import { TREE_CENTER } from './treeShape';
import { generateTreeLayout } from './treeLayout';

/** 形态跟随的目标速率：约 1/λ ≈ 0.3 秒收敛，扩散时既能看出舒展的过程又不拖沓 */
const MORPH_LAMBDA = 3.2;

/** 镜头默认的对焦距离（CameraRig 的默认 radius）：集成方不调用 setFocusDistance 时的兜底值 */
const DEFAULT_FOCUS_DISTANCE = 15.5;

/** 最低档粒子少，点适当放大以撑住画面；以最高档的粒子数为基准 */
const SIZE_BOOST_REFERENCE = QUALITY_PRESETS.high.treeParticles;

/** 关于世界 y = 0 平面（地面）的镜像 */
const FLIP_Y = new Matrix4().makeScale(1, -1, 1);

export type ParticleBurstEvent = 'burstPeak' | 'burstEnd';

type Uniform<T> = { value: T };

type ParticleUniforms = {
  uTime: Uniform<number>;
  uMorph: Uniform<number>;
  uBuild: Uniform<number>;
  uBurstTime: Uniform<number>;
  uBurstDir: Uniform<Vector3>;
  uBurstStrength: Uniform<number>;
  uPrevTime: Uniform<number>;
  uPrevDir: Uniform<Vector3>;
  uPrevStrength: Uniform<number>;
  uViewScale: Uniform<number>;
  uFocusDistance: Uniform<number>;
  uReflection: Uniform<number>;
  uOpacity: Uniform<number>;
  uSizeBoost: Uniform<number>;
};

/**
 * GPU 粒子圣诞树 / 星河：整个作品的核心视觉。
 *
 * 一份 BufferGeometry + 一个 ShaderMaterial，所有运动都在顶点着色器里算，CPU 每帧只更新 uniform。
 * 同一批粒子有两个归宿（aTree / aGalaxy），聚合 / 扩散就是它们在两组位置之间沿旋涡路径插值。
 *
 * 本类不做任何交互逻辑，只响应 setMorphTarget / setBuild / burst / setFocusDistance 这些输入；
 * 整树自转由集成方设置 object3D.rotation.y（倒影会自动跟随）。
 */
export class ParticleTree implements SceneModule, BurstSource {
  readonly object3D: THREE.Points;
  /**
   * 地面倒影：与主粒子共享 geometry，关于世界 y = 0 平面镜像、更暗更虚；集成方只需 add 进场景。
   * 它的变换每帧由本类根据 object3D 的世界矩阵推算（挂在哪个父节点下都行），集成方不要再去设置。
   */
  readonly reflection: THREE.Points;

  private readonly uniforms: ParticleUniforms;
  private readonly material: ShaderMaterial;
  private readonly reflectionMaterial: ShaderMaterial;
  private geometry: BufferGeometry;
  private quality: QualityPreset;
  private countValue = 0;

  private morphTarget = 0;
  private morphValue = 0;
  private buildValue = 1;

  /** 距爆发开始的秒数，-1 表示未爆发 */
  private burstClock = -1;
  private readonly burstDirWorld = new Vector3(0, 0.25, 1);
  private burstStrengthValue = 1;
  /** 被新一次爆发打断的上一次爆发（冻结时刻，-1 表示没有） */
  private prevClock = -1;
  private readonly prevDirWorld = new Vector3(0, 0.25, 1);
  private prevStrengthValue = 1;

  private readonly listeners: Record<ParticleBurstEvent, Set<() => void>> = {
    burstPeak: new Set(),
    burstEnd: new Set(),
  };

  private readonly bufferSize = new Vector2();
  private readonly worldQuat = new Quaternion();
  private readonly mirrorMatrix = new Matrix4();
  private readonly parentInverse = new Matrix4();
  /** 1 / tan(fov / 2)：先按默认视场角 42° 估算，首次渲染后改用相机的真实投影 */
  private projectionScale = 1 / Math.tan(((42 * Math.PI) / 180) / 2);
  private bufferHeight = 900;

  constructor(quality: QualityPreset) {
    this.quality = quality;
    this.uniforms = {
      uTime: { value: 0 },
      uMorph: { value: 0 },
      uBuild: { value: 1 },
      uBurstTime: { value: -1 },
      uBurstDir: { value: new Vector3(0, 0.25, 1) },
      uBurstStrength: { value: 1 },
      uPrevTime: { value: -1 },
      uPrevDir: { value: new Vector3(0, 0.25, 1) },
      uPrevStrength: { value: 1 },
      uViewScale: { value: 0.5 * this.bufferHeight * this.projectionScale },
      uFocusDistance: { value: DEFAULT_FOCUS_DISTANCE },
      uReflection: { value: 0 },
      uOpacity: { value: 1 },
      uSizeBoost: { value: 1 },
    };

    const options = {
      vertexShader: PARTICLE_VERTEX,
      fragmentShader: PARTICLE_FRAGMENT,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: AdditiveBlending,
    } as const;
    this.material = new ShaderMaterial({ ...options, uniforms: this.uniforms });
    // 倒影与主粒子共用同一批 uniform 值对象（改一处两边同步），只有 uReflection 不同
    this.reflectionMaterial = new ShaderMaterial({ ...options, uniforms: { ...this.uniforms, uReflection: { value: 1 } } });

    this.geometry = new BufferGeometry();
    this.object3D = new Points(this.geometry, this.material);
    this.reflection = new Points(this.geometry, this.reflectionMaterial);
    // 倒影的变换完全由 update 推算，不走 position / quaternion / scale
    this.reflection.matrixAutoUpdate = false;
    this.reflection.matrix.copy(FLIP_Y);
    // 粒子的真实位置由着色器决定（爆发时会飞到二十多米外），包围球无法预先界定，干脆不参与视锥剔除
    this.object3D.frustumCulled = false;
    this.reflection.frustumCulled = false;
    // 倒影先画、主粒子后画：加色的主粒子叠在其它透明物体之上；倒影需要排在不写深度的地面之后
    this.reflection.renderOrder = 1;
    this.object3D.renderOrder = 3;

    // 点的大小依赖画布像素高与视场角：竖屏时 CameraRig 会放大视场角，这里在每帧渲染前读取相机的真实投影
    this.object3D.onBeforeRender = (renderer, _scene, camera) => {
      const size = renderer.getDrawingBufferSize(this.bufferSize);
      const scale = camera.projectionMatrix.elements[5];
      if (size.y !== this.bufferHeight || scale !== this.projectionScale) {
        this.bufferHeight = size.y;
        this.projectionScale = scale;
        this.applyViewScale();
      }
    };

    this.rebuild();
  }

  get count(): number {
    return this.countValue;
  }

  // ---------------- 形态 ----------------

  setMorphTarget(target: number): void {
    this.morphTarget = clamp(Number.isFinite(target) ? target : 0, 0, 1);
  }

  get morph(): number {
    return this.morphValue;
  }

  setBuild(progress: number): void {
    this.buildValue = clamp(Number.isFinite(progress) ? progress : 1, 0, 1);
    this.uniforms.uBuild.value = this.buildValue;
  }

  get build(): number {
    return this.buildValue;
  }

  // ---------------- 爆发 ----------------

  burst(direction: THREE.Vector3, strength = 1): void {
    const s = Number.isFinite(strength) ? clamp(strength, 0.2, 1.8) : 1;
    if (this.burstClock >= 0) {
      // 上一次还没结束就被再次触发：把它冻结成「上一次」，由着色器在 0.28 秒内平滑交接
      this.prevClock = this.burstClock;
      this.prevDirWorld.copy(this.burstDirWorld);
      this.prevStrengthValue = this.burstStrengthValue;
    }
    this.burstClock = 0;
    this.burstStrengthValue = s;
    // 零向量无法归一化，退回到竖直向上，避免着色器里出现 NaN
    this.burstDirWorld.copy(direction);
    if (this.burstDirWorld.lengthSq() < 1e-8) this.burstDirWorld.set(0, 1, 0);
    this.burstDirWorld.normalize();
    this.uniforms.uBurstTime.value = 0;
    this.uniforms.uBurstStrength.value = s;
    this.refreshBurstDirections();
  }

  get burstTime(): number {
    return this.burstClock;
  }

  on(event: ParticleBurstEvent, cb: () => void): () => void {
    this.listeners[event].add(cb);
    return () => {
      this.listeners[event].delete(cb);
    };
  }

  // ---------------- 其它输入 ----------------

  setFocusDistance(distance: number): void {
    this.uniforms.uFocusDistance.value = Number.isFinite(distance) && distance > 0.01 ? distance : DEFAULT_FOCUS_DISTANCE;
  }

  update(dt: number, elapsed: number): void {
    const u = this.uniforms;
    u.uTime.value = elapsed;

    this.morphValue = damp(this.morphValue, this.morphTarget, MORPH_LAMBDA, dt);
    u.uMorph.value = this.morphValue;

    // 爆发计时：跨过 hold 结束点 → 扩散开始；超过总时长 → 回到空闲
    if (this.burstClock >= 0) {
      const before = this.burstClock;
      this.burstClock += Math.max(0, dt);
      const peakAt = BURST_TIMELINE.charge + BURST_TIMELINE.hold;
      if (before < peakAt && this.burstClock >= peakAt) this.emit('burstPeak');
      if (this.burstClock >= BURST_TOTAL) {
        this.burstClock = -1;
        this.emit('burstEnd');
      }
      u.uBurstTime.value = this.burstClock;
    }
    if (this.prevClock >= 0) {
      this.prevClock += Math.max(0, dt);
      if (this.prevClock >= BURST_TOTAL) this.prevClock = -1;
      u.uPrevTime.value = this.prevClock;
    }
    if (this.burstClock >= 0 || this.prevClock >= 0) this.refreshBurstDirections();

    // 倒影 = 主粒子（连同它的父节点，例如负责整树自转的 treeRoot）关于地面的镜像。
    // 用世界矩阵而不是复制局部变换：主粒子与倒影可以各自挂在不同的父节点下。
    this.object3D.updateWorldMatrix(true, false);
    this.mirrorMatrix.multiplyMatrices(FLIP_Y, this.object3D.matrixWorld);
    if (this.reflection.parent) {
      this.reflection.parent.updateWorldMatrix(true, false);
      this.parentInverse.copy(this.reflection.parent.matrixWorld).invert();
      this.mirrorMatrix.premultiply(this.parentInverse);
    }
    this.reflection.matrix.copy(this.mirrorMatrix);
  }

  /** 点的大小只取决于画布的像素高度与视场角，宽度用不上，保留参数是为了符合 SceneModule 的签名 */
  resize(_width: number, height: number, pixelRatio: number): void {
    this.bufferHeight = Math.max(1, height * pixelRatio);
    this.applyViewScale();
  }

  setQuality(quality: QualityPreset): void {
    this.quality = quality;
    if (quality.treeParticles !== this.countValue) this.rebuild();
    else this.uniforms.uSizeBoost.value = this.sizeBoost(quality.treeParticles);
  }

  dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
    this.reflectionMaterial.dispose();
    this.listeners.burstPeak.clear();
    this.listeners.burstEnd.clear();
  }

  // ---------------- 内部 ----------------

  /** 重新生成布局并替换两个 Points 共用的 geometry（数量变化时调用） */
  private rebuild(): void {
    const count = Math.max(0, Math.floor(this.quality.treeParticles));
    const layout = generateTreeLayout(count);
    const geometry = new BufferGeometry();
    // three 用 position 决定要画多少个点；它与 aTree 是同一份数据，直接共享同一个缓冲
    const tree = new BufferAttribute(layout.tree, 3);
    geometry.setAttribute('position', tree);
    geometry.setAttribute('aTree', tree);
    geometry.setAttribute('aGalaxy', new BufferAttribute(layout.galaxy, 3));
    geometry.setAttribute('aSeed', new BufferAttribute(layout.seed, 4));
    geometry.setAttribute('aColor', new BufferAttribute(layout.color, 3));
    geometry.setAttribute('aSize', new BufferAttribute(layout.size, 1));
    geometry.setAttribute('aKind', new BufferAttribute(layout.kind, 1));
    geometry.setAttribute('aBuild', new BufferAttribute(layout.build, 2));
    // 包围球给 raycast 之类的外部查询用（渲染时的视锥剔除已关闭）
    geometry.boundingSphere = new Sphere(TREE_CENTER.clone(), 32);

    const old = this.geometry;
    this.geometry = geometry;
    this.object3D.geometry = geometry;
    this.reflection.geometry = geometry;
    // 显式释放旧缓冲：被替换掉的 BufferAttribute 不会自己归还显存
    old.dispose();

    this.countValue = count;
    this.uniforms.uSizeBoost.value = this.sizeBoost(count);
  }

  private sizeBoost(count: number): number {
    return clamp(Math.sqrt(SIZE_BOOST_REFERENCE / Math.max(1, count)), 1, 1.5);
  }

  private applyViewScale(): void {
    this.uniforms.uViewScale.value = 0.5 * this.bufferHeight * this.projectionScale;
  }

  /**
   * 爆发方向是世界空间的（手势挥动方向），而粒子的位移在物体空间里计算：
   * 每帧把它转到物体的局部空间，整树自转之后爆发仍然朝着挥动的方向。
   * 倒影共享同一份方向，它的 y 镜像在着色器里完成。
   */
  private refreshBurstDirections(): void {
    const q = this.object3D.getWorldQuaternion(this.worldQuat).invert();
    this.uniforms.uBurstDir.value.copy(this.burstDirWorld).applyQuaternion(q);
    this.uniforms.uPrevDir.value.copy(this.prevDirWorld).applyQuaternion(q);
    this.uniforms.uPrevStrength.value = this.prevStrengthValue;
  }

  private emit(event: ParticleBurstEvent): void {
    this.listeners[event].forEach((cb) => cb());
  }
}
