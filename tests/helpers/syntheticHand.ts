/**
 * 参数化合成手（仅测试使用）：由关节角度生成 MediaPipe 约定的 21 个关键点。
 *
 * 目的不是「画得像」，而是让分类器 / 状态机 / 追踪能在 Node 里被定量验证：
 *  - 骨长按真实手的比例（单位 s = 腕 0 → 中指根 9 的距离，约 9 cm），所以角度 / 距离比与真实手同量级；
 *  - worldLandmarks 用同一套模型的米制三维坐标，landmarks 用它的正交投影，
 *    两者共享同一份噪声实现（模拟两个输出头相关但不相同的误差）；
 *  - 可叠加屏幕位置、整体三维旋转、高斯噪声与离群跳变。
 *
 * 坐标约定：placement.x / y 是「镜像预览里看到的屏幕坐标」（x 向右、y 向下），
 * 与 GestureOutput 一致；内部换算成未镜像的原始画面坐标（x_raw = 1 - x）。
 */
import type { HandObservation, Handedness, Landmark } from '../../src/gesture/types';
import { gaussian, type Rng } from '../../src/core/math';

type Vec3 = [number, number, number];

const DEG = Math.PI / 180;

/* ---------------------------------- 骨架参数（单位 s） ---------------------------------- */

export type FingerName = 'index' | 'middle' | 'ring' | 'pinky';
const FINGERS: FingerName[] = ['index', 'middle', 'ring', 'pinky'];

/** 四指根部位置。中指根取在 (0.05, 0.99875)，保证 |腕 → 中指根| 恰好为 1 */
const MCP: Record<FingerName, Vec3> = {
  index: [0.33, 0.92, 0],
  middle: [0.05, 0.99875, 0],
  ring: [-0.15, 0.95, 0],
  pinky: [-0.36, 0.8, 0],
};
/** 每根手指的近节 / 中节 / 末节长度（真实手约 4.0 / 2.3 / 1.6 cm，依次变短） */
const BONES: Record<FingerName, Vec3> = {
  index: [0.433, 0.244, 0.178],
  middle: [0.5, 0.3, 0.189],
  ring: [0.444, 0.289, 0.189],
  pinky: [0.356, 0.2, 0.167],
};
/** 完全展开时各指相对手掌轴线的外展角（度） */
const SPLAY: Record<FingerName, number> = { index: 9, middle: 0, ring: -8, pinky: -18 };
/** 弯曲度 = 1 时各关节的屈曲角（度）。握拳时 PIP 内角 = 180 - 95 = 85° */
const MAX_FLEX = { mcp: 80, pip: 95, dip: 60 };
const THUMB_CMC: Vec3 = [0.35, 0.15, 0.05];
/** 拇指掌骨 / 近节 / 末节（约 4.6 / 3.0 / 2.5 cm） */
const THUMB_BONES: Vec3 = [0.511, 0.333, 0.278];
/** 拇指自然伸展时的指向（方位角 / 掌侧倾角，度） */
const THUMB_NATURAL = { abduct: 50, tilt: 20 };
/** 真实手 s ≈ 9 cm：worldLandmarks 以此换算成米 */
export const METERS_PER_UNIT = 0.09;

/* -------------------------------------- 姿态描述 -------------------------------------- */

/** 拇指：直接给关节角（度）。abduct = 掌骨在掌平面内偏离手指方向的方位角，tilt = 掌骨朝掌侧的倾角，
 *  roll = 拇指绕自身掌骨的轴向旋转（对掌），curl / tipCurl = 掌指与指间关节的屈曲角 */
export interface ThumbAngles {
  mode: 'angles';
  abduct: number;
  tilt: number;
  roll: number;
  curl: number;
  tipCurl: number;
}

/** 拇指：以食指尖为目标做两骨 IK，tip 与食指尖的距离恰好为 gap（单位 s）。
 *  真实的捏合里拇指够不到完全伸直的食指尖，食指必须是「钩住」的；这种模式用来精确控制 d / s。 */
export interface ThumbReach {
  mode: 'reach';
  gap: number;
}

export type ThumbPose = ThumbAngles | ThumbReach;

export interface HandPose {
  /** 食指 / 中指 / 无名指 / 小指的弯曲度：0 = 伸直，1 = 完全握紧 */
  curl: [number, number, number, number];
  /** 手指展开程度 0..1（1 = 各指完全外展） */
  spread: number;
  /** 食指朝拇指侧的内收角（度）：捏合时食指向拇指靠拢 */
  indexAdduct: number;
  thumb: ThumbPose;
}

export interface HandPlacement {
  /** 锚点在镜像屏幕坐标中的位置（x 向右、y 向下、0..1） */
  x?: number;
  y?: number;
  /** x / y 指的是哪个点：'center' = 手心几何中心，'pointer' = 拇指尖与食指尖中点 */
  anchor?: 'center' | 'pointer';
  /** 手尺度 s 在画面中的归一化长度（按画面高度计）；真实摄像头里约 0.15 ~ 0.35 */
  scale?: number;
  /** 画面宽 / 高。MediaPipe 的 x、y 分别按宽、高归一化，所以非方形画面里 x 与 z 要除以它 */
  aspect?: number;
  /** 整体旋转（度）：roll 绕视线轴，yaw 左右翻掌，pitch 前后俯仰 */
  rotation?: { roll?: number; yaw?: number; pitch?: number };
  /** 三维关键点高斯噪声标准差（单位 s）。0.02 ≈ MediaPipe 在 640×480 下的典型抖动 */
  noise?: number;
  /** 归一化图像坐标额外的高斯噪声（归一化单位） */
  imageNoise?: number;
  /** 本帧整只手的离群跳变（镜像屏幕坐标，归一化单位），例如 { x: 0.4 } */
  jump?: { x?: number; y?: number };
  handedness?: Handedness;
  handednessScore?: number;
  /** 是否输出 worldLandmarks；false 用于测试「只有归一化坐标」的退化路径 */
  withWorld?: boolean;
}

/* ---------------------------------- 基础几何工具 ---------------------------------- */

const add = (a: Vec3, b: Vec3, k = 1): Vec3 => [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k];
const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const scale3 = (a: Vec3, k: number): Vec3 => [a[0] * k, a[1] * k, a[2] * k];
const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const length = (a: Vec3): number => Math.sqrt(dot(a, a));
const normalize = (a: Vec3): Vec3 => scale3(a, 1 / Math.max(1e-12, length(a)));
const lerp3 = (a: Vec3, b: Vec3, t: number): Vec3 => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
];

/** 把单位向量 v 绕「与 u 垂直的单位向量 e」朝 e 方向转 angle（u ⊥ e，所以结果仍是单位向量） */
const rotateToward = (u: Vec3, e: Vec3, angle: number): Vec3 => [
  u[0] * Math.cos(angle) + e[0] * Math.sin(angle),
  u[1] * Math.cos(angle) + e[1] * Math.sin(angle),
  u[2] * Math.cos(angle) + e[2] * Math.sin(angle),
];

/** 旋转（度）：先 yaw、再 pitch、最后 roll，均在图像空间（x 右、y 下、z 远离镜头） */
function rotate(point: Vec3, rotation: HandPlacement['rotation']): Vec3 {
  const yaw = (rotation?.yaw ?? 0) * DEG;
  const pitch = (rotation?.pitch ?? 0) * DEG;
  const roll = (rotation?.roll ?? 0) * DEG;
  let [x, y, z] = point;
  // yaw：绕 y 轴
  let c = Math.cos(yaw);
  let s = Math.sin(yaw);
  [x, z] = [x * c + z * s, -x * s + z * c];
  // pitch：绕 x 轴
  c = Math.cos(pitch);
  s = Math.sin(pitch);
  [y, z] = [y * c - z * s, y * s + z * c];
  // roll：绕 z 轴
  c = Math.cos(roll);
  s = Math.sin(roll);
  [x, y] = [x * c - y * s, x * s + y * c];
  return [x, y, z];
}

/* ------------------------------------- 手的构建 ------------------------------------- */

/** 四指：在掌平面内沿外展方向伸出，三个关节依次向掌侧（+Z）屈曲 */
function buildFinger(name: FingerName, curl: number, spread: number, extraSplay: number): Vec3[] {
  const splayAngle = (SPLAY[name] * spread + extraSplay) * DEG;
  const dir0: Vec3 = [Math.sin(splayAngle), Math.cos(splayAngle), 0];
  const flex = [curl * MAX_FLEX.mcp, curl * MAX_FLEX.pip, curl * MAX_FLEX.dip].map((d) => d * DEG);
  const cumulative = [flex[0], flex[0] + flex[1], flex[0] + flex[1] + flex[2]];
  const [mcp, pip, dip] = BONES[name];
  const p0 = MCP[name];
  const p1 = add(p0, rotateToward(dir0, [0, 0, 1], cumulative[0]), mcp);
  const p2 = add(p1, rotateToward(dir0, [0, 0, 1], cumulative[1]), pip);
  const p3 = add(p2, rotateToward(dir0, [0, 0, 1], cumulative[2]), dip);
  return [p0, p1, p2, p3];
}

function thumbByAngles(thumb: ThumbAngles): Vec3[] {
  const a = thumb.abduct * DEG;
  const t = thumb.tilt * DEG;
  const u1: Vec3 = [Math.sin(a) * Math.cos(t), Math.cos(a) * Math.cos(t), Math.sin(t)];
  // 与掌骨垂直的「掌侧」方向，再绕掌骨转 roll 得到本次的弯曲方向
  const e0: Vec3 = [-Math.sin(a) * Math.sin(t), -Math.cos(a) * Math.sin(t), Math.cos(t)];
  const axis = cross(u1, e0);
  const r = thumb.roll * DEG;
  const e: Vec3 = [
    e0[0] * Math.cos(r) + axis[0] * Math.sin(r),
    e0[1] * Math.cos(r) + axis[1] * Math.sin(r),
    e0[2] * Math.cos(r) + axis[2] * Math.sin(r),
  ];
  const kappa = thumb.curl * DEG;
  const iota = thumb.tipCurl * DEG;
  const [lm, lp, ld] = THUMB_BONES;
  const p1 = add(THUMB_CMC, u1, lm);
  const p2 = add(p1, rotateToward(u1, e, kappa), lp);
  const p3 = add(p2, rotateToward(u1, e, kappa + iota), ld);
  return [THUMB_CMC, p1, p2, p3];
}

/** 松手方向：拇指离开食指尖时朝桡侧、略偏背侧退开（局部坐标） */
const RELEASE_DIR: Vec3 = normalize([0.85, -0.25, -0.45]);

function thumbReach(target: Vec3): Vec3[] {
  const natural: Vec3 = [
    Math.sin(THUMB_NATURAL.abduct * DEG) * Math.cos(THUMB_NATURAL.tilt * DEG),
    Math.cos(THUMB_NATURAL.abduct * DEG) * Math.cos(THUMB_NATURAL.tilt * DEG),
    Math.sin(THUMB_NATURAL.tilt * DEG),
  ];
  // 掌骨主要指向目标，但保留一点自然朝向，避免拇指「焊」在连线上
  const u1 = normalize(lerp3(natural, normalize(sub(target, THUMB_CMC)), 0.85));
  const [lm, lp, ld] = THUMB_BONES;
  const p1 = add(THUMB_CMC, u1, lm);
  const v = sub(target, p1);
  const distance = Math.max(1e-9, length(v));
  const dir = scale3(v, 1 / distance);
  // 以掌指关节为基底的平面两链解：近节相对「指向目标」的方向偏出 κ，末节正好落回目标。
  // 够不着（或太近）就把距离夹到可达范围，末节沿连线方向落位。
  const reachable = Math.min(Math.max(distance, Math.abs(lp - ld) + 0.004), lp + ld - 0.004);
  const cosKappa = (lp * lp + reachable * reachable - ld * ld) / (2 * lp * reachable);
  const kappa = Math.acos(cosKappa < -1 ? -1 : cosKappa > 1 ? 1 : cosKappa);
  // 弯曲平面由 dir 与「背侧」张成：拇指朝掌侧弯曲，所以指间关节朝背侧鼓出。
  // 目标几乎正对掌侧时背侧投影退化，改用桡侧。
  const poleBase: Vec3 = Math.abs(dir[2]) > 0.95 ? [1, 0, 0] : [0, 0, -1];
  const pole = normalize(sub(poleBase, scale3(dir, dot(poleBase, dir))));
  const link1: Vec3 = [
    dir[0] * Math.cos(kappa) + pole[0] * Math.sin(kappa),
    dir[1] * Math.cos(kappa) + pole[1] * Math.sin(kappa),
    dir[2] * Math.cos(kappa) + pole[2] * Math.sin(kappa),
  ];
  const p2 = add(p1, link1, lp);
  const p3 = reachable === distance ? target : add(p1, dir, reachable);
  return [THUMB_CMC, p1, p2, p3];
}

/** 右手局部坐标（掌心朝 +Z、手指朝 +Y、拇指在 +X 一侧）的 21 个关键点 */
export function buildHandLocal(pose: HandPose): Vec3[] {
  // 严格按 MediaPipe 序号落位：0 腕，1–4 拇指，5–8 食指，9–12 中指，13–16 无名指，17–20 小指
  const points: Vec3[] = new Array<Vec3>(21);
  points[0] = [0, 0, 0];
  FINGERS.forEach((name, i) => {
    const finger = buildFinger(name, pose.curl[i], pose.spread, i === 0 ? pose.indexAdduct : 0);
    for (let k = 0; k < 4; k++) points[5 + i * 4 + k] = finger[k];
  });
  const thumb =
    pose.thumb.mode === 'angles' ? thumbByAngles(pose.thumb) : thumbReach(add(points[8], RELEASE_DIR, pose.thumb.gap));
  for (let k = 0; k < 4; k++) points[1 + k] = thumb[k];
  return points;
}

/** 姿态插值（仅关节参数）。两段拇指模式不同时无法插值，返回 null，调用方改用 synthHandMixed() */
export function lerpPose(a: HandPose, b: HandPose, t: number): HandPose | null {
  const mix = (x: number, y: number): number => x + (y - x) * t;
  if (a.thumb.mode !== b.thumb.mode) return null;
  return {
    curl: [mix(a.curl[0], b.curl[0]), mix(a.curl[1], b.curl[1]), mix(a.curl[2], b.curl[2]), mix(a.curl[3], b.curl[3])],
    spread: mix(a.spread, b.spread),
    indexAdduct: mix(a.indexAdduct, b.indexAdduct),
    thumb:
      a.thumb.mode === 'angles' && b.thumb.mode === 'angles'
        ? {
            mode: 'angles',
            abduct: mix(a.thumb.abduct, b.thumb.abduct),
            tilt: mix(a.thumb.tilt, b.thumb.tilt),
            roll: mix(a.thumb.roll, b.thumb.roll),
            curl: mix(a.thumb.curl, b.thumb.curl),
            tipCurl: mix(a.thumb.tipCurl, b.thumb.tipCurl),
          }
        : { mode: 'reach', gap: mix(a.thumb.mode === 'reach' ? a.thumb.gap : 0, b.thumb.mode === 'reach' ? b.thumb.gap : 0) },
  };
}

/** 关键点空间的线性插值：只保证连续，用在拇指模式不同的短暂过渡帧 */
export function mixHandLocal(a: HandPose, b: HandPose, t: number): Vec3[] {
  const pa = buildHandLocal(a);
  const pb = buildHandLocal(b);
  return pa.map((_, i) => lerp3(pa[i], pb[i], t));
}

/* --------------------------------- 局部坐标 → 观测 ---------------------------------- */

/**
 * 把局部坐标的 21 点变成一次 HandObservation（含左右手镜像、整体旋转、投影、噪声）。
 * 导出它是为了给「拇指模式混合」的过渡帧复用。
 */
export function observationFromLocal(local: Vec3[], placement: HandPlacement, rng: Rng): HandObservation {
  const handedness = placement.handedness ?? 'Right';
  // 零旋转时：掌心朝向镜头、手指朝上；右手拇指在未镜像画面的左侧
  const toImage = (p: Vec3): Vec3 => (handedness === 'Right' ? [-p[0], -p[1], -p[2]] : [p[0], -p[1], -p[2]]);
  const rotated = local.map((p) => rotate(toImage(p), placement.rotation));
  const center: Vec3 = [0, 0, 0];
  for (const p of rotated) {
    center[0] += p[0] / 21;
    center[1] += p[1] / 21;
    center[2] += p[2] / 21;
  }

  const scale = placement.scale ?? 0.22;
  // 非方形画面：x（以及与 x 同量级的 z）每个单位对应更少的归一化长度，手在画面里被横向压扁
  const aspect = placement.aspect ?? 1;
  const scaleX = scale / aspect;
  const anchorX = placement.x ?? 0.5;
  const anchorY = placement.y ?? 0.5;
  // 锚点偏移：让指定点（几何中心或指针）落在给定屏幕坐标上。
  // 镜像屏幕的 x 与原始画面方向相反，所以 x 偏移要取反。
  let originScreen: Vec3 = [anchorX, anchorY, 0];
  if (placement.anchor === 'pointer') {
    const pointer = rotate(toImage(lerp3(local[4], local[8], 0.5)), placement.rotation);
    originScreen = [anchorX + (center[0] - pointer[0]) * scaleX, anchorY + (center[1] - pointer[1]) * scale, 0];
  }

  // 噪声加在旋转后的图像空间，world 与 landmarks 共享同一份实现
  const sigma = placement.noise ?? 0;
  const noisy = rotated.map((p) => {
    const out = sub(p, center);
    return sigma > 0
      ? ([out[0] + gaussian(rng) * sigma, out[1] + gaussian(rng) * sigma, out[2] + gaussian(rng) * sigma] as Vec3)
      : out;
  });

  const imageNoise = placement.imageNoise ?? 0;
  const landmarks: Landmark[] = noisy.map((p) => {
    const x = originScreen[0] + p[0] * scaleX + (imageNoise ? gaussian(rng) * imageNoise : 0) + (placement.jump?.x ?? 0);
    const y = originScreen[1] + p[1] * scale + (imageNoise ? gaussian(rng) * imageNoise : 0) + (placement.jump?.y ?? 0);
    const z = p[2] * scaleX + (imageNoise ? gaussian(rng) * imageNoise : 0);
    // 屏幕坐标是镜像的：换算回未镜像的原始画面坐标（MediaPipe 实际输出的坐标系）
    return { x: 1 - x, y, z };
  });

  const observation: HandObservation = {
    handedness,
    handednessScore: placement.handednessScore ?? 0.96,
    landmarks,
  };
  if (placement.withWorld !== false) {
    observation.worldLandmarks = noisy.map((p) => ({
      x: p[0] * METERS_PER_UNIT,
      y: p[1] * METERS_PER_UNIT,
      z: p[2] * METERS_PER_UNIT,
    }));
  }
  return observation;
}

/** 生成一次合成观测。rng 需由调用方提供（mulberry32）以保证可复现 */
export function synthHand(pose: HandPose, placement: HandPlacement, rng: Rng): HandObservation {
  return observationFromLocal(buildHandLocal(pose), placement, rng);
}

/** 两个拇指模式不同的姿态之间的过渡帧：关键点空间插值 */
export function synthHandMixed(a: HandPose, b: HandPose, t: number, placement: HandPlacement, rng: Rng): HandObservation {
  return observationFromLocal(mixHandLocal(a, b, t), placement, rng);
}

/* -------------------------------------- 常用姿态 -------------------------------------- */

const FIST_THUMB: ThumbAngles = { mode: 'angles', abduct: 16, tilt: 24, roll: -85, curl: 62, tipCurl: 26 };
const OPEN_THUMB: ThumbAngles = { mode: 'angles', abduct: 52, tilt: 22, roll: 0, curl: 8, tipCurl: 5 };

export const POSE: Record<'open' | 'fist' | 'point' | 'pinch' | 'prePinch' | 'relaxed', HandPose> = {
  /** 张开手掌 */
  open: { curl: [0.05, 0.03, 0.05, 0.08], spread: 1, indexAdduct: 0, thumb: OPEN_THUMB },
  /** 握拳：拇指横搭在食指 / 中指的近节上 */
  fist: { curl: [0.9, 0.92, 0.92, 0.9], spread: 0.1, indexAdduct: 0, thumb: FIST_THUMB },
  /** 指向：食指伸直，其余三指弯曲，拇指扣在中指上 */
  point: { curl: [0.06, 0.88, 0.9, 0.9], spread: 0.6, indexAdduct: 0, thumb: FIST_THUMB },
  /** 捏合：食指钩住并朝拇指内收，拇指尖贴在食指尖上。
   *  食指必须弯到约 0.54：真实手的拇指够不到完全伸直的食指尖。
   *  gap = 0.1：两指的指腹相贴时，两个关键点中心并不重合，相距约一个指腹的宽度 */
  pinch: { curl: [0.54, 0.8, 0.82, 0.8], spread: 0.3, indexAdduct: 24, thumb: { mode: 'reach', gap: 0.1 } },
  /** 捏合前的预备姿态（与 pinch 同一个手型，只是拇指还没靠拢） */
  prePinch: { curl: [0.54, 0.8, 0.82, 0.8], spread: 0.3, indexAdduct: 24, thumb: { mode: 'reach', gap: 0.5 } },
  /** 自然放松 */
  relaxed: {
    curl: [0.3, 0.32, 0.34, 0.36],
    spread: 0.5,
    indexAdduct: 0,
    thumb: { mode: 'angles', abduct: 32, tilt: 20, roll: -10, curl: 18, tipCurl: 12 },
  },
};

/** 捏合手型，但拇指尖与食指尖的距离为指定值（单位 s） */
export function pinchPose(gap: number, base: HandPose = POSE.pinch): HandPose {
  return { ...base, thumb: { mode: 'reach', gap } };
}

/** 四指共用同一个弯曲度的连续姿态族，拇指在「握拳」与「张开」两个极端之间过渡。
 *  拇指比手指晚动：手指弯到一半以上它才开始收拢（与大多数人握拳的过程一致），
 *  这样拇指尖不会在半路扫过食指尖——那会被判成一次转瞬即逝的捏合 */
export function uniformPose(curl: number): HandPose {
  const ease = (a: number, b: number, t: number): number => a + (b - a) * t;
  const thumbT = Math.min(1, Math.max(0, (curl - 0.55) / 0.45));
  return {
    curl: [curl, curl, curl, curl],
    spread: 1 - curl * 0.9,
    indexAdduct: 0,
    thumb: {
      mode: 'angles',
      abduct: ease(OPEN_THUMB.abduct, FIST_THUMB.abduct, thumbT),
      tilt: ease(OPEN_THUMB.tilt, FIST_THUMB.tilt, thumbT),
      roll: ease(OPEN_THUMB.roll, FIST_THUMB.roll, thumbT),
      curl: ease(OPEN_THUMB.curl, FIST_THUMB.curl, thumbT),
      tipCurl: ease(OPEN_THUMB.tipCurl, FIST_THUMB.tipCurl, thumbT),
    },
  };
}

/* -------------------------------------- 随机姿态 -------------------------------------- */

const range = (rng: Rng, lo: number, hi: number): number => lo + (hi - lo) * rng();

/**
 * 四种手势的随机样本。取值范围刻画的是「这个手势本身」的天然变化（有人握得紧、有人张得开），
 * 而不是把边界模糊掉——边界附近的模糊姿态本来就没有唯一答案，不放进准确率统计。
 */
export function randomPose(label: 'fist' | 'open' | 'pinch' | 'point', rng: Rng): HandPose {
  const fistThumb = (): ThumbAngles => ({
    mode: 'angles',
    abduct: range(rng, 8, 28),
    tilt: range(rng, 14, 34),
    roll: range(rng, -105, -65),
    curl: range(rng, 48, 78),
    tipCurl: range(rng, 14, 40),
  });
  const relaxedThumb = (): ThumbAngles => ({
    mode: 'angles',
    abduct: range(rng, 28, 44),
    tilt: range(rng, 10, 30),
    roll: range(rng, -30, 15),
    curl: range(rng, 10, 28),
    tipCurl: range(rng, 5, 20),
  });
  switch (label) {
    case 'fist':
      return {
        curl: [range(rng, 0.82, 1), range(rng, 0.82, 1), range(rng, 0.82, 1), range(rng, 0.8, 1)],
        spread: range(rng, 0, 0.3),
        indexAdduct: 0,
        thumb: fistThumb(),
      };
    case 'open': {
      const openThumb = (): ThumbAngles => ({
        mode: 'angles',
        abduct: range(rng, 36, 68),
        tilt: range(rng, 8, 36),
        roll: range(rng, -25, 25),
        curl: range(rng, 0, 15),
        tipCurl: range(rng, 0, 12),
      });
      return {
        // 张开手掌时手指基本是直的（PIP ≥ 169°）；小指允许略弯
        curl: [range(rng, 0, 0.12), range(rng, 0, 0.12), range(rng, 0, 0.12), range(rng, 0, 0.3)],
        spread: range(rng, 0.55, 1),
        indexAdduct: 0,
        thumb: openThumb(),
      };
    }
    case 'point':
      return {
        // 食指明确伸直（PIP ≥ 172°），其余三指明确弯曲
        curl: [range(rng, 0, 0.08), range(rng, 0.62, 0.98), range(rng, 0.62, 0.98), range(rng, 0.6, 0.98)],
        spread: range(rng, 0.2, 0.7),
        indexAdduct: 0,
        // 指向时拇指要么扣在弯曲的手指上，要么自然张开，两种都不影响标签
        thumb: rng() < 0.5 ? fistThumb() : relaxedThumb(),
      };
    case 'pinch':
      return {
        // 食指弯到 0.5 ~ 0.58 时，几乎伸直的拇指恰好能够到食指尖（与真实捏合一致）；
        // 指尖间距 0.03 ~ 0.17 s：从指尖相扣到指腹相贴
        curl: [range(rng, 0.5, 0.58), range(rng, 0.5, 0.98), range(rng, 0.5, 0.98), range(rng, 0.5, 0.98)],
        spread: range(rng, 0.1, 0.6),
        indexAdduct: range(rng, 18, 30),
        thumb: { mode: 'reach', gap: range(rng, 0.03, 0.17) },
      };
  }
}

/** 真实使用条件下的随机摆放：随机位置、尺度、三维旋转、左右手 */
export function randomPlacement(rng: Rng, overrides: HandPlacement = {}): HandPlacement {
  const backOfHand = rng() < 0.7;
  return {
    x: range(rng, 0.2, 0.8),
    y: range(rng, 0.25, 0.75),
    scale: range(rng, 0.16, 0.34),
    rotation: {
      roll: range(rng, -180, 180),
      yaw: (backOfHand ? 180 : 0) + range(rng, -55, 55),
      pitch: range(rng, -50, 50),
    },
    handedness: rng() < 0.5 ? 'Left' : 'Right',
    ...overrides,
  };
}
