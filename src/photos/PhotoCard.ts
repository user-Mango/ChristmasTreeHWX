import {
  AdditiveBlending,
  BoxGeometry,
  Color,
  DoubleSide,
  Euler,
  Group,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  NormalBlending,
  PlaneGeometry,
  Quaternion,
  ShaderMaterial,
  Vector2,
  Vector3,
  type PerspectiveCamera,
  type Texture,
} from 'three';
import { TAU, damp, easeInOutCubic, lerp, smoothstep } from '../core/math';
import { PALETTE } from '../core/palette';
import type { PhotoSource, PhotoState } from './types';
import { acquirePaperBackTexture, releasePaperBackTexture } from './polaroidTexture';

/**
 * 单张拍立得卡片：一张有厚度的薄盒（正面 = 拍立得贴图，背面 = 米白纸面，四边 = 纸白），
 * 外加三片附件——加色描边光晕、柔边接触阴影、比卡片大一圈的不可见拾取面片。
 *
 * 卡片自己只负责「外观」与「位姿动画」（补间 / 阻尼）；轨道、抓取、聚焦等状态决策都在 PhotoManager 里。
 * 所有位姿都以世界空间保存，写入场景节点时再换算成 PhotoManager.object3D 的局部空间。
 */

/** 卡片尺寸（世界单位，约等于米）。1.5 : 1.8 即拍立得的 5 : 6 */
export const CARD_SIZE = { width: 1.5, height: 1.8, depth: 0.02 } as const;

/** 拾取范围相对卡片本身的放大倍数：捏合的位置总有误差，命中范围要比卡片大一圈才好用 */
export const HIT_SCALE = 1.35;

/** 背面到阴影面片的距离 */
const SHADOW_GAP = 0.03;
/** 描边光晕的面片相对卡片向外延伸的量（四边各这么多） */
const GLOW_MARGIN = 0.28;
/** 阴影面片相对卡片向外延伸的量 */
const SHADOW_MARGIN = 0.25;

/**
 * 自发光强度。正面同时把贴图当作自发光贴图：卡片正面受不到树顶的点光（光在它背面），
 * 只靠平行光和半球光时相纸只有 #c8c8c8 左右；补到 0.4 后白框约 #ebebeb，刚好落在 Bloom 阈值之下，
 * 既不会把相纸洗成发光的灯箱，又保证背光时照片不黑。hover 时再乘 1.5，越过阈值 → 轻微发光。
 */
const FRONT_EMISSIVE = 0.4;
const BACK_EMISSIVE = 0.3;
const EDGE_EMISSIVE = 0.3;
/** hover 时自发光的提升幅度 */
const HOVER_EMISSIVE = 0.5;

/** 四边与阴影的最大不透明度（都很淡，别抢卡片本身） */
const EDGE_COLOR = new Color(0xf3efe4);
const SHADOW_ALPHA = 0.46;

/** 描边光晕的颜色：需要超过 Bloom 阈值（0.62）才会发光，所以预先乘上一个亮度系数 */
const GLOW_ICE = new Color(PALETTE.iceBlue).multiplyScalar(1.9);
const GLOW_GOLD = new Color(PALETTE.gold).multiplyScalar(2.4);

const UP = new Vector3(0, 1, 0);

/** 自发光的暖色（见构造函数里的说明） */
const PAPER_TINT = 0xfff3e6;

/**
 * 高光软膝：卡片材质输出的辐射亮度在 TONE_KNEE 以上被压扁（斜率降到 TONE_SLOPE）。
 *
 * 主场景在树顶挂着一盏很强的点光。朝向它的卡片，白框会被推到 Bloom 阈值（0.80）之上，
 * 整张卡片外面套一圈白光，看上去像一张不该发光的卡片在发光（实测：背光的白框约 0.60，
 * 被点光直射的到 0.85 以上）。阈值以下的明暗原样保留——卡片仍然受位置相关的光照影响；
 * 以上压平，再强的光也把白框按在阈值之下。hover 的提亮靠描边光晕，不指望白框自己越过阈值。
 */
const TONE_KNEE = 0.66;
const TONE_SLOPE = 0.15;

function softenHighlights(material: MeshStandardMaterial): void {
  material.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <opaque_fragment>',
      `outgoingLight = min(outgoingLight, vec3(${TONE_KNEE.toFixed(3)})) + max(outgoingLight - vec3(${TONE_KNEE.toFixed(3)}), vec3(0.0)) * ${TONE_SLOPE.toFixed(3)};
#include <opaque_fragment>`,
    );
  };
  // 默认的缓存键是 onBeforeCompile 的源码；这里给一个稳定的名字，三个材质共用同一份着色器变体
  material.customProgramCacheKey = () => 'photo-soft-knee';
}

/**
 * 各状态下的跟随速度（/s）。补间结束后卡片以这个速率阻尼跟随目标位姿。
 * 展示态取得很大：卡片该钉在屏幕正中，相机哪怕只是缓慢地漂，跟随慢了它就会一直偏在一边
 * （实测 6/s 时偏了屏幕宽度的 1.6–3.3%）；入场那段弧线由补间负责平滑，不靠这里的阻尼。
 */
const FOLLOW: Record<PhotoState, number> = { hidden: 0, orbit: 5, hover: 11, grabbed: 12, focused: 26 };

// ---------------------------------------------------------------------------
// 位姿与补间
// ---------------------------------------------------------------------------

/** 一个可写的位姿：世界空间位置 + 朝向 + 缩放 */
export interface Pose {
  readonly position: Vector3;
  readonly quaternion: Quaternion;
  scale: number;
}

export const createPose = (): Pose => ({ position: new Vector3(), quaternion: new Quaternion(), scale: 1 });

export type Ease = (t: number) => number;

/**
 * 统一的位姿补间：位置沿一条二次贝塞尔弧线走，朝向做球面插值，缩放线性插值。
 *
 * 终点每帧由外部传入（轨道在转、相机在动），所以补间到达的永远是「此刻的目标位姿」，
 * 结束的那一帧与阻尼跟随完全衔接，不会跳。reveal 的逐张错开靠 delay 实现。
 */
export class PoseTween {
  private running = false;
  private elapsed = 0;
  private duration = 1;
  private delay = 0;
  private ease: Ease = easeInOutCubic;
  /** 已缓动的进度 0..1 */
  progress = 0;
  private readonly fromPosition = new Vector3();
  private readonly fromQuaternion = new Quaternion();
  private readonly control = new Vector3();
  private fromScale = 1;

  get active(): boolean {
    return this.running;
  }

  /** 仍在等待 delay 结束（此时卡片应当不可见） */
  get waiting(): boolean {
    return this.running && this.elapsed < this.delay;
  }

  begin(from: Pose, control: Vector3, duration: number, delay = 0, ease: Ease = easeInOutCubic): void {
    this.fromPosition.copy(from.position);
    this.fromQuaternion.copy(from.quaternion);
    this.fromScale = from.scale;
    this.control.copy(control);
    this.duration = Math.max(0.001, duration);
    this.delay = Math.max(0, delay);
    this.ease = ease;
    this.elapsed = 0;
    this.progress = 0;
    this.running = true;
  }

  cancel(): void {
    this.running = false;
  }

  /** 推进 dt 秒；返回补间是否仍在进行（含等待 delay 期间） */
  advance(dt: number): boolean {
    if (!this.running) return false;
    this.elapsed += dt;
    if (this.elapsed < this.delay) return true;
    this.progress = this.ease((this.elapsed - this.delay) / this.duration);
    if (this.progress >= 1) {
      this.progress = 1;
      this.running = false;
      return false;
    }
    return true;
  }

  /** 把「起点 → 此刻的目标位姿」按当前进度插值后写到 out */
  apply(target: Pose, out: Pose): void {
    const k = this.progress;
    const a = 1 - k;
    out.position
      .copy(this.fromPosition)
      .multiplyScalar(a * a)
      .addScaledVector(this.control, 2 * a * k)
      .addScaledVector(target.position, k * k);
    out.quaternion.slerpQuaternions(this.fromQuaternion, target.quaternion, k);
    out.scale = this.fromScale + (target.scale - this.fromScale) * k;
  }
}

// ---------------------------------------------------------------------------
// 共享资源
// ---------------------------------------------------------------------------

interface SharedResources {
  box: BoxGeometry;
  glow: PlaneGeometry;
  shadow: PlaneGeometry;
  hit: PlaneGeometry;
  hitMaterial: MeshBasicMaterial;
}

let shared: SharedResources | null = null;
let sharedUsers = 0;

/**
 * 所有卡片共用的几何体与拾取材质（引用计数，最后一个管理器 dispose 时才真正释放）。
 * BoxGeometry 的索引顺序固定为 +X −X +Y −Y +Z −Z、各 6 个，这里把四条边合并成一组：
 * 每张卡片从 6 次 draw call 降到 3 次。
 */
function acquireShared(): SharedResources {
  if (!shared) {
    const box = new BoxGeometry(CARD_SIZE.width, CARD_SIZE.height, CARD_SIZE.depth);
    box.clearGroups();
    box.addGroup(0, 24, 0);
    box.addGroup(24, 6, 1);
    box.addGroup(30, 6, 2);
    const glowWidth = CARD_SIZE.width + GLOW_MARGIN * 2;
    const glowHeight = CARD_SIZE.height + GLOW_MARGIN * 2;
    const shadowWidth = CARD_SIZE.width + SHADOW_MARGIN * 2;
    const shadowHeight = CARD_SIZE.height + SHADOW_MARGIN * 2;
    shared = {
      box,
      glow: new PlaneGeometry(glowWidth, glowHeight),
      shadow: new PlaneGeometry(shadowWidth, shadowHeight),
      hit: new PlaneGeometry(CARD_SIZE.width * HIT_SCALE, CARD_SIZE.height * HIT_SCALE),
      // 材质不可见即可跳过渲染，但 Raycaster 仍然能命中——这是最省事的「隐形拾取面」做法
      hitMaterial: new MeshBasicMaterial({ visible: false, side: DoubleSide }),
    };
  }
  sharedUsers += 1;
  return shared;
}

function releaseShared(): void {
  sharedUsers = Math.max(0, sharedUsers - 1);
  if (sharedUsers !== 0 || !shared) return;
  shared.box.dispose();
  shared.glow.dispose();
  shared.shadow.dispose();
  shared.hit.dispose();
  shared.hitMaterial.dispose();
  shared = null;
}

// ---------------------------------------------------------------------------
// 着色器
// ---------------------------------------------------------------------------

const CARD_SHAPE_VERTEX = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

/** 与卡片同形的圆角矩形距离场（两个片元着色器共用） */
const CARD_DISTANCE = /* glsl */ `
  uniform vec2 uCardHalf;
  uniform float uAspect;
  varying vec2 vUv;
  float sdRoundBox(vec2 p, vec2 b, float r) {
    vec2 q = abs(p) - b + r;
    return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
  }
  // 到卡片边缘的有符号距离：以「面片半高」为单位，换算时抵消掉面片的宽高比
  float cardDistance() {
    vec2 p = (vUv - 0.5) * vec2(uAspect, 1.0) * 2.0;
    return sdRoundBox(p, uCardHalf, 0.012);
  }
`;

/**
 * 描边光晕：贴着卡片边缘的一圈亮线 + 向外衰减的柔光。加色混合，被卡片挡住的部分由深度测试剔除。
 * 柔光在面片边缘之前就乘着一个窗函数衰减到零：指数衰减在面片边上还剩约 4%，
 * 那会在黑底上留下一个看得见的直角边——像卡片背后垫了一块方板。
 * 面片四边都比卡片宽出 GLOW_MARGIN，换算成「面片半高」单位是 0.237，窗函数就按它收口。
 */
const GLOW_FRAGMENT = /* glsl */ `
  uniform vec3 uColor;
  uniform float uStrength;
  ${CARD_DISTANCE}
  void main() {
    float d = cardDistance();
    float line = exp(-abs(d) * 42.0);
    float halo = d > 0.0 ? exp(-d * 13.0) * smoothstep(0.236, 0.09, d) : 0.0;
    gl_FragColor = vec4(uColor * (uStrength * (line * 0.8 + halo * 0.5)), 1.0);
  }
`;

/** 接触阴影：卡片轮廓外的一圈半透明黑，向外很快淡出 */
const SHADOW_FRAGMENT = /* glsl */ `
  uniform float uStrength;
  ${CARD_DISTANCE}
  void main() {
    float d = cardDistance();
    float a = d > 0.0 ? 1.0 - smoothstep(0.0, 0.2, d) : 1.0;
    gl_FragColor = vec4(0.0, 0.0, 0.0, a * uStrength);
  }
`;

/** 距离场着色器共用的两个 uniform：卡片半宽高与面片的宽高比（都以面片半高为单位） */
function shapeUniforms(planeWidth: number, planeHeight: number): Record<string, { value: Vector2 | number }> {
  const half = planeHeight / 2;
  return {
    uCardHalf: { value: new Vector2(CARD_SIZE.width / 2 / half, CARD_SIZE.height / 2 / half) },
    uAspect: { value: planeWidth / planeHeight },
  };
}

// ---------------------------------------------------------------------------
// 卡片
// ---------------------------------------------------------------------------

/** 轨道参数：由 PhotoManager 生成并写入，之后每帧推进 angle */
export interface PhotoOrbit {
  /** 公转半径 */
  radius: number;
  /** 轨道高度 */
  height: number;
  /** 当前方位角（随时间推进） */
  angle: number;
  /** 角速度（rad/s），正负表示方向 */
  speed: number;
  /** 上下浮动的幅度与周期（秒） */
  bobAmp: number;
  bobPeriod: number;
  bobPhase: number;
  /** 缓慢自转摆动的幅度与相位 */
  swayAmp: number;
  swayPhase: number;
  /** 各自固定的倾角（弧度）：偏航 / 俯仰 / 翻滚 */
  tiltYaw: number;
  tiltPitch: number;
  tiltRoll: number;
}

export interface PhotoCardOptions {
  readonly id: string;
  readonly label: string;
  readonly source: PhotoSource;
  /** 拍立得正面贴图。卡片取得它的所有权，dispose 时一并释放 */
  readonly front: Texture;
}

export class PhotoCard {
  readonly id: string;
  /** 拍立得下方的 caption */
  readonly label: string;
  readonly source: PhotoSource;
  state: PhotoState = 'hidden';
  /** 抓取 / 展示时的缩放倍数（逻辑值，实际缩放会阻尼跟随） */
  zoom = 1;

  readonly orbit: PhotoOrbit;
  readonly object3D = new Group();
  /** 当前位姿（世界空间） */
  readonly pose: Pose = createPose();
  readonly tween = new PoseTween();
  /** 聚焦别的照片时，这张卡片应当被压暗的程度（0..1），由管理器设置 */
  dimTarget = 0;

  private readonly camera: PerspectiveCamera;
  private readonly front: Texture;
  private readonly frontMaterial: MeshStandardMaterial;
  private readonly backMaterial: MeshStandardMaterial;
  private readonly edgeMaterial: MeshStandardMaterial;
  private readonly glowMaterial: ShaderMaterial;
  private readonly shadowMaterial: ShaderMaterial;
  private readonly glowMesh: Mesh;
  private readonly shadowMesh: Mesh;
  readonly hitMesh: Mesh;

  private dim = 0;
  private glowStrength = 0;
  /** 被「拾起」的程度：hover 与 grabbed 时为 1，用于提亮自发光 */
  private lift = 0;
  private readonly glowColor = new Color();

  // 每帧复用的临时对象，避免产生垃圾
  private readonly matrix = new Matrix4();
  private readonly euler = new Euler();
  private readonly tilt = new Quaternion();
  private readonly normal = new Vector3();
  private readonly toCamera = new Vector3();

  constructor(options: PhotoCardOptions, orbit: PhotoOrbit, camera: PerspectiveCamera) {
    this.id = options.id;
    this.label = options.label;
    this.source = options.source;
    this.orbit = orbit;
    this.camera = camera;
    this.front = options.front;

    const geometry = acquireShared();
    const back = acquirePaperBackTexture();

    // 正面同时把贴图当作自发光贴图：背光的时候照片也不会黑掉。
    // 自发光带一点暖色来抵消场景里偏冷的天光，白框于是仍是相纸的暖白，而不是青灰
    this.frontMaterial = new MeshStandardMaterial({
      map: this.front,
      roughness: 0.55,
      metalness: 0,
      emissive: PAPER_TINT,
      emissiveMap: this.front,
      emissiveIntensity: FRONT_EMISSIVE,
    });
    this.backMaterial = new MeshStandardMaterial({
      map: back,
      roughness: 0.78,
      metalness: 0,
      emissive: PAPER_TINT,
      emissiveMap: back,
      emissiveIntensity: BACK_EMISSIVE,
    });
    this.edgeMaterial = new MeshStandardMaterial({
      color: EDGE_COLOR.clone(),
      roughness: 0.82,
      metalness: 0,
      emissive: 0xfff4e0,
      emissiveIntensity: EDGE_EMISSIVE,
    });
    for (const material of [this.frontMaterial, this.backMaterial, this.edgeMaterial]) softenHighlights(material);
    this.glowMaterial = new ShaderMaterial({
      uniforms: {
        uColor: { value: new Color() },
        uStrength: { value: 0 },
        ...shapeUniforms(CARD_SIZE.width + GLOW_MARGIN * 2, CARD_SIZE.height + GLOW_MARGIN * 2),
      },
      vertexShader: CARD_SHAPE_VERTEX,
      fragmentShader: GLOW_FRAGMENT,
      transparent: true,
      blending: AdditiveBlending,
      depthWrite: false,
      side: DoubleSide,
    });
    this.shadowMaterial = new ShaderMaterial({
      uniforms: {
        uStrength: { value: 0 },
        ...shapeUniforms(CARD_SIZE.width + SHADOW_MARGIN * 2, CARD_SIZE.height + SHADOW_MARGIN * 2),
      },
      vertexShader: CARD_SHAPE_VERTEX,
      fragmentShader: SHADOW_FRAGMENT,
      transparent: true,
      blending: NormalBlending,
      depthWrite: false,
      side: DoubleSide,
    });

    const body = new Mesh(geometry.box, [this.edgeMaterial, this.frontMaterial, this.backMaterial]);
    this.shadowMesh = new Mesh(geometry.shadow, this.shadowMaterial);
    this.shadowMesh.position.z = -(CARD_SIZE.depth / 2 + SHADOW_GAP);
    // 保证阴影总在光晕之前绘制
    this.shadowMesh.renderOrder = -1;
    this.glowMesh = new Mesh(geometry.glow, this.glowMaterial);
    this.glowMesh.position.z = -(CARD_SIZE.depth / 2 + 0.012);
    this.hitMesh = new Mesh(geometry.hit, geometry.hitMaterial);
    this.hitMesh.userData.card = this;

    this.object3D.name = `photo:${options.id}`;
    this.object3D.add(this.shadowMesh, this.glowMesh, body, this.hitMesh);
    this.object3D.visible = false;
  }

  /** 应当被渲染：未隐藏，且不在补间的等待期里 */
  get visible(): boolean {
    return this.state !== 'hidden' && !this.tween.waiting;
  }

  /** 可以被拾取：看得见才点得到 */
  get pickable(): boolean {
    return this.visible;
  }

  /** 当前被压暗的程度（0..1） */
  get dimmed(): number {
    return this.dim;
  }

  /**
   * 让卡片正面转向相机：取「正对相机位置」与「平行于屏幕」的折中——
   * 两侧的卡片自然带出透视，又不会斜得看不清照片。
   */
  private faceCamera(position: Vector3, out: Quaternion): void {
    // Matrix4.lookAt(eye, target, up) 让局部 +Z 轴从 target 指向 eye，所以 eye 传相机位置
    this.matrix.lookAt(this.camera.position, position, UP);
    out.setFromRotationMatrix(this.matrix);
    out.slerp(this.camera.quaternion, 0.4);
  }

  /**
   * 轨道上的「休息」位姿（世界空间）：绕树公转 + 上下浮动 + 面向相机 + 固定倾角 + 缓慢摆动。
   * tiltScale 用来在 hover 时把固定倾角收小（「朝相机倾正」）。
   */
  orbitPose(elapsed: number, tiltScale: number, out: Pose): void {
    const o = this.orbit;
    out.position.set(Math.cos(o.angle) * o.radius, o.height + Math.sin((elapsed * TAU) / o.bobPeriod + o.bobPhase) * o.bobAmp, Math.sin(o.angle) * o.radius);
    this.faceCamera(out.position, out.quaternion);
    // 缓慢的左右摆动叠在固定偏航上，翻滚跟着偏航的 1/3，像被气流轻轻推着
    const sway = Math.sin(elapsed * 0.31 + o.swayPhase) * o.swayAmp;
    this.euler.set(o.tiltPitch * tiltScale, o.tiltYaw * tiltScale + sway, o.tiltRoll * tiltScale + sway * 0.35);
    out.quaternion.multiply(this.tilt.setFromEuler(this.euler));
    out.scale = 1;
  }

  /**
   * 推进状态动画。有补间走补间（弧线飞回 / 飞散 / 进出展示），
   * 否则按当前状态的速度阻尼跟随目标位姿——所有切换都连续，没有瞬移。
   */
  advance(dt: number, target: Pose): void {
    if (this.tween.active) {
      // 计时必须每帧推进（包括等待期），否则 delay 永远等不到头
      this.tween.advance(dt);
      if (!this.tween.waiting) this.tween.apply(target, this.pose);
      return;
    }
    const k = 1 - Math.exp(-FOLLOW[this.state] * dt);
    this.pose.position.lerp(target.position, k);
    this.pose.quaternion.slerp(target.quaternion, k);
    this.pose.scale = lerp(this.pose.scale, target.scale, 1 - Math.exp(-11 * dt));
  }

  /** 每帧的外观：描边光晕、提亮、压暗、接触阴影 */
  updateEffects(dt: number): void {
    const grabbed = this.state === 'grabbed';
    const hovered = this.state === 'hover';

    // 描边光晕：hover 冰蓝、grabbed 金色；颜色与强度都做阻尼，切换时不闪
    this.glowStrength = damp(this.glowStrength, grabbed ? 1.0 : hovered ? 0.8 : 0, 12, dt);
    this.glowColor.lerp(grabbed ? GLOW_GOLD : GLOW_ICE, 1 - Math.exp(-12 * dt));
    this.lift = damp(this.lift, grabbed || hovered ? 1 : 0, 10, dt);
    this.dim = damp(this.dim, this.dimTarget, 5, dt);

    const glowUniforms = this.glowMaterial.uniforms;
    (glowUniforms.uColor.value as Color).copy(this.glowColor);
    glowUniforms.uStrength.value = this.glowStrength;
    this.glowMesh.visible = this.glowStrength > 0.004;

    // 压暗：聚焦别的照片时整张卡片沉下去（颜色与自发光一起降，避免又被 Bloom 拉亮）。
    // 要压得足够深：轨道另一侧的卡片会从展示中的照片背后露出一角，压得太浅就像贴了两张照片
    const light = 1 - 0.8 * this.dim;
    this.frontMaterial.color.setScalar(light);
    this.backMaterial.color.setScalar(light);
    this.edgeMaterial.color.copy(EDGE_COLOR).multiplyScalar(light);
    const emissive = 1 - 0.78 * this.dim;
    this.frontMaterial.emissiveIntensity = FRONT_EMISSIVE * emissive * (1 + HOVER_EMISSIVE * this.lift);
    this.backMaterial.emissiveIntensity = BACK_EMISSIVE * emissive;
    this.edgeMaterial.emissiveIntensity = EDGE_EMISSIVE * emissive;

    // 阴影：只在卡片明显斜对相机时出现（背后才露得出来）。完全正对时强度为 0——
    // 画面背景并非纯黑，一圈半透明黑压在微光上会显得很脏；有描边光晕时也让它退场。
    this.normal.set(0, 0, 1).applyQuaternion(this.pose.quaternion);
    this.toCamera.copy(this.camera.position).sub(this.pose.position).normalize();
    const tilt = 1 - Math.abs(this.normal.dot(this.toCamera));
    const strength = smoothstep(0.05, 0.45, tilt) * (1 - Math.min(1, this.glowStrength / 0.8)) * light * SHADOW_ALPHA;
    this.shadowMaterial.uniforms.uStrength.value = strength;
    this.shadowMesh.visible = strength > 0.004;
  }

  /**
   * 把世界位姿写进场景节点。PhotoManager.object3D 可能被挂在带变换的父节点下，
   * 所以要先用「它自己的世界矩阵的逆」换算回局部空间（父节点若有缩放则不在此处理）。
   */
  applyToWorld(invMatrix: Matrix4, parentQuatInv: Quaternion): void {
    const node = this.object3D;
    node.visible = this.visible;
    // 不可见的卡片也同步位置：集成方的调试接口会随时读 object3D.position，隐藏时它应当是树心而不是原点
    node.position.copy(this.pose.position).applyMatrix4(invMatrix);
    if (!node.visible) return;
    node.quaternion.copy(parentQuatInv).multiply(this.pose.quaternion);
    node.scale.setScalar(Math.max(0.0001, this.pose.scale));
  }

  dispose(): void {
    this.frontMaterial.dispose();
    this.backMaterial.dispose();
    this.edgeMaterial.dispose();
    this.glowMaterial.dispose();
    this.shadowMaterial.dispose();
    this.front.dispose();
    releasePaperBackTexture();
    releaseShared();
    this.object3D.removeFromParent();
  }
}
